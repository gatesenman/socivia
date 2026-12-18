import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { cleanup, makeApp, tempDir, FakeMail, serverSetup } from './helpers.js';
import { json, mockServer, openAiAgent } from './mock-agents.js';
import { startServer } from '../src/node/http/server.js';

afterAll(cleanup);

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'stdio-tool.mjs');

describe('checking a connection', () => {
  it('tells a pass that was never used from one the product has used, and a revoked one', async () => {
    const { app, server, api } = await serverSetup();
    try {
      await app.vault.create({ content: 'I prefer morning meetings.', domain: 'work' });
      const made = await api('POST', '/api/links/pass', { entry_id: 'agent-zero' });
      const check = () => api('POST', `/api/links/${made.json.link.id}/test`, {});
      expect((await check()).json).toEqual({ ok: true, code: 'pass.unused' });

      const client = new Client({ name: 'agent-zero', version: '1' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${server.origin}/mcp`), { authProvider: { token: async () => made.json.token } }));
      await client.callTool({ name: 'memory_search', arguments: { query: 'morning meetings' } });
      await client.close();
      const used = (await check()).json;
      expect(used).toMatchObject({ ok: true, code: 'pass.used' });
      expect(Number.isNaN(Date.parse(used.info.when))).toBe(false);

      app.passes.revoke(made.json.pass.id);
      expect((await check()).json).toEqual({ ok: false, code: 'pass.closed' });
      expect((await api('POST', '/api/links/lk_nope/test', {})).status).toBe(404);
    } finally {
      await server.close();
      app.close();
    }
  });

  it('asks a partner one line, sends a webhook one test message, and reads an outside tool once', async () => {
    const agent = await openAiAgent({ reply: () => 'I am here.' });
    const other = await mockServer((req, res) => (req.url === '/down' ? json(res, 503, {}) : json(res, 200, { ok: true })));
    const { app, server, api } = await serverSetup();
    try {
      const check = async (linkId: string) => (await api('POST', `/api/links/${linkId}/test`, {})).json;

      const partner = await api('POST', '/api/custom-partners', { entry_id: 'hermes-agent', kind: 'openai', config: { baseUrl: agent.origin } });
      expect(await check(partner.json.link.id)).toMatchObject({ ok: true, code: 'partner.ok', info: { text: 'I am here.' } });
      await agent.close();
      expect(await check(partner.json.link.id)).toMatchObject({ ok: false, code: 'partner.fail' });

      const out = await api('POST', '/api/hooks', { entry_id: 'gumloop', direction: 'out', url: `${other.origin}/in`, secret: 'tok' });
      expect(await check(out.json.link.id)).toEqual({ ok: true, code: 'hook.sent', info: { status: 200 } });
      expect(other.requests).toHaveLength(1);
      expect(other.requests[0].body).toMatchObject({ test: true });
      expect(app.audit.list({ limit: 20 }).items.some((a) => a.action === 'send.outbound' && a.target === out.json.hook.id)).toBe(true);
      const down = await api('POST', '/api/hooks', { name: 'Down', direction: 'out', url: `${other.origin}/down` });
      expect(await check(down.json.link.id)).toMatchObject({ ok: false, code: 'hook.fail' });

      const incoming = await api('POST', '/api/hooks', { name: 'Flows', direction: 'in' });
      expect(await check(incoming.json.link.id)).toEqual({ ok: true, code: 'hookin.waiting' });
      const got = await fetch(`${server.origin}/hook/${incoming.json.hook.id}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${incoming.json.secret}` }, body: '{"text":"done"}' });
      expect(got.status).toBe(202);
      expect(await check(incoming.json.link.id)).toMatchObject({ ok: true, code: 'hookin.received' });

      const source = await api('POST', '/api/connectors/tools', { entry_id: 'mausbot', command: [process.execPath, FIXTURE] });
      expect(await check(source.json.link.id)).toEqual({ ok: false, code: 'source.unset', info: { tools: 2 } });
      await api('PUT', `/api/connectors/tools/${source.json.id}`, { tool: 'list_notes', args: { topic: 'launch' }, enabled: true });
      const read = await check(source.json.link.id);
      expect(read).toMatchObject({ ok: true, code: 'source.ok' });
      expect(read.info.lines).toBeGreaterThan(0);
      const missing = await api('POST', '/api/connectors/tools', { name: 'Missing', link: true, command: ['no-such-program-anywhere-12345'] });
      expect(await check(missing.json.link.id)).toMatchObject({ ok: false, code: 'source.fail' });

      // A check drafts nothing and remembers nothing.
      expect(app.outbox.list('all').length).toBe(0);
      expect(app.vault.count()).toBe(0);
    } finally {
      await server.close();
      app.close();
      await other.close();
    }
  });
});

describe('a product reached by email', () => {
  async function setup(mail?: FakeMail) {
    const app = await makeApp(mail ? { mail } : {});
    const uiDir = tempDir();
    fs.writeFileSync(path.join(uiDir, 'index.html'), '<!doctype html><title>ui</title>');
    const server = await startServer(app, { uiDir });
    const api = async (method: string, p: string, body?: unknown) => {
      const res = await fetch(server.origin + p, { method, headers: { authorization: `Bearer ${server.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      return { status: res.status, json: (await res.json().catch(() => null)) as any };
    };
    return { app, server, api };
  }

  it('saves the address without sending, and mails only what the owner wrote when they press Send', async () => {
    const box = new FakeMail();
    const { app, server, api } = await setup(box);
    try {
      expect((await api('POST', '/api/links/email', { entry_id: 'deskfolk', address: 'not an address' })).status).toBe(400);
      expect((await api('POST', '/api/links/email', { entry_id: 'deskfolk', address: 'a@b.example, c@d.example' })).status).toBe(400);
      const made = await api('POST', '/api/links/email', { entry_id: 'deskfolk', address: 'agent@deskfolk.example' });
      expect(made.status).toBe(200);
      expect(made.json.link).toMatchObject({ route: 'email', ref_type: 'address', ref_id: 'agent@deskfolk.example' });
      expect(box.sent).toHaveLength(0);
      expect((await api('GET', '/api/links')).json.items[0].alive).toBe(true);
      expect((await api('POST', `/api/links/${made.json.link.id}/test`, {})).json).toEqual({ ok: true, code: 'email.ready', info: { address: 'agent@deskfolk.example' } });
      expect(box.sent).toHaveLength(0);

      expect((await api('POST', `/api/links/${made.json.link.id}/email`, { subject: 'Hi', body: '   ' })).status).toBe(400);
      const sent = await api('POST', `/api/links/${made.json.link.id}/email`, { subject: 'Notes for Friday', body: 'Please prepare the Friday notes.' });
      expect(sent.json).toMatchObject({ status: 'sent', channel: 'email', recipient: 'agent@deskfolk.example' });
      expect(box.sent).toEqual([{ to: 'agent@deskfolk.example', subject: 'Notes for Friday', body: 'Please prepare the Friday notes.' }]);
      expect(app.audit.list({ limit: 20 }).items.some((a) => a.action === 'send.outbound' && a.target === sent.json.id)).toBe(true);

      // Only an address connection can be mailed this way.
      const pass = await api('POST', '/api/links/pass', { entry_id: 'agent-zero' });
      expect((await api('POST', `/api/links/${pass.json.link.id}/email`, { body: 'x' })).status).toBe(400);
      // Removing the connection sends nothing and leaves the mailbox alone.
      expect((await api('DELETE', `/api/links/${made.json.link.id}`)).status).toBe(200);
      expect(box.sent).toHaveLength(1);
    } finally {
      await server.close();
      app.close();
    }
  });

  it('says so when no mailbox is set up, and sends nothing', async () => {
    const { app, server, api } = await setup();
    try {
      const made = await api('POST', '/api/links/email', { name: 'Some agent', address: 'agent@example.org' });
      expect((await api('POST', `/api/links/${made.json.link.id}/test`, {})).json).toEqual({ ok: false, code: 'email.nomail' });
      const refused = await api('POST', `/api/links/${made.json.link.id}/email`, { subject: 'Hi', body: 'Hello' });
      expect(refused.status).toBe(400);
      expect(refused.json.code).toBe('no_mail');
      expect(app.outbox.list('all').length).toBe(0);
    } finally {
      await server.close();
      app.close();
    }
  });
});
