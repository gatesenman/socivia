// What the buttons on the Connect page do, one function per connection route.
// A "target" is the product being connected: { entry_id, name, entry } (entry is null for a product outside the directory).
import { get, post, put, h, act, clear, dialog, confirmBox, copy, toast, field, select, fmtTime } from './lib.js';
import { t, locale } from './i18n.js';

const lines = (text) => text.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l.trim());

/** route -> (target, done) => what to show under that route. `done()` is called after a connection is made. */
export const ACTIONS = {};

export function codeBlock(text) {
  return h('div', {}, h('pre', { class: 'code' }, text), h('button', { class: 'small', onclick: async () => (await copy(text)) && toast(t('common.copied')) }, t('common.copy')));
}

/** The ready-to-paste MCP settings for a pass token. `state` (from /api/state) gives the absolute path, so the command works wherever it is pasted. */
export function mcpSnippets(token, state) {
  const stdio = state?.app_dir ? { command: state.node_bin || 'node', args: [`${state.app_dir}/dist/node/mcp/stdio.js`] } : { command: 'npx', args: ['homenode-mcp'] };
  return {
    http: JSON.stringify({ mcpServers: { 'memory-vault': { type: 'http', url: `${location.origin}/mcp`, headers: { Authorization: `Bearer ${token}` } } } }, null, 2),
    stdio: JSON.stringify({ mcpServers: { 'memory-vault': { ...stdio, env: { HOMENODE_PASS_TOKEN: token } } } }, null, 2),
  };
}

function passDialog(target, token, extra = []) {
  dialog(t('connect.pass.title', { name: target.name }), (close) => [
    h('p', { class: 'notice' }, t('connect.pass.once')),
    h('div', { id: 'pass-token' }, codeBlock(token)),
    h('p', { class: 'hint' }, t('connect.pass.scope')),
    ...extra,
    h('div', { class: 'row end' }, h('button', { class: 'primary', onclick: close }, t('common.done'))),
  ]);
}

async function issuePass(target, route) {
  return post('/api/links/pass', { entry_id: target.entry_id, name: target.name, route });
}

ACTIONS.memory = (target, done) =>
  h('button', { class: 'small primary', dataset: { act: 'memory' }, onclick: (e) => act(e.target, async () => {
    const r = await issuePass(target, 'memory');
    const s = mcpSnippets(r.token, await get('/api/state').catch(() => null));
    done();
    passDialog(target, r.token, [
      h('h3', {}, t('connect.pass.http')),
      codeBlock(s.http),
      h('h3', {}, t('connect.pass.stdio')),
      codeBlock(s.stdio),
      h('p', { class: 'hint' }, t('connect.pass.note')),
      target.entry?.routes.memory === 'indirect' ? h('p', { class: 'notice' }, t('connect.pass.indirect')) : null,
    ]);
  }) }, t('connect.act.pass'));

// ---- routes where the other product becomes a partner you can talk to ----

/** protocol -> what the app says about that adapter: the fields of its form, whether it takes a key. Loaded once; the pages know no adapter by name. */
let SPECS = null;
export async function loadSpecs() {
  if (!SPECS) SPECS = Object.fromEntries((await get('/api/interop/adapters')).items.map((s) => [s.protocol, s]));
  return SPECS;
}
/** A text that comes as data in both languages (adapter fields, recipes). */
const L = (v) => (v ? (v[locale() === 'zh' ? 'zh' : 'en'] ?? '') : '');

/** The recipes a product has for one route. What a detection just found comes first, as a recipe of its own. */
function recipesFor(target, route) {
  const own = (target.entry?.recipes ?? []).filter((r) => r.route === route);
  return target.prefill?.route === route ? [{ route, config: target.prefill.config ?? {}, basis: 'found' }, ...own] : own;
}

/**
 * The part of a form that recipes add: a chooser when a product has several ways, the notes of the
 * chosen one, and one box for each thing only the owner knows (an agent id, their own address).
 * `apply(recipe)` puts the recipe's settings into the form.
 */
