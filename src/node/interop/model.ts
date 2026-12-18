/**
 * The neutral model: the only words the core of this app uses for the world outside it.
 *
 * Everything that speaks someone else's format (a model vendor's API, MCP, A2A, ACP, AG-UI, an
 * agent's own HTTP interface, a command's output, a webhook, IMAP/SMTP, iCalendar, Telegram) lives
 * in interop/adapters and is translated there into the shapes in this file. Core code (the vault,
 * passes, chat, workflows, the ledger, the model router) imports this file and nothing from the
 * adapters, so a change in an outside protocol cannot reach it.
 */

/** What an outside product can do for this app, or this app for it. */
export const CAPABILITIES = [
  /** It answers a question this app sends (a partner in chat and workflows). */
  'ask',
  /** It asks, and this app answers as the owner's agent, inside a pass. */
  'answer',
  /** It reads and proposes memories inside a pass. */
  'memory',
  /** It offers reading material: one fixed tool call chosen by the owner. */
  'tools',
  /** This app sends it a message after the owner said yes to that message. */
  'notify',
  /** It sends this app something for the inbox. */
  'listen',
] as const;
export type Capability = (typeof CAPABILITIES)[number];

/** One turn of a conversation. */
export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

/** A question for a partner: the neutral form every adapter translates from. */
export interface ChatRequest {
  system: string;
  messages: ChatMessage[];
  /** Overrides the model chosen in Settings. */
  model?: string;
  maxTokens?: number;
}

/** A partner's answer: the neutral form every adapter translates to. */
export interface ChatResult {
  text: string;
  model: string;
  tokensIn: number;
  tokensOut: number;
}

export interface ModelInfo {
  id: string;
  label?: string;
}

/**
 * One partner as the core sees it, whatever is behind it: a model vendor, another agent product
 * reached by an open route, or a hand-off the owner carries out by hand. Core code only talks to
 * this interface.
 */
export interface ModelProvider {
  readonly id: string;
  readonly label: string;
  /** True when the model runs on this computer and nothing is sent to a vendor. */
  readonly runsLocally: boolean;
  /** Whether the owner has set this provider up (their own key, or a local address). */
  configured(): boolean;
  /** The model chosen in Settings; empty string if none yet. */
  currentModel(): string;
  listModels(): Promise<ModelInfo[]>;
  chat(req: ChatRequest): Promise<ChatResult>;
}

/** What went wrong on the other side, in the few kinds the core tells apart. Adapters map every outside error to one of these. */
export class ProviderError extends Error {
  constructor(message: string, readonly code: 'not_configured' | 'auth' | 'rate_limit' | 'refused' | 'network' | 'bad_request' | 'server' = 'server') {
    super(message);
    this.name = 'ProviderError';
  }
}

export interface ProviderSettings {
  enabled?: boolean;
  model?: string;
  baseUrl?: string;
}

export interface ProviderDeps {
  getSettings(): ProviderSettings;
  getKey(): string | null;
}

// ---- ports: what the core needs from the outside, in its own words ----

/** One mail, already reduced to plain text. */
export interface MailItem {
  id: string;
  from_name: string;
  from_address: string;
  subject: string;
  date: string;
  text: string;
}

export interface MailSource {
  configured(): boolean;
  fetchSince(since: Date, limit?: number): Promise<MailItem[]>;
}

export interface MailSender {
  configured(): boolean;
  send(msg: { to: string; subject: string; body: string }): Promise<{ messageId: string }>;
}

export interface CalendarEvent {
  title: string;
  start: string;
  end: string;
  all_day: boolean;
  location: string | null;
}

export interface CalendarSource {
  configured(): boolean;
  eventsBetween(from: Date, to: Date): Promise<CalendarEvent[]>;
}

/** Outside tools as reading material: each source is one fixed call the owner chose. */
export interface ToolSources {
  enabled(): { id: string; name: string }[];
  read(id: string, purpose: string): Promise<string[]>;
}
