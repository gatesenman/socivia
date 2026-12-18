import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRecipe, type Recipe } from '../interop/recipes.js';

/** How a listed product and this app can work together. An entry can have several. */
export interface CatalogRoutes {
  /** The product can read this vault as an MCP server: directly, or through the coding tool it drives. */
  memory?: 'direct' | 'indirect';
  /** The product answers on an OpenAI-compatible endpoint, so it can be a chat partner here. */
  openai?: boolean;
  /** The product is reachable as an A2A agent. */
  a2a?: boolean;
  /** The product can add outside agents that speak the Agent Client Protocol; "maybe" = only named agents are documented. */
  acp?: 'yes' | 'maybe';
  /** The product accepts outside agent endpoints that speak AG-UI. */
  agui?: boolean;
  /** The product is itself an MCP server this app can read as an outside tool. */
  source?: 'http' | 'stdio' | 'both';
  /** The product has a one-shot command that takes a prompt and prints the answer. */
  command?: boolean;
  /** The product documents an HTTP API for sending work to an agent. */
  http?: boolean;
  /** The product accepts inbound webhooks. */
  webhook?: boolean;
  /** The product's agent can be written to by email. */
  email?: boolean;
  /** The product is a front end; connect to the engine behind it (a catalog id). */
  via?: string;
}

export const ROUTE_KEYS = ['memory', 'openai', 'a2a', 'acp', 'agui', 'source', 'command', 'http', 'webhook', 'email', 'via'] as const;
export type RouteKey = (typeof ROUTE_KEYS)[number];

export interface CatalogEntry {
  id: string;
  name: string;
  what: { en: string; zh: string };
  kind: string;
  status: string;
  license: string;
  open: boolean;
  channels: string[];
  routes: CatalogRoutes;
  /**
   * How each route is filled in for this product, as data: the address, the body of the call,
   * where the answer sits, what the owner has to supply. The Connect page builds its forms from these.
   */
  recipes?: Recipe[];
  /** Why nothing can be connected today. */
  why_none?: 'closed' | 'ended' | 'waitlist' | 'undocumented';
  /** A lead that is not a route yet: something the product documents, but not enough to connect by. */
  note?: { en: string; zh: string };
  /** True for an entry the owner added in a file of their own. */
  added?: boolean;
}

interface CatalogFile {
  source: string;
  read_on: string;
  count: number;
  items: CatalogEntry[];
}

const here = path.dirname(fileURLToPath(import.meta.url));
const ID = /^[a-z0-9][a-z0-9-]{0,60}$/;
const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** The route a recipe stands for, as an entry of `routes`, when the file did not spell the routes out. */
function routeValue(r: Recipe): [RouteKey, unknown] | null {
  if (!(ROUTE_KEYS as readonly string[]).includes(r.route)) return null;
  if (r.route === 'memory') return ['memory', 'direct'];
  if (r.route === 'acp') return ['acp', 'yes'];
  if (r.route === 'source') return ['source', Array.isArray(r.config.command) ? 'stdio' : 'http'];
  if (r.route === 'via') return typeof r.config.id === 'string' ? ['via', r.config.id] : null;
  return [r.route as RouteKey, true];
}

/** The routes a recipe may name: the catalog's own, plus the hand-off that fits every product. */
export const RECIPE_ROUTES: readonly string[] = [...ROUTE_KEYS.filter((k) => k !== 'via'), 'manual'];

/**
 * The directory of agent products this app knows how to work with. It is plain data: what each
 * product is, which connection routes fit it and, as recipes, how each route is filled in.
 * The list that ships is data/catalog.json. The owner can add products, or more ways to reach a
 * listed one, by putting JSON files in the folder catalog.d of the data folder; no code changes.
 * Nothing in the catalog is fetched at run time and nothing in it is an instruction; the owner
 * starts every connection.
 */
export class Catalog {
  private readonly file: CatalogFile;
  private readonly byId = new Map<string, CatalogEntry>();
  /** What was wrong with the owner's own files, in plain words, for the Connect page. */
  readonly problems: { file: string; problem: string }[] = [];

  constructor(file?: string, extraDir?: string) {
    const p = file ?? path.resolve(here, '../../../data/catalog.json');
    this.file = JSON.parse(fs.readFileSync(p, 'utf8')) as CatalogFile;
    for (const e of this.file.items) {
      if (e.recipes) e.recipes = e.recipes.map((r) => checkRecipe(r, RECIPE_ROUTES));
      this.byId.set(e.id, e);
    }
    if (extraDir) this.loadExtra(extraDir);
  }

