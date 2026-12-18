import { get, post, put, del, h, clear, act, fmtTime, confirmBox, field, select, toast, download } from '../lib.js';
import { t, locale, partnerLabel } from '../i18n.js';

function section(title, hint, ...children) {
  return h('section', { class: 'card settings' }, h('h2', {}, title), hint ? h('p', { class: 'muted' }, hint) : null, children);
}

/** A box for a secret. It never shows what is saved; an empty box leaves the saved value alone. */
function secretInput(has, placeholder) {
  return h('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: has ? t('settings.secretSaved') : placeholder });
}

/** One connected outside tool (an MCP server the owner added). */
function toolCard(ctx, s) {
  const pick = select([[s.tool ?? '', s.tool ?? t('settings.toolPickNone')]], s.tool ?? '');
  const args = h('textarea', { rows: 2, spellcheck: 'false', value: JSON.stringify(s.args ?? {}) });
  const on = h('input', { type: 'checkbox', checked: s.enabled });
  const token = secretInput(s.has_token, t('settings.toolToken'));
  let host = '';
  try {
    host = s.transport === 'stdio' ? s.command?.[0] ?? '' : new URL(s.url).host;
  } catch {
    host = '';
  }
  const save = async (confirm_unmarked = false) => {
    let parsed;
    try {
      parsed = JSON.parse(args.value.trim() || '{}');
    } catch {
      throw new Error(t('settings.toolArgsBad'));
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(t('settings.toolArgsBad'));
    const body = { tool: pick.value || null, args: parsed, enabled: on.checked, confirm_unmarked };
    if (token.value) body.token = token.value.trim();
    try {
      await put(`/api/connectors/tools/${s.id}`, body);
    } catch (e) {
      if (e.code !== 'unmarked_tool') throw e;
      if (!(await confirmBox(t('settings.toolConfirmTitle'), t('settings.toolConfirmBody', { tool: pick.value }), t('settings.toolConfirm'), t('common.cancel'), true))) return false;
      await put(`/api/connectors/tools/${s.id}`, { ...body, confirm_unmarked: true });
    }
    return true;
  };
  return h(
    'div',
    { class: 'partner' },
    h('div', { class: 'row between wrap' }, h('div', { class: 'row' }, h('strong', {}, s.name), h('span', { class: 'chip quiet' }, host), s.tool ? h('span', { class: `chip ${s.confirmed_unmarked ? 'locked' : 'ok'}` }, s.confirmed_unmarked ? t('settings.toolUnmarked') : t('settings.toolReadOnly')) : null), h('label', { class: 'inline' }, on, ' ', t('settings.toolOn'))),
    h('div', { class: 'grid2' }, field(t('settings.toolPick'), h('div', { class: 'row' }, pick, h('button', { class: 'small', onclick: (e) => act(e.target, async () => {
      const { tools } = await get(`/api/connectors/tools/${s.id}/tools`);
      const current = pick.value;
      clear(pick, tools.map((x) => h('option', { value: x.name, title: x.description, selected: x.name === current }, `${x.name}${x.read_only ? '' : ` (${t('settings.toolUnmarked')})`}`)));
    }) }, t('settings.toolLoad')))), s.auth === 'oauth' ? field(t('settings.toolSignin'), h('span', { class: `chip ${s.signed_in ? 'ok' : 'locked'}` }, s.signed_in ? t('settings.toolSignedIn') : t('settings.toolSignedOut')), t('settings.toolSigninHint')) : field(t('settings.toolToken'), token)),
    field(t('settings.toolArgs'), args),
    s.last_error ? h('p', { class: 'notice error' }, `${t('settings.lastError')} ${s.last_error}`) : null,
    h(
      'div',
      { class: 'row end wrap' },
      h('button', { class: 'danger', onclick: (e) => act(e.target, async () => { await del(`/api/connectors/tools/${s.id}`); ctx.rerender(); }) }, t('settings.toolRemove')),
      s.auth === 'oauth' && s.signed_in ? h('button', { onclick: (e) => act(e.target, async () => { await post(`/api/connectors/tools/${s.id}/signout`, {}); ctx.rerender(); }) }, t('settings.toolSignOut')) : null,
      s.tool ? h('button', { onclick: (e) => act(e.target, async () => { const r = await post(`/api/connectors/tools/${s.id}/test`); toast(t('settings.toolTestOk', { n: r.lines })); }) }, t('settings.test')) : null,
      h('button', { class: 'primary', onclick: (e) => act(e.target, async () => { if (await save()) { toast(t('common.saved')); ctx.rerender(); } }) }, t('common.save')),
    ),
  );
}

function partnerCard(ctx, p, isDefault) {
  if (p.id === 'demo' || p.custom) return null;
  const enabled = h('input', { type: 'checkbox', checked: p.enabled });
  const key = p.needsKey ? secretInput(p.hasKey, t('settings.keyPlaceholder')) : null;
  const listId = `models-${p.id}`;
  const model = h('input', { type: 'text', value: p.model ?? '', list: listId, placeholder: t('settings.modelPlaceholder') });
  const datalist = h('datalist', { id: listId });
  const base = h('input', { type: 'text', value: p.baseUrl ?? '', placeholder: p.id === 'ollama' ? 'http://127.0.0.1:11434' : t('settings.baseDefault') });
  const state = p.configured ? h('span', { class: 'chip ok' }, t('settings.ready')) : h('span', { class: 'chip quiet' }, p.enabled ? t('settings.incomplete') : t('settings.off'));
  return h(
    'div',
    { class: 'partner' },
    h('div', { class: 'row between wrap' }, h('div', { class: 'row' }, h('strong', {}, partnerLabel(p)), state, p.runsLocally ? h('span', { class: 'chip quiet' }, t('settings.local')) : null, isDefault ? h('span', { class: 'chip' }, t('settings.default')) : null), h('label', { class: 'inline' }, enabled, ' ', t('settings.use'))),
    h('div', { class: 'grid2' }, key ? field(t('settings.key'), key, t(`settings.keyHint.${p.id}`)) : field(t('settings.address'), base, t('settings.ollamaHint')), field(t('settings.model'), h('div', { class: 'row' }, model, datalist, h('button', { class: 'small', onclick: (e) => act(e.target, async () => {
      const { models } = await get(`/api/partners/${p.id}/models`);
      clear(datalist, models.map((m) => h('option', { value: m.id }, m.label ?? m.id)));
      toast(t('settings.modelsLoaded', { n: models.length }));
      model.focus();
    }) }, t('settings.listModels'))), p.id === 'anthropic' ? t('settings.modelHintClaude') : t('settings.modelHint'))),
    key ? h('details', {}, h('summary', {}, t('settings.advanced')), field(t('settings.address'), base, t('settings.addressHint'))) : null,
    h(
      'div',
      { class: 'row end' },
      p.hasKey ? h('button', { onclick: (e) => act(e.target, async () => { await put(`/api/partners/${p.id}`, { key: null }); toast(t('settings.keyRemoved')); ctx.rerender(); }) }, t('settings.removeKey')) : null,
      p.configured && !isDefault ? h('button', { onclick: (e) => act(e.target, async () => { await post('/api/partners/default', { id: p.id }); await ctx.refresh(); ctx.rerender(); }) }, t('settings.makeDefault')) : null,
      h('button', { class: 'primary', onclick: (e) => act(e.target, async () => {
        const body = { enabled: enabled.checked || (!!key && !!key.value), model: model.value, baseUrl: base.value };
        if (key && key.value) body.key = key.value;
        await put(`/api/partners/${p.id}`, body);
        if (key) key.value = '';
        toast(t('common.saved'));
        await ctx.refresh();
        ctx.rerender();
      }) }, t('common.save')),
    ),
  );
}

export async function settingsPage(ctx) {
  const st = ctx.state;
  const [pd, cn] = await Promise.all([get('/api/partners'), get('/api/connectors')]);
  const usable = pd.partners.filter((p) => p.configured && p.id !== 'demo');

  // ---- language ----
  const lang = select([['zh', '中文'], ['en', 'English']], locale(), { onchange: (e) => ctx.setLocale(e.target.value) });

  // ---- routing ----
  const auto = h('input', { type: 'checkbox', checked: !!pd.route?.auto });
  const opts = [['', t('settings.routeDefault')], ...usable.map((p) => [p.id, partnerLabel(p)])];
  const light = select(opts, pd.route?.light ?? '');
  const heavy = select(opts, pd.route?.heavy ?? '');

  // ---- mail ----
  const m = cn.mail;
  const mail = {
    user: h('input', { type: 'email', value: m.user ?? '', placeholder: 'you@example.com', autocomplete: 'off' }),
    password: secretInput(m.has_password, t('settings.mailPasswordPlaceholder')),
    imapHost: h('input', { type: 'text', value: m.imapHost ?? '', placeholder: 'imap.example.com' }),
    imapPort: h('input', { type: 'number', value: m.imapPort ?? '', placeholder: '993', class: 'narrow' }),
    smtpHost: h('input', { type: 'text', value: m.smtpHost ?? '', placeholder: 'smtp.example.com' }),
    smtpPort: h('input', { type: 'number', value: m.smtpPort ?? '', placeholder: '465', class: 'narrow' }),
    fromName: h('input', { type: 'text', value: m.fromName ?? '' }),
  };
  const saveMail = async () => {
    const body = { user: mail.user.value, imapHost: mail.imapHost.value, imapPort: mail.imapPort.value, smtpHost: mail.smtpHost.value, smtpPort: mail.smtpPort.value, fromName: mail.fromName.value };
    if (mail.password.value) body.password = mail.password.value;
    await put('/api/connectors/mail', body);
    mail.password.value = '';
  };

  // ---- calendar ----
  const calUrl = secretInput(cn.calendar.configured, 'https://…/basic.ics');
  calUrl.type = 'password';

  // ---- telegram ----
  const tg = cn.telegram;
  const tgToken = secretInput(tg.configured, t('settings.tgTokenPlaceholder'));
  const tgNotify = h('input', { type: 'checkbox', checked: tg.notify });

  // ---- embedder ----
  const emb = st.embedder ?? { kind: 'local' };
  const embKind = select([['local', t('settings.embLocal')], ['ollama', t('settings.embOllama')]], emb.kind);
  const embModel = h('input', { type: 'text', value: emb.model ?? '', placeholder: 'nomic-embed-text' });
  const embBase = h('input', { type: 'text', value: emb.baseUrl ?? '', placeholder: 'http://127.0.0.1:11434' });
  const embExtra = h('div', { class: 'grid2', hidden: emb.kind !== 'ollama' }, field(t('settings.model'), embModel), field(t('settings.address'), embBase));
  embKind.addEventListener('change', () => (embExtra.hidden = embKind.value !== 'ollama'));

  const lastLine = (s) => (s.last_error ? h('p', { class: 'notice error' }, `${t('settings.lastError')} ${s.last_error}`) : s.last_ok ? h('p', { class: 'hint' }, t('settings.lastOk', { when: fmtTime(s.last_ok, locale()) })) : null);

  return h(
    'div',
    { class: 'page' },
    h('header', { class: 'page-head' }, h('div', {}, h('h1', {}, t('nav.settings')))),
    section(t('settings.language'), null, lang),

    section(t('settings.partners'), t('settings.partnersHint'), pd.partners.map((p) => partnerCard(ctx, p, pd.default === p.id))),

    section(
      t('settings.routing'),
      t('settings.routingHint'),
      h('label', { class: 'inline' }, auto, ' ', t('settings.routeAuto')),
      h('div', { class: 'grid2' }, field(t('settings.routeLight'), light), field(t('settings.routeHeavy'), heavy)),
      h('div', { class: 'row end' }, h('button', { class: 'primary', onclick: (e) => act(e.target, async () => { await put('/api/settings', { route: { auto: auto.checked, light: light.value, heavy: heavy.value } }); toast(t('common.saved')); }) }, t('common.save'))),
    ),

    section(
      t('settings.mail'),
      t('settings.mailHint'),
      h('div', { class: 'grid2' }, field(t('settings.mailUser'), mail.user), field(t('settings.mailPassword'), mail.password, t('settings.mailPasswordHint'))),
      h('div', { class: 'grid2' }, field(t('settings.imap'), h('div', { class: 'row' }, mail.imapHost, mail.imapPort), t('settings.imapHint')), field(t('settings.smtp'), h('div', { class: 'row' }, mail.smtpHost, mail.smtpPort), t('settings.smtpHint'))),
      field(t('settings.fromName'), mail.fromName),
      h('p', { class: 'hint' }, m.can_read ? (m.can_send ? t('settings.mailStateBoth') : t('settings.mailStateRead')) : t('settings.mailStateOff')),
      lastLine(m),
      h(
        'div',
        { class: 'row end' },
        m.has_password ? h('button', { onclick: (e) => act(e.target, async () => { await put('/api/connectors/mail', { password: null }); ctx.rerender(); }) }, t('settings.removePassword')) : null,
        h('button', { onclick: (e) => act(e.target, async () => { await saveMail(); const r = await post('/api/connectors/mail/test'); toast(t('settings.mailTestOk', { n: r.recent })); ctx.rerender(); }) }, t('settings.test')),
        h('button', { class: 'primary', onclick: (e) => act(e.target, async () => { await saveMail(); toast(t('common.saved')); ctx.rerender(); }) }, t('common.save')),
      ),
    ),

    section(
      t('settings.calendar'),
      t('settings.calendarHint'),
      field(t('settings.calendarUrl'), calUrl, cn.calendar.configured ? t('settings.calendarFrom', { host: cn.calendar.host ?? '' }) : t('settings.calendarUrlHint')),
      lastLine(cn.calendar),
      h(
        'div',
        { class: 'row end' },
        cn.calendar.configured ? h('button', { onclick: (e) => act(e.target, async () => { await put('/api/connectors/calendar', { url: null }); ctx.rerender(); }) }, t('settings.disconnect')) : null,
        cn.calendar.configured ? h('button', { onclick: (e) => act(e.target, async () => { const r = await post('/api/connectors/calendar/test'); toast(t('settings.calendarTestOk', { n: r.today })); }) }, t('settings.test')) : null,
        h('button', { class: 'primary', onclick: (e) => act(e.target, async () => { if (!calUrl.value) return; await put('/api/connectors/calendar', { url: calUrl.value.trim() }); toast(t('common.saved')); ctx.rerender(); }) }, t('common.save')),
      ),
    ),

    (() => {
      const name = h('input', { type: 'text', placeholder: t('settings.toolName') });
      const url = h('input', { type: 'text', placeholder: 'https://…/mcp' });
      const token = secretInput(false, t('settings.toolToken'));
      return section(
        t('settings.tools'),
        t('settings.toolsHint'),
        (cn.tools ?? []).length ? cn.tools.map((s) => toolCard(ctx, s)) : h('p', { class: 'hint' }, t('settings.toolsNone')),
        h('div', { class: 'partner' }, h('div', { class: 'grid3' }, field(t('settings.toolName'), name), field(t('settings.toolUrl'), url, t('settings.toolUrlHint')), field(t('settings.toolToken'), token)), h('div', { class: 'row end' }, h('button', { class: 'primary', onclick: (e) => act(e.target, async () => {
          if (!name.value.trim() || !url.value.trim()) return;
          await post('/api/connectors/tools', { name: name.value.trim(), url: url.value.trim(), token: token.value || null });
          ctx.rerender();
        }) }, t('settings.toolAdd')))),
      );
    })(),

    section(
      'Telegram',
      t('settings.tgHint'),
      field(t('settings.tgToken'), tgToken, t('settings.tgTokenHint')),
      tg.configured ? h('p', { class: 'hint' }, tg.bot_username ? `@${tg.bot_username} · ` : '', tg.running ? t('settings.tgRunning') : t('settings.tgStopped'), ' · ', tg.paired ? t('settings.tgPaired', { who: tg.owner_name ?? '' }) : t('settings.tgNotPaired')) : null,
      tg.last_error ? h('p', { class: 'notice error' }, `${t('settings.lastError')} ${tg.last_error}`) : null,
      tg.pair_code ? h('p', { class: 'notice' }, t('settings.tgPairCode'), ' ', h('code', {}, `/pair ${tg.pair_code}`)) : null,
      h('label', { class: 'inline' }, tgNotify, ' ', t('settings.tgNotify')),
      h(
        'div',
        { class: 'row end wrap' },
        tg.configured ? h('button', { onclick: (e) => act(e.target, async () => { await put('/api/connectors/telegram', { token: null }); ctx.rerender(); }) }, t('settings.disconnect')) : null,
        tg.paired ? h('button', { onclick: (e) => act(e.target, async () => { await post('/api/connectors/telegram/unpair'); ctx.rerender(); }) }, t('settings.tgUnpair')) : null,
        tg.configured && !tg.paired ? h('button', { onclick: (e) => act(e.target, async () => { await post('/api/connectors/telegram/pair'); ctx.rerender(); }) }, t('settings.tgPair')) : null,
        h('button', { class: 'primary', onclick: (e) => act(e.target, async () => {
          const body = { notify: tgNotify.checked };
          if (tgToken.value) body.token = tgToken.value.trim();
          await put('/api/connectors/telegram', body);
          toast(t('common.saved'));
          ctx.rerender();
        }) }, t('common.save')),
      ),
    ),

    section(
      t('settings.search'),
      t('settings.searchHint'),
      field(t('settings.embedder'), embKind),
      embExtra,
      h('div', { class: 'row end' }, h('button', { class: 'primary', onclick: (e) => act(e.target, async () => { const r = await put('/api/embedder', { kind: embKind.value, model: embModel.value.trim(), baseUrl: embBase.value.trim() }); toast(t('settings.reindexed', { n: r?.indexed ?? 0 })); await ctx.refresh(); }) }, t('common.save'))),
    ),

    section(
      t('settings.data'),
      null,
      h('p', {}, t('settings.dataDir'), ' ', h('code', {}, st.data_dir)),
      h('p', {}, st.secrets_backend === 'keychain' ? t('settings.secretsKeychain') : t('settings.secretsFile')),
      h('p', { class: 'hint' }, t('settings.dataHint')),
      h(
        'div',
        { class: 'row end wrap' },
        h('button', { onclick: (e) => act(e.target, async () => { const pkg = await get('/api/export'); download(`memories-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(pkg, null, 2)); }) }, t('memories.export')),
        h('button', { class: 'danger', onclick: async () => {
          if (!(await confirmBox(t('settings.wipeTitle'), t('settings.wipeBody', { n: st.counts.memories }), t('settings.wipe'), t('common.cancel'), true))) return;
          const r = await post('/api/vault/delete-all', { confirm: 'DELETE' }).catch((e) => toast(e.message, 'error'));
          if (r) toast(t('settings.wiped', { n: r.deleted }));
          await ctx.refresh();
          ctx.rerender();
        } }, t('settings.wipe')),
      ),
    ),
    h('p', { class: 'muted center' }, `${st.brand.name} ${st.brand.version} · ${st.brand.protocol?.[locale()] ?? st.brand.protocol?.en ?? ''}`),
  );
}
