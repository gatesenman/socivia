import { getSetting, setSetting, type DB } from '../db.js';
import { newId } from '../ids.js';
import { nowIso } from '../config.js';
import type { ModelRouter } from '../models/router.js';
import { type ChatMessage, ProviderError } from '../interop/model.js';
import type { Authz } from '../auth/authz.js';
import type { Passes } from '../auth/passes.js';
import type { Proposal } from '../auth/proposals.js';
import type { Audit } from '../auth/audit.js';
import type { Ledger } from '../ledger/ledger.js';
import type { Memory } from '../vault/format.js';
import { chatSystemPrompt, handoffText, parseReply } from './prompt.js';

export interface Conversation {
  id: string;
  title: string;
  channel: string;
  created_at: string;
  updated_at: string;
}

export interface StoredMessage {
  id: string;
  conversation_id: string;
  role: 'user' | 'assistant';
  content: string;
  partner: string | null;
  model: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  memory_ids: string[];
  created_at: string;
}

export interface SendResult {
  conversation: Conversation;
  user: StoredMessage;
  assistant: StoredMessage;
  /** The memories that were shared with the model for this message. */
  memories_used: Memory[];
  proposals: Proposal[];
  partner: string;
}

/** A message prepared for the owner to carry into a product by hand, waiting for the reply to be pasted back. */
export interface Handoff {
  id: string;
  conversation_id: string;
  partner: string;
  partner_name: string;
  /** The text to paste into the other product. */
  text: string;
  memory_ids: string[];
  created_at: string;
}

const HANDOFFS = 'chat.handoffs';
const MAX_HANDOFFS = 50;
const HISTORY_MESSAGES = 30;
const HISTORY_CHARS = 60_000;

function rowToMessage(r: any): StoredMessage {
  return { ...r, memory_ids: JSON.parse(r.memory_ids) };
}

/** Conversations with AI partners. Any partner can be used on any turn; all share the same vault. */
export class Chat {
  constructor(
    private readonly db: DB,
    private readonly router: ModelRouter,
    private readonly authz: Authz,
    private readonly passes: Passes,
    private readonly audit: Audit,
    private readonly ledger: Ledger,
  ) {}

  listConversations(channel?: string): Conversation[] {
    return (channel
      ? this.db.prepare('SELECT * FROM conversations WHERE channel = ? ORDER BY updated_at DESC').all(channel)
      : this.db.prepare('SELECT * FROM conversations ORDER BY updated_at DESC').all()) as Conversation[];
  }

  getConversation(id: string): Conversation | null {
    return (this.db.prepare('SELECT * FROM conversations WHERE id = ?').get(id) as Conversation | undefined) ?? null;
  }

