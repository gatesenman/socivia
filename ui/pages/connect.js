import { get, post, del, h, act, clear, dialog, confirmBox, toast, fmtTime, field, select } from '../lib.js';
import { t, locale } from '../i18n.js';
import { ACTIONS, OPEN, loadSpecs, testButton, composeButton, signInButton, checkText } from '../connect-actions.js';

export const ROUTES = ['memory', 'openai', 'a2a', 'acp', 'agui', 'command', 'http', 'source', 'webhook', 'email', 'via'];

/** The sentences that explain, for one product, each way it can be connected. */
export function explain(entry, catalogName) {
  const r = entry.routes;
  const out = [];
  if (r.via) out.push(['via', t('connect.explain.via', { engine: catalogName(r.via) })]);
  if (r.memory) out.push(['memory', t(`connect.explain.memory.${r.memory}`)]);
  if (r.openai) out.push(['openai', t('connect.explain.openai')]);
  if (r.a2a) out.push(['a2a', t('connect.explain.a2a')]);
  if (r.acp) out.push(['acp', t(`connect.explain.acp.${r.acp}`)]);
  if (r.agui) out.push(['agui', t('connect.explain.agui')]);
  if (r.command) out.push(['command', t('connect.explain.command')]);
  if (r.http) out.push(['http', t('connect.explain.http')]);
  if (r.source) out.push(['source', t(`connect.explain.source.${r.source}`) + ((entry.recipes ?? []).some((x) => x.route === 'source' && x.config.oauth) ? ` ${t('connect.explain.sourceOauth')}` : '')]);
  if (r.webhook) out.push(['webhook', t('connect.explain.webhook')]);
  if (r.email) out.push(['email', t('connect.explain.email')]);
  return out;
}

/** Explanations for a product that is not in the directory: every route the owner could try. */
const GENERIC = { memory: 'connect.explain.memory.direct', openai: 'connect.explain.openai', a2a: 'connect.explain.a2a', acp: 'connect.explain.acp.yes', agui: 'connect.explain.agui', command: 'connect.explain.command', http: 'connect.explain.http', source: 'connect.explain.source.both', webhook: 'connect.explain.webhook', manual: 'connect.explain.manual' };

