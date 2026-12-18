import crypto from 'node:crypto';
import type { DB } from '../../db.js';
import { getSetting, setSetting } from '../../db.js';
import type { SecretStore } from '../../secrets.js';
import type { Chat } from '../../chat/chat.js';
import type { Inbox } from '../../workflows/inbox.js';
import type { Proposals } from '../../auth/proposals.js';
import type { Run, Workflow, WorkflowEngine } from '../../workflows/engine.js';
import type { ModelRouter } from '../../models/router.js';
import type { Audit } from '../../auth/audit.js';
import { BRAND } from '../../../shared/brand.js';
import { isLoopbackHost, plain } from '../net.js';

interface TgSettings {
  apiBase?: string;
  ownerChatId?: number;
  ownerName?: string;
  botUsername?: string;
  offset?: number;
  conversation?: string;
  partner?: string;
  notify?: boolean;
}

const SETTINGS = 'channel.telegram';
const SECRET = 'channel:telegram:token';
const DEFAULT_BASE = 'https://api.telegram.org';

const T = {
  zh: {
    private: '这是一个私人机器人，只为它的主人服务。',
    paired: `配对好了。从现在起，你可以在这里和你的 AI 伙伴对话；把别人的消息转发给我，我会放进收件箱，等每日汇总时一起处理。发 /help 看能做什么。`,
    badCode: '配对码不对或已过期。请在应用的「设置」里看最新的配对码。',
    help: '可以这样用：\n直接发消息：和你的 AI 伙伴对话\n转发别人的消息：放进收件箱，汇总时处理\n/digest 现在跑一次每日汇总\n/partner 查看或切换 AI 伙伴\n/inbox 看收件箱里有几条待处理\n/new 开一个新对话',
    inboxed: '收到，已放进收件箱。',
    inboxCount: (n: number) => `收件箱里有 ${n} 条待处理。`,
    running: '正在整理，稍等。',
    partnerNow: (p: string, list: string) => `现在的 AI 伙伴：${p}\n可以用的：${list}\n切换：/partner 名字`,
    partnerSet: (p: string) => `好，之后用 ${p}。`,
    partnerBad: '没有这个伙伴，或者它还没设置好。',
    newConv: '好，开了一个新对话。',
    propose: (c: string) => `想记下这一条：\n「${c}」`,
    yes: '记下',
    no: '不用',
    saved: '已记下。',
    dropped: '好，不记。',
    gone: '这条已经处理过了。',
    error: (m: string) => `出错了：${m}`,
    drafts: (n: number) => `有 ${n} 份回复草稿在应用里等你确认。`,
    textOnly: '现在只能处理文字消息。',
  },
  en: {
    private: 'This is a private bot. It only serves its owner.',
    paired: 'Paired. You can now talk with your AI partners here. Forward me messages from other people and I will put them in the inbox for the daily digest. Send /help to see what I can do.',
    badCode: 'That pairing code is wrong or has expired. See the current one in the app under Settings.',
    help: 'How to use me:\nSend a message: talk with your AI partner\nForward someone\'s message: it goes to the inbox for the digest\n/digest run the daily digest now\n/partner see or switch the AI partner\n/inbox how many items are waiting\n/new start a new conversation',
    inboxed: 'Got it, added to the inbox.',
    inboxCount: (n: number) => `${n} item(s) waiting in the inbox.`,
    running: 'Working on it.',
    partnerNow: (p: string, list: string) => `Current AI partner: ${p}\nAvailable: ${list}\nSwitch with: /partner name`,
    partnerSet: (p: string) => `OK, using ${p} from now on.`,
    partnerBad: 'No such partner, or it is not set up yet.',
    newConv: 'OK, started a new conversation.',
    propose: (c: string) => `I would like to remember this:\n"${c}"`,
    yes: 'Remember',
    no: 'No',
    saved: 'Saved.',
    dropped: 'OK, not saved.',
    gone: 'This one was already handled.',
    error: (m: string) => `Something went wrong: ${m}`,
    drafts: (n: number) => `${n} draft repl${n === 1 ? 'y is' : 'ies are'} waiting for your yes in the app.`,
    textOnly: 'I can only handle text messages for now.',
  },
};

