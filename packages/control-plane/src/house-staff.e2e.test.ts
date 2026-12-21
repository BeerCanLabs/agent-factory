import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { createFactoryServer, handoffRefusal, type FactoryState } from './app.js';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { SpendTracker, type CloudCostSource, type ComputeSource, type CostAllocation } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { houseStaffPrivileges, houseStaffMayCallRunOperation, HOUSE_STAFF_RUN_OPERATIONS, houseStaffIdsMatchPrivileges } from './house-staff.js';
import { CONTROL_PLANE_ROUTES } from './route-registry.js';
import type { AgentRecord } from '@beercanlabs/factory-registrar';

const KEY = 'house-staff-e2e-run-token-key-0123456789abcdef';
const ADMIN = 'admin-spend-e2e';
const VIEWER = 'viewer-spend-e2e';
const GATEKEEPER_EGRESS = 'gatekeeper-egress-spend-e2e';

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
  return { status: res.status, body: text ? JSON.parse(text) : null, text };
}

const agent = (id: string): AgentRecord => ({
  id,
  name: id,
  role: 'test',
  state: 'SLEEPING',
  provider: 'local',
  artifact: '',
  requires: [],
  ungated: [],
  gated: [],
  triggers: [{ type: 'http', path: '/run' }],
  memoryPrefix: id,
  dir: `/tmp/${id}`,
});

