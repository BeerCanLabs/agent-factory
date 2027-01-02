// GAP-412: an upgrade or control-plane start repairs an already-admitted Chuck whose stored
// handoff list and policy predate the Chuck handoff.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger, payloadHash } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { FileConfigBackend, VersionedConfigStore, type AgentRecord } from '@beercanlabs/factory-registrar';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from './app.js';
import { recordModelProbe } from './model-probe-state.js';
import { delegatedOpsOf } from './agent-creation.js';
import { FINLEY_ADMITTED, FINLEY_ID, syncAdmittedFinleyOnStart } from './finley-admit.js';
import { FACTORY_MANAGER_ID } from './factory-manager-admit.js';
import { houseStaffPrivileges } from './house-staff.js';

const ADMIN = 'admin-finley-upgrade-token';
const MODEL = 'model-one.example.com';
const KEY = 'finley-upgrade-run-token-key-0123456789ab';
const BUILDERS = ['agent-builder', 'skill-builder'] as const;

const staff = (id: string, name: string): AgentRecord => ({
  id,
  name,
  role: 'House staff',
  state: 'SLEEPING',
  provider: 'local',
  artifact: '',
  requires: [],
  ungated: [],
  gated: [],
  triggers: [{ type: 'http', path: '/run' }],
  memoryPrefix: id,
  dir: `/tmp/${id}`,
  kind: 'personal',
  category: 'user',
});

function admitRow(ledger: MemoryLedger, agentId: string, action: string): void {
  ledger.append({
    timestamp: new Date().toISOString(),
    agentId,
    type: 'action',
    action,
    actor: 'token:admin',
    payloadSha256: payloadHash({ budgetUsd: {} }),
  });
}

