import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { cleanup, makeApp, ScriptedProvider, tempDir } from './helpers.js';
import { startServer } from '../src/node/http/server.js';

afterAll(cleanup);

async function setup() {
  const app = await makeApp();
  const model = new ScriptedProvider('scripted');
  app.router.register(model);
  app.router.setDefaultPartner('scripted');
  const uiDir = tempDir();
  fs.writeFileSync(path.join(uiDir, 'index.html'), '<!doctype html><title>ui</title>');
  const server = await startServer(app, { uiDir });
  const api = (p: string, init: RequestInit = {}) =>
    fetch(server.origin + p, { ...init, headers: { authorization: `Bearer ${server.token}`, ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers as object) } });
  return { app, model, server, api, uiDir };
}

function mcpClient(origin: string, token: string | undefined) {
  const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { authProvider: { token: async () => token } });
  const client = new Client({ name: 'test-tool', version: '1.0.0' });
  return { client, transport };
}
const textOf = (r: any) => (r.content as any[]).map((c) => c.text).join('\n');

describe('local server', () => {
  it('serves only this computer, only with the session secret', async () => {
    const { app, server, api, uiDir } = await setup();
    try {
      // No session: refused.
      expect((await fetch(`${server.origin}/api/state`)).status).toBe(401);
      expect((await fetch(`${server.origin}/api/state`, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
      // Another web page calling in: refused even with the secret.
      expect((await api('/api/state', { headers: { origin: 'https://evil.example' } })).status).toBe(403);
      expect((await api('/api/state', { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403);
      // A different host name pointing at this machine (DNS rebinding): refused.
      const viaOtherName = await new Promise<number>((resolve, reject) => {
        import('node:http').then(({ default: http }) => {
          http.get({ host: '127.0.0.1', port: server.port, path: '/api/state', headers: { host: `evil.example:${server.port}`, authorization: `Bearer ${server.token}` } }, (res) => resolve(res.statusCode ?? 0)).on('error', reject);
        });
      });
      expect(viaOtherName).toBe(403);

      // The launcher link trades the secret for a cookie; a wrong secret gets nothing.
      expect((await fetch(`${server.origin}/?t=wrong`, { redirect: 'manual' })).status).toBe(403);
      const first = await fetch(server.url, { redirect: 'manual' });
      expect(first.status).toBe(303);
      const cookie = first.headers.get('set-cookie') ?? '';
      expect(cookie).toMatch(/HttpOnly/);
      expect(cookie).toMatch(/SameSite=Strict/);
      const withCookie = await fetch(`${server.origin}/api/state`, { headers: { cookie: cookie.split(';')[0] } });
      expect(withCookie.status).toBe(200);
      const state = (await withCookie.json()) as any;
      expect(state.brand.name).toBeTruthy();
      expect(state.counts.memories).toBe(0);

      // Pages: only files inside the app's own folder.
      const page = await fetch(`${server.origin}/`);
      expect(page.status).toBe(200);
      expect(page.headers.get('content-security-policy')).toContain("default-src 'self'");
      fs.writeFileSync(path.join(path.dirname(uiDir), 'outside.txt'), 'secret');
      expect((await fetch(`${server.origin}/..%2Foutside.txt`)).status).toBe(404);
      expect((await fetch(`${server.origin}/%2e%2e/outside.txt`)).status).toBe(404);

      // Writes must be JSON (a plain web form cannot post here).
      expect((await api('/api/memories', { method: 'POST', body: 'content=x', headers: { 'content-type': 'application/x-www-form-urlencoded' } })).status).toBe(415);
    } finally {
      await server.close();
      app.close();
    }
  });

  it('runs the main flows through the API', async () => {
    const { app, model, server, api } = await setup();
    try {
      const post = async (p: string, body: unknown, method = 'POST') => {
        const r = await api(p, { method, body: JSON.stringify(body) });
        return { status: r.status, json: (await r.json()) as any };
      };
      const made = await post('/api/memories', { content: 'Prefers morning meetings', domain: 'work' });
      expect(made.status).toBe(200);
      expect(made.json.source.type).toBe('user');
      const bad = await post('/api/memories', { content: '', domain: 'nope' });
      expect(bad.status).toBe(400);

      model.reply = () => 'Noted.\n<remember domain="life" confidence="0.8">Likes hiking on weekends</remember>';
      const chat = await post('/api/chat', { text: 'When do I like meetings?' });
      expect(chat.status).toBe(200);
      expect(chat.json.assistant.content).toBe('Noted.');
      expect(chat.json.proposals).toHaveLength(1);
      expect(chat.json.counts.proposals).toBe(1);
      expect(model.lastPrompt()).toContain('Prefers morning meetings');

      const pid = chat.json.proposals[0].id;
      const approved = await post(`/api/proposals/${pid}/approve`, {});
      expect(approved.status).toBe(200);
      expect((await post(`/api/proposals/${pid}/approve`, {})).status).toBe(404);
      expect(app.vault.count()).toBe(2);

      // Keys go in, but never come back out.
      const key = await post('/api/partners/anthropic', { key: 'sk-test-not-a-real-key', enabled: true }, 'PUT');
      expect(key.status).toBe(200);
      const partners = await (await api('/api/partners')).text();
      expect(partners).not.toContain('sk-test-not-a-real-key');
      expect(JSON.parse(partners).partners.find((p: any) => p.id === 'anthropic').configured).toBe(true);

      const exported = (await (await api('/api/export')).json()) as any;
      expect(exported.count).toBe(2);
      const wipe = await post('/api/vault/delete-all', { confirm: 'no' });
      expect(wipe.status).toBe(400);
      expect((await post('/api/vault/delete-all', { confirm: 'DELETE' })).json.deleted).toBe(2);
      expect((await post('/api/import', { package: exported })).json.imported).toBe(2);

      const ledger = (await (await api('/api/ledger')).json()) as any;
      expect(ledger.week.tokens_in).toBeGreaterThan(0);
      const audit = (await (await api('/api/audit')).json()) as any;
      const actions = audit.items.map((a: any) => a.action);
      expect(actions).toContain('memory.read');
      expect(actions).toContain('vault.export');
      expect(actions).toContain('vault.delete_all');
      expect(JSON.stringify(audit)).not.toContain('sk-test-not-a-real-key');
    } finally {
      await server.close();
      app.close();
    }
  });
});

describe('vault over MCP', () => {
  it('lets a tool read only what its pass allows, propose but not write, and stops on revoke', async () => {
    const { app, server, api } = await setup();
    try {
      await app.vault.create({ content: 'Works as a product designer in Lisbon', domain: 'work', source: { type: 'user' } });
      await app.vault.create({ content: 'Has a peanut allergy', domain: 'health', source: { type: 'user' } });
      await app.vault.create({ content: 'Designer salary note kept private', domain: 'work', visibility: 'private', source: { type: 'user' } });

      // No token, or a made-up one: no connection.
      const anon = mcpClient(server.origin, undefined);
      await expect(anon.client.connect(anon.transport)).rejects.toThrow();
      const fake = mcpClient(server.origin, 'hn_made_up');
      await expect(fake.client.connect(fake.transport)).rejects.toThrow();

      // The owner issues a pass on the Passes page; the token is shown once.
      const issued = (await (await api('/api/passes', { method: 'POST', body: JSON.stringify({ holder_name: 'My editor', domains: ['work'], can_propose: true }) })).json()) as any;
      expect(issued.token).toMatch(/^hn_/);
      expect(JSON.stringify((await (await api('/api/passes')).json()) as any)).not.toContain(issued.token);

      const { client, transport } = mcpClient(server.origin, issued.token);
      await client.connect(transport);
      const tools = (await client.listTools()).tools.map((t) => t.name).sort();
      expect(tools).toEqual(['memory_get', 'memory_propose', 'memory_search']);

      const found = await client.callTool({ name: 'memory_search', arguments: { query: 'designer Lisbon allergy salary' } });
      const text = textOf(found);
      expect(text).toContain('product designer');
      expect(text).not.toContain('peanut'); // locked domain
      expect(text).not.toContain('salary'); // private: never leaves the vault

      // A write is only a suggestion.
      const before = app.vault.count();
      const proposed = await client.callTool({ name: 'memory_propose', arguments: { content: 'Uses Figma daily', domain: 'work' } });
      expect(proposed.isError).toBeFalsy();
      expect(app.vault.count()).toBe(before);
      expect(app.proposals.pendingCount()).toBe(1);
      // A suggestion may land in a locked domain (the owner decides), but once approved the tool
      // still cannot read it back: suggesting is not a way to see more.
      const locked = await client.callTool({ name: 'memory_propose', arguments: { content: 'Takes vitamin D in winter', domain: 'health' } });
      expect(locked.isError).toBeFalsy();
      const pending = app.proposals.list('pending');
      expect(pending).toHaveLength(2);
      await app.proposals.approve(pending.find((x) => x.domain === 'health')!.id);
      const reread = await client.callTool({ name: 'memory_search', arguments: { query: 'vitamin D winter' } });
      expect(textOf(reread)).not.toContain('vitamin');

      // The reads are on record, under the tool's name.
      const reads = app.audit.list({ action: 'memory.read' }).items;
      expect(reads.some((a) => a.actor.includes(issued.pass.id))).toBe(true);

      // Revoked: the very next call fails.
      await api(`/api/passes/${issued.pass.id}/revoke`, { method: 'POST', body: '{}' });
      let refused = false;
      try {
        const again = await client.callTool({ name: 'memory_search', arguments: { query: 'designer' } });
        refused = again.isError === true && !textOf(again).includes('product designer');
      } catch {
        refused = true;
      }
      expect(refused).toBe(true);
      await client.close().catch(() => undefined);
      const late = mcpClient(server.origin, issued.token);
      await expect(late.client.connect(late.transport)).rejects.toThrow();
    } finally {
      await server.close();
      app.close();
    }
  });
});
