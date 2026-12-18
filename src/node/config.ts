import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

/** Where the home node keeps its data. Override with HOMENODE_HOME. */
export function resolveDataDir(): string {
  const override = process.env.HOMENODE_HOME;
  if (override) return path.resolve(override);
  const home = os.homedir();
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'HomeNode');
  if (process.platform === 'win32') return path.join(process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'HomeNode');
  return path.join(process.env.XDG_DATA_HOME ?? path.join(home, '.local', 'share'), 'homenode');
}

export function ensureDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export const DEFAULT_PORT = 4317;

export function nowIso(): string {
  return new Date().toISOString();
}

/** The folder this program was installed in (the one that holds package.json). */
export function appDir(): string {
  return path.resolve(fileURLToPath(import.meta.url), '../../..');
}
