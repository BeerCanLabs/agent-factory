// #941: the console serves the first-run welcome page until setup locks, and passes the anonymous setup routes through.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createConsoleServer, SETUP_API } from './server.js';

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return address.port;
}

for (const bearer of [true, false]) {
  describe(`#941 first-run setup page (bearer ${bearer})`, { concurrency: false }, () => {
    let setup = { state: 'unconfigured', recoveryOpen: false };
    let stateStatus = 200;
    let now = 0;
    const seen: { url?: string; cookie?: string; authorization?: string }[] = [];
    let cp: http.Server;
    let consoleServer: http.Server;
    let port = 0;

    before(async () => {
      cp = http.createServer((req, res) => {
        seen.push({ url: req.url, cookie: req.headers.cookie, authorization: req.headers.authorization });
        if (req.url === '/api/v1/setup/state') {
          res.writeHead(stateStatus, { 'content-type': 'application/json' });
          return res.end(JSON.stringify(setup));
        }
        if (req.url === '/api/v1/setup/claim') {
          res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'factory_setup=abc; HttpOnly; Secure; SameSite=Strict; Path=/api/v1/setup; Max-Age=7200' });
          return res.end(JSON.stringify({ state: 'claimed' }));
        }
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
      });
      consoleServer = createConsoleServer({ controlPlaneUrl: `http://127.0.0.1:${await listen(cp)}`, bearer, publicOrigin: 'http://console.test', oauthIssuer: 'https://auth.example', now: () => now });
      port = await listen(consoleServer);
    });
    after(() => {
      consoleServer.close();
      cp.close();
    });
    const get = (path: string, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${port}${path}`, { headers: { accept: 'text/html', ...headers }, redirect: 'manual' });

    it('serves the welcome page at / and /setup while unconfigured, with a strict CSP and no caching', async () => {
      for (const path of ['/', '/setup']) {
        const r = await get(path);
        assert.equal(r.status, 200, path);
        const html = await r.text();
        assert.match(html, /Welcome to your Agent Factory/);
        assert.match(html, /factory setup code --deployment/);
        const csp = r.headers.get('content-security-policy') ?? '';
        const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
        assert.ok(nonce, csp);
        assert.ok(html.includes(`<script nonce="${nonce}">`));
        assert.match(csp, /default-src 'none'/);
        assert.match(csp, /frame-ancestors 'none'/);
        assert.equal(r.headers.get('cache-control'), 'no-store');
      }
    });

    it('passes the setup routes through anonymously, cookies and all', async () => {
      const r = await fetch(`http://127.0.0.1:${port}/api/v1/setup/claim`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: 'factory_setup=old' }, body: '{"code":"x"}' });
      assert.equal(r.status, 200);
      assert.match(r.headers.getSetCookie().join('\n'), /^factory_setup=abc; HttpOnly; Secure; SameSite=Strict; Path=\/api\/v1\/setup/);
      assert.equal(seen.at(-1)?.url, '/api/v1/setup/claim');
      assert.equal(seen.at(-1)?.cookie, 'factory_setup=old');
      assert.ok(SETUP_API.test('/api/v1/setup/session/provider'));
      assert.ok(!SETUP_API.test('/api/v1/setup/idp'));
      assert.ok(!SETUP_API.test('/api/v1/setup/bootstrap'));
    });

    it('once locked, / is the normal sign-in path and /setup is 404 unless a recovery code is waiting', async () => {
      setup = { state: 'locked', recoveryOpen: false };
      now += 10_000; // past the 5 s state cache
      const root = await get('/');
      assert.notEqual(root.status, 200);
      assert.doesNotMatch(await root.text(), /Welcome to your Agent Factory/);
      assert.equal((await get('/setup')).status, 404);
      setup = { state: 'locked', recoveryOpen: true };
      now += 10_000;
      assert.equal((await get('/setup')).status, 200);
      assert.notEqual((await get('/')).status, 200);
    });

    it('a control plane that does not answer still gets the setup page (it checks again itself); one with no setup route (404, pre-#940) never does', async () => {
      setup = { state: 'unconfigured', recoveryOpen: false };
      stateStatus = 503;
      now += 10_000;
      const down = await get('/');
      assert.equal(down.status, 200);
      const html = await down.text();
      assert.match(html, /Welcome to your Agent Factory/);
      assert.match(html, /\/api\/v1\/setup\/state/, 'the page reads the state itself and sends a locked factory to sign-in');
      stateStatus = 404;
      now += 10_000;
      const old = await get('/');
      assert.notEqual(old.status, 200);
      assert.doesNotMatch(await old.text(), /Welcome to your Agent Factory/);
      assert.equal((await get('/setup')).status, 404);
      stateStatus = 200;
    });

    it('a signed-in caller never sees the setup page', async () => {
      setup = { state: 'unconfigured', recoveryOpen: false };
      now += 10_000;
      const r = await get('/', { cookie: bearer ? 'factory_bff=x' : 'factory_session=x' });
      assert.doesNotMatch(await r.text(), /Welcome to your Agent Factory/);
    });
  });
}
