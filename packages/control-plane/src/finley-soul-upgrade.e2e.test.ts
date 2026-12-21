// GAP-414: start and upgrade refresh an already-admitted Chuck whose stored soul is an earlier shipped text,
// and leave an admin-edited soul unchanged.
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
import { FINLEY_ADMITTED, FINLEY_ID, FINLEY_SOUL, PRE_READ_FINLEY_SOUL, refreshAdmittedFinleySoulOnStart } from './finley-admit.js';

const ADMIN = 'admin-finley-soul-upgrade-token';
const KEY = 'finley-soul-upgrade-run-token-key-012345';
const EDITED_SOUL = `${PRE_READ_FINLEY_SOUL}\nAlso answer in French.`;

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

async function storedState(dir: string, soul: string): Promise<FactoryState> {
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
    approvals: new ApprovalStore(),
    policies: new PolicyStore(),
    spend: new SpendTracker(),
    secretValues: new Set(),
    idleMs: 0,
    idleTimers: new Map(),
  } as unknown as FactoryState;
  state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
  state.agents.set(FINLEY_ID, staff(FINLEY_ID, 'Chuck Finley'));
  state.ledger.append({
    timestamp: new Date().toISOString(),
    agentId: FINLEY_ID,
    type: 'action',
    action: FINLEY_ADMITTED,
    actor: 'token:admin',
    payloadSha256: payloadHash({ budgetUsd: {} }),
  });
  state.policies.set(FINLEY_ID, { routes: ['models'], delegatedOps: ['factory.setup'] });
  await state.configs.put({
    agentId: FINLEY_ID,
    source: {},
    skills: [],
    policy: state.policies.get(FINLEY_ID),
    agent: { soul, memory: { archetype: 'personal-assistant' }, roles: [] },
  }, { updatedBy: 'test', reason: 'stored soul from before Chuck could read budgets' });
  return state;
}

describe('GAP-414: start and upgrade refresh an unedited older Chuck soul', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let state: FactoryState;
  const soulOf = () => state.configs!.current(FINLEY_ID)?.agent?.soul;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-finley-soul-upgrade-'));
    state = await storedState(dir, PRE_READ_FINLEY_SOUL);
    assert.equal(soulOf(), PRE_READ_FINLEY_SOUL);
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    await refreshAdmittedFinleySoulOnStart(state);
  });

  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('startup refreshes the stored write-only soul so Chuck is told to read first', () => {
    assert.equal(soulOf(), FINLEY_SOUL);
    assert.match(soulOf() ?? '', /get_spend_budgets/);
    assert.match(soulOf() ?? '', /Reading is never risky/);
  });
});

describe('GAP-414: start and upgrade leave an admin-edited Chuck soul unchanged', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let state: FactoryState;
  const soulOf = () => state.configs!.current(FINLEY_ID)?.agent?.soul;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-finley-soul-edited-'));
    state = await storedState(dir, EDITED_SOUL);
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    await refreshAdmittedFinleySoulOnStart(state);
  });

  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('an edited soul is left unchanged', () => {
    assert.equal(soulOf(), EDITED_SOUL);
    assert.notEqual(soulOf(), FINLEY_SOUL);
  });
});
