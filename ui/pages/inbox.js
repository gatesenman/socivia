import { get, post, del, h, clear, act, fmtTime, toast } from '../lib.js';
import { t, locale } from '../i18n.js';

export async function inboxPage(ctx) {
  const listEl = h('div', { class: 'list' });
  const text = h('textarea', { rows: 3, placeholder: t('inbox.placeholder'), 'aria-label': t('inbox.placeholder') });
  const sender = h('input', { type: 'text', placeholder: t('inbox.sender'), 'aria-label': t('inbox.sender') });

  async function load() {
    const { items } = await get('/api/inbox');
    clear(
      listEl,
      items.length
        ? items.map((i) =>
            h(
              'article',
              { class: `card ${i.processed_run_id ? 'done' : ''}` },
              h('div', { class: 'meta' }, h('span', { class: 'chip quiet' }, i.channel), i.sender ? h('span', {}, i.sender) : null, h('span', {}, fmtTime(i.received_at, locale())), h('span', {}, i.processed_run_id ? t('inbox.processed') : t('inbox.waiting'))),
              h('div', { class: 'memory-text' }, i.text),
              h('div', { class: 'row end' }, h('button', { class: 'small', onclick: (e) => act(e.target, async () => { await del(`/api/inbox/${i.id}`); load(); ctx.refresh(); }) }, t('common.delete'))),
            ),
          )
        : h('div', { class: 'empty' }, h('p', {}, t('inbox.none'))),
    );
  }
  await load();
  return h(
    'div',
    { class: 'page' },
    h('header', { class: 'page-head' }, h('div', {}, h('h1', {}, t('nav.inbox')), h('p', { class: 'muted' }, t('inbox.intro')))),
    h('div', { class: 'card' }, text, h('div', { class: 'row between wrap' }, sender, h('button', { class: 'primary', onclick: (e) => act(e.target, async () => {
      await post('/api/inbox', { text: text.value, sender: sender.value.trim() });
      text.value = '';
      sender.value = '';
      toast(t('inbox.added'));
      load();
      ctx.refresh();
    }) }, t('inbox.add')))),
    listEl,
  );
}
