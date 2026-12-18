import type { Vault, SearchHit } from '../vault/vault.js';
import type { Memory, Visibility } from '../vault/format.js';
import type { Audit } from './audit.js';
import type { Pass, Passes } from './passes.js';
import type { Proposals, Proposal, ProposalInput } from './proposals.js';

export class AccessDenied extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccessDenied';
  }
}

/**
 * The authorization layer. Every read of the vault by an AI partner, an outside tool or a
 * workflow passes through here, is limited by that holder's pass, and is written to the log.
 */
export class Authz {
  constructor(private readonly vault: Vault, private readonly passes: Passes, private readonly proposals: Proposals, private readonly audit: Audit) {}

  private actor(pass: Pass): string {
    return `${pass.holder_type}:${pass.holder_id}`;
  }

  /** Re-reads the pass so that a revocation takes effect at once, even for a session in progress. */
  private fresh(pass: Pass): Pass {
    const current = this.passes.get(pass.id);
    if (!current || !current.active) throw new AccessDenied('This pass has been revoked or has expired.');
    return current;
  }

  private visibilities(runsLocally: boolean): Visibility[] {
    return runsLocally ? ['local', 'partners'] : ['partners'];
  }

  /**
   * Minimal disclosure: returns only the few memories related to the task at hand, only from
   * domains the pass covers, and never memories marked private.
   */
  async recall(pass: Pass, query: string, opts: { limit?: number; runsLocally?: boolean; purpose?: string } = {}): Promise<SearchHit[]> {
    const p = this.fresh(pass);
    if (p.domains.length === 0) return [];
    const hits = await this.vault.search(query, { domains: p.domains, visibilities: this.visibilities(!!opts.runsLocally), limit: opts.limit ?? 6 });
    if (hits.length > 0) {
      this.audit.log({ actor: this.actor(p), action: 'memory.read', detail: { memory_ids: hits.map((h) => h.memory.id), domains: [...new Set(hits.map((h) => h.memory.domain))], purpose: opts.purpose ?? 'recall', pass: p.id } });
    }
    return hits;
  }

  /** Reads one memory by id, if the pass allows it. */
  read(pass: Pass, memoryId: string, opts: { runsLocally?: boolean } = {}): Memory | null {
    const p = this.fresh(pass);
    const m = this.vault.get(memoryId);
    if (!m) return null;
    if (!p.domains.includes(m.domain) || !this.visibilities(!!opts.runsLocally).includes(m.visibility)) {
      this.audit.log({ actor: this.actor(p), action: 'memory.read_denied', target: memoryId, domain: m.domain, detail: { pass: p.id } });
      throw new AccessDenied('This pass does not cover that memory.');
    }
    this.audit.log({ actor: this.actor(p), action: 'memory.read', target: memoryId, domain: m.domain, detail: { memory_ids: [memoryId], purpose: 'read', pass: p.id } });
    return m;
  }

  /** A holder may only suggest. The owner decides. */
  propose(pass: Pass, input: ProposalInput): Proposal {
    const p = this.fresh(pass);
    if (!p.can_propose) throw new AccessDenied('This pass may not suggest memories.');
    return this.proposals.create({ ...input, source_partner: input.source_partner ?? p.holder_name }, this.actor(p));
  }
}
