import { type ModelInfo, ProviderError } from '../model.js';
import { httpJson, checkOutboundUrl } from '../net.js';
import type { Adapter, AdapterContext, ProbeHit, ProbeTarget } from '../adapter.js';

/** Where the two calls live, whether or not the owner typed the trailing /v1. */
export function openAiEndpoints(baseUrl: string) {
  const base = baseUrl.replace(/\/+$/, '');
  const root = /\/v\d+$/.test(base) ? base : `${base}/v1`;
  return { chat: `${root}/chat/completions`, models: `${root}/models` };
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p: any) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : '')).join('');
  return '';
}

function headers(ctx: AdapterContext): Record<string, string> {
  const key = ctx.getKey();
  return { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) };
}

/** The model name is optional when the agent lists exactly what it offers; the first listed one is used. */
const discovered = new Map<string, string>();

/**
 * Any agent or gateway that speaks the OpenAI Chat Completions format on its own address
 * (several self-hosted agents do, and so do most model gateways). The key is optional because
 * many local agents ask for none.
 */
export const openAiCompatible: Adapter = {
  protocol: 'openai',
  title: { en: 'OpenAI-compatible address', zh: 'OpenAI 兼容地址' },
  capabilities: ['ask'],
  key: 'optional',
  fields: [
    { key: 'baseUrl', label: { en: 'Address', zh: '地址' }, hint: { en: 'The address of the agent or gateway. On this computer use http://127.0.0.1:port; elsewhere it must be https.', zh: '这个智能体或网关的地址。本机用 http://127.0.0.1:端口，别的机器必须是 https。' }, placeholder: 'http://127.0.0.1:8000' },
    { key: 'model', label: { en: 'Model name (optional)', zh: '模型名（可不填）' }, hint: { en: 'Some agents expect a fixed name. Left empty, the first one it lists is used.', zh: '有些智能体要求固定的名字。不填就用它自己列出的第一个。' } },
  ],
  validate(config) {
    const raw = String(config.baseUrl ?? '').trim();
    if (!raw) throw new ProviderError('Fill in the address of the agent.', 'bad_request');
    let url: URL;
    try {
      url = checkOutboundUrl(raw);
    } catch (e) {
      throw new ProviderError((e as Error).message, 'bad_request');
    }
    return { baseUrl: url.toString().replace(/\/+$/, ''), model: String(config.model ?? '').trim().slice(0, 200) };
  },
  address: (config) => String(config.baseUrl ?? '') || null,
  currentModel: (ctx) => String(ctx.partner.config.model ?? '') || discovered.get(ctx.partner.id) || '',
  async listModels(ctx): Promise<ModelInfo[]> {
    const data = await httpJson(openAiEndpoints(String(ctx.partner.config.baseUrl)).models, { headers: headers(ctx), timeoutMs: 30_000, redirect: 'error' }, ctx.partner.name);
    const ids: string[] = (data?.data ?? []).map((m: any) => m?.id).filter((x: unknown) => typeof x === 'string');
    return ids.map((id) => ({ id }));
  },
  async chat(ctx, req) {
    let model = req.model || String(ctx.partner.config.model ?? '') || discovered.get(ctx.partner.id) || '';
    if (!model) {
      const listed = await this.listModels!(ctx).catch(() => []);
      if (!listed.length) throw new ProviderError(`${ctx.partner.name}: fill in the model name this agent expects.`, 'not_configured');
      model = listed[0].id;
      discovered.set(ctx.partner.id, model);
    }
    const data = await httpJson(
      openAiEndpoints(String(ctx.partner.config.baseUrl)).chat,
      {
        method: 'POST',
        redirect: 'error',
        headers: headers(ctx),
        body: JSON.stringify({
          model,
          messages: [...(req.system.trim() ? [{ role: 'system', content: req.system }] : []), ...req.messages.map((m) => ({ role: m.role, content: m.content }))],
          stream: false,
          ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
        }),
      },
      ctx.partner.name,
    );
    const choice = data?.choices?.[0];
    if (!choice) throw new ProviderError(`${ctx.partner.name}: the reply was not in the expected format.`, 'server');
    return { text: textOf(choice.message?.content), model: typeof data?.model === 'string' ? data.model : model, tokensIn: data?.usage?.prompt_tokens ?? 0, tokensOut: data?.usage?.completion_tokens ?? 0 };
  },
  /** An address speaks this format when its model list answers in the format's shape, or refuses in the format's way of asking for a key. */
  async probe(target: ProbeTarget): Promise<ProbeHit | null> {
    const base = target.url.toString().replace(/\/+$/, '').replace(/\/(chat\/completions|models)$/, '');
    let res: Response;
    try {
      res = await fetch(openAiEndpoints(base).models, { headers: { accept: 'application/json', ...(target.key ? { authorization: `Bearer ${target.key}` } : {}) }, redirect: 'error', signal: AbortSignal.timeout(target.timeoutMs) });
    } catch {
      return null;
    }
    let data: any = null;
    try {
      data = JSON.parse((await res.text()).slice(0, 500_000));
    } catch {
      return null;
    }
    if (res.ok && Array.isArray(data?.data) && (data.object === 'list' || data.data.every((m: any) => typeof m?.id === 'string'))) {
      const ids: string[] = data.data.map((m: any) => m?.id).filter((x: unknown) => typeof x === 'string');
      return { route: 'openai', confidence: 'sure', config: { baseUrl: base, model: ids.length === 1 ? ids[0] : '' } };
    }
    if ((res.status === 401 || res.status === 403) && data?.error && typeof (data.error.message ?? data.error) === 'string') return { route: 'openai', confidence: 'likely', config: { baseUrl: base, model: '' }, needs: 'key' };
    return null;
  },
};
