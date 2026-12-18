import { type ChatRequest, type ChatResult, type ModelInfo, type ModelProvider, type ProviderDeps, ProviderError } from '../../model.js';
import { httpJson } from '../../net.js';

const DEFAULT_BASE = 'https://api.openai.com';

/** GPT, through OpenAI's Chat Completions API and the owner's own API key. Also fits OpenAI-compatible endpoints. */
export class OpenAIProvider implements ModelProvider {
  readonly id = 'openai';
  readonly label = 'GPT';
  readonly runsLocally = false;

  constructor(private readonly deps: ProviderDeps) {}

  configured(): boolean {
    return !!this.deps.getKey();
  }

  currentModel(): string {
    return this.deps.getSettings().model || '';
  }

  private headers(): Record<string, string> {
    const key = this.deps.getKey();
    if (!key) throw new ProviderError('GPT: no API key set. Add one in Settings.', 'not_configured');
    return { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  }

  private base(): string {
    return (this.deps.getSettings().baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  }

  async listModels(): Promise<ModelInfo[]> {
    const data = await httpJson(`${this.base()}/v1/models`, { headers: this.headers(), timeoutMs: 30_000 }, 'GPT');
    const ids: string[] = (data?.data ?? []).map((m: any) => m.id).filter((x: unknown) => typeof x === 'string');
    return ids.sort().map((id) => ({ id }));
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    const model = req.model || this.currentModel();
    if (!model) throw new ProviderError('GPT: choose a model in Settings first.', 'not_configured');
    const data = await httpJson(
      `${this.base()}/v1/chat/completions`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({
          model,
          messages: [{ role: 'system', content: req.system }, ...req.messages.map((m) => ({ role: m.role, content: m.content }))],
          ...(req.maxTokens ? { max_completion_tokens: req.maxTokens } : {}),
        }),
      },
      'GPT',
    );
    const choice = data?.choices?.[0];
    if (choice?.message?.refusal) throw new ProviderError('GPT declined this request.', 'refused');
    const text = typeof choice?.message?.content === 'string' ? choice.message.content : '';
    return { text, model: data?.model ?? model, tokensIn: data?.usage?.prompt_tokens ?? 0, tokensOut: data?.usage?.completion_tokens ?? 0 };
  }
}
