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
const EGRESS = 'egress-connectors-token';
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
  let state: FactoryState;

  before(async () => {
    process.env.FACTORY_CONNECTORS_ROOT = ROOT;
    tmp = mkdtempSync(join(tmpdir(), 'connectors-test-'));
    ledger = new MemoryLedger();
    const store = await SystemsStore.open(join(tmp, 'systems'), ledger);
    const policies = new PolicyStore();
    state = {
      agents: new Map([['owner-agent', { id: 'owner-agent', name: 'Owner Agent' }]]),
      registryDir: join(tmp, 'registry'),
      ledger,
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'viewer', token: VIEWER, roles: ['viewer'] },
        { name: 'gatekeeper-egress', token: EGRESS, roles: ['gatekeeper-egress'] },
      ]),
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('connectors-secret-token-key-123456789'),
      policies,
      spend: new SpendTracker(),
      approvals: new ApprovalStore(),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
      systems: store,
    } as unknown as FactoryState;
    policies.set('owner-agent', { routes: [] });
    server = createFactoryServer(state);
    port = await listen(server);
  });

  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(tmp, { recursive: true, force: true });
  });

  it('a fresh systems store is empty, listing connectors does not add systems, and search stays off', async () => {
    const listed = await call(port, '/api/v1/systems', 'GET', VIEWER);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.systems, []);
    const catalog = await call(port, '/api/v1/connectors', 'GET', VIEWER);
    assert.equal(catalog.status, 200);
    const ids = (catalog.body.connectors as Array<{ id: string }>).map((c) => c.id).sort();
    assert.deepEqual(ids, ['buzz', 'discord', 'gmail', 'hotmail', 'tavily-search']);
    assert.equal(ids.includes('slack'), false);
    const search = (catalog.body.connectors as Array<{ id: string; skill: { present: boolean } | null; systems: string[] }>).find((c) => c.id === 'tavily-search');
    assert.equal(search?.skill?.present, true);
    assert.deepEqual(search?.systems, ['tavily']);
    const gmail = (catalog.body.connectors as Array<{ id: string; skill: { present: boolean } | null; systems: string[] }>).find((c) => c.id === 'gmail');
    assert.equal(gmail?.skill?.present, true);
    assert.deepEqual([...(gmail?.systems ?? [])].sort(), ['google', 'google-calendar', 'google-gmail', 'google-oauth']);
    const again = await call(port, '/api/v1/systems', 'GET', VIEWER);
    assert.deepEqual(again.body.systems, []);
    const routes = await call(port, '/api/v1/gatekeeper-egress/routes', 'GET', EGRESS);
    assert.equal(routes.status, 200);
    assert.equal((routes.body.routes as Array<{ id: string }>).some((r) => r.id === 'tavily'), false);
    assert.equal((routes.body.platformCredentials as string[]).includes('TAVILY_API_KEY'), false);
    assert.equal((routes.body.routes as Array<{ id: string }>).some((r) => r.id === 'google-calendar'), false);
    const policy = await call(port, '/api/v1/agents/owner-agent/policy', 'GET', VIEWER);
    assert.equal(policy.status, 200);
    assert.equal((policy.body.routes as string[]).includes('tavily'), false);
    assert.equal((policy.body.routes as string[]).includes('google-calendar'), false);
    assert.equal((policy.body.routes as string[]).includes('google-gmail'), false);
  });

  it('adding gmail approves mail and calendar systems and grants no agent route', async () => {
    const before = await call(port, '/api/v1/agents/owner-agent/policy', 'GET', VIEWER);
    assert.equal((before.body.routes as string[]).includes('google-calendar'), false);
    assert.equal((before.body.routes as string[]).includes('google-gmail'), false);

    const added = await call(port, '/api/v1/connectors/gmail/add', 'POST', ADMIN, {});
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.deepEqual((added.body.added as string[]).sort(), ['google', 'google-calendar', 'google-gmail', 'google-oauth']);
    assert.equal(added.body.grantsAgentRoutes, false);
    const systems = await call(port, '/api/v1/systems', 'GET', VIEWER);
    const listed = systems.body.systems as Array<{
      id: string;
      upstream?: string;
      activeDefinition?: { scopes?: string[]; connection?: string; upstream?: string } | null;
    }>;
    const ids = listed.map((s) => s.id);
    assert.ok(ids.includes('google-gmail'));
    assert.ok(ids.includes('google-calendar'));
    const calendar = listed.find((s) => s.id === 'google-calendar');
    assert.equal(calendar?.upstream, 'https://www.googleapis.com/calendar/v3');
    assert.equal(calendar?.activeDefinition?.connection, 'google');
    assert.equal(calendar?.activeDefinition?.upstream, 'https://www.googleapis.com/calendar/v3');
    assert.deepEqual(calendar?.activeDefinition?.scopes, ['https://www.googleapis.com/auth/calendar.readonly']);

    const egress = await call(port, '/api/v1/gatekeeper-egress/routes', 'GET', EGRESS);
    assert.equal(egress.status, 200);
    const calendarRoute = (egress.body.routes as Array<{ id: string; upstream?: string; connection?: string }>).find((r) => r.id === 'google-calendar');
    assert.equal(calendarRoute?.upstream, 'https://www.googleapis.com/calendar/v3');
    assert.equal(calendarRoute?.connection, 'google');

    const ungranted = await call(port, '/api/v1/agents/owner-agent/policy', 'GET', VIEWER);
    assert.equal((ungranted.body.routes as string[]).includes('google-calendar'), false, 'adding the package does not grant calendar');
    assert.equal((ungranted.body.routes as string[]).includes('google-gmail'), false, 'adding the package does not grant mail');

    const granted = await call(port, '/api/v1/agents/owner-agent/policy', 'PUT', ADMIN, { routes: ['google-gmail', 'google-calendar'] });
    assert.equal(granted.status, 200, JSON.stringify(granted.body));
    assert.deepEqual((granted.body.routes as string[]).sort(), ['google-calendar', 'google-gmail']);
  });

  it('adding hotmail approves microsoft-graph', async () => {
    const added = await call(port, '/api/v1/connectors/hotmail/add', 'POST', ADMIN, {});
    assert.equal(added.status, 201);
    assert.ok((added.body.added as string[]).includes('microsoft-graph'));
  });

  it('adding tavily-search makes search available for an admin to grant, and grants no agent', async () => {
    const before = await call(port, '/api/v1/agents/owner-agent/policy', 'GET', VIEWER);
    assert.equal((before.body.routes as string[]).includes('tavily'), false);

    const added = await call(port, '/api/v1/connectors/tavily-search/add', 'POST', ADMIN, {});
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.deepEqual(added.body.added, ['tavily']);
    assert.equal(added.body.grantsAgentRoutes, false);
    assert.equal(added.body.skill?.id, 'tavily-search');

    const systems = await call(port, '/api/v1/systems', 'GET', VIEWER);
    const tavily = (systems.body.systems as Array<{ id: string; status?: string }>).find((s) => s.id === 'tavily');
    assert.ok(tavily, 'adding the package approves the tavily system');

    const routes = await call(port, '/api/v1/gatekeeper-egress/routes', 'GET', EGRESS);
    assert.equal(routes.status, 200);
    const route = (routes.body.routes as Array<{ id: string; upstream?: string; credential?: { secret?: string } }>).find((r) => r.id === 'tavily');
    assert.equal(route?.upstream, 'https://api.tavily.com');
    assert.equal(route?.credential?.secret, 'TAVILY_API_KEY');
    assert.ok((routes.body.platformCredentials as string[]).includes('TAVILY_API_KEY'));

    const ungranted = await call(port, '/api/v1/agents/owner-agent/policy', 'GET', VIEWER);
    assert.equal((ungranted.body.routes as string[]).includes('tavily'), false, 'adding the package does not grant the route');

    const granted = await call(port, '/api/v1/agents/owner-agent/policy', 'PUT', ADMIN, { routes: ['tavily'] });
    assert.equal(granted.status, 200, JSON.stringify(granted.body));
    assert.deepEqual(granted.body.routes, ['tavily']);
  });

  it('a viewer cannot add a connector', async () => {
    const denied = await call(port, '/api/v1/connectors/discord/add', 'POST', VIEWER, {});
    assert.equal(denied.status, 403);
  });

  it('the catalog on disk has no slack package', () => {
    assert.equal(loadConnectorCatalog(ROOT).some((c) => c.id === 'slack'), false);
  });
});
