import { get, put, h, clear, toast } from './lib.js';
import { t, setLocale, locale } from './i18n.js';
import { chatPage } from './pages/chat.js';
import { memoriesPage } from './pages/memories.js';
import { proposalsPage } from './pages/proposals.js';
import { todayPage } from './pages/today.js';
import { inboxPage } from './pages/inbox.js';
import { passesPage } from './pages/passes.js';
import { connectPage } from './pages/connect.js';
import { ledgerPage } from './pages/ledger.js';
import { auditPage } from './pages/audit.js';
import { settingsPage } from './pages/settings.js';
import { onboarding } from './pages/onboarding.js';

const PAGES = [
  ['chat', chatPage],
  ['memories', memoriesPage],
  ['proposals', proposalsPage],
  ['today', todayPage],
  ['inbox', inboxPage],
  ['passes', passesPage],
  ['connect', connectPage],
  ['ledger', ledgerPage],
  ['audit', auditPage],
  ['settings', settingsPage],
];

/** What every page gets: the app's state and a few shared actions. */
export const ctx = {
  state: null,
  async refresh() {
    ctx.state = await get('/api/state');
    paintBadges();
    return ctx.state;
  },
  setCounts(counts) {
    if (!counts || !ctx.state) return;
    ctx.state.counts = counts;
    paintBadges();
  },
  go(page) {
    location.hash = `#/${page}`;
  },
  async setLocale(l) {
    setLocale(l);
    await put('/api/settings', { locale: l });
    ctx.state.locale = l;
    render();
  },
  rerender: () => render(),
};

const root = document.getElementById('app');
let main = null;

function paintBadges() {
  const c = ctx.state?.counts ?? {};
  for (const [page, n] of [['proposals', c.proposals], ['today', c.outbox], ['inbox', c.inbox]]) {
    const el = document.querySelector(`[data-badge="${page}"]`);
    if (!el) continue;
    el.textContent = n ? String(n) : '';
    el.hidden = !n;
  }
}

function currentPage() {
  const name = location.hash.replace(/^#\/?/, '').split('/')[0];
  return PAGES.find(([n]) => n === name)?.[0] ?? 'chat';
}

function shell() {
  const brand = ctx.state.brand;
  document.title = brand.name;
  document.documentElement.lang = locale() === 'zh' ? 'zh-CN' : 'en';
  main = h('main', { class: 'main', id: 'main', tabindex: '-1' });
  const nav = h(
    'nav',
    { class: 'nav', 'aria-label': brand.name },
    h('div', { class: 'brand' }, h('div', { class: 'brand-name' }, brand.name), h('div', { class: 'brand-slogan' }, locale() === 'zh' ? brand.slogan.zh : brand.slogan.en)),
    PAGES.map(([name]) => h('a', { class: 'nav-item', href: `#/${name}`, dataset: { page: name } }, h('span', {}, t(`nav.${name}`)), h('span', { class: 'badge', dataset: { badge: name }, hidden: true }))),
    h('div', { class: 'nav-foot' }, t('nav.local')),
  );
  clear(root, nav, main);
  paintBadges();
}

async function showPage() {
  const name = currentPage();
  for (const a of document.querySelectorAll('.nav-item')) a.classList.toggle('active', a.dataset.page === name);
  const page = PAGES.find(([n]) => n === name)[1];
  clear(main, h('p', { class: 'muted' }, t('common.loading')));
  try {
    const el = await page(ctx);
    if (currentPage() === name) clear(main, el);
  } catch (e) {
    clear(main, h('div', { class: 'card error' }, h('strong', {}, t('common.failed')), h('p', {}, e.message || String(e))));
  }
}

function render() {
  if (!ctx.state.onboarding_done) {
    document.title = ctx.state.brand.name;
    clear(root, onboarding(ctx, async () => {
      await put('/api/settings', { onboarding_done: true });
      await ctx.refresh();
      render();
    }));
    return;
  }
  shell();
  showPage();
}

window.addEventListener('hashchange', () => ctx.state?.onboarding_done && showPage());

(async () => {
  try {
    await ctx.refresh();
  } catch (e) {
    clear(root, h('div', { class: 'boot' }, h('h1', {}, 'Not connected'), h('p', {}, e.status === 401 ? 'Open this app from its own window, or from the link the launcher printed. / 请从应用自己的窗口，或启动时显示的链接打开。' : e.message)));
    return;
  }
  // First visit: follow the system language. Later: what the owner chose.
  const first = ctx.state.locale == null;
  setLocale(ctx.state.locale ?? ((navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en'));
  if (first) await put('/api/settings', { locale: locale() }).catch(() => undefined);
  render();
  // Counts change in the background (scheduled runs, Telegram), so refresh them now and then.
  setInterval(() => ctx.refresh().catch(() => undefined), 30000);
})().catch((e) => toast(e.message, 'error'));
