import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';
import type { DB } from '../../db.js';
import { getSetting, setSetting } from '../../db.js';
import type { SecretStore } from '../../secrets.js';
import { isLoopbackHost, plain } from '../net.js';
import type { MailItem, MailSender, MailSource } from '../model.js';

export type { MailItem, MailSender, MailSource };

export interface MailSettings {
  imapHost?: string;
  imapPort?: number;
  /** Plain (unencrypted) connections are only accepted for this computer itself, for tests. */
  imapSecure?: boolean;
  smtpHost?: string;
  smtpPort?: number;
  smtpSecure?: boolean;
  user?: string;
  fromName?: string;
}

const SETTINGS = 'connector.mail';
const SECRET = 'connector:mail:password';

/**
 * Mail through the standards every mailbox offers: IMAP to read (the inbox is opened read
 * only, nothing is marked, moved or deleted) and SMTP to send. Sending is optional and only
 * ever happens from the outbox after the owner approved that exact message.
 * The password (an app password for Gmail, iCloud, Outlook and similar) is entered in the app
 * and kept in the secret store.
 */
export class Mailbox implements MailSource, MailSender {
  constructor(private readonly db: DB, private readonly secrets: SecretStore) {}

  settings(): MailSettings {
    return getSetting<MailSettings>(this.db, SETTINGS, {});
  }

  update(patch: MailSettings) {
    const next = { ...this.settings() };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      if (v === null || v === '') delete (next as any)[k];
      else (next as any)[k] = v;
    }
    for (const which of ['imap', 'smtp'] as const) {
      const host = next[`${which}Host`];
      if (host && next[`${which}Secure`] === false && !isLoopbackHost(host)) {
        throw new Error('Unencrypted mail connections are only accepted for this computer itself.');
      }
    }
    setSetting(this.db, SETTINGS, next);
  }

  setPassword(password: string | null) {
    if (password) this.secrets.set(SECRET, password);
    else this.secrets.delete(SECRET);
  }

  configured(): boolean {
    const s = this.settings();
    return !!(s.imapHost && s.user && this.secrets.get(SECRET));
  }

  canSend(): boolean {
    const s = this.settings();
    return !!(s.smtpHost && s.user && this.secrets.get(SECRET));
  }

  status() {
    const s = this.settings();
    return {
      ...s,
      has_password: !!this.secrets.get(SECRET),
      can_read: this.configured(),
      can_send: this.canSend(),
      last_ok: getSetting<string | null>(this.db, 'connector.mail.lastOk', null),
      last_error: getSetting<string | null>(this.db, 'connector.mail.lastError', null),
    };
  }

  async fetchSince(since: Date, limit = 30): Promise<MailItem[]> {
    if (!this.configured()) return [];
    const s = this.settings();
    const secure = s.imapSecure !== false;
    const client = new ImapFlow({
      host: s.imapHost!,
      port: s.imapPort ?? (secure ? 993 : 143),
      secure,
      auth: { user: s.user!, pass: this.secrets.get(SECRET)! },
      logger: false,
      socketTimeout: 60_000,
    });
    client.on('error', () => undefined);
    const out: MailItem[] = [];
    try {
      await client.connect();
      const lock = await client.getMailboxLock('INBOX', { readOnly: true });
      try {
        const found = await client.search({ since }, { uid: true });
        const uids = (found || []).slice(-limit);
        if (uids.length) {
          for await (const msg of client.fetch(uids, { uid: true, envelope: true, internalDate: true, source: { maxLength: 200_000 } }, { uid: true })) {
            const when = msg.internalDate ? new Date(msg.internalDate) : msg.envelope?.date ? new Date(msg.envelope.date) : new Date();
            // IMAP "since" only compares dates, so the time is checked here.
            if (when < since) continue;
            let body = '';
            try {
              const parsed = msg.source ? await simpleParser(msg.source, { skipImageLinks: true }) : null;
              body = parsed?.text || (typeof parsed?.html === 'string' ? parsed.html : '') || '';
            } catch {
              body = '';
            }
            const from = msg.envelope?.from?.[0];
            out.push({
              id: `imap:${msg.uid}`,
              from_name: plain(from?.name || '', 120),
              from_address: plain(from?.address || '', 200),
              subject: plain(msg.envelope?.subject || '(no subject)', 300),
              date: when.toISOString(),
              text: plain(body, 1500),
            });
          }
        }
      } finally {
        lock.release();
      }
      await client.logout();
      setSetting(this.db, 'connector.mail.lastOk', new Date().toISOString());
      setSetting(this.db, 'connector.mail.lastError', null);
    } catch (e) {
      try {
        client.close();
      } catch {
        /* already closed */
      }
      const message = (e as any)?.responseText || (e as Error).message || 'Could not read the mailbox.';
      setSetting(this.db, 'connector.mail.lastError', message);
      throw new Error(`Mail: ${message}`);
    }
    out.sort((a, b) => a.date.localeCompare(b.date));
    return out;
  }

  async send(msg: { to: string; subject: string; body: string }): Promise<{ messageId: string }> {
    if (!this.canSend()) throw new Error('Sending mail is not set up.');
    const s = this.settings();
    const secure = s.smtpSecure !== false;
    const port = s.smtpPort ?? (secure ? 465 : 587);
    const local = isLoopbackHost(s.smtpHost!);
    const transport = nodemailer.createTransport({
      host: s.smtpHost!,
      port,
      // Port 465 speaks TLS from the first byte; other ports upgrade with STARTTLS, which is required unless the server is this computer.
      secure: secure && port === 465,
      requireTLS: secure && port !== 465,
      ignoreTLS: !secure && local,
      auth: { user: s.user!, pass: this.secrets.get(SECRET)! },
      connectionTimeout: 20_000,
      socketTimeout: 60_000,
    });
    try {
      const info = await transport.sendMail({
        from: s.fromName ? { name: s.fromName, address: s.user! } : s.user!,
        to: msg.to,
        subject: msg.subject,
        text: msg.body,
      });
      return { messageId: String(info.messageId ?? '') };
    } finally {
      transport.close();
    }
  }
}
