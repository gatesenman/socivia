import type { DB } from '../db.js';
import { getMeta, setMeta } from '../db.js';
import { newId } from '../ids.js';
import { nowIso } from '../config.js';
import {
  type Domain,
  type ExportPackage,
  type Memory,
  type MemoryInput,
  type MemoryPatch,
  type Visibility,
  EXPORT_FORMAT,
  EXPORT_VERSION,
  ExportPackageSchema,
  MemoryInputSchema,
  MemoryPatchSchema,
  MemorySchema,
} from './format.js';
import { ftsDocument, ftsQuery } from './tokenize.js';
import type { Embedder } from './embed.js';

interface Row {
  rowid: number;
  id: string;
  content: string;
  domain: string;
  source_type: string;
  source_ref: string | null;
  source_partner: string | null;
  created_at: string;
  updated_at: string;
  confidence: number;
  visibility: string;
  tags: string;
}

function rowToMemory(r: Row): Memory {
  const source: Memory['source'] = { type: r.source_type as Memory['source']['type'] };
  if (r.source_ref) source.ref = r.source_ref;
  if (r.source_partner) source.partner = r.source_partner;
  return {
    id: r.id,
    content: r.content,
    domain: r.domain as Domain,
    source,
    created_at: r.created_at,
    updated_at: r.updated_at,
    confidence: r.confidence,
    visibility: r.visibility as Visibility,
    tags: JSON.parse(r.tags),
  };
}

export interface SearchOptions {
  domains?: readonly Domain[];
  visibilities?: readonly Visibility[];
  limit?: number;
  /** When true, only return memories that are actually related to the query. Default true. */
  relevantOnly?: boolean;
}

export interface SearchHit {
  memory: Memory;
  score: number;
  matched: ('keyword' | 'vector')[];
}

export interface ListOptions {
  domain?: Domain;
  q?: string;
  limit?: number;
  offset?: number;
}

function vecBuffer(v: Float32Array): Buffer {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}

/**
 * The memory vault: every memory the owner keeps, in one encrypted local database.
 * This class is the raw store. AI partners and outside tools never call it directly;
 * they go through the authorization layer (auth/authz.ts).
 */
export class Vault {
  private embedder: Embedder;

  constructor(private readonly db: DB, embedder: Embedder) {
    this.embedder = embedder;
    this.ensureVecTable();
  }

  get embedderId(): string {
    return this.embedder.id;
  }

