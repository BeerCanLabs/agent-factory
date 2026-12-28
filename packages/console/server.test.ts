// DESIGN_AUTHORITY.md §6.12 A2: no proxy, the console included, adds a privileged credential on a caller's behalf.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.FACTORY_TOKEN = 'console-must-never-send-this'; // secret-scan:allow (test fixture)
const {
  createConsoleServer,
  createConsoleProbeServer,
  consoleConfigBody,
  overworldEnabled,
  presentsCredential,
  resolveEnvironmentLabel,
  providerLabel,
  resolveGarrisonUpstream,
  rewriteGarrisonHtml,
  rewriteGarrisonLocation,
  staticCacheControl,
  stripGarrisonPrefix,
  acceptsEncoding,
  addonNameOf,
  resolveAddonTarget,
  stripFactoryCredentials,
  addonSetCookies,
} = await import('./server.js');

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('no port');
  return a.port;
}

describe('A2 console forwards the caller, adds no credential', () => {
  const seen: http.IncomingHttpHeaders[] = [];
  let cp: http.Server;
  let consoleServer: http.Server;
  let port = 0;

  before(async () => {
    cp = http.createServer((req, res) => {
      seen.push(req.headers);
      if (req.url === '/api/v1/whoami') {
        const who = req.headers['cf-access-jwt-assertion'] ? { actor: 'cloudflare:owner@example.com', roles: ['admin', 'operator', 'approver', 'viewer', 'ingest'] } : String(req.headers.cookie ?? '').includes('factory_session=g') ? { actor: 'user:dale', principal: 'user:dale', roles: ['admin'], signedInWith: 'google', displayName: 'Dale', githubLogin: 'dsackr' } : null;
        res.writeHead(who ? 200 : 401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(who ?? { error: 'unauthorized' }));
      }
      if (req.url === '/api/v1/health') {
        const ok = req.headers.authorization === 'Bearer fk_probe' || String(req.headers.cookie ?? '').includes('factory_session=g');
        res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(ok ? { status: 'ok', detail: 'verified' } : { error: 'unauthorized' }));
      }
      if (req.url?.startsWith('/authorize')) {
        res.writeHead(302, { Location: 'http://localhost:8000/callback?code=test-code' });
        return res.end();
      }
      if (req.url === '/mcp' && !req.headers.authorization) {
        res.writeHead(401, { 'WWW-Authenticate': 'Bearer error="invalid_token"' });
        return res.end(JSON.stringify({ error: 'unauthorized' }));
      }
      if (req.url === '/mcp/notify' && req.method === 'POST') {
        res.writeHead(202);
        return res.end();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ path: req.url }));
    });
    const cpPort = await listen(cp);
    consoleServer = createConsoleServer({ controlPlaneUrl: `http://127.0.0.1:${cpPort}` });
    port = await listen(consoleServer);
  });
  after(() => {
    cp.close();
    consoleServer.close();
  });

  it('proxies API calls without adding FACTORY_TOKEN, forwarding the Access assertion and cookie', async () => {
    seen.length = 0;
    const r = await fetch(`http://127.0.0.1:${port}/api/v1/agents?x=1`, {
      headers: { 'cf-access-jwt-assertion': 'h.p.s', cookie: 'CF_Authorization=h.p.s' },
    });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { path: '/api/v1/agents?x=1' });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].authorization, undefined);
    assert.equal(seen[0]['cf-access-jwt-assertion'], 'h.p.s');
    assert.equal(seen[0].cookie, 'CF_Authorization=h.p.s');
    assert.ok(!JSON.stringify(seen).includes(process.env.FACTORY_TOKEN!));
  });

  it("passes the caller's own bearer token through unchanged", async () => {
    seen.length = 0;
    await fetch(`http://127.0.0.1:${port}/api/v1/agents`, { method: 'POST', headers: { authorization: 'Bearer callers-own' }, body: '{}' });
    assert.equal(seen[0].authorization, 'Bearer callers-own');
  });

  it('/api/auth/me reports what the control plane verified, never a default admin', async () => {
    const me = await fetch(`http://127.0.0.1:${port}/api/auth/me`, { headers: { 'cf-access-jwt-assertion': 'h.p.s' } });
    assert.deepEqual(await me.json(), {
      user: { email: 'owner@example.com', name: 'owner@example.com', actor: 'cloudflare:owner@example.com', roles: ['admin', 'operator', 'approver', 'viewer'], provider: 'Cloudflare Access' },
      whoami: { actor: 'cloudflare:owner@example.com', roles: ['admin', 'operator', 'approver', 'viewer'], grants: [], privileges: {} },
    });
    const anon = await fetch(`http://127.0.0.1:${port}/api/auth/me`, { headers: { 'cf-access-authenticated-user-email': 'owner@example.com' } });
    assert.equal(anon.status, 401);
  });

  it('proxies identity-links endpoints forwarding credentials and payload', async () => {
    seen.length = 0;
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/identity-links/discord/123456789`, {
      method: 'PUT',
      headers: {
        'cf-access-jwt-assertion': 'jwt-for-admin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ actor: 'cloudflare:owner@example.com', name: 'Owner', roles: ['admin'] }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { path: '/api/v1/identity-links/discord/123456789' });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]['cf-access-jwt-assertion'], 'jwt-for-admin');
  });

  it('S12 AC1: SPA assets need a verified caller; browsers go to /login, other requests get 401', async () => {
    const nav = await fetch(`http://127.0.0.1:${port}/`, { headers: { accept: 'text/html' }, redirect: 'manual' });
    assert.equal(nav.status, 302);
    assert.equal(nav.headers.get('location'), '/login');
    assert.equal((await fetch(`http://127.0.0.1:${port}/assets/app.js`)).status, 401);
    for (const p of ['/', '/agents', '/people']) {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, { redirect: 'manual' });
      assert.equal(r.status, 302, `${p} without an Accept header still goes to /login`);
      assert.equal(r.headers.get('location'), '/login');
    }
    const ok = await fetch(`http://127.0.0.1:${port}/assets/app.js`, { headers: { 'cf-access-jwt-assertion': 'signed.jwt' } });
    assert.ok(ok.status !== 401 && ok.status !== 302, String(ok.status));
    const login = await fetch(`http://127.0.0.1:${port}/login`);
    assert.equal(((await login.json()) as { path: string }).path, '/login', 'the login page comes from the control plane');
  });

  it('#1332: the HTML shell is never cached (no bfcache restore after the session ends); only hashed assets are immutable', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'console-client-'));
    fs.mkdirSync(path.join(dir, 'assets'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><div id="root"></div>');
    fs.writeFileSync(path.join(dir, 'assets', 'index-DtDZbBGG.js'), 'console.log(1)');
    fs.writeFileSync(path.join(dir, 'mascot.png'), 'png');
    const server = createConsoleServer({ controlPlaneUrl: `http://127.0.0.1:${(cp.address() as net.AddressInfo).port}`, clientDir: dir });
    const p = await listen(server);
    try {
      const auth = { 'cf-access-jwt-assertion': 'signed.jwt' };
      for (const route of ['/ui', '/', '/index.html']) {
        const shell = await fetch(`http://127.0.0.1:${p}${route}`, { headers: { ...auth, accept: 'text/html' } });
        assert.equal(shell.status, 200, route);
        assert.equal(shell.headers.get('cache-control'), 'no-store', `${route} shell is no-store`);
      }
      const js = await fetch(`http://127.0.0.1:${p}/assets/index-DtDZbBGG.js`, { headers: auth });
      assert.equal(js.headers.get('cache-control'), 'private, max-age=31536000, immutable', 'content-hashed build output is immutable');
      const png = await fetch(`http://127.0.0.1:${p}/mascot.png`, { headers: auth });
      assert.equal(png.status, 200);
      assert.equal(png.headers.get('cache-control'), 'private, no-cache', 'an unhashed authenticated file is private and revalidated');
      const anon = await fetch(`http://127.0.0.1:${p}/ui`, { headers: { accept: 'text/html' }, redirect: 'manual' });
      assert.equal(anon.status, 302, 'an expired or missing session at /ui goes to sign-in');
      assert.equal(anon.headers.get('location'), '/login');
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('#1332: staticCacheControl: no-store HTML, private immutable only for content-hashed assets, private no-cache otherwise; never public', () => {
    assert.equal(staticCacheControl('index.html'), 'no-store');
    assert.equal(staticCacheControl('assets/index-DtDZbBGG.js'), 'private, max-age=31536000, immutable');
    assert.equal(staticCacheControl('assets/index-CL1pZ7US.css'), 'private, max-age=31536000, immutable');
    assert.equal(staticCacheControl('assets/app.js'), 'private, no-cache', 'no content hash in the name');
    assert.equal(staticCacheControl('flow-mascot-3d.png'), 'private, no-cache', 'public/ files keep their names across builds');
    assert.equal(staticCacheControl('console-config.json'), 'private, no-cache');
    for (const f of ['index.html', 'assets/index-DtDZbBGG.js', 'flow-mascot-3d.png']) assert.doesNotMatch(staticCacheControl(f), /public/, `${f} is behind the auth gate`);
  });

  it('#1332: the shell carries a boot guard that recovers from a refused bundle or a bfcache restore', () => {
    const html = fs.readFileSync(new URL('./index.html', import.meta.url), 'utf8');
    const head = html.slice(0, html.indexOf('</head>'));
    assert.match(head, /addEventListener\('pageshow'/, 'a persisted (bfcache) page reloads');
    assert.match(head, /addEventListener\('error'[\s\S]*SCRIPT[\s\S]*\}, true\)/, 'a failed script load is caught in the capture phase');
    assert.match(head, /location\.replace\('\/login'\)/, 'a second failure goes to sign-in');
    assert.match(head, /stamp\(LOGIN_KEY\) < 60000\) return giveUp\(\)/, 'sign-in is tried once a minute at most: no /login <-> /ui loop');
    assert.match(head, /The console could not load/);
  });

  it('R17 / front-door Phase 0: anonymous health is minimal liveness only (no service, no version), for the ALB', async () => {
    for (const p of ['/healthz', '/api/v1/health']) {
      seen.length = 0;
      const res = await fetch(`http://127.0.0.1:${port}${p}`, { headers: { 'user-agent': 'ELB-HealthChecker/2.0' } });
      assert.equal(res.status, 200, p);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await res.json(), { status: 'ok' }, `${p} names no service, version or dependency`);
      assert.equal(seen.length, 0, `${p} anonymous liveness never reaches the control plane`);
    }
    const head = await fetch(`http://127.0.0.1:${port}/api/v1/health`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    const post = await fetch(`http://127.0.0.1:${port}/api/v1/health`, { method: 'POST', body: '{}' });
    assert.equal(post.status, 405);
  });

  it('R17 / front-door Phase 0: a caller with a credential gets the control plane verified health, or its 401', async () => {
    const ok = await fetch(`http://127.0.0.1:${port}/healthz`, { headers: { authorization: 'Bearer fk_probe' } });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { status: 'ok', detail: 'verified' });
    const session = await fetch(`http://127.0.0.1:${port}/api/v1/health`, { headers: { cookie: 'factory_session=g' } });
    assert.equal(session.status, 200);
    const bad = await fetch(`http://127.0.0.1:${port}/api/v1/health`, { headers: { authorization: 'Bearer fk_wrong' } });
    assert.equal(bad.status, 401, 'an invalid credential is not downgraded to anonymous liveness');
  });

  it('presentsCredential recognises bearer, factory session, Access assertion and Access cookie only', () => {
    const r = (headers: http.IncomingHttpHeaders) => ({ headers }) as http.IncomingMessage;
    assert.equal(presentsCredential(r({})), false);
    assert.equal(presentsCredential(r({ cookie: 'theme=dark; other=1' })), false);
    assert.equal(presentsCredential(r({ authorization: 'Bearer x' })), true);
    assert.equal(presentsCredential(r({ cookie: 'a=1; factory_session=abc' })), true);
    assert.equal(presentsCredential(r({ cookie: 'CF_Authorization=h.p.s' })), true);
    assert.equal(presentsCredential(r({ 'cf-access-jwt-assertion': 'h.p.s' })), true);
  });

  it('providerLabel names the new verified methods', () => {
    assert.equal(providerLabel('oauth'), 'Connected app (OAuth)');
    assert.equal(providerLabel('access-jwt'), 'Factory access token');
    assert.equal(providerLabel('static-token'), 'Static token');
    assert.equal(providerLabel('oidc-bearer'), 'OIDC token');
    assert.equal(providerLabel('run-token'), 'Agent run');
  });

  it('#432: the provider label names the IdP of the current session, not a linked one', async () => {
    const me = await fetch(`http://127.0.0.1:${port}/api/auth/me`, { headers: { cookie: 'factory_session=g' } });
    assert.equal(me.status, 200);
    const body = (await me.json()) as { user: { provider: string; actor: string; name: string }; whoami: { principal?: string; githubLogin?: string } };
    assert.equal(body.user.actor, 'user:dale');
    assert.equal(body.whoami.principal, 'user:dale');
    assert.equal(body.whoami.githubLogin, 'dsackr');
    assert.equal(body.user.provider, 'Google');
    assert.equal(body.user.name, 'Dale', '#434: the friendly display name, with the id kept as actor');
    assert.equal(providerLabel('cloudflare'), 'Cloudflare');
    assert.equal(providerLabel('meta'), 'Meta');
    assert.equal(providerLabel('api-key'), 'API key');
    assert.equal(providerLabel(undefined, true), 'Cloudflare Access');
  });

  it('TSK-340: transparently proxies OAuth 2.1 AS discovery and endpoints to control plane', async () => {
    // 1. Discovery
    const disc1 = await fetch(`http://127.0.0.1:${port}/.well-known/oauth-protected-resource/mcp`);
    assert.equal(disc1.status, 200);
    assert.equal(((await disc1.json()) as { path: string }).path, '/.well-known/oauth-protected-resource/mcp');

    const disc2 = await fetch(`http://127.0.0.1:${port}/.well-known/oauth-authorization-server`);
    assert.equal(disc2.status, 200);
    assert.equal(((await disc2.json()) as { path: string }).path, '/.well-known/oauth-authorization-server');

    const oidc = await fetch(`http://127.0.0.1:${port}/.well-known/openid-configuration`);
    assert.equal(oidc.status, 200);
    assert.equal(((await oidc.json()) as { path: string }).path, '/.well-known/openid-configuration');

    const jwks = await fetch(`http://127.0.0.1:${port}/jwks`);
    assert.equal(jwks.status, 200);
    assert.equal(((await jwks.json()) as { path: string }).path, '/jwks');

    const jwksAlias = await fetch(`http://127.0.0.1:${port}/.well-known/jwks.json`);
    assert.equal(jwksAlias.status, 200);
    assert.equal(((await jwksAlias.json()) as { path: string }).path, '/.well-known/jwks.json');

    // 2. Authorize redirect preservation (302 + Location)
    const auth = await fetch(`http://127.0.0.1:${port}/authorize?client_id=test&response_type=code`, { redirect: 'manual' });
    assert.equal(auth.status, 302);
    assert.equal(auth.headers.get('location'), 'http://localhost:8000/callback?code=test-code');

    // 3. Token, Revoke, Register endpoints
    const token = await fetch(`http://127.0.0.1:${port}/token`, { method: 'POST', body: 'grant_type=authorization_code' });
    assert.equal(token.status, 200);
    assert.equal(((await token.json()) as { path: string }).path, '/token');

    const revoke = await fetch(`http://127.0.0.1:${port}/revoke`, { method: 'POST', body: 'token=xyz' });
    assert.equal(revoke.status, 200);
    assert.equal(((await revoke.json()) as { path: string }).path, '/revoke');

    const register = await fetch(`http://127.0.0.1:${port}/register`, { method: 'POST', body: '{}' });
    assert.equal(register.status, 200);
    assert.equal(((await register.json()) as { path: string }).path, '/register');
  });

  it('TSK-340: transparently proxies MCP endpoints preserving WWW-Authenticate and empty 202 bodies', async () => {
    // 1. MCP 401 Bearer challenge
    const challenge = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', body: '{}' });
    assert.equal(challenge.status, 401);
    assert.equal(challenge.headers.get('www-authenticate'), 'Bearer error="invalid_token"');

    // 2. MCP 202 notification with empty body
    const notify = await fetch(`http://127.0.0.1:${port}/mcp/notify`, {
      method: 'POST',
      headers: { authorization: 'Bearer fk_test_token' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(notify.status, 202);
    const body = await notify.text();
    assert.equal(body, '');

    // 3. MCP toolsets path proxying (/mcp/x/all)
    const all = await fetch(`http://127.0.0.1:${port}/mcp/x/all`, {
      method: 'POST',
      headers: { authorization: 'Bearer fk_test_token' },
      body: '{}',
    });
    assert.equal(all.status, 200);
    assert.equal(((await all.json()) as { path: string }).path, '/mcp/x/all');
  });
});

describe('R17 / front-door Phase 0: anonymous liveness can be turned off; private probe listener', () => {
  it('with anonymousLiveness false, anonymous health is 401 and names nothing', async () => {
    const cp = http.createServer((_req, res) => {
      res.writeHead(500);
      res.end();
    });
    const cpPort = await listen(cp);
    const server = createConsoleServer({ controlPlaneUrl: `http://127.0.0.1:${cpPort}`, anonymousLiveness: false });
    const port = await listen(server);
    try {
      for (const p of ['/healthz', '/api/v1/health']) {
        const res = await fetch(`http://127.0.0.1:${port}${p}`);
        assert.equal(res.status, 401, p);
        assert.deepEqual(await res.json(), { error: 'unauthorized' });
      }
    } finally {
      server.close();
      cp.close();
    }
  });

  it('the private probe listener answers GET /healthz with liveness only and 404 elsewhere', async () => {
    const probe = createConsoleProbeServer();
    const port = await listen(probe);
    try {
      const ok = await fetch(`http://127.0.0.1:${port}/healthz`);
      assert.equal(ok.status, 200);
      assert.deepEqual(await ok.json(), { status: 'ok' });
      assert.equal((await fetch(`http://127.0.0.1:${port}/api/v1/agents`)).status, 404);
      assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`, { method: 'POST' })).status, 404);
    } finally {
      probe.close();
    }
  });
});

function mockAuthCp() {
  return http.createServer((req, res) => {
    if (req.url === '/api/v1/whoami') {
      const ok = String(req.headers.cookie ?? '').includes('factory_session=g');
      res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(ok ? { actor: 'user:dale', roles: ['admin'] } : { error: 'unauthorized' }));
    }
    res.writeHead(404);
    res.end();
  });
}

function rawSocket(port: number, raw: string) {
  return new Promise<string>((resolve, reject) => {
    const c = net.connect(port, '127.0.0.1', () => c.write(raw));
    let b = '';
    c.on('data', (d) => (b += d.toString('utf8')));
    c.on('end', () => resolve(b));
    c.on('error', reject);
  });
}

describe('#688 auth.<domain> OIDC/JWKS proxy and Garrison 3D /garrison proxy', () => {
  it('env, prefix, HTML/location helpers behave cleanly', () => {
    assert.equal(resolveGarrisonUpstream({}), undefined);
    assert.equal(resolveGarrisonUpstream({ GARRISON_UPSTREAM: ' ' }), undefined);
    assert.equal(resolveGarrisonUpstream({ GARRISON_UPSTREAM: 'http://garrison.factory.internal:3000' }), 'http://garrison.factory.internal:3000');
    assert.equal(resolveGarrisonUpstream({ FACTORY_GARRISON_URL: 'http://g.local:3000' }), 'http://g.local:3000');
    assert.equal(resolveGarrisonUpstream({ GARRISON_URL: 'http://g2:3000' }), 'http://g2:3000');
    assert.equal(stripGarrisonPrefix('/garrison'), '/');
    assert.equal(stripGarrisonPrefix('/garrison/'), '/');
    assert.equal(stripGarrisonPrefix('/garrison/assets/main.js'), '/assets/main.js');
    const html = rewriteGarrisonHtml('<html><head><link href="/assets/a.css"></head><body><script src="/assets/a.js"></script><a href="/login">L</a><img src="//cdn/a.png"></body></html>');
    assert.match(html, /href="\/garrison\/assets\/a\.css"/);
    assert.match(html, /src="\/garrison\/assets\/a\.js"/);
    assert.match(html, /href="\/login"/);
    assert.match(html, /src="\/\/cdn\/a\.png"/);
    assert.match(html, /<script src="\/garrison\/__shim\.js"><\/script>/);
    assert.equal(rewriteGarrisonLocation('/sectors?a=1'), '/garrison/sectors?a=1');
    assert.equal(rewriteGarrisonLocation('/login'), '/login');
    assert.equal(rewriteGarrisonLocation('//evil.com'), '//evil.com');
  });

  it('proxies auth.<domain> OIDC/JWKS endpoints preserving status, headers, JSON, and x-forwarded-host', async () => {
    const seen: Array<{ url?: string; headers: http.IncomingHttpHeaders }> = [];
    const routes: Record<string, unknown> = {
      '/.well-known/openid-configuration': { issuer: 'https://auth.example.org', jwks_uri: 'https://auth.example.org/jwks' },
      '/.well-known/oauth-authorization-server': { issuer: 'https://auth.example.org', token_endpoint: 'https://auth.example.org/token' },
      '/jwks': { keys: [{ kid: 'k1', kty: 'EC' }] },
    };
    const cp = http.createServer((req, res) => {
      seen.push({ url: req.url, headers: req.headers });
      const payload = req.url ? routes[req.url] : undefined;
      if (payload) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=3600', 'X-Oidc-Upstream': 'control-plane' });
        return res.end(JSON.stringify(payload));
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    const server = createConsoleServer({ controlPlaneUrl: `http://127.0.0.1:${await listen(cp)}` });
    const port = await listen(server);
    try {
      const oidcRaw = await rawSocket(port, 'GET /.well-known/openid-configuration HTTP/1.1\r\nHost: auth.example.org\r\nX-Forwarded-Host: spoofed\r\nConnection: close\r\n\r\n');
      assert.match(oidcRaw, /^HTTP\/1\.1 200 OK/);
      assert.match(oidcRaw, /x-oidc-upstream: control-plane/i);
      for (const [p, expected] of Object.entries(routes)) {
        const r = await fetch(`http://127.0.0.1:${port}${p}`);
        assert.equal(r.status, 200);
        assert.equal(r.headers.get('cache-control'), 'public, max-age=3600');
        assert.deepEqual(await r.json(), expected);
      }
      assert.equal((await fetch(`http://127.0.0.1:${port}/.well-known/unknown-doc`)).status, 404);
      assert.equal(seen[0].headers['x-forwarded-host'], 'auth.example.org');
      assert.ok(!JSON.stringify(seen).includes(process.env.FACTORY_TOKEN!));
    } finally {
      server.closeAllConnections();
      cp.closeAllConnections();
      server.close();
      cp.close();
    }
  });

  it('returns 503 when GARRISON_UPSTREAM is unset and enforces S12 auth on /garrison', async () => {
    const cp = mockAuthCp();
    const server = createConsoleServer({ controlPlaneUrl: `http://127.0.0.1:${await listen(cp)}` });
    const port = await listen(server);
    try {
      const nav = await fetch(`http://127.0.0.1:${port}/garrison`, { redirect: 'manual' });
      assert.equal(nav.status, 302);
      assert.equal(nav.headers.get('location'), '/login');
      assert.equal((await fetch(`http://127.0.0.1:${port}/garrison/assets/index.js`)).status, 401);
      const res = await fetch(`http://127.0.0.1:${port}/garrison/`, { headers: { cookie: 'factory_session=g' } });
      assert.equal(res.status, 503);
      assert.deepEqual(await res.json(), { error: 'garrison_unconfigured', message: 'Garrison 3D upstream is not configured' });
    } finally {
      server.closeAllConnections();
      cp.closeAllConnections();
      server.close();
      cp.close();
    }
  });

  it('proxies /garrison/* HTTP & WS upgrades, blocks SSRF/bad URLs, serves shim, and returns 502 when unreachable', async () => {
    const seen: Array<{ url?: string; headers: http.IncomingHttpHeaders }> = [];
    const cp = mockAuthCp();
    const garrison = http.createServer((req, res) => {
      seen.push({ url: req.url, headers: req.headers });
      if (req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end('<!doctype html><html><head><link rel="stylesheet" href="/assets/g.css"></head><body><script src="/assets/g.js"></script></body></html>');
      }
      if (req.url === '/assets/g.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        return res.end('console.log("garrison");');
      }
      if (req.url === '/api/v1/sectors?zone=alpha') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true }));
      }
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/sectors' });
        return res.end();
      }
      res.writeHead(404);
      res.end();
    });
    const wsSockets = new Set<net.Socket>();
    garrison.on('upgrade', (req, socket) => {
      if (req.url === '/ws-deny') return void socket.end('HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: 6\r\nX-Deny: yes\r\n\r\ndenied');
      wsSockets.add(socket);
      socket.on('close', () => wsSockets.delete(socket));
      socket.on('end', () => socket.destroy());
      seen.push({ url: req.url, headers: req.headers });
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      socket.on('data', (chunk) => socket.write(`echo:${chunk.toString('utf8')}`));
    });
    const server = createConsoleServer({ controlPlaneUrl: `http://127.0.0.1:${await listen(cp)}`, garrisonUrl: `http://127.0.0.1:${await listen(garrison)}` });
    const port = await listen(server);
    const wsReq = (p = '/garrison/ws', cookie?: string) =>
      `GET ${p} HTTP/1.1\r\nHost: factory.local\r\n${cookie ? `Cookie: ${cookie}\r\n` : ''}Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`;

    try {
      const f = (p: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${p}`, init);
      const htmlRes = await f('/garrison/', { headers: { cookie: 'factory_session=g' } });
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.match(html, /href="\/garrison\/assets\/g\.css"/);
      assert.match(html, /src="\/garrison\/assets\/g\.js"/);
      assert.match(html, /<script src="\/garrison\/__shim\.js"><\/script>/);
      assert.equal(seen[0].url, '/');
      assert.equal(seen[0].headers['x-forwarded-prefix'], '/garrison');

      assert.equal((await f('/garrison/__shim.js')).status, 401);
      const shimRes = await f('/garrison/__shim.js', { headers: { cookie: 'factory_session=g' } });
      assert.equal(shimRes.status, 200);
      assert.match(shimRes.headers.get('content-type') || '', /application\/javascript/);
      const shimJs = await shimRes.text();
      assert.match(shimJs, /\.pathname='\/garrison\/ws'/);
      assert.match(shimJs, /new Request\(u\.toString\(\),input\)/);

      const redir = await f('/garrison/redirect', { headers: { cookie: 'factory_session=g' }, redirect: 'manual' });
      assert.equal(redir.status, 302);
      assert.equal(redir.headers.get('location'), '/garrison/sectors');

      const beforeSsrf = seen.length;
      for (const bad of ['/garrison//evil.com/steal', '/garrison/%5Cevil.com']) {
        assert.equal((await f(bad, { headers: { cookie: 'factory_session=g' } })).status, 400);
      }
      assert.equal(seen.length, beforeSsrf);
      assert.match(await rawSocket(port, 'GET //a:b HTTP/1.1\r\nHost: factory.local\r\nConnection: close\r\n\r\n'), /^HTTP\/1\.1 400 Bad Request/);

      assert.equal(await (await f('/garrison/assets/g.js', { headers: { cookie: 'factory_session=g' } })).text(), 'console.log("garrison");');
      const apiRes = await f('/garrison/api/v1/sectors?zone=alpha', { headers: { cookie: 'factory_session=g', authorization: 'Bearer user-jwt' } });
      assert.deepEqual(await apiRes.json(), { ok: true });
      assert.equal(seen[seen.length - 1].url, '/api/v1/sectors?zone=alpha');
      assert.equal(seen[seen.length - 1].headers.authorization, 'Bearer user-jwt');

      assert.match(await rawSocket(port, wsReq('/garrison/ws')), /^HTTP\/1\.1 401 Unauthorized/);
      assert.match(await rawSocket(port, wsReq('//a:b', 'factory_session=g')), /^HTTP\/1\.1 400 Bad Request/);
      assert.match(await rawSocket(port, wsReq('/garrison//evil.com/ws', 'factory_session=g')), /^HTTP\/1\.1 400 Bad Request/);
      const denyWs = await rawSocket(port, wsReq('/garrison/ws-deny', 'factory_session=g'));
      assert.match(denyWs, /^HTTP\/1\.1 403 Forbidden/);
      assert.match(denyWs, /x-deny: yes/i);
      assert.match(denyWs, /\r\n\r\ndenied$/);

      const wsEcho = await new Promise<string>((resolve, reject) => {
        const c = net.connect(port, '127.0.0.1', () => c.write(wsReq('/garrison/ws', 'factory_session=g')));
        let buf = '';
        let sent = false;
        c.on('data', (d) => {
          buf += d.toString('utf8');
          if (!sent && buf.includes('\r\n\r\n')) {
            sent = true;
            c.write('hello-garrison');
          } else if (buf.includes('echo:hello-garrison')) {
            c.destroy();
            resolve(buf);
          }
        });
        c.on('error', reject);
      });
      assert.match(wsEcho, /^HTTP\/1\.1 101 Switching Protocols/);
      assert.match(wsEcho, /echo:hello-garrison/);
      assert.equal(seen[seen.length - 1].url, '/ws');
      assert.ok(!JSON.stringify(seen).includes(process.env.FACTORY_TOKEN!));

      for (const s of wsSockets) s.destroy();
      garrison.closeAllConnections();
      await new Promise<void>((resolve) => garrison.close(() => resolve()));
      const down = await f('/garrison/', { headers: { cookie: 'factory_session=g' } });
      assert.equal(down.status, 502);
      assert.equal(((await down.json()) as { error: string }).error, 'garrison_unreachable');
    } finally {
      server.closeAllConnections();
      cp.closeAllConnections();
      garrison.closeAllConnections();
      server.close();
      cp.close();
      if (garrison.listening) garrison.close();
    }
  });
});

describe('#623 Lens Overworld route, return_to, and BFF bearer', () => {
  it('sends a signed-out visitor to sign-in and back to /lens/overworld, and refuses an outside return_to', async () => {
    const cp = http.createServer((req, res) => {
      if (req.url === '/api/v1/whoami') {
        const ok = String(req.headers.cookie ?? '').includes('factory_session=g');
        res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(ok ? { actor: 'user:dale', roles: ['admin'] } : { error: 'unauthorized' }));
      }
      if (req.url?.startsWith('/api/v1/auth/oidc/callback')) {
        res.writeHead(302, { location: '/ui' });
        return res.end('');
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<p>login</p>');
    });
    const server = createConsoleServer({ controlPlaneUrl: `http://127.0.0.1:${await listen(cp)}`, overworld: true });
    const port = await listen(server);
    try {
      const nav = await fetch(`http://127.0.0.1:${port}/lens/overworld?hold=HLD-409`, { redirect: 'manual', headers: { accept: 'text/html' } });
      assert.equal(nav.status, 302);
      assert.equal(nav.headers.get('location'), '/login?return_to=%2Flens%2Foverworld%3Fhold%3DHLD-409');
      assert.match(nav.headers.get('set-cookie') ?? '', /factory_lens_return=/);

      const evil = await fetch(`http://127.0.0.1:${port}/login?return_to=https://evil.example/phish`, { redirect: 'manual' });
      assert.equal(evil.status, 200);
      assert.equal(evil.headers.get('set-cookie'), null);
      const legacy = await fetch(`http://127.0.0.1:${port}/login?return_to=https://factory-dashboard.example.org/lens/overworld`, { redirect: 'manual' });
      assert.equal(legacy.headers.get('set-cookie'), null);

      const planted = await fetch(`http://127.0.0.1:${port}/login?return_to=%2Flens%2Foverworld`, { redirect: 'manual' });
      assert.match(planted.headers.get('set-cookie') ?? '', /factory_lens_return=%2Flens%2Foverworld/);

      const back = await fetch(`http://127.0.0.1:${port}/api/v1/auth/oidc/callback?code=1`, {
        redirect: 'manual',
        headers: { cookie: 'factory_lens_return=%2Flens%2Foverworld' },
      });
      assert.equal(back.status, 302);
      assert.equal(back.headers.get('location'), '/lens/overworld');
    } finally {
      server.closeAllConnections();
      cp.closeAllConnections();
      server.close();
      cp.close();
    }
  });

  it('gives a signed-in operator the Overworld shell and Garrison on the same session, with a bearer and no refresh token', async () => {
    process.env.FACTORY_API_ORIGIN = 'https://neck.agents.example.org';
    const seen: { url?: string; headers: http.IncomingHttpHeaders }[] = [];
    const cp = http.createServer((req, res) => {
      seen.push({ url: req.url, headers: req.headers });
      if (req.url === '/api/v1/whoami') {
        const ok = String(req.headers.cookie ?? '').includes('factory_session=g');
        res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(ok ? { actor: 'user:dale', roles: ['admin'] } : { error: 'unauthorized' }));
      }
      if (req.url === '/api/v1/auth/bff/token' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ access_token: 'bff-access-token', token_type: 'Bearer', expires_in: 600, refresh_token: 'do-not-forward' }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ path: req.url }));
    });
    const garrison = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><head></head><body>garrison</body></html>');
    });
    const server = createConsoleServer({
      overworld: true,
      controlPlaneUrl: `http://127.0.0.1:${await listen(cp)}`,
      garrisonUrl: `http://127.0.0.1:${await listen(garrison)}`,
    });
    const port = await listen(server);
    try {
      const anon = await fetch(`http://127.0.0.1:${port}/bff/session`);
      assert.equal(anon.status, 401);
      const session = await fetch(`http://127.0.0.1:${port}/bff/session`, { headers: { cookie: 'factory_session=g' } });
      assert.equal(session.status, 200);
      const body = (await session.json()) as { access_token: string; token_type: string; api: string; refresh_token?: string };
      assert.equal(body.token_type, 'Bearer');
      assert.equal(body.access_token, 'bff-access-token');
      assert.equal(body.api, 'https://neck.agents.example.org', 'the neck is whatever FACTORY_API_ORIGIN names, not an api.<domain> default');
      assert.equal(body.refresh_token, undefined);
      const bffCall = seen.find((row) => row.url === '/api/v1/auth/bff/token');
      assert.ok(bffCall);
      assert.match(String(bffCall!.headers.cookie), /factory_session=g/);
      assert.equal(JSON.stringify(seen).includes(process.env.FACTORY_TOKEN!), false);
      assert.equal(JSON.stringify(seen).includes('factory-dashboard'), false);

      const page = await fetch(`http://127.0.0.1:${port}/lens/overworld`, { headers: { cookie: 'factory_session=g' }, redirect: 'manual' });
      assert.notEqual(page.status, 302);
      const garrisonPage = await fetch(`http://127.0.0.1:${port}/garrison/`, { headers: { cookie: 'factory_session=g' }, redirect: 'manual' });
      assert.equal(garrisonPage.status, 200);
      assert.match(await garrisonPage.text(), /garrison/);
    } finally {
      server.closeAllConnections();
      cp.closeAllConnections();
      garrison.closeAllConnections();
      server.close();
      cp.close();
      garrison.close();
      delete process.env.FACTORY_API_ORIGIN;
    }
  });

  it('refuses to name a neck when FACTORY_API_ORIGIN is unset or is the console\'s own origin (no built-in host)', async () => {
    const cp = http.createServer((req, res) => {
      if (req.url === '/api/v1/whoami') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ actor: 'user:admin', roles: ['admin'] }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 't', token_type: 'Bearer', expires_in: 600 }));
    });
    const server = createConsoleServer({ overworld: true, controlPlaneUrl: `http://127.0.0.1:${await listen(cp)}` });
    const port = await listen(server);
    const prev = process.env.FACTORY_API_ORIGIN;
    try {
      delete process.env.FACTORY_API_ORIGIN;
      const unset = await fetch(`http://127.0.0.1:${port}/bff/session`, { headers: { cookie: 'factory_session=g' } });
      assert.equal(unset.status, 503);
      assert.match(await unset.text(), /not configured/);
      process.env.FACTORY_API_ORIGIN = `https://127.0.0.1:${port}`;
      const same = await fetch(`http://127.0.0.1:${port}/bff/session`, { headers: { cookie: 'factory_session=g' } });
      assert.equal(same.status, 503);
    } finally {
      if (prev === undefined) delete process.env.FACTORY_API_ORIGIN;
      else process.env.FACTORY_API_ORIGIN = prev;
      server.closeAllConnections();
      cp.closeAllConnections();
      server.close();
      cp.close();
    }
  });
});

