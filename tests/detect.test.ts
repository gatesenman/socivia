import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, makeApp, serverSetup, tempDir } from './helpers.js';
import { a2aAgentV0, a2aAgentV1, json, mockServer, openAiAgent } from './mock-agents.js';
import { Detector, splitCommand } from '../src/node/interop/detect.js';
import { startServer } from '../src/node/http/server.js';

afterAll(cleanup);

describe('paste what you have: an address, an email address or a command', () => {
  it('splits a command line into words without running or expanding anything', () => {
    expect(splitCommand('npx -y some-server --root "/home/me/My Notes"')).toEqual(['npx', '-y', 'some-server', '--root', '/home/me/My Notes']);
    expect(splitCommand("agent -m 'it''s $(whoami)' \"\" a\\ b")).toEqual(['agent', '-m', 'its $(whoami)', '', 'a b']);
    expect(splitCommand('  ')).toEqual([]);
    expect(splitCommand('agent "open')).toBeNull();
  });

  it('reads an email address and a command by their shape alone', async () => {
    const d = new Detector([
      async () => {
        throw new Error('no probe may run for these');
      },
    ]);
    expect(await d.detect(' helper@agents.example.com ')).toEqual({ kind: 'email', hits: [{ route: 'email', confidence: 'sure', config: { address: 'helper@agents.example.com' } }] });

    const tools = await d.detect('npx -y @example/notes-mcp --stdio');
    expect(tools.kind).toBe('command');
    expect(tools.hits.map((h) => h.route)).toEqual(['source', 'command']);
    expect(tools.hits[0].config).toEqual({ command: ['npx', '-y', '@example/notes-mcp', '--stdio'] });

    const agent = await d.detect('mybot ask --quiet');
    expect(agent.hits.map((h) => h.route)).toEqual(['command', 'source']);
    // The message goes in as the last word unless the owner already said where.
    expect(agent.hits[0].config).toEqual({ argv: ['mybot', 'ask', '--quiet', '{prompt}'] });
    expect((await d.detect('mybot -m {prompt} --json')).hits[0].config).toEqual({ argv: ['mybot', '-m', '{prompt}', '--json'] });

    expect((await d.detect('')).problem).toMatch(/Paste/);
    expect((await d.detect('agent "open')).problem).toMatch(/quote/);
    expect((await d.detect('x'.repeat(2001))).problem).toMatch(/too long/);
    expect((await d.detect(`a ${'x'.repeat(501)}`)).problem).toMatch(/too long/);
  });

  it('refuses an address it may not look at, before any probe runs', async () => {
    let ran = 0;
    const d = new Detector([async () => (ran++, null)]);
    expect(await d.detect('http://agent.example.com/v1')).toMatchObject({ kind: 'address', hits: [], problem: expect.stringMatching(/https/) });
    expect(await d.detect('https://me:secret@agent.example.com/')).toMatchObject({ kind: 'address', hits: [], problem: expect.stringMatching(/name and password/) });
    expect(await d.detect('ftp://agent.example.com/')).toMatchObject({ kind: 'address', hits: [] });
    expect(ran).toBe(0);
  });

  it('asks every probe side by side, puts the surest first and always offers the plain HTTP form last', async () => {
    const d = new Detector([
      async () => ({ route: 'openai', confidence: 'likely', config: {}, needs: 'key' }),
      async () => {
        throw new Error('a probe that breaks is the same as one that finds nothing');
      },
      async () => null,
      async (t) => ({ route: 'a2a', confidence: 'sure', config: { url: t.url.toString() } }),
    ]);
    const out = await d.detect('https://agent.example.com/x');
    expect(out.hits.map((h) => `${h.route}:${h.confidence}`)).toEqual(['a2a:sure', 'openai:likely', 'http:fallback']);
    expect(out.hits.at(-1)!.config).toEqual({ url: 'https://agent.example.com/x' });
  });

  it('recognises an A2A agent by its card, old and new style', async () => {
    const old = await a2aAgentV0();
    const one = await a2aAgentV1();
    const { app, server, api } = await serverSetup();
    try {
      const a = await api('POST', '/api/interop/detect', { input: old.origin });
      expect(a.status).toBe(200);
      expect(a.json.kind).toBe('address');
      expect(a.json.hits[0]).toMatchObject({ route: 'a2a', confidence: 'sure', name: 'Mock A2A agent', config: { url: `${old.origin}/` } });
      expect(a.json.hits.at(-1)).toMatchObject({ route: 'http', confidence: 'fallback' });
      // Looking sent no message: only reads of the card and the other protocols' opening questions.
      expect(old.requests.some((r) => r.url === '/rpc')).toBe(false);

      const b = await api('POST', '/api/interop/detect', { input: `${one.origin}/.well-known/agent-card.json` });
      expect(b.json.hits[0]).toMatchObject({ route: 'a2a', confidence: 'sure', name: 'Mock A2A one' });

      // What was found can be saved as it is and then answers.
      const made = await api('POST', '/api/custom-partners', { name: 'Found', kind: 'a2a', config: a.json.hits[0].config });
      expect(made.status).toBe(200);
      expect((await api('POST', `/api/custom-partners/${made.json.partner.id}/test`, {})).json.ok).toBe(true);
    } finally {
      await server.close();
      app.close();
      await old.close();
      await one.close();
    }
  });

  it('recognises the OpenAI format, says when a key is needed, and sends a typed key only to that address', async () => {
    const open = await openAiAgent({ models: ['only-one'] });
    const locked = await openAiAgent({ key: 'sk-test', models: ['a', 'b'] });
    const plain = await mockServer((_req, res) => json(res, 404, { detail: 'nothing here' }));
    const { app, server, api } = await serverSetup();
    try {
      const a = await api('POST', '/api/interop/detect', { input: `${open.origin}/v1/chat/completions` });
      // With one model on offer, it is filled in.
      expect(a.json.hits[0]).toEqual({ route: 'openai', confidence: 'sure', config: { baseUrl: `${open.origin}/v1`, model: 'only-one' } });

      const b = await api('POST', '/api/interop/detect', { input: `${locked.origin}/v1` });
      expect(b.json.hits[0]).toMatchObject({ route: 'openai', confidence: 'likely', needs: 'key' });
      const c = await api('POST', '/api/interop/detect', { input: `${locked.origin}/v1`, key: 'sk-test' });
      expect(c.json.hits[0]).toEqual({ route: 'openai', confidence: 'sure', config: { baseUrl: `${locked.origin}/v1`, model: '' } });
      expect(open.requests.every((r) => r.headers.authorization === undefined)).toBe(true);
      // A look never keeps the key.
      expect(JSON.stringify(app.db.prepare('SELECT value FROM settings').all())).not.toContain('sk-test');

      // Nothing recognisable: only the describe-it-yourself form is offered.
      const n = await api('POST', '/api/interop/detect', { input: `${plain.origin}/api/run` });
      expect(n.json.hits).toEqual([{ route: 'http', confidence: 'fallback', config: { url: `${plain.origin}/api/run` } }]);
      expect(plain.requests.every((r) => !r.raw.includes('memory'))).toBe(true);
    } finally {
      await server.close();
      app.close();
      await open.close();
      await locked.close();
      await plain.close();
    }
  });

  it('recognises an MCP server, here a second copy of this app, with and without its key', async () => {
    const outside = await makeApp();
    const pass = outside.passes.issue({ holder_type: 'tool', holder_name: 'Reader', domains: ['work'], can_propose: false, with_token: true });
    const uiDir = tempDir();
    fs.writeFileSync(path.join(uiDir, 'index.html'), '<!doctype html>');
    const other = await startServer(outside, { uiDir });
    const { app, server, api } = await serverSetup();
    try {
      const noKey = await api('POST', '/api/interop/detect', { input: `${other.origin}/mcp` });
      const src = noKey.json.hits.find((h: any) => h.route === 'source');
      expect(src).toMatchObject({ confidence: 'likely', config: { url: `${other.origin}/mcp` } });
      expect(['key', 'signin']).toContain(src.needs);

      const withKey = await api('POST', '/api/interop/detect', { input: other.origin, key: pass.token });
      // Given only the host, the usual /mcp path is tried as well.
      expect(withKey.json.hits[0]).toMatchObject({ route: 'source', confidence: 'sure', config: { url: `${other.origin}/mcp` } });
      // Looking read nothing from the other vault.
      expect(outside.audit.list({ action: 'recall' }).total).toBe(0);
    } finally {
      await server.close();
      await other.close();
      app.close();
      outside.close();
    }
  });
});
