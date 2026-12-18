import { get, post, put, del, h, clear, act, fmtTime, confirmBox, dialog, field, select, toast, copy } from '../lib.js';
import { t, locale, workflowName, workflowAbout, sectionTitle, partnerLabel, WEEKDAYS } from '../i18n.js';

let selected = null;

function scheduleText(s) {
  if (!s || s.kind === 'manual') return t('today.manual');
  if (s.kind === 'daily') return t('today.daily', { time: s.time });
  return t('today.weekly', { day: WEEKDAYS()[s.weekday] ?? '', time: s.time });
}

function scheduleEditor(s) {
  const kind = select([['manual', t('today.kindManual')], ['daily', t('today.kindDaily')], ['weekly', t('today.kindWeekly')]], s?.kind ?? 'manual');
  const time = h('input', { type: 'time', value: s?.time ?? '08:00' });
  const day = select(WEEKDAYS().map((d, i) => [String(i), d]), String(s?.weekday ?? 5));
  const sync = () => {
    time.hidden = kind.value === 'manual';
    day.hidden = kind.value !== 'weekly';
  };
  kind.addEventListener('change', sync);
  sync();
  return { el: h('div', { class: 'row wrap' }, kind, day, time), value: () => (kind.value === 'manual' ? { kind: 'manual' } : kind.value === 'daily' ? { kind: 'daily', time: time.value } : { kind: 'weekly', weekday: Number(day.value), time: time.value }) };
}

