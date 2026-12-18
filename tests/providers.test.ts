import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanup, makeApp } from './helpers.js';
import { ProviderError } from '../src/node/interop/model.js';

/**
 * A stand-in for the four vendors' HTTP APIs, on this machine. It checks that each adapter sends
 * the request shape the vendor documents and reads the reply correctly. It does not prove the
 * real services accept the owner's key; only a real key can show that.
 */
interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}
const seen: Seen[] = [];
let server: http.Server;
let base = '';
let anthropicMode: 'ok' | 'refusal' | 'auth' = 'ok';

function sse(res: http.ServerResponse, events: [string, unknown][]) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [name, data] of events) res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  res.end();
}

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : null;
    seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const url = req.url ?? '';
    // ---- Claude ----
    if (url.startsWith('/v1/messages')) {
      if (anthropicMode === 'auth') return json(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
      const refusal = anthropicMode === 'refusal';
      return sse(res, [
        ['message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 42, output_tokens: 1 } } }],
        ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
        ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: refusal ? '' : 'Hello from ' } }],
        ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: refusal ? '' : 'Claude' } }],
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        ['message_delta', { type: 'message_delta', delta: { stop_reason: refusal ? 'refusal' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 7 } }],
        ['message_stop', { type: 'message_stop' }],
      ]);
    }
    // ---- GPT ----
    if (url === '/v1/chat/completions') {
      if (req.headers.authorization !== 'Bearer key-openai') return json(401, { error: { message: 'Incorrect API key provided' } });
      return json(200, { model: body.model, choices: [{ message: { role: 'assistant', content: 'Hello from GPT' } }], usage: { prompt_tokens: 30, completion_tokens: 5 } });
    }
    if (url === '/v1/models') return json(200, { data: [{ id: 'gpt-b' }, { id: 'gpt-a' }] });
    // ---- Gemini ----
    if (url.startsWith('/v1beta/models/') && url.includes(':generateContent')) {
      return json(200, { candidates: [{ content: { parts: [{ text: 'thinking…', thought: true }, { text: 'Hello from Gemini' }] } }], usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 4, thoughtsTokenCount: 3 }, modelVersion: 'gemini-test' });
    }
    if (url.startsWith('/v1beta/models')) return json(200, { models: [{ name: 'models/gemini-test', displayName: 'Gemini Test', supportedGenerationMethods: ['generateContent'] }, { name: 'models/embed-only', supportedGenerationMethods: ['embedContent'] }] });
    // ---- Ollama ----
    if (url === '/api/chat') return json(200, { model: body.model, message: { role: 'assistant', content: 'Hello from the local model' }, prompt_eval_count: 12, eval_count: 6 });
    if (url === '/api/tags') return json(200, { models: [{ name: 'llama-test:latest' }] });
    json(404, { error: 'not found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  cleanup();
});

const req = { system: 'You are a partner.', messages: [{ role: 'user' as const, content: 'Hi' }, { role: 'assistant' as const, content: 'Hello' }, { role: 'user' as const, content: 'Again' }] };
const last = (path: string) => seen.filter((s) => s.url.startsWith(path)).at(-1)!;