describe('installed heads and environment label (/console-config.json)', () => {
  it('reads the label and the Overworld switch from the environment', () => {
    assert.equal(resolveEnvironmentLabel({}), undefined);
    assert.equal(resolveEnvironmentLabel({ FACTORY_ENVIRONMENT_LABEL: '  ' }), undefined);
    assert.equal(resolveEnvironmentLabel({ FACTORY_ENVIRONMENT_LABEL: ' AWS Rehearsal ' }), 'AWS Rehearsal');
    assert.equal(resolveEnvironmentLabel({ FACTORY_ENVIRONMENT_LABEL: 'x'.repeat(50) })?.length, 32);
    assert.equal(overworldEnabled({}), false);
    assert.equal(overworldEnabled({ FACTORY_CONSOLE_OVERWORLD: 'on' }), true);
    assert.equal(overworldEnabled({ FACTORY_CONSOLE_OVERWORLD: 'off' }), false);
    assert.deepEqual(consoleConfigBody({ garrison: false, overworld: false }), { environmentLabel: null, heads: ['console'] });
    assert.deepEqual(consoleConfigBody({ environmentLabel: 'PROD', garrison: true, overworld: true }), { environmentLabel: 'PROD', heads: ['console', 'garrison', 'overworld'] });
  });

  it('reports only installed heads to a verified caller, and 404s /lens/overworld when Overworld is not installed', async () => {
    const cp = http.createServer((req, res) => {
      const ok = String(req.headers.cookie ?? '').includes('factory_session=g');
      res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(ok ? { actor: 'user:dale' } : { error: 'unauthorized' }));
    });
    const cpPort = await listen(cp);
    const bare = createConsoleServer({ controlPlaneUrl: `http://127.0.0.1:${cpPort}`, environmentLabel: 'AWS Rehearsal' });
    const full = createConsoleServer({ controlPlaneUrl: `http://127.0.0.1:${cpPort}`, garrisonUrl: 'http://127.0.0.1:9', overworld: true });
    const bp = await listen(bare);
    const fp = await listen(full);
    try {
      const anon = await fetch(`http://127.0.0.1:${bp}/console-config.json`, { redirect: 'manual' });
      assert.equal(anon.status, 401);
      const unverified = await fetch(`http://127.0.0.1:${bp}/console-config.json`, { headers: { cookie: 'factory_session=bad' }, redirect: 'manual' });
      assert.equal(unverified.status, 401);
      assert.doesNotMatch(await unverified.text(), /Rehearsal|heads/);
      const cfg = await fetch(`http://127.0.0.1:${bp}/console-config.json`, { headers: { cookie: 'factory_session=g' } });
      assert.equal(cfg.status, 200);
      assert.deepEqual(await cfg.json(), { environmentLabel: 'AWS Rehearsal', heads: ['console'] });
      const ow = await fetch(`http://127.0.0.1:${bp}/lens/overworld`, { headers: { cookie: 'factory_session=g', accept: 'text/html' }, redirect: 'manual' });
      assert.equal(ow.status, 404);
      const fullCfg = await fetch(`http://127.0.0.1:${fp}/console-config.json`, { headers: { cookie: 'factory_session=g' } });
      assert.deepEqual(await fullCfg.json(), { environmentLabel: null, heads: ['console', 'garrison', 'overworld'] });
    } finally {
      bare.close();
      full.close();
      cp.close();
    }
  });
});