export async function todayPage(ctx) {
  const [wfData, outboxData, partnersData, connectors, hooksData] = await Promise.all([get('/api/workflows'), get('/api/outbox?status=pending'), get('/api/partners'), get('/api/connectors'), get('/api/hooks')]);
  const outHooks = hooksData.items.filter((x) => x.direction === 'out');
  const workflows = wfData.items;
  if (!selected || !workflows.some((w) => w.id === selected)) selected = workflows[0]?.id ?? null;
  const usable = partnersData.partners.filter((p) => p.configured);
  const detail = h('section', { class: 'today-detail' });
  const side = h('aside', { class: 'today-side' });

  function draftCard(d, canSendEmail, onChange) {
    const isHook = d.channel === 'webhook';
    const to = h('input', { type: 'text', value: isHook ? t('today.hookTo', { name: d.recipient ?? '' }) : d.recipient ?? '', readOnly: isHook, placeholder: t('today.to'), 'aria-label': t('today.to') });
    const subject = h('input', { type: 'text', value: d.subject ?? '', placeholder: t('today.subject'), 'aria-label': t('today.subject') });
    const body = h('textarea', { rows: 5, value: d.body, 'aria-label': t('today.body') });
    const el = h('article', { class: 'card draft' });
    const save = () => put(`/api/outbox/${d.id}`, { recipient: to.value.trim(), subject: subject.value, body: body.value });
    const finish = (label) => { clear(el, h('p', { class: 'muted' }, label)); onChange(); };
    const sendable = () => canSendEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to.value.trim());
    const sendBtn = h('button', { class: 'primary', dataset: { act: isHook ? 'send-hook-draft' : 'send-draft' }, onclick: (e) => act(e.target, async () => {
      await save();
      if (isHook) {
        if (!(await confirmBox(t('today.sendHook'), t('today.sendHookBody', { to: d.recipient ?? '' }), t('today.sendHook'), t('common.cancel')))) return;
        const r = await post(`/api/outbox/${d.id}/approve`, {});
        if (r.status === 'sent') return finish(t('today.sent', { to: r.recipient }));
        return toast(`${t('today.sendFailed')} ${r.context?.error ?? ''}`, 'error');
      }
      if (!sendable()) {
        await copy(body.value);
        await post(`/api/outbox/${d.id}/approve`, { send: false });
        return finish(t('today.copied'));
      }
      if (!(await confirmBox(t('today.sendTitle'), t('today.sendBody', { to: to.value.trim() }), t('today.send'), t('common.cancel')))) return;
      let r;
      try {
        r = await post(`/api/outbox/${d.id}/approve`, {});
      } catch (err) {
        if (err.code !== 'new_recipient') throw err;
        if (!(await confirmBox(t('today.newRecipientTitle'), t('today.newRecipientBody', { to: to.value.trim() }), t('today.sendAnyway'), t('common.cancel'), true))) return;
        r = await post(`/api/outbox/${d.id}/approve`, { confirm_new_recipient: true });
      }
      if (r.status === 'sent') finish(t('today.sent', { to: r.recipient }));
      else toast(`${t('today.sendFailed')} ${r.context?.error ?? ''}`, 'error');
    }) });
    const relabel = () => (sendBtn.textContent = isHook ? t('today.sendHook') : sendable() ? t('today.send') : t('today.copyDone'));
    to.addEventListener('input', relabel);
    relabel();
    clear(
      el,
      d.context?.regarding ? h('div', { class: 'meta' }, t('today.regarding', { what: d.context.regarding })) : null,
      d.status === 'failed' ? h('p', { class: 'notice error' }, `${t('today.sendFailed')} ${d.context?.error ?? ''}`) : null,
      h('div', { class: 'grid2' }, to, subject),
      body,
      h('div', { class: 'row between wrap' }, h('span', { class: 'hint' }, isHook ? t('today.draftHintHook') : canSendEmail ? t('today.draftHintSend') : t('today.draftHintCopy')), h('div', { class: 'row' }, h('button', { onclick: (e) => act(e.target, async () => { await post(`/api/outbox/${d.id}/dismiss`); finish(t('today.dismissed')); }) }, t('today.dismiss')), sendBtn)),
    );
    return el;
  }

  function runView(run, drafts, canSendEmail) {
    if (!run) return h('div', { class: 'empty' }, h('p', {}, t('today.neverRun')));
    if (run.status === 'error') return h('div', { class: 'card error' }, h('strong', {}, t('today.runFailed')), h('p', {}, run.error ?? ''), h('p', { class: 'muted' }, fmtTime(run.started_at, locale())));
    const out = run.output ?? { summary: '', sections: [], drafts: [], problems: [], counts: {} };
    const minutes = h('input', { type: 'number', min: 0, max: 600, step: 1, value: Math.round(run.minutes_saved), class: 'narrow', 'aria-label': t('today.minutes') });
    const pend = drafts.filter((d) => d.status === 'pending' || d.status === 'failed');
    return h(
      'div',
      {},
      h('div', { class: 'meta' }, h('span', {}, fmtTime(run.started_at, locale())), out.partner ? h('span', {}, partnerLabel({ id: out.partner, label: out.partner })) : null, h('span', {}, t('today.read', { e: out.counts?.emails ?? 0, c: out.counts?.events ?? 0, f: out.counts?.forwarded ?? 0 })), h('span', {}, t('today.tokens', { n: run.tokens_in + run.tokens_out }))),
      out.summary ? h('p', { class: 'summary' }, out.summary) : null,
      (out.problems ?? []).map((p) => h('p', { class: 'notice' }, p)),
      (out.sections ?? []).filter((s) => s.items?.length).map((s) => h('section', { class: 'card' }, h('h3', {}, s.title || sectionTitle(s.key)), h('ul', {}, s.items.map((i) => h('li', {}, i))))),
      pend.length ? h('h3', {}, t('today.drafts', { n: pend.length })) : null,
      pend.map((d) => draftCard(d, canSendEmail, () => ctx.refresh())),
      h('div', { class: 'row minutes' }, h('label', { class: 'inline' }, t('today.minutes'), ' ', minutes), h('button', { class: 'small', onclick: (e) => act(e.target, async () => { await put(`/api/runs/${run.id}`, { minutes: Number(minutes.value) }); toast(t('common.saved')); }) }, t('common.save')), h('span', { class: 'hint' }, t('today.minutesHint'))),
    );
  }

  function customDialog(w) {
    const name = h('input', { type: 'text', value: w?.name ?? '' });
    const instruction = h('textarea', { rows: 5, value: w?.config?.instruction ?? '', placeholder: t('today.instructionPlaceholder') });
    const reads = w?.config?.reads ?? { mail: false, calendar: true, inbox: true, memories: true, tools: false };
    const boxes = Object.fromEntries(['mail', 'calendar', 'inbox', 'memories', 'tools'].map((k) => [k, h('input', { type: 'checkbox', checked: !!reads[k] })]));
    const sched = scheduleEditor(w?.schedule ?? { kind: 'manual' });
    const minutes = h('input', { type: 'number', min: 0, max: 600, value: w?.config?.minutes ?? 5, class: 'narrow' });
    dialog(w ? t('today.editCustom') : t('today.newCustom'), (close) => [
      field(t('today.name'), name),
      field(t('today.instruction'), instruction, t('today.instructionHint')),
      h('div', { class: 'field' }, h('span', { class: 'label' }, t('today.reads')), h('div', { class: 'row wrap' }, Object.entries(boxes).map(([k, b]) => h('label', { class: 'inline' }, b, ' ', t(`today.reads.${k}`))))),
      h('div', { class: 'field' }, h('span', { class: 'label' }, t('today.schedule')), sched.el),
      field(t('today.minutesEach'), minutes),
      h('div', { class: 'row end' }, h('button', { onclick: close }, t('common.cancel')), h('button', { class: 'primary', onclick: (e) => act(e.target, async () => {
        const r = Object.fromEntries(Object.entries(boxes).map(([k, b]) => [k, b.checked]));
        if (!name.value.trim() || !instruction.value.trim()) throw new Error(t('today.needNameInstruction'));
        if (w) await put(`/api/workflows/${w.id}`, { name: name.value.trim(), schedule: sched.value(), config: { ...w.config, instruction: instruction.value.trim(), reads: r, minutes: Number(minutes.value) } });
        else selected = (await post('/api/workflows', { name: name.value.trim(), instruction: instruction.value.trim(), reads: r, schedule: sched.value(), minutes: Number(minutes.value), enabled: sched.value().kind !== 'manual' })).id;
        close();
        ctx.rerender();
      }) }, t('common.save'))),
    ]);
  }

  async function paintDetail() {
    const w = workflows.find((x) => x.id === selected);
    if (!w) return clear(detail, h('div', { class: 'empty' }, h('p', {}, t('today.neverRun'))));
    const runs = (await get(`/api/runs?workflow=${encodeURIComponent(w.id)}&limit=1`)).items;
    const last = runs[0] ? await get(`/api/runs/${runs[0].id}`) : null;
    const outbox = await get('/api/outbox?status=pending');
    const failed = last ? last.drafts.filter((d) => d.status === 'failed') : [];
    const drafts = last ? [...outbox.items.filter((d) => d.run_id === last.run.id), ...failed] : [];
    const sched = scheduleEditor(w.schedule);
    const partnerSel = select([['', t('today.autoPartner')], ...usable.map((p) => [p.id, partnerLabel(p)])], w.config?.partner ?? '');
    const enabled = h('input', { type: 'checkbox', checked: w.enabled });
    const deliver = select([['', t('today.deliverNone')], ...outHooks.map((x) => [x.id, x.name])], outHooks.some((x) => x.id === w.config?.deliver_hook) ? w.config.deliver_hook : '', { dataset: { field: 'deliver-hook' } });
    const resultEl = h('div', {}, runView(last?.run, drafts, outbox.can_send_email));
    const runBtn = h('button', { class: 'primary', onclick: (e) => act(e.target, async () => {
      clear(resultEl, h('p', { class: 'muted' }, t('today.running')));
      try {
        const r = await post(`/api/workflows/${w.id}/run`);
        ctx.setCounts(r.counts);
        clear(resultEl, runView(r.run, r.drafts, outbox.can_send_email));
      } catch (err) {
        clear(resultEl, h('div', { class: 'card error' }, err.message));
      }
    }) }, t('today.runNow'));
    clear(
      detail,
      h('header', { class: 'page-head' }, h('div', {}, h('h1', {}, workflowName(w)), h('p', { class: 'muted' }, w.type === 'custom' ? w.config?.instruction ?? '' : workflowAbout(w))), h('div', { class: 'row' }, runBtn)),
      h(
        'details',
        { class: 'card settings-fold' },
        h('summary', {}, `${t('today.settings')} · ${w.enabled ? scheduleText(w.schedule) : t('today.off')}`),
        h('label', { class: 'inline' }, enabled, ' ', t('today.enabled')),
        h('div', { class: 'field' }, h('span', { class: 'label' }, t('today.schedule')), sched.el),
        field(t('today.partner'), partnerSel),
        outHooks.length ? field(t('today.deliverHook'), deliver, t('today.deliverHint')) : null,
        h(
          'div',
          { class: 'row between' },
          h('div', { class: 'row' }, w.type === 'custom' ? h('button', { onclick: () => customDialog(w) }, t('today.editCustom')) : null, w.type === 'custom' ? h('button', { class: 'danger', onclick: async () => {
            if (!(await confirmBox(t('today.deleteTitle'), w.name, t('common.delete'), t('common.cancel'), true))) return;
            await del(`/api/workflows/${w.id}`).catch((e) => toast(e.message, 'error'));
            selected = null;
            ctx.rerender();
          } }, t('common.delete')) : null),
          h('button', { class: 'primary', onclick: (e) => act(e.target, async () => {
            await put(`/api/workflows/${w.id}`, { enabled: enabled.checked, schedule: sched.value(), config: { ...w.config, partner: partnerSel.value || null, deliver_hook: deliver.value || null } });
            toast(t('common.saved'));
            ctx.rerender();
          }) }, t('common.save')),
        ),
      ),
      resultEl,
    );
  }

  const sources = [];
  if (!connectors.mail.can_read) sources.push(t('today.noMail'));
  if (!connectors.calendar.configured) sources.push(t('today.noCalendar'));
  clear(
    side,
    workflows.map((w) => h('button', { class: `wf ${w.id === selected ? 'active' : ''}`, onclick: () => { selected = w.id; ctx.rerender(); } }, h('span', { class: 'wf-name' }, workflowName(w)), h('span', { class: 'wf-sched' }, w.enabled ? scheduleText(w.schedule) : t('today.off')))),
    h('button', { class: 'wf new', onclick: () => customDialog(null) }, `+ ${t('today.newCustom')}`),
    sources.length ? h('p', { class: 'notice' }, sources.join(' '), ' ', h('a', { href: '#/settings' }, t('chat.openSettings'))) : null,
    outboxData.items.length ? h('p', { class: 'muted' }, t('today.pendingAll', { n: outboxData.items.length })) : null,
  );
  await paintDetail();
  return h('div', { class: 'today' }, side, detail);
}
