// GAP-409: admitting Chuck Finley grants factory.setup and refreshes the opening-guide soul.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { FileConfigBackend, VersionedConfigStore } from '@beercanlabs/factory-registrar';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from './app.js';
import { recordModelProbe } from './model-probe-state.js';
import { delegatedOpsOf } from './agent-creation.js';
import { FINLEY_ID, FINLEY_SOUL, PREVIOUS_FINLEY_SOUL } from './finley-admit.js';
import { FACTORY_MANAGER_ID } from './factory-manager-admit.js';

const ADMIN = 'admin-finley-admit-token';
const MODEL = 'model-one.example.com';
const KEY = 'finley-admit-run-token-key-0123456789abcd';

describe('GAP-409: admit Chuck Finley for the opening budget, approver, and role guide', { concurrency: false }, () => {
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

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-finley-admit-'));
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
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
  });

  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('does not wait for a model, grants factory.setup, keeps no budget, and tells Chuck to guide budgets, approvers, and roles', async () => {
    const res = await admit('/api/v1/finley/admit');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.budgetApplies, false);
    assert.deepEqual(res.body.delegatedOps, ['factory.setup']);
    assert.deepEqual(delegatedOpsOf(state, FINLEY_ID), ['factory.setup']);
    assert.equal(state.policies.get(FINLEY_ID).budgetUsd, undefined);
    const soul = state.configs!.current(FINLEY_ID)!.agent?.soul ?? '';
    assert.equal(soul, FINLEY_SOUL);
    assert.match(soul, /budgets, budget approvers, and roles/);
    assert.match(soul, /setup_action/);
    assert.match(soul, /get_spend_budgets/);
    assert.match(soul, /Reading is never risky/);
    assert.doesNotMatch(soul, /Personal Trainer/);
  });

  it('after the Manager is admitted, admitting Chuck puts him on the Manager hand-off list', async () => {
    recordModelProbe(state.policies, MODEL, { ok: true, code: 200 });
    assert.equal((await admit('/api/v1/factory-manager/admit')).status, 200);
    assert.equal((await admit('/api/v1/finley/admit')).status, 200);
    assert.ok((state.policies.get(FACTORY_MANAGER_ID).handoffAgents ?? []).includes(FINLEY_ID));
  });

  it('re-admit refreshes the previous read-only soul and leaves an admin-edited soul alone', async () => {
    const cur = state.configs!.current(FINLEY_ID)!;
    await state.configs!.put({ ...cur, agent: { ...cur.agent, soul: PREVIOUS_FINLEY_SOUL } }, { updatedBy: 'test', reason: 'simulate an older admit', replaces: ['agent'] });
    assert.equal((await admit('/api/v1/finley/admit')).status, 200);
    assert.equal(state.configs!.current(FINLEY_ID)!.agent?.soul, FINLEY_SOUL);

    const edited = `${PREVIOUS_FINLEY_SOUL}\nAn admin line.`;
    const again = state.configs!.current(FINLEY_ID)!;
    await state.configs!.put({ ...again, agent: { ...again.agent, soul: edited } }, { updatedBy: 'test', reason: 'admin edit', replaces: ['agent'] });
    assert.equal((await admit('/api/v1/finley/admit')).status, 200);
    assert.equal(state.configs!.current(FINLEY_ID)!.agent?.soul, edited);
  });
});
