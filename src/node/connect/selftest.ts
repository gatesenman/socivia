import type { App } from '../app.js';
import type { Link } from './links.js';

/**
 * The result of checking one connection. `code` names what was found, for the page to put into
 * words; `info` carries the few facts that go with it (a time, a status, the first words of an answer).
 */
export interface LinkCheck {
  ok: boolean;
  code: string;
  info?: Record<string, string | number | null>;
}

/**
 * Checks one connection the way that fits what carries it. Where the other product calls in
 * (a pass, an incoming webhook) nothing can be sent to it, so the check says whether the door is
 * open and when it was last used. Where this app calls out, the check makes one small real call:
 * a one-line question to a partner, a test line to a webhook, one read of an outside tool.
 * The owner starts every check; nothing here runs by itself.
 */
export async function checkLink(app: App, link: Link): Promise<LinkCheck> {
  if (link.ref_type === 'pass') {
    const pass = app.passes.get(link.ref_id);
    if (!pass || !pass.active) return { ok: false, code: 'pass.closed' };
    const last = app.audit.list({ actor: `${pass.holder_type}:${pass.holder_id}`, limit: 1 }).items[0];
    return last ? { ok: true, code: 'pass.used', info: { when: last.ts } } : { ok: true, code: 'pass.unused' };
  }
  if (link.ref_type === 'partner') {
    if (!app.partners.get(link.ref_id)) return { ok: false, code: 'gone' };
    const r = await app.partners.test(link.ref_id);
    return r.ok ? { ok: true, code: 'partner.ok', info: { text: (r.text ?? '').slice(0, 120) } } : { ok: false, code: 'partner.fail', info: { error: r.error ?? '' } };
  }
  if (link.ref_type === 'hook_out') {
    const hook = app.hooks.get(link.ref_id);
    if (!hook) return { ok: false, code: 'gone' };
    try {
      const r = await app.hooks.send(hook.id, { text: 'Connection check.', test: true });
      app.audit.log({ actor: 'owner', action: 'send.outbound', target: hook.id, detail: { channel: 'webhook', recipient: hook.name, test: true, status: r.status } });
      return { ok: true, code: 'hook.sent', info: { status: r.status } };
    } catch (e) {
      return { ok: false, code: 'hook.fail', info: { error: (e as Error).message } };
    }
  }
  if (link.ref_type === 'hook_in') {
    const hook = app.hooks.get(link.ref_id);
    if (!hook) return { ok: false, code: 'gone' };
    return hook.last_at ? { ok: true, code: 'hookin.received', info: { when: hook.last_at } } : { ok: true, code: 'hookin.waiting' };
  }
  if (link.ref_type === 'source') {
    const src = app.sources.get(link.ref_id);
    if (!src) return { ok: false, code: 'gone' };
    if (src.auth === 'oauth' && !app.sources.signedIn(src.id)) return { ok: false, code: 'source.signin' };
    try {
      if (!src.tool || !src.enabled) {
        const tools = await app.sources.tools(src.id);
        return { ok: false, code: 'source.unset', info: { tools: tools.length } };
      }
      const lines = await app.sources.read(src.id, 'owner');
      return { ok: true, code: 'source.ok', info: { lines: lines.length } };
    } catch (e) {
      return { ok: false, code: 'source.fail', info: { error: (e as Error).message } };
    }
  }
  if (link.ref_type === 'address') {
    return app.outbox.canSendEmail() ? { ok: true, code: 'email.ready', info: { address: link.ref_id } } : { ok: false, code: 'email.nomail' };
  }
  return { ok: false, code: 'gone' };
}
