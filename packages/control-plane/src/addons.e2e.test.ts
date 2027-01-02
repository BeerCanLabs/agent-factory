// DESIGN_AUTHORITY.md §6.20 AS2, GAP-423, TSK-514: an add-on service is installed, listed, upgraded and removed through
// the factory API. Real control plane over HTTP with an in-memory add-on host: who may manage add-ons, what is refused,
// what the add-on is given, what the console's public routing table shows, what is kept across a restart, and the ledger.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore, MemoryDocBackend } from '@beercanlabs/factory-bouncer';
import { createFactoryServer, type FactoryState } from './app.js';
import { MemoryRunStore, noopRuntime, memoryAddonHost } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { reconcileAddons } from './addons.js';
import { McpOAuthStore, type McpOAuthDoc } from './mcp-oauth.js';
import { normalizeRequestedScopes } from './oauth-scopes.js';

const ADMIN = 'admin-addons';
const VIEWER = 'viewer-addons';
const DIGEST = `ghcr.io/example/portal@sha256:${'a'.repeat(64)}`;
const DIGEST2 = `ghcr.io/example/portal@sha256:${'b'.repeat(64)}`;

describe('add-on services through the factory API (§6.20 AS2, TSK-514)', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let state: FactoryState;
  let ledger: MemoryLedger;
  let host: ReturnType<typeof memoryAddonHost>;
  let answering = true;
  let port = 0;
  const call = async (method: string, path: string, body?: unknown, token: string = ADMIN) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token !== 'none' ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const baseState = (): FactoryState =>
    ({
      agents: new Map(),
      addonsDir: join(dir, 'addons'),
      ledger,
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'viewer', token: VIEWER, roles: ['viewer', 'operator'] },
      ]),
      version: '0.1.0',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('addons-run-token-key-0123456789abcd'),
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
      publicUrl: 'http://control-plane:8088',
      consoleBaseUrl: 'https://factory.example',
      addonHost: host,
      addonFetch: (async () => (answering ? new Response('ok', { status: 200 }) : Promise.reject(new Error('refused')))) as typeof fetch,
    }) as unknown as FactoryState;

  const start = async () => {
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
  };

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-addons-'));
    ledger = new MemoryLedger();
    host = memoryAddonHost();
    state = baseState();
    await start();
  });

  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('only an admin manages add-ons; anyone may read the routing table, which starts empty', async () => {
    assert.equal((await call('PUT', '/api/v1/addons/fleet', { image: DIGEST }, 'none')).status, 401);
    assert.equal((await call('PUT', '/api/v1/addons/fleet', { image: DIGEST }, VIEWER)).status, 403);
    assert.equal((await call('GET', '/api/v1/addons', undefined, VIEWER)).status, 403);
    const routes = await call('GET', '/api/v1/addons/routes', undefined, 'none');
    assert.equal(routes.status, 200);
    assert.deepEqual(routes.body, { routes: [] });
  });

  it('refuses a mutable tag, a reserved or malformed name, a secret in settings and a factory variable', async () => {
    assert.equal((await call('PUT', '/api/v1/addons/fleet', { image: 'ghcr.io/example/portal:latest' })).status, 400);
    assert.equal((await call('PUT', '/api/v1/addons/api', { image: DIGEST })).status, 400);
    assert.equal((await call('PUT', '/api/v1/addons/Fleet', { image: DIGEST })).status, 400);
    assert.equal((await call('PUT', '/api/v1/addons/fleet', { image: DIGEST, settings: { GITHUB_TOKEN: 'ghp_abc' } })).status, 400);
    assert.equal((await call('PUT', '/api/v1/addons/fleet', { image: DIGEST, settings: { FACTORY_URL: 'http://evil' } })).status, 400);
    assert.equal((await call('PUT', '/api/v1/addons/fleet', { image: DIGEST, extra: true })).status, 400);
    assert.equal(host.specs.size, 0, 'nothing reached the host');
  });

  it('installs the add-on with the factory variables and lists it running at /<name>', async () => {
    const put = await call('PUT', '/api/v1/addons/fleet', { image: DIGEST, settings: { FLEET_COMPANY: 'example' } });
    assert.equal(put.status, 201, JSON.stringify(put.body));
    assert.equal(put.body.path, '/fleet');
    assert.equal(put.body.state, 'running');
    assert.equal(put.body.revision, 1);
    assert.equal(put.body.port, 8080);
    const spec = host.specs.get('fleet')!;
    assert.equal(spec.image, DIGEST);
    assert.deepEqual(spec.env, {
      FLEET_COMPANY: 'example',
      ADDON_NAME: 'fleet',
      ADDON_BASE_PATH: '/fleet',
      FACTORY_URL: 'http://control-plane:8088',
      FACTORY_PUBLIC_URL: 'https://factory.example',
    });
    assert.deepEqual((await call('GET', '/api/v1/addons/routes', undefined, 'none')).body, { routes: [{ name: 'fleet', path: '/fleet', port: 8080 }] });
    const list = await call('GET', '/api/v1/addons');
    assert.deepEqual(list.body.items.map((r: { name: string }) => r.name), ['fleet']);
    assert.equal((await call('GET', '/api/v1/addons/nope')).status, 404);
  });

  it('reports starting while the add-on does not answer yet', async () => {
    answering = false;
    try {
      assert.equal((await call('GET', '/api/v1/addons/fleet')).body.state, 'starting');
    } finally {
      answering = true;
    }
    assert.equal((await call('GET', '/api/v1/addons/fleet')).body.state, 'running');
  });

  it('keeps the record across a control-plane restart and brings the add-on back', async () => {
    await new Promise<void>((r) => cp.close(() => r()));
    host.specs.clear();
    state = baseState();
    await reconcileAddons(state);
    assert.equal(host.specs.get('fleet')?.image, DIGEST, 'reconcile restarted it on its recorded image');
    await start();
    const got = await call('GET', '/api/v1/addons/fleet');
    assert.equal(got.status, 200);
    assert.equal(got.body.revision, 1);
  });

  it('an add-on that cannot be brought back on start is marked failed and left out of the routing table', async () => {
    const real = host.ensure;
    host.ensure = async () => {
      throw new Error('image pull 404');
    };
    try {
      await reconcileAddons(state);
      assert.equal(state.addons?.get('fleet')?.state, 'failed');
      assert.match(state.addons?.get('fleet')?.health ?? '', /image pull 404/);
      assert.deepEqual((await call('GET', '/api/v1/addons/routes', undefined, 'none')).body, { routes: [] });
    } finally {
      host.ensure = real;
    }
    await reconcileAddons(state);
    assert.equal((await call('GET', '/api/v1/addons/fleet')).body.state, 'running', 'the next status read finds it running again');
  });

  it('upgrades to a new digest, keeping who installed it', async () => {
    const up = await call('PUT', '/api/v1/addons/fleet', { image: DIGEST2 });
    assert.equal(up.status, 200);
    assert.equal(up.body.revision, 2);
    assert.equal(up.body.installedBy, put1InstalledBy());
    assert.equal(host.specs.get('fleet')?.image, DIGEST2);
  });

  it('removes the add-on, keeping its data unless purge=true, and writes every change to the ledger', async () => {
    const del = await call('DELETE', '/api/v1/addons/fleet');
    assert.deepEqual(del.body, { name: 'fleet', removed: true, dataDeleted: false });
    assert.equal(host.specs.has('fleet'), false);
    assert.deepEqual(host.purged, []);
    assert.equal((await call('DELETE', '/api/v1/addons/fleet')).status, 404);
    assert.equal((await call('PUT', '/api/v1/addons/fleet', { image: DIGEST })).status, 201);
    assert.equal((await call('DELETE', '/api/v1/addons/fleet?purge=true')).body.dataDeleted, true);
    assert.deepEqual(host.purged, ['fleet']);
    assert.deepEqual((await call('GET', '/api/v1/addons/routes', undefined, 'none')).body, { routes: [] });
    const actions = ledger
      .query()
      .filter((e) => e.agentId === 'addon:fleet')
      .map((e) => e.action);
    assert.deepEqual(actions, ['ADDON_INSTALLED', 'ADDON_UPGRADED', 'ADDON_REMOVED', 'ADDON_INSTALLED', 'ADDON_REMOVED']);
  });

  it('answers 501 on a factory with no add-on host', async () => {
    state.addonHost = undefined;
    assert.equal((await call('PUT', '/api/v1/addons/other', { image: DIGEST })).status, 501);
  });

  it('AS3: the health check sends what the add-on host asks of its callers', async () => {
    const seen: Array<string | null> = [];
    const fetchBefore = state.addonFetch;
    state.addonHost = { ...host, callHeaders: async (url) => ({ 'x-serverless-authorization': `Bearer for ${new URL(url).origin}` }) };
    state.addonFetch = (async (_url, init) => { seen.push(new Headers(init?.headers).get('x-serverless-authorization')); return new Response('ok'); }) as typeof fetch;
    try {
      assert.equal((await call('PUT', '/api/v1/addons/desk', { image: DIGEST })).status, 201);
      assert.ok(seen.length > 0 && seen.every((h) => /^Bearer for http:\/\/addon-desk:/.test(h ?? '')), String(seen));
    } finally {
      state.addonHost = host;
      state.addonFetch = fetchBefore;
      await call('DELETE', '/api/v1/addons/desk');
    }
  });

  function put1InstalledBy(): string {
    return ledger.query().find((e) => e.action === 'ADDON_INSTALLED')!.actor as string;
  }
});


