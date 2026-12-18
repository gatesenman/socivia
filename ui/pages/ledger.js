import { get, put, h, clear, act, fmtTime, fmtNum, fmtUsd, toast } from '../lib.js';
import { t, locale, partnerLabel, workflowLabel } from '../i18n.js';

export async function ledgerPage(ctx) {
  const d = await get('/api/ledger');
  const w = d.week;
  const L = locale();
  const tile = (label, value, sub) => h('div', { class: 'tile' }, h('div', { class: 'tile-label' }, label), h('div', { class: 'tile-value' }, value), sub ? h('div', { class: 'tile-sub' }, sub) : null);
  const hourly = h('input', { type: 'number', min: 0, step: 1, value: d.hourly_value ?? '', class: 'narrow', placeholder: '—', 'aria-label': t('ledger.hourly') });
  const self = w.token_self_sufficiency;
  const table = (heads, rows) => h('div', { class: 'table-wrap' }, h('table', {}, h('thead', {}, h('tr', {}, heads.map((x) => h('th', {}, x)))), h('tbody', {}, rows.length ? rows.map((r) => h('tr', {}, r.map((c) => h('td', {}, c)))) : h('tr', {}, h('td', { colspan: heads.length, class: 'muted' }, t('ledger.nothing'))))));

  const model = h('input', { type: 'text', placeholder: t('ledger.modelId') });
  const pin = h('input', { type: 'number', min: 0, step: 0.01, class: 'narrow', placeholder: t('ledger.in') });
  const pout = h('input', { type: 'number', min: 0, step: 0.01, class: 'narrow', placeholder: t('ledger.out') });

  return h(
    'div',
    { class: 'page' },
    h('header', { class: 'page-head' }, h('div', {}, h('h1', {}, t('nav.ledger')), h('p', { class: 'muted' }, t('ledger.intro')))),
    h('h2', {}, t('ledger.thisWeek')),
    h(
      'div',
      { class: 'tiles' },
      tile(t('ledger.tokens'), fmtNum(w.tokens_in + w.tokens_out, L), t('ledger.inOut', { i: fmtNum(w.tokens_in, L), o: fmtNum(w.tokens_out, L) })),
      tile(t('ledger.cost'), fmtUsd(w.cost_usd), w.unpriced_entries ? t('ledger.unpriced', { n: w.unpriced_entries }) : t('ledger.lastWeek', { v: fmtUsd(d.last_week.cost_usd) })),
      tile(t('ledger.saved'), t('ledger.hours', { h: w.hours_saved.toFixed(1) }), t('ledger.runs', { n: w.workflow_runs })),
      tile(t('ledger.self'), self == null ? '—' : `${self >= 10 ? Math.round(self) : self.toFixed(1)}×`, self == null ? t('ledger.selfNeed') : self >= 1 ? t('ledger.selfYes') : t('ledger.selfNo')),
    ),
    h('div', { class: 'card row wrap' }, h('label', { class: 'inline' }, t('ledger.hourly'), ' ', hourly), h('button', { class: 'small', onclick: (e) => act(e.target, async () => { await put('/api/settings', { hourly_value: hourly.value === '' ? null : Number(hourly.value) }); toast(t('common.saved')); ctx.rerender(); }) }, t('common.save')), h('span', { class: 'hint' }, t('ledger.hourlyHint'))),
    h('h2', {}, t('ledger.byWorkflow')),
    table([t('ledger.what'), t('ledger.runsCol'), t('ledger.minutes'), t('ledger.tokens'), t('ledger.cost')], w.by_label.map((r) => [workflowLabel(r.label), fmtNum(r.runs, L), Math.round(r.minutes_saved), fmtNum(r.tokens_in + r.tokens_out, L), fmtUsd(r.cost_usd)])),
    h('h2', {}, t('ledger.byPartner')),
    table([t('chat.partner'), t('ledger.calls'), t('ledger.tokens'), t('ledger.cost')], w.by_provider.map((r) => [partnerLabel({ id: r.provider, label: r.provider }), fmtNum(r.entries, L), fmtNum(r.tokens_in + r.tokens_out, L), fmtUsd(r.cost_usd)])),
    h('p', { class: 'muted' }, d.proposals.rate == null ? '' : t('proposals.rate', { pct: Math.round(d.proposals.rate * 100), a: d.proposals.approved, r: d.proposals.rejected })),
    h('h2', {}, t('ledger.recent')),
    table([t('audit.when'), t('ledger.what'), t('ledger.model'), t('ledger.tokens'), t('ledger.cost'), t('ledger.minutes')], d.entries.map((e) => [fmtTime(e.ts, L), workflowLabel(e.label), e.model ?? '', fmtNum(e.tokens_in + e.tokens_out, L), e.cost_usd == null ? '?' : fmtUsd(e.cost_usd), e.minutes_saved ? Math.round(e.minutes_saved) : ''])),
    h(
      'details',
      { class: 'card settings-fold' },
      h('summary', {}, t('ledger.prices')),
      h('p', { class: 'hint' }, t('ledger.pricesHint')),
      table([t('ledger.model'), t('ledger.in'), t('ledger.out')], Object.entries(d.prices).map(([m, p]) => [m, fmtUsd(p.in), fmtUsd(p.out)])),
      h('div', { class: 'row wrap' }, model, pin, pout, h('button', { class: 'small', onclick: (e) => act(e.target, async () => { await put('/api/ledger/prices', { model: model.value.trim(), in: Number(pin.value), out: Number(pout.value) }); ctx.rerender(); }) }, t('ledger.setPrice'))),
    ),
  );
}
