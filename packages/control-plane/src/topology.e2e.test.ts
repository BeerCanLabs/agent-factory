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
import { agentBudgetStanding, createFactoryServer, type FactoryState } from './app.js';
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
  let state: FactoryState;

  before(async () => {
    state = {
      agents: new Map([
        agent('higgins', 'SLEEPING'),
        agent('rosie', 'IDLE'),
        agent('donna', 'ERROR'),
        agent('geordi', 'ERROR'),
        agent('nick', 'BLOCKED_FOR_HUMAN'),
        agent('skippy', 'WORKING'),
        agent('finley', 'SLEEPING'),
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
    // Out of budget is computed, never stored: Donna (stored ERROR) and Finley (stored SLEEPING) have used up their caps.
    state.policies.set('donna', { routes: [], budgetUsd: { perMonth: 30 } });
    state.spend.add('donna', 'prior-run', 31, new Date().toISOString());
    state.policies.set('finley', { routes: [], budgetUsd: { perDay: 1, perMonth: 50 } });
    state.spend.add('finley', 'prior-run', 2, new Date().toISOString());
    state.policies.set('geordi', { routes: [], budgetUsd: { perMonth: 30 } });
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

  it('Skippy working at his desk is stationary in The Factory with station metadata; Finley stays at the treasury desk', async () => {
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
    // House staff carry no per-agent budget, so Chuck is not shown out of budget.
    assert.equal(byId.finley.placement.indicator, undefined);
  });

  it('agent records carry a computed budget standing: the used-up window, its spend and its limit', async () => {
    const res = await call(port, '/api/v1/agents', VIEWER);
    const byId = Object.fromEntries(res.body.map((a: { id: string }) => [a.id, a]));
    assert.deepEqual(byId.donna.budget, { standing: 'exhausted', window: 'perMonth', spentUsd: 31, limitUsd: 30 });
    assert.deepEqual(byId.finley.budget, { standing: 'exempt', window: null, spentUsd: 2, limitUsd: null });
    assert.deepEqual(byId.geordi.budget, { standing: 'ok', window: null, spentUsd: 0, limitUsd: 30 });
    assert.deepEqual(byId.higgins.budget, { standing: 'ok', window: null, spentUsd: 0, limitUsd: null });
    assert.equal(byId.donna.state, 'ERROR', 'the stored state is left alone; no new state is stored');
  });

  it('an exhausted budget outranks ERROR: Donna stands at the Treasury, Geordi (ERROR, in budget) at the Infirmary', async () => {
    const res = await call(port, '/api/v1/agents', VIEWER);
    const byId = Object.fromEntries(res.body.map((a: { id: string }) => [a.id, a]));
    assert.deepEqual(byId.donna.placement, { state: 'out_of_budget', building: 'treasury', presence: 'roaming', indicator: '$!' });
    assert.equal(byId.geordi.placement.state, 'unhealthy');
  });

  it('a built-in factory actor is exempt from budget', () => {
    const standing = agentBudgetStanding(state, { id: 'factory-manager', name: 'Factory Manager', isBuiltin: true, state: 'SLEEPING' } as any);
    assert.deepEqual(standing, { standing: 'exempt', window: null, spentUsd: 0, limitUsd: null });
  });

  it('a live run stopped for budget reports the blocked window', () => {
    const standing = agentBudgetStanding(state, state.agents.get('geordi')!, { state: 'BLOCKED_BUDGET_EXCEEDED' });
    assert.equal(standing.standing, 'exhausted');
    assert.equal(standing.window, 'blocked');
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
    assert.equal(topologyStateOf('ERROR', undefined, true), 'out_of_budget');
    assert.equal(topologyStateOf('RUNNING', 'BLOCKED_FOR_HUMAN', true), 'out_of_budget');
    assert.equal(topologyStateOf('SLEEPING', undefined, false), 'sleeping');
  });

  it('raising the budget clears it on the next read, with nothing stored to reset', async () => {
    state.policies.set('donna', { routes: [], budgetUsd: { perMonth: 100 } });
    const res = await call(port, '/api/v1/agents', VIEWER);
    const donna = res.body.find((a: { id: string }) => a.id === 'donna');
    assert.equal(donna.budget.standing, 'ok');
    assert.equal(donna.placement.building, 'infirmary', 'back to what her stored ERROR says');
    state.policies.set('donna', { routes: [], budgetUsd: { perMonth: 30 } });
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
