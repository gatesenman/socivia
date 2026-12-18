import Anthropic from '@anthropic-ai/sdk';
import { type ChatRequest, type ChatResult, type ModelInfo, type ModelProvider, type ProviderDeps, ProviderError } from '../../model.js';

export const ANTHROPIC_DEFAULT_MODEL = 'claude-opus-5-5';

/** Models that accept the server-side refusal fallback (see Anthropic's refusals-and-fallback guide). */
const FALLBACK_MODELS = new Set(['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5']);

/** Claude, through the official Anthropic SDK and the owner's own API key. */
export class AnthropicProvider implements ModelProvider {
  readonly id = 'anthropic';
  readonly label = 'Claude';
  readonly runsLocally = false;

  constructor(private readonly deps: ProviderDeps) {}

  configured(): boolean {
    return !!this.deps.getKey();
  }

  currentModel(): string {
    return this.deps.getSettings().model || ANTHROPIC_DEFAULT_MODEL;
  }

  private client(): Anthropic {
    const apiKey = this.deps.getKey();
    if (!apiKey) throw new ProviderError('Claude: no API key set. Add one in Settings.', 'not_configured');
    // The address comes from Settings or is the vendor's own; it is never taken from the environment.
    const baseURL = this.deps.getSettings().baseUrl || 'https://api.anthropic.com';
    return new Anthropic({ apiKey, authToken: null, baseURL });
  }

  private wrap(e: unknown): never {
    if (e instanceof ProviderError) throw e;
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) throw new ProviderError(`Claude: the API key was not accepted (${e.message}).`, 'auth');
    if (e instanceof Anthropic.RateLimitError) throw new ProviderError(`Claude: rate limited, try again shortly (${e.message}).`, 'rate_limit');
    if (e instanceof Anthropic.BadRequestError || e instanceof Anthropic.NotFoundError) throw new ProviderError(`Claude: ${e.message}`, 'bad_request');
    if (e instanceof Anthropic.APIConnectionError) throw new ProviderError('Claude: could not connect.', 'network');
    if (e instanceof Anthropic.APIError) throw new ProviderError(`Claude ${e.status ?? ''}: ${e.message}`, 'server');
    throw e;
  }

  async listModels(): Promise<ModelInfo[]> {
    try {
      const out: ModelInfo[] = [];
      for await (const m of this.client().models.list()) out.push({ id: m.id, label: m.display_name });
      return out;
    } catch (e) {
      this.wrap(e);
    }
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    const model = req.model || this.currentModel();
    const client = this.client();
    try {
      const base = {
        model,
        max_tokens: req.maxTokens ?? 16000,
        system: req.system,
        messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
      };
      // Streaming avoids HTTP timeouts on long answers; finalMessage() gives the complete result.
      const message = FALLBACK_MODELS.has(model)
        ? await client.beta.messages.stream({ ...base, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }).finalMessage()
        : await client.messages.stream(base).finalMessage();
      if (message.stop_reason === 'refusal') {
        throw new ProviderError('Claude declined this request.', 'refused');
      }
      let text = '';
      for (const block of message.content) if (block.type === 'text') text += block.text;
      return {
        text,
        model: message.model,
        tokensIn: (message.usage.input_tokens ?? 0) + (message.usage.cache_read_input_tokens ?? 0) + (message.usage.cache_creation_input_tokens ?? 0),
        tokensOut: message.usage.output_tokens ?? 0,
      };
    } catch (e) {
      this.wrap(e);
    }
  }
}