describe('Google consent start on the console host carries the signed-in session', () => {
  function rawGet(port: number, path: string, headers: Record<string, string>): Promise<{ status: number; location?: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
        res.resume();
        const location = Array.isArray(res.headers.location) ? res.headers.location[0] : res.headers.location;
        res.on('end', () => resolve({ status: res.statusCode ?? 0, location }));
      });
      req.on('error', reject);
      req.end();
    });
  }

  it('proxies the same-origin start path with factory_session and passes the provider redirect through', async () => {
    const seen: Array<{ cookie?: string; forwardedHost?: string | string[]; url?: string }> = [];
    const cp = http.createServer((req, res) => {
      seen.push({ cookie: req.headers.cookie, forwardedHost: req.headers['x-forwarded-host'], url: req.url });
      if (String(req.headers.cookie ?? '').includes('factory_session=g')) {
        res.writeHead(302, { Location: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test', 'Cache-Control': 'no-store' });
        return res.end();
      }
      res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
    });
    const consoleServer = createConsoleServer({ controlPlaneUrl: `http://127.0.0.1:${await listen(cp)}` });
    const port = await listen(consoleServer);
    try {
      const start = await rawGet(port, '/api/v1/connections/ga-owner-check/google/start?scopes=email', {
        cookie: 'factory_session=g',
        host: 'console.example.test',
        accept: 'text/html',
      });
      assert.equal(start.status, 302);
      assert.match(start.location ?? '', /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth/);
      assert.match(seen[0]?.cookie ?? '', /factory_session=g/);
      assert.equal(seen[0]?.forwardedHost, 'console.example.test');
      assert.match(seen[0]?.url ?? '', /^\/api\/v1\/connections\/ga-owner-check\/google\/start/);

      seen.length = 0;
      const missing = await rawGet(port, '/api/v1/connections/ga-owner-check/google/start', {
        host: 'console.example.test',
        accept: 'text/html',
      });
      assert.equal(missing.status, 401);
      assert.equal(String(seen[0]?.cookie ?? '').includes('factory_session='), false);
    } finally {
      consoleServer.close();
      cp.close();
    }
  });
});

