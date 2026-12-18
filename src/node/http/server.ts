import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { App } from '../app.js';
import { handleApi, HttpError } from './api.js';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const COOKIE = 'hn_session';
const MAX_BODY = 30 * 1024 * 1024;

export interface ServerHandle {
  port: number;
  /** The session secret. Whoever opens `url` once gets it as a cookie. */
  token: string;
  url: string;
  origin: string;
  close(): Promise<void>;
}

function send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
  res.end(data);
}

function safeEqual(a: string, b: string): boolean {
  const x = crypto.createHash('sha256').update(a).digest();
  const y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
}

async function readBody(req: http.IncomingMessage, max = MAX_BODY): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) throw new HttpError(413, 'Too large.');
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * The local server: the app's own pages, its API, and the doors the interop layer mounts (the
 * vault's MCP endpoint and so on). It listens on this computer only (127.0.0.1). The API needs
 * the session secret made at start; each mounted door checks its own secret. Requests that arrive
 * under any other host name or from any other web page are refused, so a site open in the
 * browser cannot reach it. The server itself speaks no outside protocol.
 */
export async function startServer(app: App, opts: { port?: number; uiDir: string; token?: string }): Promise<ServerHandle> {
  const token = opts.token ?? crypto.randomBytes(32).toString('base64url');
  const uiRoot = path.resolve(opts.uiDir);
  let port = 0;

  const allowedHosts = () => new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const allowedOrigins = () => new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);

  const server = http.createServer(async (req, res) => {
    try {
      // 1. Only this computer's own name for the server (stops DNS rebinding).
      if (!allowedHosts().has(String(req.headers.host ?? '').toLowerCase())) return send(res, 403, { error: 'Forbidden host.' });
      // 2. No other web page may call in.
      const origin = req.headers.origin;
      if (origin && !allowedOrigins().has(origin)) return send(res, 403, { error: 'Forbidden origin.' });
      const fetchSite = req.headers['sec-fetch-site'];
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
      const method = req.method ?? 'GET';

      // ---- doors that speak an outside protocol (the interop layer supplies them; each brings its own secret) ----
      const mount = app.mounts.find((m) => m.match(url.pathname));
      if (mount) return void (await mount.handle({ req, res, url, method, fetchSite: typeof fetchSite === 'string' ? fetchSite : undefined, readBody: (max) => readBody(req, max), send: (status, body, headers) => send(res, status, body, headers) }));

      // ---- first visit: trade the secret in the address for a cookie ----
      if (method === 'GET' && url.pathname === '/' && url.searchParams.has('t')) {
        if (!safeEqual(url.searchParams.get('t') ?? '', token)) return send(res, 403, 'This link is no longer valid. Open the app again.', { 'content-type': 'text/plain; charset=utf-8' });
        res.writeHead(303, { location: '/', 'set-cookie': `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
        return void res.end();
      }

      // ---- API: needs the session ----
      if (url.pathname.startsWith('/api/')) {
        if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return send(res, 403, { error: 'Forbidden.' });
        const cookie = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(String(req.headers.cookie ?? ''))?.[1] ?? '';
        const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? ''))?.[1] ?? '';
        if (!safeEqual(cookie || bearer, token)) return send(res, 401, { error: 'Open the app from its own window or launcher link.', code: 'no_session' });
        let body: unknown = undefined;
        if (method !== 'GET' && method !== 'DELETE') {
          if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) return send(res, 415, { error: 'JSON only.' });
          const raw = await readBody(req);
          try {
            body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
          } catch {
            return send(res, 400, { error: 'Not valid JSON.' });
          }
        }
        const result = await handleApi(app, method, url.pathname, url.searchParams, body);
        const extra: Record<string, string> = url.pathname === '/api/export' ? { 'content-disposition': `attachment; filename="memories-${new Date().toISOString().slice(0, 10)}.json"` } : {};
        return send(res, 200, result ?? { ok: true }, extra);
      }

      // ---- the app's own pages ----
      if (method !== 'GET' && method !== 'HEAD') return send(res, 405, { error: 'Not allowed.' });
      let rel = decodeURIComponent(url.pathname);
      if (rel === '/') rel = '/index.html';
      const file = path.resolve(uiRoot, `.${rel}`);
      if (!file.startsWith(uiRoot + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, 'Not found', { 'content-type': 'text/plain; charset=utf-8' });
      res.writeHead(200, {
        'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        // Nothing is loaded from anywhere but this server: no outside scripts, fonts, images or requests.
        'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      });
      if (method === 'HEAD') return void res.end();
      fs.createReadStream(file).pipe(res);
    } catch (e) {
      if (res.headersSent) return void res.end();
      if (e instanceof HttpError) return send(res, e.status, { error: e.message, code: e.code });
      send(res, 500, { error: 'Something went wrong.' });
    }
  });

  const want = opts.port ?? 0;
  // If the usual port is taken, the next few are tried.
  for (let i = 0; ; i++) {
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(want === 0 ? 0 : want + i, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE' || want === 0 || i >= 20) throw e;
    }
  }
  port = (server.address() as import('node:net').AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;
  for (const m of app.mounts) m.listening?.(origin);
  return {
    port,
    token,
    origin,
    url: `${origin}/?t=${token}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