function recipePart(recipes, apply) {
  const paramInputs = {};
  const notes = h('div', { class: 'recipe-notes' });
  const chooser = recipes.length > 1 ? select(recipes.map((r, i) => [String(i), L(r.label) || t(r.basis === 'found' ? 'connect.recipe.foundWay' : 'connect.recipe.way', { n: i + 1 })]), '0', { dataset: { field: 'recipe' } }) : null;
  const note = (kind, text) => (text ? h('p', { class: 'hint', dataset: { note: kind } }, h('strong', {}, t(`connect.recipe.${kind}`)), ' ', text) : null);
  function paint(i) {
    const r = recipes[i];
    for (const k of Object.keys(paramInputs)) delete paramInputs[k];
    if (!r) return clear(notes);
    const params = (r.params ?? []).map((p) => {
      const el = h('input', { type: 'text', spellcheck: 'false', placeholder: p.placeholder ?? '', dataset: { field: `param-${p.key}` } });
      paramInputs[p.key] = el;
      return field(L(p.label), el, L(p.hint));
    });
    clear(notes, h('p', { class: 'notice', dataset: { recipe: r.basis } }, t(`connect.recipe.basis.${r.basis === 'tested' || r.basis === 'found' ? r.basis : 'docs'}`)), note('setup', L(r.setup)), note('key', L(r.key)), note('gaps', L(r.gaps)), params);
    apply(r);
  }
  chooser?.addEventListener('change', () => paint(Number(chooser.value)));
  const el = recipes.length ? h('div', { class: 'recipe' }, chooser ? field(t('connect.recipe.pick'), chooser) : null, notes) : null;
  return {
    el,
    start: () => { if (recipes.length) paint(0); },
    /** What the owner typed for the recipe's open marks. */
    params: () => Object.fromEntries(Object.entries(paramInputs).map(([k, el]) => [k, el.value.trim()]).filter(([, v]) => v)),
  };
}

/** A recipe's setting as the form shows it. */
function shown(f, v) {
  if (v == null) return f.value ?? '';
  if (Array.isArray(v) && f.kind === 'lines') return v.join('\n');
  if (typeof v === 'object') return Object.keys(v).length ? JSON.stringify(v, null, 2) : '';
  return String(v);
}

