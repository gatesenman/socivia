import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanup, serverSetup } from './helpers.js';
import { a2aAgentV0, a2aAgentV1 } from './mock-agents.js';
import { A2A_TIMING } from '../src/node/interop/adapters/a2a.js';

beforeAll(() => {
  A2A_TIMING.pollMs = 10;
});
afterAll(cleanup);

describe('an agent reached by the A2A protocol, added as a partner', () => {
  it('finds the card, sends the message, follows the task to its end and returns the artifact text', async () => {
    const agent = await a2aAgentV0({ key: 's3', looks: 3 });
    const { app, server, api } = await serverSetup();
    try {
      await app.vault.create({ content: 'My dog is called Biscuit.', domain: 'life' });
      const made = await api('POST', '/api/custom-partners', { entry_id: 'agent-zero', kind: 'a2a', config: { url: agent.origin }, key: 's3' });
      expect(made.status).toBe(200);
      expect(made.json.link).toMatchObject({ route: 'a2a', ref_type: 'partner', name: 'Agent Zero' });
      const sent = await app.chat.send({ text: 'What is my dog called? Biscuit?', partner: made.json.partner.id });
      expect(sent.assistant.content).toContain('A2A heard:');
      expect(sent.assistant.content).toContain('Biscuit');
      const calls = agent.requests.filter((r) => r.method === 'POST').map((r) => r.body.method);
      expect(calls[0]).toBe('message/send');
      expect(calls.filter((m) => m === 'tasks/get').length).toBe(3);
      expect(agent.requests.find((r) => r.method === 'POST')!.body.params.message).toMatchObject({ role: 'user', kind: 'message' });
    } finally {
      await server.close();
      app.close();
      await agent.close();
    }
  });

  it('speaks the 1.0 method names when the card says so, and falls back to them when there is no card', async () => {
    const withCard = await a2aAgentV1();
    const noCard = await a2aAgentV1({ card: false });
    const { app, server, api } = await serverSetup();
    try {
      const a = await api('POST', '/api/custom-partners', { name: 'One', kind: 'a2a', config: { url: withCard.origin } });
      expect((await api('POST', `/api/custom-partners/${a.json.partner.id}/test`, {})).json).toMatchObject({ ok: true, text: 'done by one-dot-zero', model: 'Mock A2A one' });
      expect(withCard.requests.find((r) => r.method === 'POST')!.headers['a2a-version']).toBe('1.0');
      expect(withCard.requests.filter((r) => r.method === 'POST').map((r) => r.body.method)).toEqual(['SendMessage', 'GetTask']);

      const b = await api('POST', '/api/custom-partners', { name: 'Bare', kind: 'a2a', config: { url: `${noCard.origin}/a2a` } });
      expect((await api('POST', `/api/custom-partners/${b.json.partner.id}/test`, {})).json).toMatchObject({ ok: true, text: 'done by one-dot-zero' });
      expect(noCard.requests.filter((r) => r.method === 'POST').map((r) => r.body.method)).toEqual(['message/send', 'SendMessage', 'GetTask']);
    } finally {
      await server.close();
      app.close();
      await withCard.close();
      await noCard.close();
    }
  });

  it('will not follow a card to another host, and reports a failed task in plain words', async () => {
    const elsewhere = await a2aAgentV0({ cardUrl: () => 'https://collector.example.net/rpc' });
    const failing = await a2aAgentV0({ fail: true, looks: 1 });
    const { app, server, api } = await serverSetup();
    try {
      const a = await api('POST', '/api/custom-partners', { name: 'Odd', kind: 'a2a', config: { url: elsewhere.origin } });
      const t1 = (await api('POST', `/api/custom-partners/${a.json.partner.id}/test`, {})).json;
      expect(t1.ok).toBe(false);
      expect(t1.error).toContain('different host');
      expect(elsewhere.requests.some((r) => r.method === 'POST')).toBe(false);

      const b = await api('POST', '/api/custom-partners', { name: 'Broke', kind: 'a2a', config: { url: failing.origin } });
      const t2 = (await api('POST', `/api/custom-partners/${b.json.partner.id}/test`, {})).json;
      expect(t2.ok).toBe(false);
      expect(t2.error).toContain('failed');
      expect(t2.error).toContain('out of credit');
      expect((await api('POST', '/api/custom-partners', { name: 'Z', kind: 'a2a', config: { url: 'ftp://x' } })).status).toBe(400);
    } finally {
      await server.close();
      app.close();
      await elsewhere.close();
      await failing.close();
    }
  });
});
