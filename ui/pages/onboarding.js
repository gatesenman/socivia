import { get, post, put, h, clear, act, field, select } from '../lib.js';
import { t, locale, setLocale, domainLabel } from '../i18n.js';

/** First run: four short steps. Nothing here is required; every step can be skipped. */
export function onboarding(ctx, finish) {
  const st = ctx.state;
  const box = h('div', { class: 'onboard' });
  let step = 0;
  let partnerReady = false;

  const steps = [
    // 1. Welcome + language
    () => [
      h('h1', {}, st.brand.name),
      h('p', { class: 'slogan' }, locale() === 'zh' ? st.brand.slogan.zh : st.brand.slogan.en),
      h('p', {}, t('onboard.welcome')),
      h('ul', { class: 'points' }, ['onboard.point1', 'onboard.point2', 'onboard.point3'].map((k) => h('li', {}, t(k)))),
      field(t('settings.language'), select([['zh', '中文'], ['en', 'English']], locale(), { onchange: async (e) => { setLocale(e.target.value); await put('/api/settings', { locale: e.target.value }).catch(() => undefined); st.locale = e.target.value; paint(); } })),
    ],
    // 2. A partner
    () => {
      const which = select([['anthropic', 'Claude'], ['openai', 'GPT'], ['gemini', 'Gemini'], ['ollama', t('onboard.localModel')]], 'anthropic');
      const key = h('input', { type: 'password', autocomplete: 'off', placeholder: t('settings.keyPlaceholder') });
      const model = h('input', { type: 'text', placeholder: t('settings.modelPlaceholder') });
      const keyField = field(t('settings.key'), key, t('onboard.keyHint'));
      const modelField = field(t('settings.model'), model, t('settings.modelHint'));
      const status = h('p', { class: 'hint' });
      const sync = () => {
        keyField.hidden = which.value === 'ollama';
        modelField.hidden = which.value === 'anthropic';
      };
      which.addEventListener('change', sync);
      sync();
      return [
        h('h1', {}, t('onboard.partnerTitle')),
        h('p', {}, t('onboard.partnerBody')),
        field(t('onboard.which'), which),
        keyField,
        modelField,
        h('button', { class: 'primary', onclick: (e) => act(e.target, async () => {
          const body = { enabled: true };
          if (which.value !== 'ollama') {
            if (!key.value) throw new Error(t('onboard.needKey'));
            body.key = key.value;
          }
          if (model.value.trim()) body.model = model.value.trim();
          const r = await put(`/api/partners/${which.value}`, body);
          key.value = '';
          if (r.partner?.configured) {
            await post('/api/partners/default', { id: which.value });
            partnerReady = true;
            status.textContent = t('onboard.partnerSaved');
          } else status.textContent = t('onboard.partnerIncomplete');
        }) }, t('onboard.savePartner')),
        status,
        h('p', { class: 'muted' }, t('onboard.partnerSkip')),
      ];
    },
    // 3. First memories
    () => {
      const rows = [0, 1, 2].map((i) => ({ text: h('input', { type: 'text', placeholder: t(`onboard.example${i + 1}`) }), domain: select(st.domains.map((d) => [d, domainLabel(d)]), ['work', 'life', 'other'][i]) }));
      const status = h('p', { class: 'hint' });
      return [
        h('h1', {}, t('onboard.memTitle')),
        h('p', {}, t('onboard.memBody')),
        rows.map((r) => h('div', { class: 'row' }, r.text, r.domain)),
        h('button', { class: 'primary', onclick: (e) => act(e.target, async () => {
          let n = 0;
          for (const r of rows) {
            const content = r.text.value.trim();
            if (!content) continue;
            await post('/api/memories', { content, domain: r.domain.value });
            r.text.value = '';
            n++;
          }
          status.textContent = t('onboard.memSaved', { n });
        }) }, t('onboard.saveMem')),
        status,
        h('p', { class: 'muted' }, t('onboard.memImport')),
      ];
    },
    // 4. Done
    () => [
      h('h1', {}, t('onboard.doneTitle')),
      h('p', {}, partnerReady ? t('onboard.doneBody') : t('onboard.doneBodyDemo')),
      h('ul', { class: 'points' }, ['onboard.next1', 'onboard.next2', 'onboard.next3'].map((k) => h('li', {}, t(k)))),
    ],
  ];

  function paint() {
    const last = step === steps.length - 1;
    clear(
      box,
      h('div', { class: 'onboard-card' }, steps[step](), h('div', { class: 'row between onboard-foot' }, h('span', { class: 'muted' }, `${step + 1} / ${steps.length}`), h('div', { class: 'row' }, step > 0 ? h('button', { onclick: () => { step--; paint(); } }, t('onboard.back')) : null, h('button', { class: last ? 'primary' : '', onclick: (e) => (last ? act(e.target, finish) : (step++, paint())) }, last ? t('onboard.start') : t('onboard.next'))))),
    );
  }
  paint();
  return box;
}