function partnerDialog(kind, target, done) {
  const spec = SPECS[kind];
  const inputs = {};
  const make = (f) => {
    const big = f.kind === 'area' || f.kind === 'lines';
    const el = big ? h('textarea', { rows: 4, spellcheck: 'false', placeholder: f.placeholder ?? '' }) : h('input', { type: f.kind === 'number' ? 'number' : 'text', spellcheck: 'false', placeholder: f.placeholder ?? '' });
    el.value = f.value ?? '';
    el.dataset.field = f.key;
    inputs[f.key] = el;
    return field(L(f.label), el, L(f.hint));
  };
  const basic = spec.fields.filter((f) => !f.advanced).map(make);
  const advanced = spec.fields.filter((f) => f.advanced).map(make);
  const more = advanced.length ? h('details', { class: 'settings-fold', dataset: { fold: 'more' } }, h('summary', {}, t('connect.form.more')), advanced) : null;
  const recipe = recipePart(recipesFor(target, kind), (r) => {
    for (const f of spec.fields) inputs[f.key].value = shown(f, r.config[f.key]);
    if (more && spec.fields.some((f) => f.advanced && r.config[f.key] != null && r.config[f.key] !== '')) more.open = true;
  });
  const key = spec.key === 'none' ? null : h('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', dataset: { field: 'key' } });
  if (key && target.key) key.value = target.key;
  const local = h('input', { type: 'checkbox', dataset: { field: 'local' } });
  const result = h('div', { id: 'partner-result' });
  dialog(t(spec.manual ? 'connect.manual.title' : 'connect.form.title', { name: target.name }), (close) => {
    let made = false;
    const finish = () => { close(); if (made) done(); };
    const save = h('button', { class: 'primary', dataset: { act: 'save-partner' }, onclick: (e) => act(e.target, async () => {
      const config = {};
      for (const f of spec.fields) config[f.key] = f.kind === 'lines' ? lines(inputs[f.key].value) : inputs[f.key].value.trim();
      const r = await post('/api/custom-partners', { entry_id: target.entry_id, name: target.name, kind, config, params: recipe.params(), key: key?.value || null, local: !spec.manual && local.checked });
      made = true;
      save.hidden = true;
      // Nothing to try with a partner the owner carries messages to.
      if (spec.manual) return clear(result, h('p', { class: 'notice ok' }, t('connect.manual.saved', { name: target.name })));
      clear(result, h('p', { class: 'hint' }, t('connect.test.running')));
      const test = await post(`/api/custom-partners/${r.partner.id}/test`, {});
      clear(result, h('p', { class: test.ok ? 'notice ok' : 'notice' }, test.ok ? t('connect.test.ok', { name: target.name, text: test.text || '…' }) : t('connect.test.fail', { error: test.error })));
    }) }, t(spec.manual ? 'connect.manual.save' : 'connect.form.save'));
    recipe.start();
    return [
      h('p', { class: 'notice' }, t(spec.manual ? 'connect.manual.note' : 'connect.form.sends')),
      recipe.el,
      ...basic,
      more,
      key ? field(t('connect.form.key'), key, t('connect.form.keyHint')) : null,
      spec.manual ? null : h('label', { class: 'check' }, local, ' ', t('connect.form.local')),
      spec.manual ? null : h('p', { class: 'hint' }, t('connect.form.localHint')),
      result,
      h('div', { class: 'row end' }, h('button', { dataset: { act: 'close-partner' }, onclick: finish }, t('common.done')), save),
    ];
  });
}

function partnerAction(kind) {
  return (target, done) => h('button', { class: `small ${kind === 'manual' ? '' : 'primary'}`, dataset: { act: kind }, onclick: () => partnerDialog(kind, target, done) }, t(kind === 'manual' ? 'connect.act.manual' : 'connect.act.partner'));
}
for (const kind of ['openai', 'a2a', 'command', 'http', 'manual']) ACTIONS[kind] = partnerAction(kind);

/** route -> opens that route's form directly, for a target that a detection pre-filled. */
export const OPEN = {};
for (const kind of ['openai', 'a2a', 'command', 'http']) OPEN[kind] = (target, done) => partnerDialog(kind, target, done);

/** Puts the result of a connection check into words. */
export function checkText(r) {
  const info = { ...(r.info ?? {}) };
  if (info.when) info.when = fmtTime(info.when, locale());
  return t(`connect.check.${r.code}`, info);
}

/** The check button on a connection's card: one check of the kind that fits the connection. */
export function testButton(link, _refresh, show) {
  return h('button', { class: 'small', dataset: { act: 'test-link' }, onclick: (e) => act(e.target, async () => {
    const r = await post(`/api/links/${link.id}/test`, {});
    if (show) show(link.id, r);
    toast(checkText(r), r.ok ? undefined : 'error');
  }) }, t('connect.act.test'));
}



// ---- routes where the other product talks to this app as one agent ----

ACTIONS.acp = (target, done) =>
  h('button', { class: 'small primary', dataset: { act: 'acp' }, onclick: (e) => act(e.target, async () => {
    const state = await get('/api/state');
    const r = await issuePass(target, 'acp');
    const launch = { command: state.node_bin || 'node', args: [`${state.app_dir}/dist/node/acp/stdio.js`], env: { HOMENODE_PASS_TOKEN: r.token } };
    done();
    passDialog(target, r.token, [
      h('h3', {}, t('connect.pass.acp')),
      h('div', { id: 'acp-launch' }, codeBlock(JSON.stringify(launch, null, 2))),
      h('p', { class: 'hint' }, t('connect.pass.acpNote')),
      target.entry?.routes.acp === 'maybe' ? h('p', { class: 'notice' }, t('connect.pass.acpMaybe')) : null,
    ]);
  }) }, t('connect.act.acp'));

