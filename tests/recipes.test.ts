import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, makeApp, serverSetup, tempDir } from './helpers.js';
import { json, mockServer } from './mock-agents.js';
import { Catalog, RECIPE_ROUTES } from '../src/node/catalog/catalog.js';
import { checkRecipe, fillParams, openMarks } from '../src/node/interop/recipes.js';
import { MemoryStore } from '../src/node/secrets.js';

afterAll(cleanup);

const L = (en: string) => ({ en, zh: en });

describe('recipes: how a product is connected, written as data', () => {
  it('fills the open marks with the owner’s values and nothing else', () => {
    const config = { url: 'https://{HOST}/api/agents/{AGENT_ID}/run', bodyTemplate: '{"q": "{prompt}"}', headers: { 'X-Agent': '{AGENT_ID}' }, list: ['{HOST}', 3] };
    expect(openMarks(config).sort()).toEqual(['AGENT_ID', 'HOST']);
    const filled = fillParams(config, { HOST: 'my.example.com:8443', AGENT_ID: ' a1 ' });
    expect(filled).toEqual({ url: 'https://my.example.com:8443/api/agents/a1/run', bodyTemplate: '{"q": "{prompt}"}', headers: { 'X-Agent': 'a1' }, list: ['my.example.com:8443', 3] });
    // The message marks of a body are small letters and stay as they are.
    expect(openMarks(filled)).toEqual([]);
    // An empty value leaves the mark open; a name that is not a mark is ignored.
    expect(openMarks(fillParams(config, { HOST: '', lower: 'x', AGENT_ID: 'a1' }))).toEqual(['HOST']);
    // A value cannot smuggle in a query, a quote or a space.
    for (const nasty of ['a?x=1', 'a"b', 'a b', 'a#b', 'a\\b', 'a{B}', 'x'.repeat(301)]) expect(() => fillParams(config, { HOST: nasty })).toThrow(/may only contain/);
  });

  it('checks a recipe read from a file', () => {
    const ok = checkRecipe({ route: 'http', config: { url: 'https://{HOST}/run' }, params: [{ key: 'HOST', label: L('Host') }], setup: L('Switch the API on.'), basis: 'tested' }, RECIPE_ROUTES);
    expect(ok).toMatchObject({ route: 'http', basis: 'tested', params: [{ key: 'HOST' }] });
    // Anything not marked as tried against the real product counts as written from documentation.
    expect(checkRecipe({ route: 'manual', config: {} }, RECIPE_ROUTES).basis).toBe('docs');
    expect(() => checkRecipe({ route: 'telepathy', config: {} }, RECIPE_ROUTES)).toThrow(/Unknown route/);
    expect(() => checkRecipe({ route: 'via', config: {} }, RECIPE_ROUTES)).toThrow(/Unknown route/);
    expect(() => checkRecipe({ route: 'http', config: { url: 'https://{HOST}/run' } }, RECIPE_ROUTES)).toThrow(/\{HOST\} but no parameter/);
    expect(() => checkRecipe({ route: 'http', config: {}, params: [{ key: 'host', label: L('Host') }] }, RECIPE_ROUTES)).toThrow(/capitals/);
    expect(() => checkRecipe({ route: 'http', config: {}, params: [{ key: 'HOST' }] }, RECIPE_ROUTES)).toThrow(/needs a label/);
    expect(() => checkRecipe({ route: 'http', config: {}, setup: { en: 'only English' } }, RECIPE_ROUTES)).toThrow(/"en" and a "zh"/);
    expect(() => checkRecipe({ route: 'http', config: { big: 'x'.repeat(21_000) } }, RECIPE_ROUTES)).toThrow(/too long/);
    expect(() => checkRecipe('nope', RECIPE_ROUTES)).toThrow(/object/);
  });

  it('reads the owner’s own files: a new product, another way to reach a listed one, and says what was wrong', () => {
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, 'mine.json'),
      JSON.stringify({
        items: [
          { id: 'my-helper', name: 'My Helper', what: { en: 'An agent I run at home.' }, recipes: [{ route: 'http', config: { url: 'https://{HOST}/ask', replyPath: 'answer' }, params: [{ key: 'HOST', label: L('Host') }] }, { route: 'source', config: { command: ['my-helper', 'mcp'] } }] },
          { id: 'rome', recipes: [{ route: 'email', config: {}, setup: L('Write to the address shown in its settings.') }] },
          { id: 'Bad Id', name: 'x' },
          { id: 'no-name' },
          { id: 'bad-recipe', name: 'Bad recipe', recipes: [{ route: 'nowhere', config: {} }] },
        ],
      }),
    );
    fs.writeFileSync(path.join(dir, 'broken.json'), '{ not json');
    fs.writeFileSync(path.join(dir, 'ignored.txt'), 'not read');
    fs.writeFileSync(path.join(dir, 'single.json'), JSON.stringify({ id: 'one-more', name: 'One more', open: true, channels: ['web', 7, ''], recipes: [{ route: 'manual', config: { where: 'its app' } }] }));

    const plain = new Catalog();
    const cat = new Catalog(undefined, dir);
    expect(cat.list().length).toBe(plain.list().length + 2);

    const mine = cat.get('my-helper')!;
    expect(mine).toMatchObject({ name: 'My Helper', added: true, kind: 'agent', status: 'live', what: { en: 'An agent I run at home.', zh: 'An agent I run at home.' } });
    // The routes follow from the recipes when the file does not spell them out.
    expect(mine.routes).toEqual({ http: true, source: 'stdio' });
    expect(mine.recipes!.every((r) => r.basis === 'docs')).toBe(true);

    // A product without any route gains one, and counts as connectable from then on.
    expect(plain.get('rome')!.routes).toEqual({});
    expect(cat.get('rome')!.routes).toEqual({ email: true });
    expect(cat.get('rome')!.added).toBeUndefined();

    // Hand-off is a recipe every product can carry, but it is not a connection route.
    expect(cat.get('one-more')).toMatchObject({ open: true, channels: ['web'], routes: {} });

    const s = cat.summary();
    expect(s.added).toBe(2);
    expect(s.connectable).toBe(plain.summary().connectable + 2);
    expect(s.recipes).toBe(plain.summary().recipes + 4);
    const problems = s.problems.map((p) => `${p.file}: ${p.problem}`).join('\n');
    expect(s.problems.length).toBe(4);
    expect(problems).toMatch(/broken\.json/);
    expect(problems).toMatch(/small letters, digits and dashes/);
    expect(problems).toMatch(/no-name: A new product needs a "name"/);
    expect(problems).toMatch(/bad-recipe: Unknown route "nowhere"/);
    expect(cat.get('bad-recipe')).toBeNull();

    // No folder at all is not a problem.
    expect(new Catalog(undefined, path.join(dir, 'missing')).summary().problems).toEqual([]);
  });

  it('picks the owner’s files up from the data folder when the app starts', async () => {
    const dataDir = tempDir();
    fs.mkdirSync(path.join(dataDir, 'catalog.d'));
    fs.writeFileSync(path.join(dataDir, 'catalog.d', 'a.json'), JSON.stringify([{ id: 'home-bot', name: 'Home Bot', recipes: [{ route: 'openai', config: { baseUrl: 'http://localhost:9999/v1', model: 'home' } }] }]));
    const app = await makeApp({ dataDir, secrets: new MemoryStore() });
    expect(app.catalog.get('home-bot')).toMatchObject({ added: true, routes: { openai: true } });
    expect(app.catalog.summary()).toMatchObject({ total: 150, added: 1, problems: [] });
    app.close();
  });

  it('refuses to save while a mark is still open, for a partner and for an outside tool alike', async () => {
    const agent = await mockServer((req, res) => json(res, 200, { answer: `hello from ${req.url}` }));
    const { app, server, api } = await serverSetup();
    try {
      const host = new URL(agent.origin).host;
      const config = { url: 'http://{HOST}/agents/{AGENT_ID}/ask', replyPath: 'answer' };
      const open = await api('POST', '/api/custom-partners', { name: 'Recipe', kind: 'http', config, params: { HOST: host } });
      expect(open.status).toBe(400);
      expect(open.json.error).toMatch(/Fill in AGENT_ID first/);
      const bad = await api('POST', '/api/custom-partners', { name: 'Recipe', kind: 'http', config, params: { HOST: host, AGENT_ID: 'a 1' } });
      expect(bad.status).toBe(400);
      expect(bad.json.error).toMatch(/may only contain/);

      const made = await api('POST', '/api/custom-partners', { name: 'Recipe', kind: 'http', config, params: { HOST: host, AGENT_ID: 'a1' } });
      expect(made.status).toBe(200);
      // What is stored is the filled address; the marks are gone.
      expect(made.json.partner.config.url).toBe(`${agent.origin}/agents/a1/ask`);
      expect((await api('POST', `/api/custom-partners/${made.json.partner.id}/test`, {})).json.text).toBe('hello from /agents/a1/ask');

      const tool = await api('POST', '/api/connectors/tools', { name: 'T', url: 'https://{HOST}/mcp', params: {} });
      expect(tool.status).toBe(400);
      expect(tool.json.error).toMatch(/Fill in HOST first/);
      const filled = await api('POST', '/api/connectors/tools', { name: 'T', url: 'https://{HOST}/mcp', params: { HOST: 'tools.example.com' } });
      expect(filled.status).toBe(200);
      expect(app.sources.list()[0].url).toBe('https://tools.example.com/mcp');
      const cmd = await api('POST', '/api/connectors/tools', { name: 'C', command: ['helper', '--dir', '{DIR}'], params: { DIR: '/home/me/notes' } });
      expect(cmd.status).toBe(200);
      expect(app.sources.list().find((s) => s.name === 'C')!.command).toEqual(['helper', '--dir', '/home/me/notes']);
    } finally {
      await server.close();
      app.close();
      await agent.close();
    }
  });
});
