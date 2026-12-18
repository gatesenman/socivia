import type { DB } from '../db.js';
import { getSetting, setSetting } from '../db.js';
import type { SecretStore } from '../secrets.js';
import type { Audit } from '../auth/audit.js';
import type { Passes } from '../auth/passes.js';
import type { ModelRouter } from '../models/router.js';
import { type ChatRequest, type ModelProvider, ProviderError } from './model.js';
import { type Adapter, type AdapterContext, type AdapterSpec, type Peer, specOf } from './adapter.js';
import { fillParams, openMarks } from './recipes.js';
import { isLoopbackHost } from './net.js';
import { newId } from '../ids.js';
import { nowIso } from '../config.js';

/** Kept under its old name for the code that stores partners. */
export type CustomPartner = Peer;

const KEY = 'partners.custom';
const secretName = (id: string) => `provider:${id}:key`;

class CustomProvider implements ModelProvider {
  readonly custom = true;
  constructor(private readonly owner: CustomPartners, readonly id: string) {}
  private ctx(): AdapterContext {
    const partner = this.owner.get(this.id);
    if (!partner) throw new ProviderError('This partner was removed.', 'not_configured');
    return { partner, getKey: () => this.owner.keyOf(this.id) };
  }
  get label() {
    return this.owner.get(this.id)?.name ?? this.id;
  }
  get kind() {
    return this.owner.get(this.id)?.kind ?? '';
  }
  get runsLocally() {
    return this.owner.get(this.id)?.local === true;
  }
  /** A person carries the messages: the core composes a hand-off instead of calling chat(). */
  get manual() {
    const p = this.owner.get(this.id);
    return !!p && this.owner.kind(p.kind).manual === true;
  }
  configured() {
    return !!this.owner.get(this.id);
  }
  currentModel() {
    const c = this.ctx();
    return this.owner.kind(c.partner.kind).currentModel?.(c) ?? '';
  }
  async listModels() {
    const c = this.ctx();
    return (await this.owner.kind(c.partner.kind).listModels?.(c)) ?? [];
  }
  chat(req: ChatRequest) {
    const c = this.ctx();
    return this.owner.kind(c.partner.kind).chat(c, req);
  }
}

export interface CustomPartnerInput {
  kind: string;
  name: string;
  entry_id?: string | null;
  local?: boolean;
  config: Record<string, unknown>;
  /** Values for the {UPPER_CASE} marks a recipe left in the settings (an agent id, the owner's own address). */
  params?: Record<string, string>;
  key?: string | null;
}

/**
 * Partners the owner adds on the Connect page. Each one becomes an ordinary partner in the model
 * router, so chat, workflows, passes, the audit log and the ledger treat it like any other.
 */
export class CustomPartners {
  private readonly kinds = new Map<string, Adapter>();

  constructor(private readonly db: DB, private readonly secrets: SecretStore, private readonly router: ModelRouter, private readonly passes: Passes, private readonly audit: Audit) {}

  /** Makes one more protocol available. Called once per adapter where the app is put together. */
  register(adapter: Adapter) {
    this.kinds.set(adapter.protocol, adapter);
  }

  adapters(): Adapter[] {
    return [...this.kinds.values()];
  }

  /** What the Connect page needs to draw each adapter's form. */
  specs(): AdapterSpec[] {
    return this.adapters().map(specOf);
  }

  kind(name: string): Adapter {
    const k = this.kinds.get(name);
    if (!k) throw new ProviderError(`This way of connecting is not available: ${name}`, 'bad_request');
    return k;
  }

  kindNames(): string[] {
    return [...this.kinds.keys()];
  }

  /** Puts every saved partner back into the router. Call once, after the kinds are registered. */
  load() {
    for (const p of this.list()) if (this.kinds.has(p.kind)) this.router.register(new CustomProvider(this, p.id));
  }

  list(): CustomPartner[] {
    return getSetting<CustomPartner[]>(this.db, KEY, []);
  }

  get(id: string): CustomPartner | null {
    return this.list().find((p) => p.id === id) ?? null;
  }

  keyOf(id: string): string | null {
    return this.secrets.get(secretName(id));
  }

