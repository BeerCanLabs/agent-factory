// GAP-413: an upgrade or control-plane start refreshes an already-admitted Factory Manager whose stored
// soul is an earlier shipped text, and leaves an admin-edited soul unchanged.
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
import { delegatedOpsOf } from './agent-creation.js';
import { FINLEY_ADMITTED, FINLEY_ID } from './finley-admit.js';
import {
  CHUCK_HANDOFF_SOUL_ADDITION,
  DEFAULT_SOUL,
  FACTORY_MANAGER_ID,
  PRE_CHUCK_DEFAULT_SOUL,
  refreshAdmittedManagerSoulOnStart,
} from './factory-manager-admit.js';

const ADMIN = 'admin-manager-soul-upgrade-token';
const MODEL = 'model-one.example.com';
const KEY = 'manager-soul-upgrade-run-token-key-012345';
const BUILDERS = ['agent-builder', 'skill-builder'] as const;
const EDITED_SOUL = `${PRE_CHUCK_DEFAULT_SOUL}\nAlso answer in French.`;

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

async function storedUpgradeState(dir: string, soul: string): Promise<FactoryState> {
  const state = {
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

  state.agents.set(FACTORY_MANAGER_ID, staff(FACTORY_MANAGER_ID, 'Factory Manager'));
  state.agents.set('agent-builder', staff('agent-builder', 'Agent Builder'));
  state.agents.set('skill-builder', staff('skill-builder', 'Skill Builder'));
  state.agents.set(FINLEY_ID, staff(FINLEY_ID, 'Chuck Finley'));
  admitRow(state.ledger, FACTORY_MANAGER_ID, 'FACTORY_MANAGER_ADMITTED');
  admitRow(state.ledger, 'agent-builder', 'AGENT_BUILDER_ADMITTED');
  admitRow(state.ledger, 'skill-builder', 'SKILL_BUILDER_ADMITTED');
  admitRow(state.ledger, FINLEY_ID, FINLEY_ADMITTED);
  state.policies.set(FACTORY_MANAGER_ID, { routes: ['models'], delegatedOps: ['factory.setup'], handoffAgents: [...BUILDERS, FINLEY_ID] });
  state.policies.set('agent-builder', { routes: ['models'], delegatedOps: ['agents.build'] });
  state.policies.set('skill-builder', { routes: ['models'], delegatedOps: ['skills.build'] });
  state.policies.set(FINLEY_ID, { routes: ['models'], delegatedOps: ['factory.setup'] });

  await state.configs.put({
    agentId: FACTORY_MANAGER_ID,
    source: {},
    skills: [],
    policy: state.policies.get(FACTORY_MANAGER_ID),
    agent: { soul, memory: { archetype: 'personal-assistant' }, roles: [] },
  }, { updatedBy: 'test', reason: 'stored soul from before the Chuck handoff' });

  return state;
}

describe('GAP-413: start and upgrade refresh an unedited older Factory Manager soul', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let port = 0;
  let state: FactoryState;

  const soulOf = () => state.configs!.current(FACTORY_MANAGER_ID)?.agent?.soul;
  const handoffs = () => ((state.policies.get(FACTORY_MANAGER_ID).handoffAgents ?? []) as string[]);

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-manager-soul-upgrade-'));
    state = await storedUpgradeState(dir, PRE_CHUCK_DEFAULT_SOUL);
    assert.equal(soulOf(), PRE_CHUCK_DEFAULT_SOUL);
    assert.equal(soulOf()?.includes(CHUCK_HANDOFF_SOUL_ADDITION), false);
    assert.ok(state.agents.has(FINLEY_ID));
    assert.ok(state.ledger.query().some((e) => e.agentId === FINLEY_ID && e.action === FINLEY_ADMITTED));

    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
    await refreshAdmittedManagerSoulOnStart(state);
  });

  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('startup refreshes the stored older soul to the current default, including the Chuck handoff lines', async () => {
    assert.equal(soulOf(), DEFAULT_SOUL);
    assert.ok(soulOf()?.includes(CHUCK_HANDOFF_SOUL_ADDITION));
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/agents/${FACTORY_MANAGER_ID}/config`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    });
    assert.equal(res.status, 200);
    const body = await res.json() as { agent?: { soul?: string } };
    assert.equal(body.agent?.soul, DEFAULT_SOUL);
  });

  it('startup still keeps Chuck on the Manager handoff list and his factory.setup grant', () => {
    assert.ok(handoffs().includes(FINLEY_ID));
    assert.ok(handoffs().includes('agent-builder'));
    assert.ok(handoffs().includes('skill-builder'));
    assert.deepEqual(delegatedOpsOf(state, FINLEY_ID), ['factory.setup']);
  });
});

describe('GAP-413: start and upgrade leave an admin-edited Factory Manager soul unchanged', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let state: FactoryState;

  const soulOf = () => state.configs!.current(FACTORY_MANAGER_ID)?.agent?.soul;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-manager-soul-edited-'));
    state = await storedUpgradeState(dir, EDITED_SOUL);
    assert.equal(soulOf(), EDITED_SOUL);

    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    await refreshAdmittedManagerSoulOnStart(state);
  });

  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('an edited soul is left unchanged', () => {
    assert.equal(soulOf(), EDITED_SOUL);
    assert.notEqual(soulOf(), DEFAULT_SOUL);
  });
});
