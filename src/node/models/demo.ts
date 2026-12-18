import type { ChatRequest, ChatResult, ModelInfo, ModelProvider } from '../interop/model.js';

const CJK = /[㐀-鿿]/;

function roughTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 3));
}

/**
 * The demo partner. It is NOT a model and never goes online: it answers with fixed rules so the
 * whole app (memories, proposals, daily digest, ledger) can be tried before any key is set.
 */
export class DemoProvider implements ModelProvider {
  readonly id = 'demo';
  readonly label = 'Demo partner (offline, not a real model)';
  readonly runsLocally = true;

  configured(): boolean {
    return true;
  }

  currentModel(): string {
    return 'demo-rules-1';
  }

  async listModels(): Promise<ModelInfo[]> {
    return [{ id: 'demo-rules-1' }];
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    const last = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    const task = /task=(daily-digest|weekly-review|meeting-prep|follow-ups|custom)/.exec(req.system)?.[1];
    const text = task === 'daily-digest'
      ? this.digest(last)
      : task
        ? this.plain(last, req.system, task)
        : /task=extract-memories/.test(req.system)
          ? this.extract(last)
          : this.reply(req.system, last);
    return { text, model: 'demo-rules-1', tokensIn: roughTokens(req.system + req.messages.map((m) => m.content).join('')), tokensOut: roughTokens(text) };
  }

  private reply(system: string, last: string): string {
    const zh = CJK.test(last);
    const block = /<memories>([\s\S]*?)<\/memories>/.exec(system)?.[1] ?? '';
    const mems = block.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('- '));
    const lines: string[] = [];
    lines.push(zh ? '（演示伙伴：我不是真正的模型，只按固定规则回答，用来试用各项功能。在「设置」里填上你自己的模型账号后，就能换成真正的 AI 伙伴。）' : '(Demo partner: I am not a real model. I answer with fixed rules so you can try the features. Add your own model account in Settings to talk to a real AI partner.)');
    if (mems.length) {
      lines.push(zh ? `这次只有 ${mems.length} 条和你这句话相关的记忆交给了我：` : `Only ${mems.length} memories related to your message were shared with me this time:`);
      lines.push(...mems);
    } else {
      lines.push(zh ? '这次没有任何记忆交给我（没有相关的，或者相关的领域上了锁）。' : 'No memories were shared with me this time (none related, or the related domains are locked).');
    }
    const m = /(?:请?记住|帮我记一下|记一下|remember that|please remember|remember)[:：，,\s]*(.+)/is.exec(last);
    if (m && m[1].trim().length > 1) {
      // Keep only the first sentence: what follows is usually a separate question.
      const fact = (/^[^。.!！?？\n]+/.exec(m[1].trim())?.[0] ?? m[1]).trim();
      lines.push(zh ? '我想把这件事记下来，等你点头：' : 'I would like to remember this, if you approve:');
      lines.push(`<remember domain="other" confidence="0.9">${fact}</remember>`);
    }
    return lines.join('\n');
  }

  /** Rule-based digest: lists the material without understanding it. */
  private digest(material: string): string {
    const zh = CJK.test(material);
    const pick = (tag: string) => {
      const body = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(material)?.[1] ?? '';
      return body.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('- ')).map((l) => l.slice(2));
    };
    const emails = pick('emails');
    const events = pick('calendar');
    const inbox = pick('forwarded');
    const todos = [
      ...emails.slice(0, 5).map((e) => (zh ? `看一下邮件：${e}` : `Look at the email: ${e}`)),
      ...inbox.slice(0, 5).map((e) => (zh ? `处理转来的消息：${e}` : `Handle the forwarded message: ${e}`)),
    ].map((t) => t.slice(0, 200));
    const firstMail = /\(([^()\s]+@[^()\s]+)\)/.exec(emails[0] ?? '');
    const drafts = [...(firstMail ? [emails[0]] : []), ...inbox.slice(0, 1)].map((e, i) => ({
      to: i === 0 && firstMail ? firstMail[1] : '',
      subject: zh ? '回复' : 'Reply',
      body: zh ? '收到，我今天看一下，稍后回复你。' : 'Got it. I will look at this today and get back to you.',
      regarding: e.slice(0, 120),
    }));
    const summary = zh
      ? `（演示伙伴按规则生成，不是真正的总结。）今天有 ${events.length} 个日程，${emails.length} 封新邮件，${inbox.length} 条转来的消息。`
      : `(Made by the demo partner with fixed rules, not a real summary.) Today: ${events.length} events, ${emails.length} new emails, ${inbox.length} forwarded messages.`;
    return JSON.stringify({ summary, sections: [{ key: 'schedule', items: events.slice(0, 20) }, { key: 'todos', items: todos }, { key: 'fyi', items: [] }], drafts });
  }

  private plain(material: string, system: string, task: string): string {
    const zh = /Write in Chinese/.test(system) || CJK.test(material);
    const lines = material.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('- ') && l !== '- (nothing)').map((l) => l.slice(2, 240)).slice(0, 12);
    const key = { 'weekly-review': 'numbers', 'meeting-prep': 'meetings', 'follow-ups': 'waiting', custom: 'result' }[task] ?? 'result';
    const summary = zh ? '（演示伙伴按规则生成，不是真正的总结：下面只是把材料原样列出。）' : '(Made by the demo partner with fixed rules, not a real summary: the material is only listed as it came.)';
    return JSON.stringify({ summary, sections: [{ key, items: lines }] });
  }

  private extract(material: string): string {
    const items = material
      .split(/\n+/)
      .map((l) => l.replace(/^[-*\d.\s]+/, '').trim())
      .filter((l) => l.length >= 6 && l.length <= 300)
      .slice(0, 30)
      .map((content) => ({ content, domain: 'other', confidence: 0.6 }));
    return JSON.stringify({ memories: items });
  }
}
