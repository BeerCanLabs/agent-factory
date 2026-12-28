// RT7: the always-warm switch and the waiting container's own route, over HTTP with the real control plane.
import { after, before, describe, it } from 'node:test';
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
import { MemoryRunStore, ReadyContainers, type Run, type RunContext, type Runtime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { waitForWork } from '@beercanlabs/factory-hydrate';
import { createFactoryServer, type FactoryState } from './app.js';
import { readyMonthlyUsd, startSeconds } from './ready-containers.js';
import { loadSkills } from './skills.js';

const [ADMIN, OWNER, OTHER, VIEWER] = ['admin-warm', 'owner-warm', 'other-warm', 'viewer-warm'];
const SHA = '6'.repeat(40);
type Launched = { env: Record<string, string>; handle: string; ready?: string };

describe('RT7 always warm, over HTTP', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let state: FactoryState;
  let port = 0;
  const ledger = new MemoryLedger();
  const launched: Launched[] = [];
  const stopped: string[] = [];
  const call = async (method: string, path: string, body?: unknown, token = ADMIN) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const settings = (body: unknown, token?: string) => call('PUT', '/api/v1/agents/mine/settings', body, token);
  const waiting = () => launched.filter((l) => l.ready && !stopped.includes(l.handle));
  const actions = () => ledger.query({ agentId: 'mine' }).map((e) => (e as { action?: string }).action);

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-warm-'));
    const runtime: Runtime = {
      readyContainers: true,
      running: () => false,
      deliver: async () => undefined,
      start: async (_a, _s, c: RunContext) => {
        launched.push({ env: c.runEnv, handle: `h${launched.length + 1}`, ...(c.ready ? { ready: c.ready } : {}) });
        return { handle: launched.at(-1)!.handle };
      },
      stop: async (_a, handle) => (stopped.push(handle!), 0),
    };
    state = {
      agents: new Map(), registryDir: join(dir, 'registry'), defaultModel: 'test-model', ledger, version: '0.1.0', providers: [envProvider({})], runtime, runs: new MemoryRunStore(), runTokens: new RunTokens('warm-run-token-key-0123456789abcdef'),
      auth: bearerAuth([{ name: 'admin', token: ADMIN!, roles: ['admin'] }, { name: 'owner-svc', token: OWNER!, roles: [] }, { name: 'other-svc', token: OTHER!, roles: [] }, { name: 'viewer', token: VIEWER!, roles: ['viewer'] }]),
      callbacks: { allowedProtocols: ['http:'], allowedHostnames: [], allowPrivateIps: true }, approvals: new ApprovalStore(), policies: new PolicyStore(), spend: new SpendTracker(), resolveCommit: async () => SHA,
      secretValues: new Set(), idleMs: 0, idleTimers: new Map(), mailboxes: new Map(),
    } as unknown as FactoryState;
    state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
    loadSkills(state, join(dir, 'skills'));
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
    state.publicUrl = `http://127.0.0.1:${port}`;
    assert.equal((await call('POST', '/api/v1/registry/agents', { repo: 'https://github.com/example/SM-mine', commit: SHA, cartridge: { id: 'mine', name: 'mine', memory: { archetype: 'personal-assistant' } } })).status, 201);
    assert.equal((await call('PUT', '/api/v1/agents/mine/owners', { owners: ['token:owner-svc'] })).status, 200);
    state.agents.get('mine')!.state = 'SLEEPING';
  });
  after(async () => {
    for (const t of state.idleTimers.values()) clearTimeout(t);
    cp.closeAllConnections();
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('RT7 off by default, with its monthly cost beside it, and refused where it cannot work', async () => {
    const got = await call('GET', '/api/v1/agents/mine/settings', undefined, OWNER);
    assert.equal(got.body.alwaysWarm, false);
    assert.equal(got.body.warm.supported, false);
    assert.equal(typeof got.body.warm.estMonthlyUsd, 'number');
    assert.equal((await settings({ alwaysWarm: true })).status, 501);
    state.ready = new ReadyContainers(state, { holdMs: 100, confirmMs: 3000 });
    assert.equal((await settings({ alwaysWarm: true })).body.error, 'policy_not_set');
    assert.equal((await call('PUT', '/api/v1/agents/mine/policy', { routes: ['models'], budgetUsd: { perDay: 5 } })).status, 200);
  });

  it('RT7 only its owner or an admin turns it on, and the change is recorded', async () => {
    for (const token of [OTHER, VIEWER]) assert.equal((await settings({ alwaysWarm: true }, token)).status, 403);
    assert.equal((await settings({ alwaysWarm: 'yes' })).status, 400);
    const on = await settings({ alwaysWarm: true }, OWNER);
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.deepEqual([on.body.alwaysWarm, on.body.changed], [true, ['alwaysWarm']]);
    assert.ok(actions().includes('ALWAYS_WARM_ON'));
    assert.equal(state.policies.get('mine').alwaysWarm, true);
    assert.equal(state.configs!.current('mine')!.policy?.alwaysWarm, true, 'kept with the versioned configuration');
    await state.ready!.tick();
    assert.equal(waiting().length, 1);
  });

  it('RT7 an admin’s policy change that does not name it leaves it on', async () => {
    assert.equal((await call('PUT', '/api/v1/agents/mine/policy', { routes: ['models'], budgetUsd: { perDay: 6 } })).status, 200);
    assert.equal(state.policies.get('mine').alwaysWarm, true);
  });

  it('RT7, S1 the waiting container has no run token, and its secret opens only its own claim', async () => {
    const [c] = waiting();
    assert.equal(c!.env.FACTORY_RUN_TOKEN, undefined);
    const secret = c!.env.FACTORY_READY_SECRET!;
    const claim = `/api/v1/ready-containers/${c!.env.FACTORY_READY_ID}/claim`;
    assert.equal((await call('POST', claim, {}, 'someone-else')).status, 401);
    assert.equal((await call('POST', claim, {}, ADMIN)).status, 401);
    for (const path of ['/api/v1/agents', '/api/v1/agents/mine/settings', '/api/v1/runs']) assert.equal((await call('GET', path, undefined, secret)).status, 401, path);
    assert.equal((await call('POST', claim, {}, secret)).status, 204);
    assert.equal((await call('POST', claim, { confirm: true }, secret)).status, 410);
  });

  it('RT7 the next message goes to the waiting container, whole, and nothing is started for it', async () => {
    const [c] = waiting();
    const env: NodeJS.ProcessEnv = { ...c!.env };
    const container = waitForWork(env);
    const before = launched.filter((l) => !l.ready).length;
    const woken = await call('POST', '/api/v1/agents/mine/wake', { input: { text: 'hello' } });
    assert.equal(woken.status, 202, JSON.stringify(woken.body));
    assert.equal(await container, true);
    assert.equal(launched.filter((l) => !l.ready).length, before);
    const run = state.runs.get(env.FACTORY_RUN_ID!)!;
    assert.equal(run.startedFrom, 'warm');
    const input = await call('GET', `/api/v1/runs/${run.runId}/input`, undefined, env.FACTORY_RUN_TOKEN);
    assert.match(JSON.stringify(input.body.input), /hello/);
    assert.equal(env.FACTORY_READY_SECRET, undefined);
    await call('POST', `/api/v1/runs/${run.runId}/result`, { status: 'succeeded' }, env.FACTORY_RUN_TOKEN);
    assert.ok(stopped.includes(run.taskHandle!));
  });

  it('RT7 pausing stops it at once', async () => {
    await state.ready!.tick();
    assert.equal(waiting().length, 1);
    assert.equal((await call('POST', '/api/v1/agents/mine/pause', {})).status, 200);
    await state.ready!.tick();
    assert.equal(waiting().length, 0);
    assert.equal((await settings({ alwaysWarm: false }, OWNER)).body.alwaysWarm, false);
    assert.ok(actions().includes('ALWAYS_WARM_OFF'));
  });
});

describe('RT7 what it costs and what it saves', () => {
  it('RT7 the estimate follows where the factory runs', () => {
    assert.equal(readyMonthlyUsd({ FACTORY_RUNTIME: 'docker' }), 0);
    const aws = readyMonthlyUsd({ FACTORY_RUNTIME: 'ecs' });
    assert.ok(aws >= 8 && aws <= 10, String(aws));
    assert.ok(readyMonthlyUsd({ FACTORY_RUNTIME: 'cloudrun' }) > aws);
  });

  it('RT4 the time to the first model call is reported for both kinds of start', () => {
    const run = (seconds: number, startedFrom?: 'warm') => ({ createdAt: '2026-12-28T00:00:00Z', ...(startedFrom ? { startedFrom } : {}), stages: { launchRequested: '2026-12-28T00:00:00Z', firstModelCall: new Date(Date.parse('2026-12-28T00:00:00Z') + seconds * 1000).toISOString() } }) as unknown as Run;
    assert.deepEqual(startSeconds([run(20), run(30), run(22), run(2, 'warm'), run(3, 'warm')]), { cold: 22, ready: 2 });
    assert.deepEqual(startSeconds([]), {});
  });
});
