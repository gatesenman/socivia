import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, makeApp, ScriptedProvider } from './helpers.js';
import { AccessDenied } from '../src/node/auth/authz.js';

afterAll(cleanup);

async function seeded() {
  const app = await makeApp();
  const cloud = new ScriptedProvider('scripted', false);
  const local = new ScriptedProvider('homebox', true);
  app.router.register(cloud);
  app.router.register(local);
  app.router.setDefaultPartner('scripted');
  const work = await app.vault.create({ content: 'The Lisbon trip is planned for the second week of May', domain: 'work' });
  const health = await app.vault.create({ content: 'Lisbon trip: bring the asthma inhaler ZETA-HEALTH-MARK', domain: 'health' });
  const priv = await app.vault.create({ content: 'Lisbon trip budget is a secret PRIVATE-MARK', domain: 'work', visibility: 'private' });
  const localOnly = await app.vault.create({ content: 'Lisbon trip hotel shortlist LOCAL-MARK', domain: 'work', visibility: 'local' });
  const unrelated = await app.vault.create({ content: 'Favourite tea is oolong UNRELATED-MARK', domain: 'life' });
  return { app, cloud, local, work, health, priv, localOnly, unrelated };
}

describe('passes and minimal disclosure', () => {
  it('shares only related memories from unlocked domains, and logs the read', async () => {
    const { app, cloud, work, health } = await seeded();
    const res = await app.chat.send({ text: 'What do I need for the Lisbon trip?' });
    const prompt = cloud.lastPrompt();
    expect(prompt).toContain('second week of May');
    expect(prompt).not.toContain('ZETA-HEALTH-MARK'); // health is locked by default
    expect(prompt).not.toContain('PRIVATE-MARK'); // private never goes to any AI
    expect(prompt).not.toContain('LOCAL-MARK'); // local-only never goes to a cloud model
    expect(prompt).not.toContain('UNRELATED-MARK'); // not related to this message
    expect(res.memories_used.map((m) => m.id)).toEqual([work.id]);
    const reads = app.audit.list({ action: 'memory.read' }).items;
    expect(reads.length).toBe(1);
    expect(reads[0].actor).toBe('partner:scripted');
    expect((reads[0].detail as any).memory_ids).toEqual([work.id]);
    expect((reads[0].detail as any).memory_ids).not.toContain(health.id);
    // The send to a model outside this computer is logged too.
    expect(app.audit.list({ action: 'send.model' }).items.length).toBe(1);
    app.close();
  });

  it('lets a local model see local-only memories, and a widened pass see a sensitive domain', async () => {
    const { app, local, cloud } = await seeded();
    await app.chat.send({ text: 'Lisbon trip hotel?', partner: 'homebox' });
    expect(local.lastPrompt()).toContain('LOCAL-MARK');
    expect(local.lastPrompt()).not.toContain('PRIVATE-MARK');
    expect(app.audit.list({ action: 'send.model' }).items.length).toBe(0); // nothing left this computer

    await app.chat.send({ text: 'Lisbon trip checklist' });
    expect(cloud.lastPrompt()).not.toContain('ZETA-HEALTH-MARK');
    const pass = app.passes.active('partner', 'scripted')!;
    app.passes.update(pass.id, { domains: [...pass.domains, 'health'] });
    await app.chat.send({ text: 'Lisbon trip checklist' });
    expect(cloud.lastPrompt()).toContain('ZETA-HEALTH-MARK');
    app.close();
  });

  it('stops reading the moment a pass is revoked, and does not re-issue it', async () => {
    const { app, cloud } = await seeded();
    await app.chat.send({ text: 'Lisbon trip?' });
    const pass = app.passes.active('partner', 'scripted')!;
    expect(cloud.lastPrompt()).toContain('second week of May');
    app.passes.revoke(pass.id);
    await expect(app.authz.recall(pass, 'Lisbon trip')).rejects.toBeInstanceOf(AccessDenied);
    expect(() => app.authz.read(pass, app.vault.list().items[0].id)).toThrow(AccessDenied);
    expect(() => app.authz.propose(pass, { content: 'x' })).toThrow(AccessDenied);
    const res = await app.chat.send({ text: 'Lisbon trip again?' });
    expect(res.memories_used).toEqual([]);
    expect(cloud.lastPrompt()).not.toContain('second week of May');
    expect(app.passes.active('partner', 'scripted')).toBeNull();
    app.close();
  });

  it('honours an expiry date and a token', async () => {
    const { app } = await seeded();
    const { pass, token } = app.passes.issue({ holder_type: 'tool', holder_name: 'Editor', domains: ['work'], with_token: true });
    expect(token).toMatch(/^hn_/);
    expect(app.passes.findByToken(token!)?.id).toBe(pass.id);
    expect(app.passes.findByToken('hn_wrong')).toBeNull();
    expect((await app.authz.recall(pass, 'Lisbon trip')).length).toBe(1);
    app.passes.update(pass.id, { expires_at: new Date(Date.now() - 1000).toISOString() });
    expect(app.passes.findByToken(token!)).toBeNull();
    await expect(app.authz.recall(pass, 'Lisbon trip')).rejects.toBeInstanceOf(AccessDenied);
    // The token itself is not stored anywhere in the database.
    const dump = JSON.stringify(app.db.prepare('SELECT * FROM passes').all());
    expect(dump).not.toContain(token!);
    app.close();
  });
});

