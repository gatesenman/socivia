import { randomUUID } from 'node:crypto';
import type { ChatMessage } from '../model.js';

export interface AcpDeps {
  info: { name: string; title: string; version: string };
  /** Writes one protocol message (the caller adds the newline). */
  write(message: Record<string, unknown>): void;
  /** Answers one user turn. Throwing an error whose `code` is 'refused' ends the turn as a refusal. */
  answer(text: string, history: ChatMessage[]): Promise<string>;
}

interface Session {
  history: ChatMessage[];
  busy: boolean;
  cancelled: boolean;
}

const ERR = { parse: -32700, invalidRequest: -32600, notFound: -32601, invalidParams: -32602, internal: -32603 };

/** Text out of ACP content blocks: plain text, embedded text resources, and links as a line naming them. */
export function promptText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return '';
  const out: string[] = [];
  for (const b of blocks as any[]) {
    if (b?.type === 'text' && typeof b.text === 'string') out.push(b.text);
    else if (b?.type === 'resource' && typeof b.resource?.text === 'string') out.push(`[${String(b.resource.uri ?? 'attached text')}]\n${b.resource.text}`);
    else if (b?.type === 'resource_link' && typeof b.uri === 'string') out.push(`[link: ${b.name ? `${b.name} ` : ''}${b.uri}]`);
  }
  return out.join('\n\n').trim();
}

/**
 * The agent side of the Agent Client Protocol (ACP), version 1: JSON-RPC 2.0, one message per
 * line. Editors and other ACP clients start this as a child program and talk to it over
 * stdin/stdout. It answers prompts with text; it asks for no file or terminal access.
 */
export class AcpAgent {
  private readonly sessions = new Map<string, Session>();
  private pending = 0;
  private idle: (() => void)[] = [];

  constructor(private readonly deps: AcpDeps) {}

  /** Resolves once no prompt is being answered (used before shutting down). */
  whenIdle(): Promise<void> {
    return this.pending === 0 ? Promise.resolve() : new Promise((r) => this.idle.push(r));
  }

  private reply(id: unknown, result: unknown) {
    this.deps.write({ jsonrpc: '2.0', id, result });
  }
  private fail(id: unknown, code: number, message: string) {
    this.deps.write({ jsonrpc: '2.0', id, error: { code, message } });
  }

  async handle(line: string): Promise<void> {
    if (!line.trim()) return;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return this.fail(null, ERR.parse, 'Parse error');
    }
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return this.fail(msg?.id ?? null, ERR.invalidRequest, 'Invalid request');
    if (typeof msg.method !== 'string') return; // a response to something we never asked
    const isRequest = msg.id !== undefined && msg.id !== null;
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

    switch (msg.method) {
      case 'initialize':
        return void (isRequest &&
          this.reply(msg.id, {
            protocolVersion: 1,
            agentCapabilities: { loadSession: false, promptCapabilities: { image: false, audio: false, embeddedContext: true }, mcpCapabilities: { http: false, sse: false } },
            agentInfo: this.deps.info,
            authMethods: [],
          }));
      case 'authenticate':
        return void (isRequest && this.reply(msg.id, {}));
      case 'session/new': {
        const sessionId = `sess_${randomUUID()}`;
        this.sessions.set(sessionId, { history: [], busy: false, cancelled: false });
        return void (isRequest && this.reply(msg.id, { sessionId }));
      }
      case 'session/cancel': {
        const s = this.sessions.get(String(params.sessionId));
        if (s?.busy) s.cancelled = true;
        return;
      }
      case 'session/prompt': {
        if (!isRequest) return;
        const sessionId = String(params.sessionId ?? '');
        const s = this.sessions.get(sessionId);
        if (!s) return this.fail(msg.id, ERR.invalidParams, 'Unknown session. Start one with session/new.');
        const text = promptText(params.prompt);
        if (!text) return this.fail(msg.id, ERR.invalidParams, 'The prompt has no text.');
        if (s.busy) return this.fail(msg.id, ERR.invalidRequest, 'A prompt is already being answered in this session.');
        s.busy = true;
        s.cancelled = false;
        this.pending++;
        try {
          const answer = await this.deps.answer(text, s.history);
          if (s.cancelled) return this.reply(msg.id, { stopReason: 'cancelled' });
          s.history.push({ role: 'user', content: text }, { role: 'assistant', content: answer });
          if (s.history.length > 40) s.history.splice(0, s.history.length - 40);
          this.deps.write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } } } });
          return this.reply(msg.id, { stopReason: 'end_turn' });
        } catch (e) {
          if (s.cancelled) return this.reply(msg.id, { stopReason: 'cancelled' });
          if ((e as { code?: string }).code === 'refused') return this.reply(msg.id, { stopReason: 'refusal' });
          return this.fail(msg.id, ERR.internal, (e as Error).message || 'Could not answer.');
        } finally {
          s.busy = false;
          if (--this.pending === 0) this.idle.splice(0).forEach((r) => r());
        }
      }
      default:
        return void (isRequest && this.fail(msg.id, ERR.notFound, `Method not found: ${msg.method}`));
    }
  }
}
