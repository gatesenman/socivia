import type { DB } from '../db.js';
import { getSetting, setSetting } from '../db.js';
import { nowIso } from '../config.js';

export interface Price {
  /** US dollars per one million input tokens. */
  in: number;
  /** US dollars per one million output tokens. */
  out: number;
}

/**
 * Starting prices (US dollars per million tokens). Vendors change prices; the owner can edit
 * this table in Settings, and models without a price simply show no cost.
 * Claude prices: Anthropic's published list as of 2026-11-03.
 */
export const DEFAULT_PRICES: Record<string, Price> = {
  'claude-fable-5-2': { in: 8, out: 40 },
  'claude-opus-5-5': { in: 4, out: 20 },
  'claude-opus-5': { in: 5, out: 25 },
  'claude-sonnet-5-5': { in: 2, out: 10 },
  'claude-sonnet-5': { in: 2, out: 10 },
  'claude-haiku-5-5': { in: 0.1, out: 0.5 },
  'claude-haiku-4-5': { in: 1, out: 5 },
};

export interface LedgerEntry {
  id: number;
  ts: string;
  kind: 'chat' | 'workflow';
  ref: string | null;
  label: string | null;
  provider: string | null;
  model: string | null;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number | null;
  minutes_saved: number;
}

export interface LedgerSummary {
  from: string;
  to: string;
  entries: number;
  workflow_runs: number;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
  /** How many entries had no known price, so cost_usd may be too low. */
  unpriced_entries: number;
  minutes_saved: number;
  hours_saved: number;
  /** Value of the saved time in the owner's currency, if they set an hourly value. */
  value_saved: number | null;
  /** value_saved / cost_usd. Above 1 means the AI paid for its own tokens ("token freedom"). */
  token_self_sufficiency: number | null;
  by_provider: { provider: string; tokens_in: number; tokens_out: number; cost_usd: number; entries: number }[];
  by_label: { label: string; runs: number; minutes_saved: number; tokens_in: number; tokens_out: number; cost_usd: number }[];
}

/** Start of the ISO week (Monday 00:00, local time) that contains the given date. */
export function weekStart(d = new Date()): Date {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const day = (x.getDay() + 6) % 7;
  x.setDate(x.getDate() - day);
  return x;
}

/**
 * The value ledger: what each chat and each workflow run cost in tokens, and how many minutes
 * it saved. It stays on this computer.
 */
export class Ledger {
  constructor(private readonly db: DB) {}

  prices(): Record<string, Price> {
    return { ...DEFAULT_PRICES, ...getSetting<Record<string, Price>>(this.db, 'pricing', {}) };
  }

  setPrice(model: string, price: Price | null) {
    const custom = getSetting<Record<string, Price | null>>(this.db, 'pricing', {});
    if (price) custom[model] = { in: Number(price.in), out: Number(price.out) };
    else delete custom[model];
    setSetting(this.db, 'pricing', custom);
  }

  hourlyValue(): number | null {
    const v = getSetting<number | null>(this.db, 'ledger.hourlyValue', null);
    return typeof v === 'number' && v > 0 ? v : null;
  }

  setHourlyValue(v: number | null) {
    setSetting(this.db, 'ledger.hourlyValue', v && v > 0 ? v : null);
  }

  costOf(model: string | null | undefined, provider: string | null | undefined, tokensIn: number, tokensOut: number): number | null {
    if (provider === 'ollama' || provider === 'demo') return 0;
    if (!model) return null;
    const prices = this.prices();
    const key = prices[model] ? model : Object.keys(prices).sort((a, b) => b.length - a.length).find((k) => model.startsWith(k));
    if (!key) return null;
    return (tokensIn * prices[key].in + tokensOut * prices[key].out) / 1_000_000;
  }

  record(e: { kind: 'chat' | 'workflow'; ref?: string | null; label?: string | null; provider?: string | null; model?: string | null; tokensIn?: number; tokensOut?: number; minutesSaved?: number }): number {
    const tokensIn = e.tokensIn ?? 0;
    const tokensOut = e.tokensOut ?? 0;
    const cost = this.costOf(e.model, e.provider, tokensIn, tokensOut);
    const info = this.db
      .prepare('INSERT INTO ledger(ts, kind, ref, label, provider, model, tokens_in, tokens_out, cost_usd, minutes_saved) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(nowIso(), e.kind, e.ref ?? null, e.label ?? null, e.provider ?? null, e.model ?? null, tokensIn, tokensOut, cost, e.minutesSaved ?? 0);
    return Number(info.lastInsertRowid);
  }

