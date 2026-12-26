import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { MemoryRunStore, createRun, noopRuntime } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, wireSubscriptionRuntime, type FactoryState } from './app.js';
import { ModelStore } from './models.js';
import { IdentityLinkStore } from './identity-links.js';
import { ModelAccessStore, replaceWithDefault } from './model-access.js';

// §6.9 M6 (GAP-460, TSK-555): restricted models need an approval per agent.

const ADMIN = 'admin-m6-token';
const EGRESS = 'egress-m6-token';
const OWNER = 'owner-m6-token';
const OTHER = 'other-m6-token';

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
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

describe('M6 restricted models: replacing a model with the default (pure)', () => {
  it('M6(3): the default takes every slot the model held and joins the approved models', () => {
    const out = replaceWithDefault({ models: ['fable', 'haiku'], currentModel: 'fable', primaryModel: 'fable', secondaryModel: 'haiku' }, 'fable', 'sonnet');
    assert.equal(out.replacedBy, 'sonnet');
    assert.deepEqual(out.policy.models, ['haiku', 'sonnet']);
    assert.equal(out.policy.currentModel, 'sonnet');
    assert.equal(out.policy.primaryModel, 'sonnet');
    assert.equal(out.policy.secondaryModel, 'haiku');
  });

  it('M6(3): a secondary that would equal the primary is cleared', () => {
    const out = replaceWithDefault({ models: ['haiku', 'fable'], currentModel: 'haiku', primaryModel: 'haiku', secondaryModel: 'fable' }, 'fable', 'haiku');
    assert.deepEqual(out.policy.models, ['haiku']);
    assert.equal(out.policy.secondaryModel, undefined);
    assert.equal(out.policy.currentModel, 'haiku');
  });

  it('M6(3): with no default the M2 unapproval transitions apply', () => {
    const out = replaceWithDefault({ models: ['fable', 'haiku'], currentModel: 'fable', primaryModel: 'fable', secondaryModel: 'haiku' }, 'fable', undefined);
    assert.equal(out.replacedBy, undefined);
    assert.deepEqual(out.policy.models, ['haiku']);
    assert.equal(out.policy.currentModel, 'haiku');
    assert.equal(out.policy.primaryModel, 'haiku');
  });

  it('M6(3): a legacy policy with no slots gets the default where the model was first', () => {
    const out = replaceWithDefault({ models: ['fable', 'haiku'] }, 'fable', 'sonnet');
    assert.equal(out.policy.currentModel, 'sonnet');
    assert.equal(out.policy.primaryModel, 'sonnet');
  });
});

