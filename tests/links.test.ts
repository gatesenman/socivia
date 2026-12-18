import { afterAll, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { cleanup, serverSetup } from './helpers.js';

afterAll(cleanup);

describe('connecting a product so it can read memory', () => {
  it('issues a pass for a directory product, the product reads with it, and disconnecting cuts it off', async () => {
    const { app, server, api } = await serverSetup();
    try {
      await app.vault.create({ content: 'I prefer morning meetings.', domain: 'work' });
      const made = await api('POST', '/api/links/pass', { entry_id: 'agent-zero' });
      expect(made.status).toBe(200);
      expect(made.json.token).toMatch(/^hn_/);
      expect(made.json.link).toMatchObject({ entry_id: 'agent-zero', name: 'Agent Zero', route: 'memory', ref_type: 'pass' });
      expect(made.json.pass.domains).not.toContain('health');

      // The product, as an MCP client, can now search the vault with that token.
      const client = new Client({ name: 'agent-zero', version: '1' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${server.origin}/mcp`), { authProvider: { token: async () => made.json.token } }));
      const found = await client.callTool({ name: 'memory_search', arguments: { query: 'morning meetings' } });
      expect(JSON.stringify(found.content)).toContain('morning meetings');
      await client.close();

      const list = await api('GET', '/api/links');
      expect(list.json.items).toHaveLength(1);
      expect(list.json.items[0].alive).toBe(true);

      // Disconnect: the pass is revoked at once.
      expect((await api('DELETE', `/api/links/${made.json.link.id}`)).status).toBe(200);
      expect(app.passes.get(made.json.pass.id)!.active).toBe(false);
      expect((await api('GET', '/api/links')).json.items).toHaveLength(0);
      const again = new Client({ name: 'agent-zero', version: '1' });
      await expect(again.connect(new StreamableHTTPClientTransport(new URL(`${server.origin}/mcp`), { authProvider: { token: async () => made.json.token } }))).rejects.toThrow();
    } finally {
      await server.close();
      app.close();
    }
  });

  it('accepts a product outside the directory by name, and refuses unknown directory ids', async () => {
    const { app, server, api } = await serverSetup();
    try {
      expect((await api('POST', '/api/links/pass', { entry_id: 'not-a-product' })).status).toBe(404);
      expect((await api('POST', '/api/links/pass', {})).status).toBe(400);
      const made = await api('POST', '/api/links/pass', { name: 'My own agent' });
      expect(made.json.link).toMatchObject({ entry_id: null, name: 'My own agent' });
      // A pass revoked on the Passes page shows the connection as no longer valid.
      app.passes.revoke(made.json.pass.id);
      expect((await api('GET', '/api/links')).json.items[0].alive).toBe(false);
    } finally {
      await server.close();
      app.close();
    }
  });
});
