import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp, type App, type AppOptions } from '../src/node/app.js';
import { MemoryStore } from '../src/node/secrets.js';
import type { ChatRequest, ChatResult, ModelInfo, ModelProvider } from '../src/node/interop/model.js';
import type { MailItem, MailSource, MailSender } from '../src/node/interop/adapters/email.js';
import type { CalendarEvent, CalendarSource } from '../src/node/interop/adapters/calendar-ics.js';
import { startServer } from '../src/node/http/server.js';

const dirs: string[] = [];

export function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'homenode-test-'));
  dirs.push(dir);
  return dir;
}

export function cleanup() {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
}

export async function makeApp(opts: AppOptions = {}): Promise<App> {
  return createApp({ dataDir: tempDir(), secrets: new MemoryStore(), ...opts });
}

/** A stand-in model: records what it was sent and answers from a script. It never goes online. */
export class ScriptedProvider implements ModelProvider {
  readonly label: string;
  readonly requests: ChatRequest[] = [];
  reply: (req: ChatRequest) => string = () => 'ok';

  constructor(readonly id = 'scripted', readonly runsLocally = false) {
    this.label = `Scripted (${id})`;
  }
  configured() {
    return true;
  }
  currentModel() {
    return 'scripted-1';
  }
  async listModels(): Promise<ModelInfo[]> {
    return [{ id: 'scripted-1' }];
  }
  async chat(req: ChatRequest): Promise<ChatResult> {
    this.requests.push(req);
    return { text: this.reply(req), model: 'scripted-1', tokensIn: 100, tokensOut: 20 };
  }
  /** Everything the model saw on its last call, as one string. */
  lastPrompt(): string {
    const r = this.requests.at(-1);
    return r ? `${r.system}\n${r.messages.map((m) => m.content).join('\n')}` : '';
  }
}

export class FakeMail implements MailSource, MailSender {
  items: MailItem[] = [];
  sent: { to: string; subject: string; body: string }[] = [];
  canSend = true;
  configured() {
    return true;
  }
  async fetchSince(since: Date): Promise<MailItem[]> {
    return this.items.filter((m) => new Date(m.date) >= since);
  }
  async send(msg: { to: string; subject: string; body: string }) {
    if (!this.canSend) throw new Error('send failed');
    this.sent.push(msg);
    return { messageId: `<${this.sent.length}@test>` };
  }
}

export class FakeCalendar implements CalendarSource {
  events: CalendarEvent[] = [];
  configured() {
    return true;
  }
  async eventsBetween(): Promise<CalendarEvent[]> {
    return this.events;
  }
}

export function mail(partial: Partial<MailItem>): MailItem {
  return { id: `m${Math.random()}`, from_name: 'Dana Lee', from_address: 'dana@example.com', subject: 'Hello', date: new Date().toISOString(), text: 'Hi', ...partial };
}

/** The app with its local web server running, and a helper that calls the API as the owner's own page would. */
export async function serverSetup() {
  const app = await makeApp();
  const uiDir = tempDir();
  fs.writeFileSync(path.join(uiDir, 'index.html'), '<!doctype html><title>ui</title>');
  const server = await startServer(app, { uiDir });
  const api = async (method: string, p: string, body?: unknown) => {
    const res = await fetch(server.origin + p, { method, headers: { authorization: `Bearer ${server.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    return { status: res.status, json: (await res.json().catch(() => null)) as any };
  };
  return { app, server, api };
}
