import type { DB } from '../db.js';
import { nowIso } from '../config.js';

export interface AuditEntry {
  id: number;
  ts: string;
  actor: string;
  action: string;
  target: string | null;
  domain: string | null;
  detail: Record<string, unknown> | null;
}

/**
 * The operation log. Every read or write of memories by anyone other than the owner looking at
 * their own screen, every change the owner makes, and every message that leaves this computer
 * is written here. Memory content itself is not copied into the log.
 */
export class Audit {
  constructor(private readonly db: DB) {}

  log(entry: { actor: string; action: string; target?: string | null; domain?: string | null; detail?: Record<string, unknown> | null }): void {
    this.db
      .prepare('INSERT INTO audit(ts, actor, action, target, domain, detail) VALUES (?, ?, ?, ?, ?, ?)')
      .run(nowIso(), entry.actor, entry.action, entry.target ?? null, entry.domain ?? null, entry.detail ? JSON.stringify(entry.detail) : null);
  }

  list(opts: { limit?: number; offset?: number; action?: string; actor?: string } = {}): { items: AuditEntry[]; total: number } {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 1000);
    const offset = Math.max(opts.offset ?? 0, 0);
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.action) {
      where.push('action LIKE ?');
      params.push(opts.action + '%');
    }
    if (opts.actor) {
      where.push('actor LIKE ?');
      params.push(opts.actor + '%');
    }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (this.db.prepare(`SELECT count(*) AS n FROM audit ${w}`).get(...params) as { n: number }).n;
    const rows = this.db.prepare(`SELECT * FROM audit ${w} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset) as any[];
    return { items: rows.map((r) => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null })), total };
  }
}
