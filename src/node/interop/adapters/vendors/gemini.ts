import { type ChatRequest, type ChatResult, type ModelInfo, type ModelProvider, type ProviderDeps, ProviderError } from '../../model.js';
import { httpJson } from '../../net.js';

const DEFAULT_BASE = 'https://generativelanguage.googleapis.com';

/** Gemini, through Google's Generative Language API and the owner's own API key. */
export class GeminiProvider implements ModelProvider {
  readonly id = 'gemini';
  readonly label = 'Gemini';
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
    if (!key) throw new ProviderError('Gemini: no API key set. Add one in Settings.', 'not_configured');
    return { 'x-goog-api-key': key, 'content-type': 'application/json' };
  }

  private base(): string {
    return (this.deps.getSettings().baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  }

  async listModels(): Promise<ModelInfo[]> {
    const out: ModelInfo[] = [];
    let pageToken = '';
    for (let page = 0; page < 10; page++) {
      const url = new URL(`${this.base()}/v1beta/models`);
      url.searchParams.set('pageSize', '200');
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      const data = await httpJson(url, { headers: this.headers(), timeoutMs: 30_000 }, 'Gemini');
      for (const m of data?.models ?? []) {
        if (Array.isArray(m.supportedGenerationMethods) && !m.supportedGenerationMethods.includes('generateContent')) continue;
        const id = String(m.name ?? '').replace(/^models\//, '');
        if (id) out.push({ id, label: m.displayName });
      }
      pageToken = data?.nextPageToken ?? '';
      if (!pageToken) break;
    }
    return out;
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    const model = req.model || this.currentModel();
    if (!model) throw new ProviderError('Gemini: choose a model in Settings first.', 'not_configured');
    const data = await httpJson(
      `${this.base()}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: req.system }] },
          contents: req.messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
          ...(req.maxTokens ? { generationConfig: { maxOutputTokens: req.maxTokens } } : {}),
        }),
      },
      'Gemini',
    );
    const cand = data?.candidates?.[0];
    if (!cand && data?.promptFeedback?.blockReason) throw new ProviderError(`Gemini declined this request (${data.promptFeedback.blockReason}).`, 'refused');
    const text = (cand?.content?.parts ?? []).map((p: any) => (typeof p.text === 'string' && !p.thought ? p.text : '')).join('');
    const u = data?.usageMetadata ?? {};
    return { text, model: data?.modelVersion ?? model, tokensIn: u.promptTokenCount ?? 0, tokensOut: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0) };
  }
}