describe('§6.20 AS3 add-on front door', () => {
  const addonSeen: { url?: string; headers: http.IncomingHttpHeaders }[] = [];
  let routesCalls = 0;
  let routes: unknown = { routes: [{ name: 'fleet', path: '/fleet', port: 0 }] };
  let cp: http.Server;
  let addon: http.Server;
  let consoleServer: http.Server;
  let port = 0;

  before(async () => {
    addon = http.createServer((req, res) => {
      addonSeen.push({ url: req.url, headers: req.headers });
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Service-Worker-Allowed': '/',
        'Set-Cookie': ['fleet_session=abc; Path=/fleet; HttpOnly', 'factory_bff=stolen; Path=/', 'wide=1; Path=/'],
      });
      res.end(`addon ${req.url}`);
    });
    const addonPort = await listen(addon);
    routes = { routes: [{ name: 'fleet', path: '/fleet', port: addonPort }, { name: 'bad', path: '/elsewhere', port: addonPort }] };
    cp = http.createServer((req, res) => {
      if (req.url === '/api/v1/addons/routes') {
        routesCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(routes));
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    const cpPort = await listen(cp);
    const clientDir = fs.mkdtempSync(path.join(os.tmpdir(), 'console-addon-'));
    fs.writeFileSync(path.join(clientDir, 'index.html'), '<html>console</html>');
    consoleServer = createConsoleServer({ controlPlaneUrl: `http://127.0.0.1:${cpPort}`, clientDir, addonUpstream: 'http://127.0.0.1:{port}' });
    port = await listen(consoleServer);
  });

  after(() => {
    consoleServer.close();
    cp.close();
    addon.close();
  });

  it('proxies /fleet and /fleet/* to the add-on with the path unchanged', async () => {
    const root = await fetch(`http://127.0.0.1:${port}/fleet`);
    assert.equal(root.status, 200);
    assert.equal(await root.text(), 'addon /fleet');
    const deep = await fetch(`http://127.0.0.1:${port}/fleet/auth/callback?code=x&state=y`);
    assert.equal(await deep.text(), 'addon /fleet/auth/callback?code=x&state=y');
    assert.deepEqual(deep.headers.getSetCookie(), ['fleet_session=abc; Path=/fleet; HttpOnly'], 'only its own cookie, on its own path');
  });

  it('never forwards a factory credential to the add-on, and keeps the add-on cookie', async () => {
    addonSeen.length = 0;
    await fetch(`http://127.0.0.1:${port}/fleet/settings`, {
      headers: {
        authorization: 'Bearer fk_secret',
        'cf-access-jwt-assertion': 'jwt',
        cookie: 'factory_session=g; factory_bff=b; factory_bff_pkce=p; factory_lens_return=/ui; CF_Authorization=c; fleet_session=abc',
      },
    });
    const h = addonSeen[0]!.headers;
    assert.equal(h.authorization, undefined);
    assert.equal(h['cf-access-jwt-assertion'], undefined);
    assert.equal(h.cookie, 'fleet_session=abc');
  });

  it('AS3: an add-on cannot register a service worker on the factory address', async () => {
    addonSeen.length = 0;
    for (const p of ['/fleet/sw.js', '/fleet']) {
      const script = await fetch(`http://127.0.0.1:${port}${p}`, { headers: { 'service-worker': 'script' } });
      assert.equal(script.status, 403);
      assert.equal(((await script.json()) as { error: string }).error, 'addon_service_worker_refused');
    }
    assert.equal(addonSeen.length, 0, 'the add-on is not asked');
    const page = await fetch(`http://127.0.0.1:${port}/fleet/sw.js`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('service-worker-allowed'), null);
  });

  it('serves the console for a path no add-on owns, and refuses a route that is not its own path', async () => {
    const other = await fetch(`http://127.0.0.1:${port}/nothing-here`);
    assert.notEqual(await other.text(), 'addon /nothing-here');
    addonSeen.length = 0;
    await fetch(`http://127.0.0.1:${port}/bad`);
    assert.equal(addonSeen.length, 0);
  });

  it('AS3: names itself to an add-on that asks for it, and passes on no such claim from a browser', async () => {
    const at = 'http://127.0.0.1:{port}';
    const asked: string[] = [];
    const locked = createConsoleServer({ controlPlaneUrl: `http://127.0.0.1:${(cp.address() as { port: number }).port}`, addonUpstream: at, addonIdentity: async (origin) => { asked.push(origin); return 'console-token'; } });
    const lockedPort = await listen(locked);
    try {
      addonSeen.length = 0;
      const headers = { 'x-serverless-authorization': 'Bearer forged' };
      await fetch(`http://127.0.0.1:${lockedPort}/fleet`, { method: 'POST', body: 'hello', headers });
      await fetch(`http://127.0.0.1:${port}/fleet`, { headers });
      assert.deepEqual(addonSeen.map((r) => r.headers['x-serverless-authorization']), ['Bearer console-token', undefined]);
      assert.match(asked[0]!, /^http:\/\/127\.0\.0\.1:\d+$/);
    } finally {
      locked.close();
    }
  });

  it('caches the route list', async () => {
    const before = routesCalls;
    await fetch(`http://127.0.0.1:${port}/fleet`);
    await fetch(`http://127.0.0.1:${port}/fleet/x`);
    assert.equal(routesCalls, before);
  });

  it('an add-on cannot set a factory cookie, a cookie for another path or a domain cookie', () => {
    assert.deepEqual(
      addonSetCookies('fleet', [
        'factory_bff=x; Path=/fleet',
        'CF_Authorization=x; Path=/fleet',
        'a=1; Path=/',
        'b=1; Path=/fleetx',
        'c=1; Path=/fleet; Domain=example.com',
        'd=1; Path=/fleet/auth; HttpOnly',
        'e=1; HttpOnly',
      ]),
      ['d=1; Path=/fleet/auth; HttpOnly', 'e=1; HttpOnly; Path=/fleet'],
    );
  });

  it('helpers: name, target and credential stripping', () => {
    assert.equal(addonNameOf('/fleet'), 'fleet');
    assert.equal(addonNameOf('/fleet/a/b'), 'fleet');
    assert.equal(addonNameOf('/ui'), undefined);
    assert.equal(addonNameOf('/Fleet'), undefined);
    const route = { name: 'fleet', path: '/fleet', port: 8080 };
    assert.equal(resolveAddonTarget('http://factory-addon-{name}:{port}', route, '/fleet/x', '?a=1')?.toString(), 'http://factory-addon-fleet:8080/fleet/x?a=1');
    assert.equal(resolveAddonTarget('http://factory-addon-{name}:{port}', route, '//evil.example/x', ''), undefined);
    const headers: http.OutgoingHttpHeaders = { authorization: 'Bearer x', cookie: 'factory_session=g' };
    stripFactoryCredentials(headers);
    assert.deepEqual(headers, {});
  });

  it('§6.20 AS6 (GAP-540): a caller cannot bring an agent assertion through the front door, however it is spelled', () => {
    const headers: http.OutgoingHttpHeaders = { 'x-factory-agent-assertion': 'a', X_Factory_Agent_Assertion: 'b', 'X-Factory-Agent-Assertion': 'c', accept: 'text/html' };
    stripFactoryCredentials(headers);
    assert.deepEqual(headers, { accept: 'text/html' });
  });
});

