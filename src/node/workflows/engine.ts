import type { DB } from '../db.js';
import { getSetting } from '../db.js';
import { newId } from '../ids.js';
import { nowIso } from '../config.js';
import type { ModelRouter } from '../models/router.js';
import type { Authz } from '../auth/authz.js';
import type { Passes } from '../auth/passes.js';
import type { Audit } from '../auth/audit.js';
import type { Ledger } from '../ledger/ledger.js';
import type { CalendarSource, MailSource, ToolSources } from '../interop/model.js';
import type { Memory } from '../vault/format.js';
import { extractJson, material, memoryBlock, UNTRUSTED_RULE } from '../chat/prompt.js';
import { BRAND } from '../../shared/brand.js';
import type { Inbox } from './inbox.js';
import type { Outbox } from './outbox.js';
import { OUTPUT_RULES, TEMPLATES, WORKFLOW_TYPES, type Gathered, type Schedule, type Template, type WorkflowOutput, type WorkflowType } from './templates.js';

export interface WorkflowConfig {
  /** Use this partner instead of the automatic choice. */
  partner?: string;
  /** Custom workflows: what to do, in the owner's words. */
  instruction?: string;
  /** Custom workflows: which material to read. */
  reads?: { mail?: boolean; calendar?: boolean; inbox?: boolean; memories?: boolean; tools?: boolean };
  /** Custom workflows: the owner's own figure for the minutes one run saves. */
  minutes?: number;
  /** An outgoing webhook: each run's result is drafted for it and waits in the outbox for the owner's yes. */
  deliver_hook?: string;
}

export interface Workflow {
  id: string;
  type: WorkflowType;
  name: string;
  enabled: boolean;
  schedule: Schedule;
  config: WorkflowConfig;
  last_run_at: string | null;
  created_at: string;
}

export interface Run {
  id: string;
  workflow_id: string;
  workflow_type: WorkflowType;
  started_at: string;
  finished_at: string | null;
  status: 'running' | 'ok' | 'error';
  output: WorkflowOutput | null;
  error: string | null;
  tokens_in: number;
  tokens_out: number;
  minutes_saved: number;
}

function rowToWorkflow(r: any): Workflow {
  return { ...r, enabled: !!r.enabled, schedule: JSON.parse(r.schedule), config: JSON.parse(r.config) };
}
function rowToRun(r: any): Run {
  return { ...r, output: r.output ? JSON.parse(r.output) : null };
}

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function cleanSchedule(s: unknown): Schedule {
  const v = s as any;
  if (v?.kind === 'daily' && TIME.test(v.time)) return { kind: 'daily', time: v.time };
  if (v?.kind === 'weekly' && TIME.test(v.time) && Number.isInteger(v.weekday) && v.weekday >= 0 && v.weekday <= 6) return { kind: 'weekly', weekday: v.weekday, time: v.time };
  return { kind: 'manual' };
}

/** The most recent moment at or before `now` when the schedule says the workflow should run. */
export function lastDue(schedule: Schedule, now: Date): Date | null {
  if (schedule.kind === 'manual') return null;
  const [h, m] = schedule.time.split(':').map(Number);
  const due = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m, 0, 0);
  if (schedule.kind === 'daily') {
    if (due > now) due.setDate(due.getDate() - 1);
    return due;
  }
  let back = (now.getDay() - schedule.weekday + 7) % 7;
  due.setDate(due.getDate() - back);
  if (due > now) due.setDate(due.getDate() - 7);
  return due;
}

