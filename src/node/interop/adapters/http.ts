import crypto from 'node:crypto';
import { ProviderError } from '../model.js';
import { checkOutboundUrl, isLoopbackHost } from '../net.js';
import { flatten, type Adapter, type AdapterContext } from '../adapter.js';
import { checkPath, pickPath, replyText } from './paths.js';

const DEFAULT_BODY = '{"message": "{prompt}"}';
const DONE = ['completed', 'complete', 'done', 'succeeded', 'success', 'finished', 'idle', 'stopped', 'exit'];
const FAILED = ['failed', 'error', 'errored', 'cancelled', 'canceled', 'interrupted', 'timeout'];
const ID_FIELDS = ['id', 'task_id', 'run_id', 'session_id', 'thread_id', 'message_id', 'messageId', 'data.id', 'task.id', 'run.id', 'session.id'];
const DELTA_FIELDS = ['delta', 'text', 'content', 'choices.0.delta.content', 'data.delta', 'data.text', 'data.content', 'message.content', 'delta.text', 'delta.content'];
const MAX_REPLY = 2 * 1024 * 1024;

/** Tests shorten the wait between two looks at a job that is still running. */
export const HTTP_TIMING = { pollMs: 2000 };

function bad(message: string): never {
  throw new ProviderError(message, 'bad_request');
}

/**
 * Puts the message into every string of the template that carries a mark, in one pass, so a mark
 * inside the message itself stays as the user wrote it. {prompt} is the whole turn, {last} only
 * what the user just said, {uuid} a fresh id for this one message (some interfaces want one).
 */
export function fillTemplate(template: unknown, values: { prompt: string; last: string; uuid?: string }): unknown {
  if (typeof template === 'string') return template.replace(/\{(prompt|last|uuid)\}/g, (_m, k: 'prompt' | 'last' | 'uuid') => (k === 'uuid' ? (values.uuid ?? crypto.randomUUID()) : values[k]));
  if (Array.isArray(template)) return template.map((v) => fillTemplate(v, values));
  if (template && typeof template === 'object') return Object.fromEntries(Object.entries(template).map(([k, v]) => [k, fillTemplate(v, values)]));
  return template;
}

interface Config {
  url: string;
  method: 'POST' | 'PUT';
  bodyTemplate: string;
  replyPath: string;
  header: string;
  headers: Record<string, string>;
  timeoutSec: number;
  idPath: string;
  statusUrl: string;
  statusPath: string;
  doneValues: string[];
  failedValues: string[];
  replyUrl: string;
  streamTake: 'join' | 'last';
}

function path(raw: unknown): string {
  try {
    return checkPath(raw);
  } catch (e) {
    bad((e as Error).message);
  }
}

function list(raw: unknown): string[] {
  const items = Array.isArray(raw) ? raw.map(String) : String(raw ?? '').split(/[,\n]/);
  return items.map((s) => s.trim().toLowerCase()).filter(Boolean).slice(0, 20);
}

/** Extra fixed headers, as an object or as JSON text. */
function extraHeaders(raw: unknown): Record<string, string> {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return {};
    try {
      obj = JSON.parse(raw);
    } catch {
      bad('Write the extra headers as JSON, for example {"X-Agent-Id": "default"}.');
    }
  }
  if (obj == null) return {};
  if (typeof obj !== 'object' || Array.isArray(obj)) bad('The extra headers must be a JSON object.');
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9-]{1,60}$/.test(k)) bad('A header name may only contain letters, digits and hyphens.');
    if (['host', 'content-length', 'cookie', 'transfer-encoding', 'connection'].includes(k.toLowerCase())) bad(`The header ${k} cannot be set here.`);
    // A key written here would be stored with the settings, in the open. It has its own field, which is kept as a secret.
    if (['authorization', 'proxy-authorization'].includes(k.toLowerCase())) bad(`The header ${k} carries the key: put the key in the key field instead.`);
    const value = String(v);
    if (value.length > 500 || /[\r\n]/.test(value)) bad('A header value is too long or has a line break.');
    out[k] = value;
  }
  if (Object.keys(out).length > 12) bad('That is too many extra headers.');
  return out;
}