describe('§6.20 AS3 add-on front door is off without an upstream', () => {
  it('does not look up add-on routes', async () => {
    let calls = 0;
    const cp = http.createServer((req, res) => {
      if (req.url === '/api/v1/addons/routes') calls += 1;
      res.writeHead(404);
      res.end();
    });
    const cpPort = await listen(cp);
    const clientDir = fs.mkdtempSync(path.join(os.tmpdir(), 'console-noaddon-'));
    fs.writeFileSync(path.join(clientDir, 'index.html'), '<html>console</html>');
    const server = createConsoleServer({ controlPlaneUrl: `http://127.0.0.1:${cpPort}`, clientDir });
    const p = await listen(server);
    await fetch(`http://127.0.0.1:${p}/fleet`);
    server.close();
    cp.close();
    assert.equal(calls, 0);
  });
});

describe('TSK-687: built assets are sent compressed', () => {
  let cp: http.Server;
  let server: http.Server;
  let port = 0;
  const script = `console.log(${JSON.stringify('x'.repeat(5000))});`;

  before(async () => {
    const { compressAssets } = (await import('./scripts/compress-assets.mjs' as string)) as { compressAssets(dir: string): number };
    const clientDir = fs.mkdtempSync(path.join(os.tmpdir(), 'console-assets-'));
    fs.mkdirSync(path.join(clientDir, 'assets'));
    fs.writeFileSync(path.join(clientDir, 'index.html'), '<html>console</html>');
    fs.writeFileSync(path.join(clientDir, 'assets', 'app-abcdef12.js'), script);
    fs.writeFileSync(path.join(clientDir, 'assets', 'tiny-abcdef12.js'), '1');
    assert.equal(compressAssets(path.join(clientDir, 'assets')), 1, 'a tiny file is left alone');
    cp = http.createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"actor":"user:a"}'));
    server = createConsoleServer({ controlPlaneUrl: `http://127.0.0.1:${await listen(cp)}`, clientDir });
    port = await listen(server);
  });
  after(() => {
    server.close();
    cp.close();
  });

  const get = (file: string, encoding?: string) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; bytes: Buffer }>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: file, headers: { cookie: 'factory_session=s', ...(encoding ? { 'accept-encoding': encoding } : {}) } }, (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, bytes: Buffer.concat(parts) }));
      }).on('error', reject);
    });

  it('sends the smallest copy the browser takes, with the same type and caching', async () => {
    const plain = await get('/assets/app-abcdef12.js');
    assert.deepEqual([plain.status, plain.headers['content-encoding'], plain.bytes.toString()], [200, undefined, script]);
    for (const [accept, encoding, open] of [['gzip, deflate, br', 'br', zlib.brotliDecompressSync], ['gzip', 'gzip', zlib.gunzipSync]] as const) {
      const r = await get('/assets/app-abcdef12.js', accept);
      assert.equal(r.headers['content-encoding'], encoding);
      assert.equal(open(r.bytes).toString(), script);
      assert.ok(r.bytes.length < script.length / 3);
      assert.equal(r.headers['content-type'], plain.headers['content-type']);
      assert.equal(r.headers['cache-control'], plain.headers['cache-control']);
      assert.equal(r.headers.vary, 'Accept-Encoding');
    }
    assert.equal((await get('/assets/tiny-abcdef12.js', 'br')).headers['content-encoding'], undefined);
  });

  it('an asset that is gone is missing, not the page', async () => {
    const r = await get('/assets/old-abcdef12.js');
    assert.deepEqual([r.status, r.bytes.toString()], [404, 'Not Found']);
    assert.match((await get('/anything-else')).bytes.toString(), /console/);
  });

  it('reads Accept-Encoding, a refusal included', () => {
    for (const [header, want] of [['br', true], ['gzip;q=1.0, br;q=0.5', true], ['*', true], ['br;q=0, *', false], ['gzip', false], ['', false], [undefined, false]] as const) {
      assert.equal(acceptsEncoding(header, 'br'), want, String(header));
    }
  });
});
