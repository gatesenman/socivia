import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockServer {
  origin: string;
  requests: { method: string; url: string; headers: http.IncomingHttpHeaders; body: any; raw: string }[];
  close(): Promise<void>;
}

/** A tiny loopback server standing in for another agent product. Nothing here goes online. */
export async function mockServer(handler: (req: { method: string; url: string; headers: http.IncomingHttpHeaders; body: any; raw: string }, res: http.ServerResponse) => void | Promise<void>): Promise<MockServer> {
  const requests: MockServer['requests'] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: any = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        /* not JSON */
      }
      const seen = { method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers, body, raw };
      requests.push(seen);
      try {
        await handler(seen, res);
      } catch (e) {
        res.writeHead(500).end(String(e));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return { origin: `http://127.0.0.1:${port}`, requests, close: () => new Promise((r) => server.close(() => r())) };
}

export function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

/** An agent that speaks the OpenAI Chat Completions format, with an optional key. */
export function openAiAgent(opts: { key?: string; models?: string[]; reply?: (body: any) => string } = {}) {
  return mockServer((req, res) => {
    if (opts.key && req.headers.authorization !== `Bearer ${opts.key}`) return json(res, 401, { error: { message: 'bad key' } });
    if (req.method === 'GET' && req.url === '/v1/models') return json(res, 200, { data: (opts.models ?? ['agent-main']).map((id) => ({ id })) });
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const text = opts.reply ? opts.reply(req.body) : 'ready';
      return json(res, 200, { model: req.body.model, choices: [{ message: { role: 'assistant', content: text } }], usage: { prompt_tokens: 12, completion_tokens: 3 } });
    }
    json(res, 404, { error: { message: 'no such path' } });
  });
}

