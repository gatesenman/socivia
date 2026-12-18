#!/usr/bin/env node
// Starts the desktop window if Electron is installed, otherwise the app in your browser.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const wantWeb = process.argv.includes('--web');

let electron = null;
if (!wantWeb) {
  try {
    electron = require('electron'); // the path of the Electron program
  } catch {
    electron = null;
  }
}

const child =
  typeof electron === 'string'
    ? spawn(electron, [path.join(root, 'src/desktop/main.cjs')], { stdio: 'inherit', cwd: root, env: { ...process.env, HOMENODE_NODE_BIN: process.execPath } })
    : spawn(process.execPath, [path.join(root, 'dist/node/main.js'), '--open'], { stdio: 'inherit', cwd: root });

if (typeof electron !== 'string' && !wantWeb) console.log('The desktop window (Electron) is not installed, so the app opens in your browser instead.');
child.on('exit', (code) => process.exit(code ?? 0));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