describe('an add-on gets its own first-party sign-in client (§6.20 AS5, TSK-524)', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let state: FactoryState;
  let store: McpOAuthStore;
  let host: ReturnType<typeof memoryAddonHost>;
  let port = 0;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-addons-client-'));
    host = memoryAddonHost();
    store = await McpOAuthStore.open(new MemoryDocBackend<McpOAuthDoc>());
    state = {
      agents: new Map(),
      addonsDir: join(dir, 'addons'),
      ledger: new MemoryLedger(),
      auth: bearerAuth([{ name: 'admin', token: ADMIN, roles: ['admin'] }]),
      version: '0.1.0',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('addons-run-token-key-0123456789abcd'),
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
      publicUrl: 'http://control-plane:8088',
      consoleBaseUrl: 'https://factory.example',
      addonHost: host,
      mcpOAuthStore: store,
      addonFetch: (async () => new Response('ok', { status: 200 })) as typeof fetch,
    } as unknown as FactoryState;
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
  });

  after(() => {
    cp?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('install registers addon-<name>, first-party, with exactly its callback, and tells the add-on its client id', async () => {
    assert.equal((await call('PUT', '/api/v1/addons/fleet', { image: DIGEST })).status, 201);
    assert.equal(host.specs.get('fleet')!.env.ADDON_OAUTH_CLIENT_ID, 'addon-fleet');
    const client = store.getClient('addon-fleet')!;
    assert.equal(client.firstParty, true);
    assert.equal(client.blocked, false);
    assert.deepEqual(client.redirectUris, ['https://factory.example/fleet/auth/callback']);
    // A first-party client keeps `admin` (the person's own grants are then the ceiling, A2); a third-party one loses it.
    assert.deepEqual(normalizeRequestedScopes('admin', client.firstParty === true), { ok: true, scope: 'admin', scopes: ['admin'] });
    assert.equal(normalizeRequestedScopes('admin', false).ok, false);
  });

  it('an upgrade keeps one client, and a restart re-registers a client that went missing', async () => {
    assert.equal((await call('PUT', '/api/v1/addons/fleet', { image: DIGEST2 })).status, 200);
    assert.equal(store.listClients().filter((c) => c.clientId.startsWith('addon-')).length, 1);
    await store.deleteClient('addon-fleet');
    assert.equal(store.getClient('addon-fleet'), undefined);
    await reconcileAddons(state);
    assert.equal(store.getClient('addon-fleet')?.firstParty, true);
  });

  it('removing the add-on deletes its client', async () => {
    assert.equal((await call('DELETE', '/api/v1/addons/fleet')).status, 200);
    assert.equal(store.getClient('addon-fleet'), undefined);
  });

  it('a client of that id not made by an install is never taken over', async () => {
    await store.upsertAdminClient({ clientId: 'addon-taken', clientName: 'by hand', redirectUris: ['https://elsewhere.example/cb'] });
    const put = await call('PUT', '/api/v1/addons/taken', { image: DIGEST });
    assert.equal(put.status, 409);
    assert.equal(put.body.error, 'addon_client_taken');
    const kept = store.getClient('addon-taken')!;
    assert.notEqual(kept.firstParty, true);
    assert.deepEqual(kept.redirectUris, ['https://elsewhere.example/cb']);
    assert.equal(host.specs.has('taken'), false);
  });

  it('a new install whose host refuses takes its client back', async () => {
    const ensure = host.ensure;
    host.ensure = async () => { throw new Error('no capacity'); };
    try {
      assert.equal((await call('PUT', '/api/v1/addons/broken', { image: DIGEST })).status, 502);
    } finally {
      host.ensure = ensure;
    }
    assert.equal(store.getClient('addon-broken'), undefined);
  });

  it('a factory with no public address sets no client and registers none', async () => {
    state.consoleBaseUrl = undefined;
    assert.equal((await call('PUT', '/api/v1/addons/other', { image: DIGEST })).status, 201);
    assert.equal(host.specs.get('other')!.env.ADDON_OAUTH_CLIENT_ID, undefined);
    assert.equal(store.getClient('addon-other'), undefined);
  });
});
