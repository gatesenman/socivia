import type { DB } from '../db.js';
import { getSetting, setSetting } from '../db.js';
import type { SecretStore } from '../secrets.js';
import { DemoProvider } from './demo.js';
import { type ChatRequest, type ChatResult, type ModelProvider, type ProviderDeps, type ProviderSettings, ProviderError } from '../interop/model.js';

export interface ProviderStatus {
  id: string;
  label: string;
  runsLocally: boolean;
  configured: boolean;
  model: string;
  baseUrl: string;
  enabled: boolean;
  hasKey: boolean;
  needsKey: boolean;
  /** True for a partner the owner added on the Connect page. */
  custom: boolean;
  /** For those, which route it uses. */
  kind: string;
  /** True when nothing is sent by this app: the owner carries each message over by hand. */
  manual: boolean;
}

/** How demanding a job is; used by automatic model choice. */
export type TaskWeight = 'light' | 'heavy';

/**
 * The model router: one place that knows every AI partner, hands out the right one, and lets
 * partners be switched mid-conversation. Keys come from the secret store, never from the database.
 *
 * The router knows no vendor. Each partner is a ModelProvider that an adapter in the interop
 * layer supplies; the app's composition root registers them here.
 */
export class ModelRouter {
  private readonly providers = new Map<string, ModelProvider>();
  /** The partners that ship with the app, in the order they are tried as the default. */
  private readonly builtins: string[] = [];

  constructor(private readonly db: DB, private readonly secrets: SecretStore) {
    this.register(new DemoProvider());
  }

  /** What a built-in partner's adapter needs: its saved settings and its key, read fresh on every use. */
  depsFor(id: string): ProviderDeps {
    return {
      getSettings: () => this.settingsOf(id),
      getKey: () => this.secrets.get(`provider:${id}:key`),
    };
  }

  register(p: ModelProvider, opts: { builtin?: boolean } = {}) {
    this.providers.set(p.id, p);
    if (opts.builtin && !this.builtins.includes(p.id)) this.builtins.push(p.id);
  }

  unregister(id: string) {
    this.providers.delete(id);
    const at = this.builtins.indexOf(id);
    if (at >= 0) this.builtins.splice(at, 1);
  }

  has(id: string): boolean {
    return this.providers.has(id);
  }

  settingsOf(id: string): ProviderSettings {
    return getSetting<ProviderSettings>(this.db, `provider.${id}`, {});
  }

  updateSettings(id: string, patch: ProviderSettings) {
    if (!this.providers.has(id)) throw new ProviderError(`Unknown partner: ${id}`, 'bad_request');
    const next = { ...this.settingsOf(id), ...patch };
    if (next.baseUrl) {
      const u = new URL(next.baseUrl); // throws on nonsense
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new ProviderError('The address must start with http:// or https://', 'bad_request');
      if (u.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) && !this.providers.get(id)!.runsLocally) throw new ProviderError('For a vendor outside this computer the address must use https.', 'bad_request');
    }
    setSetting(this.db, `provider.${id}`, next);
  }

  setKey(id: string, key: string | null) {
    if (!this.providers.has(id)) throw new ProviderError(`Unknown partner: ${id}`, 'bad_request');
    if (key && key.trim()) this.secrets.set(`provider:${id}:key`, key.trim());
    else this.secrets.delete(`provider:${id}:key`);
  }

  get(id: string): ModelProvider {
    const p = this.providers.get(id);
    if (!p) throw new ProviderError(`Unknown partner: ${id}`, 'bad_request');
    return p;
  }

  status(): ProviderStatus[] {
    return [...this.providers.values()].map((p) => {
      const s = this.settingsOf(p.id);
      const custom = (p as { custom?: boolean }).custom === true;
      const needsKey = !p.runsLocally && !custom;
      return {
        id: p.id,
        label: p.label,
        runsLocally: p.runsLocally,
        configured: p.configured(),
        model: p.currentModel(),
        baseUrl: s.baseUrl ?? '',
        enabled: !!s.enabled,
        hasKey: needsKey ? !!this.secrets.get(`provider:${p.id}:key`) : false,
        needsKey,
        custom,
        kind: custom ? String((p as { kind?: string }).kind ?? '') : '',
        manual: (p as { manual?: boolean }).manual === true,
      };
    });
  }

  /** The partner used when the owner has not picked one: their saved default, else the first real one that is set up, else the demo. */
  defaultPartner(): string {
    const saved = getSetting<string>(this.db, 'chat.defaultPartner', '');
    if (saved && this.providers.get(saved)?.configured() && !this.isManual(saved)) return saved;
    for (const id of this.builtins) if (this.providers.get(id)?.configured()) return id;
    return 'demo';
  }

  /** True for a partner the owner carries messages to by hand; such a partner can never answer by itself. */
  isManual(id: string): boolean {
    return (this.providers.get(id) as { manual?: boolean } | undefined)?.manual === true;
  }

  setDefaultPartner(id: string) {
    this.get(id);
    if (this.isManual(id)) throw new ProviderError('A partner you carry messages to by hand cannot be the default: workflows and other programs need one that answers by itself.', 'bad_request');
    setSetting(this.db, 'chat.defaultPartner', id);
  }

  /**
   * Automatic choice (first step toward "token freedom"): small jobs go to the local or cheaper
   * partner the owner picked for light work, hard jobs to the one picked for heavy work.
   */
  pick(weight: TaskWeight): string {
    const route = getSetting<{ light?: string; heavy?: string; auto?: boolean }>(this.db, 'route', {});
    if (route.auto) {
      const want = weight === 'light' ? route.light : route.heavy;
      if (want && this.providers.get(want)?.configured() && !this.isManual(want)) return want;
      if (weight === 'light') {
        // Small jobs prefer a model on this computer when one is set up: nothing leaves the machine and it costs nothing.
        const local = this.builtins.find((id) => this.providers.get(id)?.runsLocally && this.providers.get(id)!.configured());
        if (local) return local;
      }
    }
    return this.defaultPartner();
  }

  async chat(partnerId: string, req: ChatRequest): Promise<ChatResult & { partner: string }> {
    const p = this.get(partnerId);
    if (!p.configured()) throw new ProviderError(`${p.label} is not set up yet. Open Settings to add it.`, 'not_configured');
    const result = await p.chat(req);
    return { ...result, partner: p.id };
  }
}
