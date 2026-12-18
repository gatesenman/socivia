import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, makeApp, tempDir } from './helpers.js';
import { createApp } from '../src/node/app.js';
import { MemoryStore } from '../src/node/secrets.js';
import { EXPORT_FORMAT, ExportPackageSchema } from '../src/node/vault/format.js';

afterAll(cleanup);

describe('memory vault', () => {
  it('creates, reads, edits and deletes a memory with all six fields', async () => {
    const app = await makeApp();
    const m = await app.vault.create({ content: 'I prefer morning meetings before 11', domain: 'work', confidence: 0.9, visibility: 'partners', source: { type: 'user' } });
    expect(m).toMatchObject({ content: 'I prefer morning meetings before 11', domain: 'work', confidence: 0.9, visibility: 'partners' });
    expect(m.source.type).toBe('user');
    expect(m.created_at).toBeTruthy();
    const edited = await app.vault.update(m.id, { content: 'I prefer meetings after lunch', domain: 'life' });
    expect(edited?.content).toBe('I prefer meetings after lunch');
    expect(edited?.domain).toBe('life');
    expect(app.vault.get(m.id)?.content).toBe('I prefer meetings after lunch');
    expect((await app.vault.search('morning')).length).toBe(0);
    expect((await app.vault.search('lunch')).map((h) => h.memory.id)).toContain(m.id);
    expect(app.vault.delete(m.id)?.id).toBe(m.id);
    expect(app.vault.get(m.id)).toBeNull();
    expect((await app.vault.search('lunch')).length).toBe(0);
    app.close();
  });

  it('finds memories by keyword in Chinese and English, and by similar wording', async () => {
    const app = await makeApp();
    await app.vault.create({ content: '我对花生过敏，订餐时要避开', domain: 'life' });
    await app.vault.create({ content: 'The quarterly report is due on the last Friday of the quarter', domain: 'work' });
    await app.vault.create({ content: '周三下午固定去打羽毛球', domain: 'life' });
    expect((await app.vault.search('花生'))[0].memory.content).toContain('花生');
    expect((await app.vault.search('订餐要注意什么过敏'))[0].memory.content).toContain('花生');
    expect((await app.vault.search('quarterly reports'))[0].memory.content).toContain('quarterly');
    expect((await app.vault.search('羽毛球'))[0].memory.content).toContain('羽毛球');
    app.close();
  });

  it('exports everything as open JSON and imports it back without losing anything', async () => {
    const a = await makeApp();
    const made = [];
    made.push(await a.vault.create({ content: '我在准备下个月的搬家', domain: 'life', confidence: 0.7, visibility: 'local', tags: ['搬家', 'plan'] }));
    made.push(await a.vault.create({ content: 'Blood type is O+', domain: 'health', confidence: 1, visibility: 'private' }));
    made.push(await a.vault.create({ content: 'Savings goal: emergency fund first', domain: 'finance', source: { type: 'import', ref: 'other-assistant' } }));
    made.push(await a.vault.create({ content: 'Line one\nLine two with "quotes" and <tags> & emoji 🌏', domain: 'other', confidence: 0.33 }));
    const pkg = JSON.parse(JSON.stringify(a.vault.exportAll()));
    expect(pkg.format).toBe(EXPORT_FORMAT);
    expect(pkg.count).toBe(4);
    expect(ExportPackageSchema.safeParse(pkg).success).toBe(true);

    const b = await makeApp();
    const res = await b.vault.importPackage(pkg);
    expect(res).toMatchObject({ imported: 4, skipped: 0 });
    for (const m of made) expect(b.vault.get(m.id)).toEqual(a.vault.get(m.id));
    // A second export from the new vault is the same set of memories, field for field.
    const again = b.vault.exportAll();
    const sort = (xs: any[]) => [...xs].sort((x, y) => x.id.localeCompare(y.id));
    expect(sort(again.memories)).toEqual(sort(pkg.memories));
    // Importing the same package twice adds nothing.
    expect(await b.vault.importPackage(pkg)).toMatchObject({ imported: 0, skipped: 4 });
    // The imported memories are searchable.
    expect((await b.vault.search('搬家'))[0].memory.id).toBe(made[0].id);
    a.close();
    b.close();
  });

  it('refuses a package that is not in the protocol format', async () => {
    const app = await makeApp();
    await expect(app.vault.importPackage({ format: 'something-else', memories: [] })).rejects.toThrow();
    await expect(app.vault.importPackage({ format: EXPORT_FORMAT, version: '0.1', exported_at: new Date().toISOString(), count: 1, memories: [{ id: 'x', content: '' }] })).rejects.toThrow();
    expect(app.vault.count()).toBe(0);
    app.close();
  });

  it('keeps the database file unreadable without the key', async () => {
    const dir = tempDir();
    const secrets = new MemoryStore();
    const app = await createApp({ dataDir: dir, secrets });
    await app.vault.create({ content: 'TOP-SECRET-MARKER-7731 lives here', domain: 'other' });
    app.db.pragma('wal_checkpoint(TRUNCATE)');
    app.close();
    const file = path.join(dir, 'vault.db');
    // The plain text is nowhere in the files on disk.
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      if (fs.statSync(p).isFile()) expect(fs.readFileSync(p).includes(Buffer.from('TOP-SECRET-MARKER-7731'))).toBe(false);
    }
    expect(fs.readFileSync(file).subarray(0, 15).toString()).not.toBe('SQLite format 3');
    // Opening without a key fails.
    const plain = new Database(file);
    expect(() => plain.prepare('SELECT count(*) FROM sqlite_master').get()).toThrow();
    plain.close();
    // Opening with a wrong key fails.
    const wrong = new MemoryStore();
    wrong.set('db-key', 'ab'.repeat(32));
    await expect(createApp({ dataDir: dir, secrets: wrong })).rejects.toThrow();
    // Opening with the right key works and the memory is there.
    const back = await createApp({ dataDir: dir, secrets });
    expect(back.vault.count()).toBe(1);
    expect((await back.vault.search('marker'))[0].memory.content).toContain('TOP-SECRET-MARKER-7731');
    back.close();
  });

  it('searches 10,000 memories in under a second', async () => {
    const app = await makeApp();
    const topics = ['budget review', 'travel plan', 'reading list', 'gym routine', 'client call', '项目排期', '家庭聚会', '学习笔记', '体检安排', '供应商沟通'];
    const memories = Array.from({ length: 10_000 }, (_, i) => ({
      id: `mem_perf_${i}`,
      content: `Note ${i}: ${topics[i % topics.length]} item ${i * 7} about week ${i % 52} and partner ${i % 97}`,
      domain: (['work', 'life', 'learning'] as const)[i % 3],
      source: { type: 'import' as const },
      created_at: new Date(1.7e12 + i * 1000).toISOString(),
      updated_at: new Date(1.7e12 + i * 1000).toISOString(),
      confidence: 0.8,
      visibility: 'partners' as const,
      tags: [],
    }));
    memories[4242].content = 'The zebra-striped umbrella is kept in the hallway closet';
    const res = await app.vault.importPackage({ format: EXPORT_FORMAT, version: '0.1', exported_at: new Date().toISOString(), count: memories.length, memories });
    expect(res.imported).toBe(10_000);
    await app.vault.search('warm up');
    const times: number[] = [];
    for (const q of ['where is the umbrella kept', '项目排期', 'client call week 12', 'zebra', '体检']) {
      const t0 = performance.now();
      const hits = await app.vault.search(q, { limit: 8 });
      times.push(performance.now() - t0);
      expect(hits.length).toBeGreaterThan(0);
    }
    expect((await app.vault.search('where is the umbrella kept'))[0].memory.id).toBe('mem_perf_4242');
    console.log(`10k search times (ms): ${times.map((t) => t.toFixed(1)).join(', ')}`);
    expect(Math.max(...times)).toBeLessThan(1000);
    app.close();
  }, 120_000);
});
