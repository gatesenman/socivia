import type { DB } from '../db.js';
import { newId } from '../ids.js';
import { nowIso } from '../config.js';
import type { Audit } from '../auth/audit.js';
import type { MailSender } from '../interop/model.js';

export interface OutboxItem {
  id: string;
  run_id: string | null;
  /** email: can be sent from here once approved. copy: the owner copies it and sends it themselves. webhook: posted to a webhook the owner set up, once approved. */
  channel: 'email' | 'copy' | 'webhook';
  recipient: string | null;
  subject: string | null;
  body: string;
  context: { regarding?: string; known_recipient?: boolean; error?: string; message_id?: string; hook_id?: string } | null;
  /** pending → sent | failed | done (copied by the owner) | dismissed */
  status: 'pending' | 'sent' | 'failed' | 'done' | 'dismissed';
  created_at: string;
  decided_at: string | null;
}

function row(r: any): OutboxItem {
  return { ...r, context: r.context ? JSON.parse(r.context) : null };
}

/** The outgoing webhooks, as far as the outbox needs them. */
export interface HookSender {
  /** The name of an outgoing webhook, or null when there is no such webhook. */
  name(id: string): string | null;
  send(id: string, message: { text: string; subject?: string | null }): Promise<{ status: number }>;
}

const ADDRESS = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

/**
 * Everything that would leave this computer in the owner's name waits here. Nothing is sent
 * until the owner approves that exact message; a workflow can only add drafts.
 */
export class Outbox {
  /** Set once the webhooks exist; without it no draft can go to a webhook. */
  hooks: HookSender | null = null;

  constructor(private readonly db: DB, private readonly audit: Audit, private readonly mail: MailSender | null) {}

