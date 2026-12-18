import fs from 'node:fs';
import crypto from 'node:crypto';
import { auth, Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import { getSetting, setSetting, type DB } from '../../db.js';
import type { SecretStore } from '../../secrets.js';
import type { Audit } from '../../auth/audit.js';
import { newId } from '../../ids.js';
import { BRAND } from '../../../shared/brand.js';
import { checkOutboundUrl, plain } from '../net.js';
import type { ToolSources } from '../model.js';
import type { Mount } from '../mount.js';
import type { ProbeHit, ProbeTarget } from '../adapter.js';
import { guardedFetch, SignInNeeded, SignInStore, SourceSignIn } from './mcp-oauth.js';

/**
 * Outside tools as reading sources, over MCP: at a web address (streamable HTTP), or through a
 * command on this computer that the owner typed in (stdio). The command is started for one
 * call and stopped again; it is never taken from a model, a mail or a page.
 *
 * The owner adds a server, picks ONE tool on it and fixes its arguments. A workflow run calls
 * exactly that tool with exactly those arguments and reads the text that comes back as outside
 * material. A model never chooses a tool or its arguments here, so nothing written in a mail or
 * a page can make this app call anything. Tools that do not declare themselves read-only need
 * the owner's explicit confirmation before they can be picked.
 */
export interface McpSource {
  id: string;
  name: string;
  /** http: the server's address. stdio: empty. */
  url: string;
  /** Missing on sources saved before 0.10, which are all http. */
  transport?: 'http' | 'stdio';
  /** stdio: the program and its arguments, one per item. Started without a shell. */
  command?: string[];
  /** stdio: the folder to start it in. */
  cwd?: string;
  /** stdio: the name of the environment variable that carries the token to the program. */
  token_env?: string;
  /** http: 'oauth' when the owner signs in on the product's own website instead of pasting a token. */
  auth?: 'token' | 'oauth';
  enabled: boolean;
  tool: string | null;
  args: Record<string, unknown>;
  /** The owner confirmed a tool that does not declare itself read-only. */
  confirmed_unmarked: boolean;
  last_ok: string | null;
  last_error: string | null;
}

export interface McpToolInfo {
  name: string;
  description: string;
  read_only: boolean;
}

export type { ToolSources };

const KEY = 'connector.mcp.sources';
const secretKey = (id: string) => `mcp.source.${id}.token`;
const MAX_SOURCES = 12;
const SIGNIN_MINUTES = 10;
const MAX_TEXT = 6000;
/** Names the token may not be passed under: they change how a program starts rather than hand it a secret. */
const ENV_BLOCKED = /^(PATH|HOME|SHELL|USER|PWD|IFS|NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONSTARTUP|LD_.*|DYLD_.*|HOMENODE_.*|ELECTRON_.*|npm_config_.*)$/i;

function cleanCommand(raw: unknown): string[] {
  const argv = Array.isArray(raw) ? raw.map((x) => String(x)) : [];
  if (!argv.length || !argv[0].trim()) throw new Error('Give the command that starts it, one part per line.');
  if (argv.length > 40 || argv.some((a) => a.length > 1000 || a.includes('\0'))) throw new Error('That command is too long.');
  return [argv[0].trim(), ...argv.slice(1)];
}

export class McpSources implements ToolSources {
  private readonly signIns: SignInStore;
  /** Sign-ins the owner has started and not finished: one-time state value -> which source, until when. */
  private readonly pending = new Map<string, { sourceId: string; until: number }>();
  /** Where a product sends the browser back after a sign-in. Set by the local server once it knows its port. */
  callbackUrl: string | null = null;

  constructor(private readonly db: DB, private readonly secrets: SecretStore, private readonly audit: Audit) {
    this.signIns = new SignInStore(secrets);
  }

  private all(): McpSource[] {
    return getSetting<McpSource[]>(this.db, KEY, []);
  }
  private save(list: McpSource[]) {
    setSetting(this.db, KEY, list);
  }

  list(): (McpSource & { has_token: boolean; signed_in: boolean })[] {
    return this.all().map((s) => ({ ...s, has_token: !!this.secrets.get(secretKey(s.id)), signed_in: s.auth === 'oauth' && this.signIns.signedIn(s.id) }));
  }

  signedIn(id: string): boolean {
    return this.signIns.signedIn(id);
  }

  private returnAddress(): string {
    if (!this.callbackUrl) throw new Error('Signing in needs the app to be running with its window or browser page.');
    return this.callbackUrl;
  }

  /**
   * The owner pressed "sign in". Finds the product's sign-in page and returns its address for the
   * owner's browser. Nothing is opened from here. If an earlier sign-in still works, says so instead.
   */
  async beginSignIn(id: string): Promise<{ signed_in: true } | { signed_in: false; url: string }> {
    const src = this.get(id);
    if (!src || src.auth !== 'oauth') throw new Error('This outside tool does not use a website sign-in.');
    for (const [k, v] of this.pending) if (v.until < Date.now() || v.sourceId === id) this.pending.delete(k);
    const state = crypto.randomBytes(32).toString('base64url');
    let url: URL | null = null;
    const provider = new SourceSignIn(this.signIns, id, this.returnAddress(), { state, open: (u) => (url = u) });
    const result = await auth(provider, { serverUrl: checkOutboundUrl(src.url), fetchFn: guardedFetch });
    if (result === 'AUTHORIZED') return { signed_in: true };
    if (!url) throw new Error('It did not give a sign-in page.');
    this.pending.set(state, { sourceId: id, until: Date.now() + SIGNIN_MINUTES * 60_000 });
    this.audit.log({ actor: 'owner', action: 'connector.signin_start', detail: { kind: 'mcp', id, host: (url as URL).host } });
    return { signed_in: false, url: (url as URL).toString() };
  }

  /**
   * The browser came back from the product. Only a state value this app made itself, once, and
   * recently, is accepted; the code that comes with it is traded for tokens for that one source.
   */
  async finishSignIn(params: URLSearchParams): Promise<McpSource> {
    const state = params.get('state') ?? '';
    const waiting = this.pending.get(state);
    this.pending.delete(state);
    if (!waiting || waiting.until < Date.now()) throw new Error('This sign-in was not started here, or it took too long.');
    const src = this.get(waiting.sourceId);
    if (!src || src.auth !== 'oauth') throw new Error('That outside tool is gone.');
    const code = params.get('code');
    if (!code || params.get('error')) {
      this.audit.log({ actor: 'owner', action: 'connector.signin_failed', detail: { kind: 'mcp', id: src.id } });
      throw new Error('The sign-in was not completed.');
    }
    const provider = new SourceSignIn(this.signIns, src.id, this.returnAddress());
    try {
      const result = await auth(provider, { serverUrl: checkOutboundUrl(src.url), authorizationCode: code, iss: params.get('iss') ?? undefined, fetchFn: guardedFetch });
      if (result !== 'AUTHORIZED') throw new Error('not authorized');
    } catch {
      this.audit.log({ actor: 'owner', action: 'connector.signin_failed', detail: { kind: 'mcp', id: src.id } });
      throw new Error('The sign-in could not be completed.');
    }
    this.audit.log({ actor: 'owner', action: 'connector.signin', detail: { kind: 'mcp', id: src.id, name: src.name } });
    return src;
  }

  /** Forgets the sign-in on this computer. The product's own list of signed-in apps is the owner's to tidy. */
  signOut(id: string): boolean {
    if (!this.get(id)) return false;
    this.signIns.clear(id);
    this.audit.log({ actor: 'owner', action: 'connector.signout', detail: { kind: 'mcp', id } });
    return true;
  }

  enabled(): { id: string; name: string }[] {
    return this.all().filter((s) => s.enabled && s.tool).map((s) => ({ id: s.id, name: s.name }));
  }

  /** Give `url` for a server at a web address, or `command` for one started on this computer. */
  add(input: { name: string; url?: string | null; token?: string | null; command?: string[] | null; cwd?: string | null; token_env?: string | null; oauth?: boolean }): McpSource {
    const list = this.all();
    if (list.length >= MAX_SOURCES) throw new Error(`At most ${MAX_SOURCES} outside tools can be connected.`);
    const name = input.name.trim().slice(0, 60);
    if (!name) throw new Error('Give it a name.');
    const base = { id: newId('src'), name, enabled: false, tool: null, args: {}, confirmed_unmarked: false, last_ok: null, last_error: null };
    let src: McpSource;
    if (input.command?.length) {
      const command = cleanCommand(input.command);
      const cwd = input.cwd?.trim() || undefined;
      if (cwd && !(fs.existsSync(cwd) && fs.statSync(cwd).isDirectory())) throw new Error('That folder does not exist.');
      const tokenEnv = input.token_env?.trim() || undefined;
      if (tokenEnv && (!/^[A-Za-z_][A-Za-z0-9_]{0,80}$/.test(tokenEnv) || ENV_BLOCKED.test(tokenEnv))) throw new Error('That is not a usable name for the variable that carries the token.');
      if (input.token && !tokenEnv) throw new Error('Say under which variable name the program expects the token.');
      src = { ...base, url: '', transport: 'stdio', command, cwd, token_env: tokenEnv };
    } else {
      if (input.oauth && input.token) throw new Error('Give a token, or sign in on its website, not both.');
      src = { ...base, url: checkOutboundUrl(String(input.url ?? '').trim()).toString(), transport: 'http', ...(input.oauth ? { auth: 'oauth' as const } : {}) };
    }
    if (input.oauth && src.transport === 'stdio') throw new Error('A website sign-in only fits a server at a web address.');
    if (input.token) this.secrets.set(secretKey(src.id), input.token.trim());
    this.save([...list, src]);
    this.audit.log({ actor: 'owner', action: 'connector.add', detail: src.transport === 'stdio' ? { kind: 'mcp', name, command: src.command![0] } : { kind: 'mcp', name, host: new URL(src.url).host } });
    return src;
  }

  get(id: string): McpSource | null {
    return this.all().find((s) => s.id === id) ?? null;
  }

  remove(id: string): boolean {
    const list = this.all();
    if (!list.some((s) => s.id === id)) return false;
    this.save(list.filter((s) => s.id !== id));
    this.secrets.delete(secretKey(id));
    this.signIns.clear(id);
    this.audit.log({ actor: 'owner', action: 'connector.remove', detail: { kind: 'mcp', id } });
    return true;
  }

  /** Picks the tool and its fixed arguments, or switches the source on and off. */
  async update(id: string, patch: { name?: string; enabled?: boolean; tool?: string | null; args?: Record<string, unknown>; token?: string | null; confirm_unmarked?: boolean }): Promise<McpSource | null> {
    const list = this.all();
    const src = list.find((s) => s.id === id);
    if (!src) return null;
    if (patch.name !== undefined && patch.name.trim()) src.name = patch.name.trim().slice(0, 60);
    if (patch.token !== undefined) {
      if (patch.token) this.secrets.set(secretKey(id), patch.token.trim());
      else this.secrets.delete(secretKey(id));
    }
    if (patch.args !== undefined) {
      if (typeof patch.args !== 'object' || patch.args === null || Array.isArray(patch.args)) throw new Error('The arguments must be a JSON object.');
      if (JSON.stringify(patch.args).length > 4000) throw new Error('The arguments are too long.');
      src.args = patch.args;
    }
    if (patch.tool !== undefined && patch.tool !== src.tool) {
      if (patch.tool === null || patch.tool === '') {
        src.tool = null;
        src.enabled = false;
        src.confirmed_unmarked = false;
      } else {
        const info = (await this.tools(id)).find((t) => t.name === patch.tool);
        if (!info) throw new Error('That server has no tool with this name.');
        if (!info.read_only && !patch.confirm_unmarked) {
          const e = new Error('This tool does not declare itself read-only. Confirm that it only reads before using it.') as Error & { code?: string };
          e.code = 'unmarked_tool';
          throw e;
        }
        src.tool = info.name;
        src.confirmed_unmarked = !info.read_only;
      }
    }
    if (patch.enabled !== undefined) src.enabled = !!patch.enabled && !!src.tool;
    this.save(list);
    this.audit.log({ actor: 'owner', action: 'connector.update', detail: { kind: 'mcp', id, tool: src.tool, enabled: src.enabled, confirmed_unmarked: src.confirmed_unmarked } });
    return src;
  }

  private async withClient<T>(src: McpSource, fn: (c: Client) => Promise<T>): Promise<T> {
    const token = this.secrets.get(secretKey(src.id));
    const client = new Client({ name: 'home-node', version: BRAND.version });
    let transport: StreamableHTTPClientTransport | StdioClientTransport;
    if (src.transport === 'stdio') {
      const [command, ...args] = src.command ?? [];
      if (!command) throw new Error('No command is set.');
      // Only a short list of everyday variables is handed down, plus the token under the name the owner gave.
      const env = { ...getDefaultEnvironment(), ...(token && src.token_env ? { [src.token_env]: token } : {}) };
      transport = new StdioClientTransport({ command, args, cwd: src.cwd, env, stderr: 'ignore' });
    } else if (src.auth === 'oauth') {
      if (!this.signIns.signedIn(src.id)) throw new SignInNeeded();
      // Not interactive: a lapsed sign-in is refreshed if the product allows it, otherwise reported. No page is opened.
      transport = new StreamableHTTPClientTransport(checkOutboundUrl(src.url), { authProvider: new SourceSignIn(this.signIns, src.id, this.callbackUrl ?? 'http://127.0.0.1/oauth/callback'), fetch: guardedFetch });
    } else {
      transport = new StreamableHTTPClientTransport(checkOutboundUrl(src.url), token ? { authProvider: { token: async () => token } } : undefined);
    }
    const timer = setTimeout(() => void client.close().catch(() => undefined), 30_000);
    try {
      await client.connect(transport);
      return await fn(client);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT' && src.transport === 'stdio') throw new Error(`The program "${src.command?.[0]}" was not found on this computer.`);
      throw e;
    } finally {
      clearTimeout(timer);
      await client.close().catch(() => undefined);
    }
  }

  private mark(id: string, error: string | null) {
    const list = this.all();
    const src = list.find((s) => s.id === id);
    if (!src) return;
    if (error) src.last_error = error.slice(0, 300);
    else {
      src.last_ok = new Date().toISOString();
      src.last_error = null;
    }
    this.save(list);
  }

  async tools(id: string): Promise<McpToolInfo[]> {
    const src = this.all().find((s) => s.id === id);
    if (!src) throw new Error('No such outside tool.');
    try {
      const out = await this.withClient(src, async (c) => (await c.listTools()).tools);
      this.mark(id, null);
      return out.slice(0, 200).map((t) => ({ name: String(t.name).slice(0, 120), description: plain(String(t.description ?? ''), 300), read_only: t.annotations?.readOnlyHint === true }));
    } catch (e) {
      this.mark(id, (e as Error).message);
      throw new Error(`Could not reach "${src.name}": ${(e as Error).message}`);
    }
  }

  /** Calls the one tool the owner picked, with the arguments the owner fixed. Returns plain text lines. */
  async read(id: string, purpose: string): Promise<string[]> {
    const src = this.all().find((s) => s.id === id);
    if (!src || !src.enabled || !src.tool) return [];
    try {
      const res = await this.withClient(src, (c) => c.callTool({ name: src.tool!, arguments: src.args }));
      if (res.isError) throw new Error('The tool reported an error.');
      const text = (Array.isArray(res.content) ? res.content : [])
        .filter((p: any) => p?.type === 'text' && typeof p.text === 'string')
        .map((p: any) => p.text as string)
        .join('\n');
      this.mark(id, null);
      this.audit.log({ actor: purpose, action: 'read.connector', detail: { kind: 'mcp', name: src.name, tool: src.tool, chars: text.length } });
      return plain(text, MAX_TEXT).split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 80);
    } catch (e) {
      this.mark(id, (e as Error).message);
      throw new Error(`${src.name}: ${(e as Error).message}`);
    }
  }
}