function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function fmtTime(iso: string, allDay: boolean): string {
  const d = new Date(iso);
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return allDay ? `${day} (all day)` : `${day} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export interface EngineDeps {
  db: DB;
  router: ModelRouter;
  authz: Authz;
  passes: Passes;
  audit: Audit;
  ledger: Ledger;
  inbox: Inbox;
  outbox: Outbox;
  mail: MailSource;
  calendar: CalendarSource;
  /** Outside tools the owner connected. Optional so tests can leave it out. */
  tools?: ToolSources;
}

/** Runs workflows: gathers the material, asks one model, files the result, and never sends anything itself. */
export class WorkflowEngine {
  private timer: NodeJS.Timeout | null = null;
  private readonly running = new Set<string>();
  /** Called after each finished run, for example to tell the owner on Telegram. */
  onFinished: ((wf: Workflow, run: Run) => void) | null = null;

  constructor(private readonly d: EngineDeps) {}

  private locale(): 'zh' | 'en' {
    return getSetting<string>(this.d.db, 'locale', 'en') === 'zh' ? 'zh' : 'en';
  }

  /** The built-in workflows exist from the first start; only the daily digest is on. */
  ensureBuiltins() {
    const have = new Set((this.d.db.prepare('SELECT type FROM workflows').all() as { type: string }[]).map((r) => r.type));
    const loc = this.locale();
    for (const type of WORKFLOW_TYPES) {
      if (type === 'custom' || have.has(type)) continue;
      const t = TEMPLATES[type];
      this.d.db
        .prepare('INSERT INTO workflows(id, type, name, enabled, schedule, config, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(newId('wf'), type, t.name[loc], type === 'daily-digest' ? 1 : 0, JSON.stringify(t.schedule), '{}', nowIso());
    }
  }

  list(): Workflow[] {
    const order = (w: Workflow) => WORKFLOW_TYPES.indexOf(w.type);
    return (this.d.db.prepare('SELECT * FROM workflows ORDER BY created_at, id').all() as any[]).map(rowToWorkflow).sort((a, b) => order(a) - order(b));
  }

  get(id: string): Workflow | null {
    const r = this.d.db.prepare('SELECT * FROM workflows WHERE id = ?').get(id);
    return r ? rowToWorkflow(r) : null;
  }

  byType(type: WorkflowType): Workflow | null {
    const r = this.d.db.prepare('SELECT * FROM workflows WHERE type = ? ORDER BY created_at LIMIT 1').get(type);
    return r ? rowToWorkflow(r) : null;
  }

  createCustom(input: { name: string; instruction: string; schedule?: unknown; reads?: WorkflowConfig['reads']; partner?: string; minutes?: number; enabled?: boolean }): Workflow {
    const name = input.name.trim().slice(0, 100);
    const instruction = input.instruction.trim().slice(0, 4000);
    if (!name || !instruction) throw new Error('A custom workflow needs a name and what it should do.');
    const id = newId('wf');
    const config: WorkflowConfig = { instruction, reads: input.reads ?? { mail: true, calendar: true, inbox: true, memories: true }, partner: input.partner || undefined, minutes: input.minutes };
    this.d.db
      .prepare('INSERT INTO workflows(id, type, name, enabled, schedule, config, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, 'custom', name, input.enabled ? 1 : 0, JSON.stringify(cleanSchedule(input.schedule)), JSON.stringify(config), nowIso());
    this.d.audit.log({ actor: 'owner', action: 'workflow.create', target: id, detail: { name } });
    return this.get(id)!;
  }

  update(id: string, patch: { name?: string; enabled?: boolean; schedule?: unknown; config?: WorkflowConfig }): Workflow | null {
    const wf = this.get(id);
    if (!wf) return null;
    const config: WorkflowConfig = patch.config ? { ...wf.config, ...patch.config } : wf.config;
    // A value sent as null clears that setting (JSON cannot carry "undefined").
    for (const k of Object.keys(config) as (keyof WorkflowConfig)[]) if (config[k] === null) delete config[k];
    if (wf.type === 'custom' && !config.instruction?.trim()) throw new Error('A custom workflow needs what it should do.');
    this.d.db
      .prepare('UPDATE workflows SET name = ?, enabled = ?, schedule = ?, config = ? WHERE id = ?')
      .run((patch.name ?? wf.name).trim().slice(0, 100) || wf.name, (patch.enabled ?? wf.enabled) ? 1 : 0, JSON.stringify(patch.schedule !== undefined ? cleanSchedule(patch.schedule) : wf.schedule), JSON.stringify(config), id);
    return this.get(id);
  }

  remove(id: string): boolean {
    const wf = this.get(id);
    if (!wf || wf.type !== 'custom') return false;
    this.d.db.prepare('DELETE FROM workflows WHERE id = ?').run(id);
    this.d.audit.log({ actor: 'owner', action: 'workflow.delete', target: id });
    return true;
  }

  runs(opts: { workflowId?: string; type?: WorkflowType; limit?: number } = {}): Run[] {
    const limit = Math.min(Math.max(opts.limit ?? 30, 1), 200);
    const rows = opts.workflowId
      ? this.d.db.prepare('SELECT * FROM runs WHERE workflow_id = ? ORDER BY started_at DESC, id DESC LIMIT ?').all(opts.workflowId, limit)
      : opts.type
        ? this.d.db.prepare('SELECT * FROM runs WHERE workflow_type = ? ORDER BY started_at DESC, id DESC LIMIT ?').all(opts.type, limit)
        : this.d.db.prepare('SELECT * FROM runs ORDER BY started_at DESC, id DESC LIMIT ?').all(limit);
    return (rows as any[]).map(rowToRun);
  }

  getRun(id: string): Run | null {
    const r = this.d.db.prepare('SELECT * FROM runs WHERE id = ?').get(id);
    return r ? rowToRun(r) : null;
  }

  /** The owner corrects how many minutes a run really saved. */
  setRunMinutes(runId: string, minutes: number): Run | null {
    const m = Math.max(0, Math.min(Number(minutes) || 0, 24 * 60));
    if (this.d.db.prepare('UPDATE runs SET minutes_saved = ? WHERE id = ?').run(m, runId).changes === 0) return null;
    this.d.ledger.setMinutesByRef(runId, m);
    return this.getRun(runId);
  }

  private template(wf: Workflow): Template {
    const base = TEMPLATES[wf.type];
    if (wf.type !== 'custom') return base;
    const reads = wf.config.reads ?? {};
    return {
      ...base,
      mail: reads.mail ? 'since-last' : null,
      calendar: reads.calendar ? 'today' : null,
      inbox: !!reads.inbox,
      tools: !!reads.tools,
      instruction: `The owner set up this workflow with these words: """${wf.config.instruction ?? ''}""" Put the result in "result", one line per item.`,
      minutes: () => wf.config.minutes ?? 5,
    };
  }

  private async gather(wf: Workflow, t: Template, now: Date): Promise<Gathered> {
    const g: Gathered = { emails: [], events: [], forwarded: [], tools: [], facts: [], problems: [] };
    if (t.mail && this.d.mail.configured()) {
      const dayAgo = new Date(now.getTime() - 24 * 3600_000);
      const weekAgo = new Date(now.getTime() - 7 * 24 * 3600_000);
      const last = wf.last_run_at ? new Date(wf.last_run_at) : null;
      // Never further back than three days for "since last run", so a long break does not flood one run.
      const since = t.mail === 'week' ? weekAgo : last && last > new Date(now.getTime() - 3 * 24 * 3600_000) ? last : dayAgo;
      try {
        g.emails = await this.d.mail.fetchSince(since, t.mail === 'week' ? 60 : 30);
      } catch (e) {
        g.problems.push((e as Error).message);
      }
    }
    if (t.calendar && this.d.calendar.configured()) {
      const from = t.calendar === 'week' ? new Date(startOfDay(now).getTime() - 6 * 24 * 3600_000) : t.calendar === 'next-day' ? now : startOfDay(now);
      const to = t.calendar === 'next-day' ? new Date(now.getTime() + 24 * 3600_000) : new Date(startOfDay(now).getTime() + 24 * 3600_000);
      try {
        g.events = await this.d.calendar.eventsBetween(from, to);
      } catch (e) {
        g.problems.push(`Calendar: ${(e as Error).message}`);
      }
    }
    if (t.inbox) g.forwarded = this.d.inbox.list({ pendingOnly: true, limit: 50 }).reverse();
    if (t.tools && this.d.tools) {
      for (const src of this.d.tools.enabled()) {
        try {
          const lines = await this.d.tools.read(src.id, `workflow:${wf.type}`);
          if (lines.length) g.tools.push({ name: src.name, lines });
        } catch (e) {
          g.problems.push((e as Error).message);
        }
      }
    }
    if (t.ledger) {
      const w = this.d.ledger.week(now);
      g.facts.push(`Workflow runs this week: ${w.workflow_runs}`);
      g.facts.push(`Minutes saved this week (estimate): ${Math.round(w.minutes_saved)}`);
      g.facts.push(`Tokens used this week: ${w.tokens_in} in, ${w.tokens_out} out`);
      g.facts.push(`Model cost this week: about $${w.cost_usd.toFixed(2)}${w.unpriced_entries ? ' (some models have no price set)' : ''}`);
      const added = (this.d.db.prepare('SELECT count(*) AS n FROM memories WHERE created_at >= ?').get(new Date(now.getTime() - 7 * 24 * 3600_000).toISOString()) as { n: number }).n;
      g.facts.push(`Memories added this week: ${added}`);
    }
    return g;
  }

  /** Runs one workflow now. Never throws for a failed run: the run row carries the error. */
  async run(workflowId: string, trigger: 'manual' | 'schedule' = 'manual', now = new Date()): Promise<Run> {
    const wf = this.get(workflowId);
    if (!wf) throw new Error('No such workflow.');
    if (this.running.has(wf.id)) throw new Error('This workflow is already running.');
    this.running.add(wf.id);
    const runId = newId('run');
    this.d.db.prepare('INSERT INTO runs(id, workflow_id, workflow_type, started_at, status) VALUES (?, ?, ?, ?, ?)').run(runId, wf.id, wf.type, now.toISOString(), 'running');
    const actor = `workflow:${wf.type}`;
    try {
      const t = this.template(wf);
      const g = await this.gather(wf, t, now);
      const output: WorkflowOutput = { summary: '', sections: [], drafts: [], problems: g.problems, counts: { emails: g.emails.length, events: g.events.length, forwarded: g.forwarded.length, memories: 0, tools: g.tools.length } };
      let tokensIn = 0;
      let tokensOut = 0;
      let providerId: string | null = null;
      let model: string | null = null;
      const nothing = g.emails.length + g.events.length + g.forwarded.length + g.tools.length + g.facts.length === 0 && wf.type !== 'custom';

      if (nothing) {
        output.summary = this.locale() === 'zh' ? '这次没有新的邮件、日程或转来的消息。' : 'No new mail, events or forwarded messages this time.';
      } else {
        providerId = wf.config.partner && this.d.router.get(wf.config.partner).configured() ? wf.config.partner : this.d.router.pick(t.weight);
        const provider = this.d.router.get(providerId);
        const wantsMemories = wf.type !== 'custom' || wf.config.reads?.memories !== false;
        let memories: Memory[] = [];
        if (wantsMemories) {
          const pass = this.d.passes.ensureDefault('workflow', wf.type === 'custom' ? wf.id : wf.type, wf.name);
          const query = [...g.events.map((e) => e.title), ...g.emails.map((m) => `${m.subject} ${m.from_name}`), ...g.forwarded.map((f) => f.text.slice(0, 80)), wf.config.instruction ?? ''].join(' ').slice(0, 2000);
          if (pass && query.trim()) {
            memories = (await this.d.authz.recall(pass, query, { limit: 8, runsLocally: provider.runsLocally, purpose: actor })).map((h) => h.memory);
          }
        }
        output.counts.memories = memories.length;

        const system = [
          `You run the "${wf.name}" workflow inside ${BRAND.name}, the owner's personal AI workbench. task=${wf.type}`,
          `Today is ${fmtTime(now.toISOString(), false)}. Write in ${this.locale() === 'zh' ? 'Chinese' : 'English'}, except draft replies, which use the language of the message they answer.`,
          t.instruction,
          'You only prepare. You cannot send, book, pay or change anything; the owner reviews everything first.',
          UNTRUSTED_RULE,
          OUTPUT_RULES(t),
          'Background about the owner, only what relates to this run:',
          memoryBlock(memories),
        ].join('\n\n');
        const blocks: string[] = [];
        if (t.calendar) blocks.push(material('calendar', g.events.map((e) => `${fmtTime(e.start, e.all_day)} ${e.title}${e.location ? ` @ ${e.location}` : ''}`)));
        if (t.mail) blocks.push(material('emails', g.emails.map((m) => `From ${m.from_name || '(no name)'} (${m.from_address}) | Subject: ${m.subject} | ${fmtTime(m.date, false)} | ${m.text}`)));
        if (t.inbox) blocks.push(material('forwarded', g.forwarded.map((f) => `From ${f.sender || 'unknown'}: ${f.text}`)));
        for (const src of g.tools) blocks.push(material('material', [`Source: ${src.name}`, ...src.lines]));
        if (g.facts.length) blocks.push(material('facts', g.facts));

        const result = await this.d.router.chat(providerId, { system, messages: [{ role: 'user', content: blocks.join('\n\n') || '(no material)' }] });
        tokensIn = result.tokensIn;
        tokensOut = result.tokensOut;
        model = result.model;
        if (!provider.runsLocally) {
          this.d.audit.log({ actor, action: 'send.model', target: `partner:${providerId}`, detail: { model, run: runId, memory_ids: memories.map((m) => m.id), emails: g.emails.length, events: g.events.length, forwarded: g.forwarded.length } });
        }

        const parsed = extractJson<any>(result.text);
        if (parsed && typeof parsed === 'object') {
          output.summary = String(parsed.summary ?? '').slice(0, 2000);
          const sections = Array.isArray(parsed.sections) ? parsed.sections : [];
          for (const key of t.sections) {
            const found = sections.find((s: any) => s?.key === key);
            const items = (Array.isArray(found?.items) ? found.items : Array.isArray(parsed[key]) ? parsed[key] : []).map((x: unknown) => String(x).slice(0, 1000)).filter(Boolean).slice(0, 50);
            output.sections.push({ key, items });
          }
          if (t.drafts && Array.isArray(parsed.drafts)) {
            output.drafts = parsed.drafts
              .filter((x: any) => x && typeof x.body === 'string' && x.body.trim())
              .slice(0, 10)
              .map((x: any) => ({ to: String(x.to ?? '').trim().slice(0, 300), subject: String(x.subject ?? '').slice(0, 300), body: String(x.body).slice(0, 8000), regarding: String(x.regarding ?? '').slice(0, 300) }));
          }
        } else {
          // The model did not follow the format: keep its words rather than lose the run.
          output.summary = result.text.trim().slice(0, 4000);
          output.sections = t.sections.map((key) => ({ key, items: [] }));
        }
        output.partner = providerId;
        output.model = model;

        // Drafts wait in the outbox. A recipient counts as known only when that exact address wrote to the owner in this run's mail.
        const known = new Set(g.emails.map((m) => m.from_address.toLowerCase()).filter(Boolean));
        for (const dft of output.drafts) {
          this.d.outbox.addDraft({ runId, recipient: dft.to || null, subject: dft.subject || null, body: dft.body, regarding: dft.regarding, knownRecipient: !!dft.to && known.has(dft.to.toLowerCase()), by: actor });
        }
        if (t.inbox && wf.type === 'daily-digest') this.d.inbox.markProcessed(g.forwarded.map((f) => f.id), runId);
        if (wf.config.deliver_hook && output.summary.trim()) {
          const lines = [output.summary.trim(), ...output.sections.filter((s) => s.items.length).flatMap((s) => ['', `${s.title || s.key}:`, ...s.items.map((i) => `- ${i}`)])];
          try {
            this.d.outbox.addDraft({ runId, hookId: wf.config.deliver_hook, subject: wf.name, body: lines.join('\n'), by: actor });
          } catch (e) {
            output.problems.push((e as Error).message);
          }
        }
      }

      const minutes = nothing ? 0 : Math.round(t.minutes(g, output) * 10) / 10;
      const finished = nowIso();
      this.d.db
        .prepare('UPDATE runs SET finished_at = ?, status = ?, output = ?, tokens_in = ?, tokens_out = ?, minutes_saved = ? WHERE id = ?')
        .run(finished, 'ok', JSON.stringify(output), tokensIn, tokensOut, minutes, runId);
      this.d.db.prepare('UPDATE workflows SET last_run_at = ? WHERE id = ?').run(now.toISOString(), wf.id);
      this.d.ledger.record({ kind: 'workflow', ref: runId, label: wf.type === 'custom' ? wf.name : wf.type, provider: providerId, model, tokensIn, tokensOut, minutesSaved: minutes });
      this.d.audit.log({ actor, action: 'workflow.run', target: runId, detail: { trigger, ...output.counts, drafts: output.drafts.length } });
    } catch (e) {
      this.d.db.prepare('UPDATE runs SET finished_at = ?, status = ?, error = ? WHERE id = ?').run(nowIso(), 'error', (e as Error).message.slice(0, 2000), runId);
      // A scheduled run that failed is not retried every 30 seconds: it waits for the next due time or a manual run.
      if (trigger === 'schedule') this.d.db.prepare('UPDATE workflows SET last_run_at = ? WHERE id = ?').run(now.toISOString(), wf.id);
      this.d.audit.log({ actor, action: 'workflow.error', target: runId, detail: { trigger, error: (e as Error).message.slice(0, 500) } });
    } finally {
      this.running.delete(wf.id);
    }
    const run = this.getRun(runId)!;
    try {
      this.onFinished?.(this.get(wf.id)!, run);
    } catch {
      /* a failed notice does not fail the run */
    }
    return run;
  }

  /** Workflows whose time has come and that have not run since. */
  due(now = new Date()): Workflow[] {
    return this.list().filter((wf) => {
      if (!wf.enabled || this.running.has(wf.id)) return false;
      const due = lastDue(wf.schedule, now);
      if (!due) return false;
      const since = new Date(wf.last_run_at ?? wf.created_at);
      return since < due;
    });
  }

  async tick(now = new Date()): Promise<Run[]> {
    const out: Run[] = [];
    for (const wf of this.due(now)) {
      try {
        out.push(await this.run(wf.id, 'schedule', now));
      } catch {
        /* already running */
      }
    }
    return out;
  }

  start(intervalMs = 30_000) {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick().catch(() => undefined), intervalMs);
    this.timer.unref();
    void this.tick().catch(() => undefined);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