/** A follow-up address: a full one on the same host as the main address, or a path on it. {id} stands for the job's id. */
function followUp(raw: unknown, main: URL, what: string): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (s.length > 600) bad(`${what} is too long.`);
  let url: URL;
  try {
    url = checkOutboundUrl(new URL(s.split('{id}').join('ID'), main).toString());
  } catch (e) {
    bad(`${what}: ${(e as Error).message}`);
  }
  // The key and the conversation only ever go to the host the owner entered.
  if (url.hostname !== main.hostname && !(isLoopbackHost(url.hostname) && isLoopbackHost(main.hostname))) bad(`${what} must be on the same host as the interface address.`);
  if (url.port !== main.port && !isLoopbackHost(main.hostname)) bad(`${what} must be on the same host as the interface address.`);
  return s;
}

function headers(ctx: AdapterContext, body: boolean): Record<string, string> {
  const cfg = ctx.partner.config as unknown as Config;
  const key = ctx.getKey();
  const header = String(cfg.header ?? '').trim();
  const keyName = (header || 'authorization').toLowerCase();
  // Header names are not case-sensitive: a fixed header never doubles up with the one that carries the key.
  const fixed = Object.fromEntries(Object.entries(cfg.headers ?? {}).filter(([k]) => !key || k.toLowerCase() !== keyName));
  return {
    ...(body ? { 'content-type': 'application/json' } : {}),
    accept: 'application/json, text/event-stream;q=0.9, text/plain;q=0.8',
    ...fixed,
    ...(key ? (header ? { [header]: key } : { authorization: `Bearer ${key}` }) : {}),
  };
}

async function call(ctx: AdapterContext, url: string, init: { method: string; body?: string }, deadline: number): Promise<Response> {
  const name = ctx.partner.name;
  let res: Response;
  try {
    // No redirects: the message may carry memories and goes only to the address the owner entered.
    res = await fetch(url, { method: init.method, headers: headers(ctx, init.body !== undefined), body: init.body, redirect: 'error', signal: AbortSignal.timeout(Math.max(1000, deadline - Date.now())) });
  } catch (e: any) {
    throw new ProviderError(`${name}: could not connect (${e?.cause?.code ?? e?.name ?? 'network error'}).`, 'network');
  }
  if (!res.ok) {
    const raw = (await res.text().catch(() => '')).slice(0, 300);
    const code = res.status === 401 || res.status === 403 ? 'auth' : res.status === 429 ? 'rate_limit' : res.status >= 500 ? 'server' : 'bad_request';
    throw new ProviderError(`${name} ${res.status}: ${raw}`, code);
  }
  return res;
}

/**
 * An event stream read to its end. Most agents send the answer in pieces, which are joined; some send
 * the whole answer so far with every event, and then only the last one counts.
 */
function streamText(raw: string, replyPath: string, take: 'join' | 'last' = 'join'): string {
  const parts: string[] = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
    if (!data || data.trim() === '[DONE]') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      parts.push(data);
      continue;
    }
    if (typeof parsed === 'string') {
      parts.push(parsed);
      continue;
    }
    if (replyPath) {
      const t = replyText(parsed, replyPath);
      if (t !== null) parts.push(t);
      continue;
    }
    for (const p of DELTA_FIELDS) {
      const v = pickPath(parsed, p);
      if (typeof v === 'string' && v) {
        parts.push(v);
        break;
      }
    }
  }
  return take === 'last' ? (parts.filter((t) => t.trim()).at(-1) ?? '') : parts.join('');
}

async function readReply(res: Response): Promise<{ raw: string; parsed: unknown; stream: boolean }> {
  const raw = (await res.text()).slice(0, MAX_REPLY);
  const stream = /text\/event-stream/i.test(res.headers.get('content-type') ?? '');
  let parsed: unknown;
  if (!stream) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
  }
  return { raw, parsed, stream };
}

