// E7-S5 (#1216): one admin action admits the Agent Builder as a configuration agent (house staff).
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

const ADMIN = 'admin-ab-admit-token';
const OPERATOR = 'operator-ab-admit-token';
const MODEL = 'model-one.example.com';
const ID = 'agent-builder';
const KEY = 'agent-builder-admit-run-token-key-0123456789';

describe('E7-S5 (#1216): admit the Agent Builder as a configuration agent', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let port = 0;
  let state: FactoryState;
  const tokens = new RunTokens(KEY);

  const admit = async (token: string | null = ADMIN) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/agent-builder/admit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: '{}',
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const rows = () => state.ledger.query().filter((e) => e.agentId === ID && e.action === 'AGENT_BUILDER_ADMITTED');

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-ab-admit-'));
    state = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger: new MemoryLedger(),
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'operator', token: OPERATOR, roles: ['operator'] },
      ]),
      version: '0.1.0',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: tokens,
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

  it('is admin only', async () => {
    assert.equal((await admit(OPERATOR)).status, 403);
    assert.equal((await admit(null)).status, 401);
    assert.equal(state.agents.has(ID), false);
  });

  it('model-probe gate: no probe, failed probe and no default model each answer 409 with a cause and create nothing', async () => {
    assert.equal((await admit()).body.cause, 'model_not_probed');
    recordModelProbe(state.policies, MODEL, { ok: false, code: 502 });
    assert.equal((await admit()).body.cause, 'model_probe_failed');
    const saved = state.defaultModel;
    state.defaultModel = undefined;
    assert.equal((await admit()).body.cause, 'no_default_model');
    state.defaultModel = saved;
    assert.equal(state.agents.has(ID), false);
    assert.equal(rows().length, 0);
  });

  it('with a healthy default model it exists, is deployable, has no budget, a model route and delegatedOps agents.build, and is ledgered once', async () => {
    recordModelProbe(state.policies, MODEL, { ok: true, code: 200 });
    const res = await admit();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.alreadyAdmitted, false);
    const agent = state.agents.get(ID)!;
    assert.equal(agent.createdFrom, 'configuration');
    assert.equal(agent.state, 'PENDING_DEPLOY');
    assert.notEqual(agent.state, 'PENDING_BUDGET');
    const policy = state.policies.get(ID);
    assert.ok(policy.routes.includes('models'), 'a route to the model');
    assert.deepEqual(policy.models, [MODEL]);
    assert.equal(policy.budgetUsd, undefined, 'no per-agent budget');
    assert.deepEqual(policy.delegatedOps, ['agents.build']);
    assert.deepEqual(delegatedOpsOf(state, ID), ['agents.build']);
    assert.equal(state.configs!.current(ID)!.agent?.memory?.archetype, 'personal-assistant');
    assert.equal(rows().length, 1);
  });

  it('a second call creates nothing twice: one agent, one config version, one ledger row, same policy', async () => {
    const version = state.configs!.current(ID)!.version;
    const policy = JSON.stringify(state.policies.get(ID));
    const res = await admit();
    assert.equal(res.status, 200);
    assert.equal(res.body.alreadyAdmitted, true);
    assert.equal([...state.agents.keys()].filter((k) => k === ID).length, 1);
    assert.equal(state.configs!.current(ID)!.version, version);
    assert.equal(JSON.stringify(state.policies.get(ID)), policy);
    assert.equal(rows().length, 1);
  });

  it('a person with agents.create asking it to publish an agent gets a confirm card first, and nothing is created', async () => {
    const run = state.runs.create({
      agentId: ID,
      state: 'WORKING',
      actor: 'token:admin',
      caller: { actor: 'token:admin', roles: ['admin'], provider: 'token' },
      trigger: 'api',
    } as never);
    const token = await tokens.mint({ runId: run.runId, agentId: ID });
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/runs/${run.runId}/builder`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ op: 'publish', spec: { id: 'made-by-builder', name: 'Made', soul: 'You help.', memory: { archetype: 'purpose-built' } } }),
    });
    const body = await res.json() as Record<string, any>;
    assert.equal(res.status, 202, JSON.stringify(body));
    assert.ok(body.pendingAction, 'a confirm card');
    assert.equal(state.agents.has('made-by-builder'), false);
  });
});
