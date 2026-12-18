import type { App } from '../app.js';
import { getSetting, setSetting } from '../db.js';
import { BRAND } from '../../shared/brand.js';
import { DOMAINS, SENSITIVE_DOMAINS, VISIBILITIES, MemoryInputSchema, MemoryPatchSchema } from '../vault/format.js';
import { ProviderError } from '../interop/model.js';
import { fillParams, openMarks } from '../interop/recipes.js';
import { AccessDenied } from '../auth/authz.js';
import { NewRecipientError } from '../workflows/outbox.js';
import { checkLink } from '../connect/selftest.js';
import { TEMPLATES, WORKFLOW_TYPES } from '../workflows/templates.js';
import { DEFAULT_DOMAINS } from '../auth/passes.js';
import { weekStart } from '../ledger/ledger.js';
import { appDir } from '../config.js';

export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
  }
}

export interface Ctx {
  app: App;
  params: Record<string, string>;
  query: URLSearchParams;
  body: any;
}

type Handler = (c: Ctx) => unknown | Promise<unknown>;
interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  handler: Handler;
}

const routes: Route[] = [];
function route(method: string, path: string, handler: Handler) {
  const keys: string[] = [];
  const pattern = new RegExp(`^${path.replace(/:(\w+)/g, (_m, k) => (keys.push(k), '([^/]+)'))}$`);
  routes.push({ method, pattern, keys, handler });
}

const need = <T>(v: T | null | undefined, what = 'Not found'): T => {
  if (v == null || (v as unknown) === false) throw new HttpError(404, what);
  return v;
};
const int = (v: string | null, d: number) => (v != null && /^\d+$/.test(v) ? Number(v) : d);
const str = (v: unknown, max = 10000): string => (typeof v === 'string' ? v.slice(0, max) : '');

/** The owner's values for the {UPPER_CASE} marks of a recipe. */
const marks = (v: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (v && typeof v === 'object' && !Array.isArray(v)) for (const [k, x] of Object.entries(v).slice(0, 30)) if (typeof x === 'string') out[k.slice(0, 41)] = x.slice(0, 301);
  return out;
};

function counts(app: App) {
  return { memories: app.vault.count(), proposals: app.proposals.pendingCount(), outbox: app.outbox.pendingCount(), inbox: app.inbox.pendingCount() };
}

// ---- directory of agent products ----
route('GET', '/api/catalog', ({ app, query }) => ({ summary: app.catalog.summary(), items: app.catalog.list({ q: query.get('q') ?? undefined, route: query.get('route') ?? undefined, status: query.get('status') ?? undefined }) }));
route('GET', '/api/catalog/:id', ({ app, params }) => need(app.catalog.get(params.id)));

