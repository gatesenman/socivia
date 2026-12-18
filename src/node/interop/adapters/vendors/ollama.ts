import { type ChatRequest, type ChatResult, type ModelInfo, type ModelProvider, type ProviderDeps, ProviderError } from '../../model.js';
import { httpJson } from '../../net.js';

export const OLLAMA_DEFAULT_BASE = 'http://127.0.0.1:11434';

/** An open model running on this computer through Ollama. Nothing leaves the machine. */
export class OllamaProvider implements ModelProvider {
  readonly id = 'ollama';
  readonly label = 'Local model (Ollama)';
  readonly runsLocally = true;

  constructor(private readonly deps: ProviderDeps) {}

  configured(): boolean {
    const s = this.deps.getSettings();
    return !!s.enabled && !!s.model;
  }

  currentModel(): string {
    return this.deps.getSettings().model || '';
  }

  private base(): string {
    return (this.deps.getSettings().baseUrl || OLLAMA_DEFAULT_BASE).replace(/\/+$/, '');
  }

  async listModels(): Promise<ModelInfo[]> {
    const data = await httpJson(`${this.base()}/api/tags`, { timeoutMs: 10_000 }, 'Ollama');
    return (data?.models ?? []).map((m: any) => ({ id: m.name ?? m.model })).filter((m: ModelInfo) => !!m.id);
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    const model = req.model || this.currentModel();
    if (!model) throw new ProviderError('Local model: choose a model in Settings first.', 'not_configured');
    const data = await httpJson(
      `${this.base()}/api/chat`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          stream: false,
          messages: [{ role: 'system', content: req.system }, ...req.messages.map((m) => ({ role: m.role, content: m.content }))],
          ...(req.maxTokens ? { options: { num_predict: req.maxTokens } } : {}),
        }),
        timeoutMs: 600_000,
      },
      'Ollama',
    );
    return { text: data?.message?.content ?? '', model: data?.model ?? model, tokensIn: data?.prompt_eval_count ?? 0, tokensOut: data?.eval_count ?? 0 };
  }
}
