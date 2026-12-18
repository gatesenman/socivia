import crypto from 'node:crypto';
import type { DB } from '../../db.js';
import { getSetting, setSetting } from '../../db.js';
import { newId } from '../../ids.js';
import { nowIso } from '../../config.js';
import type { SecretStore } from '../../secrets.js';
import type { Audit } from '../../auth/audit.js';
import type { Inbox } from '../../workflows/inbox.js';
import type { Mount } from '../mount.js';
import { checkOutboundUrl, plain } from '../net.js';

/**
 * A webhook: one address another product listens on (out), or one address of this app that
 * another product may post to (in).
 */
export interface Hook {
  id: string;
  direction: 'out' | 'in';
  name: string;
  entry_id: string | null;
  /** out: where the message is posted. */
  url: string | null;
  /** out: how the other side recognises this app. bearer: the secret as a bearer token. hmac: a signature of the body. none: nothing. */
  auth: 'bearer' | 'hmac' | 'none';
  created_at: string;
  last_at: string | null;
  /** The last result in a few words (an HTTP status, or why it failed). */
  last_result: string | null;
}

export const HOOK_LIMITS = { maxBody: 64 * 1024, perMinute: 30, timeoutMs: 20_000 };
/** The header that carries the signature of the body: "sha256=" and the hex HMAC-SHA256 under the shared secret. */
export const SIGNATURE_HEADER = 'x-signature-256';

const KEY = 'hooks';
const secretName = (id: string) => `hook:${id}:secret`;

export function sign(secret: string, body: string | Buffer): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
}

function same(a: string, b: string): boolean {
  const x = crypto.createHash('sha256').update(a).digest();
  const y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
}

/** The readable text of what a product posted: a common text field if there is one, else the whole payload. */
export function payloadText(raw: string, contentType: string): string {
  if (/json/i.test(contentType) || /^\s*[{[]/.test(raw)) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const k of ['text', 'message', 'content', 'body', 'summary', 'title']) {
          if (typeof parsed[k] === 'string' && parsed[k].trim()) return plain(parsed[k], 8000);
        }
      }
      return JSON.stringify(parsed, null, 1).slice(0, 8000);
    } catch {
      /* not JSON after all: keep it as text */
    }
  }
  return plain(raw, 8000);
}

export class HookRefused extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'HookRefused';
  }
}

/**
 * Webhooks in both directions. Outgoing ones are never called by a workflow or a model: a
 * message for one waits in the outbox like an email, and goes when the owner approves it (or
 * presses the test button themselves). Incoming ones need the hook's secret, and what arrives
 * is filed in the inbox as material from outside. It is never treated as an instruction.
 */
export class Hooks {
  private readonly seen = new Map<string, number[]>();

  constructor(private readonly db: DB, private readonly secrets: SecretStore, private readonly audit: Audit, private readonly inbox: Inbox) {}

  list(): Hook[] {
    return getSetting<Hook[]>(this.db, KEY, []);
  }

  get(id: string): Hook | null {
    return this.list().find((h) => h.id === id) ?? null;
  }

  private save(all: Hook[]) {
    setSetting(this.db, KEY, all);
  }

  private touch(id: string, result: string) {
    this.save(this.list().map((h) => (h.id === id ? { ...h, last_at: nowIso(), last_result: result.slice(0, 200) } : h)));
  }

  /** An outgoing webhook. `secret` is what the other product gave (or expects); it is kept in the secret store. */
  addOut(input: { name: string; entry_id?: string | null; url: string; auth?: Hook['auth']; secret?: string | null }): Hook {
    const url = checkOutboundUrl(String(input.url ?? '').trim());
    if (url.username || url.password) throw new Error('Put the secret in its own field, not in the address.');
    const auth: Hook['auth'] = input.auth === 'hmac' || input.auth === 'none' ? input.auth : input.secret ? 'bearer' : 'none';
    if (auth !== 'none' && !input.secret) throw new Error('This way of signing needs a secret.');
    const hook: Hook = { id: newId('hk'), direction: 'out', name: input.name.trim().slice(0, 120), entry_id: input.entry_id ?? null, url: url.toString(), auth, created_at: nowIso(), last_at: null, last_result: null };
    if (auth !== 'none') this.secrets.set(secretName(hook.id), input.secret!);
    this.save([hook, ...this.list()]);
    this.audit.log({ actor: 'owner', action: 'hook.add', target: hook.id, detail: { direction: 'out', name: hook.name, host: url.host } });
    return hook;
  }

  /** An incoming webhook. The secret is made here and returned once. */
  addIn(input: { name: string; entry_id?: string | null }): { hook: Hook; secret: string } {
    const hook: Hook = { id: newId('hk'), direction: 'in', name: input.name.trim().slice(0, 120), entry_id: input.entry_id ?? null, url: null, auth: 'bearer', created_at: nowIso(), last_at: null, last_result: null };
    const secret = `whk_${crypto.randomBytes(24).toString('base64url')}`;
    this.secrets.set(secretName(hook.id), secret);
    this.save([hook, ...this.list()]);
    this.audit.log({ actor: 'owner', action: 'hook.add', target: hook.id, detail: { direction: 'in', name: hook.name } });
    return { hook, secret };
  }

