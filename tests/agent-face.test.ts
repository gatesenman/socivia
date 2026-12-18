import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, makeApp, ScriptedProvider, serverSetup } from './helpers.js';
import { createApp } from '../src/node/app.js';
import { AcpAgent, promptText } from '../src/node/interop/adapters/acp-agent.js';
import { readRunInput } from '../src/node/interop/adapters/agui.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hn-acp-'));
afterAll(() => {
  cleanup();
  fs.rmSync(home, { recursive: true, force: true });
});

function scripted(app: Awaited<ReturnType<typeof makeApp>>) {
  const model = new ScriptedProvider('scripted');
  app.router.register(model);
  app.router.setDefaultPartner('scripted');
  return model;
}

describe('this node answering as one agent', () => {
  it('uses a memory only when both the calling program and the answering partner may see it', async () => {
    const app = await makeApp();
    try {
      const model = scripted(app);
      model.reply = () => 'Here you go. <remember domain="work">should not be stored</remember>';
      await app.vault.create({ content: 'Project Falcon ships in March.', domain: 'work' });
      await app.vault.create({ content: 'Falcon budget diary, private.', domain: 'work', visibility: 'local' });
      await app.vault.create({ content: 'Falcon stress gives me headaches.', domain: 'health' });
      await app.vault.create({ content: 'Falcon is also my cat.', domain: 'life' });
      // The program may see work and health; the partner's own pass (the default) leaves health out.
      const { pass } = app.passes.issue({ holder_type: 'tool', holder_name: 'My editor', domains: ['work', 'health'], with_token: true });

      const out = await app.face.answer(pass, { text: 'Tell me about Falcon', via: 'acp' });
      const seen = model.lastPrompt();
      expect(seen).toContain('ships in March');
      expect(seen).not.toContain('budget diary');
      expect(seen).not.toContain('headaches');
      expect(seen).not.toContain('my cat');
      expect(seen).toContain('My editor');
      expect(out).toMatchObject({ text: 'Here you go.', partner: 'scripted', memories_used: 1 });
      expect(app.proposals.pendingCount()).toBe(0);
      const actions = app.audit.list({ limit: 20 }).items.map((a) => a.action);
      expect(actions).toContain('agent.answer');
      expect(actions).toContain('send.model');

      app.passes.revoke(pass.id);
      await expect(app.face.answer(pass, { text: 'again', via: 'acp' })).rejects.toThrow(/revoked/);
    } finally {
      app.close();
    }
  });
});

