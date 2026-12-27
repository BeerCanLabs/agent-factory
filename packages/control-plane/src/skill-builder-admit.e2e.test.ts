// E7-S6 (#1217): one admin action admits the Skill Builder as a configuration agent (house staff).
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
import { SKILL_BUILDER_SOUL, SKILL_BUILDER_SOUL_BEFORE_CHECKS } from './factory-manager-admit.js';
import { recordModelProbe } from './model-probe-state.js';
import { delegatedOpsOf } from './agent-creation.js';

const ADMIN = 'admin-sb-admit-token';
const OPERATOR = 'operator-sb-admit-token';
const MODEL = 'model-one.example.com';
const ID = 'skill-builder';
const KEY = 'skill-builder-admit-run-token-key-0123456789';

describe('E7-S6 (#1217): admit the Skill Builder as a configuration agent', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let port = 0;
  let state: FactoryState;
  const tokens = new RunTokens(KEY);

  const admit = async (token: string | null = ADMIN) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/skill-builder/admit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: '{}',
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const rows = () => state.ledger.query().filter((e) => e.agentId === ID && e.action === 'SKILL_BUILDER_ADMITTED');

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-sb-admit-'));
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

  it('with a healthy default model it exists, is deployable, has no budget, a model route and delegatedOps skills.build, and is ledgered once', async () => {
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
    assert.deepEqual(policy.delegatedOps, ['skills.build']);
    assert.deepEqual(delegatedOpsOf(state, ID), ['skills.build']);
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

  it('SK1 a stored soul this factory shipped before is refreshed to say a skill waits for checks and approval; an edited one stays', async () => {
    const soulNow = () => state.configs!.current(ID)!.agent?.soul;
    const setSoul = (soul: string) => state.configs!.put({ agentId: ID, source: {}, skills: [], policy: null, agent: { ...state.configs!.current(ID)!.agent, soul } } as never, { updatedBy: 'user:admin', reason: 'test', replaces: ['agent'] });
    for (const shipped of [SKILL_BUILDER_SOUL_BEFORE_CHECKS, SKILL_BUILDER_SOUL_BEFORE_CHECKS.split('\n').slice(0, -1).join('\n')]) {
      await setSoul(shipped);
      assert.equal((await admit()).status, 200);
      assert.equal(soulNow(), SKILL_BUILDER_SOUL);
    }
    await setSoul(`${SKILL_BUILDER_SOUL_BEFORE_CHECKS}\nAnswer in French.`);
    await admit();
    assert.match(soulNow()!, /French/);
    await setSoul(SKILL_BUILDER_SOUL);
  });

  const call = async (roles: string[], body: Record<string, unknown>) => {
    const actor = roles.includes('admin') ? 'token:admin' : 'user:alice';
    const run = state.runs.create({ agentId: ID, state: 'WORKING', actor, caller: { actor, roles, provider: 'token' }, trigger: 'api' } as never);
    const token = await tokens.mint({ runId: run.runId, agentId: ID });
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/runs/${run.runId}/skill-builder`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };

  it('a person without skills.register asking it to register a skill is refused as the console would', async () => {
    const res = await call(['viewer'], { op: 'register_package', packageBase64: 'AAAA' });
    assert.equal(res.status, 403, JSON.stringify(res.body));
    const validate = await call(['viewer'], { op: 'validate_package', packageBase64: 'AAAA' });
    assert.equal(validate.status, 403);
  });

  it('attach_skill shows a confirm card first and changes nothing', async () => {
    const version = state.configs!.current(ID)!.version;
    const res = await call(['admin'], { op: 'attach_skill', agentId: ID, skillId: 'csv-fold', version: '1.0.0' });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    assert.ok(res.body.pendingAction, 'a confirm card');
    assert.equal(state.configs!.current(ID)!.version, version);
  });

  it('discover_external depends on the skill-docs egress route: without it the answer is 503 egress_unavailable', async () => {
    const res = await call(['viewer'], { op: 'discover_external', url: 'https://docs.example.com/openapi.yaml' });
    assert.equal(res.status, 503, JSON.stringify(res.body));
    assert.equal(res.body.error, 'egress_unavailable');
  });
});