/**
 * An agent with its own plain HTTP interface, described by settings instead of code:
 *  - one call: a JSON body the owner (or a recipe) describes, and one part of the reply taken as the answer;
 *  - an answer that arrives as an event stream is read to its end;
 *  - a job that is started and looked at later: the first reply gives an id, a status address is
 *    asked until it reports an end, and the answer is read from the last status or a separate address.
 */
export const httpAgent: Adapter = {
  protocol: 'http',
  title: { en: 'Its own HTTP interface', zh: '它自己的 HTTP 接口' },
  capabilities: ['ask'],
  key: 'optional',
  fields: [
    { key: 'url', label: { en: 'Interface address', zh: '接口地址' }, hint: { en: 'The “send a message / run” address from the agent’s documentation. http is fine on this computer; elsewhere it must be https. Redirects are not followed.', zh: '对方文档里“发消息 / 运行”的那个地址。本机可以用 http，别的机器必须是 https。不会跟随跳转。' }, placeholder: 'https://agent.example.com/api/chat' },
    { key: 'bodyTemplate', kind: 'area', label: { en: 'What is sent (JSON)', zh: '发过去的内容（JSON）' }, hint: { en: 'Follow the agent’s documentation and put {prompt} where the message belongs. {prompt} is the whole turn with memories; {last} is only what you just said.', zh: '照对方文档写，在该放消息的地方写 {prompt}。{prompt} 是整段对话加记忆，{last} 只是你刚说的那句。' }, value: DEFAULT_BODY },
    { key: 'replyPath', label: { en: 'Part of the reply that holds the answer (optional)', zh: '回答在返回内容的哪个字段（可不填）' }, hint: { en: 'For example data.outputs.0.text, or messages[role=assistant].last.text to pick from a list. Left empty, common names (reply, text, message and so on) are tried.', zh: '比如 data.outputs.0.text；要从列表里挑，可以写 messages[role=assistant].last.text。不填就自动找常见的名字（reply、text、message 等）。' }, placeholder: 'reply' },
    { key: 'header', label: { en: 'Header for the key (optional)', zh: '密钥放在哪个请求头（可不填）' }, hint: { en: 'Left empty, the key is sent the usual Bearer way. Fill in only if the agent asks for another name (X-API-Key, for example).', zh: '不填就按最常见的 Bearer 方式发。对方要求别的名字（比如 X-API-Key）时才填。' }, placeholder: 'Authorization' },
    { key: 'headers', kind: 'area', advanced: true, label: { en: 'Extra fixed headers (JSON, optional)', zh: '额外的固定请求头（JSON，可不填）' }, hint: { en: 'Only if the documentation asks for them, for example {"X-Agent-Id": "default"}. Do not put the key here.', zh: '对方文档要求时才填，比如 {"X-Agent-Id": "default"}。密钥不要写在这里。' } },
    { key: 'statusUrl', advanced: true, label: { en: 'Status address, for agents that answer later (optional)', zh: '查进度的地址（对方不是当场回答时才填）' }, hint: { en: 'When the first call only starts a job: the address to ask how it is going, with {id} where the job’s id goes. Same host as the interface address; a path such as /v1/runs/{id} is enough.', zh: '第一次调用只是开始任务时用：填查询进度的地址，在放任务编号的位置写 {id}。必须和接口地址是同一台主机，只写路径也行，比如 /v1/runs/{id}。' }, placeholder: '/v1/runs/{id}' },
    { key: 'idPath', advanced: true, label: { en: 'Where the first reply gives the job’s id (optional)', zh: '第一次返回里任务编号在哪个字段（可不填）' }, hint: { en: 'Left empty, id, task_id, run_id, session_id and similar names are tried.', zh: '不填就自动找 id、task_id、run_id、session_id 这类名字。' }, placeholder: 'run_id' },
    { key: 'statusPath', advanced: true, label: { en: 'Where the status reply says how the job stands (optional)', zh: '进度返回里状态在哪个字段（可不填）' }, hint: { en: 'For example status. Left empty, the job counts as finished as soon as the answer field is there.', zh: '比如 status。不填的话，一旦返回里出现回答字段就算完成。' }, placeholder: 'status' },
    { key: 'doneValues', advanced: true, label: { en: 'Status words that mean finished (optional)', zh: '表示完成的状态词（可不填）' }, hint: { en: 'Separated by commas. Left empty: completed, done, succeeded, finished, idle, stopped and similar.', zh: '用逗号隔开。不填就用 completed、done、succeeded、finished、idle、stopped 这类常见词。' }, placeholder: 'completed' },
    { key: 'failedValues', advanced: true, label: { en: 'Status words that mean failed (optional)', zh: '表示失败的状态词（可不填）' }, hint: { en: 'Separated by commas. Left empty: failed, error, cancelled, interrupted and similar.', zh: '用逗号隔开。不填就用 failed、error、cancelled、interrupted 这类常见词。' }, placeholder: 'failed' },
    { key: 'replyUrl', advanced: true, label: { en: 'Separate address for the answer (optional)', zh: '单独取回答的地址（可不填）' }, hint: { en: 'Only if the finished job’s answer is read from another address than the status. {id} again stands for the job’s id.', zh: '任务完成后，回答要从另一个地址取时才填。同样用 {id} 代表任务编号。' }, placeholder: '/v1/threads/{id}/messages' },
    { key: 'streamTake', advanced: true, label: { en: 'When the answer streams in: join or last (optional)', zh: '回答是一段段流过来时：join 或 last（可不填）' }, hint: { en: 'Left empty (join), the pieces are put together. Write last if every event repeats the whole answer so far.', zh: '不填（join）就把各段拼起来。如果每个事件都带着到目前为止的完整回答，就写 last。' }, placeholder: 'join' },
    { key: 'timeoutSec', kind: 'number', advanced: true, label: { en: 'Longest wait in seconds (optional)', zh: '最长等多少秒（可不填）' }, placeholder: '180' },
  ],
  validate(config) {
    const raw = String(config.url ?? '').trim();
    if (!raw) bad("Fill in the address the agent's interface listens on.");
    let url: URL;
    try {
      url = checkOutboundUrl(raw);
    } catch (e) {
      bad((e as Error).message);
    }
    const method = String(config.method ?? 'POST').toUpperCase() === 'PUT' ? 'PUT' : 'POST';
    const bodyTemplate = String(config.bodyTemplate ?? '').trim() || DEFAULT_BODY;
    if (bodyTemplate.length > 20_000) bad('The request body is too long.');
    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyTemplate);
    } catch {
      bad('The request body must be valid JSON, for example {"message": "{prompt}"}.');
    }
    if (!parsed || typeof parsed !== 'object') bad('The request body must be a JSON object.');
    if (!/\{prompt\}|\{last\}/.test(bodyTemplate)) bad('Put {prompt} where the message should go in the request body.');
    const header = String(config.header ?? '').trim();
    if (header && !/^[A-Za-z0-9-]{1,60}$/.test(header)) bad('The header name may only contain letters, digits and hyphens.');
    const timeoutSec = Math.min(Math.max(Number(config.timeoutSec) || 180, 5), 1800);
    const statusUrl = followUp(config.statusUrl, url, 'The status address');
    if (statusUrl && !statusUrl.includes('{id}')) bad('Put {id} in the status address where the job’s id goes.');
    const replyUrl = followUp(config.replyUrl, url, 'The answer address');
    if (replyUrl && !statusUrl) bad('A separate answer address only makes sense together with a status address.');
    const cfg: Config = { url: url.toString(), method, bodyTemplate, replyPath: path(config.replyPath), header, headers: extraHeaders(config.headers), timeoutSec, idPath: path(config.idPath), statusUrl, statusPath: path(config.statusPath), doneValues: list(config.doneValues), failedValues: list(config.failedValues), replyUrl, streamTake: String(config.streamTake ?? '').trim().toLowerCase() === 'last' ? 'last' : 'join' };
    return cfg as unknown as Record<string, unknown>;
  },
  address: (config) => String(config.url ?? '') || null,
  currentModel: () => 'HTTP',
  async chat(ctx, req) {
    const cfg = ctx.partner.config as unknown as Config;
    const name = ctx.partner.name;
    const deadline = Date.now() + cfg.timeoutSec * 1000;
    const body = fillTemplate(JSON.parse(cfg.bodyTemplate), { prompt: flatten(req), last: req.messages.at(-1)?.content ?? '', uuid: crypto.randomUUID() });
    const answer = (text: string) => ({ text, model: 'HTTP', tokensIn: 0, tokensOut: 0 });
    const first = await readReply(await call(ctx, cfg.url, { method: cfg.method ?? 'POST', body: JSON.stringify(body) }, deadline));

    if (!cfg.statusUrl) {
      if (first.stream) {
        const text = streamText(first.raw, cfg.replyPath, cfg.streamTake).trim();
        if (!text) throw new ProviderError(`${name}: the answer came as a stream, but no text could be read from its events. Fill in the reply field with the name the events use.`, 'server');
        return answer(text);
      }
      if (first.parsed === undefined) {
        if (cfg.replyPath) throw new ProviderError(`${name}: the reply was not JSON, so it has no "${cfg.replyPath}" field.`, 'server');
        return answer(first.raw.trim());
      }
      const text = replyText(first.parsed, cfg.replyPath);
      if (text === null) throw new ProviderError(cfg.replyPath ? `${name}: the reply has no "${cfg.replyPath}" field.` : `${name}: could not tell which field of the reply is the answer. Fill in the reply field.`, 'server');
      return answer(text);
    }

    // The first call only started a job: find its id, then ask how it stands until it ends.
    let id: unknown;
    for (const p of cfg.idPath ? [cfg.idPath] : ID_FIELDS) {
      id = pickPath(first.parsed, p);
      if (typeof id === 'string' || typeof id === 'number') break;
      id = undefined;
    }
    if (id === undefined) throw new ProviderError(`${name}: the first reply gave no id to follow the job by${cfg.idPath ? ` (no "${cfg.idPath}" field)` : ''}.`, 'server');
    const at = (template: string) => new URL(template.split('{id}').join(encodeURIComponent(String(id))), cfg.url).toString();
    const done = cfg.doneValues?.length ? cfg.doneValues : DONE;
    const failed = cfg.failedValues?.length ? cfg.failedValues : FAILED;
    for (;;) {
      if (Date.now() > deadline) throw new ProviderError(`${name}: the agent was still working when the wait ran out.`, 'network');
      const status = await readReply(await call(ctx, at(cfg.statusUrl), { method: 'GET' }, deadline));
      let finished = false;
      if (cfg.statusPath) {
        const state = String(pickPath(status.parsed, cfg.statusPath) ?? '').toLowerCase();
        if (failed.includes(state)) throw new ProviderError(`${name}: the agent ended the job as ${state}.`, 'server');
        finished = done.includes(state);
      } else finished = status.parsed !== undefined && !!replyText(status.parsed, cfg.replyPath)?.trim();
      if (finished) {
        const from = cfg.replyUrl ? await readReply(await call(ctx, at(cfg.replyUrl), { method: 'GET' }, deadline)) : status;
        const text = from.parsed === undefined ? null : replyText(from.parsed, cfg.replyPath);
        if (text === null) throw new ProviderError(cfg.replyPath ? `${name}: the finished job has no "${cfg.replyPath}" field.` : `${name}: the job finished, but it is not clear which field holds the answer. Fill in the reply field.`, 'server');
        return answer(text);
      }
      await new Promise((r) => setTimeout(r, Math.min(HTTP_TIMING.pollMs, Math.max(0, deadline - Date.now()))));
    }
  },
};
