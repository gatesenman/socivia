import { tokenize } from './tokenize.js';

/** Turns text into vectors for "find by meaning" search. */
export interface Embedder {
  /** Stable id; when it changes the vector index is rebuilt. */
  readonly id: string;
  readonly dim: number;
  /** Largest cosine distance that still counts as related. */
  readonly maxDistance: number;
  embed(texts: string[]): Promise<Float32Array[]>;
}

function fnv1a(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Built-in vector that needs no model and no network: hashed words, word pairs and character
 * n-grams. It catches shared and similar wording in any language. It is not a real semantic
 * model; for that, switch to an embedding model in Settings (an adapter in the interop layer supplies it).
 */
export class LocalHashEmbedder implements Embedder {
  readonly id = 'local-hash-v1';
  readonly dim = 256;
  readonly maxDistance = 0.8;

  embedOne(text: string): Float32Array {
    const v = new Float32Array(this.dim);
    const add = (feature: string, weight: number) => {
      const h = fnv1a(feature);
      const idx = h % this.dim;
      const sign = (h >>> 16) & 1 ? 1 : -1;
      v[idx] += sign * weight;
    };
    const t = tokenize(text);
    for (let i = 0; i < t.words.length; i++) {
      const w = t.words[i];
      add('w:' + w, 1);
      if (i + 1 < t.words.length) add('ww:' + w + ' ' + t.words[i + 1], 0.5);
      if (w.length > 4) {
        const padded = `^${w}$`;
        for (let j = 0; j + 3 <= padded.length; j++) add('g:' + padded.slice(j, j + 3), 0.3);
      }
    }
    for (const u of t.cjkUni) add('c:' + u, 0.5);
    for (const b of t.cjkBi) add('cc:' + b, 1);
    let norm = 0;
    for (let i = 0; i < v.length; i++) norm += v[i] * v[i];
    norm = Math.sqrt(norm);
    if (norm > 0) for (let i = 0; i < v.length; i++) v[i] /= norm;
    else v[0] = 1;
    return v;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((t) => this.embedOne(t));
  }
}
