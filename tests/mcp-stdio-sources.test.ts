import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, serverSetup } from './helpers.js';

afterAll(cleanup);

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'stdio-tool.mjs');

describe('outside tools started as a command on this computer', () => {
  it('starts the command the owner typed, reads one fixed tool, and hands down only the token', async () => {
    process.env.SECRET_FOR_TEST = 'must not reach the child';
    process.env.HOMENODE_PASS_TOKEN = 'hn_must_not_reach_the_child';
    const { app, server, api } = await serverSetup();
    try {
      const add = (extra: object) => api('POST', '/api/connectors/tools', { entry_id: 'mausbot', command: [process.execPath, FIXTURE, '--flag'], ...extra });
      // A token needs the variable name the program expects; names that change how a program starts are refused.
      expect((await add({ token: 'k' })).status).toBe(400);
      expect((await add({ token: 'k', token_env: 'NODE_OPTIONS' })).status).toBe(400);
      expect((await add({ token: 'k', token_env: 'LD_PRELOAD' })).status).toBe(400);
      expect((await add({ cwd: '/no/such/folder/anywhere' })).status).toBe(400);
      expect(app.sources.list().length).toBe(0);

      const made = await add({ token: 'notes-key-1', token_env: 'NOTES_KEY' });
      expect(made.status).toBe(200);
      expect(made.json).toMatchObject({ transport: 'stdio', enabled: false, tool: null });
      expect(made.json.link).toMatchObject({ route: 'source', ref_type: 'source' });
      expect(JSON.stringify(made.json)).not.toContain('notes-key-1');
      const id = made.json.id;

      const tools = (await api('GET', `/api/connectors/tools/${id}/tools`)).json.tools;
      expect(tools.map((t: any) => [t.name, t.read_only])).toEqual([['list_notes', true], ['delete_note', false]]);
      // A tool that does not say it only reads needs the owner's explicit confirmation.
      expect((await api('PUT', `/api/connectors/tools/${id}`, { tool: 'delete_note', args: { id: '1' } })).status).toBe(409);
      expect((await api('PUT', `/api/connectors/tools/${id}`, { tool: 'list_notes', args: { topic: 'launch' }, enabled: true })).status).toBe(200);

      const lines = await app.sources.read(id, 'owner');
      expect(lines[0]).toBe('Note about launch: the launch moved to Tuesday.');
      expect(lines).toContain('key=notes-key-1');
      expect(lines).toContain('args=--flag');
      expect(lines).toContain('leaked=nothing');
      // What the tool printed is only text: nothing was drafted, sent or remembered because of it.
      expect(app.outbox.list('all').length).toBe(0);
      expect(app.vault.count()).toBe(0);
      expect(app.audit.list({ limit: 20 }).items.some((a) => a.action === 'read.connector')).toBe(true);

      const links = (await api('GET', '/api/links')).json.items;
      expect(links.find((l: any) => l.ref_id === id).alive).toBe(true);
      // Disconnecting removes the source and its token.
      expect((await api('DELETE', `/api/links/${made.json.link.id}`)).status).toBe(200);
      expect(app.sources.get(id)).toBeNull();
      expect(app.secrets.get(`mcp.source.${id}.token`)).toBeNull();
    } finally {
      delete process.env.SECRET_FOR_TEST;
      delete process.env.HOMENODE_PASS_TOKEN;
      await server.close();
      app.close();
    }
  });

  it('says plainly when the program is not on this computer', async () => {
    const { app, server, api } = await serverSetup();
    try {
      const made = await api('POST', '/api/connectors/tools', { name: 'Missing', link: true, command: ['no-such-program-anywhere-12345'] });
      expect(made.status).toBe(200);
      const tools = await api('GET', `/api/connectors/tools/${made.json.id}/tools`);
      expect(tools.status).toBe(400);
      expect(tools.json.error).toMatch(/not found on this computer|Could not reach/);
      // Removing the source from Settings also removes the connection.
      expect((await api('DELETE', `/api/connectors/tools/${made.json.id}`)).status).toBe(200);
      expect((await api('GET', '/api/links')).json.items.length).toBe(0);
    } finally {
      await server.close();
      app.close();
    }
  });
});