describe('GAP-412: start and upgrade repair an already-admitted Chuck', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let port = 0;
  let state: FactoryState;

  const admit = async (path: string) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` },
      body: '{}',
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const handoffs = () => ((state.policies.get(FACTORY_MANAGER_ID).handoffAgents ?? []) as string[]);

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-finley-upgrade-'));
    state = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger: new MemoryLedger(),
      auth: bearerAuth([{ name: 'admin', token: ADMIN, roles: ['admin'] }]),
      version: '0.1.0',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens(KEY),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
      defaultModel: MODEL,
      sharedRuntime: { repo: 'https://github.com/example/agent-factory', commit: 'd'.repeat(40), image: 'registry.example.com/factory-agent-runtime:test' },
    } as unknown as FactoryState;
    state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));

    // Stored state from before the Chuck handoff: house staff already admitted, Manager list is builders only,
    // Chuck's policy has models and no factory.setup.
    state.agents.set(FACTORY_MANAGER_ID, staff(FACTORY_MANAGER_ID, 'Factory Manager'));
    state.agents.set('agent-builder', staff('agent-builder', 'Agent Builder'));
    state.agents.set('skill-builder', staff('skill-builder', 'Skill Builder'));
    state.agents.set(FINLEY_ID, staff(FINLEY_ID, 'Chuck Finley'));
    admitRow(state.ledger, FACTORY_MANAGER_ID, 'FACTORY_MANAGER_ADMITTED');
    admitRow(state.ledger, 'agent-builder', 'AGENT_BUILDER_ADMITTED');
    admitRow(state.ledger, 'skill-builder', 'SKILL_BUILDER_ADMITTED');
    admitRow(state.ledger, FINLEY_ID, FINLEY_ADMITTED);
    state.policies.set(FACTORY_MANAGER_ID, { routes: ['models'], delegatedOps: ['factory.setup'], handoffAgents: [...BUILDERS] });
    state.policies.set('agent-builder', { routes: ['models'], delegatedOps: ['agents.build'] });
    state.policies.set('skill-builder', { routes: ['models'], delegatedOps: ['skills.build'] });
    state.policies.set(FINLEY_ID, { routes: ['models'] });

    assert.deepEqual(handoffs(), [...BUILDERS]);
    assert.equal(handoffs().includes(FINLEY_ID), false);
    assert.deepEqual(state.policies.get(FINLEY_ID).delegatedOps ?? [], []);
    assert.deepEqual(delegatedOpsOf(state, FINLEY_ID), []);

    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
  });

  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('startup adds finley to the Manager handoff list, keeps the builders, and grants factory.setup without a budget-change privilege', () => {
    assert.ok(handoffs().includes(FINLEY_ID), 'startup adds Chuck to the Manager handoff list');
    assert.ok(handoffs().includes('agent-builder'));
    assert.ok(handoffs().includes('skill-builder'));
    assert.deepEqual(delegatedOpsOf(state, FINLEY_ID), ['factory.setup']);
    assert.equal(state.policies.get(FINLEY_ID).budgetUsd, undefined);
    assert.equal(houseStaffPrivileges(FINLEY_ID).includes('spend.budget.set'), false);
    assert.equal(houseStaffPrivileges(FINLEY_ID).includes('policy.budget.set'), false);
    assert.equal(houseStaffPrivileges(FINLEY_ID).includes('registry.budget.set'), false);
    assert.equal(houseStaffPrivileges(FINLEY_ID).includes('budget.allocate'), false);
  });

  it('a fresh admit after this code is running still puts Chuck on the Manager handoff list', async () => {
    recordModelProbe(state.policies, MODEL, { ok: true, code: 200 });
    assert.equal((await admit('/api/v1/finley/admit')).status, 200);
    assert.ok(handoffs().includes(FINLEY_ID));
    assert.ok(handoffs().includes('agent-builder'));
    assert.ok(handoffs().includes('skill-builder'));
    assert.deepEqual(delegatedOpsOf(state, FINLEY_ID), ['factory.setup']);
  });
});

describe('GAP-412: startup does not throw when the Factory Manager policy is missing', { concurrency: false }, () => {
  const admittedChuckState = (policies: FactoryState['policies']): FactoryState => {
    const ledger = new MemoryLedger();
    admitRow(ledger, FINLEY_ID, FINLEY_ADMITTED);
    admitRow(ledger, FACTORY_MANAGER_ID, 'FACTORY_MANAGER_ADMITTED');
    return {
      agents: new Map([
        [FACTORY_MANAGER_ID, staff(FACTORY_MANAGER_ID, 'Factory Manager')],
        [FINLEY_ID, staff(FINLEY_ID, 'Chuck Finley')],
      ]),
      ledger,
      policies,
      defaultModel: MODEL,
    } as unknown as FactoryState;
  };

  it('a missing Factory Manager policy does not throw, and startup still adds finley', () => {
    const policies = new PolicyStore();
    policies.set(FINLEY_ID, { routes: ['models'] });
    assert.equal(policies.has(FACTORY_MANAGER_ID), false);
    const state = admittedChuckState(policies);
    assert.doesNotThrow(() => syncAdmittedFinleyOnStart(state));
    assert.ok((state.policies.get(FACTORY_MANAGER_ID).handoffAgents ?? []).includes(FINLEY_ID));
    assert.deepEqual(delegatedOpsOf(state, FINLEY_ID), ['factory.setup']);
  });

  it('a policy store that returns no Factory Manager policy does not throw on startup', () => {
    const inner = new PolicyStore();
    inner.set(FINLEY_ID, { routes: ['models'] });
    const policies = {
      has: (id: string) => inner.has(id),
      get: (id: string) => (id === FACTORY_MANAGER_ID ? undefined : inner.get(id)),
      set: (id: string, policy: Parameters<PolicyStore['set']>[1]) => inner.set(id, policy),
    } as unknown as FactoryState['policies'];
    const state = admittedChuckState(policies);
    assert.doesNotThrow(() => syncAdmittedFinleyOnStart(state));
    assert.ok((inner.get(FACTORY_MANAGER_ID).handoffAgents ?? []).includes(FINLEY_ID));
    assert.deepEqual(inner.get(FINLEY_ID).delegatedOps ?? [], ['factory.setup']);
  });
});
