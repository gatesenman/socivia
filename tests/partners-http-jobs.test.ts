import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanup, serverSetup } from './helpers.js';
import { json, mockServer } from './mock-agents.js';
import { HTTP_TIMING } from '../src/node/interop/adapters/http.js';

beforeAll(() => {
  HTTP_TIMING.pollMs = 20;
});
afterAll(cleanup);

const sse = (res: import('node:http').ServerResponse, events: string[]) => res.writeHead(200, { 'content-type': 'text/event-stream' }).end(events.map((e) => `data: ${e}\n\n`).join(''));

describe('an HTTP agent that answers later, or in a stream', () => {
  it('starts a job, asks how it stands until it ends and reads the answer', async () => {
    const looks = new Map<string, number>();
    const agent = await mockServer((req, res) => {
      if (req.headers.authorization !== 'Bearer job-key') return json(res, 401, { error: 'no' });
      if (req.method === 'POST' && req.url === '/v1/runs') return json(res, 200, { run: { id: 'r 1/x', state: 'queued' } });
      if (req.method === 'POST' && req.url === '/v1/fails') return json(res, 200, { id: 'f1' });
      if (req.method === 'POST' && req.url === '/v1/noid') return json(res, 200, { accepted: true });
      if (req.method === 'POST' && req.url === '/v1/threads') return json(res, 200, { thread_id: 77 });
      if (req.method === 'POST' && req.url === '/v1/slow') return json(res, 200, { id: 'slow' });
      const n = (looks.get(req.url) ?? 0) + 1;
      looks.set(req.url, n);
      // The id is put into the address escaped, so it cannot change the path.
      if (req.url === '/v1/runs/r%201%2Fx') return json(res, 200, n < 3 ? { state: 'RUNNING' } : { state: 'Succeeded', output: { text: 'the job is done' } });
      if (req.url === '/v1/runs/f1') return json(res, 200, n < 2 ? { state: 'running' } : { state: 'cancelled' });
      if (req.url === '/v1/threads/77/status') return json(res, 200, { status: n < 2 ? 'busy' : 'ok' });
      if (req.url === '/v1/threads/77/messages') return json(res, 200, { messages: [{ role: 'user', text: 'q' }, { role: 'assistant', text: 'first' }, { role: 'assistant', text: 'from the messages list' }] });
      // A long-poll: no status word at all, the answer is simply there at some point.
      if (req.url === '/v1/wait/slow') return json(res, 200, n < 3 ? { pending: true } : { reply: 'arrived on the third look' });
      json(res, 404, {});
    });
    const { app, server, api } = await serverSetup();
    try {
      const add = async (name: string, config: object) => {
        const made = await api('POST', '/api/custom-partners', { name, kind: 'http', config: { ...config }, key: 'job-key' });
        expect(made.status, JSON.stringify(made.json)).toBe(200);
        return made.json.partner.id as string;
      };
      const test = async (id: string) => (await api('POST', `/api/custom-partners/${id}/test`, {})).json;

      // A status word, in any letter case; a path is enough for the status address.
      const a = await add('Runs', { url: `${agent.origin}/v1/runs`, idPath: 'run.id', statusUrl: '/v1/runs/{id}', statusPath: 'state', replyPath: 'output.text' });
      expect((await test(a)).text).toBe('the job is done');
      expect(looks.get('/v1/runs/r%201%2Fx')).toBe(3);
      // The key goes along on every look.
      expect(agent.requests.filter((r) => r.method === 'GET').every((r) => r.headers.authorization === 'Bearer job-key')).toBe(true);

      // A job the agent gives up on is reported in plain words.
      const f = await add('Fails', { url: `${agent.origin}/v1/fails`, statusUrl: `${agent.origin}/v1/runs/{id}`, statusPath: 'state' });
      expect((await test(f)).error).toMatch(/ended the job as cancelled/);

      // No id in the first reply: said at once, nothing is asked.
      const before = agent.requests.length;
      const n = await add('NoId', { url: `${agent.origin}/v1/noid`, statusUrl: '/v1/runs/{id}', statusPath: 'state' });
      expect((await test(n)).error).toMatch(/gave no id/);
      expect(agent.requests.length).toBe(before + 1);

      // The owner's own words for finished, and the answer read from a separate address with a selector.
      const t = await add('Threads', { url: `${agent.origin}/v1/threads`, idPath: 'thread_id', statusUrl: '/v1/threads/{id}/status', statusPath: 'status', doneValues: 'ok, ready', replyUrl: '/v1/threads/{id}/messages', replyPath: 'messages[role=assistant].last.text' });
      expect((await test(t)).text).toBe('from the messages list');

      // Without a status field, the job counts as finished once the answer field is there.
      const w = await add('Wait', { url: `${agent.origin}/v1/slow`, statusUrl: '/v1/wait/{id}', replyPath: 'reply' });
      expect((await test(w)).text).toBe('arrived on the third look');
      expect(looks.get('/v1/wait/slow')).toBe(3);

      // In a chat it behaves like any other partner.
      const sent = await app.chat.send({ text: 'hello', partner: a });
      expect(sent.assistant.content).toBe('the job is done');
    } finally {
      await server.close();
      app.close();
      await agent.close();
    }
  });

  it('reads an event stream to its end: pieces are joined, or only the last whole answer is kept', async () => {
    const agent = await mockServer((req, res) => {
      if (req.url === '/pieces') return sse(res, ['{"delta":"Hel"}', '{"delta":"lo "}', '{"type":"ping"}', '{"delta":"there"}', '[DONE]']);
      if (req.url === '/openai') return sse(res, ['{"choices":[{"delta":{"content":"one "}}]}', '{"choices":[{"delta":{"content":"two"}}]}', '[DONE]']);
      if (req.url === '/whole') return sse(res, ['{"msg":{"text":"Dra"}}', '{"msg":{"text":"Draft ans"}}', '{"msg":{"text":"Draft answer, complete."}}', '{"msg":{"text":"  "}}']);
      if (req.url === '/text') return sse(res, ['plain ', 'words']);
      if (req.url === '/empty') return sse(res, ['{"type":"ping"}']);
      json(res, 404, {});
    });
    const { app, server, api } = await serverSetup();
    try {
      const run = async (path: string, extra: object = {}) => {
        const made = await api('POST', '/api/custom-partners', { name: `S${path}`, kind: 'http', config: { url: agent.origin + path, ...extra } });
        return (await api('POST', `/api/custom-partners/${made.json.partner.id}/test`, {})).json;
      };
      expect((await run('/pieces')).text).toBe('Hello there');
      expect((await run('/openai')).text).toBe('one two');
      expect((await run('/text')).text).toBe('plain words');
      expect((await run('/whole', { replyPath: 'msg.text', streamTake: 'last' })).text).toBe('Draft answer, complete.');
      // Joined, the same stream would repeat itself: that is what the setting is for.
      expect((await run('/whole', { replyPath: 'msg.text' })).text).toContain('DraDraft ans');
      expect((await run('/empty')).error).toMatch(/no text could be read/);
    } finally {
      await server.close();
      app.close();
      await agent.close();
    }
  });

  it('sends a fresh id with each message and the fixed headers the documentation asks for', async () => {
    const agent = await mockServer((req, res) => json(res, 200, { reply: 'ok' }));
    const { app, server, api } = await serverSetup();
    try {
      const made = await api('POST', '/api/custom-partners', { name: 'Ids', kind: 'http', config: { url: `${agent.origin}/chat`, bodyTemplate: '{"id": "{uuid}", "again": "{uuid}", "text": "{last}"}', headers: '{"X-Agent-Id": "default", "X-Channel": "home"}', header: 'X-Key' }, key: 'k1' });
      expect(made.status).toBe(200);
      const id = made.json.partner.id;
      await app.chat.send({ text: 'first {uuid}', partner: id });
      await app.chat.send({ text: 'second', partner: id });
      const [one, two] = agent.requests.map((r) => r.body);
      expect(one.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(one.again).toBe(one.id);
      expect(two.id).not.toBe(one.id);
      // A mark the user typed is part of the message, not replaced.
      expect(one.text).toBe('first {uuid}');
      expect(agent.requests[0].headers).toMatchObject({ 'x-agent-id': 'default', 'x-channel': 'home', 'x-key': 'k1' });
      // The key header wins over a fixed header of the same name, whatever the letter case.
      const clash = await api('POST', '/api/custom-partners', { name: 'Clash', kind: 'http', config: { url: `${agent.origin}/chat`, header: 'X-Key', headers: { 'x-key': 'fixed' } }, key: 'real' });
      await api('POST', `/api/custom-partners/${clash.json.partner.id}/test`, {});
      expect(agent.requests.at(-1)!.headers['x-key']).toBe('real');
      // A key does not belong among the fixed headers, where it would be stored in the open.
      const inOpen = await api('POST', '/api/custom-partners', { name: 'Open', kind: 'http', config: { url: `${agent.origin}/chat`, headers: { Authorization: 'Bearer fixed' } } });
      expect(inOpen.status).toBe(400);
      expect(inOpen.json.error).toMatch(/key field/);
    } finally {
      await server.close();
      app.close();
      await agent.close();
    }
  });

  it('keeps every follow-up call on the host the owner entered', async () => {
    const { app, server, api } = await serverSetup();
    try {
      const make = (config: object) => api('POST', '/api/custom-partners', { name: 'H', kind: 'http', config: { url: 'https://agent.example.com/v1/runs', ...config } });
      const refused = async (config: object, why: RegExp) => {
        const r = await make(config);
        expect(r.status, JSON.stringify(config)).toBe(400);
        expect(r.json.error).toMatch(why);
      };
      await refused({ statusUrl: 'https://elsewhere.example.com/v1/runs/{id}' }, /same host/);
      await refused({ statusUrl: 'https://agent.example.com:8443/v1/runs/{id}' }, /same host/);
      await refused({ statusUrl: 'http://agent.example.com/v1/runs/{id}' }, /https/);
      await refused({ statusUrl: '/v1/runs/latest' }, /Put \{id\}/);
      await refused({ replyUrl: '/v1/runs/{id}/out' }, /together with a status address/);
      await refused({ statusUrl: '/v1/runs/{id}', replyUrl: 'https://elsewhere.example.com/{id}' }, /same host/);
      await refused({ headers: '{"Cookie": "a=b"}' }, /cannot be set/);
      await refused({ headers: '{"Host": "x"}' }, /cannot be set/);
      await refused({ headers: '{"X-A": "line\\nbreak"}' }, /line break/);
      await refused({ headers: 'not json' }, /as JSON/);
      await refused({ headers: '["a"]' }, /JSON object/);
      await refused({ idPath: 'a..b' }, /./);
      const ok = await make({ statusUrl: 'https://agent.example.com/v1/runs/{id}', replyUrl: '/v1/runs/{id}/out', streamTake: 'LAST', doneValues: ['Done', ' ok '] });
      expect(ok.status).toBe(200);
      expect(ok.json.partner.config).toMatchObject({ streamTake: 'last', doneValues: ['done', 'ok'], statusUrl: 'https://agent.example.com/v1/runs/{id}' });
    } finally {
      await server.close();
      app.close();
    }
  });
});
