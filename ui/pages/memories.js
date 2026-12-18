import { get, post, put, del, h, clear, act, fmtTime, confirmBox, dialog, download, field, select, toast } from '../lib.js';
import { t, locale, domainLabel, visibilityLabel, sourceLabel } from '../i18n.js';

let filter = { domain: '', q: '' };

export async function memoriesPage(ctx) {
  const st = ctx.state;
  const listEl = h('div', { class: 'list' });
  const chips = h('div', { class: 'chips' });
  const search = h('input', { type: 'search', placeholder: t('memories.search'), 'aria-label': t('memories.search'), value: filter.q });
  let timer = null;
  search.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => { filter.q = search.value.trim(); load(); }, 250);
  });

  function editor(mem, onSaved) {
    const content = h('textarea', { rows: 4, value: mem?.content ?? '' });
    const domain = select(st.domains.map((d) => [d, domainLabel(d)]), mem?.domain ?? 'other');
    const visibility = select(st.visibilities.map((v) => [v, visibilityLabel(v)]), mem?.visibility ?? 'partners');
    const confidence = h('input', { type: 'number', min: 0, max: 1, step: 0.05, value: mem?.confidence ?? 1 });
    dialog(mem ? t('memories.edit') : t('memories.add'), (close) => [
      field(t('memories.content'), content),
      h('div', { class: 'grid3' }, field(t('memories.domain'), domain), field(t('memories.visibility'), visibility, t('memories.visibilityHint')), field(t('memories.confidence'), confidence)),
      h(
        'div',
        { class: 'row end' },
        h('button', { onclick: close }, t('common.cancel')),
        h('button', { class: 'primary', onclick: (e) => act(e.target, async () => {
          const body = { content: content.value.trim(), domain: domain.value, visibility: visibility.value, confidence: Number(confidence.value) };
          if (!body.content) throw new Error(t('memories.needContent'));
          if (mem) await put(`/api/memories/${mem.id}`, body);
          else await post('/api/memories', body);
          close();
          onSaved();
        }) }, t('common.save')),
      ),
    ]);
  }

  function card(m) {
    return h(
      'article',
      { class: 'card memory' },
      h('div', { class: 'memory-text' }, m.content),
      h(
        'div',
        { class: 'row between wrap' },
        h(
          'div',
          { class: 'meta' },
          h('span', { class: `chip ${st.sensitive_domains.includes(m.domain) ? 'locked' : ''}` }, domainLabel(m.domain)),
          h('span', { class: 'chip quiet' }, visibilityLabel(m.visibility)),
          h('span', {}, sourceLabel(m.source)),
          h('span', {}, `${t('memories.confidence')} ${Math.round(m.confidence * 100)}%`),
          h('span', {}, fmtTime(m.updated_at, locale())),
        ),
        h(
          'div',
          { class: 'row' },
          h('button', { class: 'small', onclick: () => editor(m, load) }, t('common.edit')),
          h('button', { class: 'small', onclick: async () => {
            if (!(await confirmBox(t('memories.deleteTitle'), m.content.slice(0, 200), t('common.delete'), t('common.cancel'), true))) return;
            await del(`/api/memories/${m.id}`).catch((e) => toast(e.message, 'error'));
            load();
            ctx.refresh();
          } }, t('common.delete')),
        ),
      ),
    );
  }

  async function load() {
    const qs = new URLSearchParams({ limit: '200' });
    if (filter.domain) qs.set('domain', filter.domain);
    if (filter.q) qs.set('q', filter.q);
    const data = await get(`/api/memories?${qs}`);
    const total = Object.values(data.by_domain).reduce((a, b) => a + b, 0);
    clear(
      chips,
      h('button', { class: `chip-btn ${filter.domain === '' ? 'on' : ''}`, onclick: () => { filter.domain = ''; load(); } }, `${t('memories.all')} ${total}`),
      st.domains.map((d) => h('button', { class: `chip-btn ${filter.domain === d ? 'on' : ''}`, onclick: () => { filter.domain = d; load(); } }, `${domainLabel(d)} ${data.by_domain[d] ?? 0}`)),
    );
    clear(listEl, data.items.length ? data.items.map(card) : h('div', { class: 'empty' }, h('p', {}, filter.q || filter.domain ? t('memories.noneFound') : t('memories.none'))), data.total > data.items.length ? h('p', { class: 'muted' }, t('memories.more', { n: data.total - data.items.length })) : null);
  }

  const fileInput = h('input', { type: 'file', accept: 'application/json,.json', hidden: true });
  fileInput.addEventListener('change', async () => {
    const f = fileInput.files?.[0];
    fileInput.value = '';
    if (!f) return;
    try {
      const pkg = JSON.parse(await f.text());
      const r = await post('/api/import', { package: pkg });
      toast(t('memories.imported', { n: r.imported, s: r.skipped }));
      load();
      ctx.refresh();
    } catch (e) {
      toast(`${t('memories.importFailed')} ${e.message}`, 'error');
    }
  });

  function importFromAssistant() {
    const text = h('textarea', { rows: 10, placeholder: t('memories.pastePlaceholder') });
    const from = h('input', { type: 'text', placeholder: 'ChatGPT / Claude / Gemini …' });
    dialog(t('memories.importAssistant'), (close) => [
      h('p', { class: 'muted' }, t('memories.importAssistantHelp')),
      field(t('memories.importFrom'), from),
      field(t('memories.importText'), text),
      h('div', { class: 'row end' }, h('button', { onclick: close }, t('common.cancel')), h('button', { class: 'primary', onclick: (e) => act(e.target, async () => {
        const r = await post('/api/import/text', { text: text.value, from: from.value.trim() });
        close();
        toast(t('memories.importQueued', { n: r.proposals.length }));
        await ctx.refresh();
        if (r.proposals.length) ctx.go('proposals');
      }) }, t('memories.importRun'))),
    ]);
  }

  await load();
  return h(
    'div',
    { class: 'page' },
    h(
      'header',
      { class: 'page-head' },
      h('div', {}, h('h1', {}, t('nav.memories')), h('p', { class: 'muted' }, t('memories.intro'))),
      h(
        'div',
        { class: 'row wrap' },
        h('button', { class: 'primary', onclick: () => editor(null, () => { load(); ctx.refresh(); }) }, t('memories.add')),
        h('button', { onclick: importFromAssistant }, t('memories.importAssistant')),
        h('button', { onclick: () => fileInput.click() }, t('memories.importFile')),
        h('button', { onclick: (e) => act(e.target, async () => { const pkg = await get('/api/export'); download(`memories-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(pkg, null, 2)); }) }, t('memories.export')),
        fileInput,
      ),
    ),
    search,
    chips,
    listEl,
  );
}