  /** The owner corrects how many minutes a run really saved. */
  setMinutes(id: number, minutes: number): boolean {
    return this.db.prepare('UPDATE ledger SET minutes_saved = ? WHERE id = ?').run(Math.max(0, minutes), id).changes > 0;
  }

  setMinutesByRef(ref: string, minutes: number): boolean {
    return this.db.prepare(`UPDATE ledger SET minutes_saved = ? WHERE ref = ? AND kind = 'workflow'`).run(Math.max(0, minutes), ref).changes > 0;
  }

  list(opts: { limit?: number; offset?: number; kind?: string } = {}): { items: LedgerEntry[]; total: number } {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 1000);
    const offset = Math.max(opts.offset ?? 0, 0);
    const w = opts.kind ? 'WHERE kind = ?' : '';
    const p = opts.kind ? [opts.kind] : [];
    const total = (this.db.prepare(`SELECT count(*) AS n FROM ledger ${w}`).get(...p) as { n: number }).n;
    const items = this.db.prepare(`SELECT * FROM ledger ${w} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...p, limit, offset) as LedgerEntry[];
    return { items, total };
  }

  summary(from: Date, to: Date): LedgerSummary {
    const rows = this.db.prepare('SELECT * FROM ledger WHERE ts >= ? AND ts < ? ORDER BY id').all(from.toISOString(), to.toISOString()) as LedgerEntry[];
    const byProvider = new Map<string, { provider: string; tokens_in: number; tokens_out: number; cost_usd: number; entries: number }>();
    const byLabel = new Map<string, { label: string; runs: number; minutes_saved: number; tokens_in: number; tokens_out: number; cost_usd: number }>();
    let tin = 0, tout = 0, cost = 0, minutes = 0, unpriced = 0, runs = 0;
    for (const r of rows) {
      tin += r.tokens_in;
      tout += r.tokens_out;
      minutes += r.minutes_saved;
      if (r.cost_usd == null) {
        if (r.tokens_in + r.tokens_out > 0) unpriced++;
      } else cost += r.cost_usd;
      if (r.kind === 'workflow') runs++;
      const pk = r.provider ?? '-';
      const p = byProvider.get(pk) ?? { provider: pk, tokens_in: 0, tokens_out: 0, cost_usd: 0, entries: 0 };
      p.tokens_in += r.tokens_in;
      p.tokens_out += r.tokens_out;
      p.cost_usd += r.cost_usd ?? 0;
      p.entries++;
      byProvider.set(pk, p);
      const lk = r.kind === 'chat' ? 'chat' : r.label ?? 'workflow';
      const l = byLabel.get(lk) ?? { label: lk, runs: 0, minutes_saved: 0, tokens_in: 0, tokens_out: 0, cost_usd: 0 };
      l.runs++;
      l.minutes_saved += r.minutes_saved;
      l.tokens_in += r.tokens_in;
      l.tokens_out += r.tokens_out;
      l.cost_usd += r.cost_usd ?? 0;
      byLabel.set(lk, l);
    }
    const hourly = this.hourlyValue();
    const value = hourly != null ? (minutes / 60) * hourly : null;
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      entries: rows.length,
      workflow_runs: runs,
      tokens_in: tin,
      tokens_out: tout,
      cost_usd: cost,
      unpriced_entries: unpriced,
      minutes_saved: minutes,
      hours_saved: minutes / 60,
      value_saved: value,
      token_self_sufficiency: value != null && cost > 0 ? value / cost : null,
      by_provider: [...byProvider.values()],
      by_label: [...byLabel.values()],
    };
  }

  /** Summary for the week containing `d` (Monday to Monday, local time). */
  week(d = new Date()): LedgerSummary {
    const from = weekStart(d);
    const to = new Date(from);
    to.setDate(to.getDate() + 7);
    return this.summary(from, to);
  }
}