describe('M6 restricted models need an approval per agent (E2E)', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  let tmp: string;
  let state: FactoryState;
  let ledger: MemoryLedger;

  const actions = () => ledger.query({}).map((e: any) => e.action ?? e.payload?.action);
  const approvalFor = async (agentId: string, model: string) => {
    const list = await call(port, '/api/v1/approvals?state=pending', 'GET', ADMIN);
    return (list.body as any[]).find((a) => a.agentId === agentId && a.change?.type === 'model-access' && a.change.model === model);
  };

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'model-access-e2e-'));
    ledger = new MemoryLedger();
    const modelStore = new ModelStore(join(tmp, 'catalog.json'), {
      haiku: { provider: 'bedrockConverse', id: 'haiku-id', price: { inputPerMTok: 1, outputPerMTok: 5 } },
      sonnet: { provider: 'bedrockConverse', id: 'sonnet-id', price: { inputPerMTok: 3, outputPerMTok: 15 } },
      fable: { provider: 'bedrockConverse', id: 'fable-id', price: { inputPerMTok: 30, outputPerMTok: 150 } },
    }, 'haiku');
    state = {
      agents: new Map([
        ['ada', { id: 'ada', name: 'Ada', repo: 'https://example.com/ada', state: 'SLEEPING', category: 'agent', owners: ['token:alice'], model: 'fable', approvedModels: ['fable', 'sonnet'] } as any],
        ['bea', { id: 'bea', name: 'Bea', repo: 'https://example.com/bea', state: 'SLEEPING', category: 'agent', owners: ['token:bob'] } as any],
      ]),
      modelStore,
      modelCatalog: modelStore.toEgressCatalog(),
      modelAccess: new ModelAccessStore(join(tmp, 'access.json')),
      registryDir: tmp,
      ledger,
      policies: new PolicyStore(join(tmp, 'policies')),
      approvals: new ApprovalStore(join(tmp, 'approvals')),
      identityLinks: new IdentityLinkStore(join(tmp, 'identity')),
      runs: new MemoryRunStore(),
      runtime: noopRuntime(),
      runTokens: undefined,
      callbacks: {} as any,
      providers: [],
      spend: SpendTracker.fromLedger([], () => true),
      version: '0.1.0',
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'egress', token: EGRESS, roles: ['gatekeeper-egress'] },
        { name: 'alice', token: OWNER, roles: ['viewer'] },
        { name: 'bob', token: OTHER, roles: ['viewer'] },
      ]),
    };
    // Ada uses fable today; Bea does too.
    state.policies.set('ada', { routes: [], models: ['fable', 'sonnet'], currentModel: 'fable', primaryModel: 'fable', secondaryModel: 'sonnet' });
    state.policies.set('bea', { routes: [], models: ['fable'], currentModel: 'fable', primaryModel: 'fable' });
    cp = createFactoryServer(state);
    port = await listen(cp);
  });

  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(tmp, { recursive: true, force: true });
  });

  it('M6(3): only an admin marks a model restricted; agents using it get the default and their owners a warning', async () => {
    const denied = await call(port, '/api/v1/models/fable/restricted', 'PUT', OWNER, { restricted: true });
    assert.equal(denied.status, 403);

    const res = await call(port, '/api/v1/models/fable/restricted', 'PUT', ADMIN, { restricted: true });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual([...res.body.movedAgents].sort(), ['ada', 'bea']);

    const ada = state.policies.get('ada');
    assert.deepEqual(ada.models, ['sonnet', 'haiku']);
    assert.equal(ada.currentModel, 'haiku');
    assert.equal(ada.primaryModel, 'haiku');
    assert.equal(ada.secondaryModel, 'sonnet');
    assert.equal(state.policies.get('bea').currentModel, 'haiku');

    const view = await call(port, '/api/v1/agents/ada/model-access', 'GET', OWNER);
    assert.equal(view.status, 200, JSON.stringify(view.body));
    assert.deepEqual(view.body.restrictedModels, ['fable']);
    assert.equal(view.body.notices.length, 1);
    assert.equal(view.body.notices[0].model, 'fable');
    assert.equal(view.body.notices[0].replacedBy, 'haiku');
    assert.equal(view.body.notices[0].reason, 'restricted');

    const adaRecord = state.agents.get('ada') as any;
    assert.equal(adaRecord.model, 'haiku', "the agent's own record follows its policy");
    assert.deepEqual(adaRecord.approvedModels, ['sonnet']);

    const a = actions();
    assert.ok(a.includes('MODEL_RESTRICTED'));
    assert.equal(a.filter((x: string) => x === 'MODEL_REPLACED').length, 2);
    assert.ok(state.modelCatalog?.fable?.restricted, 'the egress catalog carries the mark');
  });

  it('M6(3): a restricted model cannot be the default, and the default cannot be restricted', async () => {
    const asDefault = await call(port, '/api/v1/models/default', 'PUT', ADMIN, { model: 'fable' });
    assert.equal(asDefault.status, 409);
    assert.equal(asDefault.body.error, 'default_restricted');
    const restrictDefault = await call(port, '/api/v1/models/haiku/restricted', 'PUT', ADMIN, { restricted: true });
    assert.equal(restrictDefault.status, 409);
    assert.equal(restrictDefault.body.error, 'default_restricted');
  });

  it('M6(2): without access an owner, and an admin, cannot put it in a slot or the policy', async () => {
    const owner = await call(port, '/api/v1/agents/ada/models', 'PUT', OWNER, { approvedModels: ['haiku', 'fable'], currentModel: 'fable' });
    assert.equal(owner.status, 403, JSON.stringify(owner.body));
    assert.equal(owner.body.error, 'model_restricted');
    const admin = await call(port, '/api/v1/agents/ada/models', 'PUT', ADMIN, { approvedModels: ['haiku', 'fable'] });
    assert.equal(admin.status, 403);
    assert.equal(admin.body.error, 'model_restricted');
    const policy = await call(port, '/api/v1/agents/ada/policy', 'PUT', ADMIN, { routes: [], models: ['haiku', 'fable'] });
    assert.equal(policy.status, 403, JSON.stringify(policy.body));
    assert.equal(policy.body.error, 'model_restricted');
  });

  it('M6(2): the global policy, a failover and a run pin refuse it too', async () => {
    const global = await call(port, '/api/v1/policies/budget', 'PUT', ADMIN, { routes: [], models: ['haiku', 'fable'] });
    assert.equal(global.status, 403, JSON.stringify(global.body));
    assert.equal(global.body.error, 'model_restricted');

    const run = state.runs.create({ agentId: 'ada', state: 'WORKING', actor: 'token:alice', trigger: 'manual' } as any);
    const failover = await call(port, `/api/v1/gatekeeper-egress/runs/${run.runId}/failover`, 'POST', EGRESS, { toModel: 'fable' });
    assert.equal(failover.status, 403, JSON.stringify(failover.body));
    assert.equal(failover.body.error, 'model_restricted');

    wireSubscriptionRuntime(state);
    const pinned = await createRun(state as any, 'ada', { actor: 'token:alice', trigger: 'manual', model: 'fable' } as any);
    assert.equal(pinned.status, 403, JSON.stringify(pinned.body));
    assert.equal((pinned.body as any).error, 'model_restricted');
  });

  it('M6(1): the owner asks with a use case; the request waits in Approvals and only an admin decides it', async () => {
    const noUseCase = await call(port, '/api/v1/agents/ada/model-access', 'POST', OWNER, { model: 'fable' });
    assert.equal(noUseCase.status, 400);
    assert.equal(noUseCase.body.error, 'use_case_required');
    const notRestricted = await call(port, '/api/v1/agents/ada/model-access', 'POST', OWNER, { model: 'sonnet', useCase: 'x' });
    assert.equal(notRestricted.status, 409);
    const stranger = await call(port, '/api/v1/agents/ada/model-access', 'POST', OTHER, { model: 'fable', useCase: 'Long contract reviews' });
    assert.equal(stranger.status, 403);

    const asked = await call(port, '/api/v1/agents/ada/model-access', 'POST', OWNER, { model: 'fable', useCase: 'Long contract reviews' });
    assert.equal(asked.status, 201, JSON.stringify(asked.body));
    const again = await call(port, '/api/v1/agents/ada/model-access', 'POST', OWNER, { model: 'fable', useCase: 'Long contract reviews' });
    assert.equal(again.status, 200);
    assert.equal(again.body.approvalId, asked.body.approvalId);
    assert.ok(actions().includes('MODEL_ACCESS_REQUESTED'));

    const item = await approvalFor('ada', 'fable');
    assert.ok(item, 'the request is listed for an admin');
    assert.equal(item.change.useCase, 'Long contract reviews');

    const ownerList = await call(port, '/api/v1/approvals?state=pending', 'GET', OWNER);
    const mine = (ownerList.body as any[]).find((a) => a.approvalId === asked.body.approvalId);
    assert.ok(mine, 'the owner sees their own request waiting');
    assert.equal(mine.change?.useCase, 'Long contract reviews');

    const ownerDecides = await call(port, `/api/v1/approvals/${asked.body.approvalId}`, 'POST', OWNER, { decision: 'approve' });
    assert.equal(ownerDecides.status, 403, 'an owner never approves their own access');

    const approved = await call(port, `/api/v1/approvals/${asked.body.approvalId}`, 'POST', ADMIN, { decision: 'approve', notes: 'For contracts only' });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.applied, true);
    assert.ok(actions().includes('MODEL_ACCESS_APPROVED'));

    const view = await call(port, '/api/v1/agents/ada/model-access', 'GET', OWNER);
    assert.equal(view.body.access.length, 1);
    assert.equal(view.body.access[0].useCase, 'Long contract reviews');
    assert.equal(view.body.pending.length, 0);
  });

  it('M6(2): with access the owner picks it as usual, and the warning is cleared', async () => {
    const set = await call(port, '/api/v1/agents/ada/models', 'PUT', OWNER, { approvedModels: ['haiku', 'sonnet', 'fable'], currentModel: 'fable', primaryModel: 'fable' });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.equal(state.policies.get('ada').currentModel, 'fable');
    const view = await call(port, '/api/v1/agents/ada/model-access', 'GET', OWNER);
    assert.equal(view.body.notices.length, 0);
    // Bea has no access: still refused.
    const bea = await call(port, '/api/v1/agents/bea/models', 'PUT', OTHER, { approvedModels: ['haiku', 'fable'] });
    assert.equal(bea.status, 403);
  });

  it('M6(4): the egress is told which restricted models each agent may use', async () => {
    const adaRun = state.runs.create({ agentId: 'ada', state: 'WORKING', actor: 'token:alice', trigger: 'manual' } as any);
    const beaRun = state.runs.create({ agentId: 'bea', state: 'WORKING', actor: 'token:bob', trigger: 'manual' } as any);
    const ada = await call(port, `/api/v1/gatekeeper-egress/runs/${adaRun.runId}`, 'GET', EGRESS);
    assert.equal(ada.status, 200, JSON.stringify(ada.body));
    assert.deepEqual(ada.body.modelAccess, ['fable']);
    const bea = await call(port, `/api/v1/gatekeeper-egress/runs/${beaRun.runId}`, 'GET', EGRESS);
    assert.deepEqual(bea.body.modelAccess, []);
  });

  it('M6(1): a denied request is ledgered and grants nothing', async () => {
    const asked = await call(port, '/api/v1/agents/bea/model-access', 'POST', OTHER, { model: 'fable', useCase: 'Everything' });
    assert.equal(asked.status, 201, JSON.stringify(asked.body));
    const denied = await call(port, `/api/v1/approvals/${asked.body.approvalId}`, 'POST', ADMIN, { decision: 'reject', notes: 'Use Sonnet' });
    assert.equal(denied.status, 200);
    assert.ok(actions().includes('MODEL_ACCESS_DENIED'));
    assert.equal(state.modelAccess!.has('bea', 'fable'), false);
  });

  it('M6(3): an admin revokes access; the default takes its place and the owner is warned', async () => {
    const ownerRevokes = await call(port, '/api/v1/agents/ada/model-access/fable', 'DELETE', OWNER);
    assert.equal(ownerRevokes.status, 403);
    const all = await call(port, '/api/v1/model-access', 'GET', ADMIN);
    assert.equal(all.body.access.length, 1);

    const revoked = await call(port, '/api/v1/agents/ada/model-access/fable', 'DELETE', ADMIN);
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    assert.equal(revoked.body.moved, true);
    const ada = state.policies.get('ada');
    assert.ok(!ada.models?.includes('fable'));
    assert.equal(ada.currentModel, 'haiku');
    assert.ok(actions().includes('MODEL_ACCESS_REVOKED'));
    const view = await call(port, '/api/v1/agents/ada/model-access', 'GET', OWNER);
    assert.equal(view.body.notices.at(-1).reason, 'access-revoked');
  });

  it('M6(3): unmarking keeps recorded approvals and is ledgered', async () => {
    state.modelAccess!.grant({ agentId: 'bea', model: 'fable', useCase: 'kept', requestedBy: 'token:bob', approvedBy: 'token:admin', approvedAt: new Date().toISOString() });
    const res = await call(port, '/api/v1/models/fable/restricted', 'PUT', ADMIN, { restricted: false });
    assert.equal(res.status, 200);
    assert.ok(actions().includes('MODEL_UNRESTRICTED'));
    assert.equal(state.modelAccess!.has('bea', 'fable'), true);
    assert.equal(state.modelCatalog?.fable?.restricted, undefined);
  });
});