  private ensureVecTable() {
    const current = getMeta(this.db, 'embedder');
    const exists = this.db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'memories_vec'`).get();
    if (exists && current === this.embedder.id) return;
    this.db.exec('DROP TABLE IF EXISTS memories_vec');
    this.db.exec(`CREATE VIRTUAL TABLE memories_vec USING vec0(embedding float[${this.embedder.dim}] distance_metric=cosine)`);
    setMeta(this.db, 'embedder', this.embedder.id);
  }

  /** Switches the embedder and rebuilds the vector index. */
  async setEmbedder(embedder: Embedder): Promise<{ indexed: number }> {
    this.embedder = embedder;
    this.ensureVecTable();
    return this.reindexVectors();
  }

  /** Embeds every memory that has no vector yet. */
  async reindexVectors(): Promise<{ indexed: number }> {
    const missing = this.db
      .prepare('SELECT m.rowid AS rowid, m.content AS content FROM memories m WHERE m.rowid NOT IN (SELECT rowid FROM memories_vec)')
      .all() as { rowid: number; content: string }[];
    let indexed = 0;
    for (let i = 0; i < missing.length; i += 64) {
      const batch = missing.slice(i, i + 64);
      const vecs = await this.embedder.embed(batch.map((b) => b.content));
      const ins = this.db.prepare('INSERT INTO memories_vec(rowid, embedding) VALUES (?, ?)');
      this.db.transaction(() => {
        batch.forEach((b, j) => ins.run(BigInt(b.rowid), vecBuffer(vecs[j])));
      })();
      indexed += batch.length;
    }
    return { indexed };
  }

  private async tryEmbed(text: string): Promise<Float32Array | null> {
    try {
      return (await this.embedder.embed([text]))[0];
    } catch {
      return null; // keyword search still works; reindexVectors() fills the gap later
    }
  }

  private insertRow(m: Memory, vec: Float32Array | null) {
    const info = this.db
      .prepare(
        `INSERT INTO memories(id, content, domain, source_type, source_ref, source_partner, created_at, updated_at, confidence, visibility, tags)
         VALUES (@id, @content, @domain, @source_type, @source_ref, @source_partner, @created_at, @updated_at, @confidence, @visibility, @tags)`,
      )
      .run({
        id: m.id,
        content: m.content,
        domain: m.domain,
        source_type: m.source.type,
        source_ref: m.source.ref ?? null,
        source_partner: m.source.partner ?? null,
        created_at: m.created_at,
        updated_at: m.updated_at,
        confidence: m.confidence,
        visibility: m.visibility,
        tags: JSON.stringify(m.tags),
      });
    const rowid = BigInt(info.lastInsertRowid);
    this.db.prepare('INSERT INTO memories_fts(rowid, tokens) VALUES (?, ?)').run(rowid, ftsDocument(m.content + ' ' + m.tags.join(' ')));
    if (vec) this.db.prepare('INSERT INTO memories_vec(rowid, embedding) VALUES (?, ?)').run(rowid, vecBuffer(vec));
  }

  async create(input: MemoryInput): Promise<Memory> {
    const parsed = MemoryInputSchema.parse(input);
    const now = nowIso();
    const memory: Memory = {
      id: newId('mem'),
      content: parsed.content,
      domain: parsed.domain,
      source: parsed.source,
      created_at: now,
      updated_at: now,
      confidence: parsed.confidence,
      visibility: parsed.visibility,
      tags: parsed.tags,
    };
    const vec = await this.tryEmbed(memory.content);
    this.db.transaction(() => this.insertRow(memory, vec))();
    return memory;
  }

  get(id: string): Memory | null {
    const row = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as Row | undefined;
    return row ? rowToMemory(row) : null;
  }

  async update(id: string, patch: MemoryPatch): Promise<Memory | null> {
    const p = MemoryPatchSchema.parse(patch);
    const row = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as Row | undefined;
    if (!row) return null;
    const current = rowToMemory(row);
    const next: Memory = {
      ...current,
      content: p.content ?? current.content,
      domain: p.domain ?? current.domain,
      confidence: p.confidence ?? current.confidence,
      visibility: p.visibility ?? current.visibility,
      tags: p.tags ?? current.tags,
      updated_at: nowIso(),
    };
    const textChanged = next.content !== current.content || JSON.stringify(next.tags) !== JSON.stringify(current.tags);
    const vec = next.content !== current.content ? await this.tryEmbed(next.content) : null;
    this.db.transaction(() => {
      this.db
        .prepare('UPDATE memories SET content = ?, domain = ?, confidence = ?, visibility = ?, tags = ?, updated_at = ? WHERE id = ?')
        .run(next.content, next.domain, next.confidence, next.visibility, JSON.stringify(next.tags), next.updated_at, id);
      if (textChanged) {
        this.db.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(BigInt(row.rowid));
        this.db.prepare('INSERT INTO memories_fts(rowid, tokens) VALUES (?, ?)').run(BigInt(row.rowid), ftsDocument(next.content + ' ' + next.tags.join(' ')));
      }
      if (next.content !== current.content) {
        this.db.prepare('DELETE FROM memories_vec WHERE rowid = ?').run(BigInt(row.rowid));
        if (vec) this.db.prepare('INSERT INTO memories_vec(rowid, embedding) VALUES (?, ?)').run(BigInt(row.rowid), vecBuffer(vec));
      }
    })();
    return next;
  }

  /** Deletes a memory for good. Nothing is kept. */
  delete(id: string): Memory | null {
    const row = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as Row | undefined;
    if (!row) return null;
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(BigInt(row.rowid));
      this.db.prepare('DELETE FROM memories_vec WHERE rowid = ?').run(BigInt(row.rowid));
      this.db.prepare('DELETE FROM memories WHERE rowid = ?').run(row.rowid);
    })();
    return rowToMemory(row);
  }

  count(domain?: Domain): number {
    const row = domain
      ? (this.db.prepare('SELECT count(*) AS n FROM memories WHERE domain = ?').get(domain) as { n: number })
      : (this.db.prepare('SELECT count(*) AS n FROM memories').get() as { n: number });
    return row.n;
  }

  countsByDomain(): Record<string, number> {
    const rows = this.db.prepare('SELECT domain, count(*) AS n FROM memories GROUP BY domain').all() as { domain: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.domain, r.n]));
  }

  /** Owner's listing: newest first, optional domain filter and keyword filter. */
  list(opts: ListOptions = {}): { items: Memory[]; total: number } {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
    const offset = Math.max(opts.offset ?? 0, 0);
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.domain) {
      where.push('m.domain = ?');
      params.push(opts.domain);
    }
    const q = opts.q?.trim() ? ftsQuery(opts.q) : null;
    if (opts.q?.trim() && !q) return { items: [], total: 0 };
    if (q) {
      where.push('m.rowid IN (SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?)');
      params.push(q);
    }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (this.db.prepare(`SELECT count(*) AS n FROM memories m ${w}`).get(...params) as { n: number }).n;
    const rows = this.db.prepare(`SELECT m.* FROM memories m ${w} ORDER BY m.updated_at DESC, m.rowid DESC LIMIT ? OFFSET ?`).all(...params, limit, offset) as Row[];
    return { items: rows.map(rowToMemory), total };
  }

  /**
   * Finds the memories most related to a piece of text, by keywords and by meaning together.
   * Used for minimal disclosure: only what this returns is shown to a model.
   */
  async search(query: string, opts: SearchOptions = {}): Promise<SearchHit[]> {
    const limit = Math.min(Math.max(opts.limit ?? 6, 1), 50);
    const pool = Math.max(limit * 8, 60);
    const relevantOnly = opts.relevantOnly ?? true;
    const scores = new Map<number, { score: number; matched: Set<'keyword' | 'vector'> }>();
    const bump = (rowid: number, rank: number, kind: 'keyword' | 'vector') => {
      const e = scores.get(rowid) ?? { score: 0, matched: new Set() };
      e.score += 1 / (60 + rank);
      e.matched.add(kind);
      scores.set(rowid, e);
    };

    const fq = ftsQuery(query);
    if (fq) {
      const rows = this.db.prepare('SELECT rowid FROM memories_fts WHERE memories_fts MATCH ? ORDER BY bm25(memories_fts) LIMIT ?').all(fq, pool) as { rowid: number }[];
      rows.forEach((r, i) => bump(r.rowid, i, 'keyword'));
    }

    const qv = query.trim() ? await this.tryEmbed(query) : null;
    if (qv) {
      const rows = this.db
        .prepare('SELECT rowid, distance FROM memories_vec WHERE embedding MATCH ? AND k = ? ORDER BY distance')
        .all(vecBuffer(qv), pool) as { rowid: number; distance: number }[];
      rows.forEach((r, i) => {
        if (!relevantOnly || r.distance <= this.embedder.maxDistance) bump(r.rowid, i, 'vector');
      });
    }

    if (scores.size === 0) return [];
    const ids = [...scores.keys()];
    const rows = this.db.prepare(`SELECT * FROM memories WHERE rowid IN (${ids.map(() => '?').join(',')})`).all(...ids) as Row[];
    const domains = opts.domains ? new Set<string>(opts.domains) : null;
    const vis = opts.visibilities ? new Set<string>(opts.visibilities) : null;
    return rows
      .filter((r) => (!domains || domains.has(r.domain)) && (!vis || vis.has(r.visibility)))
      .map((r) => {
        const s = scores.get(r.rowid)!;
        return { memory: rowToMemory(r), score: s.score * (0.5 + 0.5 * r.confidence), matched: [...s.matched] };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  /** The whole vault as one open JSON package. */
  exportAll(): ExportPackage {
    const rows = this.db.prepare('SELECT * FROM memories ORDER BY rowid').all() as Row[];
    return { format: EXPORT_FORMAT, version: EXPORT_VERSION, exported_at: nowIso(), count: rows.length, memories: rows.map(rowToMemory) };
  }

  /**
   * Restores memories from an export package. Memories whose id already exists are skipped
   * (or overwritten when overwrite is true), so importing the same file twice changes nothing.
   */
  async importPackage(pkg: unknown, opts: { overwrite?: boolean } = {}): Promise<{ imported: number; skipped: number; overwritten: number }> {
    const parsed = ExportPackageSchema.parse(pkg);
    let imported = 0;
    let skipped = 0;
    let overwritten = 0;
    for (let i = 0; i < parsed.memories.length; i += 64) {
      const batch = parsed.memories.slice(i, i + 64).map((m) => MemorySchema.parse(m));
      let vecs: (Float32Array | null)[];
      try {
        vecs = await this.embedder.embed(batch.map((m) => m.content));
      } catch {
        vecs = batch.map(() => null);
      }
      this.db.transaction(() => {
        batch.forEach((m, j) => {
          const existing = this.db.prepare('SELECT rowid FROM memories WHERE id = ?').get(m.id) as { rowid: number } | undefined;
          if (existing) {
            if (!opts.overwrite) {
              skipped++;
              return;
            }
            this.db.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(BigInt(existing.rowid));
            this.db.prepare('DELETE FROM memories_vec WHERE rowid = ?').run(BigInt(existing.rowid));
            this.db.prepare('DELETE FROM memories WHERE rowid = ?').run(existing.rowid);
            overwritten++;
          } else {
            imported++;
          }
          this.insertRow(m, vecs[j]);
        });
      })();
    }
    return { imported, skipped, overwritten };
  }

  /** Deletes every memory. Used by "erase everything" in Settings. */
  deleteAll(): number {
    const n = this.count();
    this.db.transaction(() => {
      this.db.exec('DELETE FROM memories_fts');
      this.db.exec('DELETE FROM memories_vec');
      this.db.exec('DELETE FROM memories');
    })();
    return n;
  }
}
