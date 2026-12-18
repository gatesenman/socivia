import { ProviderError } from './model.js';
import type { L } from './adapter.js';

/** Something only the owner knows and a recipe leaves open: an agent id, the address of their own installation. */
export interface RecipeParam {
  /** Written in the recipe's settings as {KEY}: capitals, digits and underscores. */
  key: string;
  label: L;
  hint?: L;
  placeholder?: string;
}

/**
 * A recipe: how one product is connected, written as data. It names a route, pre-fills that
 * route's settings and says what the owner still has to supply. Adding a product, or a new way to
 * reach one, is a new recipe in a catalog file; no code changes.
 */
export interface Recipe {
  /** A route of the Connect page: an adapter's protocol, or source, memory, acp, agui, webhook, email. */
  route: string;
  /** Tells two recipes for the same route apart. */
  label?: L;
  /** Settings for the route's form. {UPPER_CASE} marks are filled from `params`. */
  config: Record<string, unknown>;
  params?: RecipeParam[];
  /** Where the owner finds the key, if the product wants one. */
  key?: L;
  /** What has to be switched on in the product first. */
  setup?: L;
  /** What the product's own documentation leaves open. */
  gaps?: L;
  /** docs: written from the product's public documentation and not tried against a real account. tested: tried against the real product. */
  basis: 'docs' | 'tested';
}

const MARK = /\{([A-Z][A-Z0-9_]{0,40})\}/g;
/** What a value for a mark may contain: enough for an id, a host with a port or a base address; nothing that could change the meaning of an address or of JSON. */
const SAFE_VALUE = /^[A-Za-z0-9._~:@/+-]{1,300}$/;

function walk(value: unknown, fn: (s: string) => string): unknown {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map((v) => walk(v, fn));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, fn)]));
  return value;
}

/** Puts the owner's values in place of the {UPPER_CASE} marks of a recipe's settings. */
export function fillParams(config: Record<string, unknown>, params: Record<string, string>): Record<string, unknown> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(params ?? {})) {
    const value = String(v ?? '').trim();
    if (!value) continue;
    if (!/^[A-Z][A-Z0-9_]{0,40}$/.test(k)) continue;
    if (!SAFE_VALUE.test(value)) throw new ProviderError(`The value for ${k} may only contain letters, digits and . _ ~ : @ / + -`, 'bad_request');
    clean[k] = value;
  }
  return walk(config, (s) => s.replace(MARK, (m, k) => clean[k] ?? m)) as Record<string, unknown>;
}

/** The {UPPER_CASE} marks still open in some settings. */
export function openMarks(config: unknown): string[] {
  const found = new Set<string>();
  walk(config, (s) => {
    for (const m of s.matchAll(MARK)) found.add(m[1]);
    return s;
  });
  return [...found];
}

const isL = (v: unknown): v is L => !!v && typeof v === 'object' && typeof (v as L).en === 'string' && typeof (v as L).zh === 'string';
const optL = (v: unknown, what: string): L | undefined => {
  if (v == null) return undefined;
  if (!isL(v)) throw new Error(`${what} must have an "en" and a "zh" text.`);
  return { en: v.en.slice(0, 600), zh: v.zh.slice(0, 600) };
};

/** Checks one recipe read from a file and returns it cleaned. Throws in plain words when it is not usable. */
export function checkRecipe(raw: unknown, routes: readonly string[]): Recipe {
  if (!raw || typeof raw !== 'object') throw new Error('A recipe must be an object.');
  const r = raw as Record<string, unknown>;
  const route = String(r.route ?? '');
  if (!routes.includes(route)) throw new Error(`Unknown route "${route}".`);
  const config = r.config && typeof r.config === 'object' && !Array.isArray(r.config) ? (r.config as Record<string, unknown>) : {};
  if (JSON.stringify(config).length > 20_000) throw new Error('The settings of a recipe are too long.');
  const params: RecipeParam[] = [];
  for (const p of Array.isArray(r.params) ? r.params : []) {
    const key = String((p as any)?.key ?? '');
    if (!/^[A-Z][A-Z0-9_]{0,40}$/.test(key)) throw new Error(`A parameter key must be capitals, digits and underscores: "${key}".`);
    const label = optL((p as any).label, `The label of ${key}`);
    if (!label) throw new Error(`The parameter ${key} needs a label.`);
    params.push({ key, label, hint: optL((p as any).hint, `The hint of ${key}`), placeholder: typeof (p as any).placeholder === 'string' ? (p as any).placeholder.slice(0, 200) : undefined });
  }
  const missing = openMarks(config).filter((k) => !params.some((p) => p.key === k));
  if (missing.length) throw new Error(`The settings use {${missing[0]}} but no parameter of that name is described.`);
  return { route, label: optL(r.label, 'The label'), config, params: params.length ? params : undefined, key: optL(r.key, 'The key note'), setup: optL(r.setup, 'The setup note'), gaps: optL(r.gaps, 'The gaps note'), basis: r.basis === 'tested' ? 'tested' : 'docs' };
}
