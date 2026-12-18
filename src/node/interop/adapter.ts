import type { Capability, ChatRequest, ChatResult, ModelInfo } from './model.js';

/** A text in the two languages of the app. Adapter and recipe texts are data, so they carry both. */
export interface L {
  en: string;
  zh: string;
}

/** One setting of an adapter, described so that the Connect page can draw its form without knowing the adapter. */
export interface FieldSpec {
  key: string;
  label: L;
  hint?: L;
  placeholder?: string;
  /** text: one line. area: several lines kept as one text. lines: several lines, one item each. number: a number. */
  kind?: 'text' | 'area' | 'lines' | 'number';
  /** Shown already filled in. */
  value?: string;
  /** Tucked under "more settings" on the form. */
  advanced?: boolean;
}

/** One partner the owner added: another agent product reached through one adapter. */
export interface Peer {
  id: string;
  /** The adapter's protocol name. */
  kind: string;
  name: string;
  entry_id: string | null;
  /** The owner says this agent runs on this computer and sends nothing to a vendor. */
  local: boolean;
  config: Record<string, unknown>;
  created_at: string;
}

export interface AdapterContext {
  partner: Peer;
  getKey(): string | null;
}

/** What looking at an address found, in the registry's words. */
export interface ProbeHit {
  /** The route on the Connect page this address fits (an adapter's protocol, or "source"). */
  route: string;
  /** sure: the address answered in this protocol. likely: it answered in a way this protocol uses. fallback: nothing was recognised, but this route can always be filled in by hand. */
  confidence: 'sure' | 'likely' | 'fallback';
  /** Settings to pre-fill the route's form with. */
  config: Record<string, unknown>;
  /** What the owner still has to supply before it works. */
  needs?: 'key' | 'signin';
  /** A name the other side gave for itself. Shown as outside text, never acted on. */
  name?: string;
}

export interface ProbeTarget {
  url: URL;
  /** A key the owner typed for this look. It only ever goes to the host of `url`. */
  key: string | null;
  timeoutMs: number;
}

/**
 * The contract every outgoing adapter fulfils. An adapter is the ONLY place that knows one outside
 * protocol: it checks the owner's settings, turns a neutral question into that protocol's request
 * and the protocol's reply (and its errors) back into the neutral answer.
 */
export interface Adapter {
  /** Short stable name; saved with each partner that uses it. */
  protocol: string;
  title: L;
  capabilities: Capability[];
  /** Whether a key is kept for a partner of this kind. */
  key: 'none' | 'optional';
  /** The settings, in the order the form shows them. */
  fields: FieldSpec[];
  /** True when a person carries the messages; chat() is then never called by the core. */
  manual?: boolean;
  /** Returns the cleaned settings, or throws a ProviderError('…', 'bad_request') in plain words. */
  validate(config: Record<string, unknown>): Record<string, unknown>;
  /** The address the adapter talks to, if it has one; decides whether "runs on this computer" can be true. */
  address?(config: Record<string, unknown>): string | null;
  currentModel?(ctx: AdapterContext): string;
  listModels?(ctx: AdapterContext): Promise<ModelInfo[]>;
  chat(ctx: AdapterContext, req: ChatRequest): Promise<ChatResult>;
  /** Looks at an address the owner typed and says whether it speaks this protocol. Sends nothing from the vault. */
  probe?(target: ProbeTarget): Promise<ProbeHit | null>;
}

/** What the pages get to know about an adapter. */
export interface AdapterSpec {
  protocol: string;
  title: L;
  capabilities: Capability[];
  key: 'none' | 'optional';
  manual: boolean;
  fields: FieldSpec[];
}

export function specOf(a: Adapter): AdapterSpec {
  return { protocol: a.protocol, title: a.title, capabilities: a.capabilities, key: a.key, manual: a.manual === true, fields: a.fields };
}

/** Many agents take one piece of text, not a role-tagged history. This folds a neutral question into one. */
export function flatten(req: ChatRequest): string {
  const last = req.messages.at(-1);
  const earlier = req.messages.slice(0, -1);
  const parts: string[] = [];
  if (req.system.trim()) parts.push(req.system.trim());
  if (earlier.length) parts.push('Earlier in this conversation:\n' + earlier.map((m) => `${m.role === 'user' ? 'User' : 'You'}: ${m.content}`).join('\n'));
  parts.push(earlier.length || req.system.trim() ? `The user now says:\n${last?.content ?? ''}` : (last?.content ?? ''));
  return parts.join('\n\n');
}
