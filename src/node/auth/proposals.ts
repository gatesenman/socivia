import { z } from 'zod';
import type { DB } from '../db.js';
import { newId } from '../ids.js';
import { nowIso } from '../config.js';
import { DOMAINS, VISIBILITIES, type Domain, type Memory, type Visibility } from '../vault/format.js';
import type { Vault } from '../vault/vault.js';
import type { Audit } from './audit.js';

export interface Proposal {
  id: string;
  content: string;
  domain: Domain;
  confidence: number;
  visibility: Visibility;
  tags: string[];
  source_type: 'proposal' | 'mcp' | 'import' | 'workflow' | 'channel';
  source_ref: string | null;
  source_partner: string | null;
  status: 'pending' | 'approved' | 'rejected';
  created_at: string;
  decided_at: string | null;
  memory_id: string | null;
}

export const ProposalInputSchema = z.object({
  content: z.string().trim().min(1).max(20000),
  domain: z.enum(DOMAINS).default('other'),
  confidence: z.number().min(0).max(1).default(0.8),
  visibility: z.enum(VISIBILITIES).default('partners'),
  tags: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
  source_type: z.enum(['proposal', 'mcp', 'import', 'workflow', 'channel']).default('proposal'),
  source_ref: z.string().max(500).nullish(),
  source_partner: z.string().max(200).nullish(),
});
export type ProposalInput = z.input<typeof ProposalInputSchema>;

function rowToProposal(r: any): Proposal {
  return { ...r, tags: JSON.parse(r.tags) };
}

/**
 * Memory proposals. Nothing an AI partner, an outside tool or an import suggests is written to
 * the vault until the owner approves it here.
 */
export class Proposals {
  constructor(private readonly db: DB, private readonly vault: Vault, private readonly audit: Audit) {}

  create(input: ProposalInput, actor: string): Proposal {
    const p = ProposalInputSchema.parse(input);
    // The same pending suggestion is not queued twice.
    const dup = this.db.prepare(`SELECT * FROM proposals WHERE status = 'pending' AND content = ?`).get(p.content);
    if (dup) return rowToProposal(dup);
    const id = newId('prop');
    this.db
      .prepare('INSERT INTO proposals(id, content, domain, confidence, visibility, tags, source_type, source_ref, source_partner, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, p.content, p.domain, p.confidence, p.visibility, JSON.stringify(p.tags), p.source_type, p.source_ref ?? null, p.source_partner ?? null, 'pending', nowIso());
    this.audit.log({ actor, action: 'memory.propose', target: id, domain: p.domain });
    return this.get(id)!;
  }

  get(id: string): Proposal | null {
    const r = this.db.prepare('SELECT * FROM proposals WHERE id = ?').get(id);
    return r ? rowToProposal(r) : null;
  }

  list(status: Proposal['status'] | 'all' = 'pending', limit = 200): Proposal[] {
    const rows = status === 'all'
      ? this.db.prepare('SELECT * FROM proposals ORDER BY created_at DESC, id DESC LIMIT ?').all(limit)
      : this.db.prepare('SELECT * FROM proposals WHERE status = ? ORDER BY created_at DESC, id DESC LIMIT ?').all(status, limit);
    return (rows as any[]).map(rowToProposal);
  }

  pendingCount(): number {
    return (this.db.prepare(`SELECT count(*) AS n FROM proposals WHERE status = 'pending'`).get() as { n: number }).n;
  }

  /** The owner says yes (optionally after editing). Only now is the memory written. */
  async approve(id: string, edits: { content?: string; domain?: Domain; visibility?: Visibility; tags?: string[] } = {}): Promise<{ proposal: Proposal; memory: Memory } | null> {
    const p = this.get(id);
    if (!p || p.status !== 'pending') return null;
    const memory = await this.vault.create({
      content: edits.content ?? p.content,
      domain: edits.domain ?? p.domain,
      confidence: p.confidence,
      visibility: edits.visibility ?? p.visibility,
      tags: edits.tags ?? p.tags,
      source: { type: p.source_type, ...(p.source_ref ? { ref: p.source_ref } : {}), ...(p.source_partner ? { partner: p.source_partner } : {}) },
    });
    this.db.prepare(`UPDATE proposals SET status = 'approved', decided_at = ?, memory_id = ? WHERE id = ?`).run(nowIso(), memory.id, id);
    this.audit.log({ actor: 'owner', action: 'memory.write', target: memory.id, domain: memory.domain, detail: { via: 'proposal', proposal: id, suggested_by: p.source_partner } });
    return { proposal: this.get(id)!, memory };
  }

  reject(id: string): Proposal | null {
    const p = this.get(id);
    if (!p || p.status !== 'pending') return null;
    this.db.prepare(`UPDATE proposals SET status = 'rejected', decided_at = ? WHERE id = ?`).run(nowIso(), id);
    this.audit.log({ actor: 'owner', action: 'memory.proposal_rejected', target: id, domain: p.domain });
    return this.get(id);
  }

  /** Share of decided proposals that were approved (a product metric from the plan). */
  acceptanceRate(): { approved: number; rejected: number; rate: number | null } {
    const rows = this.db.prepare(`SELECT status, count(*) AS n FROM proposals WHERE status != 'pending' GROUP BY status`).all() as { status: string; n: number }[];
    const approved = rows.find((r) => r.status === 'approved')?.n ?? 0;
    const rejected = rows.find((r) => r.status === 'rejected')?.n ?? 0;
    return { approved, rejected, rate: approved + rejected ? approved / (approved + rejected) : null };
  }
}