ACTIONS.agui = (target, done) =>
  h('button', { class: 'small primary', dataset: { act: 'agui' }, onclick: (e) => act(e.target, async () => {
    const r = await issuePass(target, 'agui');
    done();
    passDialog(target, r.token, [
      h('h3', {}, t('connect.pass.agui')),
      h('div', { id: 'agui-url' }, codeBlock(`${location.origin}/agui`)),
      codeBlock(`Authorization: Bearer ${r.token}`),
      h('p', { class: 'hint' }, t('connect.pass.aguiNote')),
    ]);
  }) }, t('connect.act.agui'));



// ---- webhooks: this app posts to the other product (after your yes), or the other product posts to this app's inbox ----

function hookOutDialog(target, done) {
  const url = h('input', { type: 'text', spellcheck: 'false', placeholder: 'https://example.com/hooks/abc', dataset: { field: 'hook-url' } });
  const auth = select([['bearer', t('connect.hook.auth.bearer')], ['hmac', t('connect.hook.auth.hmac')], ['none', t('connect.hook.auth.none')]], 'bearer', { dataset: { field: 'hook-auth' } });
  const secret = h('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', dataset: { field: 'hook-secret' } });
  const result = h('div', { id: 'hook-result' });
  dialog(t('connect.hook.outTitle', { name: target.name }), (close) => {
    let made = false;
    const finish = () => { close(); if (made) done(); };
    const save = h('button', { class: 'primary', dataset: { act: 'save-hook' }, onclick: (e) => act(e.target, async () => {
      const r = await post('/api/hooks', { entry_id: target.entry_id, name: target.name, direction: 'out', url: url.value.trim(), auth: secret.value ? auth.value : 'none', secret: secret.value || null });
      made = true;
      save.hidden = true;
      clear(result, h('p', { class: 'hint' }, t('connect.test.running')));
      const test = await post(`/api/hooks/${r.hook.id}/test`, {});
      clear(result, h('p', { class: test.ok ? 'notice ok' : 'notice' }, test.ok ? t('connect.hook.testOk', { status: test.status }) : t('connect.hook.testFail', { error: test.error })));
    }) }, t('connect.hook.save'));
    return [
      h('p', { class: 'notice' }, t('connect.hook.outNote')),
      field(t('connect.hook.url'), url, t('connect.hook.urlHint')),
      field(t('connect.hook.secret'), secret, t('connect.hook.secretHint')),
      field(t('connect.hook.auth'), auth),
      result,
      h('div', { class: 'row end' }, h('button', { dataset: { act: 'close-hook' }, onclick: finish }, t('common.done')), save),
    ];
  });
}

async function hookInDialog(target, done) {
  const r = await post('/api/hooks', { entry_id: target.entry_id, name: target.name, direction: 'in' });
  done();
  dialog(t('connect.hook.inTitle', { name: target.name }), (close) => [
    h('p', { class: 'notice' }, t('connect.hook.inOnce')),
    h('h3', {}, t('connect.hook.inUrl')),
    h('div', { id: 'hook-in-url' }, codeBlock(`${location.origin}${r.path}`)),
    h('h3', {}, t('connect.hook.inSecret')),
    h('div', { id: 'hook-in-secret' }, codeBlock(r.secret)),
    h('p', { class: 'hint' }, t('connect.hook.inNote')),
    h('div', { class: 'row end' }, h('button', { class: 'primary', onclick: close }, t('common.done'))),
  ]);
}

ACTIONS.webhook = (target, done) => [
  h('button', { class: 'small primary', dataset: { act: 'hook-out' }, onclick: () => hookOutDialog(target, done) }, t('connect.act.hookOut')),
  h('button', { class: 'small', dataset: { act: 'hook-in' }, onclick: (e) => act(e.target, () => hookInDialog(target, done)) }, t('connect.act.hookIn')),
];

