import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { createFactoryServer, type FactoryState } from './app.js';
import { ModelStore } from './models.js';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { Keymaster } from '@beercanlabs/factory-keymaster';

const ADMIN = 'admin-e2e-token';
const OPERATOR = 'operator-e2e-token';

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('no port');
  return a.port;
}

async function http_(port: number, path: string, method = 'GET', token?: string, body?: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

describe('KPF 1: Agent Registry & Lifecycle E2E', { concurrency: false }, () => {
  let cp: http.Server;
  let cpPort = 0;
  let regDir: string;
  let state: FactoryState;

  before(async () => {
    regDir = mkdtempSync(join(tmpdir(), 'cp-registry-test-'));
    const ledger = new MemoryLedger();
    const runtime = noopRuntime();
    const approvals = new ApprovalStore();
    const keymaster = new Keymaster(approvals, ledger, {
      resolveSecret: async (name) => `secret-val-for-${name}`,
    });

    state = {
      agents: new Map(),
      registryDir: regDir,
      ledger,
      auth: bearerAuth([{ name: 'admin', token: ADMIN, roles: ['admin'] }, { name: 'operator', token: OPERATOR, roles: ['operator'] }]),
      defaultModel: 'test-model',
      version: '0.1.0',
      providers: [envProvider({})],
      runtime,
      runs: new MemoryRunStore(),
      approvals,
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      keymaster,
      // Registration pins the repo's default-branch HEAD (§6.8 L3); never reach the network from a test.
      resolveCommit: async () => '0'.repeat(40),
    };

    cp = createFactoryServer(state);
    cpPort = await listen(cp);
  });

  after(() => {
    cp.close();
    rmSync(regDir, { recursive: true, force: true });
  });

  it('executes full agent lifecycle: register -> pending_budget -> budget -> pending_deploy -> retire -> reinstate -> purge', async () => {
    // 1. Register new agent
    const regRes = await http_(cpPort, '/api/v1/registry/agents', 'POST', ADMIN, {
      id: 'sm-builder-test',
      memory: { archetype: 'purpose-built' },
      name: 'Builder Test Agent',
      role: 'Test Assistant',
      repo: 'https://github.com/beercanlabs/SM-builder-test',
      secrets: ['OPENAI_API_KEY'],
    });
    assert.equal(regRes.status, 201);
    assert.equal(regRes.body.id, 'sm-builder-test');
    assert.equal(regRes.body.state, 'PENDING_BUDGET');

    // 2. Query state via GET /api/v1/registry/agents/:id
    const getRes = await http_(cpPort, '/api/v1/registry/agents/sm-builder-test', 'GET', ADMIN);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.body.id, 'sm-builder-test');
    assert.equal(getRes.body.state, 'PENDING_BUDGET');

    // 3. Assign budget via PUT /api/v1/registry/agents/:id/budget -> transitions to PENDING_DEPLOY
    const budgetRes = await http_(cpPort, '/api/v1/registry/agents/sm-builder-test/budget', 'PUT', ADMIN, {
      routes: ['openai'],
      budgetUsd: { perDay: 15.0 },
    });
    assert.equal(budgetRes.status, 200);
    assert.equal(budgetRes.body.state, 'PENDING_DEPLOY');

    // Verify state updated
    const afterBudget = await http_(cpPort, '/api/v1/registry/agents/sm-builder-test', 'GET', ADMIN);
    assert.equal(afterBudget.body.state, 'PENDING_DEPLOY');

    // 4. Manually set to SLEEPING to test retirement lifecycle (as deployment requires cloud provider)
    state.agents.get('sm-builder-test')!.state = 'SLEEPING';

    // 5. Soft-Retire -> transitions to RETIRED_PENDING_PURGE with scream-test timestamps
    const retireRes = await http_(cpPort, '/api/v1/registry/agents/sm-builder-test/retire', 'POST', ADMIN);
    assert.equal(retireRes.status, 200);
    assert.equal(retireRes.body.state, 'RETIRED_PENDING_PURGE');
    assert.ok(retireRes.body.retiredAt);
    assert.ok(retireRes.body.purgeDueAt);

    // 6. Reinstate -> cancels scream test, restores to SLEEPING
    const reinstateRes = await http_(cpPort, '/api/v1/registry/agents/sm-builder-test/reinstate', 'POST', ADMIN);
    assert.equal(reinstateRes.status, 200);
    assert.equal(reinstateRes.body.state, 'SLEEPING');
    assert.equal(reinstateRes.body.retiredAt, undefined);
    assert.equal(reinstateRes.body.purgeDueAt, undefined);

    // 7. Retire again and Purge -> permanently deletes agent
    await http_(cpPort, '/api/v1/registry/agents/sm-builder-test/retire', 'POST', ADMIN);
    const purgeRes = await http_(cpPort, '/api/v1/registry/agents/sm-builder-test/purge', 'POST', ADMIN);
    assert.equal(purgeRes.status, 200);
    assert.equal(purgeRes.body.ok, true);
    assert.equal(purgeRes.body.id, 'sm-builder-test');

    // 8. Confirm 404 after purge
    const afterPurge = await http_(cpPort, '/api/v1/registry/agents/sm-builder-test', 'GET', ADMIN);
    assert.equal(afterPurge.status, 404);

    // 9. Verify immutable ledger recorded all lifecycle transitions
    const ledgerEvents = state.ledger.query().filter((e) => e.agentId === 'sm-builder-test');
    const actions = ledgerEvents.map((e) => (e as { action?: string }).action);
    assert.ok(actions.includes('AGENT_REGISTERED'));
    assert.ok(actions.includes('BUDGET_APPROVED'));
    assert.ok(actions.includes('AGENT_RETIRED_PENDING_PURGE'));
    assert.ok(actions.includes('AGENT_REINSTATED'));
    assert.ok(actions.includes('AGENT_PURGED'));
  });

  it('an agent\'s models are set only in its policy; the old approve and hot-swap endpoints are refused (GAP-062)', async () => {
    // 1. Register an agent that declares a preferred model and no approved list (archie's case)
    const regRes = await http_(cpPort, '/api/v1/registry/agents', 'POST', ADMIN, {
      id: 'sm-model-test',
      name: 'Model Test Agent',
      model: 'claude-3-5-sonnet',
      requestedModels: ['claude-3-5-sonnet', 'gemini-2.0-flash'],
    });
    assert.equal(regRes.status, 201);
    assert.equal(regRes.body.model, 'claude-3-5-sonnet');
    assert.deepEqual(regRes.body.requestedModels, ['claude-3-5-sonnet', 'gemini-2.0-flash']);
    // E7 deny-by-default: registration grants no egress, whatever the cartridge requests
    assert.deepEqual(state.policies.get('sm-model-test').routes, []);
    assert.equal(state.policies.get('sm-model-test').models, undefined);

    // 2. The policy grants one model: the one place models are chosen
    const granted = await http_(cpPort, '/api/v1/agents/sm-model-test/policy', 'PUT', ADMIN, { routes: [], models: ['claude-3-5-sonnet'] });
    assert.equal(granted.status, 200);
    assert.deepEqual(state.policies.get('sm-model-test').models, ['claude-3-5-sonnet']);

    // 3. Hot-swapping outside the policy is refused and changes nothing
    for (const method of ['POST', 'PUT'] as const) {
      const outside = await http_(cpPort, '/api/v1/registry/agents/sm-model-test/model', method, ADMIN, { model: 'gemini-2.0-flash' });
      assert.equal(outside.status, 410);
      assert.equal(outside.body.error, 'models_set_in_policy');
    }
    // ...and so is "switching" to a model the policy already grants: there is no second picker
    const within = await http_(cpPort, '/api/v1/registry/agents/sm-model-test/model', 'POST', ADMIN, { model: 'claude-3-5-sonnet' });
    assert.equal(within.status, 410);

    // 4. Approving a model outside the policy is refused; the policy is untouched
    const approve = await http_(cpPort, '/api/v1/registry/agents/sm-model-test/models/approve', 'POST', ADMIN, { model: 'gemini-2.0-flash' });
    assert.equal(approve.status, 410);
    assert.match(approve.body.message, /PUT \/api\/v1\/agents\/sm-model-test\/policy/);
    assert.deepEqual(state.policies.get('sm-model-test').models, ['claude-3-5-sonnet']);

    // 5. The declared preferred model is the agent's own and is not rewritten
    const after = await http_(cpPort, '/api/v1/registry/agents/sm-model-test', 'GET', ADMIN);
    assert.equal(after.body.model, 'claude-3-5-sonnet');

    // 6. Changing granted models goes through the policy, and that is ledgered
    const regrant = await http_(cpPort, '/api/v1/agents/sm-model-test/policy', 'PUT', ADMIN, { routes: [], models: ['claude-3-5-sonnet', 'gemini-2.0-flash'] });
    assert.equal(regrant.status, 200);
    assert.deepEqual(state.policies.get('sm-model-test').models, ['claude-3-5-sonnet', 'gemini-2.0-flash']);
    const actions = state.ledger.query().filter((e) => e.agentId === 'sm-model-test').map((e) => (e as { action?: string }).action);
    assert.equal(actions.filter((a) => a === 'POLICY_UPDATED').length, 2);
    assert.ok(!actions.includes('MODEL_APPROVED'));
    assert.ok(!actions.includes('MODEL_SWITCHED'));
  });

  it('only an admin reaches the retired model endpoints', async () => {
    const res = await http_(cpPort, '/api/v1/registry/agents/sm-model-test/models/approve', 'POST', OPERATOR, { model: 'x' });
    assert.equal(res.status, 403);
  });

  it('M2: with no default model set, registering an agent that names no model is refused and records no agent', async () => {
    const register = (id: string, over: Record<string, unknown> = {}) =>
      http_(cpPort, '/api/v1/registry/agents', 'POST', ADMIN, { id, memory: { archetype: 'purpose-built' }, name: id, repo: `https://github.com/beercanlabs/SM-${id}`, ...over });
    const configured = state.defaultModel;
    state.defaultModel = undefined;
    try {
      const refused = await register('no-model');
      assert.deepEqual([refused.status, refused.body.error], [409, 'no_default_model'], JSON.stringify(refused.body));
      assert.match(refused.body.message, /default model/);
      assert.equal(state.agents.has('no-model'), false);
      assert.ok(state.ledger.query().some((e) => e.agentId === 'no-model' && e.action === 'AGENT_REGISTRATION_REFUSED:no_default_model'));
      assert.equal((await register('no-model', { model: '' })).status, 409, 'an empty name is no name');
      const named = await register('named-model', { model: 'a-named-model' });
      assert.deepEqual([named.status, state.agents.get('named-model')?.model], [201, 'a-named-model'], JSON.stringify(named.body));
      // The default an admin set in the catalog counts, whatever the start-up setting was.
      const store = state.modelStore;
      state.modelStore = new ModelStore(join(regDir, 'catalog', 'catalog.json'), { 'set-by-admin': { provider: 'openai', id: 'x', price: { inputPerMTok: 1, outputPerMTok: 1 } } }, 'set-by-admin');
      try {
        assert.equal((await register('no-model')).status, 201);
        assert.deepEqual(state.agents.get('no-model')?.approvedModels, ['set-by-admin']);
      } finally {
        state.modelStore = store;
      }
    } finally {
      state.defaultModel = configured;
    }
  });

  it('re-registering an agent keeps the policy its owner set; only a first registration gets the default (GAP-048)', async () => {
    const reg = () => http_(cpPort, '/api/v1/registry/agents', 'POST', ADMIN, { memory: { archetype: 'personal-assistant' }, id: 'sm-rereg-test', name: 'Re-register', repo: 'https://github.com/beercanlabs/SM-rereg-test' });
    state.policies.set('__global__', { routes: ['default-route'], budgetUsd: { perDay: 1 } });
    try {
      const first = await reg();
      assert.equal(first.status, 201);
      assert.equal(first.body.state, 'PENDING_DEPLOY');
      assert.deepEqual(state.policies.get('sm-rereg-test').routes, ['default-route'], 'a first registration gets the default');

      const owned = { routes: ['discord', 'openai'], hosts: ['api.example.com'], budgetUsd: { perDay: 7, perMonth: 90 } };
      assert.equal((await http_(cpPort, '/api/v1/agents/sm-rereg-test/policy', 'PUT', ADMIN, owned)).status, 200);

      const again = await reg();
      assert.equal(again.status, 201);
      assert.equal(again.body.state, 'PENDING_DEPLOY');
      const kept = state.policies.get('sm-rereg-test');
      assert.deepEqual(kept.routes, owned.routes);
      assert.deepEqual(kept.hosts, owned.hosts);
      assert.deepEqual(kept.budgetUsd, owned.budgetUsd);
      const approvals = state.ledger.query().filter((e) => e.agentId === 'sm-rereg-test' && e.action === 'BUDGET_APPROVED_BY_POLICY');
      assert.equal(approvals.length, 1, 'the default is applied once');

      // An owner's policy without a budget is kept too, and the agent still waits for one.
      assert.equal((await http_(cpPort, '/api/v1/agents/sm-rereg-test/policy', 'PUT', ADMIN, { routes: ['discord'] })).status, 200);
      assert.equal((await reg()).body.state, 'PENDING_BUDGET');
      const { actionGrants: _approved, ...left } = state.policies.get('sm-rereg-test');
      assert.deepEqual(left, { routes: ['discord'] });
    } finally {
      state.policies.set('__global__', { routes: [] });
    }
  });

  it('exempts built-in system agents from budgets and kill switch constraints', async () => {
    state.agents.set('echo-agent', {
      id: 'echo-agent',
      name: 'Echo Agent',
      role: 'fixture',
      state: 'SLEEPING',
      provider: 'cloud',
      artifact: 'echo-agent:latest',
      requires: [],
      ungated: [],
      gated: [],
      triggers: [],
      dir: '/app/agents/examples/echo-agent',
      category: 'builtin',
      isBuiltin: true,
      fixture: true,
    });
    // 1. Query echo-agent via GET /api/v1/registry/agents/echo-agent
    const getRes = await http_(cpPort, '/api/v1/registry/agents/echo-agent', 'GET', ADMIN);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.body.id, 'echo-agent');
    assert.equal(getRes.body.isBuiltin, true);
    assert.equal(getRes.body.category, 'builtin');
    assert.equal(getRes.body.budgetExempt, true);
    assert.equal(getRes.body.spendLimitUsd, null);
    assert.equal(getRes.body.spendLimitMonthlyUsd, null);

    // 2. Reject budget assignment via PUT /api/v1/registry/agents/echo-agent/budget
    const regBudgetRes = await http_(cpPort, '/api/v1/registry/agents/echo-agent/budget', 'PUT', ADMIN, {
      spendLimitUsd: 100,
      period: 'monthly',
    });
    assert.equal(regBudgetRes.status, 400);
    assert.equal(regBudgetRes.body.error, 'builtin_agents_exempt_from_budget');

    // 3. Reject budget assignment via PUT /api/v1/agents/echo-agent/policy
    const policyBudgetRes = await http_(cpPort, '/api/v1/agents/echo-agent/policy', 'PUT', ADMIN, {
      routes: ['openai'],
      budgetUsd: { perDay: 50 },
    });
    assert.equal(policyBudgetRes.status, 400);
    assert.equal(policyBudgetRes.body.error, 'builtin_agents_exempt_from_budget');

    // 4. Reject killswitch PAUSE or ISOLATE on built-in core actors
    const isolateRes = await http_(cpPort, '/api/v1/agents/echo-agent/isolate', 'POST', ADMIN);
    assert.equal(isolateRes.status, 400);
    assert.equal(isolateRes.body.error, 'builtin_agents_exempt_from_killswitch');
  });

  it('the factory\'s own services are not agents: no record, nothing to budget, purge or register', async () => {
    for (const id of ['gatekeeper-ingress', 'keymaster', 'doctor', 'coach']) {
      assert.equal((await http_(cpPort, `/api/v1/registry/agents/${id}`, 'GET', ADMIN)).status, 404, id);
    }
  });

  it('TSK-341: purge invokes deployProvider.purgeCompute, returns teardown, refuses built-in agents, and fails closed with 502 if cloud teardown throws', async () => {
    state.agents.set('echo-agent', {
      id: 'echo-agent',
      name: 'Echo Agent',
      role: 'fixture',
      state: 'SLEEPING',
      provider: 'cloud',
      artifact: 'echo-agent:latest',
      requires: [],
      ungated: [],
      gated: [],
      triggers: [],
      dir: '/app/agents/examples/echo-agent',
      category: 'builtin',
      isBuiltin: true,
      fixture: true,
    });
    // 1. Refuse built-in agent purge with 400
    const builtinPurge = await http_(cpPort, '/api/v1/registry/agents/echo-agent/purge', 'POST', ADMIN);
    assert.equal(builtinPurge.status, 400);
    assert.equal(builtinPurge.body.error, 'builtin_agent');

    // 2. Register dynamic agent
    const agentId = 'purge-cloud-test';
    const regRes = await http_(cpPort, '/api/v1/registry/agents', 'POST', ADMIN, {
      id: agentId,
      name: 'Purge Cloud Test Agent',
      role: 'Tester',
      source: { repo: 'https://github.com/example/repo', commit: 'abcdef1234567890abcdef1234567890abcdef12' },
    });
    assert.equal(regRes.status, 201);

    // 3. Attach mock deployProvider.purgeCompute that throws
    let purgeInvokedWith = '';
    state.deployProvider = {
      ...state.deployProvider,
      async buildImage() { return 'img'; },
      async provisionIdentity() { return { identity: 'id' }; },
      async registerCompute() {},
      async purgeCompute(id: string) {
        purgeInvokedWith = id;
        throw new Error('ECR batch delete rate exceeded');
      },
    };

    // 4. Purge attempt fails with 502 and leaves agent intact
    const failPurge = await http_(cpPort, `/api/v1/registry/agents/${agentId}/purge`, 'POST', ADMIN);
    assert.equal(failPurge.status, 502);
    assert.equal(failPurge.body.error, 'cloud_teardown_failed');
    assert.match(failPurge.body.message, /ECR batch delete rate exceeded/);
    assert.equal(purgeInvokedWith, agentId);

    // Verify agent is still in registry so operator can retry
    const stillThere = await http_(cpPort, `/api/v1/registry/agents/${agentId}`, 'GET', ADMIN);
    assert.equal(stillThere.status, 200);

    // 5. Successful purgeCompute teardown
    state.deployProvider.purgeCompute = async (id: string) => {
      purgeInvokedWith = id;
      return {
        deletedRoles: [`AgentTaskRole-${id}`, `AgentExecutionRole-${id}`],
        deregisteredTaskDefinitions: [`arn:aws:ecs:us-east-1:123:task-definition/agent-${id}:1`],
        deletedImageTags: [`${id}-abcdef123456`],
      };
    };

    const successPurge = await http_(cpPort, `/api/v1/registry/agents/${agentId}/purge`, 'POST', ADMIN);
    assert.equal(successPurge.status, 200);
    assert.equal(successPurge.body.ok, true);
    assert.equal(successPurge.body.action, 'purged');
    assert.deepEqual(successPurge.body.teardown, {
      deletedRoles: [`AgentTaskRole-${agentId}`, `AgentExecutionRole-${agentId}`],
      deregisteredTaskDefinitions: [`arn:aws:ecs:us-east-1:123:task-definition/agent-${agentId}:1`],
      deletedImageTags: [`${agentId}-abcdef123456`],
    });

    // Verify agent is now deleted
    const nowGone = await http_(cpPort, `/api/v1/registry/agents/${agentId}`, 'GET', ADMIN);
    assert.equal(nowGone.status, 404);
  });
});
