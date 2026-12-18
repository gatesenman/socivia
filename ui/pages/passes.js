import { get, post, put, h, clear, act, fmtTime, confirmBox, dialog, field, copy, toast } from '../lib.js';
import { t, locale, domainLabel, partnerLabel } from '../i18n.js';

export async function passesPage(ctx) {
  const st = ctx.state;
  const listEl = h('div', { class: 'list' });

  function domainBoxes(current) {
    const boxes = Object.fromEntries(st.domains.map((d) => [d, h('input', { type: 'checkbox', checked: current.includes(d) })]));
    return {
      el: h('div', { class: 'row wrap' }, st.domains.map((d) => h('label', { class: `inline ${st.sensitive_domains.includes(d) ? 'locked' : ''}` }, boxes[d], ' ', domainLabel(d), st.sensitive_domains.includes(d) ? ` (${t('passes.sensitive')})` : ''))),
      value: () => st.domains.filter((d) => boxes[d].checked),
    };
  }
  const holderName = (p) => (p.holder_type === 'partner' ? partnerLabel({ id: p.holder_id, label: p.holder_name }) : p.holder_name);

  function tokenDialog(token) {
    const origin = location.origin;
    const http = JSON.stringify({ mcpServers: { 'memory-vault': { type: 'http', url: `${origin}/mcp`, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
    const stdio = JSON.stringify({ mcpServers: { 'memory-vault': { command: 'npx', args: ['homenode-mcp'], env: { HOMENODE_PASS_TOKEN: token } } } }, null, 2);
    dialog(t('passes.tokenTitle'), (close) => [
      h('p', { class: 'notice' }, t('passes.tokenOnce')),
      h('pre', { class: 'code' }, token),
      h('button', { class: 'small', onclick: async () => (await copy(token)) && toast(t('common.copied')) }, t('common.copy')),
      h('h3', {}, t('passes.howHttp')),
      h('pre', { class: 'code' }, http),
      h('h3', {}, t('passes.howStdio')),
      h('pre', { class: 'code' }, stdio),
      h('p', { class: 'hint' }, t('passes.howNote')),
      h('div', { class: 'row end' }, h('button', { class: 'primary', onclick: close }, t('common.done'))),
    ]);
  }

  function card(p) {
    const boxes = domainBoxes(p.domains);
    const canPropose = h('input', { type: 'checkbox', checked: p.can_propose });
    const expires = h('input', { type: 'date', value: p.expires_at ? p.expires_at.slice(0, 10) : '' });
    const status = p.revoked_at ? t('passes.revoked', { when: fmtTime(p.revoked_at, locale()) }) : !p.active ? t('passes.expired') : t('passes.active');
    return h(
      'article',
      { class: `card ${p.active ? '' : 'done'}` },
      h('div', { class: 'row between wrap' }, h('div', {}, h('strong', {}, holderName(p)), ' ', h('span', { class: 'chip quiet' }, t(`passes.type.${p.holder_type}`)), p.has_token ? h('span', { class: 'chip quiet' }, 'MCP') : null), h('span', { class: `chip ${p.active ? 'ok' : 'locked'}` }, status)),
      p.active
        ? [
            h('div', { class: 'field' }, h('span', { class: 'label' }, t('passes.domains')), boxes.el),
            h('div', { class: 'row wrap' }, h('label', { class: 'inline' }, canPropose, ' ', t('passes.canPropose')), h('label', { class: 'inline' }, t('passes.expires'), ' ', expires)),
            h(
              'div',
              { class: 'row end' },
              h('button', { class: 'danger', onclick: async () => {
                if (!(await confirmBox(t('passes.revokeTitle'), t('passes.revokeBody', { who: holderName(p) }), t('passes.revoke'), t('common.cancel'), true))) return;
                await post(`/api/passes/${p.id}/revoke`).catch((e) => toast(e.message, 'error'));
                load();
              } }, t('passes.revoke')),
              h('button', { class: 'primary', onclick: (e) => act(e.target, async () => {
                await put(`/api/passes/${p.id}`, { domains: boxes.value(), can_propose: canPropose.checked, expires_at: expires.value ? new Date(`${expires.value}T23:59:59`).toISOString() : null });
                toast(t('common.saved'));
                load();
              }) }, t('common.save')),
            ),
          ]
        : [
            h('div', { class: 'meta' }, p.domains.map((d) => h('span', { class: 'chip quiet' }, domainLabel(d)))),
            p.holder_type !== 'tool' ? h('div', { class: 'row end' }, h('button', { onclick: (e) => act(e.target, async () => { await post('/api/passes/reissue', { holder_type: p.holder_type, holder_id: p.holder_id, holder_name: p.holder_name }); load(); }) }, t('passes.reissue'))) : null,
          ],
    );
  }

  async function load() {
    const { items } = await get('/api/passes');
    // Show the live pass for each holder first; old ones only when nothing replaced them.
    const liveHolders = new Set(items.filter((p) => p.active).map((p) => `${p.holder_type}:${p.holder_id}`));
    const shown = items.filter((p) => p.active || !liveHolders.has(`${p.holder_type}:${p.holder_id}`));
    clear(listEl, shown.length ? shown.map(card) : h('div', { class: 'empty' }, h('p', {}, t('passes.none'))));
  }

  function issue() {
    const name = h('input', { type: 'text', placeholder: t('passes.toolPlaceholder') });
    const boxes = domainBoxes(st.default_domains);
    const canPropose = h('input', { type: 'checkbox', checked: true });
    dialog(t('passes.issue'), (close) => [
      h('p', { class: 'muted' }, t('passes.issueHelp')),
      field(t('passes.toolName'), name),
      h('div', { class: 'field' }, h('span', { class: 'label' }, t('passes.domains')), boxes.el),
      h('label', { class: 'inline' }, canPropose, ' ', t('passes.canPropose')),
      h('div', { class: 'row end' }, h('button', { onclick: close }, t('common.cancel')), h('button', { class: 'primary', onclick: (e) => act(e.target, async () => {
        const r = await post('/api/passes', { holder_name: name.value.trim(), domains: boxes.value(), can_propose: canPropose.checked });
        close();
        load();
        tokenDialog(r.token);
      }) }, t('passes.issue'))),
    ]);
  }

  await load();
  return h('div', { class: 'page' }, h('header', { class: 'page-head' }, h('div', {}, h('h1', {}, t('nav.passes')), h('p', { class: 'muted' }, t('passes.intro'))), h('button', { class: 'primary', onclick: issue }, t('passes.issue'))), listEl);
}