/** On a card you can write to (an outgoing webhook, or an email address): write one message and send it now. Pressing Send is your yes for that message. */
export function composeButton(link) {
  if (!link.alive || (link.ref_type !== 'hook_out' && link.ref_type !== 'address')) return null;
  const mail = link.ref_type === 'address';
  return h('button', { class: 'small', dataset: { act: mail ? 'compose-mail' : 'compose-hook' }, onclick: () => {
    const subject = h('input', { type: 'text', dataset: { field: 'mail-subject' } });
    const text = h('textarea', { rows: 5, dataset: { field: mail ? 'mail-text' : 'hook-text' } });
    dialog(t(mail ? 'connect.email.composeTitle' : 'connect.hook.composeTitle', { name: link.name }), (close) => [
      h('p', { class: 'hint' }, mail ? t('connect.email.composeHint', { address: link.ref_id }) : t('connect.hook.composeHint')),
      mail ? field(t('connect.email.subject'), subject) : null,
      text,
      h('div', { class: 'row end' }, h('button', { onclick: close }, t('common.cancel')), h('button', { class: 'primary', dataset: { act: mail ? 'send-mail' : 'send-hook' }, onclick: (e) => act(e.target, async () => {
        let sent;
        if (mail) sent = await post(`/api/links/${link.id}/email`, { subject: subject.value, body: text.value });
        else sent = await post(`/api/outbox/${(await post(`/api/hooks/${link.ref_id}/draft`, { text: text.value })).id}/approve`, {});
        close();
        if (sent.status === 'sent') toast(mail ? t('connect.email.sent', { address: link.ref_id }) : t('connect.hook.sent', { name: link.name }));
        else toast(t('connect.hook.testFail', { error: sent.context?.error ?? '' }), 'error');
      }) }, t('connect.hook.send'))),
    ]);
  } }, t(mail ? 'connect.act.mail' : 'connect.act.compose'));
}

// ---- email: remember the address of the product's agent; every mail to it is written and sent by you ----
function emailDialog(target, done) {
  const address = h('input', { type: 'email', spellcheck: 'false', placeholder: 'agent@example.com', dataset: { field: 'mail-address' } });
  if (target.prefill?.route === 'email') address.value = target.prefill.config?.address ?? '';
  const setup = (target.entry?.recipes ?? []).find((r) => r.route === 'email')?.setup;
  dialog(t('connect.email.title', { name: target.name }), (close) => [
    setup ? h('p', { class: 'hint', dataset: { note: 'setup' } }, L(setup)) : null,
    field(t('connect.email.address'), address, t('connect.email.hint')),
    h('div', { class: 'row end' }, h('button', { onclick: close }, t('common.cancel')), h('button', { class: 'primary', dataset: { act: 'save-email' }, onclick: (e) => act(e.target, async () => {
      await post('/api/links/email', { entry_id: target.entry_id, name: target.name, address: address.value.trim() });
      close();
      done();
    }) }, t('common.save'))),
  ]);
}
ACTIONS.email = (target, done) => h('button', { class: 'small primary', dataset: { act: 'email' }, onclick: () => emailDialog(target, done) }, t('connect.act.email'));
OPEN.email = emailDialog;

// ---- the other product's own MCP server as a reading source: at an address, or as a command on this computer ----

/** Opens the product's own sign-in page in the browser, then waits until the app says the sign-in arrived. */
async function signInSource(sourceId, note) {
  const begin = await post(`/api/connectors/tools/${sourceId}/signin`, {});
  if (begin.signed_in) return true;
  window.open(begin.url, '_blank', 'noopener');
  if (note) note.textContent = t('connect.src.signinWait');
  for (let i = 0; i < 400; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    if (note && !note.isConnected) return false;
    if ((await get(`/api/connectors/tools/${sourceId}`)).signed_in) return true;
  }
  return false;
}