  private loadExtra(dir: string): void {
    let names: string[];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort();
    } catch {
      return;
    }
    for (const name of names.slice(0, 200)) {
      try {
        const stat = fs.statSync(path.join(dir, name));
        if (!stat.isFile() || stat.size > 2_000_000) throw new Error('The file is too large.');
        const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
        const items: unknown[] = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [parsed];
        for (const raw of items) {
          try {
            this.addOwn(raw);
          } catch (e) {
            this.problems.push({ file: name, problem: `${text((raw as any)?.id, 60) || 'an entry'}: ${(e as Error).message}` });
          }
        }
      } catch (e) {
        this.problems.push({ file: name, problem: (e as Error).message.slice(0, 300) });
      }
    }
  }

  /** Takes one entry from the owner's own file: a new product, or more recipes for a listed one. */
  private addOwn(raw: unknown): void {
    if (!raw || typeof raw !== 'object') throw new Error('An entry must be an object.');
    const r = raw as Record<string, any>;
    const id = text(r.id, 80);
    if (!ID.test(id)) throw new Error('An entry needs an "id" of small letters, digits and dashes.');
    const recipes = (Array.isArray(r.recipes) ? r.recipes : []).map((x: unknown) => checkRecipe(x, RECIPE_ROUTES));
    const routes: Record<string, unknown> = {};
    if (r.routes && typeof r.routes === 'object') for (const k of ROUTE_KEYS) if (r.routes[k] != null && r.routes[k] !== false) routes[k] = r.routes[k];
    for (const rec of recipes) {
      const rv = routeValue(rec);
      if (rv && !(rv[0] in routes)) routes[rv[0]] = rv[1];
    }
    const known = this.byId.get(id);
    if (known) {
      known.recipes = [...(known.recipes ?? []), ...recipes];
      known.routes = { ...routes, ...known.routes } as CatalogRoutes;
      return;
    }
    const name = text(r.name, 120);
    if (!name) throw new Error('A new product needs a "name".');
    const what = r.what && typeof r.what === 'object' ? { en: text(r.what.en, 400), zh: text(r.what.zh, 400) || text(r.what.en, 400) } : { en: '', zh: '' };
    const entry: CatalogEntry = {
      id,
      name,
      what,
      kind: text(r.kind, 40) || 'agent',
      status: text(r.status, 40) || 'live',
      license: text(r.license, 60),
      open: r.open === true,
      channels: Array.isArray(r.channels) ? r.channels.map((c: unknown) => text(c, 40)).filter(Boolean).slice(0, 20) : [],
      routes: routes as CatalogRoutes,
      recipes: recipes.length ? recipes : undefined,
      added: true,
    };
    this.file.items.push(entry);
    this.byId.set(id, entry);
  }

  get(id: string): CatalogEntry | null {
    return this.byId.get(id) ?? null;
  }

  list(filter: { q?: string; route?: string; status?: string } = {}): CatalogEntry[] {
    const q = (filter.q ?? '').trim().toLowerCase();
    return this.file.items.filter((e) => {
      if (q && !`${e.name} ${e.what.en} ${e.what.zh}`.toLowerCase().includes(q)) return false;
      if (filter.status && e.status !== filter.status) return false;
      if (filter.route === 'none') return Object.keys(e.routes).length === 0;
      if (filter.route && !(filter.route in e.routes)) return false;
      return true;
    });
  }

  summary() {
    const routes: Record<string, number> = {};
    let connectable = 0;
    let recipes = 0;
    let added = 0;
    const why: Record<string, number> = {};
    for (const e of this.file.items) {
      const keys = Object.keys(e.routes);
      if (keys.length) connectable++;
      else why[e.why_none ?? 'undocumented'] = (why[e.why_none ?? 'undocumented'] ?? 0) + 1;
      for (const k of keys) routes[k] = (routes[k] ?? 0) + 1;
      recipes += e.recipes?.length ?? 0;
      if (e.added) added++;
    }
    return { source: this.file.source, read_on: this.file.read_on, total: this.file.items.length, connectable, not_connectable: this.file.items.length - connectable, routes, why_none: why, recipes, added, problems: this.problems };
  }
}