  remove(id: string): boolean {
    const all = this.list();
    if (!all.some((h) => h.id === id)) return false;
    this.secrets.delete(secretName(id));
    this.save(all.filter((h) => h.id !== id));
    this.seen.delete(id);
    this.audit.log({ actor: 'owner', action: 'hook.remove', target: id });
    return true;
  }

  /** Posts one message to an outgoing webhook. Only the outbox (after the owner's yes) and the owner's own test call this. */
  async send(id: string, message: { text: string; subject?: string | null; test?: boolean }): Promise<{ status: number }> {
    const hook = this.get(id);
    if (!hook || hook.direction !== 'out' || !hook.url) throw new Error('That webhook no longer exists.');
    const body = JSON.stringify({ text: message.text, subject: message.subject || undefined, test: message.test || undefined, sent_at: nowIso() });
    const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'homenode-webhook' };
    const secret = this.secrets.get(secretName(id));
    if (hook.auth === 'bearer' && secret) headers.authorization = `Bearer ${secret}`;
    if (hook.auth === 'hmac' && secret) headers[SIGNATURE_HEADER] = sign(secret, body);
    let res: Response;
    try {
      // No redirects: the message goes to the address the owner typed and nowhere else.
      res = await fetch(hook.url, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(HOOK_LIMITS.timeoutMs) });
    } catch (e) {
      const why = (e as Error).name === 'TimeoutError' ? 'No answer in time.' : 'Could not reach that address.';
      this.touch(id, why);
      throw new Error(why);
    }
    await res.arrayBuffer().catch(() => undefined);
    this.touch(id, `HTTP ${res.status}`);
    if (!res.ok) throw new Error(`The other side answered with HTTP ${res.status}.`);
    return { status: res.status };
  }

  private allow(id: string): boolean {
    const now = Date.now();
    const recent = (this.seen.get(id) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= HOOK_LIMITS.perMinute) {
      this.seen.set(id, recent);
      return false;
    }
    recent.push(now);
    this.seen.set(id, recent);
    return true;
  }

  /**
   * Something was posted to an incoming webhook. The caller proves it knows the secret either
   * as a bearer token or by signing the body. What it sent goes to the inbox as outside material.
   */
  receive(id: string, headers: Record<string, string | string[] | undefined>, raw: Buffer): { id: string } {
    const hook = this.get(id);
    // An unknown address gets the same answer as a wrong secret, and leaves no trace to fill the log with.
    if (!hook || hook.direction !== 'in') throw new HookRefused(401, 'Not accepted.');
    const refuse = (status: number, why: string): never => {
      this.audit.log({ actor: `hook:${id}`, action: 'hook.refused', target: id, detail: { why } });
      throw new HookRefused(status, status === 401 ? 'Not accepted.' : why);
    };
    const secret = this.secrets.get(secretName(id));
    const one = (name: string) => {
      const v = headers[name];
      return Array.isArray(v) ? v[0] ?? '' : v ?? '';
    };
    const bearer = /^Bearer\s+(.+)$/i.exec(one('authorization'))?.[1]?.trim() ?? one('x-hook-secret').trim();
    const signature = one(SIGNATURE_HEADER).trim();
    const proven = !!secret && ((!!bearer && same(bearer, secret)) || (!!signature && same(signature.toLowerCase(), sign(secret, raw))));
    if (!proven) refuse(401, 'wrong or missing secret');
    if (!this.allow(id)) refuse(429, 'Too many messages in a minute.');
    if (raw.length > HOOK_LIMITS.maxBody) refuse(413, 'Too large.');
    const text = payloadText(raw.toString('utf8'), one('content-type'));
    if (!text.trim()) refuse(400, 'Nothing to file.');
    const item = this.inbox.add({ channel: 'webhook', kind: 'forwarded', sender: hook.name, text });
    this.touch(id, 'received');
    this.audit.log({ actor: `hook:${id}`, action: 'hook.receive', target: item.id, detail: { name: hook.name, size: raw.length } });
    return { id: item.id };
  }
}

/** The door at /hook/<id>: another product posts something for the inbox. Needs that hook's own secret. */
export function hookMount(hooks: Hooks): Mount {
  const prefix = '/hook/';
  return {
    name: 'webhook',
    match: (pathname) => pathname.startsWith(prefix),
    async handle(c) {
      if (c.method !== 'POST') return c.send(405, { error: 'POST only.' }, { allow: 'POST' });
      // A web page open in a browser may not post here, with or without the secret.
      if (c.fetchSite && c.fetchSite !== 'none') return c.send(403, { error: 'Forbidden.' });
      if (Number(c.req.headers['content-length'] ?? 0) > HOOK_LIMITS.maxBody) return c.send(413, { error: 'Too large.' });
      try {
        const raw = await c.readBody(HOOK_LIMITS.maxBody);
        const filed = hooks.receive(decodeURIComponent(c.url.pathname.slice(prefix.length)), c.req.headers, raw);
        c.send(202, { ok: true, id: filed.id });
      } catch (e) {
        if (e instanceof HookRefused) return c.send(e.status, { error: e.message });
        throw e;
      }
    },
  };
}
