import { describe, it, before, after, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { openMind } from '@beercanlabs/factory-hydrate';
import { loadCatalog } from '@beercanlabs/factory-registrar';
import { createFactoryServer, FactoryState, handleMcp } from './app.js';
import { checkCallbackUrl, checkHealth, deliverCallback, FileRunStore, MemoryRunStore, noopRuntime, reconcileRuns, RunTokens, type Run, type Runtime } from '@beercanlabs/factory-property-manager';
import { factoryMetrics } from '@beercanlabs/factory-inspector';
import { AggregationTemporality, InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { ScheduleStore } from '@beercanlabs/factory-timekeeper';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';

const agentsRoot = fileURLToPath(new URL('../test-fixtures/agents', import.meta.url));

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('no port');
      resolve(addr.port);
    });
  });
}

function request(
  port: number,
  path: string,
  opts: { method?: string; body?: unknown; token?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const body = opts.body !== undefined ? Buffer.from(JSON.stringify(opts.body)) : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: opts.method ?? 'GET',
        headers: {
          'content-type': 'application/json',
          ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
          ...(body ? { 'content-length': String(body.length) } : {}),
          ...opts.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') });
        });
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const TOKENS = {
  admin: 'dev-token',
  viewer: 'viewer-token',
  operator: 'operator-token',
  ingest: 'ingest-token',
  gatekeeperEgress: 'gatekeeper-egress-token',
  approver: 'approver-token',
};
const SIGNING_KEY = 'callback-signing-key-for-tests';

function makeState(overrides: Partial<FactoryState> = {}): FactoryState & { runtime: ReturnType<typeof noopRuntime> } {
  const catalog = loadCatalog(agentsRoot, { includeRetired: true });
  return {
    agents: new Map(catalog.map((a) => [a.id, a])),
    ledger: new MemoryLedger(),
    auth: bearerAuth([
      { name: 'admin', token: TOKENS.admin, roles: ['admin'] },
      { name: 'viewer', token: TOKENS.viewer, roles: ['viewer'] },
      { name: 'operator', token: TOKENS.operator, roles: ['operator'] },
      { name: 'gatekeeper-egress', token: TOKENS.ingest, roles: ['ingest'] },
      { name: 'gatekeeper-egress', token: TOKENS.gatekeeperEgress, roles: ['gatekeeper-egress'] },
      { name: 'dale', token: TOKENS.approver, roles: ['approver'] },
    ]),
    policies: new PolicyStore(),
    spend: new SpendTracker(),
    approvals: new ApprovalStore(),
    version: 'test',
    providers: [envProvider({ ECHO_WEBHOOK_SECRET: 'whsec', FACTORY_LEDGER_TOKEN: 'ledger' })],
    runtime: noopRuntime(),
    runs: new MemoryRunStore(),
    runTokens: new RunTokens(undefined),
    callbacks: { signingKey: SIGNING_KEY, allowInsecure: true, attempts: 2, backoffMs: 5 },
    idleMs: 0,
    idleTimers: new Map(),
    secretValues: new Set<string>(),
    ...overrides,
  } as FactoryState & { runtime: ReturnType<typeof noopRuntime> };
}

type RunBody = Run & { error?: string; missing?: string[] };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('catalog', () => {
  it('loads example cartridges from agents/', () => {
    const ids = loadCatalog(agentsRoot).map((a) => a.id);
    for (const id of ['echo-agent', 'finops-officer', 'med-doc']) assert.ok(ids.includes(id));
  });
});

describe('scheduler', () => {
  it('evaluates schedules with timezone and deduplicates within minute', () => {
    const store = new ScheduleStore();
    const fixed = new Date('2026-09-22T19:00:00Z'); // 12:00 PM Pacific (PDT, UTC-7)
    store.save({
      id: 'sched-1',
      agentId: 'rosie',
      name: 'Kitty litter noon check',
      cron: '0 12 * * *',
      timezone: 'America/Los_Angeles',
      prompt: 'Check litter levels',
      enabled: true,
      createdAt: fixed.toISOString(),
    });

    const due = store.checkDue(fixed);
    assert.equal(due.length, 1);
    assert.equal(due[0].id, 'sched-1');

    // Running again in same minute does not re-trigger
    const dueAgain = store.checkDue(fixed);
    assert.equal(dueAgain.length, 0);

    // Delete schedule
    assert.equal(store.delete('sched-1'), true);
    assert.equal(store.list().length, 0);
  });
});

describe('control plane', { concurrency: false }, () => {
  let server: http.Server;
  let port = 0;
  let state: ReturnType<typeof makeState>;

  beforeEach(async () => {
    if (server) await new Promise<void>((r) => server.close(() => r()));
    state = makeState();
    server = createFactoryServer(state);
    port = await listen(server);
  });
  after(() => new Promise<void>((r) => server.close(() => r())));

  const actions = (agent: string) =>
    (state.ledger.query({ agent }) as Array<{ action?: string; actor?: string; runId?: string }>).filter((e) => e.action);
  const wake = (agent = 'echo-agent', body: unknown = {}, token = TOKENS.operator) =>
    request(port, `/api/v1/agents/${agent}/runs`, { method: 'POST', token, body });
  const tokenFor = (runId: string) => state.runtime.started.find((s) => s.runEnv.FACTORY_RUN_ID === runId)!.runEnv.FACTORY_RUN_TOKEN;

  describe('auth and roles', () => {
    it('serves health only to a verified caller and rejects the catalog without a bearer', async () => {
      assert.equal((await request(port, '/healthz')).status, 401);
      assert.equal((await request(port, '/healthz', { token: TOKENS.viewer })).status, 200);
      assert.equal((await request(port, '/api/v1/agents')).status, 401);
      assert.equal((await request(port, '/api/v1/agents', { token: TOKENS.viewer })).status, 200);
    });

    it('serves metrics for viewers and requires authentication', async () => {
      assert.equal((await request(port, '/api/v1/metrics')).status, 401);
      const res = await request(port, '/api/v1/metrics', { token: TOKENS.viewer });
      assert.equal(res.status, 200);
      const metrics = res.json as { agents: { total: number }; runs: { active: number }; ledger: { totalRows: number } };
      assert.ok(typeof metrics.agents.total === 'number');
      assert.ok(typeof metrics.runs.active === 'number');
      assert.ok(typeof metrics.ledger.totalRows === 'number');
    });

    it('forbids a viewer from starting a run', async () => {
      assert.equal((await wake('echo-agent', {}, TOKENS.viewer)).status, 403);
    });

    it('only the ingest role may write the ledger; actor and type are enforced', async () => {
      const body = { agentId: 'echo-agent', type: 'llm', inputTokens: 1 };
      assert.equal((await request(port, '/api/v1/ledger', { method: 'POST', token: TOKENS.operator, body })).status, 403);
      assert.equal((await request(port, '/api/v1/ledger', { method: 'POST', body })).status, 401);
      assert.equal((await request(port, '/api/v1/ledger', { method: 'POST', token: TOKENS.ingest, body })).status, 201);
      await request(port, '/api/v1/ledger', {
        method: 'POST',
        token: TOKENS.ingest,
        body: { agentId: 'echo-agent', type: 'action', action: 'SPOOF', actor: 'oidc:ceo@example.com' },
      });
      assert.deepEqual(actions('echo-agent').filter((e) => e.action === 'SPOOF').map((e) => e.actor), ['token:gatekeeper-egress']);
      assert.equal((await request(port, '/api/v1/agents', { token: TOKENS.ingest })).status, 403);
      assert.equal(
        (await request(port, '/api/v1/ledger', { method: 'POST', token: TOKENS.ingest, body: { agentId: 'echo-agent', type: 'approval' } })).status,
        400,
      );
    });

    it('verifies the ledger chain for viewers and reports tampering with 409', async () => {
      await wake();
      const ok = await request(port, '/api/v1/ledger/verify', { token: TOKENS.viewer });
      assert.equal(ok.status, 200);
      assert.equal((ok.json as { ok: boolean }).ok, true);
      const rows = (state.ledger as MemoryLedger).events;
      (rows[0] as { actor?: string }).actor = 'someone-else';
      const bad = await request(port, '/api/v1/ledger/verify', { token: TOKENS.viewer });
      assert.equal(bad.status, 409);
      assert.equal((bad.json as { firstBadSeq: number }).firstBadSeq, 1);
    });

    it('strips payload text from POST /ledger', async () => {
      await request(port, '/api/v1/ledger', {
        method: 'POST',
        token: TOKENS.ingest,
        body: { agentId: 'echo-agent', type: 'llm', prompt: 'never store this prompt', inputTokens: 2 },
      });
      const rows = (await request(port, '/api/v1/ledger?agent=echo-agent', { token: TOKENS.admin })).json as Array<Record<string, unknown>>;
      assert.equal(JSON.stringify(rows).includes('never store this prompt'), false);
      assert.ok(rows.some((e) => typeof e.payloadSha256 === 'string'));

      const paged1 = (await request(port, '/api/v1/ledger?agent=echo-agent&limit=1&offset=0', { token: TOKENS.admin })).json as Array<Record<string, unknown>>;
      assert.equal(paged1.length, 1);
      assert.deepEqual(paged1[0], rows[0]);
      if (rows.length > 1) {
        const paged2 = (await request(port, '/api/v1/ledger?agent=echo-agent&limit=1&offset=1', { token: TOKENS.admin })).json as Array<Record<string, unknown>>;
        assert.equal(paged2.length, 1);
        assert.deepEqual(paged2[0], rows[1]);
      }
    });
  });

  describe('runs', () => {
    it('returns 202 with a run and starts compute with secrets and run env kept separate', async () => {
      const res = await wake('echo-agent', { input: { q: 1 } });
      assert.equal(res.status, 202, JSON.stringify(res.json));
      const run = res.json as RunBody;
      assert.equal(run.state, 'WORKING');
      assert.equal(run.actor, 'token:operator');
      const start = state.runtime.started[0];
      assert.deepEqual(start.secrets, { ECHO_WEBHOOK_SECRET: 'whsec' });
      assert.equal(start.runEnv.FACTORY_RUN_ID, run.runId);
      assert.ok(start.runEnv.FACTORY_RUN_TOKEN);
      assert.equal('ECHO_WEBHOOK_SECRET' in start.runEnv, false);
      const started = actions('echo-agent').find((e) => e.action === 'RUN_STARTED');
      assert.equal(started?.actor, 'token:operator');
      assert.equal(started?.runId, run.runId);
    });

    it('pins a run to a model and hands it to the agent and gatekeeper-egress', async () => {
      const run = (await wake('echo-agent', { model: 'test-model-1' })).json as RunBody;
      assert.equal(state.runtime.started.at(-1)?.runEnv.FACTORY_MODEL, 'test-model-1');
      const ctx = (await request(port, `/api/v1/gatekeeper-egress/runs/${run.runId}`, { token: TOKENS.gatekeeperEgress })).json as { run: { model: string } };
      assert.equal(ctx.run.model, 'test-model-1');
      assert.equal((await wake('echo-agent', { model: 'bad model; rm -rf' })).status, 400);
    });

    it('injects policy model into FACTORY_MODEL without setting run.model when wake does not specify a model (M2)', async () => {
      state.policies.set('echo-agent', { routes: [], models: ['claude-haiku-5-5', 'claude-sonnet-4-6'] });
      const run = (await wake('echo-agent')).json as RunBody;
      assert.equal(run.model, undefined, 'run.model must not be pinned by policy default');
      assert.equal(state.runtime.started.at(-1)?.runEnv.FACTORY_MODEL, 'claude-haiku-5-5');
      const ctx = (await request(port, `/api/v1/gatekeeper-egress/runs/${run.runId}`, { token: TOKENS.gatekeeperEgress })).json as { run: { model?: string } };
      assert.equal(ctx.run.model, undefined, 'gatekeeper-egress context must not have pinnedModel set');
    });

    it('GAP-255 hands an admin-set policy env to the run, never over the factory\'s own variables, and refuses secrets', async () => {
      const put = (body: unknown) => request(port, '/api/v1/agents/echo-agent/policy', { method: 'PUT', token: TOKENS.admin, body });
      const fleet = JSON.stringify({ repos: {}, logins: { conductor: 'flow-bot' } });
      assert.equal((await put({ routes: [], env: { SDLC_FLEET_CONFIG: fleet, SDLC_APPROVALS_URL: 'https://factory.example/api/v1/agents/flow/holds' } })).status, 200);
      const run = (await wake('echo-agent')).json as RunBody;
      const env = state.runtime.started.at(-1)!.runEnv;
      assert.equal(env.SDLC_FLEET_CONFIG, fleet);
      assert.equal(env.SDLC_APPROVALS_URL, 'https://factory.example/api/v1/agents/flow/holds');
      assert.equal(env.FACTORY_RUN_ID, run.runId);
      for (const bad of [{ FACTORY_RUN_TOKEN: 'x' }, { GITHUB_TOKEN: 'x' }, { GITHUB_BASE_URL: 'https://evil.example' }, { MEMORY_PREFIX: 'other' }, { lower: 'x' }, { AWS_REGION: 'x' }, { SDLC_BIG: 'x'.repeat(6001) }, { SDLC_N: 1 }]) {
        assert.equal((await put({ routes: [], env: bad })).status, 400, JSON.stringify(bad).slice(0, 40));
      }
      state.secretValues.add('known-secret-value-for-env-test');
      const refused = await put({ routes: [], env: { SDLC_FLEET_CONFIG: fleet, SDLC_NOTE: 'has known-secret-value-for-env-test inside' } });
      assert.equal(refused.status, 400);
      const refusedText = JSON.stringify(refused.json);
      assert.match(refusedText, /SDLC_NOTE/, 'the error names the offending key');
      assert.ok(!refusedText.includes('known-secret-value-for-env-test'), 'the error never carries the value');
      // The budget route (registry.budget.set) keeps the env policy.set wrote and cannot change it.
      const budget = (body: unknown) => request(port, '/api/v1/registry/agents/echo-agent/budget', { method: 'PUT', token: TOKENS.admin, body });
      const kept = { SDLC_FLEET_CONFIG: fleet, SDLC_APPROVALS_URL: 'https://factory.example/api/v1/agents/flow/holds' };
      assert.equal((await budget({ routes: [], env: { SDLC_NOTE: 'has known-secret-value-for-env-test inside' } })).status, 403);
      assert.equal((await budget({ routes: [], env: { SDLC_FLEET_CONFIG: 'other' } })).status, 403);
      assert.deepEqual(state.policies.get('echo-agent').env, kept);
      // Env only contains public slugs (the conductor login in SDLC_FLEET_CONFIG). Those are not in the
      // secret-value set, so a budget-only save still succeeds.
      assert.equal((await budget({ routes: [], budgetUsd: { perDay: 7 } })).status, 200, 'budget-only save succeeds when env only contains public slugs');
      assert.deepEqual(state.policies.get('echo-agent').env, kept, 'a whole-policy save without env keeps it');
      assert.equal((await budget({ routes: [], budgetUsd: { perDay: 8 }, env: kept })).status, 200, 'the same env, as the console sends it back');
      const reordered = Object.fromEntries(Object.entries(kept).reverse());
      assert.equal((await budget({ routes: [], budgetUsd: { perDay: 8 }, env: reordered })).status, 200, 'the same env in another key order');
      assert.equal((await budget({ spendLimitUsd: 9, period: 'daily' })).status, 200);
      assert.deepEqual(state.policies.get('echo-agent').env, kept);
      // A real secret already in env is still checked on a later budget-only save.
      state.secretValues.delete('known-secret-value-for-env-test');
      const planted = { SDLC_FLEET_CONFIG: fleet, SDLC_NOTE: 'has known-secret-value-for-env-test inside' };
      assert.equal((await put({ routes: [], env: planted })).status, 200);
      state.secretValues.add('known-secret-value-for-env-test');
      const budgetHeld = await budget({ routes: [], budgetUsd: { perDay: 10 } });
      assert.equal(budgetHeld.status, 400, 'budget-only save is refused while a real secret already in env is in the set');
      const budgetHeldText = JSON.stringify(budgetHeld.json);
      assert.match(budgetHeldText, /SDLC_NOTE/, 'the error names the offending key');
      assert.ok(!budgetHeldText.includes('known-secret-value-for-env-test'), 'the error never carries the value');
      state.secretValues.delete('known-secret-value-for-env-test');
      assert.equal((await request(port, '/api/v1/policies/budget', { method: 'PUT', token: TOKENS.admin, body: { routes: [], env: { SDLC_X: 'y' } } })).status, 400);
      state.policies.set('echo-agent', { routes: [] });
    });

    it('injects the configured factory default as FACTORY_MODEL when policy names no models (M2, GAP-181)', async () => {
      // The default is configuration, never code: this factory has one configured.
      const prevDefault = state.defaultModel;
      state.defaultModel = 'claude-haiku-5-5';
      let run: RunBody;
      try {
        run = (await wake('echo-agent')).json as RunBody;
      } finally {
        state.defaultModel = prevDefault;
      }
      assert.equal(run.model, undefined);
      assert.equal(state.runtime.started.at(-1)?.runEnv.FACTORY_MODEL, 'claude-haiku-5-5');
      const ctx = (await request(port, `/api/v1/gatekeeper-egress/runs/${run.runId}`, { token: TOKENS.gatekeeperEgress })).json as { run: { model?: string } };
      assert.equal(ctx.run.model, undefined);
    });

    it('AM3 every run is told the factory-wide notebook rotation policy', async () => {
      await wake('echo-agent');
      const env = state.runtime.started.at(-1)?.runEnv ?? {};
      assert.equal(env.FACTORY_NOTEBOOK_MAX_BYTES, String(10 * 1024 * 1024));
      assert.equal(env.FACTORY_NOTEBOOK_MAX_DAYS, '90');
      assert.equal(env.FACTORY_NOTEBOOK_VOLUMES_DIR, 'volumes');
      assert.equal(env.FACTORY_VOLUME_REQUESTS_DIR, '.volume-requests');
    });

    it('pre-flight never reads gatekeeper-held provider keys (S1, GAP-040)', async () => {
      const prevProviders = state.providers;
      const asked: string[] = [];
      // Like the landing zone's NeverProviderKeys deny: reading the key fails.
      state.providers = [{ name: 'deny', async get(n: string) { asked.push(n); if (n === 'ECHO_WEBHOOK_SECRET') throw new Error('AccessDenied'); return undefined; } }];
      state.secretCache = new Map();
      state.gatekeeperEgressHeldSecrets = new Set(['ECHO_WEBHOOK_SECRET']);
      try {
        const res = await wake('echo-agent');
        assert.equal(res.status, 202, JSON.stringify(res.json));
        assert.equal(asked.includes('ECHO_WEBHOOK_SECRET'), false, 'control plane asked for a gatekeeper-held key');
      } finally {
        state.providers = prevProviders;
        state.gatekeeperEgressHeldSecrets = undefined;
        state.secretCache = new Map();
      }
    });

    it('E7: starting a run never grants egress (deny by default)', async () => {
      const before = state.policies.get('med-doc');
      await wake('med-doc');
      assert.deepEqual(state.policies.get('med-doc'), before);
      assert.deepEqual(state.policies.get('med-doc').routes, []);
    });

    it('wake is an alias that also returns 202', async () => {
      const res = await request(port, '/api/v1/agents/echo-agent/wake', { method: 'POST', token: TOKENS.operator });
      assert.equal(res.status, 202);
    });

    it('queues a second run while one is active, then starts it when the first reports', async () => {
      const first = (await wake()).json as RunBody;
      const second = (await wake()).json as RunBody;
      assert.equal(second.state, 'QUEUED');
      assert.equal(state.runtime.started.length, 1);

      const input = await request(port, `/api/v1/runs/${first.runId}/input`, { token: tokenFor(first.runId) });
      assert.equal(input.status, 200);

      const report = await request(port, `/api/v1/runs/${first.runId}/result`, {
        method: 'POST',
        token: tokenFor(first.runId),
        body: { status: 'succeeded', output: { answer: 'ok whsec' } },
      });
      assert.equal(report.status, 200, JSON.stringify(report.json));
      const done = report.json as RunBody;
      assert.equal(done.state, 'DONE');
      assert.deepEqual(done.result, { answer: 'ok ***' }, 'bound secret values are redacted from results');
      assert.equal(state.runs.get(second.runId)?.state, 'WORKING');
      assert.equal(state.runtime.started.length, 2);
    });

    it('run tokens are bound to one live run', async () => {
      const a = (await wake()).json as RunBody;
      const b = (await wake('med-doc')).json as RunBody;
      const path = `/api/v1/runs/${a.runId}/result`;
      assert.equal((await request(port, path, { method: 'POST', body: { status: 'succeeded' } })).status, 401);
      assert.equal((await request(port, path, { method: 'POST', token: TOKENS.admin, body: { status: 'succeeded' } })).status, 401);
      assert.equal((await request(port, path, { method: 'POST', token: tokenFor(b.runId), body: { status: 'succeeded' } })).status, 401);
      assert.equal((await request(port, path, { method: 'POST', token: tokenFor(a.runId), body: { status: 'succeeded' } })).status, 200);
      assert.equal(
        (await request(port, path, { method: 'POST', token: tokenFor(a.runId), body: { status: 'failed' } })).status,
        401,
        'token dies with its run',
      );
    });

    it('AP3 a text result is footnoted by its answer hash: no tools called, grounded, or no model answer', async () => {
      const { createHash } = await import('node:crypto');
      const sha = (t: string) => createHash('sha256').update(t.trim()).digest('hex');
      const finish = async (output: string, rows: Array<{ action: string; text: string }>) => {
        const run = (await wake('med-doc')).json as RunBody;
        for (const r of rows) state.ledger.append({ agentId: 'med-doc', runId: run.runId, type: 'action', action: r.action, replySha256: sha(r.text) });
        const res = await request(port, `/api/v1/runs/${run.runId}/result`, { method: 'POST', token: tokenFor(run.runId), body: { status: 'succeeded', output } });
        assert.equal(res.status, 200, JSON.stringify(res.json));
        return (res.json as RunBody).result;
      };
      assert.equal(await finish('Probably clean.', [{ action: 'UNGROUNDED_REPLY', text: 'Probably clean.' }]), 'Probably clean.\n\n[no tools called]');
      assert.equal(await finish(' Clean, per the sensor. ', [{ action: 'MODEL_REPLY', text: 'Clean, per the sensor.' }]), ' Clean, per the sensor. ');
      assert.equal(await finish('Beep boop!', []), 'Beep boop!', 'a run that never used the model API is not judged');
      const modelCall = { action: 'MODEL_UPSTREAM_ERROR', text: 'x' };
      const run = (await wake('med-doc')).json as RunBody;
      state.ledger.append({ agentId: 'med-doc', runId: run.runId, type: 'action', action: modelCall.action, route: 'models' });
      const res = await request(port, `/api/v1/runs/${run.runId}/result`, { method: 'POST', token: tokenFor(run.runId), body: { status: 'succeeded', output: 'Beep boop!' } });
      assert.equal((res.json as RunBody).result, 'Beep boop!\n\n[no model or tools used]', 'a canned reply after a model API call');
      assert.equal(await finish('{"ok":true}', []), '{"ok":true}', 'a JSON result is never altered');
    });

    it('pre-flight: unbound secrets give 412 with a recorded run and ledger event', async () => {
      const res = await wake('finops-officer');
      assert.equal(res.status, 412);
      const body = res.json as { missing: string[]; runId: string };
      assert.ok(body.missing.includes('CLOUD_BILLING_READER'));
      assert.equal(state.runs.get(body.runId)?.state, 'PRE_FLIGHT_MISSING_SECRET');
      assert.ok(actions('finops-officer').some((e) => e.action === 'PRE_FLIGHT_MISSING_SECRET'));
      assert.equal(state.runtime.started.length, 0);
    });

    it('a failed run raises a crash event and wakes med-doc', async () => {
      const run = (await wake()).json as RunBody;
      await request(port, `/api/v1/runs/${run.runId}/result`, {
        method: 'POST',
        token: tokenFor(run.runId),
        body: { status: 'failed', error: 'boom' },
      });
      await sleep(10);
      assert.ok((state.ledger.query({ agent: 'echo-agent' }) as Array<{ type: string }>).some((e) => e.type === 'crash'));
      const medDoc = state.runs.list({ agentId: 'med-doc' })[0];
      assert.equal(medDoc?.trigger, 'event:crash');
      assert.equal(medDoc?.actor, 'factory:event-router');
    });

    it('crash events from ingest also route to med-doc', async () => {
      assert.equal((await request(port, '/api/v1/ledger', { method: 'POST', token: TOKENS.ingest, body: { agentId: 'echo-agent', type: 'crash' } })).status, 201);
      assert.equal(state.agents.get('med-doc')?.state, 'WORKING');
    });

    it('paused and isolated agents refuse new runs; resume starts queued work', async () => {
      assert.equal((await request(port, '/api/v1/agents/echo-agent/isolate', { method: 'POST', token: TOKENS.operator })).status, 200);
      assert.equal((await wake()).status, 409);
      assert.equal((await request(port, '/api/v1/agents/echo-agent/resume', { method: 'POST', token: TOKENS.operator })).status, 200);
      assert.equal((await wake()).status, 202);
      assert.ok(actions('echo-agent').some((e) => e.action === 'ISOLATE' && e.actor === 'token:operator'));
    });

    it('cancel stops a run; timeout ends a run that never reports', async () => {
      const run = (await wake()).json as RunBody;
      const cancelled = await request(port, `/api/v1/runs/${run.runId}/cancel`, { method: 'POST', token: TOKENS.operator });
      assert.equal((cancelled.json as RunBody).state, 'CANCELLED');

      state.idleMs = 20;
      const slow = (await wake()).json as RunBody;
      await sleep(60);
      assert.equal(state.runs.get(slow.runId)?.state, 'TIMED_OUT');
    });

    it('mailbox polling does not extend the idle window (GAP-030)', async () => {
      const agent = state.agents.get('echo-agent')!;
      const prev = agent.warmDownSeconds;
      agent.warmDownSeconds = 1; // no wall-clock cap (idleMs = 0): only the idle window can end this run
      try {
        const run = (await wake()).json as RunBody;
        for (let i = 0; i < 8; i++) {
          await request(port, `/api/v1/runs/${run.runId}/mailbox?timeout=0`, { token: tokenFor(run.runId) });
          await sleep(200);
        }
        assert.equal(state.runs.get(run.runId)?.state, 'TIMED_OUT');
      } finally {
        agent.warmDownSeconds = prev;
      }
    });

    it('the wall-clock cap overrides a longer idle window', async () => {
      state.idleMs = 40;
      try {
        const run = (await wake()).json as RunBody;
        await sleep(60);
        assert.equal(state.runs.get(run.runId)?.state, 'TIMED_OUT');
      } finally {
        state.idleMs = 0;
      }
    });

    it('run timeout leaves agent in SLEEPING state (GAP-188)', async () => {
      state.idleMs = 20;
      try {
        const run = (await wake()).json as RunBody;
        await sleep(60);
        assert.equal(state.runs.get(run.runId)?.state, 'TIMED_OUT');
        assert.equal(state.agents.get('echo-agent')?.state, 'SLEEPING');
      } finally {
        state.idleMs = 0;
      }
    });

    it('late POST /result for a TIMED_OUT run updates run to DONE, writes ledger, and keeps agent SLEEPING (GAP-188)', async () => {
      state.idleMs = 20;
      try {
        const run = (await wake()).json as RunBody;
        const token = tokenFor(run.runId);
        await sleep(60);
        assert.equal(state.runs.get(run.runId)?.state, 'TIMED_OUT');
        assert.equal(state.agents.get('echo-agent')?.state, 'SLEEPING');

        const res = await request(port, `/api/v1/runs/${run.runId}/result`, {
          method: 'POST',
          token,
          body: { status: 'succeeded', output: { summary: 'finished successfully' } },
        });
        assert.equal(res.status, 200);
        const updated = state.runs.get(run.runId);
        assert.equal(updated?.state, 'DONE');
        assert.deepEqual(updated?.result, { summary: 'finished successfully' });
        assert.equal(state.agents.get('echo-agent')?.state, 'SLEEPING');
        assert.ok(actions('echo-agent').some((e) => e.action === 'RUN_DONE' && e.runId === run.runId));
      } finally {
        state.idleMs = 0;
      }
    });

    it('late POST /result with failure updates run to FAILED and transitions agent to ERROR (GAP-188)', async () => {
      state.idleMs = 20;
      try {
        const run = (await wake()).json as RunBody;
        const token = tokenFor(run.runId);
        await sleep(60);
        assert.equal(state.runs.get(run.runId)?.state, 'TIMED_OUT');
        assert.equal(state.agents.get('echo-agent')?.state, 'SLEEPING');

        const res = await request(port, `/api/v1/runs/${run.runId}/result`, {
          method: 'POST',
          token,
          body: { status: 'failed', error: 'late failure' },
        });
        assert.equal(res.status, 200);
        const updated = state.runs.get(run.runId);
        assert.equal(updated?.state, 'FAILED');
        assert.equal(updated?.error, 'late failure');
        assert.equal(state.agents.get('echo-agent')?.state, 'ERROR');
        assert.ok(actions('echo-agent').some((e) => e.action === 'RUN_FAILED' && e.runId === run.runId));
      } finally {
        state.idleMs = 0;
        state.agents.get('echo-agent')!.state = 'SLEEPING';
      }
    });

    it('scheduleTimeout grants full warmDownSeconds plus proportional grace without colliding with matching idleMs (GAP-188)', async () => {
      const agent = state.agents.get('echo-agent')!;
      const prev = agent.warmDownSeconds;
      agent.warmDownSeconds = 1; // 1000ms warm-down
      state.idleMs = 1000; // matching idleMs (1000ms)
      try {
        const run = (await wake()).json as RunBody;
        // Turn completed: at 500ms, agent is still within 1000ms + 100ms grace
        await sleep(500);
        assert.equal(state.runs.get(run.runId)?.state, 'WORKING');
        // Past 1100ms, timeout fires
        await sleep(700);
        assert.equal(state.runs.get(run.runId)?.state, 'TIMED_OUT');
        assert.equal(state.agents.get('echo-agent')?.state, 'SLEEPING');
      } finally {
        agent.warmDownSeconds = prev;
        state.idleMs = 0;
      }
    });

    it('late POST /result on TIMED_OUT run does not disrupt an active subsequent run or overwrite PAUSED (GAP-188)', async () => {
      state.idleMs = 20;
      try {
        const run1 = (await wake()).json as RunBody;
        const token1 = tokenFor(run1.runId);
        await sleep(60);
        assert.equal(state.runs.get(run1.runId)?.state, 'TIMED_OUT');

        // Start a second run
        const run2 = (await wake()).json as RunBody;
        assert.equal(state.runs.get(run2.runId)?.state, 'WORKING');
        assert.equal(state.agents.get('echo-agent')?.state, 'WORKING');
        assert.ok(state.idleTimers.has('echo-agent'), 'Run 2 must hold an idle timer');

        // Late result from Run 1 arrives while Run 2 is WORKING
        const res = await request(port, `/api/v1/runs/${run1.runId}/result`, {
          method: 'POST',
          token: token1,
          body: { status: 'failed', error: 'late fail on run 1' },
        });
        assert.equal(res.status, 200);
        assert.equal(state.runs.get(run1.runId)?.state, 'FAILED');
        // Run 2 and agent state must remain WORKING and untouched
        assert.equal(state.runs.get(run2.runId)?.state, 'WORKING');
        assert.equal(state.agents.get('echo-agent')?.state, 'WORKING');
        assert.ok(state.idleTimers.has('echo-agent'), 'Run 2 idle timer must NOT be deleted by late result on Run 1');

        // Clean up Run 2
        await request(port, `/api/v1/runs/${run2.runId}/cancel`, { method: 'POST', token: TOKENS.operator });

        // Also test kill-switch preservation: if agent is PAUSED, late FAILED result doesn't overwrite PAUSED
        const run3 = (await wake()).json as RunBody;
        const token3 = tokenFor(run3.runId);
        await sleep(60);
        assert.equal(state.runs.get(run3.runId)?.state, 'TIMED_OUT');

        state.agents.get('echo-agent')!.state = 'PAUSED';
        const res2 = await request(port, `/api/v1/runs/${run3.runId}/result`, {
          method: 'POST',
          token: token3,
          body: { status: 'failed', error: 'late fail on run 3' },
        });
        assert.equal(res2.status, 200);
        assert.equal(state.runs.get(run3.runId)?.state, 'FAILED');
        assert.equal(state.agents.get('echo-agent')?.state, 'PAUSED');
      } finally {
        state.idleMs = 0;
        state.agents.get('echo-agent')!.state = 'SLEEPING';
      }
    });

    it('webhooks authenticate by cartridge secret and pass the body as input', async () => {
      const res = await request(port, '/api/v1/hooks/echo-agent', {
        method: 'POST',
        headers: { 'x-factory-secret': 'whsec' },
        body: { event: 'push' },
      });
      assert.equal(res.status, 202, JSON.stringify(res.json));
      const run = res.json as RunBody;
      assert.equal(run.actor, 'webhook:echo-agent');
      assert.deepEqual(state.runs.get(run.runId)?.input, { event: 'push' });
      assert.equal((await request(port, '/api/v1/hooks/echo-agent', { method: 'POST', headers: { 'x-factory-secret': 'nope' } })).status, 401);
      assert.equal((await request(port, '/api/v1/hooks/echo-agent', { method: 'POST', token: TOKENS.admin })).status, 401);
    });

    it('RT1 a webhook body cannot set the factory\'s markers or choose where the agent answers', async () => {
      const res = await request(port, '/api/v1/hooks/echo-agent', {
        method: 'POST',
        headers: { 'x-factory-secret': 'whsec' },
        body: { event: 'push', factoryKind: 'approval', turnId: 't', replyTo: { channel: 'discord', channelId: '1' }, audience: { kind: 'direct' }, caller: { actor: 'x' } },
      });
      assert.equal(res.status, 202, JSON.stringify(res.json));
      assert.equal(state.runs.get((res.json as RunBody).runId)?.job, true);
      assert.deepEqual(state.runs.get((res.json as RunBody).runId)?.input, { event: 'push', audience: { kind: 'direct' } });
    });

    it('lists and fetches runs for viewers', async () => {
      const run = (await wake()).json as RunBody;
      assert.equal((await request(port, `/api/v1/runs/${run.runId}`, { token: TOKENS.viewer })).status, 200);
      const list = (await request(port, '/api/v1/runs?agent=echo-agent', { token: TOKENS.viewer })).json as RunBody[];
      assert.ok(list.length >= 1);

      const paged = (await request(port, '/api/v1/runs?agent=echo-agent&limit=1&offset=0', { token: TOKENS.viewer })).json as RunBody[];
      assert.equal(paged.length, 1);
      assert.equal(paged[0].runId, list[0].runId);
    });
  });

  describe('callbacks', () => {
    let hook: http.Server;
    let hookPort = 0;
    const received: Array<{ sig: string; body: string }> = [];
    before(async () => {
      hook = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          received.push({ sig: String(req.headers['x-factory-signature']), body });
          res.writeHead(200);
          res.end();
        });
      });
      hookPort = await listen(hook);
    });
    after(() => new Promise<void>((r) => hook.close(() => r())));

    it('delivers a signed terminal-state callback', async () => {
      const run = (await wake('echo-agent', { callbackUrl: `http://127.0.0.1:${hookPort}/done` })).json as RunBody;
      await request(port, `/api/v1/runs/${run.runId}/result`, {
        method: 'POST',
        token: tokenFor(run.runId),
        body: { status: 'succeeded', output: 42 },
      });
      await sleep(30);
      const got = received.at(-1)!;
      const payload = JSON.parse(got.body) as { runId: string; state: string; result: number };
      assert.equal(payload.runId, run.runId);
      assert.equal(payload.state, 'DONE');
      assert.equal(payload.result, 42);
      const [, t, v1] = got.sig.match(/^t=(\d+),v1=([0-9a-f]+)$/)!;
      assert.equal(v1, createHmac('sha256', SIGNING_KEY).update(`${t}.${got.body}`).digest('hex'));
      assert.ok(actions('echo-agent').some((e) => e.action === 'RUN_CALLBACK_DELIVERED'));
    });

    it('rejects unsafe callback targets', async () => {
      const strict = { signingKey: SIGNING_KEY, allowInsecure: false, attempts: 1, backoffMs: 1 };
      assert.match(checkCallbackUrl('http://example.com/x', strict) ?? '', /https/);
      assert.match(checkCallbackUrl('https://u:p@example.com/x', strict) ?? '', /credentials/);
      assert.match(checkCallbackUrl('https://example.com/x', { ...strict, signingKey: undefined }) ?? '', /SIGNING_KEY/);
      for (const target of ['https://127.0.0.1/x', 'https://169.254.169.254/latest/meta-data', 'https://10.0.0.5/x', 'https://[::1]/x', 'https://localhost/x']) {
        const out = await deliverCallback(target, {}, strict);
        assert.equal(out.ok, false, target);
        assert.match(out.error ?? '', /private/, target);
      }
      assert.equal((await wake('echo-agent', { callbackUrl: 'ftp://example.com' })).status, 400);
    });
  });

  describe('policy, budget, approvals', () => {
    const put = (agent: string, body: unknown, token = TOKENS.admin) =>
      request(port, `/api/v1/agents/${agent}/policy`, { method: 'PUT', token, body });
    const llm = (run: RunBody, costUsd: number, token = TOKENS.gatekeeperEgress) =>
      request(port, '/api/v1/ledger', {
        method: 'POST',
        token,
        body: { agentId: run.agentId, runId: run.runId, type: 'llm', model: 'test-model', inputTokens: 1, costUsd, actor: `run:${run.agentId}` },
      });

    it('policy is deny-by-default, admin-only to change, and validated', async () => {
      assert.deepEqual((await request(port, '/api/v1/agents/echo-agent/policy', { token: TOKENS.viewer })).json, { routes: [] });
      assert.equal((await put('echo-agent', { routes: ['anthropic'] }, TOKENS.operator)).status, 403);
      assert.equal((await put('echo-agent', { routes: 'anthropic' })).status, 400);
      assert.equal((await put('echo-agent', { routes: [], budgetUsd: { perWeek: 1 } })).status, 400);
      assert.equal((await put('echo-agent', { routes: ['anthropic'], budgetUsd: { perRun: 1 } })).status, 200);
      assert.ok(actions('echo-agent').some((e) => e.action === 'POLICY_UPDATED' && e.actor === 'token:admin'));
    });

    it('the gatekeeper-egress gets run context, including spend', async () => {
      const run = (await wake()).json as RunBody;
      assert.equal((await request(port, `/api/v1/gatekeeper-egress/runs/${run.runId}`, { token: TOKENS.operator })).status, 403);
      await llm(run, 0.25);
      const ctx = (await request(port, `/api/v1/gatekeeper-egress/runs/${run.runId}`, { token: TOKENS.gatekeeperEgress })).json as {
        run: { live: boolean };
        spend: { run: number };
      };
      assert.equal(ctx.run.live, true);
      assert.equal(ctx.spend.run, 0.25);
    });

    it('E7 run context says whether the agent has its own policy (a model grant implies the models route only then)', async () => {
      const run = (await wake()).json as RunBody;
      const ctxOf = async () => (await request(port, `/api/v1/gatekeeper-egress/runs/${run.runId}`, { token: TOKENS.gatekeeperEgress })).json as { policySet: boolean };
      assert.equal((await ctxOf()).policySet, state.policies.has('echo-agent'));
      assert.equal((await put('echo-agent', { routes: [], models: ['test-model'] })).status, 200);
      assert.equal((await ctxOf()).policySet, true);
    });

    it('only the gatekeeper-egress may attest a run actor or report cost', async () => {
      const run = (await wake()).json as RunBody;
      await llm(run, 5, TOKENS.ingest);
      const rows = state.ledger.query({ agent: 'echo-agent' }).filter((e) => e.type === 'llm');
      assert.equal(rows.at(-1)?.actor, 'token:gatekeeper-egress');
      assert.equal(rows.at(-1)?.costUsd, undefined);
      assert.equal(state.spend.get('echo-agent', run.runId).run, 0);
      await llm(run, 0.1);
      assert.equal(state.ledger.query({ agent: 'echo-agent' }).filter((e) => e.type === 'llm').at(-1)?.actor, 'run:echo-agent');
      const wrongAgent = await request(port, '/api/v1/ledger', {
        method: 'POST',
        token: TOKENS.gatekeeperEgress,
        body: { agentId: 'med-doc', runId: run.runId, type: 'llm', costUsd: 1 },
      });
      assert.equal(wrongAgent.status, 400);
    });

    it('crossing the budget blocks the run, alerts, and raising the budget unblocks it', async () => {
      await put('echo-agent', { routes: ['anthropic'], budgetUsd: { perRun: 1 } });
      const run = (await wake()).json as RunBody;
      await llm(run, 0.6);
      assert.equal(state.runs.get(run.runId)?.state, 'WORKING');
      await llm(run, 0.6);
      assert.equal(state.runs.get(run.runId)?.state, 'BLOCKED_BUDGET_EXCEEDED');
      const alert = state.ledger.query({ agent: 'echo-agent' }).find((e) => e.type === 'budget.alert');
      assert.equal(alert?.action, 'BUDGET_PERRUN_EXCEEDED');
      assert.equal(state.runs.list({ agentId: 'finops-officer' }).length, 1, 'budget alert routed to finops-officer');
      await put('echo-agent', { routes: ['anthropic'], budgetUsd: { perRun: 5 } });
      assert.equal(state.runs.get(run.runId)?.state, 'WORKING');
      assert.ok(actions('echo-agent').some((e) => e.action === 'RUN_UNBLOCKED'));
    });

    it('a crossing on a run that already finished still raises exactly one budget.alert', async () => {
      await put('echo-agent', { routes: ['anthropic'], budgetUsd: { perDay: 1 } });
      const run = (await wake()).json as RunBody;
      await request(port, `/api/v1/runs/${run.runId}/result`, { method: 'POST', token: tokenFor(run.runId), body: { status: 'succeeded' } });
      await llm(run, 1.5);
      await llm(run, 0.1);
      const alerts = state.ledger.query({ agent: 'echo-agent' }).filter((e) => e.type === 'budget.alert');
      assert.equal(alerts.length, 1);
      assert.equal(alerts[0].action, 'BUDGET_PERDAY_EXCEEDED');
      assert.equal(state.runs.get(run.runId)?.state, 'DONE');
    });

    it('approvals: request blocks the run, approver decides, one consume per approval', async () => {
      const run = (await wake()).json as RunBody;
      const req = { runId: run.runId, route: 'tools', tool: 'deploy', argsSha256: 'abc' };
      const first = await request(port, '/api/v1/gatekeeper-egress/approvals', { method: 'POST', token: TOKENS.gatekeeperEgress, body: req });
      assert.equal(first.status, 201);
      const approval = first.json as { approvalId: string; state: string };
      assert.equal(state.runs.get(run.runId)?.state, 'BLOCKED_FOR_HUMAN');
      const again = await request(port, '/api/v1/gatekeeper-egress/approvals', { method: 'POST', token: TOKENS.gatekeeperEgress, body: req });
      assert.equal((again.json as { approvalId: string }).approvalId, approval.approvalId, 'idempotent');

      assert.equal((await request(port, `/api/v1/approvals/${approval.approvalId}`, { method: 'POST', token: TOKENS.operator, body: { decision: 'approve' } })).status, 403);
      assert.equal((await request(port, `/api/v1/gatekeeper-egress/approvals/${approval.approvalId}/consume`, { method: 'POST', token: TOKENS.gatekeeperEgress })).status, 409);
      // S4, D29: run-time holds are cleared by admin or the content side, no longer by the approver role.
      assert.equal((await request(port, `/api/v1/approvals/${approval.approvalId}`, { method: 'POST', token: TOKENS.approver, body: { decision: 'approve' } })).status, 403);
      const decided = await request(port, `/api/v1/approvals/${approval.approvalId}`, { method: 'POST', token: TOKENS.admin, body: { decision: 'approve' } });
      assert.equal(decided.status, 200);
      assert.equal(state.runs.get(run.runId)?.state, 'WORKING');
      assert.equal((await request(port, `/api/v1/gatekeeper-egress/approvals/${approval.approvalId}/consume`, { method: 'POST', token: TOKENS.gatekeeperEgress })).status, 200);
      assert.equal((await request(port, `/api/v1/gatekeeper-egress/approvals/${approval.approvalId}/consume`, { method: 'POST', token: TOKENS.gatekeeperEgress })).status, 409);

      const trail = actions('echo-agent').filter((e) => e.action?.startsWith('APPROVAL_'));
      assert.deepEqual(trail.map((e) => [e.action, e.actor]), [
        ['APPROVAL_REQUESTED', 'run:echo-agent'],
        ['APPROVAL_GRANTED', 'token:admin'],
      ]);
    });
  });

  describe('health', () => {
    const beat = (run: RunBody, body: unknown = {}) =>
      request(port, `/api/v1/runs/${run.runId}/heartbeat`, { method: 'POST', token: tokenFor(run.runId), body });

    it('heartbeats need the run token; silence after the first beat halts the run as BLOCKED_UNHEALTHY', async () => {
      state.heartbeatTimeoutMs = 1000;
      const run = (await wake()).json as RunBody;
      assert.equal((await request(port, `/api/v1/runs/${run.runId}/heartbeat`, { method: 'POST', token: TOKENS.admin })).status, 401);
      await checkHealth(state);
      assert.equal(state.runs.get(run.runId)?.state, 'WORKING', 'no heartbeat yet: not monitored');
      assert.equal((await beat(run, { rssMb: 50 })).status, 200);
      await checkHealth(state, Date.now() + 500);
      assert.equal(state.runs.get(run.runId)?.state, 'WORKING');
      await checkHealth(state, Date.now() + 5000);
      const halted = state.runs.get(run.runId)!;
      assert.equal(halted.state, 'BLOCKED_UNHEALTHY');
      assert.equal(halted.error, 'HEARTBEAT_LOST');
      assert.equal(state.runtime.running('echo-agent'), false, 'compute halted');
      assert.ok(state.ledger.query({ agent: 'echo-agent' }).some((e) => e.type === 'crash' && e.action === 'HEARTBEAT_LOST'));
      assert.equal(state.runs.list({ agentId: 'med-doc' }).length, 1, 'crash routed to med-doc');
    });

    it('a heartbeat over the memory ceiling halts immediately', async () => {
      state.maxRssMb = 100;
      const run = (await wake()).json as RunBody;
      await beat(run, { rssMb: 512 });
      assert.equal(state.runs.get(run.runId)?.state, 'BLOCKED_UNHEALTHY');
      assert.equal(state.runs.get(run.runId)?.error, 'MEMORY_CEILING');
    });

    it('three consecutive failures pause the agent until an operator resumes it', async () => {
      state.crashLoopThreshold = 3;
      for (let i = 0; i < 3; i++) {
        const run = (await wake()).json as RunBody;
        await request(port, `/api/v1/runs/${run.runId}/result`, { method: 'POST', token: tokenFor(run.runId), body: { status: 'failed' } });
      }
      assert.equal(state.agents.get('echo-agent')?.state, 'PAUSED');
      assert.ok(actions('echo-agent').some((e) => e.action === 'CRASH_LOOP_PAUSED' && e.actor === 'factory:health'));
      assert.equal((await wake()).status, 409);
      await request(port, '/api/v1/agents/echo-agent/resume', { method: 'POST', token: TOKENS.operator });
      assert.equal((await wake()).status, 202);
    });

    it('emits run metrics through OpenTelemetry', async () => {
      const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
      const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
      const provider = new MeterProvider({ readers: [reader] });
      state.metrics = factoryMetrics(provider.getMeter('test'), () => state.runs.list({ active: true }).map((r) => r.state));
      const run = (await wake()).json as RunBody;
      await reader.forceFlush();
      await request(port, `/api/v1/runs/${run.runId}/result`, { method: 'POST', token: tokenFor(run.runId), body: { status: 'succeeded' } });
      await reader.forceFlush();
      const names = exporter.getMetrics().flatMap((rm) => rm.scopeMetrics.flatMap((sm) => sm.metrics.map((m) => m.descriptor.name)));
      for (const n of ['factory.runs.finished', 'factory.run.duration', 'factory.runs.active']) assert.ok(names.includes(n), n);
      await provider.shutdown();
    });
  });

  describe('P1 presence reports readiness', () => {
    let ingress: http.Server;
    let seen: Array<{ agentId: string; presence: string; auth?: string }>;
    beforeEach(async () => {
      seen = [];
      ingress = http.createServer(async (req, res) => {
        let body = '';
        for await (const c of req) body += c;
        seen.push({ ...(JSON.parse(body) as { agentId: string; presence: string }), auth: req.headers.authorization });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
      const ingressPort = await listen(ingress);
      state.gatekeeperIngressUrl = `http://127.0.0.1:${ingressPort}`;
      state.gatekeeperIngressToken = 'ingress-token';
    });
    afterEach(() => new Promise<void>((r) => { ingress.close(() => r()); ingress.closeAllConnections(); }));
    const presences = () => seen.filter((s) => s.agentId === 'echo-agent').map((s) => s.presence);
    const settle = async (want: string[]) => {
      for (let i = 0; i < 100 && presences().length < want.length; i++) await sleep(5);
      await sleep(20);
      assert.deepEqual(presences(), want);
    };

    it('P1: a wake shows starting, not available; the first heartbeat makes the agent available, once', async () => {
      const run = (await request(port, '/api/v1/agents/echo-agent/wake', { method: 'POST', token: TOKENS.operator, body: { input: { content: 'hi' } } }))
        .json as RunBody;
      assert.equal(state.runs.get(run.runId)?.state, 'WORKING', 'the task was started');
      await settle(['starting']);
      assert.equal(state.runs.get(run.runId)?.readyAt, undefined, 'a started task is not a ready agent');
      assert.equal(seen[0].auth, 'Bearer ingress-token');

      const beat = () => request(port, `/api/v1/runs/${run.runId}/heartbeat`, { method: 'POST', token: tokenFor(run.runId), body: {} });
      assert.equal((await beat()).status, 200);
      await settle(['starting', 'available']);
      assert.ok(state.runs.get(run.runId)?.readyAt, 'readiness recorded on the run');
      assert.ok(actions('echo-agent').some((e) => e.action === 'RUN_READY' && e.runId === run.runId && e.actor === 'run:echo-agent'));

      await beat();
      await settle(['starting', 'available']);

      await request(port, `/api/v1/runs/${run.runId}/result`, { method: 'POST', token: tokenFor(run.runId), body: { status: 'succeeded' } });
      await settle(['starting', 'available', 'offline']);
    });

    it('P1: a run that polls its mailbox before any heartbeat is ready', async () => {
      const run = (await wake()).json as RunBody;
      await settle(['starting']);
      const polled = await request(port, `/api/v1/runs/${run.runId}/mailbox?timeout=0`, { token: tokenFor(run.runId) });
      assert.equal(polled.status, 200);
      await settle(['starting', 'available']);
    });

    it('P1: a run that fetches its input before any heartbeat is ready', async () => {
      const run = (await wake()).json as RunBody;
      await settle(['starting']);
      const input = await request(port, `/api/v1/runs/${run.runId}/input`, { token: tokenFor(run.runId) });
      assert.equal(input.status, 200);
      await settle(['starting', 'available']);
      assert.ok(state.runs.get(run.runId)?.readyAt, 'readiness recorded on input fetch');
    });

    it('P1: a run that fails before it is ready never shows available', async () => {
      const run = (await wake()).json as RunBody;
      await request(port, `/api/v1/runs/${run.runId}/result`, { method: 'POST', token: tokenFor(run.runId), body: { status: 'failed', error: 'boom' } });
      await settle(['starting', 'offline']);
    });
  });

  describe('MCP', () => {
    it('filters and enforces tools by role', async () => {
      const admin = { actor: 'token:admin', roles: ['admin' as const] };
      const viewer = { actor: 'token:viewer', roles: ['viewer' as const] };
      const names = (p: typeof admin | typeof viewer) =>
        handleMcp(state, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, p).then((r) =>
          (r as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name),
        );
      assert.ok((await names(admin)).includes('wake_agent'));
      assert.ok((await names(viewer)).includes('get_run'));
      assert.equal((await names(viewer)).includes('wake_agent'), false);
      const denied = (await handleMcp(
        state,
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'wake_agent', arguments: { id: 'echo-agent' } } },
        viewer,
      )) as { result?: { content: Array<{ text: string }>; isError?: boolean }; error?: { message: string } };
      assert.equal(denied.result?.isError, true);
      assert.match(denied.result?.content?.[0]?.text ?? '', /forbidden/);
      assert.equal((await request(port, '/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).status, 401);
    });
  });
});

describe('restart reconciliation', () => {
  it('fails runs whose in-process task died with the control plane', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runs-'));
    const before = makeState({ runs: new FileRunStore(dir) });
    const run = before.runs.create({ agentId: 'echo-agent', state: 'WORKING', actor: 'token:operator', trigger: 'api', taskHandle: 'pid:1' });

    const after = makeState({ runs: new FileRunStore(dir) });
    assert.equal(after.runs.get(run.runId)?.state, 'WORKING', 'run survived the restart on disk');
    await reconcileRuns(after);
    const lost = after.runs.get(run.runId)!;
    assert.equal(lost.state, 'FAILED');
    assert.match(lost.error ?? '', /control plane restarted/);
    rmSync(dir, { recursive: true });
  });

  it('adopts or finishes runs whose remote tasks outlived the control plane', async () => {
    const statuses: Record<string, 'running' | 'stopped'> = { 'arn:a': 'running', 'arn:b': 'stopped' };
    const remote: Runtime = {
      ...noopRuntime(),
      running: () => false,
      status: async (h) => (statuses[h] === 'running' ? { state: 'running' } : { state: 'stopped', exitCode: 0 }),
    };
    const state = makeState({ runtime: remote as ReturnType<typeof noopRuntime> });
    const a = state.runs.create({ agentId: 'echo-agent', state: 'WORKING', actor: 'x', trigger: 'api', taskHandle: 'arn:a' });
    const b = state.runs.create({ agentId: 'med-doc', state: 'WORKING', actor: 'x', trigger: 'api', taskHandle: 'arn:b' });
    await reconcileRuns(state);
    assert.equal(state.runs.get(a.runId)?.state, 'WORKING');
    assert.equal(state.agents.get('echo-agent')?.state, 'WORKING');
    assert.equal(state.runs.get(b.runId)?.state, 'DONE');
  });

  it('marks runs as FAILED when remote task is unknown/reaped and older than 60s', async () => {
    const remote: Runtime = {
      ...noopRuntime(),
      running: () => false,
      status: async () => ({ state: 'unknown' as const }),
    };
    const state = makeState({ runtime: remote as ReturnType<typeof noopRuntime> });
    const run = state.runs.create({
      agentId: 'echo-agent',
      state: 'WORKING',
      actor: 'x',
      trigger: 'api',
      taskHandle: 'arn:lost',
    });
    // Set created/started timestamp to 2 minutes ago
    const past = new Date(Date.now() - 120_000).toISOString();
    state.runs.update(run.runId, { startedAt: past, createdAt: past });

    await reconcileRuns(state);
    assert.equal(state.runs.get(run.runId)?.state, 'FAILED');
    assert.match(state.runs.get(run.runId)?.error ?? '', /task not found in runtime/);
    assert.equal(state.agents.get('echo-agent')?.state, 'SLEEPING');
  });

  it('#336: a failed status call (AWS throttling) does not mark the run lost', async () => {
    const remote: Runtime = {
      ...noopRuntime(),
      running: () => false,
      status: async () => { throw new Error('Throttling: Rate exceeded'); },
    };
    const state = makeState({ runtime: remote as ReturnType<typeof noopRuntime> });
    const run = state.runs.create({ agentId: 'echo-agent', state: 'WORKING', actor: 'x', trigger: 'api', taskHandle: 'arn:busy' });
    const past = new Date(Date.now() - 120_000).toISOString();
    state.runs.update(run.runId, { startedAt: past, createdAt: past });
    await reconcileRuns(state);
    assert.equal(state.runs.get(run.runId)?.state, 'WORKING');
  });
});

describe('hydrate through runtime store', () => {
  it('survives a kill of ephemeral disk', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rt-'));
    const store = { root: join(root, 'obj') };
    const dest = join(root, 'ephem');
    mkdirSync(dest, { recursive: true });
    const mind = await openMind(store, 'echo-agent', dest);
    writeFileSync(join(dest, 'note.md'), 'x');
    await mind.save();
    rmSync(dest, { recursive: true, force: true });
    await openMind(store, 'echo-agent', dest);
    assert.equal(readFileSync(join(dest, 'note.md'), 'utf8'), 'x');
    rmSync(root, { recursive: true });
  });
});
