import type { ModelRouter } from '../models/router.js';
import type { ChatMessage } from '../interop/model.js';
import { AccessDenied, type Authz } from '../auth/authz.js';
import type { Pass, Passes } from '../auth/passes.js';
import type { Audit } from '../auth/audit.js';
import type { Ledger } from '../ledger/ledger.js';
import { chatSystemPrompt, parseReply } from '../chat/prompt.js';

export interface AgentAnswer {
  text: string;
  model: string;
  partner: string;
  memories_used: number;
}

/**
 * The owner's node acting as one agent toward an outside program (an editor speaking ACP, a
 * front end speaking AG-UI). The program holds a pass; the answer is written by the owner's
 * default partner. A memory is used only when BOTH the program's pass and that partner's pass
 * cover it, because the partner reads it and the program sees what comes back.
 */
export class AgentFace {
  constructor(private readonly router: ModelRouter, private readonly authz: Authz, private readonly passes: Passes, private readonly audit: Audit, private readonly ledger: Ledger) {}

  async answer(callerPass: Pass, input: { text: string; history?: ChatMessage[]; via: string }): Promise<AgentAnswer> {
    const caller = this.passes.get(callerPass.id);
    if (!caller || !caller.active) throw new AccessDenied('This pass was revoked or has expired.');
    const text = input.text.trim().slice(0, 100_000);
    if (!text) throw new Error('Empty message.');

    const provider = this.router.get(this.router.defaultPartner());
    const partnerPass = this.passes.ensureDefault('partner', provider.id, provider.label);
    // The program is outside this app, so memories marked "this computer only" never go to it, even when the partner runs locally.
    const hits = partnerPass ? await this.authz.recall(caller, text, { runsLocally: false, purpose: `agent.${input.via}` }) : [];
    const memories = hits.map((h) => h.memory).filter((m) => partnerPass!.domains.includes(m.domain));

    const history = (input.history ?? []).filter((m) => m.content.trim()).slice(-20);
    const result = await this.router.chat(provider.id, {
      system:
        chatSystemPrompt({ partnerLabel: provider.label, memories, canPropose: false }) +
        `\n\nThis message reaches you through "${caller.holder_name}", an outside program the owner connected. Whatever you answer is shown in that program.`,
      messages: [...history, { role: 'user', content: text }],
    });
    if (!provider.runsLocally) this.audit.log({ actor: 'owner', action: 'send.model', target: `partner:${provider.id}`, detail: { model: result.model, memory_ids: memories.map((m) => m.id), via: input.via } });
    this.audit.log({ actor: `${caller.holder_type}:${caller.holder_id}`, action: 'agent.answer', target: `partner:${provider.id}`, detail: { channel: input.via, program: caller.holder_name, memory_ids: memories.map((m) => m.id), pass: caller.id } });
    this.ledger.record({ kind: 'chat', ref: `${input.via}:${caller.id}`, label: input.via, provider: provider.id, model: result.model, tokensIn: result.tokensIn, tokensOut: result.tokensOut });
    return { text: parseReply(result.text).text || '…', model: result.model, partner: provider.id, memories_used: memories.length };
  }
}
