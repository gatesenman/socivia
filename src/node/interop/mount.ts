import type http from 'node:http';
import type { Pass, Passes } from '../auth/passes.js';

/** What the local server hands to an inbound adapter for one request. Host and origin were already checked. */
export interface MountContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  method: string;
  /** The browser's Sec-Fetch-Site header, if a browser sent the request. */
  fetchSite: string | undefined;
  readBody(max?: number): Promise<Buffer>;
  send(status: number, body: unknown, headers?: Record<string, string>): void;
}

/**
 * A door of this app that speaks an outside protocol (the MCP endpoint, the AG-UI endpoint, an
 * incoming webhook, the return address of a sign-in). The local server knows nothing about what
 * is behind a door: it checks host and origin, finds the door by its path and hands the request over.
 */
export interface Mount {
  name: string;
  match(pathname: string): boolean;
  handle(c: MountContext): Promise<void>;
  /** Called once the server knows its own address, for doors that have to hand that address out. */
  listening?(origin: string): void;
}

/** The pass that a caller's bearer token stands for, or null. Answers 401 itself when there is none. */
export function passOf(c: MountContext, passes: Passes): Pass | null {
  const auth = /^Bearer\s+(.+)$/i.exec(String(c.req.headers.authorization ?? ''));
  const pass = auth ? passes.findByToken(auth[1].trim()) : null;
  if (!pass) c.send(401, { error: 'A valid pass token is needed.' }, { 'www-authenticate': 'Bearer' });
  return pass;
}

/** Reads a JSON body, or answers 415/400 itself and returns undefined. */
export async function jsonBody(c: MountContext, max?: number): Promise<unknown | undefined> {
  if (!/^application\/json\b/i.test(String(c.req.headers['content-type'] ?? ''))) return void c.send(415, { error: 'JSON only.' });
  try {
    return JSON.parse((await c.readBody(max)).toString('utf8'));
  } catch {
    return void c.send(400, { error: 'Not valid JSON.' });
  }
}
