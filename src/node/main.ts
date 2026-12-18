#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { DEFAULT_PORT } from './config.js';
import { startServer } from './http/server.js';
import { BRAND } from '../shared/brand.js';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const value = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

function openInBrowser(url: string) {
  const cmd = process.platform === 'darwin' ? ['open', url] : process.platform === 'win32' ? ['cmd', '/c', 'start', '', url] : ['xdg-open', url];
  try {
    spawn(cmd[0], cmd.slice(1), { stdio: 'ignore', detached: true }).on('error', () => undefined).unref();
  } catch {
    /* the address is printed below either way */
  }
}

const here = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.resolve(here, '../../ui');

const app = await createApp();
const server = await startServer(app, { port: Number(value('port') ?? process.env.HOMENODE_PORT ?? DEFAULT_PORT), uiDir });

// Other local tools find the running node here. Readable by this user only.
const runtimeFile = path.join(app.dataDir, 'runtime.json');
fs.writeFileSync(runtimeFile, JSON.stringify({ pid: process.pid, port: server.port, origin: server.origin, started_at: new Date().toISOString() }), { mode: 0o600 });

app.engine.start();
app.telegram.start();

// The desktop shell reads this line to know where to point its window.
process.stdout.write(`HOMENODE_READY ${JSON.stringify({ url: server.url, port: server.port })}\n`);
if (!flag('quiet')) {
  process.stdout.write(`\n${BRAND.name} ${BRAND.version} is running on this computer.\nOpen: ${server.url}\nData: ${app.dataDir}\nSecrets: ${app.secrets.backend === 'keychain' ? 'system keychain' : 'file in the data folder (no system keychain found)'}\nPress Ctrl+C to stop.\n`);
}
if (flag('open')) openInBrowser(server.url);

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  try {
    fs.rmSync(runtimeFile, { force: true });
  } catch {
    /* ignore */
  }
  await server.close();
  app.close();
  process.exit(0);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
// When started by the desktop shell, the node stops when the shell goes away.
if (flag('child')) process.stdin.on('end', stop).resume();
