import { randomUUID } from 'node:crypto';
import { ProviderError } from '../model.js';
import { httpJson, checkOutboundUrl, isLoopbackHost } from '../net.js';
import { flatten, type Adapter, type AdapterContext, type ProbeHit, type ProbeTarget } from '../adapter.js';

/** Tests shorten the wait between two looks at a running task. */
export const A2A_TIMING = { pollMs: 1000 };

type Dialect = 'v0' | 'v1';
interface Resolved {
  endpoint: string;
  dialect: Dialect;
  agentName: string;
}

const resolved = new Map<string, Resolved>();

function sameAgentHost(a: URL, b: URL): boolean {
  return a.hostname === b.hostname || (isLoopbackHost(a.hostname) && isLoopbackHost(b.hostname));
}

function authHeaders(ctx: AdapterContext): Record<string, string> {
  const key = ctx.getKey();
  if (!key) return {};
  const header = String(ctx.partner.config.header ?? '').trim();
  return header ? { [header]: key } : { authorization: `Bearer ${key}` };
}

async function fetchCard(url: string, ctx: AdapterContext): Promise<any | null> {
  try {
    const card = await httpJson(url, { headers: { accept: 'application/json', ...authHeaders(ctx) }, timeoutMs: 15_000, redirect: 'error' }, ctx.partner.name);
    return card && typeof card === 'object' && (typeof card.url === 'string' || Array.isArray(card.supportedInterfaces) || typeof card.name === 'string') ? card : null;
  } catch {
    return null;
  }
}

/** Finds the agent's card (new and old well-known names, under the given path first, then the site root) and reads where and how to talk to it. */
async function resolve(ctx: AdapterContext): Promise<Resolved> {
  const given = new URL(String(ctx.partner.config.url));
  const cacheKey = `${ctx.partner.id} ${given}`;
  const hit = resolved.get(cacheKey);
  if (hit) return hit;

  const candidates: string[] = [];
  if (given.pathname.endsWith('.json')) candidates.push(given.toString());
  else {
    const dir = given.toString().replace(/\/+$/, '') + '/';
    for (const base of [dir, given.origin + '/']) for (const name of ['agent-card.json', 'agent.json']) candidates.push(new URL(`.well-known/${name}`, base).toString());
  }
  let out: Resolved = { endpoint: given.toString(), dialect: 'v0', agentName: '' };
  for (const c of [...new Set(candidates)]) {
    const card = await fetchCard(c, ctx);
    if (!card) continue;
    let endpoint = '';
    let dialect: Dialect = 'v0';
    const interfaces: any[] = Array.isArray(card.supportedInterfaces) ? card.supportedInterfaces : [];
    const jsonRpc = interfaces.find((i) => String(i?.protocolBinding ?? i?.transport ?? '').toUpperCase() === 'JSONRPC' && typeof i?.url === 'string');
    if (jsonRpc) {
      endpoint = jsonRpc.url;
      dialect = String(jsonRpc.protocolVersion ?? card.protocolVersion ?? '1').startsWith('0') ? 'v0' : 'v1';
    } else if (interfaces.length) {
      throw new ProviderError(`${ctx.partner.name}: this agent's card offers no JSON-RPC address, which is the one this app speaks.`, 'bad_request');
    } else {
      const extra: any[] = Array.isArray(card.additionalInterfaces) ? card.additionalInterfaces : [];
      const preferred = String(card.preferredTransport ?? 'JSONRPC').toUpperCase();
      const alt = extra.find((i) => String(i?.transport ?? '').toUpperCase() === 'JSONRPC' && typeof i?.url === 'string');
      endpoint = preferred === 'JSONRPC' || !alt ? String(card.url ?? '') : alt.url;
      dialect = String(card.protocolVersion ?? '0').startsWith('1') ? 'v1' : 'v0';
    }
    if (!endpoint) continue;
    let target: URL;
    try {
      target = checkOutboundUrl(new URL(endpoint, c).toString());
    } catch (e) {
      throw new ProviderError(`${ctx.partner.name}: the address in the agent's card cannot be used (${(e as Error).message})`, 'bad_request');
    }
    // A card may only send us to the host the owner typed; otherwise a card could redirect memories elsewhere.
    if (!sameAgentHost(target, given)) throw new ProviderError(`${ctx.partner.name}: the agent's card points to a different host (${target.host}) than the address you entered. Enter that address yourself if you trust it.`, 'bad_request');
    if (isLoopbackHost(target.hostname) && isLoopbackHost(given.hostname)) target.hostname = given.hostname;
    out = { endpoint: target.toString(), dialect, agentName: typeof card.name === 'string' ? card.name.slice(0, 100) : '' };
    break;
  }
  resolved.set(cacheKey, out);
  return out;
}

