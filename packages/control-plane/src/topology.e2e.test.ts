// #638 (GAP-296 / TSK-377): GET /api/v1/topology for any signed-in session, and `placement` on agent records.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { DEFAULT_TOPOLOGY } from '@beercanlabs/factory-contract';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from './app.js';
import { topologyOf, topologyStateOf } from './topology.js';

const VIEWER = 'topology-viewer-token';

async function call(port: number, path: string, token?: string) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const agent = (id: string, state: string) => [id, { id, name: id, repo: `https://github.com/beercanlabs/SM-${id}`, state, category: 'agent' } as any] as const;

describe('topology and placement (#638)', { concurrency: false }, () => {
  let server: http.Server;
  let port = 0;

  before(async () => {
    const state = {
      agents: new Map([
        agent('higgins', 'SLEEPING'),
        agent('rosie', 'IDLE'),
        agent('donna', 'OUT_OF_BUDGET'),
        agent('geordi', 'ERROR'),
        agent('nick', 'BLOCKED_FOR_HUMAN'),
        agent('skippy', 'WORKING'),
        agent('finley', 'OUT_OF_BUDGET'),
      ]),
      ledger: new MemoryLedger(),
      policies: new PolicyStore(),
      approvals: new ApprovalStore(),
      runs: new MemoryRunStore(),
      runtime: noopRuntime(),
      runTokens: undefined,
      callbacks: {} as any,
      providers: [],
      spend: SpendTracker.fromLedger([], () => true),
      version: '0.1.0',
      auth: bearerAuth([{ name: 'viewer', token: VIEWER, roles: ['viewer'] }]),
    } as unknown as FactoryState;
    server = createFactoryServer(state);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no port');
    port = addr.port;
  });

  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('a signed-in viewer (not admin) reads the topology: buildings, six rules, two stations', async () => {
    const res = await call(port, '/api/v1/topology', VIEWER);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, DEFAULT_TOPOLOGY);
    assert.equal(Object.keys(res.body.stateRules).length, 6);
    assert.deepEqual(res.body.stations.map((s: { agentId: string }) => s.agentId).sort(), ['finley', 'skippy']);
  });

  it('a signed-out request is rejected like other first-party GETs', async () => {
    assert.equal((await call(port, '/api/v1/topology')).status, 401);
    assert.equal((await call(port, '/api/v1/agents')).status, 401);
  });

  it('agent records carry placement and keep their existing fields', async () => {
    const res = await call(port, '/api/v1/agents', VIEWER);
    assert.equal(res.status, 200);
    const byId = Object.fromEntries(res.body.map((a: { id: string }) => [a.id, a]));
    assert.equal(byId.higgins.state, 'SLEEPING');
    assert.equal(byId.higgins.name, 'higgins');
    assert.deepEqual(byId.higgins.placement, { state: 'sleeping', building: 'barracks', presence: 'bunk' });
    assert.equal(byId.rosie.placement.presence, 'roaming');
    assert.equal(byId.rosie.placement.building, 'barracks');
    assert.deepEqual(
      { b: byId.donna.placement.building, i: byId.donna.placement.indicator },
      { b: 'treasury', i: '$!' },
    );
    assert.deepEqual({ b: byId.geordi.placement.building, i: byId.geordi.placement.indicator }, { b: 'infirmary', i: 'ERR' });
    assert.equal(byId.nick.placement.state, 'hold');
    assert.equal(byId.nick.placement.building, 'factory');
  });

  it('Skippy working at his desk is stationary in The Factory with station metadata; Finley out of budget stays at the desk', async () => {
    const res = await call(port, '/api/v1/agents', VIEWER);
    const byId = Object.fromEntries(res.body.map((a: { id: string }) => [a.id, a]));
    assert.deepEqual(byId.skippy.placement, {
      state: 'working',
      building: 'factory',
      presence: 'stationary',
      station: { role: 'Factory Manager', desk: 'factory-desk' },
    });
    assert.equal(byId.finley.placement.building, 'treasury');
    assert.equal(byId.finley.placement.presence, 'stationary');
    assert.equal(byId.finley.placement.indicator, '$!');
  });

  it('maps registry and run states to the six topology states', () => {
    assert.equal(topologyStateOf('SLEEPING'), 'sleeping');
    assert.equal(topologyStateOf('PAUSED'), 'sleeping');
    assert.equal(topologyStateOf('IDLE'), 'idle');
    assert.equal(topologyStateOf('RUNNING'), 'working');
    assert.equal(topologyStateOf('SLEEPING', 'BLOCKED_BUDGET_EXCEEDED'), 'out_of_budget');
    assert.equal(topologyStateOf('RUNNING', 'BLOCKED_UNHEALTHY'), 'unhealthy');
    assert.equal(topologyStateOf('RUNNING', 'BLOCKED_FOR_HUMAN'), 'hold');
    assert.equal(topologyStateOf('ISOLATED'), 'unhealthy');
  });

  it('topologyOf() returns a fresh validated copy so caller mutations do not leak', () => {
    const first = topologyOf();
    assert.deepEqual(first, DEFAULT_TOPOLOGY);
    first.buildings.push({ id: 'factory', label: 'Tampered' });
    first.stations[0].role = 'Tampered Role';
    first.stateRules.sleeping.building = 'infirmary';

    const second = topologyOf();
    assert.deepEqual(second, DEFAULT_TOPOLOGY);
  });
});
