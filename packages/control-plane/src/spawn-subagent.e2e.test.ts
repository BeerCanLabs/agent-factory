import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { createFactoryServer, type FactoryState } from './app.js';
import { MemoryRunStore, finishRun, noopRuntime } from '@beercanlabs/factory-property-manager';
import { readdirSync } from 'node:fs';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { FileConfigBackend, VersionedConfigStore } from '@beercanlabs/factory-registrar';
import { migrateConfigs } from './config-store.js';

// E1.4 (#295): an allowed agent starts a stripped-down, ephemeral helper run pinned to an approved model.
const MODELS_332 = ['grok-4', 'claude-sonnet'];
const ADMIN = 'admin-token';

async function call(port: number, path: string, method: string, token?: string, body?: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

describe('spawn_subagent (E1.4)', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  let state: FactoryState;
  const tokens = new RunTokens('spawn-subagent-run-token-key-0123456789abc');
  const registryDir = mkdtempSync(join(tmpdir(), 'spawn-subagent-e2e-'));
  const runs: Record<string, { runId: string; token: string }> = {};

  before(async () => {
    state = {
      registryDir,
      agents: new Map(),
      ledger: new MemoryLedger(),
      auth: bearerAuth([{ name: 'admin', token: ADMIN, roles: ['admin'] }]),
      version: '0.1.0',
      providers: [],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: tokens,
      approvals: new ApprovalStore(),
      policies: new PolicyStore(join(registryDir, 'policies')),
      spend: new SpendTracker(),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
      modelCatalog: { 'grok-4': {}, 'claude-sonnet': {} },
      sharedRuntime: { repo: 'BeerCanLabs/agent-factory', commit: 'a'.repeat(40), image: 'runtime:test', updatedAt: '', updatedBy: 'test' },
    } as unknown as FactoryState;
    for (const id of ['reviewer', 'other']) {
      state.agents.set(id, { id, name: id, state: 'WORKING', roles: [], requires: [] } as any);
      const run = state.runs.create({ agentId: id, state: 'WORKING', actor: 'test', trigger: 'api' } as any);
      runs[id] = { runId: run.runId, token: await tokens.mint({ runId: run.runId, agentId: id }) };
    }
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
    assert.equal((await call(port, '/api/v1/registry/subagents', 'POST', ADMIN, { id: 'juror', prompt: 'You are a juror.' })).status, 201);
    assert.equal((await call(port, '/api/v1/registry/subagents/juror/models', 'PUT', ADMIN, { approvedModels: MODELS_332 })).status, 200);
    assert.equal((await call(port, '/api/v1/registry/subagents', 'POST', ADMIN, { id: 'scout', prompt: 'You scout.' })).status, 201);
    assert.equal((await call(port, '/api/v1/registry/subagents/scout/models', 'PUT', ADMIN, { approvedModels: MODELS_332 })).status, 200);
    assert.equal((await call(port, '/api/v1/agents/reviewer/policy', 'PUT', ADMIN, { routes: [], subagents: ['juror'] })).status, 200);
  });
  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(registryDir, { recursive: true, force: true });
  });

  const spawn = (who: string, body: unknown) => call(port, `/api/v1/runs/${runs[who].runId}/subagents/spawn`, 'POST', runs[who].token, body);
  const helperIds = () => [...state.agents.keys()].filter((k) => k.includes('.helper.'));

  it('an allowed agent starts a helper pinned to the model, linked to its parent, stripped down', async () => {
    const r = await spawn('reviewer', { subagent: 'juror', model: 'claude-sonnet', prompt: 'judge F1' });
    assert.ok(r.status < 300, JSON.stringify(r.body));
    const run = state.runs.get(r.body.runId)!;
    assert.equal(run.model, 'claude-sonnet');
    assert.equal(run.parentRunId, runs.reviewer.runId);
    assert.equal(run.parentAgentId, 'reviewer');
    assert.deepEqual(run.input, { subagent: 'juror', instructions: 'You are a juror.', prompt: 'judge F1' });
    const agent = state.agents.get(run.agentId)!;
    assert.deepEqual(agent.requires, []);
    assert.equal(agent.artifact, 'runtime:test');
    assert.deepEqual(state.policies.get(run.agentId), { routes: ['models'], models: ['claude-sonnet'] });
    // never saved: no registry file and no policy file for the helper
    assert.ok(!readdirSync(registryDir).some((f) => f.includes('.helper.')));
    assert.ok(!readdirSync(join(registryDir, 'policies')).some((f) => f.includes('.helper.')));
    // hidden from agent lists
    const list = await call(port, '/api/v1/registry/agents', 'GET', ADMIN);
    assert.ok(!list.body.some((a: any) => a.id === run.agentId));
    // torn down at the end
    await finishRun(state, run.runId, 'DONE', { actor: 'test' });
    assert.equal(state.agents.has(run.agentId), false);
    assert.equal(state.policies.has(run.agentId), false);
  });

  it('the run MCP tool starts a helper the same way', async () => {
    const list = await call(port, '/mcp/run', 'POST', runs.reviewer.token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.ok(list.body.result.tools.some((t: any) => t.name === 'spawn_subagent'));
    const r = await call(port, '/mcp/run', 'POST', runs.reviewer.token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'spawn_subagent', arguments: { subagent: 'juror', model: 'grok-4', prompt: 'x' } } });
    const out = JSON.parse(r.body.result.content[0].text);
    assert.ok(out.status < 300);
    assert.equal(state.runs.get(out.runId)!.model, 'grok-4');
    await finishRun(state, out.runId, 'FAILED', { actor: 'test' });
    assert.deepEqual(helperIds(), []);
  });

  it('403 without an allow-list entry, for a helper not on the list, and for a helper starting a helper', async () => {
    assert.equal((await spawn('other', { subagent: 'juror', model: 'grok-4', prompt: 'x' })).status, 403);
    assert.equal((await spawn('reviewer', { subagent: 'scout', model: 'grok-4', prompt: 'x' })).status, 403);
    const r = await spawn('reviewer', { subagent: 'juror', model: 'grok-4', prompt: 'x' });
    const child = state.runs.get(r.body.runId)!;
    const childToken = await tokens.mint({ runId: child.runId, agentId: child.agentId });
    const nested = await call(port, `/api/v1/runs/${child.runId}/subagents/spawn`, 'POST', childToken, { subagent: 'juror', model: 'grok-4', prompt: 'x' });
    assert.equal(nested.status, 403);
    assert.equal(nested.body.error, 'helper_cannot_spawn');
    await finishRun(state, child.runId, 'DONE', { actor: 'test' });
  });

  it('400 model_not_approved, model_required, prompt_required; nothing is left behind', async () => {
    const bad = await spawn('reviewer', { subagent: 'juror', model: 'gpt-9', prompt: 'x' });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, 'model_not_approved');
    assert.equal((await spawn('reviewer', { subagent: 'juror', prompt: 'x' })).body.error, 'model_required');
    assert.equal((await spawn('reviewer', { subagent: 'juror', model: 'grok-4', prompt: ' ' })).body.error, 'prompt_required');
    assert.deepEqual(helperIds(), []);
  });

  it("M2 the owner's model for helpers comes before the one the agent names, only when the helper may use it (GAP-552)", async () => {
    const pol = state.policies.get('reviewer');
    const started = async (body: Record<string, unknown>) => {
      const r = await spawn('reviewer', { subagent: 'juror', prompt: 'x', ...body });
      assert.ok(r.status < 300, JSON.stringify(r.body));
      const model = state.runs.get(r.body.runId)!.model;
      await finishRun(state, r.body.runId, 'DONE', { actor: 'test' });
      return model;
    };
    try {
      state.policies.set('reviewer', { ...pol, models: ['claude-sonnet', 'not-for-helpers'], modelsByWork: { helper: 'claude-sonnet' } });
      assert.equal(await started({ model: 'grok-4' }), 'claude-sonnet');
      assert.equal(await started({}), 'claude-sonnet');
      state.policies.set('reviewer', { ...pol, models: ['claude-sonnet', 'not-for-helpers'], modelsByWork: { helper: 'not-for-helpers' } });
      assert.equal(await started({ model: 'grok-4' }), 'grok-4', "a helper's own approved models still bound it");
      assert.equal((await spawn('reviewer', { subagent: 'juror', prompt: 'x' })).body.error, 'model_required');
    } finally {
      state.policies.set('reviewer', pol);
    }
  });

  it('a deploy provider gets one shared helper compute per helper and image; one without it refuses (501)', async () => {
    const made: string[] = [];
    state.deployProvider = { provisionHelperCompute: async (id: string, image: string) => void made.push(`${id}@${image}`) } as any;
    try {
      for (let i = 0; i < 2; i++) {
        const r = await spawn('reviewer', { subagent: 'juror', model: 'grok-4', prompt: 'x' });
        assert.equal(state.agents.get(state.runs.get(r.body.runId)!.agentId)!.computeId, '__helper_juror');
        await finishRun(state, r.body.runId, 'DONE', { actor: 'test' });
      }
      assert.deepEqual(made, ['__helper_juror@runtime:test']);
      state.deployProvider = {} as any;
      const no = await spawn('reviewer', { subagent: 'juror', model: 'grok-4', prompt: 'x' });
      assert.equal(no.status, 501);
      assert.deepEqual(helperIds(), []);
    } finally {
      delete (state as any).deployProvider;
    }
  });

  it('a missing or wrong run token is refused', async () => {
    assert.equal((await call(port, `/api/v1/runs/${runs.reviewer.runId}/subagents/spawn`, 'POST', undefined, {})).status, 401);
    assert.equal((await call(port, `/api/v1/runs/${runs.reviewer.runId}/subagents/spawn`, 'POST', runs.other.token, {})).status, 401);
  });
  it('serves a helper run its template configuration on agent-config; other tokens cannot read it', async () => {
    const r = await spawn('reviewer', { subagent: 'juror', model: 'grok-4', prompt: 'judge F1' });
    assert.ok(r.status < 300, JSON.stringify(r.body));
    const run = state.runs.get(r.body.runId)!;
    const helperToken = await tokens.mint({ runId: run.runId, agentId: run.agentId });
    const got = await call(port, `/api/v1/runs/${run.runId}/agent-config`, 'GET', helperToken);
    assert.equal(got.status, 200, JSON.stringify(got.body));
    assert.equal(got.body.soul, 'You are a juror.');
    assert.deepEqual(got.body.memory, { archetype: 'purpose-built' });
    assert.deepEqual(got.body.skills, []);
    assert.equal(got.body.version, 1);
    assert.equal((await call(port, `/api/v1/runs/${run.runId}/agent-config`, 'GET', ADMIN)).status, 401, 'a principal is not a run');
    assert.equal((await call(port, `/api/v1/runs/${run.runId}/agent-config`, 'GET', runs.reviewer.token)).status, 401, "the parent's token does not read the helper's config");
    assert.equal((await call(port, `/api/v1/runs/${run.runId}/agent-config`, 'GET', runs.other.token)).status, 401, "another agent's token does not read it");
    const start = (state.runtime as { started: Array<{ agentId: string; runEnv: Record<string, string> }> }).started.find((s) => s.agentId === run.agentId);
    assert.equal(start?.runEnv.FACTORY_MEMORY, 'false');
    await finishRun(state, run.runId, 'DONE', { actor: 'test' });
  });

  it('a helper run whose template is gone still gets 404 no_agent_configuration (the previous 404 for every helper)', async () => {
    const r = await spawn('reviewer', { subagent: 'juror', model: 'grok-4', prompt: 'x' });
    const run = state.runs.get(r.body.runId)!;
    const helperToken = await tokens.mint({ runId: run.runId, agentId: run.agentId });
    const saved = state.subagents!.get('juror')!;
    state.subagents!.delete('juror');
    try {
      const got = await call(port, `/api/v1/runs/${run.runId}/agent-config`, 'GET', helperToken);
      assert.equal(got.status, 404);
      assert.equal(got.body.error, 'no_agent_configuration');
    } finally {
      state.subagents!.set('juror', saved);
    }
    await finishRun(state, run.runId, 'DONE', { actor: 'test' });
  });

  it('GAP-573: a helper that works during a runtime rollout is left out of it and nothing of it is stored', async () => {
    const pinned = state.sharedRuntime;
    state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(registryDir, 'config')));
    try {
      const r = await spawn('reviewer', { subagent: 'juror', model: 'grok-4', prompt: 'x' });
      const id = state.runs.get(r.body.runId)!.agentId;
      const put = await call(port, '/api/v1/runtime', 'PUT', ADMIN, { wait: true, repo: 'BeerCanLabs/agent-factory', commit: 'b'.repeat(40), image: `runtime@sha256:${'b'.repeat(64)}` });
      assert.equal(put.status, 200, JSON.stringify(put.body));
      assert.deepEqual(put.body.results, []);
      assert.deepEqual((await call(port, '/api/v1/runtime', 'GET', ADMIN)).body.agents, []);
      assert.equal(state.agents.get(id)!.commit, 'a'.repeat(40), 'it goes on as it started');
      await migrateConfigs(state, state.agents.keys());
      assert.equal(state.configs.current(id), undefined);
      assert.ok(state.configs.current('reviewer'), 'an agent is still recorded');
      assert.ok(!readdirSync(registryDir).some((f) => f.includes('.helper.')), 'no registry record');
      assert.ok(!state.ledger.query().some((e) => e.agentId === id && e.action === 'CONFIG_VERSIONED'));
      await finishRun(state, r.body.runId, 'DONE', { actor: 'test' });
      assert.equal(state.agents.has(id), false);
    } finally {
      state.sharedRuntime = pinned;
      delete (state as any).configs;
    }
  });
});
