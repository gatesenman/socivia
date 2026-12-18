import type { Embedder } from '../../../vault/embed.js';

/** Real semantic vectors from an embedding model running in Ollama on this computer. */
export class OllamaEmbedder implements Embedder {
  readonly id: string;
  readonly maxDistance = 0.55;
  constructor(private readonly baseUrl: string, private readonly model: string, readonly dim: number) {
    this.id = `ollama:${model}:${dim}`;
  }

  static async probe(baseUrl: string, model: string): Promise<OllamaEmbedder> {
    const vecs = await OllamaEmbedder.call(baseUrl, model, ['dimension probe']);
    return new OllamaEmbedder(baseUrl, model, vecs[0].length);
  }

  private static async call(baseUrl: string, model: string, input: string[]): Promise<number[][]> {
    const res = await fetch(new URL('/api/embed', baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, input }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(`Ollama embed failed: ${res.status} ${await res.text().catch(() => '')}`.slice(0, 300));
    const data = (await res.json()) as { embeddings?: number[][] };
    if (!data.embeddings || data.embeddings.length !== input.length) throw new Error('Ollama embed returned an unexpected result.');
    return data.embeddings;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += 32) {
      const batch = await OllamaEmbedder.call(this.baseUrl, this.model, texts.slice(i, i + 32));
      for (const e of batch) {
        if (e.length !== this.dim) throw new Error('Embedding size changed; rebuild the index in Settings.');
        out.push(Float32Array.from(e));
      }
    }
    return out;
  }
}