describe('X1207 (#1207): house staff have no per-agent budget and a fixed set of privileges', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  let state: FactoryState;
  const runTokens = new RunTokens(KEY);
  const BUILDER = 'agent:agent-builder';

  before(async () => {
    state = {
      agents: new Map<string, AgentRecord>(),
      ledger: new MemoryLedger(),
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'gatekeeper-egress', token: GATEKEEPER_EGRESS, roles: ['gatekeeper-egress'] },
        // A house-staff caller that was also given the admin role: the role must not widen its set.
        { name: BUILDER, token: 'builder-caller-token', roles: ['admin'] },
      ]),
      version: '0.1.0-test',
      providers: [],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens,
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      policies: new PolicyStore(undefined, { routes: ['models'] }),
      spend: new SpendTracker(),
      approvals: new ApprovalStore(),
      idleMs: 0,
      idleTimers: new Map(),
      secretValues: new Set<string>(),
      sharedRuntime: { repo: 'https://github.com/example/agent-factory', commit: 'd'.repeat(40), image: 'registry.example.com/factory-agent-runtime:test' },
    } as unknown as FactoryState;
    for (const id of ['agent-builder', 'skill-builder', 'donna']) state.agents.set(id, agent(id));
    // Even a tiny budget on a house-staff agent never holds or blocks it.
    state.policies.set('agent-builder', { routes: ['models'], budgetUsd: { perDay: 0.0001, perMonth: 0.0001 } });
    state.policies.set('donna', { routes: ['models'], budgetUsd: { perDay: 100, perMonth: 1000 } });
    cp = createFactoryServer(state);
    port = await listen(cp);
  });

  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
  });

  it('spend by a house-staff agent is recorded, never blocks it, and is a separate line inside the factory total', async () => {
    const run = state.runs.create({ agentId: 'agent-builder', state: 'WORKING', actor: 'test', trigger: 'test' });
    const don = state.runs.create({ agentId: 'donna', state: 'WORKING', actor: 'test', trigger: 'test' });
    for (const [id, runId] of [['agent-builder', run.runId], ['donna', don.runId]] as const) {
      const r = await call(port, '/api/v1/ledger', 'POST', GATEKEEPER_EGRESS, {
        agentId: id, runId, type: 'llm', actor: `run:${id}`, model: 'm', inputTokens: 1000, outputTokens: 100, costUsd: 0.5,
      });
      assert.ok(r.status < 300, r.text);
    }
    assert.equal(state.runs.get(run.runId)!.state, 'WORKING', 'not blocked for budget');
    assert.equal(handoffRefusal(state, state.agents.get('agent-builder')!), undefined, 'never refused for budget');
    const spend = await call(port, '/api/v1/spend', 'GET', ADMIN);
    assert.equal(spend.status, 200, spend.text);
    assert.equal(spend.body.houseStaffUsd.day, 0.5);
    assert.equal(spend.body.totalUsd.day, 1, 'house staff spend counts toward the factory-wide total');
    assert.equal(spend.body.agents['agent-builder'].day.usd, 0.5, 'the spend is in the report');
    const metrics = await call(port, '/api/v1/metrics', 'GET', ADMIN);
    assert.equal(metrics.body.spendUsd.day, 1);
    assert.equal(metrics.body.spendUsd.limit, 100, 'the factory-wide budget total excludes house staff');
  });

  it('a call outside the declared set is 403 and ledgered, even for a caller holding the admin role', async () => {
    assert.equal(houseStaffPrivileges('agent-builder').includes('spend.read' as never), false);
    assert.equal(houseStaffPrivileges('finley').includes('spend.read'), true);
    assert.equal(houseStaffPrivileges('finley').includes('policy.budget.read'), true);
    assert.equal(houseStaffPrivileges('finley').includes('spend.budget.set'), false);
    assert.equal(houseStaffPrivileges('finley').includes('policy.budget.set'), false);
    assert.equal(houseStaffPrivileges('finley').includes('models.manage' as never), false);
    const r = await call(port, '/api/v1/spend', 'GET', 'builder-caller-token');
    assert.equal(r.status, 403, r.text);
    assert.equal(r.body.error, 'outside_house_staff_job');
    assert.match(r.body.message, /No budget applies/);
    const row = state.ledger.query().find((e) => e.action === 'AUTHZ_DENIED' && e.agentId === 'agent-builder' && e.privilege === 'spend.read');
    assert.ok(row, 'a ledger row names the refusal');
    // The same call with the same role from an ordinary caller is allowed.
    assert.equal((await call(port, '/api/v1/spend', 'GET', ADMIN)).status, 200);
  });

  it('a role, group or skill grant does not widen a house-staff set; the set is the code-declared one', async () => {
    // A caller that holds the admin role, and also a role added after the fact, is still held to the declared set.
    state.auth = bearerAuth([
      { name: 'admin', token: ADMIN, roles: ['admin'] },
      { name: 'gatekeeper-egress', token: GATEKEEPER_EGRESS, roles: ['gatekeeper-egress'] },
      { name: BUILDER, token: 'builder-caller-token', roles: ['admin'] },
      { name: BUILDER, token: 'builder-widened-token', roles: ['admin', 'gatekeeper-egress'] },
    ]);
    for (const token of ['builder-caller-token', 'builder-widened-token']) {
      for (const path of ['/api/v1/spend', '/api/v1/ledger', '/api/v1/metrics']) {
        const r = await call(port, path, 'GET', token);
        assert.equal(r.status, 403, `${token} ${path}: ${r.text}`);
        assert.equal(r.body.error, 'outside_house_staff_job', `${token} ${path}`);
      }
    }
    const denied = state.ledger.query().filter((e) => e.action === 'AUTHZ_DENIED' && e.agentId === 'agent-builder');
    assert.ok(denied.length >= 6);
  });

  it('an agent without skills.register in its set cannot reach skills.register through a verified human requester', async () => {
    const run = state.runs.create({ agentId: 'agent-builder', state: 'WORKING', actor: 'admin', trigger: 'http' });
    const token = await runTokens.mint({ runId: run.runId, agentId: 'agent-builder' });
    const r = await call(port, '/api/v1/registry/skills', 'POST', token, {});
    assert.equal(r.status, 403, r.text);
    assert.equal(r.body.error, 'outside_house_staff_job');
    assert.ok(state.ledger.query().some((e) => e.action === 'AUTHZ_DENIED' && e.agentId === 'agent-builder' && e.privilege === 'skills.register'));
    // An agent whose declared set holds skills.register still reaches the human-requester check.
    const sb = state.runs.create({ agentId: 'skill-builder', state: 'WORKING', actor: 'admin', trigger: 'http' });
    const sbToken = await runTokens.mint({ runId: sb.runId, agentId: 'skill-builder' });
    const ok = await call(port, '/api/v1/registry/skills', 'POST', sbToken, {});
    assert.notEqual(ok.body?.error, 'outside_house_staff_job', ok.text);
  });

  it('the agent detail shows the fixed privilege set and that no budget applies', async () => {
    const list = await call(port, '/api/v1/agents', 'GET', ADMIN);
    const a = (list.body as Array<Record<string, unknown>>).find((x) => x.id === 'agent-builder')!;
    assert.equal(a.houseStaff, true);
    assert.equal(a.budgetExempt, true);
    assert.equal(a.budgetUsd, undefined);
    assert.deepEqual(a.houseStaffPrivileges, [...houseStaffPrivileges('agent-builder')]);
    assert.match(String(a.houseStaffNote), /No budget applies/);
    assert.equal((a.budget as { standing: string }).standing, 'exempt');
    const d = (list.body as Array<Record<string, unknown>>).find((x) => x.id === 'donna')!;
    assert.equal(d.houseStaff, undefined);
  });

  it('every run-token route is refused with 403 and a ledger row for a house-staff run unless its job declares it', async () => {
    const routes = CONTROL_PLANE_ROUTES.filter((r) => r.exception === 'run-token');
    assert.ok(routes.length > 20, 'the registry lists the run-scoped routes');
    for (const id of Object.keys(HOUSE_STAFF_RUN_OPERATIONS)) {
      for (const op of HOUSE_STAFF_RUN_OPERATIONS[id]) assert.ok(routes.some((r) => r.operationId === op), `${id} declares unknown operation ${op}`);
    }
    const run = state.runs.create({ agentId: 'agent-builder', state: 'WORKING', actor: 'admin', trigger: 'http' });
    const token = await runTokens.mint({ runId: run.runId, agentId: 'agent-builder' });
    let refused = 0;
    for (const r of routes) {
      const p = r.pattern.replace(/:[A-Za-z0-9_]+/g, (m) => (m === ':id' && r.pattern.startsWith('/api/v1/runs/') ? run.runId : 'x'));
      const before = state.ledger.query().filter((e) => e.action === 'AUTHZ_DENIED' && e.reason === `outside_house_staff_job_${r.operationId}`).length;
      const res = await call(port, p, r.method, token, r.method === 'GET' ? undefined : {});
      if (houseStaffMayCallRunOperation('agent-builder', r.operationId)) {
        assert.notEqual(res.body?.error, 'outside_house_staff_job', `${r.method} ${p} is in the declared job`);
        continue;
      }
      refused++;
      assert.equal(res.status, 403, `${r.method} ${p}: ${res.text}`);
      assert.equal(res.body.error, 'outside_house_staff_job', `${r.method} ${p}`);
      const after = state.ledger.query().filter((e) => e.action === 'AUTHZ_DENIED' && e.reason === `outside_house_staff_job_${r.operationId}`).length;
      assert.equal(after, before + 1, `${r.operationId} left a ledger row`);
    }
    assert.ok(refused > 10);
    // A non-house agent's run token is untouched by the gate.
    const don = state.runs.create({ agentId: 'donna', state: 'WORKING', actor: 'admin', trigger: 'http' });
    const donToken = await runTokens.mint({ runId: don.runId, agentId: 'donna' });
    const ok = await call(port, `/api/v1/runs/${don.runId}/approved-models`, 'GET', donToken);
    assert.equal(ok.status, 200, ok.text);
  });
});