/** An A2A agent, 0.3 style: card at the new well-known name, replies with a task that finishes after a few looks. */
export function a2aAgentV0(opts: { key?: string; looks?: number; cardUrl?: (origin: string) => string; fail?: boolean } = {}) {
  const tasks = new Map<string, { left: number; text: string }>();
  let n = 0;
  let self: MockServer;
  const p = mockServer((req, res) => {
    if (req.method === 'GET' && req.url === '/.well-known/agent-card.json') return json(res, 200, { name: 'Mock A2A agent', protocolVersion: '0.3.0', url: opts.cardUrl ? opts.cardUrl(self.origin) : `${self.origin}/rpc`, preferredTransport: 'JSONRPC' });
    if (req.method !== 'POST' || req.url !== '/rpc') return json(res, 404, {});
    if (opts.key && req.headers.authorization !== `Bearer ${opts.key}`) return json(res, 401, { error: 'no' });
    const { id, method, params } = req.body;
    if (method === 'message/send') {
      const said = params.message.parts.map((x: any) => x.text).join(' ');
      const taskId = `t${++n}`;
      tasks.set(taskId, { left: opts.looks ?? 2, text: `A2A heard: ${said}` });
      return json(res, 200, { jsonrpc: '2.0', id, result: { kind: 'task', id: taskId, contextId: 'c1', status: { state: 'submitted' } } });
    }
    if (method === 'tasks/get') {
      const tk = tasks.get(params.id)!;
      if (--tk.left > 0) return json(res, 200, { jsonrpc: '2.0', id, result: { kind: 'task', id: params.id, status: { state: 'working' } } });
      if (opts.fail) return json(res, 200, { jsonrpc: '2.0', id, result: { kind: 'task', id: params.id, status: { state: 'failed', message: { role: 'agent', parts: [{ kind: 'text', text: 'out of credit' }] } } } });
      return json(res, 200, { jsonrpc: '2.0', id, result: { kind: 'task', id: params.id, status: { state: 'completed' }, artifacts: [{ artifactId: 'a1', parts: [{ kind: 'text', text: tk.text }] }] } });
    }
    json(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  });
  return p.then((m) => (self = m));
}

/** An A2A agent, 1.0 style: card lists its interfaces, methods are SendMessage / GetTask, no card at the old names. */
export function a2aAgentV1(opts: { card?: boolean } = {}) {
  let self: MockServer;
  const p = mockServer((req, res) => {
    if (req.method === 'GET' && req.url === '/.well-known/agent-card.json' && opts.card !== false) return json(res, 200, { name: 'Mock A2A one', supportedInterfaces: [{ url: `${self.origin}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }] });
    if (req.method !== 'POST' || req.url !== '/a2a') return json(res, 404, {});
    const { id, method, params } = req.body;
    if (method === 'SendMessage') {
      if (params.message.role !== 'ROLE_USER') return json(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'bad role' } });
      return json(res, 200, { jsonrpc: '2.0', id, result: { task: { id: 'one', status: { state: 'TASK_STATE_WORKING' } } } });
    }
    if (method === 'GetTask') return json(res, 200, { jsonrpc: '2.0', id, result: { id: 'one', status: { state: 'TASK_STATE_COMPLETED', message: { role: 'ROLE_AGENT', parts: [{ text: 'done by one-dot-zero' }] } } } });
    json(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  });
  return p.then((m) => (self = m));
}

/**
 * A product whose MCP server only accepts a sign-in on its own website: a small OAuth
 * authorization server (discovery, registration, PKCE, refresh) in front of a real MCP endpoint.
 * The "website" has no page; visiting the sign-in address answers at once with the redirect back,
 * as if the owner had just signed in and agreed.
 */
export async function oauthGate(upstream: { origin: string; token: string }) {
  const crypto = await import('node:crypto');
  const clients = new Map<string, string[]>();
  const codes = new Map<string, { challenge: string; client: string; redirect: string }>();
  const access = new Set<string>();
  const refresh = new Set<string>();
  const counts = { registered: 0, code: 0, refreshed: 0, mcp: 0 };
  const id = () => crypto.randomBytes(12).toString('hex');
  const srv: MockServer = await mockServer(async (req, res) => {
    const url = new URL(req.url, srv.origin);
    if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) return json(res, 200, { resource: `${srv.origin}/mcp`, authorization_servers: [srv.origin] });
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json(res, 200, {
        issuer: srv.origin,
        authorization_endpoint: `${srv.origin}/authorize`,
        token_endpoint: `${srv.origin}/token`,
        registration_endpoint: `${srv.origin}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        authorization_response_iss_parameter_supported: true,
      });
    }
    if (url.pathname.startsWith('/.well-known/')) return json(res, 404, {});
    if (url.pathname === '/register' && req.method === 'POST') {
      const client = `client-${id()}`;
      clients.set(client, req.body?.redirect_uris ?? []);
      counts.registered++;
      return json(res, 201, { ...req.body, client_id: client, client_id_issued_at: Math.floor(Date.now() / 1000) });
    }
    if (url.pathname === '/authorize') {
      const q = url.searchParams;
      const redirect = q.get('redirect_uri') ?? '';
      if (!clients.get(q.get('client_id') ?? '')?.includes(redirect) || q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge') || q.get('response_type') !== 'code') return json(res, 400, { error: 'invalid_request' });
      const code = `code-${id()}`;
      codes.set(code, { challenge: q.get('code_challenge')!, client: q.get('client_id')!, redirect });
      const back = new URL(redirect);
      back.searchParams.set('code', code);
      back.searchParams.set('state', q.get('state') ?? '');
      back.searchParams.set('iss', srv.origin);
      return void res.writeHead(302, { location: back.toString() }).end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const f = new URLSearchParams(req.raw);
      const issue = () => {
        const a = `at-${id()}`;
        const r = `rt-${id()}`;
        access.add(a);
        refresh.add(r);
        return json(res, 200, { access_token: a, token_type: 'Bearer', expires_in: 3600, refresh_token: r });
      };
      if (f.get('grant_type') === 'authorization_code') {
        const c = codes.get(f.get('code') ?? '');
        codes.delete(f.get('code') ?? '');
        const challenge = crypto.createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url');
        if (!c || c.challenge !== challenge || c.client !== f.get('client_id') || c.redirect !== f.get('redirect_uri')) return json(res, 400, { error: 'invalid_grant' });
        counts.code++;
        return issue();
      }
      if (f.get('grant_type') === 'refresh_token') {
        if (!refresh.delete(f.get('refresh_token') ?? '')) return json(res, 400, { error: 'invalid_grant' });
        counts.refreshed++;
        return issue();
      }
      return json(res, 400, { error: 'unsupported_grant_type' });
    }
    if (url.pathname === '/mcp') {
      const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? ''))?.[1] ?? '';
      if (!access.has(bearer)) return void res.writeHead(401, { 'www-authenticate': `Bearer resource_metadata="${srv.origin}/.well-known/oauth-protected-resource"`, 'content-type': 'application/json' }).end('{"error":"invalid_token"}');
      if (req.method === 'GET') return void res.writeHead(405, { allow: 'POST, DELETE' }).end();
      counts.mcp++;
      const headers: Record<string, string> = { authorization: `Bearer ${upstream.token}` };
      for (const h of ['accept', 'content-type', 'mcp-session-id', 'mcp-protocol-version']) if (req.headers[h]) headers[h] = String(req.headers[h]);
      const out = await fetch(`${upstream.origin}/mcp`, { method: req.method, headers, body: req.method === 'POST' ? req.raw : undefined });
      const back: Record<string, string> = {};
      for (const h of ['content-type', 'mcp-session-id']) if (out.headers.get(h)) back[h] = out.headers.get(h)!;
      return void res.writeHead(out.status, back).end(await out.text());
    }
    json(res, 404, {});
  });
  return {
    ...srv,
    counts,
    /** Access tokens stop working; refresh tokens still do. */
    expireAccess: () => access.clear(),
    /** The product signed this app out: nothing issued so far works any more. */
    revokeAll: () => (access.clear(), refresh.clear()),
  };
}
