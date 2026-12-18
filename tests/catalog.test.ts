import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, makeApp } from './helpers.js';
import { ROUTE_KEYS } from '../src/node/catalog/catalog.js';
import { openMarks } from '../src/node/interop/recipes.js';

afterAll(cleanup);

describe('directory of agent products', () => {
  it('lists every product once, each with a description in both languages', async () => {
    const app = await makeApp();
    const items = app.catalog.list();
    expect(items.length).toBe(149);
    expect(new Set(items.map((e) => e.id)).size).toBe(149);
    for (const e of items) {
      expect(e.what.en.length).toBeGreaterThan(10);
      expect(e.what.zh.length).toBeGreaterThan(4);
      for (const k of Object.keys(e.routes)) expect(ROUTE_KEYS).toContain(k as any);
      // An entry either has a route or says why it has none; never both, never neither.
      expect(Object.keys(e.routes).length === 0).toBe(!!e.why_none);
      if (e.routes.via) expect(app.catalog.get(e.routes.via)).not.toBeNull();
      // Web addresses appear only inside recipes, where they are the settings of a connection.
      expect(JSON.stringify({ ...e, recipes: undefined })).not.toMatch(/https?:\/\//);
      for (const r of e.recipes ?? []) {
        // A recipe belongs to a route the product has, and says honestly that it was written from documentation.
        expect(Object.keys(e.routes)).toContain(r.route);
        expect(r.basis).toBe('docs');
        expect(openMarks(r.config).every((k) => r.params?.some((x) => x.key === k))).toBe(true);
      }
    }
    app.close();
  });

  it('filters by words and by route, and adds up', async () => {
    const app = await makeApp();
    const s = app.catalog.summary();
    expect(s.total).toBe(149);
    expect(s.connectable + s.not_connectable).toBe(149);
    expect(app.catalog.list({ route: 'none' }).length).toBe(s.not_connectable);
    expect(app.catalog.list({ route: 'memory' }).length).toBe(s.routes.memory);
    expect(app.catalog.list({ q: 'agent zero' }).map((e) => e.id)).toContain('agent-zero');
    expect(app.catalog.get('agent-zero')!.routes.a2a).toBe(true);
    expect(app.catalog.list({ route: 'a2a' }).length).toBeGreaterThan(0);
    expect(app.catalog.get('no-such-product')).toBeNull();
    app.close();
  });
});