  createConversation(title: string, channel = 'app'): Conversation {
    const id = newId('conv');
    const now = nowIso();
    this.db.prepare('INSERT INTO conversations(id, title, channel, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, title.slice(0, 120) || 'New conversation', channel, now, now);
    return this.getConversation(id)!;
  }

  renameConversation(id: string, title: string): Conversation | null {
    this.db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(title.slice(0, 120), id);
    return this.getConversation(id);
  }

  deleteConversation(id: string): boolean {
    return this.db.prepare('DELETE FROM conversations WHERE id = ?').run(id).changes > 0;
  }

  messages(conversationId: string): StoredMessage[] {
    return (this.db.prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at, rowid').all(conversationId) as any[]).map(rowToMessage);
  }

  private history(conversationId: string): ChatMessage[] {
    const rows = this.db.prepare('SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(conversationId, HISTORY_MESSAGES) as { role: 'user' | 'assistant'; content: string }[];
    const out: ChatMessage[] = [];
    let chars = 0;
    for (const r of rows) {
      chars += r.content.length;
      if (chars > HISTORY_CHARS && out.length > 0) break;
      out.unshift({ role: r.role, content: r.content });
    }
    while (out.length && out[0].role !== 'user') out.shift();
    return out;
  }

  private saveMessage(m: Omit<StoredMessage, 'id' | 'created_at'>): StoredMessage {
    const id = newId('msg');
    const created = nowIso();
    this.db
      .prepare('INSERT INTO messages(id, conversation_id, role, content, partner, model, tokens_in, tokens_out, memory_ids, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, m.conversation_id, m.role, m.content, m.partner, m.model, m.tokens_in, m.tokens_out, JSON.stringify(m.memory_ids), created);
    this.db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(created, m.conversation_id);
    return { ...m, id, created_at: created };
  }

  /**
   * One turn: pick the related memories the partner's pass allows, ask the model, queue any
   * memories it suggests for the owner's approval, and note the tokens in the ledger.
   */
  async send(input: { conversationId?: string | null; text: string; partner?: string; channel?: string }): Promise<SendResult> {
    const text = input.text.trim();
    if (!text) throw new Error('Empty message.');
    const partnerId = input.partner || this.router.defaultPartner();
    const provider = this.router.get(partnerId);
    if (this.router.isManual(provider.id)) throw new ProviderError(`${provider.label} takes messages by hand: prepare a hand-off instead of sending.`, 'bad_request');
    const conversation = (input.conversationId && this.getConversation(input.conversationId)) || this.createConversation(text.replace(/\s+/g, ' ').slice(0, 40), input.channel ?? 'app');

    const pass = this.passes.ensureDefault('partner', provider.id, provider.label);
    const hits = pass ? await this.authz.recall(pass, text, { runsLocally: provider.runsLocally, purpose: 'chat' }) : [];
    const memories = hits.map((h) => h.memory);
    const canPropose = !!pass?.can_propose;

    const history = this.history(conversation.id);
    const user = this.saveMessage({ conversation_id: conversation.id, role: 'user', content: text, partner: null, model: null, tokens_in: null, tokens_out: null, memory_ids: [] });

    const result = await this.router.chat(provider.id, {
      system: chatSystemPrompt({ partnerLabel: provider.label, memories, canPropose }),
      messages: [...history, { role: 'user', content: text }],
    });
    if (!provider.runsLocally) {
      this.audit.log({ actor: 'owner', action: 'send.model', target: `partner:${provider.id}`, detail: { model: result.model, memory_ids: memories.map((m) => m.id), conversation: conversation.id } });
    }

    const parsed = parseReply(result.text);
    const proposals: Proposal[] = [];
    if (pass && canPropose) {
      for (const p of parsed.proposals) {
        try {
          proposals.push(this.authz.propose(pass, { content: p.content, domain: p.domain, confidence: p.confidence, source_type: 'proposal', source_ref: conversation.id, source_partner: provider.label }));
        } catch {
          /* pass changed mid-turn */
        }
      }
    }

    const assistant = this.saveMessage({
      conversation_id: conversation.id,
      role: 'assistant',
      content: parsed.text || '…',
      partner: provider.id,
      model: result.model,
      tokens_in: result.tokensIn,
      tokens_out: result.tokensOut,
      memory_ids: memories.map((m) => m.id),
    });
    this.ledger.record({ kind: 'chat', ref: conversation.id, label: 'chat', provider: provider.id, model: result.model, tokensIn: result.tokensIn, tokensOut: result.tokensOut });
    return { conversation: this.getConversation(conversation.id)!, user, assistant, memories_used: memories, proposals, partner: provider.id };
  }

  // ---- hand-off: for a product this app cannot reach by itself ----

  pendingHandoffs(conversationId?: string): Handoff[] {
    const all = getSetting<Handoff[]>(this.db, HANDOFFS, []);
    return conversationId ? all.filter((h) => h.conversation_id === conversationId) : all;
  }

  /**
   * First half of a turn with a partner the owner carries messages to: saves what the owner
   * said, picks the related memories that partner's pass allows and writes the text to paste.
   * Nothing is sent anywhere by this app. The audit log notes which memories went into the text.
   */
  async composeHandoff(input: { conversationId?: string | null; text: string; partner: string }): Promise<{ handoff: Handoff; conversation: Conversation; user: StoredMessage; memories_used: Memory[] }> {
    const text = input.text.trim();
    if (!text) throw new Error('Empty message.');
    const provider = this.router.get(input.partner);
    if (!this.router.isManual(provider.id)) throw new ProviderError(`${provider.label} answers by itself; send the message the usual way.`, 'bad_request');
    const conversation = (input.conversationId && this.getConversation(input.conversationId)) || this.createConversation(text.replace(/\s+/g, ' ').slice(0, 40), 'app');
    const pass = this.passes.ensureDefault('partner', provider.id, provider.label);
    // The text leaves this computer in the owner's hands, so it is treated like any partner outside it.
    const hits = pass ? await this.authz.recall(pass, text, { runsLocally: false, purpose: 'chat.handoff' }) : [];
    const memories = hits.map((h) => h.memory);
    const user = this.saveMessage({ conversation_id: conversation.id, role: 'user', content: text, partner: null, model: null, tokens_in: null, tokens_out: null, memory_ids: [] });
    const handoff: Handoff = { id: newId('ho'), conversation_id: conversation.id, partner: provider.id, partner_name: provider.label, text: handoffText({ text, memories }), memory_ids: memories.map((m) => m.id), created_at: nowIso() };
    setSetting(this.db, HANDOFFS, [...this.pendingHandoffs(), handoff].slice(-MAX_HANDOFFS));
    this.audit.log({ actor: 'owner', action: 'send.manual', target: `partner:${provider.id}`, detail: { memory_ids: handoff.memory_ids, conversation: conversation.id, handoff: handoff.id } });
    return { handoff, conversation: this.getConversation(conversation.id)!, user, memories_used: memories };
  }

  /** Second half: the reply the owner pasted back becomes the partner's turn in the conversation. It is outside text: shown, never acted on. */
  finishHandoff(id: string, reply: string): { conversation: Conversation; assistant: StoredMessage; partner: string } {
    const all = this.pendingHandoffs();
    const handoff = all.find((h) => h.id === id);
    if (!handoff) throw new ProviderError('This hand-off is no longer waiting for a reply.', 'bad_request');
    const text = reply.trim().slice(0, 200_000);
    if (!text) throw new Error('Paste the reply first.');
    if (!this.getConversation(handoff.conversation_id)) {
      setSetting(this.db, HANDOFFS, all.filter((h) => h.id !== id));
      throw new ProviderError('The conversation of this hand-off was deleted.', 'bad_request');
    }
    const assistant = this.saveMessage({ conversation_id: handoff.conversation_id, role: 'assistant', content: text, partner: handoff.partner, model: 'by hand', tokens_in: 0, tokens_out: 0, memory_ids: handoff.memory_ids });
    setSetting(this.db, HANDOFFS, all.filter((h) => h.id !== id));
    this.audit.log({ actor: 'owner', action: 'handoff.reply', target: `partner:${handoff.partner}`, detail: { conversation: handoff.conversation_id, handoff: id } });
    return { conversation: this.getConversation(handoff.conversation_id)!, assistant, partner: handoff.partner };
  }

  /** The owner decided not to carry it over after all. What they wrote stays in the conversation. */
  dropHandoff(id: string): boolean {
    const all = this.pendingHandoffs();
    if (!all.some((h) => h.id === id)) return false;
    setSetting(this.db, HANDOFFS, all.filter((h) => h.id !== id));
    return true;
  }
}
