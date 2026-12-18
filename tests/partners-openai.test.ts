import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, serverSetup } from './helpers.js';
import { openAiAgent } from './mock-agents.js';
import { openAiEndpoints } from '../src/node/interop/adapters/openai-compatible.js';

afterAll(cleanup);

describe('an agent that speaks the OpenAI format, added as a partner', () => {
  it('is added from the directory, answers in chat with memory, and is cut off when removed', async () => {
    const agent = await openAiAgent({ key: 'k-123', reply: (b) => `I see ${b.messages.length} messages. ${JSON.stringify(b.messages).includes('morning meetings') ? 'You like morning meetings.' : ''}` });
    const { app, server, api } = await serverSetup();
    try {
      await app.vault.create({ content: 'I prefer morning meetings.', domain: 'work' });
      await app.vault.create({ content: 'My private diary line.', domain: 'work', visibility: 'local' });

      const made = await api('POST', '/api/custom-partners', { entry_id: 'hermes-agent', kind: 'openai', config: { baseUrl: agent.origin }, key: 'k-123' });
      expect(made.status).toBe(200);
      expect(made.json.partner).toMatchObject({ kind: 'openai', name: 'Hermes Agent', local: false, has_key: true });
      expect(JSON.stringify(made.json)).not.toContain('k-123');
      expect(made.json.link).toMatchObject({ entry_id: 'hermes-agent', route: 'openai', ref_type: 'partner' });
      const id = made.json.partner.id;

      // It shows up as a partner, and the test message carries nothing from the vault.
      const partners = (await api('GET', '/api/partners')).json.partners;
      expect(partners.find((p: any) => p.id === id)).toMatchObject({ configured: true, custom: true, kind: 'openai', label: 'Hermes Agent' });
      const test = await api('POST', `/api/custom-partners/${id}/test`, {});
      expect(test.json).toMatchObject({ ok: true, model: 'agent-main' });
      expect(agent.requests.at(-1)!.raw).not.toContain('morning');

      // A chat through it: partner-visible memory goes along, local-only memory does not.
      const sent = await app.chat.send({ text: 'When do I like to hold meetings? (morning meetings?)', partner: id });
      expect(sent.assistant.content).toContain('You like morning meetings.');
      const lastBody = agent.requests.at(-1)!;
      expect(lastBody.headers.authorization).toBe('Bearer k-123');
      expect(lastBody.raw).toContain('morning meetings');
      expect(lastBody.raw).not.toContain('private diary');
      expect(app.audit.list({ limit: 50 }).items.some((a: any) => a.action === 'send.model')).toBe(true);

      // Removing the connection removes the partner, its key and its pass.
      const pass = app.passes.active('partner', id)!;
      expect((await api('DELETE', `/api/links/${made.json.link.id}`)).status).toBe(200);
      expect(app.partners.get(id)).toBeNull();
      expect(app.secrets.get(`provider:${id}:key`)).toBeNull();
      expect(app.passes.get(pass.id)!.active).toBe(false);
      expect((await api('GET', '/api/partners')).json.partners.some((p: any) => p.id === id)).toBe(false);
      await expect(app.chat.send({ text: 'hello', partner: id })).rejects.toThrow();
    } finally {
      await server.close();
      app.close();
      await agent.close();
    }
  });

  it('refuses unsafe addresses and a false "runs on this computer", and reports a failed test in plain words', async () => {
    const agent = await openAiAgent({ key: 'right' });
    const { app, server, api } = await serverSetup();
    try {
      expect((await api('POST', '/api/custom-partners', { name: 'X', kind: 'openai', config: { baseUrl: 'http://example.com:8000' } })).status).toBe(400);
      expect((await api('POST', '/api/custom-partners', { name: 'X', kind: 'openai', config: { baseUrl: 'https://agent.example.com' }, local: true })).status).toBe(400);
      expect((await api('POST', '/api/custom-partners', { name: 'X', kind: 'nope', config: {} })).status).toBe(400);
      expect(app.partners.list()).toHaveLength(0);
      expect(app.links.list()).toHaveLength(0);

      const made = await api('POST', '/api/custom-partners', { name: 'My gateway', kind: 'openai', config: { baseUrl: agent.origin + '/v1/', model: 'm1' }, key: 'wrong', local: true });
      expect(made.json.partner).toMatchObject({ local: true, entry_id: null });
      const failed = await api('POST', `/api/custom-partners/${made.json.partner.id}/test`, {});
      expect(failed.json.ok).toBe(false);
      expect(failed.json.error).toContain('401');
      // Fix the key; the same partner now works, and a local partner may see local-only memory.
      await api('PUT', `/api/custom-partners/${made.json.partner.id}`, { key: 'right' });
      expect((await api('POST', `/api/custom-partners/${made.json.partner.id}/test`, {})).json.ok).toBe(true);
      expect(agent.requests.at(-1)!.url).toBe('/v1/chat/completions');
      expect(agent.requests.at(-1)!.body.model).toBe('m1');
    } finally {
      await server.close();
      app.close();
      await agent.close();
    }
  });

  it('does not double the /v1 in an address', () => {
    expect(openAiEndpoints('http://127.0.0.1:1/v1').chat).toBe('http://127.0.0.1:1/v1/chat/completions');
    expect(openAiEndpoints('http://127.0.0.1:1/').chat).toBe('http://127.0.0.1:1/v1/chat/completions');
  });
});