export async function connectPage(ctx) {
  const [{ summary, items }] = await Promise.all([get('/api/catalog'), loadSpecs()]);
  const nameOf = (id) => items.find((e) => e.id === id)?.name ?? id;
  const lang = () => (locale() === 'zh' ? 'zh' : 'en');
  let tab = location.hash.includes('/directory') ? 'directory' : 'mine';
  let route = '';
  let q = '';
  let links = [];
  /** link id -> the result of its last check in this visit. */
  const checks = {};

  const body = h('div', {});
  const tabsEl = h('div', { class: 'chips' });

  // ---- connections already made ----
  async function loadLinks() {
    links = (await get('/api/links')).items;
  }
  function mineView() {
    const checkAll = links.length > 1 ? h('div', { class: 'row end' }, h('button', { class: 'small', id: 'check-all', onclick: (e) => act(e.target, async () => {
      if (!(await confirmBox(t('connect.checkAllTitle'), t('connect.checkAllBody'), t('connect.checkAllGo'), t('common.cancel')))) return;
      for (const l of links) {
        try {
          checks[l.id] = await post(`/api/links/${l.id}/test`, {});
        } catch (err) {
          checks[l.id] = { ok: false, code: 'partner.fail', info: { error: err.message } };
        }
      }
      const good = links.filter((l) => checks[l.id]?.ok).length;
      show('mine');
      toast(t('connect.checkAllDone', { ok: good, bad: links.length - good }));
    }) }, t('connect.checkAll'))) : null;
    return h(
      'div',
      { class: 'list', id: 'links-list' },
      checkAll,
      links.length
        ? links.map((l) =>
            h(
              'article',
              { class: `card ${l.alive ? '' : 'done'}`, dataset: { link: l.id } },
              h('div', { class: 'row between wrap' }, h('div', {}, h('strong', {}, l.name), ' ', h('span', { class: 'chip' }, l.ref_type === 'hook_in' ? t('connect.route.hook_in') : t(`connect.route.${l.route}`))), h('span', { class: `chip ${l.alive ? 'ok' : 'locked'}` }, l.alive ? t('connect.mine.alive') : t('connect.mine.dead'))),
              h('div', { class: 'meta' }, h('span', {}, t('connect.mine.since', { when: fmtTime(l.created_at, locale()) }))),
              checks[l.id] ? h('p', { class: `notice ${checks[l.id].ok ? 'ok' : ''}`, dataset: { check: checks[l.id].ok ? 'ok' : 'bad' } }, checkText(checks[l.id])) : null,
              h('div', { class: 'row end' }, ...(LINK_BUTTONS.map((fn) => fn(l, refresh, (id, r) => { checks[id] = r; show('mine'); }))), h('button', { class: 'small danger', onclick: async () => {
                if (!(await confirmBox(t('connect.mine.removeTitle'), t('connect.mine.removeBody', { name: l.name }), t('connect.mine.remove'), t('common.cancel'), true))) return;
                await del(`/api/links/${l.id}`).catch((e) => toast(e.message, 'error'));
                toast(t('connect.mine.removed'));
                refresh();
              } }, t('connect.mine.remove'))),
            ),
          )
        : h('div', { class: 'empty' }, h('p', {}, t('connect.mine.none')), h('button', { class: 'primary', onclick: () => show('directory') }, t('connect.tab.directory'))),
    );
  }

  // ---- paste an address, an email address or a command: the app says which routes fit ----
  function detectBox() {
    const input = h('input', { type: 'text', id: 'detect-input', spellcheck: 'false', placeholder: t('connect.detect.placeholder'), 'aria-label': t('connect.detect.title') });
    const key = h('input', { type: 'password', id: 'detect-key', autocomplete: 'off', spellcheck: 'false', placeholder: t('connect.detect.key'), 'aria-label': t('connect.detect.key') });
    const out = h('div', { id: 'detect-result' });
    function paint(r) {
      if (!r.hits?.length) return clear(out, h('p', { class: 'notice', dataset: { detect: 'none' } }, t('connect.detect.none'), r.problem ? ` ${r.problem}` : ''));
      const name = h('input', { type: 'text', id: 'detect-name', value: r.hits.find((x) => x.name)?.name ?? '' });
      const done = () => { clear(out); input.value = ''; key.value = ''; toast(t('connect.done')); refresh('mine'); };
      clear(
        out,
        h('p', { class: 'hint' }, t(`connect.detect.kind.${r.kind}`)),
        field(t('connect.otherName'), name, t('connect.detect.nameHint')),
        r.hits.filter((hit) => OPEN[hit.route]).map((hit) =>
          h('div', { class: 'field', dataset: { hit: hit.route, confidence: hit.confidence } }, h('span', { class: 'label' }, t(`connect.route.${hit.route}`), ' ', h('span', { class: `chip ${hit.confidence === 'sure' ? 'ok' : hit.confidence === 'fallback' ? 'quiet' : ''}` }, t(`connect.detect.${hit.confidence}`))), hit.needs ? h('span', {}, t(`connect.detect.needs.${hit.needs}`)) : null, h('div', { class: 'row wrap' }, h('button', { class: `small ${hit.confidence === 'fallback' ? '' : 'primary'}`, dataset: { act: 'detect-use' }, onclick: () => {
            if (!name.value.trim()) { name.focus(); return toast(t('connect.detect.nameFirst'), 'error'); }
            OPEN[hit.route]({ entry_id: null, name: name.value.trim(), entry: null, prefill: hit, key: key.value || null }, done);
          } }, t('connect.detect.use')))),
        ),
      );
    }
    const go = h('button', { class: 'primary', id: 'detect-go', onclick: (e) => act(e.target, async () => {
      if (!input.value.trim()) return;
      clear(out, h('p', { class: 'hint' }, t('connect.detect.looking')));
      try {
        paint(await post('/api/interop/detect', { input: input.value.trim(), key: key.value || null }));
      } catch (err) {
        clear(out, h('p', { class: 'notice' }, err.message));
      }
    }) }, t('connect.detect.go'));
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go.click(); });
    return h('div', { class: 'card', id: 'detect-box' }, h('strong', {}, t('connect.detect.title')), h('p', { class: 'hint' }, t('connect.detect.hint')), h('div', { class: 'row wrap' }, input, key, go), out);
  }

  // ---- how to connect one product ----
  function routeBlocks(target, lines, close) {
    const done = () => { close(); toast(t('connect.done')); refresh('mine'); };
    return lines.map(([k, text]) =>
      h('div', { class: 'field', dataset: { route: k } }, h('span', { class: 'label' }, t(`connect.route.${k}`), (target.entry?.recipes ?? []).some((x) => x.route === k) ? [' ', h('span', { class: 'chip ok', dataset: { chip: 'recipe' } }, t('connect.recipe.ready'))] : null), h('span', {}, text), ACTIONS[k] ? h('div', { class: 'row wrap' }, ACTIONS[k](target, done)) : null),
    );
  }
  function howDialog(e) {
    const lines = explain(e, nameOf);
    dialog(t('connect.howTitle', { name: e.name }), (close) => [
      h('p', { class: 'muted' }, e.what[lang()]),
      lines.length ? routeBlocks({ entry_id: e.id, name: e.name, entry: e }, lines, close) : h('p', { class: 'notice' }, t(`connect.why.${e.why_none ?? 'undocumented'}`)),
      e.note ? h('p', { class: 'hint', dataset: { note: 'lead' } }, e.note[lang()]) : null,
      // The hand-off fits every product, also one with no interface at all. It is not counted as a connection route.
      e.status === 'ended' ? null : routeBlocks({ entry_id: e.id, name: e.name, entry: e }, [['manual', t('connect.explain.manual')]], close),
      h('div', { class: 'row end' }, h('button', { onclick: close }, t('common.done'))),
    ]);
  }
  function otherDialog() {
    const name = h('input', { type: 'text', id: 'other-name' });
    const routes = Object.keys(GENERIC).filter((k) => ACTIONS[k]);
    const pick = select(routes.map((k) => [k, t(`connect.route.${k}`)]), routes[0], { id: 'other-route' });
    const slot = h('div', {});
    dialog(t('connect.other'), (close) => {
      const paint = () => {
        const target = { entry_id: null, name: name.value.trim(), entry: null };
        clear(slot, target.name ? routeBlocks(target, [[pick.value, t(GENERIC[pick.value])]], close) : null);
      };
      name.addEventListener('input', paint);
      pick.addEventListener('change', paint);
      return [field(t('connect.otherName'), name), field(t('connect.otherRoute'), pick), slot, h('div', { class: 'row end' }, h('button', { onclick: close }, t('common.cancel')))];
    });
  }

  // ---- the directory ----
  function card(e) {
    const keys = ROUTES.filter((k) => k in e.routes);
    const linked = links.filter((l) => l.entry_id === e.id && l.alive).length;
    return h(
      'article',
      { class: `card ${keys.length ? '' : 'done'}`, dataset: { entry: e.id } },
      h('div', { class: 'row between wrap' }, h('div', {}, h('strong', {}, e.name), linked ? [' ', h('span', { class: 'chip ok' }, t('connect.done'))] : null, e.added ? [' ', h('span', { class: 'chip', dataset: { chip: 'added' } }, t('connect.added'))] : null), h('button', { class: 'small', onclick: () => howDialog(e) }, t('connect.how'))),
      h('div', {}, e.what[lang()]),
      h('div', { class: 'meta' }, h('span', {}, e.added ? e.kind : t(`connect.kind.${e.kind}`)), h('span', {}, e.added ? '' : t(`connect.status.${e.status}`)), h('span', {}, e.open ? t('connect.open') : t('connect.closedSrc')), e.recipes?.length ? h('span', { dataset: { meta: 'recipes' } }, t('connect.recipe.count', { n: e.recipes.length })) : null),
      h('div', { class: 'chips' }, keys.length ? keys.map((k) => h('span', { class: `chip ${k === 'acp' && e.routes.acp === 'maybe' ? 'quiet' : ''}` }, t(`connect.route.${k}`))) : h('span', { class: 'chip locked' }, t('connect.filter.none'))),
    );
  }
  function directoryView() {
    const listEl = h('div', { class: 'list', id: 'catalog-list' });
    const countEl = h('span', { class: 'muted', id: 'catalog-count' });
    const filterEl = h('div', { class: 'chips' });
    const search = h('input', { type: 'search', value: q, placeholder: t('connect.search'), 'aria-label': t('connect.search'), id: 'catalog-search', oninput: () => { q = search.value.trim().toLowerCase(); paint(); } });
    function paint() {
      const shown = items.filter((e) => {
        if (q && !`${e.name} ${e.what.en} ${e.what.zh}`.toLowerCase().includes(q)) return false;
        if (route === 'none') return Object.keys(e.routes).length === 0;
        return !route || route in e.routes;
      });
      countEl.textContent = t('connect.count', { n: shown.length });
      clear(listEl, shown.length ? shown.map(card) : h('div', { class: 'empty' }, h('p', {}, t('connect.nothing'))));
      clear(
        filterEl,
        [['', t('connect.filter.all'), summary.total], ...ROUTES.filter((k) => summary.routes[k]).map((k) => [k, t(`connect.route.${k}`), summary.routes[k]]), ['none', t('connect.filter.none'), summary.not_connectable]].map(([k, label, n]) =>
          h('button', { class: `chip-btn ${route === k ? 'on' : ''}`, dataset: { filter: k || 'all' }, onclick: () => { route = k; paint(); } }, `${label} ${n}`),
        ),
      );
    }
    paint();
    return h('div', {}, h('div', { class: 'card' }, h('p', { id: 'catalog-summary' }, t('connect.summary', { total: summary.total, yes: summary.connectable, no: summary.not_connectable }), ' ', t('connect.summaryHandoff')),
      h('p', { class: 'hint', id: 'catalog-recipes' }, t('connect.summaryRecipes', { n: summary.recipes, products: items.filter((e) => e.recipes?.length).length }), summary.added ? ` ${t('connect.summaryAdded', { n: summary.added })}` : ''),
      summary.problems?.length ? h('div', { class: 'notice', id: 'catalog-problems' }, h('strong', {}, t('connect.problems')), h('ul', {}, summary.problems.map((x) => h('li', {}, `${x.file}: ${x.problem}`)))) : null, h('p', { class: 'hint' }, t('connect.source', { site: summary.source, date: summary.read_on })), search, filterEl, countEl), listEl);
  }

  function show(which) {
    tab = which;
    clear(tabsEl, [['mine', `${t('connect.tab.mine')}${links.length ? ` ${links.length}` : ''}`], ['directory', t('connect.tab.directory')]].map(([k, label]) => h('button', { class: `chip-btn ${tab === k ? 'on' : ''}`, dataset: { tab: k }, onclick: () => show(k) }, label)));
    clear(body, tab === 'mine' ? mineView() : directoryView());
  }
  async function refresh(which = tab) {
    await loadLinks();
    show(which);
  }

  await loadLinks();
  if (!links.length && !location.hash.includes('/mine')) tab = 'directory';
  show(tab);
  return h(
    'div',
    { class: 'page' },
    h('header', { class: 'page-head' }, h('div', {}, h('h1', {}, t('nav.connect')), h('p', { class: 'muted' }, t('connect.intro'))), h('button', { class: 'primary', id: 'connect-other', onclick: otherDialog }, t('connect.other'))),
    detectBox(),
    tabsEl,
    body,
  );
}

/** Extra buttons on a connection's card (for example "test"). Later versions add to this. */
export const LINK_BUTTONS = [signInButton, testButton, composeButton];