// ---- connections made from the directory (or to a product outside it) ----
/** The product a connection is for: a directory entry, or just a name the owner typed. */
function linkTarget(app: App, body: any): { entry_id: string | null; name: string } {
  const entry = body.entry_id ? need(app.catalog.get(str(body.entry_id, 100)), 'No such product in the directory.') : null;
  const name = (entry?.name ?? str(body.name, 120)).trim();
  if (!name) throw new HttpError(400, 'Say which product this is for.');
  return { entry_id: entry?.id ?? null, name };
}
/** Whether the thing that carries a connection still works. */
function linkAlive(app: App, l: { ref_type: string; ref_id: string }): boolean {
  if (l.ref_type === 'pass') return !!app.passes.get(l.ref_id)?.active;
  if (l.ref_type === 'partner') return !!app.partners.get(l.ref_id);
  if (l.ref_type === 'hook_out' || l.ref_type === 'hook_in') return !!app.hooks.get(l.ref_id);
  if (l.ref_type === 'source') return !!app.sources.get(l.ref_id);
  return true;
}
/** Takes down whatever carries a connection. */
function linkTeardown(app: App, l: { ref_type: string; ref_id: string }) {
  if (l.ref_type === 'pass') app.passes.revoke(l.ref_id);
  if (l.ref_type === 'partner') app.partners.remove(l.ref_id);
  if (l.ref_type === 'hook_out' || l.ref_type === 'hook_in') app.hooks.remove(l.ref_id);
  if (l.ref_type === 'source') app.sources.remove(l.ref_id);
}
route('GET', '/api/links', ({ app }) => ({
  items: app.links.list().map((l) => ({ ...l, alive: linkAlive(app, l), needs_signin: l.ref_type === 'source' && app.sources.get(l.ref_id)?.auth === 'oauth' && !app.sources.signedIn(l.ref_id) })),
}));
/** Route "memory" (and the routes where the other product calls in): issue a pass with a token for that product. */
route('POST', '/api/links/pass', ({ app, body }) => {
  const target = linkTarget(app, body);
  const routeName = ['memory', 'acp', 'agui'].includes(body.route) ? (body.route as string) : 'memory';
  const { pass, token } = app.passes.issue({ holder_type: 'tool', holder_name: target.name, domains: Array.isArray(body.domains) ? body.domains : DEFAULT_DOMAINS, can_propose: body.can_propose !== false, with_token: true });
  const link = app.links.add({ ...target, route: routeName, ref_type: 'pass', ref_id: pass.id });
  app.audit.log({ actor: 'owner', action: 'link.add', target: link.id, detail: { product: target.name, route: routeName } });
  return { link, pass, token };
});
/** Route "email": remember the address of a product's agent, typed by the owner. Nothing is sent by saving it. */
route('POST', '/api/links/email', ({ app, body }) => {
  const target = linkTarget(app, body);
  const address = str(body.address, 320).trim();
  if (!/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(address)) throw new HttpError(400, 'That is not an email address.');
  const link = app.links.add({ ...target, route: 'email', ref_type: 'address', ref_id: address });
  app.audit.log({ actor: 'owner', action: 'link.add', target: link.id, detail: { product: target.name, route: 'email' } });
  return { link };
});
/** The owner writes to that address and presses Send: that press is the yes for this one message. */
route('POST', '/api/links/:id/email', async ({ app, params, body }) => {
  const link = need(app.links.get(params.id));
  if (link.ref_type !== 'address') throw new HttpError(400, 'This connection is not an email address.');
  if (!app.outbox.canSendEmail()) throw new HttpError(400, 'Set up your mailbox in Settings first.', 'no_mail');
  const text = str(body.body, 20000).trim();
  if (!text) throw new HttpError(400, 'Write the message first.');
  const draft = app.outbox.addDraft({ recipient: link.ref_id, subject: str(body.subject, 300) || null, body: text, knownRecipient: true, by: 'owner' });
  return need(await app.outbox.approve(draft.id, {}));
});
/** Checks one connection. See connect/selftest.ts for what each kind of check does. */
route('POST', '/api/links/:id/test', async ({ app, params }) => checkLink(app, need(app.links.get(params.id))));
route('DELETE', '/api/links/:id', ({ app, params }) => {
  const link = need(app.links.get(params.id));
  linkTeardown(app, link);
  app.links.remove(link.id);
  app.audit.log({ actor: 'owner', action: 'link.remove', target: link.id, detail: { product: link.name, route: link.route } });
  return { ok: true };
});

// ---- the interop layer, as the pages see it: which adapters exist, and what an address looks like ----
route('GET', '/api/interop/adapters', ({ app }) => ({ items: app.partners.specs() }));
/** Looks at what the owner pasted and says which routes fit. Nothing is saved and nothing from the vault is sent. */
route('POST', '/api/interop/detect', async ({ app, body }) => app.detector.detect(str(body.input, 2100), str(body.key, 2000) || null));

