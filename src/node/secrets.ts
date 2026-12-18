import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Secret storage. Model keys, the Telegram bot token, the mail password and the database key
 * live here, never in the database and never in ordinary settings.
 *
 * Preferred backend: the operating system keychain (macOS Keychain, Windows Credential Manager,
 * Linux Secret Service). If the keychain cannot be used, falls back to a file that only the
 * current user can read; the UI says so, because that is weaker.
 */
export interface SecretStore {
  readonly backend: 'keychain' | 'file' | 'memory';
  get(name: string): string | null;
  set(name: string, value: string): void;
  delete(name: string): void;
}

const SERVICE = 'homenode';

class KeychainStore implements SecretStore {
  readonly backend = 'keychain' as const;
  constructor(private readonly Entry: any, private readonly service: string) {}
  get(name: string): string | null {
    try {
      const v = new this.Entry(this.service, name).getPassword();
      return v ?? null;
    } catch {
      return null;
    }
  }
  set(name: string, value: string): void {
    new this.Entry(this.service, name).setPassword(value);
  }
  delete(name: string): void {
    try {
      new this.Entry(this.service, name).deletePassword();
    } catch {
      /* not there */
    }
  }
}

class FileStore implements SecretStore {
  readonly backend = 'file' as const;
  private data: Record<string, string> = {};
  constructor(private readonly file: string) {
    if (fs.existsSync(file)) {
      try {
        this.data = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        throw new Error(`Secrets file is damaged: ${file}`);
      }
    }
  }
  private save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    try {
      fs.chmodSync(this.file, 0o600);
    } catch {
      /* Windows */
    }
  }
  get(name: string) {
    return this.data[name] ?? null;
  }
  set(name: string, value: string) {
    this.data[name] = value;
    this.save();
  }
  delete(name: string) {
    delete this.data[name];
    this.save();
  }
}

export class MemoryStore implements SecretStore {
  readonly backend = 'memory' as const;
  private data = new Map<string, string>();
  get(name: string) {
    return this.data.get(name) ?? null;
  }
  set(name: string, value: string) {
    this.data.set(name, value);
  }
  delete(name: string) {
    this.data.delete(name);
  }
}

/**
 * Opens the secret store for a data directory.
 * HOMENODE_SECRETS=file forces the file backend (used by tests and on systems without a keychain).
 */
export async function openSecretStore(dataDir: string): Promise<SecretStore> {
  const file = path.join(dataDir, 'secrets.json');
  const forced = process.env.HOMENODE_SECRETS;
  // Once a data directory uses the file backend, keep using it, so the database key is never lost.
  if (forced === 'file' || fs.existsSync(file)) return new FileStore(file);
  try {
    const mod: any = await import('@napi-rs/keyring');
    const Entry = mod.Entry ?? mod.default?.Entry;
    // Each data directory gets its own keychain service name, so two installs never share a key.
    const service = `${SERVICE}:${crypto.createHash('sha256').update(path.resolve(dataDir)).digest('hex').slice(0, 12)}`;
    const store = new KeychainStore(Entry, service);
    const probe = `probe-${crypto.randomBytes(4).toString('hex')}`;
    store.set(probe, 'ok');
    const ok = store.get(probe) === 'ok';
    store.delete(probe);
    if (ok) return store;
  } catch {
    /* fall through */
  }
  return new FileStore(file);
}

/** Returns the database key, creating one on first run. */
export function getOrCreateDbKey(store: SecretStore): string {
  const fromEnv = process.env.HOMENODE_DB_KEY;
  if (fromEnv && /^[0-9a-f]{64}$/i.test(fromEnv)) return fromEnv.toLowerCase();
  let key = store.get('db-key');
  if (!key) {
    key = crypto.randomBytes(32).toString('hex');
    store.set('db-key', key);
    if (store.get('db-key') !== key) throw new Error('Could not save the database key.');
  }
  return key;
}