describe('GAP-395: a house-staff Factory Manager with kind personal and no budget can wake and take a console turn', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  let state: FactoryState;
  const MANAGER = ['factory', 'manager'].join('-');

  before(async () => {
    state = {
      agents: new Map<string, AgentRecord>(),
      ledger: new MemoryLedger(),
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'gatekeeper-egress', token: GATEKEEPER_EGRESS, roles: ['gatekeeper-egress'] },
      ]),
      version: '0.1.0-test',
      providers: [],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens(KEY),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      approvals: new ApprovalStore(),
      idleMs: 0,
      idleTimers: new Map(),
      secretValues: new Set<string>(),
    } as unknown as FactoryState;
    state.agents.set(MANAGER, {
      ...agent(MANAGER),
      name: 'Factory Manager',
      role: 'House staff',
      kind: 'personal',
      category: 'user',
      warmDownSeconds: 300,
    });
    state.agents.set('dale-personal', {
      ...agent('dale-personal'),
      name: 'Dale Personal',
      kind: 'personal',
      category: 'user',
    });
    // House staff carry no budget. The ordinary personal agent is the M5(8) $0 ceiling control.
    state.policies.set(MANAGER, { routes: ['models'] });
    cp = createFactoryServer(state);
    port = await listen(cp);
  });

  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
  });

  it('the Registrar house-staff ids match the declared privilege map', () => {
    assert.equal(houseStaffIdsMatchPrivileges(), true);
  });

  it('wake, conversation and conversation-requests succeed, and the egress run context carries no budget', async () => {
    const listed = await call(port, '/api/v1/agents', 'GET', ADMIN);
    assert.equal(listed.status, 200, listed.text);
    const manager = (listed.body as Array<Record<string, unknown>>).find((a) => a.id === MANAGER)!;
    assert.equal(manager.kind, 'personal');
    assert.equal(manager.houseStaff, true);
    assert.equal(manager.budgetExempt, true);
    assert.equal(manager.budgetUsd, undefined);
    assert.equal((manager.budget as { standing: string }).standing, 'exempt');
    assert.equal(handoffRefusal(state, state.agents.get(MANAGER)!), undefined);

    const wake = await call(port, `/api/v1/agents/${MANAGER}/wake`, 'POST', ADMIN, {});
    assert.equal(wake.status, 202, wake.text);
    const runId = (wake.body as { runId?: string }).runId;
    assert.ok(runId, 'wake started a run');

    const turn = await call(port, `/api/v1/agents/${MANAGER}/conversation`, 'POST', ADMIN, { content: 'hello' });
    assert.equal(turn.status, 202, turn.text);
    assert.equal((turn.body as { error?: string }).error, undefined);

    const request = await call(port, `/api/v1/agents/${MANAGER}/conversation-requests`, 'POST', ADMIN, { op: 'list' });
    assert.equal(request.status, 202, request.text);

    const ctx = await call(port, `/api/v1/gatekeeper-egress/runs/${runId}`, 'GET', GATEKEEPER_EGRESS);
    assert.equal(ctx.status, 200, ctx.text);
    assert.equal((ctx.body as { policy?: { budgetUsd?: unknown } }).policy?.budgetUsd, undefined, 'egress sees no per-agent budget');
    assert.equal(state.ledger.query({ agent: MANAGER }).some((e) => e.action === 'WAKE_REFUSED_BUDGET_EXCEEDED'), false);

    const ordinary = await call(port, '/api/v1/agents/dale-personal/wake', 'POST', ADMIN, {});
    assert.equal(ordinary.status, 402, ordinary.text);
    assert.deepEqual(ordinary.body, { error: 'budget_exceeded', window: 'perDay' });
  });
});

