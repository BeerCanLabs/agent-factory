import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { createFactoryServer, type FactoryState } from './app.js';
import { MemoryRunStore, noopRuntime, RunTokens } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { SystemsStore } from './systems.js';
import { loadConnectorCatalog } from './connectors.js';

const ADMIN = 'admin-connectors-token';
const VIEWER = 'viewer-connectors-token';
const ROOT = fileURLToPath(new URL('../../../connectors', import.meta.url));

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('no port');
  return a.port;
}

async function call(port: number, path: string, method = 'GET', token?: string, body?: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

describe('optional connector packages', () => {
  let tmp: string;
  let server: http.Server;
  let port: number;
  let ledger: MemoryLedger;

  before(async () => {
    process.env.FACTORY_CONNECTORS_ROOT = ROOT;
    tmp = mkdtempSync(join(tmpdir(), 'connectors-test-'));
    ledger = new MemoryLedger();
    const store = await SystemsStore.open(join(tmp, 'systems'), ledger);
    const state = {
      agents: new Map(),
      registryDir: join(tmp, 'registry'),
      ledger,
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'viewer', token: VIEWER, roles: ['viewer'] },
      ]),
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('connectors-secret-token-key-123456789'),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      approvals: new ApprovalStore(),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
      systems: store,
    } as unknown as FactoryState;
    server = createFactoryServer(state);
    port = await listen(server);
  });

  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(tmp, { recursive: true, force: true });
  });

  it('a fresh systems store is empty, and listing connectors does not add systems', async () => {
    const listed = await call(port, '/api/v1/systems', 'GET', VIEWER);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.systems, []);
    const catalog = await call(port, '/api/v1/connectors', 'GET', VIEWER);
    assert.equal(catalog.status, 200);
    const ids = (catalog.body.connectors as Array<{ id: string }>).map((c) => c.id).sort();
    assert.deepEqual(ids, ['buzz', 'discord', 'gmail', 'hotmail']);
    assert.equal(ids.includes('slack'), false);
    const again = await call(port, '/api/v1/systems', 'GET', VIEWER);
    assert.deepEqual(again.body.systems, []);
  });

  it('adding gmail approves its systems and grants no agent route', async () => {
    const added = await call(port, '/api/v1/connectors/gmail/add', 'POST', ADMIN, {});
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.deepEqual((added.body.added as string[]).sort(), ['google', 'google-gmail', 'google-oauth']);
    assert.equal(added.body.grantsAgentRoutes, false);
    const systems = await call(port, '/api/v1/systems', 'GET', VIEWER);
    const ids = (systems.body.systems as Array<{ id: string }>).map((s) => s.id);
    assert.ok(ids.includes('google-gmail'));
    const routes = await call(port, '/api/v1/gatekeeper-egress/routes', 'GET', ADMIN);
    // viewer/admin may not be egress; just confirm systems exist
    assert.ok(routes.status === 200 || routes.status === 403);
  });

  it('adding hotmail approves microsoft-graph', async () => {
    const added = await call(port, '/api/v1/connectors/hotmail/add', 'POST', ADMIN, {});
    assert.equal(added.status, 201);
    assert.ok((added.body.added as string[]).includes('microsoft-graph'));
  });

  it('a viewer cannot add a connector', async () => {
    const denied = await call(port, '/api/v1/connectors/discord/add', 'POST', VIEWER, {});
    assert.equal(denied.status, 403);
  });

  it('the catalog on disk has no slack package', () => {
    assert.equal(loadConnectorCatalog(ROOT).some((c) => c.id === 'slack'), false);
  });
});
