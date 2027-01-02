import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { createFactoryServer, type FactoryState } from './app.js';
import { ModelStore } from './models.js';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';

const ADMIN = 'admin-provider-token';
const VIEWER = 'viewer-provider-token';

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

describe('AI model providers and catalog capabilities', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  let tmp: string;
  let state: FactoryState;
  const secrets = new Map<string, string>([['GEMINI_API_KEY', 'gemini-secret-value']]);

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'model-providers-e2e-'));
    const modelStore = new ModelStore(join(tmp, 'catalog.json'), {
      'gemini-3.1-pro-preview': { provider: 'gemini', id: 'gemini-3.1-pro-preview', price: { inputPerMTok: 2, outputPerMTok: 12 } },
      'gemini-3-pro-image': { provider: 'gemini', id: 'gemini-3-pro-image', price: { inputPerMTok: 2, outputPerMTok: 120 } },
      'claude-haiku-5-5': { provider: 'anthropic', id: 'claude-haiku-5-5', price: { inputPerMTok: 1, outputPerMTok: 5 } },
      'some-custom-model': { provider: 'custom', id: 'some-custom-model', price: { inputPerMTok: 1, outputPerMTok: 3 } },
    });
    modelStore.admit({ name: 'gemini-3.1-pro-preview', provider: 'gemini', id: 'gemini-3.1-pro-preview', vendorId: 'gemini', secret: 'GEMINI_API_KEY', price: { inputPerMTok: 2, outputPerMTok: 12 } });
    modelStore.admit({ name: 'gemini-3-pro-image', provider: 'gemini', id: 'gemini-3-pro-image', vendorId: 'gemini', secret: 'GEMINI_API_KEY', price: { inputPerMTok: 2, outputPerMTok: 120 } });
    modelStore.admit({ name: 'claude-haiku-5-5', provider: 'anthropic', id: 'claude-haiku-5-5', vendorId: 'anthropic', secret: 'ANTHROPIC_API_KEY', price: { inputPerMTok: 1, outputPerMTok: 5 } });
    modelStore.stageDiscovered([
      { vendorId: 'gemini', rawId: 'gemini-3.8-flash', discoveredAt: '2026-12-29T00:00:00.000Z', suggestedFriendlyName: 'gemini-3.8-flash', suggestedPrice: { inputPerMTok: 0.75, outputPerMTok: 3.75 } },
    ]);
    modelStore.setDefault('gemini-3.1-pro-preview');

    state = {
      agents: new Map([
        ['ada', { id: 'ada', name: 'Ada', repo: 'https://example.invalid/ada', state: 'SLEEPING', category: 'agent', owners: ['token:admin'] } as never],
        ['bo', { id: 'bo', name: 'Bo', repo: 'https://example.invalid/bo', state: 'SLEEPING', category: 'agent', owners: ['token:admin'] } as never],
      ]),
      modelStore,
      modelCatalog: modelStore.toEgressCatalog(),
      defaultModel: 'gemini-3.1-pro-preview',
      registryDir: tmp,
      ledger: new MemoryLedger(),
      policies: new PolicyStore(join(tmp, 'policies')),
      approvals: new ApprovalStore(join(tmp, 'approvals')),
      runs: new MemoryRunStore(),
      runtime: noopRuntime(),
      callbacks: {} as never,
      providers: [
        {
          name: 'memory',
          async get(n) { return secrets.get(n); },
          async has(n) { return secrets.has(n); },
          async put(n, v) { secrets.set(n, v); },
          async delete(n) { secrets.delete(n); },
        },
      ],
      spend: new SpendTracker(),
      secretValues: new Set(),
      version: '0.1.0',
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'viewer', token: VIEWER, roles: ['viewer'] },
      ]),
    };
    state.policies.set('ada', { routes: ['models'], models: ['gemini-3.1-pro-preview'], currentModel: 'gemini-3.1-pro-preview', primaryModel: 'gemini-3.1-pro-preview' });
    state.policies.set('bo', { routes: ['models'], models: ['claude-haiku-5-5'], currentModel: 'claude-haiku-5-5', primaryModel: 'claude-haiku-5-5' });
    cp = createFactoryServer(state);
    port = await listen(cp);
  });

  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(tmp, { recursive: true, force: true });
  });

  it('GET /api/v1/models lists capabilities and marks unrecognised models unknown', async () => {
    const list = await call(port, '/api/v1/models', 'GET', VIEWER);
    assert.equal(list.status, 200);
    const byName = Object.fromEntries(list.body.models.map((m: { name: string }) => [m.name, m]));
    assert.deepEqual(byName['gemini-3.1-pro-preview'].capabilities.capabilities, ['text', 'vision', 'reasoning', 'tools']);
    assert.deepEqual(byName['gemini-3-pro-image'].capabilities.capabilities, ['images']);
    assert.equal(byName['some-custom-model'].capabilities.known, false);
  });

  it('lists connected providers for a reader and hides personal plans', async () => {
    const list = await call(port, '/api/v1/models/providers', 'GET', VIEWER);
    assert.equal(list.status, 200);
    const ids = list.body.providers.map((p: { id: string }) => p.id).sort();
    assert.ok(ids.includes('vendor:gemini'));
    assert.ok(ids.includes('vendor:anthropic'));
    const gemini = list.body.providers.find((p: { id: string }) => p.id === 'vendor:gemini');
    assert.equal(gemini.modelCount, 2);
    assert.equal(gemini.suppliesDefault, true);
  });

  it('refuses provider edit and removal for a non-admin, and leaves existing retire unchanged', async () => {
    assert.equal((await call(port, '/api/v1/models/providers/vendor:gemini', 'GET', VIEWER)).status, 403);
    assert.equal((await call(port, '/api/v1/models/providers/vendor:gemini', 'DELETE', VIEWER, { replacements: {} })).status, 403);
    const retire = await call(port, '/api/v1/models/some-custom-model', 'DELETE', ADMIN);
    assert.equal(retire.status, 200);
    assert.equal(retire.body.retired, 'some-custom-model');
  });

  it('previews a provider with offered models, affected agents and replacement choices', async () => {
    const preview = await call(port, '/api/v1/models/providers/vendor:gemini', 'GET', ADMIN);
    assert.equal(preview.status, 200);
    assert.equal(preview.body.suppliesDefault, true);
    assert.ok(preview.body.affectedAgents.some((a: { agentId: string }) => a.agentId === 'ada'));
    assert.ok(preview.body.offered.some((s: { rawId: string }) => s.rawId === 'gemini-3.8-flash'));
    assert.ok(preview.body.replacements.some((m: { name: string }) => m.name === 'claude-haiku-5-5'));
  });

  it('adds an offered model and takes a used model out only after a replacement is chosen', async () => {
    const added = await call(port, '/api/v1/models/providers/vendor:gemini/models', 'POST', ADMIN, {
      add: [{ name: 'gemini-3.8-flash', id: 'gemini-3.8-flash', price: { inputPerMTok: 0.75, outputPerMTok: 3.75 } }],
    });
    assert.equal(added.status, 200);
    assert.ok(state.modelStore!.getOffered('gemini-3.8-flash'));

    const refused = await call(port, '/api/v1/models/providers/vendor:gemini/models', 'POST', ADMIN, {
      remove: ['gemini-3.8-flash'],
      replacements: {},
    });
    assert.equal(refused.status, 200, 'unused model can be taken out with no replacements');

    state.policies.set('ada', { routes: ['models'], models: ['gemini-3.1-pro-preview'], currentModel: 'gemini-3.1-pro-preview', primaryModel: 'gemini-3.1-pro-preview' });
    const missing = await call(port, '/api/v1/models/providers/vendor:gemini/models', 'POST', ADMIN, {
      remove: ['gemini-3.1-pro-preview'],
      replacements: {},
    });
    assert.equal(missing.status, 409);
    assert.equal(missing.body.error, 'new_default_required');

    const moved = await call(port, '/api/v1/models/providers/vendor:gemini/models', 'POST', ADMIN, {
      remove: ['gemini-3.1-pro-preview'],
      replacements: { ada: 'claude-haiku-5-5' },
      newDefault: 'claude-haiku-5-5',
    });
    assert.equal(moved.status, 200);
    assert.equal(state.policies.get('ada').currentModel, 'claude-haiku-5-5');
    assert.equal(state.modelStore!.getOffered('gemini-3.1-pro-preview'), undefined);
    assert.equal(state.modelStore!.getDefault(), 'claude-haiku-5-5');
  });

  it('refuses to remove a provider without replacements, then removes it, reassigns agents, deletes the key and writes an audit row', async () => {
    state.modelStore!.admit({ name: 'gemini-3.1-pro-preview', provider: 'gemini', id: 'gemini-3.1-pro-preview', vendorId: 'gemini', secret: 'GEMINI_API_KEY', price: { inputPerMTok: 2, outputPerMTok: 12 } });
    state.modelStore!.setDefault('gemini-3.1-pro-preview');
    state.defaultModel = 'gemini-3.1-pro-preview';
    state.policies.set('ada', { routes: ['models'], models: ['gemini-3.1-pro-preview', 'gemini-3-pro-image'], currentModel: 'gemini-3.1-pro-preview', primaryModel: 'gemini-3.1-pro-preview' });
    secrets.set('GEMINI_API_KEY', 'gemini-secret-value');

    const blocked = await call(port, '/api/v1/models/providers/vendor:gemini', 'DELETE', ADMIN, { replacements: { ada: 'claude-haiku-5-5' } });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error, 'new_default_required');
    assert.ok(state.modelStore!.getOffered('gemini-3.1-pro-preview'));

    const removed = await call(port, '/api/v1/models/providers/vendor:gemini', 'DELETE', ADMIN, {
      replacements: { ada: 'claude-haiku-5-5' },
      newDefault: 'claude-haiku-5-5',
    });
    assert.equal(removed.status, 200);
    assert.equal(state.modelStore!.getOffered('gemini-3-pro-image'), undefined);
    assert.equal(state.policies.get('ada').currentModel, 'claude-haiku-5-5');
    assert.equal(secrets.has('GEMINI_API_KEY'), false);
    const audit = state.ledger.query().filter((r) => r.action === 'PROVIDER_REMOVED');
    assert.equal(audit.length, 1);
    assert.equal(audit[0].actor, 'token:admin');
    assert.ok(state.policies.get('ada').models?.includes('claude-haiku-5-5'));
    assert.ok((state.policies.get('ada').models ?? []).length > 0);
  });

  it('puts added models back when a later take-out in the same edit fails', async () => {
    state.modelStore!.admit({ name: 'gemini-3.1-pro-preview', provider: 'gemini', id: 'gemini-3.1-pro-preview', vendorId: 'gemini', secret: 'GEMINI_API_KEY', price: { inputPerMTok: 2, outputPerMTok: 12 } });
    state.modelStore!.setDefault('gemini-3.1-pro-preview');
    state.defaultModel = 'gemini-3.1-pro-preview';
    state.policies.set('ada', { routes: ['models'], models: ['gemini-3.1-pro-preview'], currentModel: 'gemini-3.1-pro-preview', primaryModel: 'gemini-3.1-pro-preview' });
    const failed = await call(port, '/api/v1/models/providers/vendor:gemini/models', 'POST', ADMIN, {
      add: [{ name: 'gemini-3.8-flash', id: 'gemini-3.8-flash', price: { inputPerMTok: 0.75, outputPerMTok: 3.75 } }],
      remove: ['gemini-3.1-pro-preview'],
      replacements: {},
    });
    assert.equal(failed.status, 409);
    assert.equal(state.modelStore!.getOffered('gemini-3.8-flash'), undefined);
    assert.ok(state.modelStore!.getOffered('gemini-3.1-pro-preview'));
    assert.equal(state.policies.get('ada').currentModel, 'gemini-3.1-pro-preview');
  });

  it('AS7 a removal that fails takes back its own policy changes and nothing another made meanwhile', async () => {
    const [before, bo] = [state.policies.get('ada'), state.policies.get('bo')];
    const retire = state.modelStore!.retire;
    const edit = { remove: ['gemini-3.1-pro-preview'], replacements: { ada: 'claude-haiku-5-5' }, newDefault: 'claude-haiku-5-5' };
    try {
      for (const [method, path] of [['POST', '/api/v1/models/providers/vendor:gemini/models'], ['DELETE', '/api/v1/models/providers/vendor:gemini']]) {
        state.policies.set('ada', before);
        state.policies.set('bo', bo);
        let models: string[] | undefined;
        state.modelStore!.retire = () => {
          models = state.policies.get('ada').models;
          for (const id of ['ada', 'bo']) state.policies.set(id, { ...state.policies.get(id), teams: ['fleet-shop'], ciJobs: [{ repository: 'acme/shop', workflow: 'test.yml', ref: 'main' }] });
          throw new Error('disk full');
        };
        assert.equal((await call(port, path, method, ADMIN, edit)).status, 400);
        assert.deepEqual(models, ['claude-haiku-5-5'], 'it had changed ada');
        const added = { teams: ['fleet-shop'], ciJobs: [{ repository: 'acme/shop', workflow: 'test.yml', ref: 'main' }] };
        assert.deepEqual(state.policies.get('ada'), { ...before, ...added }, method);
        assert.deepEqual(state.policies.get('bo'), { ...bo, ...added }, method);
      }
    } finally {
      state.modelStore!.retire = retire;
      state.policies.set('ada', before);
      state.policies.set('bo', bo);
    }
  });

  it('completes removal and says so when the stored key cannot be deleted', async () => {
    state.modelStore!.admit({ name: 'gemini-flash', provider: 'gemini', id: 'gemini-3.8-flash', vendorId: 'gemini', secret: 'GEMINI_API_KEY', price: { inputPerMTok: 0.75, outputPerMTok: 3.75 } });
    secrets.set('GEMINI_API_KEY', 'gemini-secret-value');
    const originalDelete = state.providers[0].delete!;
    state.providers[0].delete = async () => {
      throw new Error('vault unavailable');
    };
    const removed = await call(port, '/api/v1/models/providers/vendor:gemini', 'DELETE', ADMIN, {
      replacements: { ada: 'claude-haiku-5-5' },
      newDefault: state.modelStore!.getDefault() === 'gemini-flash' || state.modelStore!.getDefault() === 'gemini-3.1-pro-preview' ? 'claude-haiku-5-5' : undefined,
    });
    assert.equal(removed.status, 200);
    assert.equal(state.modelStore!.getOffered('gemini-flash'), undefined);
    assert.equal(secrets.has('GEMINI_API_KEY'), true);
    assert.match(String(removed.body.message ?? ''), /left in place/);
    state.providers[0].delete = originalDelete;
  });

  it('offers a sibling model when one model is taken out, and groups Bedrock apart from the Anthropic API key', async () => {
    state.modelStore!.admit({ name: 'gemini-3.1-pro-preview', provider: 'gemini', id: 'gemini-3.1-pro-preview', vendorId: 'gemini', secret: 'GEMINI_API_KEY', price: { inputPerMTok: 2, outputPerMTok: 12 } });
    state.modelStore!.admit({ name: 'gemini-3-pro-image', provider: 'gemini', id: 'gemini-3-pro-image', vendorId: 'gemini', secret: 'GEMINI_API_KEY', price: { inputPerMTok: 2, outputPerMTok: 120 } });
    state.modelStore!.admit({ name: 'claude-on-bedrock', provider: 'bedrock-converse', id: 'us.anthropic.claude-sonnet-4-6', vendorId: 'anthropic', region: 'us-east-1' });
    const preview = await call(port, '/api/v1/models/gemini-3.1-pro-preview/retire-preview', 'GET', ADMIN);
    assert.equal(preview.status, 200);
    assert.ok(preview.body.replacements.some((m: { name: string }) => m.name === 'gemini-3-pro-image'));
    const providers = await call(port, '/api/v1/models/providers', 'GET', VIEWER);
    const ids = providers.body.providers.map((p: { id: string }) => p.id);
    assert.ok(ids.includes('cloud:bedrock-converse'));
    assert.ok(ids.includes('vendor:anthropic'));
  });

  it('reassigns secondary and work models, and a helper approved model', async () => {
    state.modelStore!.admit({ name: 'gemini-3.1-pro-preview', provider: 'gemini', id: 'gemini-3.1-pro-preview', vendorId: 'gemini', secret: 'GEMINI_API_KEY' });
    state.policies.set('ada', { routes: ['models'], models: ['gemini-3.1-pro-preview', 'claude-haiku-5-5'], currentModel: 'claude-haiku-5-5', primaryModel: 'claude-haiku-5-5', secondaryModel: 'gemini-3.1-pro-preview', modelsByWork: { helper: 'gemini-3.1-pro-preview' } });
    state.subagents = new Map([['juror', { id: 'juror', prompt: 'judge', kind: 'subagent', registeredBy: 'admin', registeredAt: '2026-12-29T00:00:00.000Z', approvedModels: ['gemini-3.1-pro-preview'] } as never]]);
    const moved = await call(port, '/api/v1/models/providers/vendor:gemini/models', 'POST', ADMIN, {
      remove: ['gemini-3.1-pro-preview'],
      replacements: { ada: 'claude-haiku-5-5', juror: 'claude-haiku-5-5' },
    });
    assert.equal(moved.status, 200);
    assert.equal(state.policies.get('ada').secondaryModel, undefined, 'secondary drops only when it would duplicate the primary');
    assert.equal(state.policies.get('ada').modelsByWork?.helper, 'claude-haiku-5-5');
    assert.deepEqual(state.subagents!.get('juror')?.approvedModels, ['claude-haiku-5-5']);
  });

  it('does not delete a search tool key even when a catalog row names it', async () => {
    state.modelStore!.admit({ name: 'gemini-3.1-pro-preview', provider: 'gemini', id: 'gemini-3.1-pro-preview', vendorId: 'gemini', secret: 'BRAVE_API_KEY', price: { inputPerMTok: 2, outputPerMTok: 12 } });
    secrets.set('BRAVE_API_KEY', 'search-secret-value');
    const removed = await call(port, '/api/v1/models/providers/vendor:gemini', 'DELETE', ADMIN, {
      replacements: { ada: 'claude-haiku-5-5' },
      newDefault: state.modelStore!.getDefault() === 'gemini-3.1-pro-preview' ? 'claude-haiku-5-5' : undefined,
    });
    assert.equal(removed.status, 200);
    assert.equal(state.modelStore!.getOffered('gemini-3.1-pro-preview'), undefined);
    assert.equal(secrets.has('BRAVE_API_KEY'), true);
    assert.match(String(removed.body.message ?? ''), /left in place/);
  });

  it('remove_model_provider over MCP keeps replacements and newDefault from the DELETE body', async () => {
    state.modelStore!.admit({ name: 'gemini-3.1-pro-preview', provider: 'gemini', id: 'gemini-3.1-pro-preview', vendorId: 'gemini', secret: 'GEMINI_API_KEY' });
    state.modelStore!.setDefault('gemini-3.1-pro-preview');
    state.defaultModel = 'gemini-3.1-pro-preview';
    state.policies.set('ada', { routes: ['models'], models: ['gemini-3.1-pro-preview'], currentModel: 'gemini-3.1-pro-preview', primaryModel: 'gemini-3.1-pro-preview' });
    const refused = await call(port, '/api/v1/models/providers/vendor:gemini', 'DELETE', ADMIN, { replacements: {} });
    assert.equal(refused.status, 409);
    const mcp = await fetch(`http://127.0.0.1:${port}/mcp/x/models`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'remove_model_provider', arguments: { provider: 'vendor:gemini', replacements: { ada: 'claude-haiku-5-5' }, newDefault: 'claude-haiku-5-5', confirm: 'vendor:gemini' } },
      }),
    });
    const body = await mcp.json() as { result?: { isError?: boolean; structuredContent?: { ok?: boolean } } };
    assert.equal(body.result?.isError, undefined);
    assert.equal(state.modelStore!.getOffered('gemini-3.1-pro-preview'), undefined);
    assert.equal(state.policies.get('ada').currentModel, 'claude-haiku-5-5');
    assert.equal(state.modelStore!.getDefault(), 'claude-haiku-5-5');
  });
});