describe('GAP-400: a Factory Manager run can read first-run steps and use its delegated setup actions', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  let state: FactoryState;
  const runTokens = new RunTokens(KEY);
  const MANAGER = ['factory', 'manager'].join('-');

  before(async () => {
    state = {
      agents: new Map<string, AgentRecord>(),
      ledger: new MemoryLedger(),
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'gatekeeper-egress', token: GATEKEEPER_EGRESS, roles: ['gatekeeper-egress'] },
      ]),
      version: '0.1.0-test',
      providers: [],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens,
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      approvals: new ApprovalStore(),
      idleMs: 0,
      idleTimers: new Map(),
      secretValues: new Set<string>(),
    } as unknown as FactoryState;
    state.agents.set(MANAGER, { ...agent(MANAGER), name: 'Factory Manager', role: 'House staff', kind: 'personal', category: 'user' });
    state.agents.set('agent-builder', { ...agent('agent-builder'), name: 'Agent Builder', role: 'House staff' });
    // House staff carry no budget. The Manager is delegated factory.setup; the builder is not.
    state.policies.set(MANAGER, { routes: ['models'], delegatedOps: ['factory.setup'] });
    state.policies.set('agent-builder', { routes: ['models'], delegatedOps: ['agents.build'] });
    cp = createFactoryServer(state);
    port = await listen(cp);
  });

  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
  });

  const openRun = async (agentId: string) => {
    const run = state.runs.create({
      agentId,
      state: 'WORKING',
      actor: 'token:admin',
      caller: { actor: 'token:admin', roles: ['admin'], provider: 'token' },
      trigger: 'api',
    } as never);
    return { runId: run.runId, token: await runTokens.mint({ runId: run.runId, agentId }) };
  };

  it('the Manager run reads first-run steps and can call a delegated setup action; another house-staff run is still refused', async () => {
    const adminSteps = await call(port, '/api/v1/first-run/steps', 'GET', ADMIN);
    assert.equal(adminSteps.status, 200, adminSteps.text);
    assert.ok(adminSteps.body.steps, adminSteps.text);

    const manager = await openRun(MANAGER);
    const status = await call(port, `/api/v1/runs/${manager.runId}/setup-action`, 'POST', manager.token, { op: 'get_first_run_steps' });
    assert.equal(status.status, 200, status.text);
    assert.deepEqual(status.body.steps, adminSteps.body.steps);
    assert.equal(status.body.next, adminSteps.body.next);
    assert.notEqual(status.body.error, 'outside_house_staff_job');

    const setup = await call(port, `/api/v1/runs/${manager.runId}/setup-action`, 'POST', manager.token, { op: 'probe_model', body: { model: 'no-such-model' } });
    assert.notEqual(setup.body?.error, 'outside_house_staff_job', setup.text);
    assert.notEqual(setup.status, 403, setup.text);

    const builder = await openRun('agent-builder');
    const denied = await call(port, `/api/v1/runs/${builder.runId}/setup-action`, 'POST', builder.token, { op: 'get_first_run_steps' });
    assert.equal(denied.status, 403, denied.text);
    assert.equal(denied.body.error, 'outside_house_staff_job');
    assert.equal(denied.body.operation, 'run_setup_action');
    assert.ok(state.ledger.query().some((e) => e.action === 'AUTHZ_DENIED' && e.agentId === 'agent-builder' && e.reason === 'outside_house_staff_job_run_setup_action'));

    const outside = await call(port, `/api/v1/runs/${manager.runId}/builder`, 'POST', manager.token, { op: 'catalog' });
    assert.equal(outside.status, 403, outside.text);
    assert.equal(outside.body.error, 'outside_house_staff_job');
    assert.equal(outside.body.operation, 'run_agent_builder');
  });

  it('GAP-409: a Chuck Finley run can use the budget, role, and grant setup actions; models stay with the Manager', async () => {
    state.agents.set('finley', { ...agent('finley'), name: 'Chuck Finley', role: 'House staff', kind: 'personal', category: 'user' });
    state.policies.set('finley', { routes: ['models'], delegatedOps: ['factory.setup'] });
    assert.equal(houseStaffMayCallRunOperation('finley', 'run_setup_action'), true);
    assert.equal(houseStaffMayCallRunOperation('finley', 'run_handback_conversation'), true);
    assert.equal(houseStaffPrivileges('finley').includes('spend.budget.set'), false);

    const chuck = await openRun('finley');
    const budget = await call(port, `/api/v1/runs/${chuck.runId}/setup-action`, 'POST', chuck.token, { op: 'set_spend_budgets', body: { totalMonthUsd: 5 } });
    assert.notEqual(budget.body?.error, 'outside_house_staff_job', budget.text);
    assert.notEqual(budget.body?.error, 'unknown_op', budget.text);

    const grant = await call(port, `/api/v1/runs/${chuck.runId}/setup-action`, 'POST', chuck.token, { op: 'create_grant', body: { subject: 'user:pat', role: 'viewer', scope: { kind: 'fleet' } } });
    assert.notEqual(grant.body?.error, 'outside_house_staff_job', grant.text);
    assert.notEqual(grant.body?.error, 'unknown_op', grant.text);

    const role = await call(port, `/api/v1/runs/${chuck.runId}/setup-action`, 'POST', chuck.token, { op: 'assign_agent_role', params: { id: 'donna', provider: 'console', subject: 'pat' }, body: { role: 'member' } });
    assert.notEqual(role.body?.error, 'outside_house_staff_job', role.text);
    assert.notEqual(role.body?.error, 'unknown_op', role.text);

    const models = await call(port, `/api/v1/runs/${chuck.runId}/setup-action`, 'POST', chuck.token, { op: 'admit_catalog_model', body: { name: 'no-such-model' } });
    assert.equal(models.status, 400, models.text);
    assert.equal(models.body.error, 'unknown_op');

    const budgets = await call(port, `/api/v1/runs/${chuck.runId}/setup-action`, 'POST', chuck.token, { op: 'get_spend_budgets' });
    assert.notEqual(budgets.body?.error, 'unknown_op', budgets.text);
    assert.notEqual(budgets.status, 202, budgets.text);
  });
});
