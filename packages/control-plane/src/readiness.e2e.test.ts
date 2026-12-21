// E5-S4 (#1163): the readiness route over REST and MCP.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { createFactoryServer, privateHealthProbeConfigured, type FactoryState } from './app.js';
import { handleMcp } from './mcp.js';
import { MemoryRunStore, noopRuntime, RunTokens } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { ScheduleStore } from '@beercanlabs/factory-timekeeper';
import { PROBE_STALE_MS } from './readiness.js';
import { recordModelProbe } from './model-probe-state.js';

const VIEWER = 'tok-readiness-viewer'; // secret-scan:allow (test fixture)

function makeState(): FactoryState {
  const state = {
    agents: new Map(),
    ledger: new MemoryLedger(),
    auth: bearerAuth([{ name: 'viewer', token: VIEWER, roles: ['viewer'] }]),
    version: 'test',
    providers: [envProvider({})],
    runtime: noopRuntime(),
    runs: new MemoryRunStore(),
    runTokens: new RunTokens(undefined),
    callbacks: { signingKey: 'k', allowInsecure: true, attempts: 1, backoffMs: 1 },
    approvals: new ApprovalStore(),
    policies: new PolicyStore(),
    spend: new SpendTracker(),
    schedules: new ScheduleStore(),
    idleMs: 0,
    idleTimers: new Map(),
    secretValues: new Set<string>(),
  };
  return state as unknown as FactoryState;
}

async function call(port: number, path: string, headers: Record<string, string> = {}, method = 'GET', body?: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null, text };
}

const auth = { authorization: `Bearer ${VIEWER}` };

describe('readiness route (#1163)', { concurrency: false }, () => {
  let server: http.Server;
  let port: number;
  let state: FactoryState;
  let origFetch: typeof fetch;
  let modelCalls = 0;

  before(async () => {
    state = makeState();
    server = createFactoryServer(state);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    port = address.port;
  });
  after(() => server.close());

  it('an anonymous caller gets 401', async () => {
    assert.equal((await call(port, '/api/v1/readiness')).status, 401);
  });

  it('fresh install: every unmet delivered row is listed in fix order, and the deferred rows read not delivered with an issue', async () => {
    const r = await call(port, '/api/v1/readiness', auth);
    assert.equal(r.status, 200);
    const unmet = (r.body?.unmet as Array<{ id: string }>).map((x) => x.id);
    assert.deepEqual(unmet, ['sign_in_provider', 'first_admin', 'default_model', 'model_route', 'factory_manager', 'channels_configured', 'identity_linked']);
    assert.equal(r.body?.ready, false);
    assert.equal((r.body?.rows as Array<{ id: string }>).some((x) => x.id === 'default_budget'), false);
    const nd = r.body?.notDelivered as Array<{ status: string; waitsFor: string }>;
    assert.equal(nd.length, 3);
    for (const n of nd) {
      assert.equal(n.status, 'not delivered');
      assert.match(n.waitsFor, /^#\d+$/);
    }
  });

  it('model route: red not tested with no probe record, or a 503 record; amber stale after 8 days; green when fresh', async () => {
    state.defaultModel = 'model-a';
    const route = async () => ((await call(port, '/api/v1/readiness', auth)).body?.rows as Array<{ id: string; status: string; detail: string }>).find((x) => x.id === 'model_route')!;
    assert.deepEqual([(await route()).status, (await route()).detail], ['red', 'not tested']);
    recordModelProbe(state.policies, 'model-a', { ok: false, code: 503 });
    assert.deepEqual([(await route()).status, (await route()).detail], ['red', 'not tested']);
    recordModelProbe(state.policies, 'model-a', { ok: true, code: 200 }, new Date(Date.now() - 8 * 24 * 3600 * 1000));
    const stale = await route();
    assert.equal(stale.status, 'amber');
    assert.match(stale.detail, /stale/);
    recordModelProbe(state.policies, 'model-a', { ok: true, code: 200 });
    assert.equal((await route()).status, 'green');
    assert.ok(PROBE_STALE_MS === 7 * 24 * 3600 * 1000);
  });

  it('a probe for another model does not turn the default model green', async () => {
    state.defaultModel = 'model-b';
    recordModelProbe(state.policies, 'model-a', { ok: true, code: 200 });
    const rows = (await call(port, '/api/v1/readiness', auth)).body?.rows as Array<{ id: string; status: string }>;
    assert.equal(rows.find((x) => x.id === 'model_route')?.status, 'red');
  });

  it('the route makes no model call', async () => {
    origFetch = globalThis.fetch;
    const real = origFetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = String(input);
      if (!url.startsWith(`http://127.0.0.1:${port}`)) modelCalls += 1;
      return real(input, init);
    }) as typeof fetch;
    try {
      assert.equal((await call(port, '/api/v1/readiness', auth)).status, 200);
    } finally {
      globalThis.fetch = origFetch;
    }
    assert.equal(modelCalls, 0);
  });

  it('X1207: admitting the Factory Manager with no budget does not leave default_budget unmet', async () => {
    state.agents.set('factory-manager', { id: 'factory-manager' } as never);
    state.policies.set('factory-manager', { budgetUsd: {}, routes: [] });
    const r = await call(port, '/api/v1/readiness', auth);
    assert.equal(r.status, 200, r.text);
    const rows = r.body?.rows as Array<{ id: string; status: string; informational?: boolean }>;
    assert.equal(rows.find((x) => x.id === 'factory_manager')?.status, 'green');
    assert.equal(rows.some((x) => x.id === 'default_budget'), false);
    assert.equal((r.body?.unmet as Array<{ id: string }>).some((x) => x.id === 'default_budget'), false);
    assert.deepEqual(rows.filter((x) => x.informational).map((x) => x.id), ['channels_configured', 'identity_linked']);
  });

  it('REST (openapi) and MCP tool lists both expose the readiness route', async () => {
    const api = await call(port, '/api/v1/openapi.json', auth);
    assert.equal(api.status, 200);
    assert.ok(Object.keys((api.body?.paths ?? {}) as object).includes('/api/v1/readiness'));
    const list = (await handleMcp(state, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { actor: 'token:viewer', roles: ['viewer'] }, { isAll: true })) as { result?: { tools?: Array<{ name: string }> } };
    assert.ok(list.result?.tools?.some((t) => t.name === 'get_readiness'));
    const called = (await handleMcp(state, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_readiness', arguments: {} } }, { actor: 'token:viewer', roles: ['viewer'] })) as { result?: { structuredContent?: Record<string, unknown> } };
    assert.ok(Array.isArray(called.result?.structuredContent?.unmet));
  });
});
