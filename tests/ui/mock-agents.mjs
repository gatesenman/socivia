import crypto from 'node:crypto';
// Loopback stand-ins for other agent products, for the desktop-window checks. Nothing here goes online.
import http from 'node:http';

export async function mock(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { /* not JSON */ }
      const seen = { method: req.method, url: req.url, headers: req.headers, body, raw };
      requests.push(seen);
      try { await handler(seen, res); } catch (e) { res.writeHead(500).end(String(e)); }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { origin: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((r) => server.close(() => r())) };
}

export const json = (res, status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

export const openAiAgent = () =>
  mock((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') return json(res, 200, { data: [{ id: 'agent-main' }] });
    if (req.method === 'POST' && req.url === '/v1/chat/completions') return json(res, 200, { model: req.body.model, choices: [{ message: { role: 'assistant', content: 'ready' } }] });
    json(res, 404, { error: { message: 'no such path' } });
  });

/** A2A, 0.3 style: a card, then a task that is finished on the first look. */
export const a2aAgent = async () => {
  let self;
  self = await mock((req, res) => {
    if (req.method === 'GET' && req.url === '/.well-known/agent-card.json') return json(res, 200, { name: 'Mock A2A', protocolVersion: '0.3.0', url: `${self.origin}/rpc` });
    if (req.method !== 'POST' || req.url !== '/rpc') return json(res, 404, {});
    const { id, method } = req.body;
    if (method === 'message/send') return json(res, 200, { jsonrpc: '2.0', id, result: { kind: 'task', id: 't1', status: { state: 'working' } } });
    if (method === 'tasks/get') return json(res, 200, { jsonrpc: '2.0', id, result: { kind: 'task', id: 't1', status: { state: 'completed' }, artifacts: [{ parts: [{ kind: 'text', text: 'ready over A2A' }] }] } });
    json(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  });
  return self;
};

/** An agent with a plain HTTP interface of its own. */
export const httpAgent = () => mock((req, res) => json(res, 200, { reply: `ready over HTTP (${typeof req.body?.message})` }));

/** An agent that starts a job and is asked later how it stands: running on the first look, finished on the second. */
export const jobAgent = () => {
  let looks = 0;
  return mock((req, res) => {
    if (req.headers.authorization !== 'Bearer job-key') return json(res, 401, { error: 'no key' });
    if (req.method === 'POST' && req.url === '/api/v1/agents/a1/sessions') return json(res, 200, { session: { id: 's 1', state: 'running' } });
    if (req.method === 'GET' && req.url === '/api/v1/sessions/s%201') {
      looks++;
      if (looks < 2) return json(res, 200, { session: { id: 's 1', state: 'running', messages: [{ role: 'user', content: 'x' }] } });
      return json(res, 200, { session: { id: 's 1', state: 'completed', messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'draft' }, { role: 'assistant', content: 'ready after a job' }] } });
    }
    json(res, 404, {});
  });
};

/** A product whose MCP server wants a sign-in on its own website, in front of a real MCP endpoint. */
export async function oauthGate(upstream) {
  const clients = new Map();
  const codes = new Map();
  const access = new Set();
  const refresh = new Set();
  const counts = { registered: 0, code: 0, refreshed: 0, mcp: 0 };
  const id = () => crypto.randomBytes(12).toString('hex');
  const srv = await mock(async (req, res) => {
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
      codes.set(code, { challenge: q.get('code_challenge'), client: q.get('client_id'), redirect });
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
      const headers = { authorization: `Bearer ${upstream.token}` };
      for (const h of ['accept', 'content-type', 'mcp-session-id', 'mcp-protocol-version']) if (req.headers[h]) headers[h] = String(req.headers[h]);
      const out = await fetch(`${upstream.origin}/mcp`, { method: req.method, headers, body: req.method === 'POST' ? req.raw : undefined });
      const back = {};
      for (const h of ['content-type', 'mcp-session-id']) if (out.headers.get(h)) back[h] = out.headers.get(h);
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
