import Database from 'better-sqlite3-multiple-ciphers';
import * as sqliteVec from 'sqlite-vec';
import path from 'node:path';
import fs from 'node:fs';

export type DB = Database.Database;

const MIGRATIONS: string[] = [
  // 1: core tables
  `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE memories (
    rowid INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    content TEXT NOT NULL,
    domain TEXT NOT NULL,
    source_type TEXT NOT NULL,
    source_ref TEXT,
    source_partner TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    confidence REAL NOT NULL DEFAULT 1,
    visibility TEXT NOT NULL DEFAULT 'partners',
    tags TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX memories_domain ON memories(domain);
  CREATE INDEX memories_updated ON memories(updated_at);
  CREATE VIRTUAL TABLE memories_fts USING fts5(tokens, tokenize = 'unicode61');

  CREATE TABLE proposals (
    id TEXT PRIMARY KEY,
    content TEXT NOT NULL,
    domain TEXT NOT NULL,
    confidence REAL NOT NULL DEFAULT 0.8,
    visibility TEXT NOT NULL DEFAULT 'partners',
    tags TEXT NOT NULL DEFAULT '[]',
    source_type TEXT NOT NULL,
    source_ref TEXT,
    source_partner TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL,
    decided_at TEXT,
    memory_id TEXT
  );
  CREATE INDEX proposals_status ON proposals(status);

  CREATE TABLE passes (
    id TEXT PRIMARY KEY,
    holder_type TEXT NOT NULL,
    holder_id TEXT NOT NULL,
    holder_name TEXT NOT NULL,
    domains TEXT NOT NULL,
    can_propose INTEGER NOT NULL DEFAULT 1,
    token_hash TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT,
    revoked_at TEXT
  );
  CREATE INDEX passes_holder ON passes(holder_type, holder_id);
  CREATE INDEX passes_token ON passes(token_hash);

  CREATE TABLE audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT,
    domain TEXT,
    detail TEXT
  );
  CREATE INDEX audit_ts ON audit(ts);

  CREATE TABLE conversations (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    channel TEXT NOT NULL DEFAULT 'app',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    partner TEXT,
    model TEXT,
    tokens_in INTEGER,
    tokens_out INTEGER,
    memory_ids TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
  );
  CREATE INDEX messages_conv ON messages(conversation_id, created_at);

  CREATE TABLE inbox (
    id TEXT PRIMARY KEY,
    channel TEXT NOT NULL,
    kind TEXT NOT NULL,
    sender TEXT,
    text TEXT NOT NULL,
    received_at TEXT NOT NULL,
    processed_run_id TEXT
  );

  CREATE TABLE workflows (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0,
    schedule TEXT NOT NULL,
    config TEXT NOT NULL DEFAULT '{}',
    last_run_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    workflow_id TEXT NOT NULL,
    workflow_type TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    status TEXT NOT NULL,
    output TEXT,
    error TEXT,
    tokens_in INTEGER NOT NULL DEFAULT 0,
    tokens_out INTEGER NOT NULL DEFAULT 0,
    minutes_saved REAL NOT NULL DEFAULT 0
  );
  CREATE INDEX runs_started ON runs(started_at);

  CREATE TABLE outbox (
    id TEXT PRIMARY KEY,
    run_id TEXT,
    channel TEXT NOT NULL,
    recipient TEXT,
    subject TEXT,
    body TEXT NOT NULL,
    context TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL,
    decided_at TEXT
  );

  CREATE TABLE ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    kind TEXT NOT NULL,
    ref TEXT,
    label TEXT,
    provider TEXT,
    model TEXT,
    tokens_in INTEGER NOT NULL DEFAULT 0,
    tokens_out INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL,
    minutes_saved REAL NOT NULL DEFAULT 0
  );
  CREATE INDEX ledger_ts ON ledger(ts);
  `,
];

export interface OpenOptions {
  /** 64 hex characters (32 bytes). */
  keyHex: string;
}

/**
 * Opens (or creates) the encrypted database. Encryption is SQLCipher-compatible; without the
 * key the file cannot be read. sqlite-vec is loaded for vector search, FTS5 is built in.
 */
export function openDatabase(file: string, opts: OpenOptions): DB {
  if (!/^[0-9a-f]{64}$/.test(opts.keyHex)) throw new Error('Database key must be 64 hex characters.');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new Database(file);
  db.pragma(`cipher='sqlcipher'`);
  db.pragma(`key="x'${opts.keyHex}'"`);
  try {
    db.prepare('SELECT count(*) FROM sqlite_master').get();
  } catch (e) {
    db.close();
    throw new Error('Could not open the database: wrong key or damaged file.');
  }
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  sqliteVec.load(db);
  migrate(db);
  return db;
}

function migrate(db: DB) {
  const current = db.pragma('user_version', { simple: true }) as number;
  for (let v = current; v < MIGRATIONS.length; v++) {
    const run = db.transaction(() => {
      db.exec(MIGRATIONS[v]);
      db.pragma(`user_version = ${v + 1}`);
    });
    run();
  }
}

export function getMeta(db: DB, key: string): string | null {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setMeta(db: DB, key: string, value: string) {
  db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

export function getSetting<T>(db: DB, key: string, fallback: T): T {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  if (!row) return fallback;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return fallback;
  }
}

export function setSetting(db: DB, key: string, value: unknown) {
  db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
}
