// #597: the console BFF holds the caller's refresh token and proxies /api/v1 with that caller's access token.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createConsoleServer } from './server.js';

type Seen = { method?: string; url?: string; authorization?: string; cookie?: string; body: string };

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return address.port;
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function cookieValue(setCookies: string[], name: string): string | undefined {
  const row = setCookies.find((cookie) => cookie.startsWith(`${name}=`));
  if (!row) return undefined;
  return row.slice(name.length + 1).split(';', 1)[0];
}

describe('#597 console BFF bearer proxy', { concurrency: false }, () => {
  const seen: Seen[] = [];
  let failRefresh = false;
  let cp: http.Server;
  let consoleServer: http.Server;
  let port = 0;

  before(async () => {
    cp = http.createServer(async (req, res) => {
      const body = await readBody(req);
      seen.push({
        method: req.method,
        url: req.url,
        authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
        cookie: typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined,
        body,
      });
      if (req.url === '/token' && req.method === 'POST') {
        const params = new URLSearchParams(body);
        res.setHeader('content-type', 'application/json');
        res.setHeader('cache-control', 'no-store');
        if (params.get('grant_type') === 'refresh_token') {
          if (failRefresh) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: 'invalid_grant' }));
            return;
          }
          res.writeHead(200);
          res.end(JSON.stringify({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 600, token_type: 'Bearer' }));
          return;
        }
        res.writeHead(200);
        res.end(JSON.stringify({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 600, token_type: 'Bearer' }));
        return;
      }
      if (req.url === '/revoke' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/api/v1/auth/logout' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'factory_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/api/v1/whoami') {
        const ok = typeof req.headers.authorization === 'string' || String(req.headers.cookie ?? '').includes('factory_session=');
        res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
        res.end(JSON.stringify(ok ? { actor: 'user:dale', roles: ['admin'], signedInWith: 'google', displayName: 'Dale' } : { error: 'unauthorized' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });
    const cpPort = await listen(cp);
    consoleServer = createConsoleServer({
      controlPlaneUrl: `http://127.0.0.1:${cpPort}`,
      bearer: true,
      publicOrigin: 'http://console.test',
      oauthIssuer: 'https://auth.example',
    });
    port = await listen(consoleServer);
  });

  after(() => {
    consoleServer.close();
    cp.close();
  });

  async function signIn(returnPath = '/agents'): Promise<string> {
    const start = await fetch(`http://127.0.0.1:${port}${returnPath}`, { headers: { accept: 'text/html' }, redirect: 'manual' });
    assert.equal(start.status, 302);
    const location = start.headers.get('location') ?? '';
    const startUrl = new URL(location, 'http://console.test');
    assert.equal(startUrl.pathname, '/authorize');
    assert.equal(startUrl.searchParams.get('client_id'), 'factory-console');
    assert.equal(startUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(startUrl.searchParams.get('redirect_uri'), 'http://console.test/oauth/callback');
    assert.deepEqual(startUrl.searchParams.getAll('resource'), ['https://auth.example/api', 'https://auth.example/mcp']);
    const state = startUrl.searchParams.get('state') ?? '';
    const pkce = cookieValue(start.headers.getSetCookie(), 'factory_bff_pkce');
    assert.equal(pkce, state);
    assert.match(start.headers.getSetCookie().join('\n'), /HttpOnly/);
    assert.match(start.headers.getSetCookie().join('\n'), /Secure/);
    assert.match(start.headers.getSetCookie().join('\n'), /SameSite=Lax/);
    assert.equal(startUrl.searchParams.get('code_verifier'), null);
    const callback = await fetch(`http://127.0.0.1:${port}/oauth/callback?code=code-1&state=${encodeURIComponent(state)}`, {
      headers: { cookie: `factory_bff_pkce=${pkce}` },
      redirect: 'manual',
    });
    assert.equal(callback.status, 302);
    assert.equal(callback.headers.get('location'), returnPath);
    assert.equal(await callback.text(), '');
    const issued = callback.headers.getSetCookie().join('\n');
    assert.doesNotMatch(issued, /access-1|refresh-1|code_verifier/);
    assert.match(issued, /factory_bff=/);
    assert.match(issued, /HttpOnly/);
    assert.match(issued, /Secure/);
    assert.match(issued, /SameSite=Lax/);
    const id = cookieValue(callback.headers.getSetCookie(), 'factory_bff');
    assert.ok(id && id.length > 10);
    const exchange = seen.find((row) => row.url === '/token' && row.body.includes('authorization_code'));
    assert.ok(exchange);
    const fields = new URLSearchParams(exchange.body);
    assert.equal(fields.get('client_id'), 'factory-console');
    assert.equal(fields.get('code'), 'code-1');
    assert.equal(fields.get('redirect_uri'), 'http://console.test/oauth/callback');
    assert.ok(fields.get('code_verifier'));
    return id!;
  }

  it('signs in with PKCE and gives the browser no token', async () => {
    seen.length = 0;
    await signIn('/agents');
  });

  it('proxies /api/v1 with the caller access token and without factory_session', async () => {
    seen.length = 0;
    const id = await signIn('/agents');
    const api = await fetch(`http://127.0.0.1:${port}/api/v1/agents?x=1`, {
      headers: { cookie: `factory_bff=${id}; factory_session=secret-session; theme=dark`, accept: 'application/json' },
    });
    assert.equal(api.status, 200);
    const upstream = seen.filter((row) => row.url === '/api/v1/agents?x=1');
    assert.equal(upstream.length, 1);
    assert.equal(upstream[0].authorization, 'Bearer access-1');
    assert.equal(upstream[0].cookie?.includes('factory_session'), false);
    assert.match(upstream[0].cookie ?? '', /theme=dark/);
    assert.doesNotMatch(JSON.stringify(upstream), /console-must-never|FACTORY_TOKEN/);
    assert.equal(seen.filter((row) => row.url === '/token' && row.body.includes('refresh_token')).length, 0);
  });

  it('refreshes once inside 60s and redirects to sign-in on invalid_grant', async () => {
    seen.length = 0;
    failRefresh = false;
    const short = http.createServer(async (req, res) => {
      const body = await readBody(req);
      seen.push({ method: req.method, url: req.url, authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined, cookie: typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined, body });
      if (req.url === '/token') {
        const params = new URLSearchParams(body);
        if (params.get('grant_type') === 'refresh_token') {
          res.writeHead(failRefresh ? 400 : 200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(failRefresh ? { error: 'invalid_grant' } : { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 600, token_type: 'Bearer' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 30, token_type: 'Bearer' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    const cpPort = await listen(short);
    let nowMs = 1_700_000_000_000;
    const local = createConsoleServer({
      controlPlaneUrl: `http://127.0.0.1:${cpPort}`,
      bearer: true,
      publicOrigin: 'http://console.test',
      now: () => nowMs,
    });
    const localPort = await listen(local);
    try {
      const start = await fetch(`http://127.0.0.1:${localPort}/`, { redirect: 'manual' });
      const state = new URL(start.headers.get('location') ?? '', 'http://console.test').searchParams.get('state') ?? '';
      const pkce = cookieValue(start.headers.getSetCookie(), 'factory_bff_pkce') ?? '';
      const callback = await fetch(`http://127.0.0.1:${localPort}/oauth/callback?code=c&state=${encodeURIComponent(state)}`, {
        headers: { cookie: `factory_bff_pkce=${pkce}` },
        redirect: 'manual',
      });
      const id = cookieValue(callback.headers.getSetCookie(), 'factory_bff') ?? '';
      seen.length = 0;
      const first = await fetch(`http://127.0.0.1:${localPort}/api/v1/agents`, { headers: { cookie: `factory_bff=${id}; factory_session=g`, accept: 'application/json' } });
      assert.equal(first.status, 200);
      const second = await fetch(`http://127.0.0.1:${localPort}/api/v1/agents`, { headers: { cookie: `factory_bff=${id}`, accept: 'application/json' } });
      assert.equal(second.status, 200);
      const refreshes = seen.filter((row) => row.url === '/token');
      assert.equal(refreshes.length, 1, 'the near-expiry token is refreshed once');
      assert.equal(new URLSearchParams(refreshes[0].body).get('refresh_token'), 'refresh-1');
      const calls = seen.filter((row) => row.url === '/api/v1/agents');
      assert.equal(calls[0].authorization, 'Bearer access-2');
      assert.equal(calls[1].authorization, 'Bearer access-2');
      assert.equal(calls[0].cookie?.includes('factory_session'), false);

      nowMs += 550_000;
      failRefresh = true;
      const denied = await fetch(`http://127.0.0.1:${localPort}/api/v1/agents`, { headers: { cookie: `factory_bff=${id}`, accept: 'application/json' } });
      assert.equal(denied.status, 401);
      assert.equal((await denied.json() as { error: string }).error, 'invalid_grant');
      assert.match(denied.headers.get('x-factory-sign-in') ?? '', /^\/oauth\/start/);
      assert.match(denied.headers.getSetCookie().join('\n'), /factory_bff=;/);
      assert.match(denied.headers.getSetCookie().join('\n'), /Max-Age=0/);
      assert.equal(seen.filter((row) => row.url === '/token' && row.body.includes('refresh-2')).length, 1);

      const again = await fetch(`http://127.0.0.1:${localPort}/`, { headers: { cookie: `factory_bff=${id}`, accept: 'text/html' }, redirect: 'manual' });
      assert.equal(again.status, 302);
      assert.match(again.headers.get('location') ?? '', /^\/authorize\?/);
    } finally {
      local.close();
      short.close();
      failRefresh = false;
    }
  });

  it('sign-out revokes the refresh family and clears the BFF cookie', async () => {
    seen.length = 0;
    const id = await signIn('/');
    const out = await fetch(`http://127.0.0.1:${port}/api/v1/auth/logout`, {
      method: 'POST',
      headers: { cookie: `factory_bff=${id}; factory_session=secret-session`, accept: 'application/json' },
    });
    assert.equal(out.status, 200);
    const revoke = seen.find((row) => row.url === '/revoke');
    assert.ok(revoke);
    assert.equal(new URLSearchParams(revoke.body).get('token'), 'refresh-1');
    assert.equal(new URLSearchParams(revoke.body).get('token_type_hint'), 'refresh_token');
    assert.doesNotMatch(out.headers.getSetCookie().join('\n') + (await out.clone().text()), /refresh-1|access-1/);
    assert.match(out.headers.getSetCookie().join('\n'), /factory_bff=;/);
    assert.match(out.headers.getSetCookie().join('\n'), /Max-Age=0/);
    const logout = seen.find((row) => row.url === '/api/v1/auth/logout');
    assert.match(logout?.cookie ?? '', /factory_session=secret-session/);
    const after = await fetch(`http://127.0.0.1:${port}/api/v1/agents`, { headers: { accept: 'application/json' }, redirect: 'manual' });
    assert.equal(after.status, 401);
    assert.equal(after.headers.get('x-factory-sign-in')?.startsWith('/oauth/start'), true);
  });

  it('leaves the console unchanged when the bearer flag is off', async () => {
    const plainCp = http.createServer(async (req, res) => {
      const body = await readBody(req);
      seen.push({ method: req.method, url: req.url, authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined, cookie: typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined, body });
      if (req.url === '/api/v1/whoami' && !String(req.headers.cookie ?? '').includes('factory_session=')) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    const cpPort = await listen(plainCp);
    const plain = createConsoleServer({ controlPlaneUrl: `http://127.0.0.1:${cpPort}` });
    const plainPort = await listen(plain);
    try {
      seen.length = 0;
      const api = await fetch(`http://127.0.0.1:${plainPort}/api/v1/agents`, { headers: { cookie: 'factory_session=g' } });
      assert.equal(api.status, 200);
      assert.equal(seen[0].cookie, 'factory_session=g');
      assert.equal(seen[0].authorization, undefined);
      const nav = await fetch(`http://127.0.0.1:${plainPort}/`, { headers: { accept: 'text/html' }, redirect: 'manual' });
      assert.equal(nav.status, 302);
      assert.equal(nav.headers.get('location'), '/login');
    } finally {
      plain.close();
      plainCp.close();
    }
  });
});
