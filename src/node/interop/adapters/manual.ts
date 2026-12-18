import { ProviderError } from '../model.js';
import type { Adapter } from '../adapter.js';

/**
 * Hand-off: for a product that offers no interface a program may use. Nothing is sent by this
 * app. The owner copies the message this app prepared into the product the way any person uses
 * it, and pastes the product's reply back. Works for every product, breaks no product's rules,
 * and the audit log still shows which memories went into the message.
 */
export const manual: Adapter = {
  protocol: 'manual',
  title: { en: 'Hand-off (you carry the message)', zh: '一键转交（由你带过去）' },
  capabilities: ['ask'],
  key: 'none',
  manual: true,
  fields: [
    { key: 'where', label: { en: 'Where you talk to it (optional)', zh: '你平时在哪里跟它说话（可不填）' }, hint: { en: 'A note for yourself, shown each time: its app on your phone, a chat thread, its website.', zh: '写给自己看的备注，每次转交时会显示：比如它的手机应用、某个聊天窗口、它的网站。' }, placeholder: '' },
  ],
  validate(config) {
    const where = String(config.where ?? '').trim().slice(0, 200);
    if (/[<>]/.test(where)) throw new ProviderError('Leave < and > out of the note.', 'bad_request');
    return { where };
  },
  currentModel: () => 'by hand',
  async chat(ctx) {
    throw new ProviderError(`${ctx.partner.name} takes messages by hand. Pick it in a chat: the app prepares the message, you paste it there and paste the reply back.`, 'bad_request');
  },
};
