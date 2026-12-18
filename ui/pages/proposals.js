import { get, post, h, clear, act, fmtTime, select } from '../lib.js';
import { t, locale, domainLabel, visibilityLabel } from '../i18n.js';

export async function proposalsPage(ctx) {
  const st = ctx.state;
  const listEl = h('div', { class: 'list' });
  const rateEl = h('p', { class: 'muted' });

  function card(p) {
    const content = h('textarea', { rows: 2, value: p.content, 'aria-label': t('memories.content') });
    const domain = select(st.domains.map((d) => [d, domainLabel(d)]), p.domain, { 'aria-label': t('memories.domain') });
    const visibility = select(st.visibilities.map((v) => [v, visibilityLabel(v)]), p.visibility, { 'aria-label': t('memories.visibility') });
    const el = h('article', { class: 'card' });
    const decide = (path, body) => (e) => act(e.target, async () => {
      await post(`/api/proposals/${p.id}/${path}`, body ? body() : {});
      el.remove();
      await ctx.refresh();
      if (!listEl.children.length) load();
    });
    clear(
      el,
      h('div', { class: 'meta' }, h('span', {}, t('proposals.from', { who: p.source_partner || p.source_type })), h('span', {}, `${t('memories.confidence')} ${Math.round(p.confidence * 100)}%`), h('span', {}, fmtTime(p.created_at, locale()))),
      content,
      h(
        'div',
        { class: 'row between wrap' },
        h('div', { class: 'row' }, domain, visibility),
        h('div', { class: 'row' }, h('button', { onclick: decide('reject') }, t('proposals.reject')), h('button', { class: 'primary', onclick: decide('approve', () => ({ content: content.value.trim(), domain: domain.value, visibility: visibility.value })) }, t('proposals.approve'))),
      ),
    );
    return el;
  }

  async function load() {
    const data = await get('/api/proposals?status=pending');
    clear(listEl, data.items.length ? data.items.map(card) : h('div', { class: 'empty' }, h('p', {}, t('proposals.none'))));
    const r = data.rate;
    rateEl.textContent = r.rate == null ? '' : t('proposals.rate', { pct: Math.round(r.rate * 100), a: r.approved, r: r.rejected });
  }
  await load();
  return h('div', { class: 'page' }, h('header', { class: 'page-head' }, h('div', {}, h('h1', {}, t('nav.proposals')), h('p', { class: 'muted' }, t('proposals.intro')))), rateEl, listEl);
}