/** On the card of a tool that wants a website sign-in and has none: the button to sign in. */
export function signInButton(link, refresh) {
  if (!link.needs_signin) return null;
  return h('button', { class: 'small primary', dataset: { act: 'signin-link' }, onclick: (e) => act(e.target, async () => {
    if (await signInSource(link.ref_id, null)) {
      toast(t('connect.src.signedIn'));
      refresh('mine');
    }
  }) }, t('connect.src.signin'));
}

function sourceDialog(target, done) {
  const recipes = recipesFor(target, 'source');
  const wanted = new Set(recipes.map((r) => (Array.isArray(r.config.command) ? 'stdio' : 'http')));
  const listed = target.entry?.routes.source === 'http' ? ['http'] : target.entry?.routes.source === 'stdio' ? ['stdio'] : ['http', 'stdio'];
  const kinds = ['http', 'stdio'].filter((k) => listed.includes(k) || wanted.has(k));
  const kind = select(kinds.map((k) => [k, t(`connect.src.kind.${k}`)]), kinds[0], { dataset: { field: 'src-kind' } });
  const url = h('input', { type: 'text', spellcheck: 'false', placeholder: 'https://example.com/mcp', dataset: { field: 'src-url' } });
  const how = select([['token', t('connect.src.auth.token')], ['oauth', t('connect.src.auth.oauth')]], 'token', { dataset: { field: 'src-auth' } });
  const command = h('textarea', { rows: 4, spellcheck: 'false', placeholder: 'npx\n-y\nsome-mcp-server', dataset: { field: 'src-command' } });
  const cwd = h('input', { type: 'text', spellcheck: 'false', dataset: { field: 'src-cwd' } });
  const tokenEnv = h('input', { type: 'text', spellcheck: 'false', placeholder: 'API_KEY', dataset: { field: 'src-token-env' } });
  const token = h('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', dataset: { field: 'src-token' } });
  const tokenPart = field(t('connect.src.token'), token, t('connect.hook.secretHint'));
  const httpPart = h('div', {}, field(t('connect.src.url'), url, t('connect.hook.urlHint')), field(t('connect.src.auth'), how, t('connect.src.authHint')));
  const stdioPart = h('div', {}, h('p', { class: 'notice' }, t('connect.src.stdioWarn')), field(t('connect.src.command'), command, t('connect.form.argvHint')), field(t('connect.form.cwd'), cwd, t('connect.form.cwdHint')), field(t('connect.src.tokenEnv'), tokenEnv, t('connect.src.tokenEnvHint')));
  const sync = () => { httpPart.hidden = kind.value !== 'http'; stdioPart.hidden = kind.value !== 'stdio'; tokenPart.hidden = kind.value === 'http' && how.value === 'oauth'; };
  kind.addEventListener('change', sync);
  how.addEventListener('change', sync);
  sync();
  const recipe = recipePart(recipes, (r) => {
    const stdio = Array.isArray(r.config.command);
    kind.value = stdio ? 'stdio' : 'http';
    url.value = stdio ? '' : String(r.config.url ?? '');
    how.value = !stdio && r.config.oauth ? 'oauth' : 'token';
    command.value = stdio ? r.config.command.join('\n') : '';
    cwd.value = stdio ? String(r.config.cwd ?? '') : '';
    tokenEnv.value = stdio ? String(r.config.token_env ?? '') : '';
    sync();
  });
  if (target.key) token.value = target.key;
  const step = h('div', { id: 'src-step' });
  dialog(t('connect.src.title', { name: target.name }), (close) => {
    let made = false;
    const finish = () => { close(); if (made) done(); };
    const first = h('div', {});
    const pickTool = async (src) => {
      clear(step, h('p', { class: 'hint' }, t('connect.src.loading')));
      let tools;
      try {
        tools = (await get(`/api/connectors/tools/${src.id}/tools`)).tools;
      } catch (err) {
        return clear(step, h('p', { class: 'notice' }, t('connect.src.unreachable', { error: err.message })), h('p', { class: 'hint' }, t('connect.src.later')));
      }
      const pick = select(tools.map((x) => [x.name, `${x.name}${x.read_only ? '' : ` (${t('settings.toolUnmarked')})`}`]), tools.find((x) => x.read_only)?.name ?? tools[0]?.name, { dataset: { field: 'src-tool' } });
      const args = h('textarea', { rows: 3, spellcheck: 'false', value: '{}', dataset: { field: 'src-args' } });
      const about = h('p', { class: 'hint' });
      const describe = () => (about.textContent = tools.find((x) => x.name === pick.value)?.description ?? '');
      pick.addEventListener('change', describe);
      describe();
      const result = h('div', { id: 'src-result' });
      const use = h('button', { class: 'primary', dataset: { act: 'use-source' }, onclick: (ev) => act(ev.target, async () => {
        let parsed;
        try { parsed = JSON.parse(args.value.trim() || '{}'); } catch { throw new Error(t('settings.toolArgsBad')); }
        const body = { tool: pick.value, args: parsed, enabled: true };
        try {
          await put(`/api/connectors/tools/${src.id}`, body);
        } catch (err) {
          if (err.code !== 'unmarked_tool') throw err;
          if (!(await confirmBox(t('settings.toolConfirmTitle'), t('settings.toolConfirmBody', { tool: pick.value }), t('settings.toolConfirm'), t('common.cancel'), true))) return;
          await put(`/api/connectors/tools/${src.id}`, { ...body, confirm_unmarked: true });
        }
        try {
          const r = await post(`/api/connectors/tools/${src.id}/test`, {});
          clear(result, h('p', { class: 'notice ok' }, t('connect.src.readOk', { n: r.lines })), h('pre', { class: 'code' }, r.preview.join('\n')));
        } catch (err) {
          clear(result, h('p', { class: 'notice' }, t('connect.src.unreachable', { error: err.message })));
        }
      }) }, t('connect.src.use'));
      clear(step, tools.length ? [field(t('settings.toolPick'), pick), about, field(t('settings.toolArgs'), args), h('p', { class: 'hint' }, t('connect.src.fixed')), h('div', { class: 'row end' }, use), result] : h('p', { class: 'notice' }, t('connect.src.noTools')));
    };
    const save = h('button', { class: 'primary', dataset: { act: 'save-source' }, onclick: (e) => act(e.target, async () => {
      const stdio = kind.value === 'stdio';
      const oauth = !stdio && how.value === 'oauth';
      const src = await post('/api/connectors/tools', { entry_id: target.entry_id, name: target.name, link: true, url: stdio ? null : url.value.trim(), oauth, command: stdio ? lines(command.value) : null, cwd: stdio ? cwd.value.trim() : null, token_env: stdio ? tokenEnv.value.trim() : null, token: oauth ? null : token.value || null, params: recipe.params() });
      made = true;
      first.hidden = true;
      save.hidden = true;
      if (!oauth) return pickTool(src);
      // A website sign-in: the owner presses the button, signs in on the product's own page, and comes back.
      const note = h('p', { class: 'hint', id: 'src-signin-note' }, t('connect.src.signinHint'));
      clear(step, note, h('div', { class: 'row end' }, h('button', { class: 'primary', dataset: { act: 'signin-source' }, onclick: (ev) => act(ev.target, async () => {
        try {
          if (await signInSource(src.id, note)) await pickTool(src);
        } catch (err) {
          note.textContent = t('connect.src.unreachable', { error: err.message });
        }
      }) }, t('connect.src.signin'))));
    }) }, t('connect.src.save'));
    first.append(h('p', { class: 'notice' }, t('connect.src.note')), recipe.el ?? '', kinds.length > 1 ? field(t('connect.src.kind'), kind) : '', httpPart, stdioPart, tokenPart);
    recipe.start();
    return [first, step, h('div', { class: 'row end' }, h('button', { dataset: { act: 'close-source' }, onclick: finish }, t('common.done')), save)];
  });
}
ACTIONS.source = (target, done) => h('button', { class: 'small primary', dataset: { act: 'source' }, onclick: () => sourceDialog(target, done) }, t('connect.act.source'));
OPEN.source = sourceDialog;