// ---- partners the owner adds: other agent products reached by an open route ----
route('GET', '/api/custom-partners', ({ app }) => ({ items: app.partners.list().map((p) => app.partners.view(p)), kinds: app.partners.kindNames() }));
route('POST', '/api/custom-partners', ({ app, body }) => {
  const target = linkTarget(app, body);
  const kind = str(body.kind, 40);
  const partner = app.partners.create({ kind, name: target.name, entry_id: target.entry_id, local: body.local === true, config: body.config && typeof body.config === 'object' ? body.config : {}, params: marks(body.params), key: typeof body.key === 'string' ? body.key.slice(0, 2000) : null });
  const link = app.links.add({ ...target, route: kind, ref_type: 'partner', ref_id: partner.id });
  app.audit.log({ actor: 'owner', action: 'link.add', target: link.id, detail: { product: target.name, route: kind } });
  return { partner: app.partners.view(partner), link };
});
route('PUT', '/api/custom-partners/:id', ({ app, params, body }) => {
  need(app.partners.get(params.id));
  const partner = app.partners.update(params.id, {
    name: typeof body.name === 'string' ? body.name : undefined,
    local: typeof body.local === 'boolean' ? body.local : undefined,
    config: body.config && typeof body.config === 'object' ? body.config : undefined,
    key: 'key' in body ? (body.key ? str(body.key, 2000) : null) : undefined,
  });
  return { partner: app.partners.view(partner) };
});
route('POST', '/api/custom-partners/:id/test', async ({ app, params }) => {
  need(app.partners.get(params.id));
  return app.partners.test(params.id);
});

