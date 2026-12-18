import { get, post, put, del, h, clear, act, fmtTime, confirmBox, select, toast, copy } from '../lib.js';
import { t, locale, domainLabel, partnerLabel } from '../i18n.js';

let currentId = null;
let chosenPartner = null;

export async function chatPage(ctx) {
  const [{ items: conversations }, partnersData] = await Promise.all([get('/api/conversations'), get('/api/partners')]);
  const usable = partnersData.partners.filter((p) => p.configured);
  const real = usable.filter((p) => p.id !== 'demo');
  if (!chosenPartner || !usable.some((p) => p.id === chosenPartner)) chosenPartner = partnersData.default;
  if (currentId && !conversations.some((c) => c.id === currentId)) currentId = null;

  const thread = h('div', { class: 'thread', role: 'log', 'aria-live': 'polite' });
  const list = h('div', { class: 'conv-list' });
  const input = h('textarea', { class: 'chat-input', rows: 3, placeholder: t('chat.placeholder'), 'aria-label': t('chat.placeholder') });
  const partnerSel = select(usable.map((p) => [p.id, partnerLabel(p)]), chosenPartner, { 'aria-label': t('chat.partner'), onchange: (e) => (chosenPartner = e.target.value) });
  const sendBtn = h('button', { class: 'primary' }, t('chat.send'));

  const nameOf = (id) => partnersData.partners.find((p) => p.id === id)?.label ?? id;

  /**
   * A message waiting to be carried by hand to a product this app cannot reach itself: the text to
   * paste there, and a box for the reply. The app sends nothing; the owner does both halves.
   */
  function handoffCard(hf) {
    const reply = h('textarea', { rows: 4, placeholder: t('chat.handoff.paste'), 'aria-label': t('chat.handoff.paste'), dataset: { field: 'handoff-reply' } });
    const card = h('div', { class: 'msg assistant handoff', dataset: { handoff: hf.id } });
    clear(
      card,
      h('div', {}, h('span', { class: 'tag' }, t('chat.handoff.title', { name: hf.partner_name }))),
      h('p', { class: 'hint' }, t('chat.handoff.how')),
      h('pre', { class: 'code', dataset: { field: 'handoff-text' } }, hf.text),
      h('div', { class: 'row between wrap' }, h('button', { class: 'small primary', dataset: { act: 'handoff-copy' }, onclick: async () => (await copy(hf.text)) && toast(t('common.copied')) }, t('chat.handoff.copy')), h('span', { class: 'hint' }, hf.memory_ids.length ? t('chat.usedMemories', { n: hf.memory_ids.length }) : t('chat.usedNone'))),
      reply,
      h(
        'div',
        { class: 'row end' },
        h('button', { class: 'small', dataset: { act: 'handoff-drop' }, onclick: (e) => act(e.target, async () => { await del(`/api/chat/handoff/${hf.id}`); card.remove(); }) }, t('chat.handoff.drop')),
        h('button', { class: 'small primary', dataset: { act: 'handoff-save' }, onclick: (e) => act(e.target, async () => {
          const r = await post(`/api/chat/handoff/${hf.id}/reply`, { reply: reply.value });
          card.replaceWith(bubble(r.assistant));
          ctx.setCounts(r.counts);
        }) }, t('chat.handoff.save')),
      ),
    );
    return card;
  }

  function proposalCard(p) {
    const card = h('div', { class: 'proposal-inline' });
    const done = (label) => clear(card, h('span', { class: 'muted' }, label));
    clear(
      card,
      h('div', { class: 'proposal-text' }, h('span', { class: 'tag' }, t('chat.wantsToRemember')), ' ', p.content, ' ', h('span', { class: 'chip' }, domainLabel(p.domain))),
      h(
        'div',
        { class: 'row' },
        h('button', { class: 'small primary', onclick: (e) => act(e.target, async () => { await post(`/api/proposals/${p.id}/approve`); done(t('proposals.saved')); ctx.refresh(); }) }, t('proposals.approve')),
        h('button', { class: 'small', onclick: (e) => act(e.target, async () => { await post(`/api/proposals/${p.id}/reject`); done(t('proposals.rejected')); ctx.refresh(); }) }, t('proposals.reject')),
      ),
    );
    return card;
  }

  function bubble(m, extra = {}) {
    const meta = [];
    if (m.role === 'assistant' && m.partner) meta.push(partnerLabel({ id: m.partner, label: nameOf(m.partner) }) + (m.model ? ` · ${m.model === 'by hand' ? t('chat.handoff.byHand') : m.model}` : ''));
    meta.push(fmtTime(m.created_at, locale()));
    const el = h('div', { class: `msg ${m.role}` }, h('div', { class: 'msg-body' }, m.content), h('div', { class: 'msg-meta' }, meta.join(' · ')));
    if (m.role === 'assistant') {
      const used = extra.memories_used;
      const n = used ? used.length : (m.memory_ids ?? []).length;
      if (used && n) {
        el.append(h('details', { class: 'used' }, h('summary', {}, t('chat.usedMemories', { n })), h('ul', {}, used.map((x) => h('li', {}, x.content, ' ', h('span', { class: 'chip' }, domainLabel(x.domain)))))));
      } else {
        el.append(h('div', { class: 'used muted' }, n ? t('chat.usedMemories', { n }) : t('chat.usedNone')));
      }
      for (const p of extra.proposals ?? []) el.append(proposalCard(p));
    }
    return el;
  }

  function paintList(items) {
    clear(
      list,
      h('button', { class: 'conv new', onclick: () => { currentId = null; clear(thread, emptyState()); paintList(items); input.focus(); } }, `+ ${t('chat.new')}`),
      items.map((c) =>
        h(
          'div',
          { class: `conv ${c.id === currentId ? 'active' : ''}` },
          h('button', { class: 'conv-title', onclick: () => open(c.id, items) }, c.title || t('chat.untitled')),
          h('button', { class: 'icon', title: t('common.delete'), 'aria-label': t('common.delete'), onclick: async () => {
            if (!(await confirmBox(t('chat.deleteTitle'), t('chat.deleteBody'), t('common.delete'), t('common.cancel'), true))) return;
            await del(`/api/conversations/${c.id}`).catch((e) => toast(e.message, 'error'));
            if (currentId === c.id) currentId = null;
            ctx.rerender();
          } }, '×'),
        ),
      ),
    );
  }

  function emptyState() {
    return h(
      'div',
      { class: 'empty' },
      h('h2', {}, t('chat.emptyTitle')),
      h('p', {}, t('chat.emptyBody')),
      real.length ? null : h('p', { class: 'notice' }, t('chat.demoNotice'), ' ', h('a', { href: '#/settings' }, t('chat.openSettings'))),
    );
  }

  async function open(id, items) {
    currentId = id;
    paintList(items);
    const data = await get(`/api/conversations/${id}`);
    const waitingByHand = (await get(`/api/chat/handoffs?conversation=${encodeURIComponent(id)}`)).items;
    clear(thread, data.messages.map((m) => bubble(m)), waitingByHand.map(handoffCard));
    thread.scrollTop = thread.scrollHeight;
  }

  async function send() {
    const text = input.value.trim();
    if (!text) return;
    if (!currentId) clear(thread);
    const pendingUser = bubble({ role: 'user', content: text, created_at: new Date().toISOString() });
    const waiting = h('div', { class: 'msg assistant waiting' }, t('chat.thinking'));
    thread.append(pendingUser, waiting);
    thread.scrollTop = thread.scrollHeight;
    input.value = '';
    sendBtn.disabled = true;
    try {
      const byHand = usable.find((p) => p.id === chosenPartner)?.manual === true;
      const r = byHand ? await post('/api/chat/handoff', { conversationId: currentId, text, partner: chosenPartner }) : await post('/api/chat', { conversationId: currentId, text, partner: chosenPartner });
      const isNew = currentId !== r.conversation.id;
      currentId = r.conversation.id;
      waiting.replaceWith(byHand ? handoffCard(r.handoff) : bubble(r.assistant, { memories_used: r.memories_used, proposals: r.proposals }));
      ctx.setCounts(r.counts);
      if (isNew) paintList((await get('/api/conversations')).items);
    } catch (e) {
      waiting.replaceWith(h('div', { class: 'msg assistant error' }, e.message));
      input.value = text;
    } finally {
      sendBtn.disabled = false;
      thread.scrollTop = thread.scrollHeight;
      input.focus();
    }
  }
  sendBtn.addEventListener('click', send);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  });

  paintList(conversations);
  if (currentId) await open(currentId, conversations);
  else clear(thread, emptyState());

  return h(
    'div',
    { class: 'chat' },
    h('aside', { class: 'chat-side' }, list),
    h(
      'section',
      { class: 'chat-main' },
      thread,
      h('div', { class: 'composer' }, input, h('div', { class: 'row between' }, h('label', { class: 'inline' }, t('chat.partner'), ' ', partnerSel), h('div', { class: 'row' }, h('span', { class: 'hint' }, t('chat.enterHint')), sendBtn))),
    ),
  );
}