describe('ACP, the agent side', () => {
  const make = (answer: (text: string) => Promise<string>) => {
    const out: any[] = [];
    const agent = new AcpAgent({ info: { name: 'homenode', title: 'Test', version: '0' }, write: (m) => out.push(m), answer: (text) => answer(text) });
    return { agent, out, call: (m: object) => agent.handle(JSON.stringify({ jsonrpc: '2.0', ...m })) };
  };

  it('follows the protocol: initialize, new session, prompt, update, end of turn', async () => {
    const { agent, out, call } = make(async (text) => `echo: ${text}`);
    await call({ id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    expect(out[0].result).toMatchObject({ protocolVersion: 1, agentInfo: { name: 'homenode' }, authMethods: [] });
    expect(out[0].result.agentCapabilities.loadSession).toBe(false);
    await call({ id: 1, method: 'session/new', params: { cwd: '/tmp', mcpServers: [] } });
    const sessionId = out[1].result.sessionId;
    expect(sessionId).toMatch(/^sess_/);
    await call({ id: 2, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'hello' }, { type: 'resource_link', uri: 'file:///a.txt', name: 'a.txt' }] } });
    expect(out[2]).toMatchObject({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text' } } } });
    expect(out[2].params.update.content.text).toContain('echo: hello');
    expect(out[2].params.update.content.text).toContain('a.txt');
    expect(out[3]).toMatchObject({ id: 2, result: { stopReason: 'end_turn' } });

    // Errors use the standard codes; a notification never gets a reply.
    await agent.handle('{not json');
    expect(out[4].error.code).toBe(-32700);
    await call({ id: 3, method: 'fs/read_text_file', params: {} });
    expect(out[5].error.code).toBe(-32601);
    await call({ id: 4, method: 'session/prompt', params: { sessionId: 'nope', prompt: [{ type: 'text', text: 'x' }] } });
    expect(out[6].error.code).toBe(-32602);
    await call({ method: 'session/cancel', params: { sessionId } });
    expect(out).toHaveLength(7);
  });

  it('ends a cancelled turn as cancelled and a refused one as a refusal', async () => {
    let release!: (v: string) => void;
    const { out, call } = make(() => new Promise<string>((r) => (release = r)));
    await call({ id: 1, method: 'session/new', params: {} });
    const sessionId = out[0].result.sessionId;
    const running = call({ id: 2, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'long job' }] } });
    await call({ id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'second' }] } });
    expect(out[1].error.code).toBe(-32600);
    await call({ method: 'session/cancel', params: { sessionId } });
    release('too late');
    await running;
    expect(out[2]).toMatchObject({ id: 2, result: { stopReason: 'cancelled' } });
    expect(out.some((m) => m.method === 'session/update')).toBe(false);

    const refusing = make(async () => {
      throw Object.assign(new Error('no'), { code: 'refused' });
    });
    await refusing.call({ id: 1, method: 'session/new', params: {} });
    await refusing.call({ id: 2, method: 'session/prompt', params: { sessionId: refusing.out[0].result.sessionId, prompt: [{ type: 'text', text: 'x' }] } });
    expect(refusing.out[1]).toMatchObject({ result: { stopReason: 'refusal' } });
    expect(promptText([{ type: 'resource', resource: { uri: 'file:///n.md', text: 'notes' } }])).toContain('notes');
  });

  it('runs as a child program over stdin and stdout, bound to one pass', async () => {
    const app = await createApp({ dataDir: home });
    const issued = app.passes.issue({ holder_type: 'tool', holder_name: 'Editor', domains: ['work'], with_token: true });
    app.close();
    const entry = path.resolve(__dirname, '../dist/node/acp/stdio.js');
    expect(fs.existsSync(entry), 'run `npm run build` first').toBe(true);
    const child = spawn(process.execPath, [entry], { env: { ...process.env, HOMENODE_HOME: home, HOMENODE_PASS_TOKEN: issued.token! }, stdio: ['pipe', 'pipe', 'pipe'] });
    const lines: any[] = [];
    const waiters: (() => void)[] = [];
    readline.createInterface({ input: child.stdout }).on('line', (l) => {
      lines.push(JSON.parse(l)); // every line on stdout must be a protocol message
      waiters.splice(0).forEach((w) => w());
    });
    const until = async (test: () => boolean) => {
      const end = Date.now() + 15000;
      while (!test()) {
        if (Date.now() > end) throw new Error('timed out waiting for the agent');
        await new Promise<void>((r) => { waiters.push(r); setTimeout(r, 200); });
      }
    };
    const say = (m: object) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
    say({ id: 1, method: 'initialize', params: { protocolVersion: 1 } });
    say({ id: 2, method: 'session/new', params: { cwd: home, mcpServers: [] } });
    await until(() => lines.some((l) => l.id === 2));
    const sessionId = lines.find((l) => l.id === 2).result.sessionId;
    say({ id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'Hello there' }] } });
    await until(() => lines.some((l) => l.id === 3));
    expect(lines.find((l) => l.id === 1).result.protocolVersion).toBe(1);
    expect(lines.find((l) => l.method === 'session/update').params.update.content.text.length).toBeGreaterThan(0);
    expect(lines.find((l) => l.id === 3).result.stopReason).toBe('end_turn');
    child.stdin.end();
    const code = await new Promise((r) => child.on('exit', r));
    expect(code).toBe(0);

    // A wrong token never starts.
    const bad = spawn(process.execPath, [entry], { env: { ...process.env, HOMENODE_HOME: home, HOMENODE_PASS_TOKEN: 'hn_wrong' }, stdio: ['pipe', 'pipe', 'pipe'] });
    expect(await new Promise((r) => bad.on('exit', r))).toBe(2);
  }, 40000);
});

describe('AG-UI, the agent side', () => {
  it('answers a run as a stream of protocol events, and only with a valid pass token', async () => {
    const { app, server, api } = await serverSetup();
    try {
      const model = scripted(app);
      model.reply = () => 'x'.repeat(900);
      const made = await api('POST', '/api/links/pass', { name: 'My front end', route: 'agui' });
      expect(made.json.link.route).toBe('agui');
      const post = (token: string | null, body: unknown) =>
        fetch(`${server.origin}/agui`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });

      expect((await post(null, {})).status).toBe(401);
      expect((await post('hn_nope', {})).status).toBe(401);
      expect((await post(made.json.token, { messages: [] })).status).toBe(400);

      const res = await post(made.json.token, { threadId: 'th1', runId: 'run1', messages: [{ id: 'a', role: 'user', content: 'First question' }, { id: 'b', role: 'assistant', content: 'First answer' }, { id: 'c', role: 'user', content: [{ type: 'text', text: 'Second question' }] }], tools: [], context: [], state: {}, forwardedProps: {} });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/event-stream');
      const events = (await res.text()).split('\n\n').filter(Boolean).map((f) => JSON.parse(f.replace(/^data: /, '')));
      expect(events.map((e) => e.type)).toEqual(['RUN_STARTED', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END', 'RUN_FINISHED']);
      expect(events[0]).toMatchObject({ threadId: 'th1', runId: 'run1' });
      expect(events[1].role).toBe('assistant');
      expect(events.filter((e) => e.type === 'TEXT_MESSAGE_CONTENT').map((e) => e.delta).join('')).toBe('x'.repeat(900));
      expect(new Set(events.slice(1, 6).map((e) => e.messageId)).size).toBe(1);
      expect(model.requests.at(-1)!.messages.map((m) => m.content)).toEqual(['First question', 'First answer', 'Second question']);

      // Another web page cannot call in, and a disconnected front end is cut off at once.
      expect((await fetch(`${server.origin}/agui`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://example.com', authorization: `Bearer ${made.json.token}` }, body: '{}' })).status).toBe(403);
      await api('DELETE', `/api/links/${made.json.link.id}`);
      expect((await post(made.json.token, { messages: [{ role: 'user', content: 'hi' }] })).status).toBe(401);
      expect(readRunInput({ messages: [{ role: 'assistant', content: 'only me' }] })).toBeNull();
    } finally {
      await server.close();
      app.close();
    }
  });
});
