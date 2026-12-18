import { get, h, clear, fmtTime, select } from '../lib.js';
import { t, locale, actionLabel, actorLabel, domainLabel } from '../i18n.js';

const FILTERS = ['', 'memory.read', 'send.model', 'send.outbound', 'memory.write', 'memory.delete', 'memory.propose', 'pass.issue', 'pass.revoke', 'workflow.run', 'vault.export'];
let action = '';
let offset = 0;
const PAGE = 100;

function detailText(d) {
  if (!d) return '';
  return Object.entries(d)
    .filter(([, v]) => v != null && v !== '')
    .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`)
    .join(' · ')
    .slice(0, 300);
}

export async function auditPage() {
  const body = h('tbody', {});
  const pager = h('div', { class: 'row between' });
  async function load() {
    const qs = new URLSearchParams({ limit: String(PAGE), offset: String(offset) });
    if (action) qs.set('action', action);
    const data = await get(`/api/audit?${qs}`);
    clear(
      body,
      data.items.length
        ? data.items.map((a) => h('tr', {}, h('td', { class: 'nowrap' }, fmtTime(a.ts, locale())), h('td', {}, actorLabel(a.actor)), h('td', {}, actionLabel(a.action)), h('td', {}, a.domain ? domainLabel(a.domain) : ''), h('td', { class: 'detail' }, detailText(a.detail))))
        : h('tr', {}, h('td', { colspan: 5, class: 'muted' }, t('audit.none'))),
    );
    clear(
      pager,
      h('span', { class: 'muted' }, t('audit.count', { n: data.total })),
      h('div', { class: 'row' }, h('button', { class: 'small', disabled: offset === 0, onclick: () => { offset = Math.max(0, offset - PAGE); load(); } }, '←'), h('button', { class: 'small', disabled: offset + PAGE >= data.total, onclick: () => { offset += PAGE; load(); } }, '→')),
    );
  }
  await load();
  return h(
    'div',
    { class: 'page wide' },
    h('header', { class: 'page-head' }, h('div', {}, h('h1', {}, t('nav.audit')), h('p', { class: 'muted' }, t('audit.intro'))), select(FILTERS.map((f) => [f, f ? actionLabel(f) : t('audit.all')]), action, { 'aria-label': t('audit.filter'), onchange: (e) => { action = e.target.value; offset = 0; load(); } })),
    h('div', { class: 'table-wrap' }, h('table', {}, h('thead', {}, h('tr', {}, [t('audit.when'), t('audit.who'), t('audit.what'), t('memories.domain'), t('audit.detail')].map((x) => h('th', {}, x)))), body)),
    pager,
  );
}
