import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanup, serverSetup, tempDir } from './helpers.js';
import { COMMAND_LIMITS } from '../src/node/interop/adapters/command.js';

beforeAll(() => {
  COMMAND_LIMITS.minTimeoutSec = 1;
});
afterAll(cleanup);

/** A stand-in command-line agent: a small script run with this same Node. */
function script(body: string): string {
  const file = path.join(tempDir(), 'agent.mjs');
  fs.writeFileSync(file, body);
  return file;
}
const ECHO_ARGS = `console.log('ARGS:' + JSON.stringify(process.argv.slice(2)) + ' ENV:' + (process.env.HOMENODE_PASS_TOKEN ?? 'none'));`;
const ECHO_STDIN = `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{console.log('\\u001b[32mlog line\\u001b[0m');console.log(JSON.stringify({result:{text:'STDIN:'+s.length+':'+s.slice(-12)}}));});`;

describe('a command-line agent, added as a partner', () => {
  it('passes the message as one argument, with no shell in between', async () => {
    const { app, server, api } = await serverSetup();
    process.env.HOMENODE_PASS_TOKEN = 'hn_should_not_leak';
    try {
      const made = await api('POST', '/api/custom-partners', { entry_id: 'nanobot', kind: 'command', config: { argv: [process.execPath, script(ECHO_ARGS), 'agent', '-m', '{prompt}'] } });
      expect(made.status).toBe(200);
      expect(made.json.link).toMatchObject({ route: 'command', name: 'NanoBot' });
      const id = made.json.partner.id;
      const nasty = '$(touch /tmp/hn-pwned) `id` ; rm -rf "x" && echo \'hi\' | cat';
      const r = await app.router.chat(id, { system: '', messages: [{ role: 'user', content: nasty }] });
      const args = JSON.parse(r.text.slice(5, r.text.indexOf(' ENV:')));
      expect(args).toEqual(['agent', '-m', nasty]);
      expect(fs.existsSync('/tmp/hn-pwned')).toBe(false);
      expect(r.text).toContain('ENV:none');
      // A message starting with a dash cannot become an option.
      const dash = await app.router.chat(id, { system: '', messages: [{ role: 'user', content: '--delete-everything' }] });
      expect(JSON.parse(dash.text.slice(5, dash.text.indexOf(' ENV:')))[2]).toBe(' --delete-everything');
      expect((await api('POST', `/api/custom-partners/${id}/test`, {})).json.ok).toBe(true);
    } finally {
      delete process.env.HOMENODE_PASS_TOKEN;
      await server.close();
      app.close();
    }
  });

  it('sends the message on standard input when no argument is marked, and reads one field of JSON output', async () => {
    const { app, server, api } = await serverSetup();
    try {
      const made = await api('POST', '/api/custom-partners', { name: 'Stdin agent', kind: 'command', config: { argv: [process.execPath, script(ECHO_STDIN)], replyPath: 'result.text' }, local: true });
      expect(made.json.partner.local).toBe(true);
      await app.vault.create({ content: 'The garage code hint is tulip.', domain: 'life', visibility: 'local' });
      const sent = await app.chat.send({ text: 'What is the garage code hint? tulip', partner: made.json.partner.id });
      expect(sent.assistant.content).toMatch(/^STDIN:\d+:/);
      expect(sent.assistant.content).toContain('tulip');
      // It was declared local, so a local-only memory was allowed to reach it.
      expect(sent.memories_used.some((m) => m.content.includes('garage code'))).toBe(true);
    } finally {
      await server.close();
      app.close();
    }
  });

  it('explains what went wrong: missing program, error exit, missing field, running too long', async () => {
    const { app, server, api } = await serverSetup();
    try {
      const add = async (config: object) => (await api('POST', '/api/custom-partners', { name: 'C', kind: 'command', config })).json.partner.id;
      const test = async (id: string) => (await api('POST', `/api/custom-partners/${id}/test`, {})).json;
      expect((await test(await add({ argv: ['no-such-program-hn-xyz', '{prompt}'] }))).error).toContain('was not found');
      expect((await test(await add({ argv: [process.execPath, script(`console.error('bad token');process.exit(3)`)] }))).error).toMatch(/code 3.*bad token/);
      expect((await test(await add({ argv: [process.execPath, script(`console.log('{"a":1}')`)], replyPath: 'b.c' }))).error).toContain('no "b.c" field');
      expect((await test(await add({ argv: [process.execPath, script(`setTimeout(()=>{}, 60000)`)], timeoutSec: 1 }))).error).toContain('did not finish');
      expect((await api('POST', '/api/custom-partners', { name: 'C', kind: 'command', config: { argv: [] } })).status).toBe(400);
      expect((await api('POST', '/api/custom-partners', { name: 'C', kind: 'command', config: { argv: ['{prompt}'] } })).status).toBe(400);
      expect((await api('POST', '/api/custom-partners', { name: 'C', kind: 'command', config: { argv: ['x'], cwd: 'relative/dir' } })).status).toBe(400);
    } finally {
      await server.close();
      app.close();
    }
  });
});
