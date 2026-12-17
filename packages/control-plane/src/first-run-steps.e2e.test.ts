// E7-S3 (#1214): GET /api/v1/first-run/steps reads which first-run steps are done.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { createFactoryServer, type FactoryState } from './app.js';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { recordModelProbe } from './model-probe-state.js';
import { DEFAULT_SOUL, FACTORY_MANAGER_ID, modelRouteCause } from './factory-manager-admit.js';
import { firstRunSteps } from './first-run-steps.js';

const ADMIN = 'admin-first-run-token'; // secret-scan:allow (test fixture)
const VIEWER = 'viewer-first-run-token'; // secret-scan:allow (test fixture)
const MODEL = 'model-one.example.com';

function makeState(): FactoryState {
  return {
    agents: new Map(),
    ledger: new MemoryLedger(),
    auth: bearerAuth([
      { name: 'admin', token: ADMIN, roles: ['admin'] },
      { name: 'viewer', token: VIEWER, roles: ['viewer'] },
    ]),
    version: '0.1.0',
    providers: [envProvider({})],
    runtime: noopRuntime(),
    runs: new MemoryRunStore(),
    approvals: new ApprovalStore(),
    policies: new PolicyStore(),
    spend: new SpendTracker(),
    secretValues: new Set(),
    idleMs: 0,
    idleTimers: new Map(),
  } as unknown as FactoryState;
}

const grant = (subject: string, role: string) => ({ subject, role, state: 'active', scope: { kind: 'fleet' } });

const steps = (st: FactoryState) => firstRunSteps(st, FACTORY_MANAGER_ID, modelRouteCause(st) === undefined);

describe('E7-S3 (#1214): first-run steps', { concurrency: false }, () => {
  let state: FactoryState;
  let server: http.Server;
  let port: number;
  const get = async (token: string | null) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/first-run/steps`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  before(async () => {
    state = makeState();
    server = createFactoryServer(state);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as { port: number }).port;
  });
  after(() => {
    server.close();
  });

  it('a fresh factory: only "set a model" is next and no step is done', async () => {
    const res = await get(ADMIN);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.next, 'model');
    assert.equal(res.body.nextLabel, 'set a model');
    assert.ok(Object.values(res.body.steps).every((v) => v === false), JSON.stringify(res.body.steps));
  });

  it('a model probed OK and the Manager admitted: those two are done and "people and roles" is next', async () => {
    state.defaultModel = MODEL;
    recordModelProbe(state.policies, MODEL, { ok: true, code: 200 });
    state.agents.set(FACTORY_MANAGER_ID, { id: FACTORY_MANAGER_ID, state: 'PENDING_DEPLOY', category: 'user' } as never);
    const res = await get(ADMIN);
    assert.equal(res.status, 200);
    assert.equal(res.body.steps.model, true);
    assert.equal(res.body.steps.assistant, true);
    assert.equal(res.body.steps.people, false);
    assert.equal(res.body.next, 'people');
    assert.equal(res.body.nextLabel, 'people and roles');
  });

  it('a caller without the read privilege gets 403 and a ledger row', async () => {
    // A denial is ledgered when the grant or principal stores are in use; a minimal healthy principal store stands in.
    state.principals = { healthy: true, get: () => undefined, findByEmail: () => undefined, list: () => [] } as never;
    const before = state.ledger.query().length;
    const res = await get(VIEWER);
    delete state.principals;
    assert.equal(res.status, 403);
    const rows = state.ledger.query().slice(before).filter((e) => e.action === 'AUTHZ_DENIED' && e.privilege === 'policy.budget.read');
    assert.equal(rows.length, 1, 'one denial row is written');
    assert.equal(JSON.stringify(res.body).includes('steps'), false);
  });

  it('each flag is read from its own state', () => {
    const s = makeState();
    assert.equal(steps(s).steps.model, false);
    s.defaultModel = MODEL;
    assert.equal(steps(s).steps.model, false, 'not probed');
    recordModelProbe(s.policies, MODEL, { ok: false, code: 502 });
    assert.equal(steps(s).steps.model, false, 'probe failed');
    recordModelProbe(s.policies, MODEL, { ok: true, code: 200 });
    assert.equal(steps(s).steps.model, true);

    s.agents.set(FACTORY_MANAGER_ID, { id: FACTORY_MANAGER_ID, state: 'PENDING_BUDGET' } as never);
    assert.equal(steps(s).steps.assistant, false, 'held without a budget');
    s.agents.get(FACTORY_MANAGER_ID)!.state = 'PENDING_DEPLOY';
    assert.equal(steps(s).steps.assistant, true);
    s.agents.get(FACTORY_MANAGER_ID)!.state = 'RETIRED';
    assert.equal(steps(s).steps.assistant, false, 'a retired assistant is not admitted');
    s.agents.get(FACTORY_MANAGER_ID)!.state = 'PENDING_DEPLOY';

    s.grants = { list: () => [grant('user:a', 'admin')] } as never;
    assert.equal(steps(s).steps.people, false, 'an admin alone is not enough');
    s.grants = { list: () => [grant('user:a', 'admin'), grant('user:b', 'viewer')] } as never;
    assert.equal(steps(s).steps.people, true);
    s.grants = { list: () => { throw new Error('unhealthy'); } } as never;
    assert.equal(steps(s).steps.people, false, 'an unreadable store is not done');

    s.idpConfig = { configured: true } as never;
    assert.equal(steps(s).steps.sign_in, true);

    assert.equal(steps(s).steps.budget, false);
    s.policies.set('__global__', { routes: [], budgetUsd: { perDay: 5 } } as never);
    assert.equal(steps(s).steps.budget, true);

    s.agents.set('helper-one', { id: 'helper-one', state: 'SLEEPING', isBuiltin: true, category: 'builtin' } as never);
    assert.equal(steps(s).steps.agent, false, 'staff and the Manager do not count');
    s.agents.set('mine', { id: 'mine', state: 'SLEEPING', category: 'user' } as never);
    assert.equal(steps(s).steps.agent, true);
  });

  it('the soul names the status tool', () => {
    assert.ok(DEFAULT_SOUL.includes('get_first_run_steps'));
  });
});
