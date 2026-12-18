import type { DB } from '../db.js';
import { newId } from '../ids.js';
import { nowIso } from '../config.js';

export interface InboxItem {
  id: string;
  channel: string;
  /** forwarded: a message from someone else the owner passed on. note: the owner's own note. */
  kind: 'forwarded' | 'note';
  sender: string | null;
  text: string;
  received_at: string;
  processed_run_id: string | null;
}

/** Things the owner sent in to be dealt with later, such as messages forwarded from Telegram. */
export class Inbox {
  constructor(private readonly db: DB) {}

  add(item: { channel: string; kind?: 'forwarded' | 'note'; sender?: string | null; text: string }): InboxItem {
    const id = newId('in');
    this.db.prepare('INSERT INTO inbox(id, channel, kind, sender, text, received_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, item.channel, item.kind ?? 'forwarded', item.sender ?? null, item.text.slice(0, 8000), nowIso());
    return this.get(id)!;
  }

  get(id: string): InboxItem | null {
    return (this.db.prepare('SELECT * FROM inbox WHERE id = ?').get(id) as InboxItem | undefined) ?? null;
  }

  list(opts: { pendingOnly?: boolean; limit?: number } = {}): InboxItem[] {
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);
    return (opts.pendingOnly
      ? this.db.prepare('SELECT * FROM inbox WHERE processed_run_id IS NULL ORDER BY received_at DESC, id DESC LIMIT ?').all(limit)
      : this.db.prepare('SELECT * FROM inbox ORDER BY received_at DESC, id DESC LIMIT ?').all(limit)) as InboxItem[];
  }

  pendingCount(): number {
    return (this.db.prepare('SELECT count(*) AS n FROM inbox WHERE processed_run_id IS NULL').get() as { n: number }).n;
  }

  markProcessed(ids: string[], runId: string) {
    const stmt = this.db.prepare('UPDATE inbox SET processed_run_id = ? WHERE id = ?');
    this.db.transaction(() => ids.forEach((id) => stmt.run(runId, id)))();
  }

  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM inbox WHERE id = ?').run(id).changes > 0;
  }
}
