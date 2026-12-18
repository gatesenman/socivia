import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createApp } from '../src/node/app.js';

// The stdio entry is what a local tool (for example a coding assistant) starts as a child
// program. It opens the same encrypted vault and is bound to one pass by its token.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hn-stdio-'));
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

describe('MCP over stdio', () => {
  it('serves a tool pass, hides locked memories, and stops when the pass is revoked', async () => {
    process.env.HOMENODE_HOME = home;
    const app = await createApp({ dataDir: home });
    await app.vault.create({ content: 'Prefers written briefs over meetings', domain: 'work' });
    await app.vault.create({ content: 'Blood pressure medicine every morning', domain: 'health' });
    const issued = app.passes.issue({ holder_type: 'tool', holder_name: 'Local coding tool', domains: ['work'], can_propose: true, with_token: true });
    app.close();

    const entry = path.resolve(__dirname, '../dist/node/mcp/stdio.js');
    expect(fs.existsSync(entry), 'run `npm run build` first').toBe(true);
    const env = { ...process.env, HOMENODE_HOME: home, HOMENODE_PASS_TOKEN: issued.token! } as Record<string, string>;

    const client = new Client({ name: 'stdio-test', version: '0.0.1' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry], env }));
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual(['memory_get', 'memory_propose', 'memory_search']);
    const found = await client.callTool({ name: 'memory_search', arguments: { query: 'briefs meetings medicine' } });
    const text = JSON.stringify(found);
    expect(text).toContain('written briefs');
    expect(text).not.toContain('Blood pressure');
    await client.close();

    // Revoke, then a fresh start with the same token must not serve anything.
    const again = await createApp({ dataDir: home });
    again.passes.revoke(issued.pass.id);
    again.close();
    const c2 = new Client({ name: 'stdio-test', version: '0.0.1' });
    let served = false;
    try {
      await c2.connect(new StdioClientTransport({ command: process.execPath, args: [entry], env }));
      const r = await c2.callTool({ name: 'memory_search', arguments: { query: 'briefs' } });
      served = !r.isError && JSON.stringify(r).includes('written briefs');
    } catch {
      served = false;
    } finally {
      await c2.close().catch(() => undefined);
    }
    expect(served).toBe(false);
  }, 30000);
});