describe('memory proposals', () => {
  it('writes nothing until the owner approves', async () => {
    const { app, cloud } = await seeded();
    const before = app.vault.count();
    cloud.reply = () => 'Noted.\n<remember domain="work" confidence="0.85">Prefers aisle seats on long flights</remember>';
    const res = await app.chat.send({ text: 'I always take the aisle seat on long flights' });
    expect(res.assistant.content).toBe('Noted.');
    expect(res.proposals.length).toBe(1);
    expect(res.proposals[0]).toMatchObject({ content: 'Prefers aisle seats on long flights', domain: 'work', status: 'pending', confidence: 0.85 });
    expect(app.vault.count()).toBe(before);
    expect((await app.vault.search('aisle seats')).length).toBe(0);

    const done = await app.proposals.approve(res.proposals[0].id, { domain: 'life' });
    expect(done?.memory.domain).toBe('life');
    expect(done?.memory.source).toMatchObject({ type: 'proposal', partner: cloud.label });
    expect(app.vault.count()).toBe(before + 1);
    expect(await app.proposals.approve(res.proposals[0].id)).toBeNull(); // not twice
    expect(app.audit.list({ action: 'memory.write' }).items.length).toBe(1);
    app.close();
  });

  it('drops a rejected proposal and keeps the vault unchanged', async () => {
    const { app, cloud } = await seeded();
    const before = app.vault.count();
    cloud.reply = () => 'ok <remember domain="finance">Has a loan</remember>';
    const res = await app.chat.send({ text: 'hello' });
    expect(app.proposals.reject(res.proposals[0].id)?.status).toBe('rejected');
    expect(app.vault.count()).toBe(before);
    expect(app.proposals.pendingCount()).toBe(0);
    expect(app.proposals.acceptanceRate()).toMatchObject({ approved: 0, rejected: 1 });
    app.close();
  });

  it('lets no partner propose when its pass says so', async () => {
    const { app, cloud } = await seeded();
    await app.chat.send({ text: 'hi' });
    const pass = app.passes.active('partner', 'scripted')!;
    app.passes.update(pass.id, { can_propose: false });
    cloud.reply = () => 'ok <remember domain="work">Something</remember>';
    const res = await app.chat.send({ text: 'hello again' });
    expect(res.proposals).toEqual([]);
    expect(app.proposals.pendingCount()).toBe(0);
    expect(cloud.requests.at(-1)!.system).not.toContain('<remember');
    app.close();
  });
});

describe('conversations and partners', () => {
  it('switches partner mid-conversation with the same history and vault', async () => {
    const { app, cloud, local } = await seeded();
    cloud.reply = () => 'First answer';
    const a = await app.chat.send({ text: 'Plan the Lisbon trip' });
    local.reply = () => 'Second answer';
    const b = await app.chat.send({ conversationId: a.conversation.id, text: 'And the Lisbon trip hotel?', partner: 'homebox' });
    expect(b.conversation.id).toBe(a.conversation.id);
    const seen = local.requests.at(-1)!.messages;
    expect(seen.map((m) => m.content)).toEqual(['Plan the Lisbon trip', 'First answer', 'And the Lisbon trip hotel?']);
    expect(local.lastPrompt()).toContain('second week of May'); // same vault
    const msgs = app.chat.messages(a.conversation.id);
    expect(msgs.map((m) => m.partner)).toEqual([null, 'scripted', null, 'homebox']);
    app.close();
  });

  it('records tokens for each chat in the ledger and prices known models', async () => {
    const { app } = await seeded();
    await app.chat.send({ text: 'hello' });
    const w = app.ledger.week();
    expect(w.tokens_in).toBe(100);
    expect(w.tokens_out).toBe(20);
    expect(w.unpriced_entries).toBe(1); // scripted-1 has no price
    expect(app.ledger.costOf('claude-opus-5-5', 'anthropic', 1_000_000, 1_000_000)).toBeCloseTo(24);
    expect(app.ledger.costOf('some-local', 'ollama', 5, 5)).toBe(0);
    app.ledger.setPrice('scripted-1', { in: 1, out: 2 });
    expect(app.ledger.costOf('scripted-1', 'scripted', 1_000_000, 1_000_000)).toBeCloseTo(3);
    app.close();
  });

  it('works out of the box with the offline demo partner', async () => {
    const app = await makeApp();
    await app.vault.create({ content: '我每周三下午去打羽毛球', domain: 'life' });
    const res = await app.chat.send({ text: '请记住：我下个月要搬到杭州' });
    expect(res.partner).toBe('demo');
    expect(res.assistant.content).toContain('演示伙伴');
    expect(res.proposals[0].content).toBe('我下个月要搬到杭州');
    const r2 = await app.chat.send({ text: '我什么时候打羽毛球？', conversationId: res.conversation.id });
    expect(r2.assistant.content).toContain('每周三下午');
    app.close();
  });
});