const METHODS: Record<Dialect, { send: string; get: string }> = { v0: { send: 'message/send', get: 'tasks/get' }, v1: { send: 'SendMessage', get: 'GetTask' } };

class RpcError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

async function rpc(ctx: AdapterContext, r: Resolved, method: string, params: unknown): Promise<any> {
  const data = await httpJson(
    r.endpoint,
    { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', accept: 'application/json', ...(r.dialect === 'v1' ? { 'a2a-version': '1.0' } : {}), ...authHeaders(ctx) }, body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }) },
    ctx.partner.name,
  );
  if (data?.error) throw new RpcError(Number(data.error.code ?? 0), String(data.error.message ?? 'error'));
  if (!data || !('result' in data)) throw new ProviderError(`${ctx.partner.name}: the reply was not an A2A answer.`, 'server');
  return data.result;
}

function textOfParts(parts: unknown): string {
  if (!Array.isArray(parts)) return '';
  return parts.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('\n');
}

const stateOf = (task: any): string => String(task?.status?.state ?? 'unknown').toLowerCase().replace(/^task_state_/, '').replace(/_/g, '-');

/** A reply is either a message, or a task (possibly wrapped) that may still be running. */
function unwrap(result: any): { message?: any; task?: any } {
  if (result?.task) return { task: result.task };
  if (result?.message && !result?.status) return { message: result.message };
  if (result?.status || result?.kind === 'task') return { task: result };
  return { message: result };
}

function finish(ctx: AdapterContext, task: any): string | null {
  const state = stateOf(task);
  const said = textOfParts(task?.status?.message?.parts);
  if (state === 'completed') {
    const fromArtifacts = (Array.isArray(task.artifacts) ? task.artifacts : []).map((a: any) => textOfParts(a?.parts)).filter(Boolean).join('\n\n');
    return fromArtifacts || said || '';
  }
  if (state === 'input-required') return said || '';
  if (state === 'auth-required') throw new ProviderError(`${ctx.partner.name}: the agent asks for a sign-in on its side before it can go on.`, 'auth');
  if (state === 'failed' || state === 'rejected' || state === 'canceled' || state === 'cancelled') throw new ProviderError(`${ctx.partner.name}: the agent ended the task as ${state}${said ? ` (${said.slice(0, 200)})` : ''}.`, state === 'rejected' ? 'refused' : 'server');
  return null; // still working
}

/**
 * An agent reached by the Agent2Agent (A2A) protocol over JSON-RPC. Speaks the 0.2/0.3 method
 * names and the 1.0 ones, follows a task until it ends, and sends one text per turn.
 */
export const a2a: Adapter = {
  protocol: 'a2a',
  title: { en: 'A2A (agent to agent)', zh: 'A2A（智能体对智能体）' },
  capabilities: ['ask'],
  key: 'optional',
  fields: [
    { key: 'url', label: { en: 'A2A address', zh: 'A2A 地址' }, hint: { en: 'The A2A address the agent gives you. Its agent card is looked up under this address first; without one, messages go straight to this address. A card may only point back to the same host.', zh: '对方给出的 A2A 地址。会先在这个地址下找它的名片（agent card），找不到就直接往这个地址发。名片只能指回同一台主机。' }, placeholder: 'http://127.0.0.1:9999' },
    { key: 'header', label: { en: 'Header for the key (optional)', zh: '密钥放在哪个请求头（可不填）' }, hint: { en: 'Left empty, the key is sent the usual Bearer way. Fill in only if the agent asks for another name (X-API-Key, for example).', zh: '不填就按最常见的 Bearer 方式发。对方要求别的名字（比如 X-API-Key）时才填。' }, placeholder: 'Authorization' },
  ],
  validate(config) {
    const raw = String(config.url ?? '').trim();
    if (!raw) throw new ProviderError("Fill in the agent's A2A address.", 'bad_request');
    let url: URL;
    try {
      url = checkOutboundUrl(raw);
    } catch (e) {
      throw new ProviderError((e as Error).message, 'bad_request');
    }
    const header = String(config.header ?? '').trim();
    if (header && !/^[A-Za-z0-9-]{1,60}$/.test(header)) throw new ProviderError('The header name may only contain letters, digits and hyphens.', 'bad_request');
    const timeoutSec = Math.min(Math.max(Number(config.timeoutSec) || 120, 5), 900);
    return { url: url.toString(), header, timeoutSec };
  },
  address: (config) => String(config.url ?? '') || null,
  currentModel: () => 'A2A',
  async chat(ctx, req) {
    let r = await resolve(ctx);
    const text = flatten(req);
    const send = (d: Dialect) => {
      const messageId = randomUUID();
      const message = d === 'v1' ? { messageId, role: 'ROLE_USER', parts: [{ text }] } : { kind: 'message', messageId, role: 'user', parts: [{ kind: 'text', text }] };
      return rpc(ctx, { ...r, dialect: d }, METHODS[d].send, { message, configuration: { acceptedOutputModes: ['text/plain'], ...(d === 'v0' ? { blocking: true } : {}) } });
    };
    let result: any;
    try {
      result = await send(r.dialect);
    } catch (e) {
      // An agent with no card, or an out-of-date one: try the other generation's method names once.
      if (!(e instanceof RpcError) || e.code !== -32601) throw e instanceof RpcError ? new ProviderError(`${ctx.partner.name}: ${e.message}`.slice(0, 300), 'server') : e;
      const other: Dialect = r.dialect === 'v0' ? 'v1' : 'v0';
      try {
        result = await send(other);
      } catch (e2) {
        throw e2 instanceof RpcError ? new ProviderError(`${ctx.partner.name}: ${e2.message}`.slice(0, 300), 'server') : e2;
      }
      r = { ...r, dialect: other };
      resolved.set(`${ctx.partner.id} ${new URL(String(ctx.partner.config.url))}`, r);
    }
    const model = r.agentName || 'A2A';
    let { message, task } = unwrap(result);
    if (message) return { text: textOfParts(message.parts), model, tokensIn: 0, tokensOut: 0 };
    const deadline = Date.now() + Number(ctx.partner.config.timeoutSec ?? 120) * 1000;
    for (;;) {
      const done = finish(ctx, task);
      if (done !== null) return { text: done, model, tokensIn: 0, tokensOut: 0 };
      if (!task?.id) throw new ProviderError(`${ctx.partner.name}: the agent started a task but gave no way to follow it.`, 'server');
      if (Date.now() > deadline) throw new ProviderError(`${ctx.partner.name}: the agent was still working when the wait ran out.`, 'network');
      await new Promise((res) => setTimeout(res, A2A_TIMING.pollMs));
      try {
        ({ task } = unwrap(await rpc(ctx, r, METHODS[r.dialect].get, { id: task.id })));
      } catch (e) {
        throw e instanceof RpcError ? new ProviderError(`${ctx.partner.name}: ${e.message}`.slice(0, 300), 'server') : e;
      }
      if (!task) throw new ProviderError(`${ctx.partner.name}: the agent stopped reporting on its task.`, 'server');
    }
  },
  /** An address speaks A2A when an agent card can be read under it. */
  async probe(target: ProbeTarget): Promise<ProbeHit | null> {
    const given = target.url;
    const candidates: string[] = [];
    if (given.pathname.endsWith('.json')) candidates.push(given.toString());
    else {
      const dir = given.toString().replace(/\/+$/, '') + '/';
      for (const base of [dir, given.origin + '/']) for (const name of ['agent-card.json', 'agent.json']) candidates.push(new URL(`.well-known/${name}`, base).toString());
    }
    for (const c of [...new Set(candidates)]) {
      let card: any;
      try {
        const res = await fetch(c, { headers: { accept: 'application/json', ...(target.key ? { authorization: `Bearer ${target.key}` } : {}) }, redirect: 'error', signal: AbortSignal.timeout(target.timeoutMs) });
        if (!res.ok) continue;
        card = JSON.parse((await res.text()).slice(0, 500_000));
      } catch {
        continue;
      }
      if (!card || typeof card !== 'object' || typeof card.name !== 'string') continue;
      if (typeof card.url !== 'string' && !Array.isArray(card.supportedInterfaces) && !Array.isArray(card.skills)) continue;
      return { route: 'a2a', confidence: 'sure', config: { url: given.toString(), header: '' }, name: card.name.slice(0, 100) };
    }
    return null;
  },
};
