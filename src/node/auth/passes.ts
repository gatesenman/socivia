import crypto from 'node:crypto';
import type { DB } from '../db.js';
import { newId, sha256 } from '../ids.js';
import { nowIso } from '../config.js';
import { DOMAINS, SENSITIVE_DOMAINS, type Domain } from '../vault/format.js';
import type { Audit } from './audit.js';

export type HolderType = 'partner' | 'tool' | 'workflow';

/**
 * A pass says what one AI partner, outside tool or workflow may do with the owner's memories:
 * which domains it may read, whether it may suggest new memories, and until when.
 * The owner can change or revoke it at any time.
 */
export interface Pass {
  id: string;
  holder_type: HolderType;
  holder_id: string;
  holder_name: string;
  domains: Domain[];
  can_propose: boolean;
  has_token: boolean;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  active: boolean;
}

export const DEFAULT_DOMAINS: Domain[] = DOMAINS.filter((d) => !SENSITIVE_DOMAINS.includes(d));

function rowToPass(r: any): Pass {
  const expired = r.expires_at ? new Date(r.expires_at).getTime() <= Date.now() : false;
  return {
    id: r.id,
    holder_type: r.holder_type,
    holder_id: r.holder_id,
    holder_name: r.holder_name,
    domains: JSON.parse(r.domains),
    can_propose: !!r.can_propose,
    has_token: !!r.token_hash,
    created_at: r.created_at,
    expires_at: r.expires_at,
    revoked_at: r.revoked_at,
    active: !r.revoked_at && !expired,
  };
}

function cleanDomains(domains: readonly string[]): Domain[] {
  return DOMAINS.filter((d) => domains.includes(d));
}

export class Passes {
  constructor(private readonly db: DB, private readonly audit: Audit) {}

  list(): Pass[] {
    return (this.db.prepare('SELECT * FROM passes ORDER BY created_at DESC, id DESC').all() as any[]).map(rowToPass);
  }

  get(id: string): Pass | null {
    const r = this.db.prepare('SELECT * FROM passes WHERE id = ?').get(id);
    return r ? rowToPass(r) : null;
  }

  /** The pass currently in force for a holder, or null if it has none (never issued, expired or revoked). */
  active(holderType: HolderType, holderId: string): Pass | null {
    const rows = this.db.prepare('SELECT * FROM passes WHERE holder_type = ? AND holder_id = ? ORDER BY created_at DESC, id DESC').all(holderType, holderId) as any[];
    return rows.map(rowToPass).find((p) => p.active) ?? null;
  }

  /**
   * Built-in holders (AI partners the owner configured, built-in workflows) get a default pass
   * the first time they are used: everyday domains only, sensitive domains locked.
   * If the owner has revoked the holder's pass, nothing is re-issued automatically.
   */
  ensureDefault(holderType: HolderType, holderId: string, holderName: string): Pass | null {
    const any = this.db.prepare('SELECT 1 FROM passes WHERE holder_type = ? AND holder_id = ? LIMIT 1').get(holderType, holderId);
    if (!any) {
      this.issue({ holder_type: holderType, holder_id: holderId, holder_name: holderName, domains: DEFAULT_DOMAINS, can_propose: holderType === 'partner', by: 'system' });
    }
    return this.active(holderType, holderId);
  }

  issue(input: { holder_type: HolderType; holder_id?: string; holder_name: string; domains: readonly string[]; can_propose?: boolean; expires_at?: string | null; with_token?: boolean; by?: string }): { pass: Pass; token: string | null } {
    const id = newId('pass');
    const token = input.with_token ? `hn_${crypto.randomBytes(24).toString('base64url')}` : null;
    const domains = cleanDomains(input.domains);
    this.db
      .prepare('INSERT INTO passes(id, holder_type, holder_id, holder_name, domains, can_propose, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, input.holder_type, input.holder_id ?? id, input.holder_name.slice(0, 200), JSON.stringify(domains), input.can_propose ? 1 : 0, token ? sha256(token) : null, nowIso(), input.expires_at ?? null);
    this.audit.log({ actor: input.by ?? 'owner', action: 'pass.issue', target: id, detail: { holder: `${input.holder_type}:${input.holder_id ?? id}`, name: input.holder_name, domains, can_propose: !!input.can_propose, expires_at: input.expires_at ?? null } });
    return { pass: this.get(id)!, token };
  }

  update(id: string, patch: { domains?: readonly string[]; can_propose?: boolean; expires_at?: string | null; holder_name?: string }): Pass | null {
    const current = this.get(id);
    if (!current) return null;
    const domains = patch.domains ? cleanDomains(patch.domains) : current.domains;
    const canPropose = patch.can_propose ?? current.can_propose;
    const expires = patch.expires_at === undefined ? current.expires_at : patch.expires_at;
    const name = patch.holder_name?.slice(0, 200) ?? current.holder_name;
    this.db.prepare('UPDATE passes SET domains = ?, can_propose = ?, expires_at = ?, holder_name = ? WHERE id = ?').run(JSON.stringify(domains), canPropose ? 1 : 0, expires, name, id);
    this.audit.log({ actor: 'owner', action: 'pass.update', target: id, detail: { domains, can_propose: canPropose, expires_at: expires } });
    return this.get(id);
  }

  revoke(id: string): Pass | null {
    const current = this.get(id);
    if (!current) return null;
    if (!current.revoked_at) {
      this.db.prepare('UPDATE passes SET revoked_at = ? WHERE id = ?').run(nowIso(), id);
      this.audit.log({ actor: 'owner', action: 'pass.revoke', target: id, detail: { holder: `${current.holder_type}:${current.holder_id}` } });
    }
    return this.get(id);
  }

  /** Looks up the pass for a bearer token. Returns null for unknown, expired or revoked tokens. */
  findByToken(token: string): Pass | null {
    if (!token) return null;
    const r = this.db.prepare('SELECT * FROM passes WHERE token_hash = ?').get(sha256(token));
    if (!r) return null;
    const pass = rowToPass(r);
    return pass.active ? pass : null;
  }
}