  /** `hookId` makes it a draft for one of the owner's outgoing webhooks; the recipient shown is that webhook's name. */
  addDraft(d: { runId?: string | null; recipient?: string | null; subject?: string | null; body: string; regarding?: string; knownRecipient?: boolean; hookId?: string | null; by: string }): OutboxItem {
    const id = newId('out');
    const hookName = d.hookId ? this.hooks?.name(d.hookId) ?? null : null;
    if (d.hookId && !hookName) throw new Error('That webhook no longer exists.');
    const recipient = hookName ?? (d.recipient?.trim() || null);
    const channel: OutboxItem['channel'] = hookName ? 'webhook' : recipient && ADDRESS.test(recipient) ? 'email' : 'copy';
    this.db
      .prepare('INSERT INTO outbox(id, run_id, channel, recipient, subject, body, context, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, d.runId ?? null, channel, recipient, d.subject?.slice(0, 500) ?? null, d.body.slice(0, 20000), JSON.stringify({ regarding: d.regarding?.slice(0, 300), known_recipient: hookName ? true : !!d.knownRecipient, hook_id: hookName ? d.hookId : undefined }), 'pending', nowIso());
    this.audit.log({ actor: d.by, action: 'outbox.draft', target: id, detail: { channel, recipient } });
    return this.get(id)!;
  }

  get(id: string): OutboxItem | null {
    const r = this.db.prepare('SELECT * FROM outbox WHERE id = ?').get(id);
    return r ? row(r) : null;
  }

  list(status: OutboxItem['status'] | 'all' = 'pending', limit = 200): OutboxItem[] {
    const rows = status === 'all'
      ? this.db.prepare('SELECT * FROM outbox ORDER BY created_at DESC, id DESC LIMIT ?').all(limit)
      : this.db.prepare('SELECT * FROM outbox WHERE status = ? ORDER BY created_at DESC, id DESC LIMIT ?').all(status, limit);
    return (rows as any[]).map(row);
  }

  pendingCount(): number {
    return (this.db.prepare(`SELECT count(*) AS n FROM outbox WHERE status = 'pending'`).get() as { n: number }).n;
  }

  byRun(runId: string): OutboxItem[] {
    return (this.db.prepare('SELECT * FROM outbox WHERE run_id = ? ORDER BY created_at, id').all(runId) as any[]).map(row);
  }

  /** The owner edits a draft before deciding. */
  edit(id: string, patch: { recipient?: string | null; subject?: string | null; body?: string }): OutboxItem | null {
    const item = this.get(id);
    if (!item || item.status !== 'pending') return null;
    if (item.channel === 'webhook') {
      // Where a webhook draft goes is fixed; only its words can change.
      this.db.prepare('UPDATE outbox SET subject = ?, body = ? WHERE id = ?').run(patch.subject !== undefined ? patch.subject : item.subject, patch.body ?? item.body, id);
      return this.get(id);
    }
    const recipient = patch.recipient !== undefined ? patch.recipient?.trim() || null : item.recipient;
    const channel: OutboxItem['channel'] = recipient && ADDRESS.test(recipient) ? 'email' : 'copy';
    // An address the owner typed themselves counts as known.
    const context = { ...(item.context ?? {}), known_recipient: patch.recipient !== undefined && patch.recipient !== item.recipient ? true : item.context?.known_recipient };
    this.db.prepare('UPDATE outbox SET recipient = ?, subject = ?, body = ?, channel = ?, context = ? WHERE id = ?').run(recipient, patch.subject !== undefined ? patch.subject : item.subject, patch.body ?? item.body, channel, JSON.stringify(context), id);
    return this.get(id);
  }

  canSendEmail(): boolean {
    return !!this.mail?.configured();
  }

  /**
   * The owner's yes. For an email draft with sending set up, the message goes out now, exactly
   * as stored. A recipient who did not write to the owner needs `confirmNewRecipient` as well.
   * Otherwise the draft is marked done: the owner copied it and sends it themselves.
   */
  async approve(id: string, opts: { confirmNewRecipient?: boolean; send?: boolean } = {}): Promise<OutboxItem | null> {
    const item = this.get(id);
    if (!item || (item.status !== 'pending' && item.status !== 'failed')) return null;
    if (item.channel === 'webhook' && opts.send !== false) {
      const hookId = item.context?.hook_id ?? '';
      try {
        if (!this.hooks) throw new Error('That webhook no longer exists.');
        const sent = await this.hooks.send(hookId, { text: item.body, subject: item.subject });
        this.finish(id, 'sent', { ...(item.context ?? {}), error: undefined });
        this.audit.log({ actor: 'owner', action: 'send.outbound', target: id, detail: { channel: 'webhook', recipient: item.recipient, hook: hookId, status: sent.status } });
      } catch (e) {
        this.finish(id, 'failed', { ...(item.context ?? {}), error: (e as Error).message });
        this.audit.log({ actor: 'owner', action: 'send.failed', target: id, detail: { channel: 'webhook', recipient: item.recipient, hook: hookId, error: (e as Error).message } });
      }
      return this.get(id);
    }
    const wantsSend = opts.send !== false && item.channel === 'email' && this.canSendEmail();
    if (!wantsSend) {
      this.finish(id, 'done', item.context);
      this.audit.log({ actor: 'owner', action: 'outbox.done', target: id });
      return this.get(id);
    }
    if (!item.context?.known_recipient && !opts.confirmNewRecipient) {
      throw new NewRecipientError(item.recipient ?? '');
    }
    try {
      const sent = await this.mail!.send({ to: item.recipient!, subject: item.subject ?? '', body: item.body });
      this.finish(id, 'sent', { ...(item.context ?? {}), message_id: sent.messageId, error: undefined });
      this.audit.log({ actor: 'owner', action: 'send.outbound', target: id, detail: { channel: 'email', recipient: item.recipient, subject: item.subject } });
    } catch (e) {
      this.finish(id, 'failed', { ...(item.context ?? {}), error: (e as Error).message });
      this.audit.log({ actor: 'owner', action: 'send.failed', target: id, detail: { channel: 'email', recipient: item.recipient, error: (e as Error).message } });
    }
    return this.get(id);
  }

  dismiss(id: string): OutboxItem | null {
    const item = this.get(id);
    if (!item || item.status === 'sent') return null;
    this.finish(id, 'dismissed', item.context);
    this.audit.log({ actor: 'owner', action: 'outbox.dismiss', target: id });
    return this.get(id);
  }

  private finish(id: string, status: OutboxItem['status'], context: OutboxItem['context']) {
    this.db.prepare('UPDATE outbox SET status = ?, context = ?, decided_at = ? WHERE id = ?').run(status, JSON.stringify(context ?? {}), nowIso(), id);
  }
}

export class NewRecipientError extends Error {
  readonly code = 'new_recipient';
  constructor(readonly recipient: string) {
    super(`"${recipient}" did not write to you in the material this draft came from. Confirm the address to send.`);
    this.name = 'NewRecipientError';
  }
}