describe('vendor adapters, against a local stand-in', () => {
  it('Claude: official SDK, streaming, refusal fallback on, key in the header only', async () => {
    const app = await makeApp();
    app.router.updateSettings('anthropic', { baseUrl: base, enabled: true });
    expect(app.router.get('anthropic').configured()).toBe(false);
    await expect(app.router.get('anthropic').chat(req)).rejects.toMatchObject({ code: 'not_configured' });
    app.router.setKey('anthropic', 'key-anthropic');
    expect(app.router.get('anthropic').configured()).toBe(true);

    anthropicMode = 'ok';
    const out = await app.router.get('anthropic').chat(req);
    expect(out).toMatchObject({ text: 'Hello from Claude', tokensIn: 42, tokensOut: 7 });
    const sent = last('/v1/messages');
    // The SDK decides which auth header carries the key; it must be in a header and nowhere else.
    expect(`${sent.headers['x-api-key'] ?? ''} ${sent.headers.authorization ?? ''}`).toContain('key-anthropic');
    expect(sent.url).not.toContain('key-anthropic');
    expect(sent.body.stream).toBe(true);
    expect(sent.body.system).toBe('You are a partner.');
    expect(sent.body.messages).toHaveLength(3);
    expect(sent.body.model).toBe(app.router.get('anthropic').currentModel());
    expect(sent.body.fallbacks).toBe('default');
    expect(String(sent.headers['anthropic-beta'])).toContain('server-side-fallback-2026-07-01');
    expect(sent.body.thinking).toBeUndefined();
    expect(sent.body.temperature).toBeUndefined();
    expect(JSON.stringify(sent.body)).not.toContain('key-anthropic');

    anthropicMode = 'refusal';
    await expect(app.router.get('anthropic').chat(req)).rejects.toMatchObject({ code: 'refused' });
    anthropicMode = 'auth';
    const err = await app.router.get('anthropic').chat(req).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.code).toBe('auth');
    expect(err.message).not.toContain('key-anthropic');
    anthropicMode = 'ok';
    app.close();
  });

  it('GPT: chat completions shape, bearer key, wrong key reported as such', async () => {
    const app = await makeApp();
    app.router.updateSettings('openai', { baseUrl: base, enabled: true, model: 'gpt-a' });
    app.router.setKey('openai', 'key-openai');
    const out = await app.router.get('openai').chat({ ...req, maxTokens: 500 });
    expect(out).toMatchObject({ text: 'Hello from GPT', model: 'gpt-a', tokensIn: 30, tokensOut: 5 });
    const sent = last('/v1/chat/completions');
    expect(sent.body.messages[0]).toEqual({ role: 'system', content: 'You are a partner.' });
    expect(sent.body.messages).toHaveLength(4);
    expect(sent.body.max_completion_tokens).toBe(500);
    expect((await app.router.get('openai').listModels()).map((m) => m.id)).toEqual(['gpt-a', 'gpt-b']);
    app.router.setKey('openai', 'wrong');
    await expect(app.router.get('openai').chat(req)).rejects.toMatchObject({ code: 'auth' });
    app.close();
  });

  it('Gemini: generateContent shape, key in a header not the address, thoughts left out', async () => {
    const app = await makeApp();
    app.router.updateSettings('gemini', { baseUrl: base, enabled: true, model: 'gemini-test' });
    app.router.setKey('gemini', 'key-gemini');
    const out = await app.router.get('gemini').chat(req);
    expect(out).toMatchObject({ text: 'Hello from Gemini', tokensIn: 20, tokensOut: 7 });
    const sent = last('/v1beta/models/gemini-test:generateContent');
    expect(sent.headers['x-goog-api-key']).toBe('key-gemini');
    expect(sent.url).not.toContain('key-gemini');
    expect(sent.body.systemInstruction.parts[0].text).toBe('You are a partner.');
    expect(sent.body.contents.map((c: any) => c.role)).toEqual(['user', 'model', 'user']);
    expect((await app.router.get('gemini').listModels()).map((m) => m.id)).toEqual(['gemini-test']);
    app.close();
  });

  it('local model (Ollama): no key, runs locally, model list from the local server', async () => {
    const app = await makeApp();
    const p = app.router.get('ollama');
    expect(p.runsLocally).toBe(true);
    app.router.updateSettings('ollama', { baseUrl: base, enabled: true, model: 'llama-test:latest' });
    expect(p.configured()).toBe(true);
    const out = await p.chat(req);
    expect(out).toMatchObject({ text: 'Hello from the local model', tokensIn: 12, tokensOut: 6 });
    expect(last('/api/chat').body.stream).toBe(false);
    expect((await p.listModels()).map((m) => m.id)).toEqual(['llama-test:latest']);
    app.close();
  });

  it('one conversation across all four, with the same memories and one ledger', async () => {
    const app = await makeApp();
    for (const [id, model] of [['anthropic', ''], ['openai', 'gpt-a'], ['gemini', 'gemini-test'], ['ollama', 'llama-test:latest']] as const) {
      app.router.updateSettings(id, { baseUrl: base, enabled: true, ...(model ? { model } : {}) });
      if (id !== 'ollama') app.router.setKey(id, `key-${id}`);
    }
    await app.vault.create({ content: 'Is planning a trip to Kyoto in spring', domain: 'life', source: { type: 'user' } });
    let conversationId: string | null = null;
    const replies: string[] = [];
    for (const partner of ['anthropic', 'openai', 'gemini', 'ollama']) {
      const r = await app.chat.send({ conversationId, text: 'What do you know about my Kyoto trip?', partner });
      conversationId = r.conversation.id;
      replies.push(r.assistant.content);
      expect(r.memories_used.length).toBe(1);
    }
    expect(replies).toEqual(['Hello from Claude', 'Hello from GPT', 'Hello from Gemini', 'Hello from the local model']);
    // The last partner saw the whole conversation so far, and the memory.
    const sent = last('/api/chat').body;
    expect(sent.messages.length).toBe(1 + 7);
    expect(sent.messages[0].content).toContain('Kyoto in spring');
    const week = app.ledger.week();
    expect(week.by_provider.map((p) => p.provider).sort()).toEqual(['anthropic', 'gemini', 'ollama', 'openai']);
    expect(week.by_provider.find((p) => p.provider === 'ollama')!.cost_usd).toBe(0);
    app.close();
  });
});
