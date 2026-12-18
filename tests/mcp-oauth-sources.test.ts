import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, makeApp, serverSetup, tempDir } from './helpers.js';
import { oauthGate } from './mock-agents.js';
import { startServer } from '../src/node/http/server.js';

afterAll(cleanup);

describe('outside tools that want a sign-in on their own website', () => {
  it('hands the owner the sign-in address, accepts only its own one-time return, and keeps the sign-in going', async () => {
    // The product: a second copy of this app's memory server, behind a sign-in gate.
    const outside = await makeApp();
    await outside.vault.create({ content: 'Project Lantern ships on Friday.', domain: 'work' });
    const pass = outside.passes.issue({ holder_type: 'tool', holder_name: 'Reader', domains: ['work'], with_token: true });
    const uiDir = tempDir();
    fs.writeFileSync(path.join(uiDir, 'index.html'), '<!doctype html>');
    const outsideServer = await startServer(outside, { uiDir });
    const gate = await oauthGate({ origin: outsideServer.origin, token: pass.token! });

    const { app, server, api } = await serverSetup();
    try {
      // A token and a website sign-in do not go together.
      expect((await api('POST', '/api/connectors/tools', { entry_id: 'notis', url: `${gate.origin}/mcp`, oauth: true, token: 'x' })).status).toBe(400);
      const made = await api('POST', '/api/connectors/tools', { entry_id: 'notis', url: `${gate.origin}/mcp`, oauth: true });
      expect(made.status).toBe(200);
      expect(made.json).toMatchObject({ transport: 'http', auth: 'oauth', link: { route: 'source', ref_type: 'source' } });
      const id = made.json.id;
      const check = async () => (await api('POST', `/api/links/${made.json.link.id}/test`, {})).json;

      // Before signing in: nothing can be read, and the check says what is missing.
      expect(await check()).toEqual({ ok: false, code: 'source.signin' });
      expect((await api('GET', `/api/connectors/tools/${id}/tools`)).status).toBeGreaterThanOrEqual(400);
      expect(gate.counts.mcp).toBe(0);

      // The owner presses "sign in": the app returns the product's own sign-in address and opens nothing itself.
      const begin = await api('POST', `/api/connectors/tools/${id}/signin`, {});
      expect(begin.status).toBe(200);
      expect(begin.json.signed_in).toBe(false);
      const signInAt = new URL(begin.json.url);
      expect(signInAt.origin).toBe(gate.origin);
      expect(signInAt.pathname).toBe('/authorize');
      expect(signInAt.searchParams.get('redirect_uri')).toBe(`${server.origin}/oauth/callback`);
      expect(signInAt.searchParams.get('code_challenge_method')).toBe('S256');
      expect(signInAt.searchParams.get('state')!.length).toBeGreaterThan(30);

      // A return that this app did not start is refused, and changes nothing.
      const forged = await fetch(`${server.origin}/oauth/callback?code=stolen&state=made-up`);
      expect(forged.status).toBe(400);
      expect((await api('GET', `/api/connectors/tools/${id}`)).json.signed_in).toBe(false);
      expect((await fetch(`${server.origin}/oauth/callback?code=x&state=y`, { method: 'POST' })).status).toBe(405);

      // The owner signs in on the product's site; the browser is sent back here with a one-time code.
      const site = await fetch(signInAt, { redirect: 'manual' });
      expect(site.status).toBe(302);
      const back = site.headers.get('location')!;
      expect(back.startsWith(`${server.origin}/oauth/callback?`)).toBe(true);
      const done = await fetch(back);
      expect(done.status).toBe(200);
      expect(await done.text()).toContain('Signed in');
      expect(done.headers.get('content-security-policy')).toContain("default-src 'none'");
      // The same return cannot be used twice.
      expect((await fetch(back)).status).toBe(400);
      expect(gate.counts.code).toBe(1);

      // Signed in. What was issued is kept with the secrets: not in the listing, not in the settings table.
      const listed = await api('GET', `/api/connectors/tools/${id}`);
      expect(listed.json.signed_in).toBe(true);
      expect(JSON.stringify(listed.json)).not.toMatch(/at-|rt-|code-/);
      expect(JSON.stringify(app.db.prepare('SELECT value FROM settings').all())).not.toMatch(/at-[0-9a-f]|rt-[0-9a-f]/);
      expect(app.audit.list({ limit: 30 }).items.some((a) => a.action === 'connector.signin')).toBe(true);
      expect(JSON.stringify(app.audit.list({ limit: 30 }).items)).not.toMatch(/at-[0-9a-f]|rt-[0-9a-f]|code-[0-9a-f]/);

      // Now its tools can be listed and one fixed tool read, as with any outside tool.
      const tools = (await api('GET', `/api/connectors/tools/${id}/tools`)).json.tools;
      expect(tools.map((t: any) => t.name).sort()).toEqual(['memory_get', 'memory_propose', 'memory_search']);
      expect((await api('PUT', `/api/connectors/tools/${id}`, { tool: 'memory_search', args: { query: 'Lantern' }, enabled: true })).status).toBe(200);
      expect((await app.sources.read(id, 'owner')).join(' ')).toContain('Project Lantern ships on Friday');
      expect(await check()).toMatchObject({ ok: true, code: 'source.ok' });

      // When the short-lived token runs out, it is renewed without the owner; nothing is opened.
      gate.expireAccess();
      expect((await app.sources.read(id, 'owner')).join(' ')).toContain('Project Lantern');
      expect(gate.counts.refreshed).toBe(1);

      // When the product has signed this app out, a read fails and asks for a new sign-in. It does not start one.
      gate.revokeAll();
      await expect(app.sources.read(id, 'owner')).rejects.toThrow();
      expect((await check()).ok).toBe(false);
      expect(gate.counts.code).toBe(1);

      // Signing in again works; signing out here forgets what was kept; removing the tool removes it all.
      const again = await api('POST', `/api/connectors/tools/${id}/signin`, {});
      expect(again.json.signed_in).toBe(false);
      const back2 = (await fetch(again.json.url, { redirect: 'manual' })).headers.get('location')!;
      expect((await fetch(back2)).status).toBe(200);
      expect((await app.sources.read(id, 'owner')).join(' ')).toContain('Project Lantern');
      expect((await api('POST', `/api/connectors/tools/${id}/signout`, {})).status).toBe(200);
      expect((await api('GET', `/api/connectors/tools/${id}`)).json.signed_in).toBe(false);
      expect((await api('DELETE', `/api/links/${made.json.link.id}`)).status).toBe(200);
      expect(app.sources.list()).toEqual([]);
    } finally {
      await server.close();
      app.close();
      await gate.close();
      await outsideServer.close();
      outside.close();
    }
  });

  it('refuses a website sign-in for a tool that takes a token or runs as a command', async () => {
    const { app, server, api } = await serverSetup();
    try {
      const plainTool = await api('POST', '/api/connectors/tools', { name: 'Plain', link: true, url: 'https://tools.example.com/mcp' });
      expect((await api('POST', `/api/connectors/tools/${plainTool.json.id}/signin`, {})).status).toBe(502);
      expect((await api('POST', '/api/connectors/tools/src_nope/signin', {})).status).toBe(404);
    } finally {
      await server.close();
      app.close();
    }
  });
});