/**
 * The door at /oauth/callback: the browser coming back from a sign-in on another product's website.
 * It arrives as a plain page visit from that website, so it carries no session. What makes it
 * acceptable is the one-time state value this app made when the owner pressed "sign in".
 */
export function signInReturnMount(sources: McpSources): Mount {
  const at = '/oauth/callback';
  return {
    name: 'sign-in-return',
    match: (pathname) => pathname === at,
    listening(origin) {
      sources.callbackUrl = origin + at;
    },
    async handle(c) {
      const page = (status: number, text: string) =>
        c.send(status, `<!doctype html><meta charset="utf-8"><title>${text}</title><body style="font-family:sans-serif;margin:3rem"><p>${text}</p>`, {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
          'referrer-policy': 'no-referrer',
        });
      if (c.method !== 'GET') return c.send(405, { error: 'GET only.' }, { allow: 'GET' });
      try {
        await sources.finishSignIn(c.url.searchParams);
        page(200, 'Signed in. You can close this tab and go back to the app. / 已登录，可以关掉这个标签页回到应用。');
      } catch {
        page(400, 'The sign-in was not completed. Start it again from the app. / 登录没有完成，请回到应用重新开始。');
      }
    },
  };
}

/** Reads the first JSON message out of a reply that is either JSON or a server-sent event stream. */
function firstMessage(type: string, raw: string): any {
  try {
    if (type.includes('text/event-stream')) {
      for (const line of raw.split(/\r?\n/)) if (line.startsWith('data:')) return JSON.parse(line.slice(5).trim());
      return null;
    }
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Looks at an address and says whether an MCP server answers there. It sends the protocol's
 * opening handshake and nothing else, closes the session it may have opened, and follows no redirect.
 */
export async function probeMcpSource(target: ProbeTarget): Promise<ProbeHit | null> {
  const given = target.url;
  const candidates = [given.toString()];
  if (given.pathname === '/' || given.pathname === '') candidates.push(new URL('/mcp', given).toString());
  let likely: ProbeHit | null = null;
  for (const url of candidates) {
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(target.timeoutMs),
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(target.key ? { authorization: `Bearer ${target.key}` } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'home-node', version: BRAND.version } } }),
      });
    } catch {
      continue;
    }
    if (res.status === 401) {
      const challenge = res.headers.get('www-authenticate') ?? '';
      await res.body?.cancel().catch(() => {});
      if (/^bearer\b/i.test(challenge.trim()) && !likely) {
        const signin = /resource_metadata=/i.test(challenge);
        likely = { route: 'source', confidence: 'likely', config: signin ? { url, oauth: true } : { url }, needs: signin ? 'signin' : 'key' };
      }
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      continue;
    }
    const raw = (await res.text().catch(() => '')).slice(0, 200_000);
    const msg = firstMessage(res.headers.get('content-type') ?? '', raw);
    const session = res.headers.get('mcp-session-id');
    if (session) void fetch(url, { method: 'DELETE', redirect: 'error', signal: AbortSignal.timeout(target.timeoutMs), headers: { 'mcp-session-id': session, ...(target.key ? { authorization: `Bearer ${target.key}` } : {}) } }).then((r) => r.body?.cancel()).catch(() => {});
    const result = msg?.result;
    if (result && typeof result === 'object' && (typeof result.protocolVersion === 'string' || result.serverInfo)) {
      const name = typeof result.serverInfo?.name === 'string' ? plain(result.serverInfo.name, 100) : undefined;
      return { route: 'source', confidence: 'sure', config: { url }, name };
    }
  }
  return likely;
}