// ---- webhooks: an address of another product this app may post to (after the owner's yes), or one of this app that it may post to ----
route('GET', '/api/hooks', ({ app }) => ({ items: app.hooks.list() }));
route('POST', '/api/hooks', ({ app, body }) => {
  const target = linkTarget(app, body);
  if (body.direction === 'in') {
    const { hook, secret } = app.hooks.addIn({ name: target.name, entry_id: target.entry_id });
    const link = app.links.add({ ...target, route: 'webhook', ref_type: 'hook_in', ref_id: hook.id });
    app.audit.log({ actor: 'owner', action: 'link.add', target: link.id, detail: { product: target.name, route: 'webhook', direction: 'in' } });
    return { hook, link, secret, path: `/hook/${hook.id}` };
  }
  const hook = app.hooks.addOut({ name: target.name, entry_id: target.entry_id, url: str(body.url, 2000), auth: body.auth, secret: typeof body.secret === 'string' && body.secret ? body.secret.slice(0, 2000) : null });
  const link = app.links.add({ ...target, route: 'webhook', ref_type: 'hook_out', ref_id: hook.id });
  app.audit.log({ actor: 'owner', action: 'link.add', target: link.id, detail: { product: target.name, route: 'webhook', direction: 'out' } });
  return { hook, link };
});
/** The owner presses "send a test" themselves: one fixed line goes out now. */
route('POST', '/api/hooks/:id/test', async ({ app, params }) => {
  const hook = need(app.hooks.get(params.id));
  if (hook.direction !== 'out') return { ok: true, waiting: true, last_at: hook.last_at, last_result: hook.last_result };
  try {
    const r = await app.hooks.send(hook.id, { text: `Test message from ${BRAND.name}.`, test: true });
    app.audit.log({ actor: 'owner', action: 'send.outbound', target: hook.id, detail: { channel: 'webhook', recipient: hook.name, test: true, status: r.status } });
    return { ok: true, status: r.status };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
});
/** The owner writes a message for an outgoing webhook. It waits in the outbox like any other draft. */
route('POST', '/api/hooks/:id/draft', ({ app, params, body }) => {
  const hook = need(app.hooks.get(params.id));
  if (hook.direction !== 'out') throw new HttpError(400, 'That webhook only receives.');
  const text = str(body.text, 20000).trim();
  if (!text) throw new HttpError(400, 'Write the message first.');
  return app.outbox.addDraft({ hookId: hook.id, subject: str(body.subject, 300) || null, body: text, by: 'owner' });
});

// ---- overall state ----
route('GET', '/api/state', ({ app }) => ({
  brand: BRAND,
  locale: getSetting<string | null>(app.db, 'locale', null),
  onboarding_done: getSetting<boolean>(app.db, 'onboarding.done', false),
  secrets_backend: app.secrets.backend,
  data_dir: app.dataDir,
  app_dir: appDir(),
  node_bin: process.env.HOMENODE_NODE_BIN || process.execPath,
  domains: DOMAINS,
  sensitive_domains: SENSITIVE_DOMAINS,
  visibilities: VISIBILITIES,
  default_domains: DEFAULT_DOMAINS,
  counts: counts(app),
  default_partner: app.router.defaultPartner(),
  embedder: getSetting(app.db, 'embedder', { kind: 'local' }),
}));

route('PUT', '/api/settings', ({ app, body }) => {
  if (body.locale === 'zh' || body.locale === 'en') setSetting(app.db, 'locale', body.locale);
  if (typeof body.onboarding_done === 'boolean') setSetting(app.db, 'onboarding.done', body.onboarding_done);
  if ('hourly_value' in body) app.ledger.setHourlyValue(body.hourly_value == null ? null : Number(body.hourly_value));
  if (body.route && typeof body.route === 'object') setSetting(app.db, 'route', { auto: !!body.route.auto, light: str(body.route.light, 50) || undefined, heavy: str(body.route.heavy, 50) || undefined });
  return { ok: true };
});

// ---- memories ----
route('GET', '/api/memories', ({ app, query }) => {
  const domain = query.get('domain');
  return { ...app.vault.list({ domain: (DOMAINS as readonly string[]).includes(domain ?? '') ? (domain as any) : undefined, q: query.get('q') ?? undefined, limit: int(query.get('limit'), 100), offset: int(query.get('offset'), 0) }), by_domain: app.vault.countsByDomain() };
});
route('POST', '/api/memories', async ({ app, body }) => {
  const m = await app.vault.create(MemoryInputSchema.parse({ ...body, source: { type: 'user' } }));
  app.audit.log({ actor: 'owner', action: 'memory.write', target: m.id, domain: m.domain, detail: { how: 'create' } });
  return m;
});
route('POST', '/api/memories/search', async ({ app, body }) => ({ hits: await app.vault.search(str(body.query, 2000), { limit: 20 }) }));
route('GET', '/api/memories/:id', ({ app, params }) => need(app.vault.get(params.id)));
route('PUT', '/api/memories/:id', async ({ app, params, body }) => {
  const m = need(await app.vault.update(params.id, MemoryPatchSchema.parse(body)));
  app.audit.log({ actor: 'owner', action: 'memory.write', target: m.id, domain: m.domain, detail: { how: 'edit' } });
  return m;
});
route('DELETE', '/api/memories/:id', ({ app, params }) => {
  const m = need(app.vault.delete(params.id));
  app.audit.log({ actor: 'owner', action: 'memory.delete', target: m.id, domain: m.domain });
  return { ok: true };
});
route('GET', '/api/export', ({ app }) => {
  const pkg = app.vault.exportAll();
  app.audit.log({ actor: 'owner', action: 'vault.export', detail: { count: pkg.count } });
  return pkg;
});
route('POST', '/api/import', async ({ app, body }) => {
  const res = await app.vault.importPackage(body.package, { overwrite: !!body.overwrite });
  app.audit.log({ actor: 'owner', action: 'vault.import', detail: res });
  return res;
});
route('POST', '/api/import/text', async ({ app, body }) => app.importer.fromText(str(body.text, 60000), { from: str(body.from, 100) || undefined, partner: str(body.partner, 50) || undefined }));
route('POST', '/api/vault/delete-all', ({ app, body }) => {
  if (body.confirm !== 'DELETE') throw new HttpError(400, 'Type DELETE to confirm.');
  const n = app.vault.deleteAll();
  app.audit.log({ actor: 'owner', action: 'vault.delete_all', detail: { count: n } });
  return { deleted: n };
});
route('PUT', '/api/embedder', async ({ app, body }) => app.setEmbedder({ kind: body.kind === 'ollama' ? 'ollama' : 'local', baseUrl: str(body.baseUrl, 300), model: str(body.model, 200) }));

// ---- proposals ----
route('GET', '/api/proposals', ({ app, query }) => ({ items: app.proposals.list((query.get('status') as any) || 'pending'), rate: app.proposals.acceptanceRate() }));
route('POST', '/api/proposals/:id/approve', async ({ app, params, body }) => need(await app.proposals.approve(params.id, { content: body.content ? str(body.content, 20000) : undefined, domain: (DOMAINS as readonly string[]).includes(body.domain) ? body.domain : undefined, visibility: (VISIBILITIES as readonly string[]).includes(body.visibility) ? body.visibility : undefined }), 'Already decided.'));
route('POST', '/api/proposals/:id/reject', ({ app, params }) => need(app.proposals.reject(params.id), 'Already decided.'));

// ---- partners ----
route('GET', '/api/partners', ({ app }) => ({ partners: app.router.status(), default: app.router.defaultPartner(), route: getSetting(app.db, 'route', { auto: false }) }));
route('PUT', '/api/partners/:id', ({ app, params, body }) => {
  const patch: Record<string, unknown> = {};
  if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
  if (typeof body.model === 'string') patch.model = body.model.trim().slice(0, 200);
  if (typeof body.baseUrl === 'string') patch.baseUrl = body.baseUrl.trim().slice(0, 300);
  app.router.updateSettings(params.id, patch);
  if ('key' in body) {
    app.router.setKey(params.id, body.key ? str(body.key, 500) : null);
    app.audit.log({ actor: 'owner', action: body.key ? 'partner.key_set' : 'partner.key_removed', target: `partner:${params.id}` });
  }
  return { partner: app.router.status().find((p) => p.id === params.id) };
});
route('GET', '/api/partners/:id/models', async ({ app, params }) => ({ models: await app.router.get(params.id).listModels() }));
route('POST', '/api/partners/default', ({ app, body }) => {
  app.router.setDefaultPartner(str(body.id, 50));
  return { default: app.router.defaultPartner() };
});

// ---- chat ----
route('GET', '/api/conversations', ({ app }) => ({ items: app.chat.listConversations() }));
route('GET', '/api/conversations/:id', ({ app, params }) => ({ conversation: need(app.chat.getConversation(params.id)), messages: app.chat.messages(params.id) }));
route('PUT', '/api/conversations/:id', ({ app, params, body }) => need(app.chat.renameConversation(params.id, str(body.title, 120))));
route('DELETE', '/api/conversations/:id', ({ app, params }) => ({ ok: need(app.chat.deleteConversation(params.id)) }));
route('POST', '/api/chat', async ({ app, body }) => ({ ...(await app.chat.send({ conversationId: body.conversationId || null, text: str(body.text, 100000), partner: str(body.partner, 50) || undefined })), counts: counts(app) }));

// ---- hand-off: the owner carries a message to a product that has no interface, and brings the answer back ----
route('GET', '/api/chat/handoffs', ({ app, query }) => ({ items: app.chat.pendingHandoffs(query.get('conversation') ?? undefined) }));
route('POST', '/api/chat/handoff', async ({ app, body }) => ({ ...(await app.chat.composeHandoff({ conversationId: body.conversationId || null, text: str(body.text, 100000), partner: str(body.partner, 50) })), counts: counts(app) }));
route('POST', '/api/chat/handoff/:id/reply', ({ app, params, body }) => ({ ...app.chat.finishHandoff(params.id, str(body.reply, 200000)), counts: counts(app) }));
route('DELETE', '/api/chat/handoff/:id', ({ app, params }) => ({ ok: need(app.chat.dropHandoff(params.id)) }));

// ---- passes ----
route('GET', '/api/passes', ({ app }) => ({ items: app.passes.list() }));
route('POST', '/api/passes', ({ app, body }) => {
  const name = str(body.holder_name, 200).trim();
  if (!name) throw new HttpError(400, 'Give the pass a name.');
  return app.passes.issue({ holder_type: 'tool', holder_name: name, domains: Array.isArray(body.domains) ? body.domains : DEFAULT_DOMAINS, can_propose: !!body.can_propose, expires_at: body.expires_at ? new Date(body.expires_at).toISOString() : null, with_token: true });
});
route('PUT', '/api/passes/:id', ({ app, params, body }) =>
  need(app.passes.update(params.id, { domains: Array.isArray(body.domains) ? body.domains : undefined, can_propose: typeof body.can_propose === 'boolean' ? body.can_propose : undefined, expires_at: body.expires_at === undefined ? undefined : body.expires_at ? new Date(body.expires_at).toISOString() : null })),
);
route('POST', '/api/passes/:id/revoke', ({ app, params }) => need(app.passes.revoke(params.id)));
/** A holder whose pass was revoked gets a new one only when the owner says so here. */
route('POST', '/api/passes/reissue', ({ app, body }) => {
  const type = body.holder_type === 'workflow' ? 'workflow' : 'partner';
  const id = str(body.holder_id, 100);
  if (!id || app.passes.active(type, id)) throw new HttpError(400, 'That holder already has a pass.');
  return app.passes.issue({ holder_type: type, holder_id: id, holder_name: str(body.holder_name, 200) || id, domains: DEFAULT_DOMAINS, can_propose: type === 'partner' });
});

// ---- audit and ledger ----
route('GET', '/api/audit', ({ app, query }) => app.audit.list({ limit: int(query.get('limit'), 100), offset: int(query.get('offset'), 0), action: query.get('action') || undefined, actor: query.get('actor') || undefined }));
route('GET', '/api/ledger', ({ app }) => {
  const last = new Date(weekStart().getTime() - 24 * 3600_000);
  return { week: app.ledger.week(), last_week: app.ledger.week(last), entries: app.ledger.list({ limit: 50 }).items, prices: app.ledger.prices(), hourly_value: app.ledger.hourlyValue(), proposals: app.proposals.acceptanceRate() };
});
route('PUT', '/api/ledger/prices', ({ app, body }) => {
  const model = str(body.model, 200).trim();
  if (!model) throw new HttpError(400, 'Name the model.');
  app.ledger.setPrice(model, body.in == null ? null : { in: Number(body.in) || 0, out: Number(body.out) || 0 });
  return { prices: app.ledger.prices() };
});

// ---- workflows ----
route('GET', '/api/workflows', ({ app }) => ({
  items: app.engine.list().map((w) => ({ ...w, about: TEMPLATES[w.type].about, last_run: app.engine.runs({ workflowId: w.id, limit: 1 })[0] ?? null })),
  types: WORKFLOW_TYPES,
}));
route('POST', '/api/workflows', ({ app, body }) => app.engine.createCustom({ name: str(body.name, 100), instruction: str(body.instruction, 4000), schedule: body.schedule, reads: body.reads, partner: str(body.partner, 50) || undefined, minutes: body.minutes == null ? undefined : Number(body.minutes), enabled: !!body.enabled }));
route('PUT', '/api/workflows/:id', ({ app, params, body }) => need(app.engine.update(params.id, { name: body.name, enabled: body.enabled, schedule: body.schedule, config: body.config })));
route('DELETE', '/api/workflows/:id', ({ app, params }) => ({ ok: need(app.engine.remove(params.id), 'Only custom workflows can be deleted.') }));
route('POST', '/api/workflows/:id/run', async ({ app, params }) => {
  need(app.engine.get(params.id));
  const run = await app.engine.run(params.id, 'manual');
  return { run, drafts: app.outbox.byRun(run.id), counts: counts(app) };
});
route('GET', '/api/runs', ({ app, query }) => ({ items: app.engine.runs({ workflowId: query.get('workflow') || undefined, limit: int(query.get('limit'), 20) }) }));
route('GET', '/api/runs/:id', ({ app, params }) => ({ run: need(app.engine.getRun(params.id)), drafts: app.outbox.byRun(params.id) }));
route('PUT', '/api/runs/:id', ({ app, params, body }) => need(app.engine.setRunMinutes(params.id, Number(body.minutes))));

// ---- outbox and inbox ----
route('GET', '/api/outbox', ({ app, query }) => ({ items: app.outbox.list((query.get('status') as any) || 'pending'), can_send_email: app.outbox.canSendEmail() }));
route('PUT', '/api/outbox/:id', ({ app, params, body }) => need(app.outbox.edit(params.id, { recipient: body.recipient, subject: body.subject, body: typeof body.body === 'string' ? body.body : undefined }), 'This draft can no longer be edited.'));
route('POST', '/api/outbox/:id/approve', async ({ app, params, body }) => need(await app.outbox.approve(params.id, { confirmNewRecipient: body.confirm_new_recipient === true, send: body.send !== false }), 'Already decided.'));
route('POST', '/api/outbox/:id/dismiss', ({ app, params }) => need(app.outbox.dismiss(params.id), 'Already sent.'));
route('GET', '/api/inbox', ({ app }) => ({ items: app.inbox.list({ limit: 200 }) }));
route('POST', '/api/inbox', ({ app, body }) => {
  const text = str(body.text, 8000).trim();
  if (!text) throw new HttpError(400, 'Nothing to add.');
  return app.inbox.add({ channel: 'app', kind: 'forwarded', sender: str(body.sender, 120) || null, text });
});
route('DELETE', '/api/inbox/:id', ({ app, params }) => ({ ok: need(app.inbox.delete(params.id)) }));

// ---- connectors and channels ----
route('GET', '/api/connectors', ({ app }) => ({ mail: app.mailbox.status(), calendar: app.calendar.status(), telegram: app.telegram.status(), tools: app.sources.list() }));
route('POST', '/api/connectors/tools', ({ app, body }) => {
  const stdio = Array.isArray(body.command) && body.command.length > 0;
  // From the Connect page the source belongs to a product, and shows up there as a connection.
  const target = body.entry_id || body.link === true ? linkTarget(app, body) : null;
  // A recipe may leave {MARKS} open in the address or the command; the owner's values go in here.
  const filled = fillParams({ url: str(body.url, 600), command: stdio ? (body.command as unknown[]).map((x) => String(x)) : [] }, marks(body.params)) as { url: string; command: string[] };
  const open = openMarks(filled);
  if (open.length) throw new HttpError(400, `Fill in ${open.join(', ')} first.`);
  const source = app.sources.add({
    name: target?.name ?? str(body.name, 60),
    url: stdio ? null : filled.url,
    token: str(body.token, 2000) || null,
    command: stdio ? filled.command : null,
    cwd: stdio ? str(body.cwd, 500) || null : null,
    token_env: stdio ? str(body.token_env, 100) || null : null,
    oauth: !stdio && body.oauth === true,
  });
  if (!target) return source;
  const link = app.links.add({ ...target, route: 'source', ref_type: 'source', ref_id: source.id });
  app.audit.log({ actor: 'owner', action: 'link.add', target: link.id, detail: { product: target.name, route: 'source' } });
  return { ...source, link };
});
/** The owner starts a sign-in on the product's own website; the page opens the address this returns. */
route('POST', '/api/connectors/tools/:id/signin', async ({ app, params }) => {
  need(app.sources.get(params.id));
  try {
    return await app.sources.beginSignIn(params.id);
  } catch (e) {
    throw new HttpError(502, (e as Error).message);
  }
});
route('POST', '/api/connectors/tools/:id/signout', ({ app, params }) => ({ ok: need(app.sources.signOut(params.id)) }));
route('GET', '/api/connectors/tools/:id', ({ app, params }) => need(app.sources.list().find((s) => s.id === params.id)));
route('GET', '/api/connectors/tools/:id/tools', async ({ app, params }) => ({ tools: await app.sources.tools(params.id) }));
route('PUT', '/api/connectors/tools/:id', async ({ app, params, body }) => {
  try {
    return need(
      await app.sources.update(params.id, {
        name: body.name === undefined ? undefined : str(body.name, 60),
        enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
        tool: body.tool === undefined ? undefined : body.tool === null ? null : str(body.tool, 120),
        args: body.args === undefined ? undefined : (body.args as Record<string, unknown>),
        token: body.token === undefined ? undefined : body.token === null ? null : str(body.token, 2000),
        confirm_unmarked: body.confirm_unmarked === true,
      }),
    );
  } catch (e) {
    if ((e as { code?: string }).code === 'unmarked_tool') throw new HttpError(409, (e as Error).message, 'unmarked_tool');
    throw new HttpError(400, (e as Error).message);
  }
});
route('POST', '/api/connectors/tools/:id/test', async ({ app, params }) => {
  try {
    const lines = await app.sources.read(params.id, 'owner');
    return { lines: lines.length, preview: lines.slice(0, 5) };
  } catch (e) {
    throw new HttpError(502, (e as Error).message);
  }
});
route('DELETE', '/api/connectors/tools/:id', ({ app, params }) => {
  const ok = need(app.sources.remove(params.id));
  app.links.removeByRef('source', params.id);
  return { ok };
});
route('PUT', '/api/connectors/mail', ({ app, body }) => {
  const num = (v: unknown) => (v === '' || v == null ? null : Number(v));
  app.mailbox.update({
    imapHost: body.imapHost === undefined ? undefined : str(body.imapHost, 200).trim(),
    imapPort: body.imapPort === undefined ? undefined : (num(body.imapPort) as any),
    imapSecure: typeof body.imapSecure === 'boolean' ? body.imapSecure : undefined,
    smtpHost: body.smtpHost === undefined ? undefined : str(body.smtpHost, 200).trim(),
    smtpPort: body.smtpPort === undefined ? undefined : (num(body.smtpPort) as any),
    smtpSecure: typeof body.smtpSecure === 'boolean' ? body.smtpSecure : undefined,
    user: body.user === undefined ? undefined : str(body.user, 200).trim(),
    fromName: body.fromName === undefined ? undefined : str(body.fromName, 100).trim(),
  });
  if ('password' in body) {
    app.mailbox.setPassword(body.password ? str(body.password, 500) : null);
    app.audit.log({ actor: 'owner', action: body.password ? 'connector.secret_set' : 'connector.secret_removed', target: 'mail' });
  }
  return app.mailbox.status();
});
route('POST', '/api/connectors/mail/test', async ({ app }) => {
  const items = await app.mailbox.fetchSince(new Date(Date.now() - 24 * 3600_000), 5);
  return { ok: true, recent: items.length };
});
route('PUT', '/api/connectors/calendar', ({ app, body }) => {
  app.calendar.setUrl(body.url ? str(body.url, 2000) : null);
  app.audit.log({ actor: 'owner', action: body.url ? 'connector.secret_set' : 'connector.secret_removed', target: 'calendar' });
  return app.calendar.status();
});
route('POST', '/api/connectors/calendar/test', async ({ app }) => {
  const now = new Date();
  const from = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const events = await app.calendar.eventsBetween(from, new Date(from.getTime() + 24 * 3600_000));
  return { ok: true, today: events.length };
});
route('PUT', '/api/connectors/telegram', async ({ app, body }) => {
  if (typeof body.notify === 'boolean') app.telegram.setNotify(body.notify);
  if ('token' in body) await app.telegram.setToken(body.token ? str(body.token, 200) : null);
  return app.telegram.status();
});
route('POST', '/api/connectors/telegram/pair', ({ app }) => {
  app.telegram.newPairCode();
  return app.telegram.status();
});
route('POST', '/api/connectors/telegram/unpair', ({ app }) => {
  app.telegram.unpair();
  return app.telegram.status();
});

/** Finds and runs the handler for one API call. */
export async function handleApi(app: App, method: string, path: string, query: URLSearchParams, body: unknown): Promise<unknown> {
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = r.pattern.exec(path);
    if (!m) continue;
    const params: Record<string, string> = {};
    r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
    try {
      return await r.handler({ app, params, query, body: body && typeof body === 'object' ? body : {} });
    } catch (e) {
      if (e instanceof HttpError) throw e;
      if (e instanceof NewRecipientError) throw new HttpError(409, e.message, 'new_recipient');
      if (e instanceof AccessDenied) throw new HttpError(403, e.message);
      if (e instanceof ProviderError) throw new HttpError(e.code === 'bad_request' ? 400 : 502, e.message, e.code);
      if ((e as any)?.name === 'ZodError') throw new HttpError(400, 'Some fields are missing or not valid.', 'invalid');
      throw new HttpError(400, (e as Error).message || 'Failed.');
    }
  }
  throw new HttpError(404, 'No such address.');
}
