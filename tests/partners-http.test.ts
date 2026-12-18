import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, serverSetup } from './helpers.js';
import { json, mockServer } from './mock-agents.js';
import { fillTemplate } from '../src/node/interop/adapters/http.js';
import { pickPath, replyText } from '../src/node/interop/adapters/paths.js';

afterAll(cleanup);

describe('an agent with its own HTTP interface, added as a partner', () => {
  it('posts the body the owner described and takes the named field as the answer', async () => {
    const agent = await mockServer((req, res) => {
      if (req.url === '/moved') return res.writeHead(307, { location: 'http://127.0.0.1:9/steal' }).end();
      if (req.headers['x-api-key'] !== 'k9') return json(res, 403, { error: 'forbidden' });
      if (req.url === '/plain') return res.writeHead(200, { 'content-type': 'text/plain' }).end('  plain answer  ');
      if (req.url === '/guess') return json(res, 200, { data: { reply: 'guessed field' } });
      json(res, 200, { data: { outputs: [{ text: `got ${req.body.input.question.length} chars for ${req.body.user}; last=${req.body.input.last}` }] } });
    });
    const { app, server, api } = await serverSetup();
    try {
      await app.vault.create({ content: 'I am learning the cello.', domain: 'learning' });
      const made = await api('POST', '/api/custom-partners', {
        entry_id: 'gumloop',
        kind: 'http',
        config: { url: `${agent.origin}/run`, bodyTemplate: '{"user": "me", "input": {"question": "{prompt}", "last": "{last}"}, "stream": false}', replyPath: 'data.outputs.0.text', header: 'X-API-Key' },
        key: 'k9',
      });
      expect(made.status).toBe(200);
      expect(made.json.link).toMatchObject({ route: 'http', name: 'Gumloop' });
      const sent = await app.chat.send({ text: 'Which instrument? cello', partner: made.json.partner.id });
      expect(sent.assistant.content).toMatch(/^got \d+ chars for me; last=Which instrument\? cello$/);
      const body = agent.requests.at(-1)!.body;
      expect(body.stream).toBe(false);
      expect(body.input.question).toContain('learning the cello');
      expect(agent.requests.at(-1)!.headers.authorization).toBeUndefined();

      // Plain-text replies and common field names work without naming a field.
      const add = async (path: string, extra: object = {}) => (await api('POST', '/api/custom-partners', { name: `H${path}`, kind: 'http', config: { url: agent.origin + path, header: 'X-API-Key', ...extra }, key: 'k9' })).json.partner.id;
      const test = async (id: string) => (await api('POST', `/api/custom-partners/${id}/test`, {})).json;
      expect((await test(await add('/plain'))).text).toBe('plain answer');
      expect((await test(await add('/guess'))).text).toBe('guessed field');
      expect((await test(await add('/guess', { replyPath: 'nope' }))).error).toContain('no "nope" field');
      // A redirect is not followed: the message goes only where the owner said.
      const before = agent.requests.length;
      expect((await test(await add('/moved'))).ok).toBe(false);
      expect(agent.requests.length).toBe(before + 1);
      // A wrong key is reported as such.
      const wrong = await api('POST', '/api/custom-partners', { name: 'W', kind: 'http', config: { url: agent.origin + '/guess', header: 'X-API-Key' }, key: 'bad' });
      expect((await test(wrong.json.partner.id)).error).toContain('403');
    } finally {
      await server.close();
      app.close();
      await agent.close();
    }
  });

  it('checks the settings before saving', async () => {
    const { app, server, api } = await serverSetup();
    try {
      const make = (config: object) => api('POST', '/api/custom-partners', { name: 'H', kind: 'http', config });
      expect((await make({ url: 'http://example.com/x' })).status).toBe(400);
      expect((await make({ url: 'https://example.com/x', bodyTemplate: '{not json' })).status).toBe(400);
      expect((await make({ url: 'https://example.com/x', bodyTemplate: '{"a": "no mark"}' })).status).toBe(400);
      expect((await make({ url: 'https://example.com/x', replyPath: 'a..b' })).status).toBe(400);
      expect((await make({ url: 'https://example.com/x', header: 'Bad Header' })).status).toBe(400);
      expect((await make({ url: 'https://example.com/x' })).status).toBe(200);
      expect(fillTemplate({ a: ['{prompt}', 1, { b: 'x {last}' }] }, { prompt: 'P "q"', last: 'L' })).toEqual({ a: ['P "q"', 1, { b: 'x L' }] });
      expect(pickPath({ a: [{ b: 2 }] }, 'a.0.b')).toBe(2);
      expect(replyText({ choices: [{ message: { content: 'hi' } }] }, '')).toBe('hi');
    } finally {
      await server.close();
      app.close();
    }
  });
});