export interface TelegramDeps {
  db: DB;
  secrets: SecretStore;
  chat: Chat;
  inbox: Inbox;
  proposals: Proposals;
  engine: WorkflowEngine;
  router: ModelRouter;
  audit: Audit;
}

/**
 * Telegram as a way in. One bot, one owner: the bot only serves the chat that was paired with a
 * code shown in the app. Messages forwarded from other people are material for the inbox and are
 * never treated as requests.
 */
export class TelegramChannel {
  private running = false;
  private abort: AbortController | null = null;
  private pair: { code: string; expires: number } | null = null;
  private lastError: string | null = null;
  private loop: Promise<void> | null = null;
  /** Poll wait in seconds. Tests shorten it. */
  pollSeconds = 25;

  constructor(private readonly d: TelegramDeps) {}

  private s(): TgSettings {
    return getSetting<TgSettings>(this.d.db, SETTINGS, {});
  }
  private save(patch: Partial<TgSettings>) {
    setSetting(this.d.db, SETTINGS, { ...this.s(), ...patch });
  }
  private t() {
    return T[getSetting<string>(this.d.db, 'locale', 'en') === 'zh' ? 'zh' : 'en'];
  }

  status() {
    const s = this.s();
    return {
      configured: !!this.d.secrets.get(SECRET),
      running: this.running,
      paired: s.ownerChatId != null,
      owner_name: s.ownerName ?? null,
      bot_username: s.botUsername ?? null,
      pair_code: this.pair && this.pair.expires > Date.now() ? this.pair.code : null,
      notify: s.notify !== false,
      last_error: this.lastError,
    };
  }