  /** What the pages may see: never the key itself. */
  view(p: CustomPartner) {
    return { ...p, has_key: !!this.keyOf(p.id) };
  }

  private checkLocal(kindName: string, config: Record<string, unknown>, local: boolean) {
    if (!local) return;
    const address = this.kind(kindName).address?.(config);
    if (!address) return;
    if (!isLoopbackHost(new URL(address).hostname)) throw new ProviderError('"Runs on this computer" can only be ticked for an address on this computer (127.0.0.1 or localhost).', 'bad_request');
  }

  /** A recipe's open {MARKS} filled with the owner's values, then checked by the adapter. A mark left open is refused here, for every adapter alike. */
  private settle(kindName: string, config: Record<string, unknown>, params: Record<string, string> = {}): Record<string, unknown> {
    const filled = fillParams(config, params);
    const open = openMarks(filled);
    if (open.length) throw new ProviderError(`Fill in ${open.join(', ')} first: the settings still contain {${open[0]}}.`, 'bad_request');
    return this.kind(kindName).validate(filled);
  }

  create(input: CustomPartnerInput): CustomPartner {
    const name = input.name.trim().slice(0, 120);
    if (!name) throw new ProviderError('Give this partner a name.', 'bad_request');
    const config = this.settle(input.kind, input.config ?? {}, input.params ?? {});
    this.checkLocal(input.kind, config, input.local === true);
    const partner: CustomPartner = { id: newId('cp'), kind: input.kind, name, entry_id: input.entry_id ?? null, local: input.local === true, config, created_at: nowIso() };
    setSetting(this.db, KEY, [...this.list(), partner]);
    if (input.key && input.key.trim()) this.secrets.set(secretName(partner.id), input.key.trim());
    this.router.register(new CustomProvider(this, partner.id));
    this.audit.log({ actor: 'owner', action: 'partner.add', target: `partner:${partner.id}`, detail: { name, kind: input.kind, local: partner.local } });
    return partner;
  }

  update(id: string, patch: { name?: string; local?: boolean; config?: Record<string, unknown>; key?: string | null }): CustomPartner {
    const all = this.list();
    const cur = all.find((p) => p.id === id);
    if (!cur) throw new ProviderError('No such partner.', 'bad_request');
    const next: CustomPartner = { ...cur };
    if (typeof patch.name === 'string' && patch.name.trim()) next.name = patch.name.trim().slice(0, 120);
    if (patch.config) next.config = this.settle(cur.kind, { ...cur.config, ...patch.config });
    if (typeof patch.local === 'boolean') next.local = patch.local;
    this.checkLocal(cur.kind, next.config, next.local);
    setSetting(this.db, KEY, all.map((p) => (p.id === id ? next : p)));
    if (patch.key !== undefined) {
      if (patch.key && patch.key.trim()) this.secrets.set(secretName(id), patch.key.trim());
      else this.secrets.delete(secretName(id));
      this.audit.log({ actor: 'owner', action: patch.key ? 'partner.key_set' : 'partner.key_removed', target: `partner:${id}` });
    }
    return next;
  }

  /** Removes the partner, its key and its pass. Old conversations keep their text. */
  remove(id: string) {
    const cur = this.get(id);
    if (!cur) return;
    setSetting(this.db, KEY, this.list().filter((p) => p.id !== id));
    this.secrets.delete(secretName(id));
    this.router.unregister(id);
    const pass = this.passes.active('partner', id);
    if (pass) this.passes.revoke(pass.id);
    this.audit.log({ actor: 'owner', action: 'partner.remove', target: `partner:${id}`, detail: { name: cur.name, kind: cur.kind } });
  }

  /** Sends one tiny message that carries nothing from the vault, to see whether the agent answers. */
  async test(id: string): Promise<{ ok: boolean; text?: string; model?: string; error?: string }> {
    const cur = this.get(id);
    if (cur && this.kind(cur.kind).manual) return { ok: true, text: 'Nothing to test: you carry the messages yourself.', model: 'by hand' };
    try {
      const r = await this.router.chat(id, { system: '', messages: [{ role: 'user', content: 'Connection test. Please reply with the single word: ready' }], maxTokens: 64 });
      return { ok: true, text: r.text.slice(0, 300), model: r.model };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }
}
