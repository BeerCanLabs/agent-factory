// GAP-552 (§6.9 M2): the owner may choose an approved model for scheduled, background and helper work.
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { RunTokens, bearerAuth } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { MemoryRunStore, createRun, finishRun, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createGatekeeperEgress, WORK_HEADER, type ControlClient } from '@beercanlabs/factory-gatekeeper';
import { ModelUpstreamError } from '@beercanlabs/factory-executive';
import { createFactoryServer, type FactoryState } from './app.js';

const ADMIN = 'work-models-admin'; // secret-scan:allow (test fixture)
const VIEWER = 'work-models-viewer'; // secret-scan:allow (test fixture)
const EGRESS = 'work-models-egress'; // secret-scan:allow (test fixture)
const SHA = '6'.repeat(40);
const MODELS = ['big', 'small', 'mini'];

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return (server.address() as { port: number }).port;
}

describe('M2: a model for each kind of work (GAP-552)', { concurrency: false }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-work-models-'));
  const tokens = new RunTokens('work-models-run-token-key-0123456789abcdef');
  let state: FactoryState;
  let cp: http.Server;
  let gk: http.Server;
  let cpPort = 0;
  let gkPort = 0;
  let down: string[] = [];

  const call = async (method: string, path: string, body?: unknown, token: string = ADMIN) => {
    const res = await fetch(`http://127.0.0.1:${cpPort}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const ask = async (run: Record<string, unknown>, headers: Record<string, string> = {}) => {
    const r = state.runs.create({ agentId: 'nova', state: 'WORKING', actor: 'test', ...run } as never);
    const token = await tokens.mint({ runId: r.runId, agentId: 'nova' });
    const res = await fetch(`http://127.0.0.1:${gkPort}/models/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }], model: 'mini' }),
    });
    const body = (await res.json()) as { model?: string; error?: string };
    // The ledger row is written after the answer is sent.
    for (let i = 0; i < 100 && !rowOf(r.runId); i++) await new Promise((x) => setTimeout(x, 5));
    return { status: res.status, model: body.model, error: body.error, row: rowOf(r.runId) };
  };
  const rowOf = (runId: string) => state.ledger.query({}).find((e) => e.runId === runId && e.type === 'llm');
  const setModels = (body: unknown, token?: string) => call('PUT', '/api/v1/agents/nova/models', body, token);

  before(async () => {
    const price = { inputPerMTok: 10, outputPerMTok: 10 };
    const catalog = {
      big: { provider: 'fake', id: 'big', price },
      small: { provider: 'fake', id: 'small', price: { inputPerMTok: 1, outputPerMTok: 1 } },
      mini: { provider: 'fake', id: 'mini', price },
      other: { provider: 'fake', id: 'other', price },
      free: { provider: 'fake', id: 'free', price: { inputPerMTok: 0, outputPerMTok: 0 } },
    };
    state = {
      agents: new Map(),
      registryDir: dir,
      ledger: new MemoryLedger(),
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'viewer', token: VIEWER, roles: ['viewer'] },
        { name: 'gatekeeper-egress', token: EGRESS, roles: ['operator', 'gatekeeper-egress'] },
      ]),
      version: '0.1.0',
      providers: [],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: tokens,
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      resolveCommit: async () => SHA,
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
      modelCatalog: catalog,
      defaultModel: 'big',
    } as unknown as FactoryState;
    state.agents.set('nova', { id: 'nova', name: 'Nova', state: 'IDLE', roles: [], requires: [], artifact: 'x' } as never);
    cp = createFactoryServer(state);
    cpPort = await listen(cp);
    const control: ControlClient = {
      runContext: async (runId) => {
        const r = await call('GET', `/api/v1/gatekeeper-egress/runs/${runId}`, undefined, EGRESS);
        return r.status === 200 ? r.body : null;
      },
      requestApproval: async () => { throw new Error('unused'); },
      consumeApproval: async () => false,
      ledger: async (e) => {
        const r = await call('POST', '/api/v1/ledger', e, EGRESS);
        assert.ok(r.status < 300, JSON.stringify(r.body));
      },
      modelFailover: async ({ runId, ...body }) => (await call('POST', `/api/v1/gatekeeper-egress/runs/${runId}/failover`, body, EGRESS)).body,
    };
    gk = createGatekeeperEgress({
      routes: [{ id: 'models', kind: 'models' }],
      prices: {},
      runTokens: tokens,
      control,
      providers: [],
      contextTtlMs: 0,
      modelCatalog: catalog as never,
      defaultModel: 'big',
      modelAdapters: {
        fake: {
          async complete(e) {
            if (down.includes(e.id)) throw new ModelUpstreamError(502, 'upstream_error', 'x', 500);
            return { content: 'ok', finishReason: 'stop', usage: { input: 1000, output: 1000 } } as never;
          },
        },
      },
    });
    gkPort = await listen(gk);
  });
  after(async () => {
    for (const s of [gk, cp]) await new Promise<void>((r) => s.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => {
    down = [];
    state.policies.set('nova', { routes: ['models'], models: MODELS, currentModel: 'big', primaryModel: 'big', secondaryModel: 'mini', budgetUsd: { perMonth: 50 } } as never);
  });

  it('M2 a schedule, a background task and a chat on one agent are served, and ledgered, on their own models', async () => {
    const set = await setModels({ modelsByWork: { schedule: 'small', background: 'mini' } });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.deepEqual(set.body.modelsByWork, { schedule: 'small', background: 'mini' });
    assert.deepEqual((await call('GET', '/api/v1/agents/nova/models')).body.modelsByWork, { schedule: 'small', background: 'mini' });

    const chat = await ask({ trigger: 'conversation' });
    const scheduled = await ask({ trigger: 'schedule' });
    const task = await ask({ trigger: 'conversation' }, { [WORK_HEADER]: 'background' });
    assert.deepEqual([chat.model, scheduled.model, task.model], ['big', 'small', 'mini']);
    assert.deepEqual([chat, scheduled, task].map((x) => [x.row?.model, x.row?.work]), [['big', 'conversation'], ['small', 'schedule'], ['mini', 'background']]);
  });

  it('M2 what a run is comes from its record: the call cannot make a scheduled run something else', async () => {
    await setModels({ modelsByWork: { schedule: 'small', background: 'mini' } });
    const r = await ask({ trigger: 'schedule' }, { [WORK_HEADER]: 'background' });
    assert.deepEqual([r.model, r.row?.work], ['small', 'schedule']);
    assert.equal((await ask({ trigger: 'conversation' }, { [WORK_HEADER]: 'schedule' })).model, 'big');
  });

  it('M2 with nothing chosen every kind of work runs on the current model', async () => {
    assert.equal((await ask({ trigger: 'schedule' })).model, 'big');
    assert.equal((await ask({ trigger: 'conversation' }, { [WORK_HEADER]: 'background' })).model, 'big');
  });

  it('M2 a run that names its model keeps it', async () => {
    await setModels({ modelsByWork: { schedule: 'small' } });
    assert.equal((await ask({ trigger: 'schedule', model: 'mini' })).model, 'mini');
  });

  it('M2 only an approved model can be chosen, and only by someone who may set models', async () => {
    assert.equal((await setModels({ modelsByWork: { schedule: 'other' } })).status, 400, 'offered, not approved');
    assert.equal((await setModels({ modelsByWork: { schedule: 'nowhere' } })).body.error, 'model_not_offered');
    assert.equal((await setModels({ modelsByWork: { chat: 'small' } })).status, 400);
    assert.equal((await setModels({ modelsByWork: ['small'] })).status, 400);
    assert.equal((await setModels({ modelsByWork: { schedule: 'small' } }, VIEWER)).status, 403);
    assert.equal(state.policies.get('nova').modelsByWork, undefined);
  });

  it('M2 one choice changes alone, null clears it, and removing the model clears it', async () => {
    await setModels({ modelsByWork: { schedule: 'small', background: 'small', helper: 'mini' } });
    await setModels({ modelsByWork: { background: null } });
    await setModels({ currentModel: 'mini' });
    assert.deepEqual(state.policies.get('nova').modelsByWork, { schedule: 'small', helper: 'mini' });
    assert.equal((await setModels({ approvedModels: ['big', 'mini'] })).status, 200);
    assert.deepEqual(state.policies.get('nova').modelsByWork, { helper: 'mini' });
    assert.equal((await ask({ trigger: 'schedule' })).model, 'mini', 'the current model serves it');
    // A policy saved without naming the choices keeps those that are still approved.
    assert.equal((await call('PUT', '/api/v1/agents/nova/policy', { routes: ['models'], models: ['big', 'mini'] })).status, 200);
    assert.deepEqual(state.policies.get('nova').modelsByWork, { helper: 'mini' });
  });

  it('M2 when the chosen model does not answer the current one does, and the agent keeps both choices', async () => {
    await setModels({ modelsByWork: { schedule: 'small' } });
    down = ['small'];
    const r = await ask({ trigger: 'schedule' });
    assert.equal(r.model, 'big');
    const pol = state.policies.get('nova');
    assert.deepEqual([pol.currentModel, pol.modelsByWork], ['big', { schedule: 'small' }]);
    const failover = () => state.ledger.query({}).filter((e) => e.action === 'MODEL_FAILOVER').at(-1);
    for (let i = 0; i < 100 && !failover(); i++) await new Promise((x) => setTimeout(x, 5));
    const moved = failover()!;
    assert.deepEqual([moved.requestedModel, moved.model], ['small', 'big']);
  });

  it('M2 when the current model fails too, the agent moves on as it always did', async () => {
    await setModels({ modelsByWork: { schedule: 'small' } });
    down = ['small', 'big'];
    assert.equal((await ask({ trigger: 'schedule' })).model, 'mini');
    const pol = state.policies.get('nova');
    assert.deepEqual([pol.currentModel, pol.modelsByWork], ['mini', { schedule: 'small' }]);
  });

  it('an agent with no budget left still starts a scheduled run whose chosen model is free, and nothing else', async () => {
    state.policies.set('nova', { routes: ['models'], models: ['big', 'free'], currentModel: 'big', modelsByWork: { schedule: 'free' }, budgetUsd: { perDay: 0, perMonth: 0 } } as never);
    const start = async (trigger: string) => {
      const r = await createRun(state as never, 'nova', { actor: 'test', trigger });
      const body = r.body as { runId?: string; error?: string };
      if (body.runId) await finishRun(state as never, body.runId, 'DONE', { actor: 'test' });
      return body.error;
    };
    assert.equal(await start('conversation'), 'budget_exceeded');
    assert.equal(await start('schedule'), undefined);
  });
});
