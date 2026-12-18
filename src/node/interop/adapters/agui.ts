import type http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { App } from '../../app.js';
import type { Pass } from '../../auth/passes.js';
import type { ChatMessage } from '../model.js';
import { jsonBody, passOf, type Mount } from '../mount.js';

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p: any) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('\n');
  return '';
}

/** Reads the run input: the last user message is the question, earlier user and assistant messages are history. */
export function readRunInput(body: any): { threadId: string; runId: string; text: string; history: ChatMessage[] } | null {
  if (!body || typeof body !== 'object' || !Array.isArray(body.messages)) return null;
  const turns: ChatMessage[] = [];
  for (const m of body.messages) {
    const role = m?.role;
    const content = contentText(m?.content).trim();
    if ((role === 'user' || role === 'assistant') && content) turns.push({ role, content });
  }
  const last = turns.at(-1);
  if (!last || last.role !== 'user') return null;
  const id = (v: unknown) => (typeof v === 'string' && v.length > 0 && v.length <= 200 ? v : randomUUID());
  return { threadId: id(body.threadId), runId: id(body.runId), text: last.content, history: turns.slice(0, -1) };
}

/**
 * This node as an AG-UI agent: one POST with the run input, answered as a stream of protocol
 * events (server-sent events, one JSON event per `data:` line). Text only; no tools, no state.
 */
export async function handleAgUi(app: App, pass: Pass, body: unknown, res: http.ServerResponse): Promise<void> {
  const input = readRunInput(body);
  if (!input) {
    res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    return void res.end(JSON.stringify({ error: 'The run input needs a messages list that ends with a user message.' }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  const emit = (event: Record<string, unknown>) => res.write(`data: ${JSON.stringify(event)}\n\n`);
  emit({ type: 'RUN_STARTED', threadId: input.threadId, runId: input.runId });
  try {
    const answer = await app.face.answer(pass, { text: input.text, history: input.history, via: 'agui' });
    const messageId = `msg_${randomUUID()}`;
    emit({ type: 'TEXT_MESSAGE_START', messageId, role: 'assistant' });
    for (let i = 0; i < answer.text.length; i += 400) emit({ type: 'TEXT_MESSAGE_CONTENT', messageId, delta: answer.text.slice(i, i + 400) });
    emit({ type: 'TEXT_MESSAGE_END', messageId });
    emit({ type: 'RUN_FINISHED', threadId: input.threadId, runId: input.runId });
  } catch (e) {
    emit({ type: 'RUN_ERROR', message: (e as Error).message || 'Could not answer.', code: String((e as { code?: string }).code ?? 'error') });
  }
  res.end();
}

/** The door at /agui: this node as an agent for an AG-UI front end. Needs a pass token. */
export function aguiMount(app: App): Mount {
  return {
    name: 'agui',
    match: (pathname) => pathname === '/agui',
    async handle(c) {
      if (c.method !== 'POST') return c.send(405, { error: 'POST only.' }, { allow: 'POST' });
      const pass = passOf(c, app.passes);
      if (!pass) return;
      const body = await jsonBody(c);
      if (body === undefined) return;
      await handleAgUi(app, pass, body, c.res);
    },
  };
}