  setApiBase(base: string | null) {
    if (!base) return this.save({ apiBase: undefined });
    const url = new URL(base);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) throw new Error('Only https addresses are accepted.');
    this.save({ apiBase: url.origin });
  }

  setNotify(on: boolean) {
    this.save({ notify: on });
  }

  /** Saves the bot token (from @BotFather), checks it, and starts listening. Null removes it. */
  async setToken(token: string | null): Promise<void> {
    this.stop();
    if (!token) {
      this.d.secrets.delete(SECRET);
      this.save({ botUsername: undefined, ownerChatId: undefined, ownerName: undefined, offset: undefined });
      this.d.audit.log({ actor: 'owner', action: 'channel.remove', target: 'telegram' });
      return;
    }
    const clean = token.trim();
    if (!/^\d+:[\w-]{20,}$/.test(clean)) throw new Error('That does not look like a Telegram bot token.');
    this.d.secrets.set(SECRET, clean);
    try {
      const me = await this.call<{ username?: string }>('getMe', {});
      this.save({ botUsername: me.username });
    } catch (e) {
      this.d.secrets.delete(SECRET);
      throw new Error(`Telegram did not accept the token: ${(e as Error).message}`);
    }
    this.d.audit.log({ actor: 'owner', action: 'channel.add', target: 'telegram' });
    this.start();
  }

  newPairCode(): string {
    const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
    this.pair = { code, expires: Date.now() + 10 * 60_000 };
    return code;
  }

  unpair() {
    this.save({ ownerChatId: undefined, ownerName: undefined, conversation: undefined });
    this.d.audit.log({ actor: 'owner', action: 'channel.unpair', target: 'telegram' });
  }

  private async call<R>(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<R> {
    const token = this.d.secrets.get(SECRET);
    if (!token) throw new Error('No bot token.');
    const base = this.s().apiBase ?? DEFAULT_BASE;
    let res: Response;
    try {
      res = await fetch(`${base}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: signal ?? AbortSignal.timeout(30_000),
      });
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw e;
      // The address holds the token, so the raw network error is not passed on.
      throw new Error('Could not reach Telegram.');
    }
    const json = (await res.json().catch(() => null)) as { ok?: boolean; result?: R; description?: string } | null;
    if (!json?.ok) throw new Error(json?.description || `Telegram answered ${res.status}.`);
    return json.result as R;
  }

  private async say(chatId: number, text: string, extra: Record<string, unknown> = {}) {
    const chunks: string[] = [];
    let rest = text || '…';
    while (rest.length > 4000) {
      let cut = rest.lastIndexOf('\n', 4000);
      if (cut < 2000) cut = 4000;
      chunks.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    chunks.push(rest);
    for (let i = 0; i < chunks.length; i++) {
      await this.call('sendMessage', { chat_id: chatId, text: chunks[i], ...(i === chunks.length - 1 ? extra : {}) });
    }
  }

  /** Sends a message to the owner's own chat, if paired. */
  async sendToOwner(text: string): Promise<boolean> {
    const chatId = this.s().ownerChatId;
    if (chatId == null || !this.d.secrets.get(SECRET)) return false;
    await this.say(chatId, text);
    return true;
  }

  /** After a scheduled run, tells the owner what came out. */
  notifyRun(wf: Workflow, run: Run) {
    const s = this.s();
    if (!this.running || s.ownerChatId == null || s.notify === false || run.status !== 'ok' || !run.output) return;
    void this.sendToOwner(this.formatRun(wf, run)).catch(() => undefined);
  }

  private formatRun(wf: Workflow, run: Run): string {
    const t = this.t();
    if (run.status !== 'ok' || !run.output) return t.error(run.error ?? '');
    const lines = [`${wf.name}`, run.output.summary];
    for (const sec of run.output.sections) {
      if (!sec.items.length) continue;
      lines.push('', ...sec.items.slice(0, 15).map((i) => `• ${i}`));
    }
    if (run.output.drafts.length) lines.push('', t.drafts(run.output.drafts.length));
    return lines.join('\n');
  }

  start() {
    if (this.running || !this.d.secrets.get(SECRET)) return;
    this.running = true;
    this.abort = new AbortController();
    this.loop = this.pollLoop(this.abort.signal).finally(() => {
      this.running = false;
    });
  }

  stop() {
    this.running = false;
    this.abort?.abort();
    this.abort = null;
  }

  /** Waits until the polling loop has ended. For tests and a clean exit. */
  async stopped(): Promise<void> {
    await this.loop?.catch(() => undefined);
  }

  private async pollLoop(signal: AbortSignal) {
    let wait = 1000;
    while (!signal.aborted) {
      try {
        const updates = await this.call<any[]>(
          'getUpdates',
          { timeout: this.pollSeconds, offset: this.s().offset, allowed_updates: ['message', 'callback_query'] },
          AbortSignal.any([signal, AbortSignal.timeout((this.pollSeconds + 15) * 1000)]),
        );
        this.lastError = null;
        wait = 1000;
        for (const u of updates) {
          this.save({ offset: u.update_id + 1 });
          try {
            await this.handle(u);
          } catch (e) {
            this.lastError = (e as Error).message;
          }
        }
      } catch (e) {
        if (signal.aborted) break;
        this.lastError = (e as Error).message;
        await new Promise((r) => setTimeout(r, wait));
        wait = Math.min(wait * 2, 60_000);
      }
    }
  }

  /** Handles one update. Public so tests can feed updates without a network. */
  async handle(u: any): Promise<void> {
    if (u.callback_query) return this.onCallback(u.callback_query);
    const msg = u.message;
    if (!msg?.chat) return;
    const t = this.t();
    const chatId: number = msg.chat.id;
    const text: string = (msg.text ?? msg.caption ?? '').toString();
    const s = this.s();

    if (s.ownerChatId == null || chatId !== s.ownerChatId) {
      const m = /^\/pair(?:@\w+)?\s+(\d{6})\s*$/.exec(text);
      if (msg.chat.type === 'private' && m && s.ownerChatId == null) {
        if (this.pair && this.pair.expires > Date.now() && crypto.timingSafeEqual(Buffer.from(m[1]), Buffer.from(this.pair.code))) {
          this.pair = null;
          const name = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ') || msg.from?.username || String(chatId);
          this.save({ ownerChatId: chatId, ownerName: plain(name, 80) });
          this.d.audit.log({ actor: 'owner', action: 'channel.pair', target: 'telegram', detail: { name: plain(name, 80) } });
          await this.say(chatId, t.paired);
        } else {
          await this.say(chatId, t.badCode);
        }
        return;
      }
      // Anyone else gets one fixed line and nothing more: no model, no vault.
      if (msg.chat.type === 'private') await this.say(chatId, t.private);
      return;
    }

    // From here on it is the owner's own chat.
    const forwarded = msg.forward_origin || msg.forward_from || msg.forward_sender_name || msg.forward_from_chat;
    if (forwarded) {
      if (!text.trim()) return void (await this.say(chatId, t.textOnly));
      const o = msg.forward_origin ?? {};
      const who =
        [o.sender_user?.first_name, o.sender_user?.last_name].filter(Boolean).join(' ') ||
        o.sender_user_name ||
        o.chat?.title ||
        o.sender_chat?.title ||
        [msg.forward_from?.first_name, msg.forward_from?.last_name].filter(Boolean).join(' ') ||
        msg.forward_sender_name ||
        msg.forward_from_chat?.title ||
        null;
      this.d.inbox.add({ channel: 'telegram', kind: 'forwarded', sender: who ? plain(who, 120) : null, text });
      return void (await this.say(chatId, t.inboxed));
    }
    if (!text.trim()) return void (await this.say(chatId, t.textOnly));

    const cmd = /^\/(\w+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (cmd) {
      const arg = (cmd[2] ?? '').trim();
      switch (cmd[1].toLowerCase()) {
        case 'start':
        case 'help':
          return void (await this.say(chatId, `${BRAND.name}\n${t.help}`));
        case 'pair':
          return void (await this.say(chatId, t.paired));
        case 'inbox':
          return void (await this.say(chatId, t.inboxCount(this.d.inbox.pendingCount())));
        case 'new':
          this.save({ conversation: undefined });
          return void (await this.say(chatId, t.newConv));
        case 'partner': {
          const usable = this.d.router.status().filter((p) => p.configured && !p.manual);
          if (!arg) {
            const now = s.partner && usable.some((p) => p.id === s.partner) ? s.partner : this.d.router.defaultPartner();
            return void (await this.say(chatId, t.partnerNow(now, usable.map((p) => p.id).join(', '))));
          }
          const pick = usable.find((p) => p.id === arg.toLowerCase());
          if (!pick) return void (await this.say(chatId, t.partnerBad));
          this.save({ partner: pick.id });
          return void (await this.say(chatId, t.partnerSet(pick.id)));
        }
        case 'digest': {
          const wf = this.d.engine.byType('daily-digest');
          if (!wf) return;
          await this.say(chatId, t.running);
          const run = await this.d.engine.run(wf.id, 'manual');
          // A scheduled notice may also arrive; this reply is the answer to the command.
          return void (await this.say(chatId, this.formatRun(wf, run)));
        }
        default:
          return void (await this.say(chatId, t.help));
      }
    }

    try {
      const usable = this.d.router.status().filter((p) => p.configured && !p.manual).map((p) => p.id);
      const result = await this.d.chat.send({ conversationId: s.conversation, text, partner: s.partner && usable.includes(s.partner) ? s.partner : undefined, channel: 'telegram' });
      if (result.conversation.id !== s.conversation) this.save({ conversation: result.conversation.id });
      await this.say(chatId, result.assistant.content);
      for (const p of result.proposals) {
        await this.say(chatId, t.propose(p.content), { reply_markup: { inline_keyboard: [[{ text: t.yes, callback_data: `p:a:${p.id}` }, { text: t.no, callback_data: `p:r:${p.id}` }]] } });
      }
    } catch (e) {
      await this.say(chatId, t.error((e as Error).message));
    }
  }

  private async onCallback(q: any) {
    const t = this.t();
    const s = this.s();
    const chatId = q.message?.chat?.id;
    // Only the owner's own taps count.
    if (s.ownerChatId == null || q.from?.id == null || chatId !== s.ownerChatId) {
      await this.call('answerCallbackQuery', { callback_query_id: q.id }).catch(() => undefined);
      return;
    }
    const m = /^p:([ar]):([\w-]+)$/.exec(q.data ?? '');
    let note = t.gone;
    if (m) {
      const done = m[1] === 'a' ? await this.d.proposals.approve(m[2]) : this.d.proposals.reject(m[2]);
      if (done) note = m[1] === 'a' ? t.saved : t.dropped;
    }
    await this.call('answerCallbackQuery', { callback_query_id: q.id, text: note }).catch(() => undefined);
    if (q.message?.message_id) {
      await this.call('editMessageText', { chat_id: chatId, message_id: q.message.message_id, text: `${q.message.text ?? ''}\n\n${note}` }).catch(() => undefined);
    }
  }
}
