#!/usr/bin/env node
/**
 * This node as an ACP agent, for editors and other programs that start an agent as a child
 * program and speak the Agent Client Protocol over stdin/stdout. The pass token comes from the
 * HOMENODE_PASS_TOKEN environment variable (the Connect page issues one). Only protocol
 * messages go to stdout; anything for a human goes to stderr.
 */
import readline from 'node:readline';
import { createApp } from '../app.js';
import { AcpAgent } from '../interop/adapters/acp-agent.js';
import { BRAND } from '../../shared/brand.js';

const token = process.env.HOMENODE_PASS_TOKEN;
if (!token) {
  process.stderr.write('Set HOMENODE_PASS_TOKEN to a pass token issued on the Connect page.\n');
  process.exit(2);
}
const app = await createApp();
const pass = app.passes.findByToken(token);
if (!pass || !pass.active) {
  process.stderr.write('That pass token is unknown, revoked or expired.\n');
  app.close();
  process.exit(2);
}

const agent = new AcpAgent({
  info: { name: 'homenode', title: BRAND.name, version: BRAND.version },
  write: (m) => process.stdout.write(JSON.stringify(m) + '\n'),
  answer: async (text, history) => (await app.face.answer(pass, { text, history, via: 'acp' })).text,
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => void agent.handle(line).catch((e) => process.stderr.write(`${(e as Error).message}\n`)));
const stop = async () => {
  await agent.whenIdle();
  app.close();
  process.exit(0);
};
rl.on('close', () => void stop());
process.on('SIGINT', () => void stop());
