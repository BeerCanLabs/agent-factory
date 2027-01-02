import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentRecord } from '@beercanlabs/factory-registrar';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import {
  bumpSecretGeneration,
  createRun,
  FileRunStore,
  finishRun,
  MemoryRunStore,
  dockerDeployProvider,
  dockerRuntime,
  dockerApi,
  parseImageMap,
  reconcileRuns,
  secretGeneration,
  type DockerApi,
  type PropertyManagerState,
} from './index.js';

describe('Property Manager index and dockerDeployProvider', () => {
  it('exports docker utilities from index', () => {
    assert.equal(typeof dockerDeployProvider, 'function');
    assert.equal(typeof dockerRuntime, 'function');
    assert.equal(typeof dockerApi, 'function');
    assert.equal(typeof parseImageMap, 'function');
  });

  it('dockerDeployProvider builds images, provisions identities, and registers compute', async () => {
    const images: Record<string, string> = { 'known-agent': 'custom-image:1' };
    const provider = dockerDeployProvider(images);

    // buildImage
    assert.equal(await provider.buildImage('known-agent'), 'custom-image:1');
    assert.equal(await provider.buildImage('new-agent'), 'factory-agent-new-agent:dev');

    // buildSkillsImage
    assert.equal(await provider.buildSkillsImage('new-agent', { image: 'base-img:v1' }), 'base-img:v1');

    // provisionIdentity
    assert.deepEqual(await provider.provisionIdentity('new-agent'), { identity: 'docker:new-agent' });

    // registerCompute mutates images map
    await provider.registerCompute('new-agent', 'updated-image:v2');
    assert.equal(images['new-agent'], 'updated-image:v2');
    assert.equal(await provider.buildImage('new-agent'), 'updated-image:v2');
  });

  it('dockerRuntime.start falls back to sha256:<digest> when repo@sha256:<digest> returns 404', async () => {
    const digest = 'a'.repeat(64);
    const repoWithDigest = `factory-agent-runtime@sha256:${digest}`;
    const calls: Array<{ method: string; path: string; body?: any }> = [];
    const api: DockerApi = async (method, path, body: any) => {
      calls.push({ method, path, body });
      if (path.startsWith('/containers/create')) {
        if (body?.Image === repoWithDigest) {
          return { status: 404, body: { message: 'No such image' } };
        }
        return { status: 201, body: { Id: 'fallback-c123' } };
      }
      if (path.endsWith('/start')) return { status: 204, body: {} };
      return { status: 200, body: {} };
    };

    const rt = dockerRuntime({
      api,
      images: { 'test-agent': repoWithDigest },
      network: 'test-net',
    });

    const agent: AgentRecord = {
      id: 'test-agent',
      name: 'Test',
      role: 'agent',
      state: 'IDLE',
      provider: 'local',
      artifact: '',
      requires: [],
      triggers: [],
      memoryPrefix: 'test-agent',
      dir: '/tmp',
    };

    const { handle } = await rt.start(agent, {}, { runId: 'run-fallback', runEnv: {} });
    assert.equal(handle, 'docker:fallback-c123');

    const createCalls = calls.filter((c) => c.path.startsWith('/containers/create'));
    assert.equal(createCalls.length, 2);
    assert.equal(createCalls[0].body.Image, repoWithDigest);
    assert.equal(createCalls[1].body.Image, `sha256:${digest}`);
  });
});

describe('Property Manager lifecycle concurrency & trigger attribution (#345)', () => {
  it('never starts two containers concurrently when createRun arrives during finishRun teardown, and stamps trigger on ledger rows', async () => {
    let liveContainers = 0;
    let maxConcurrentContainers = 0;
    const startedRunIds: string[] = [];

    const agent: AgentRecord = {
      id: 'donna',
      name: 'Donna',
      role: 'agent',
      state: 'IDLE',
      provider: 'local',
      artifact: '',
      requires: [],
      triggers: [],
      memoryPrefix: 'donna',
      dir: '/tmp',
    };

    const ledger = new MemoryLedger();
    const state: PropertyManagerState = {
      agents: new Map([['donna', agent]]),
      ledger,
      providers: [envProvider({})],
      runtime: {
        async start(_agent, _secrets, ctx) {
          liveContainers++;
          maxConcurrentContainers = Math.max(maxConcurrentContainers, liveContainers);
          startedRunIds.push(ctx.runId);
          await new Promise((r) => setTimeout(r, 25));
          return { handle: `h-${ctx.runId}` };
        },
        async stop() {
          await new Promise((r) => setTimeout(r, 40));
          liveContainers--;
        },
        running: () => [],
      },
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('pm-concurrency-test-key-0123456789abcdef'),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      policies: { get: () => ({ routes: [], models: [] }), has: () => true },
      spend: new SpendTracker(),
      idleMs: 0,
      idleTimers: new Map(),
      secretValues: new Set(),
    };

    // 1) Start first scheduled run
    const r1 = await createRun(state, 'donna', { actor: 'factory:scheduler', trigger: 'schedule' });
    assert.equal(r1.status, 202);
    const run1Id = (r1.body as { runId: string }).runId;

    // 2) Queue second scheduled run while r1 is running
    const r2 = await createRun(state, 'donna', { actor: 'factory:scheduler', trigger: 'schedule' });
    const run2Id = (r2.body as { runId: string; state: string }).runId;
    assert.equal((r2.body as { state: string }).state, 'QUEUED');

    // 3) Begin finishing r1 (slow 40ms runtime.stop); mid-teardown, an interactive conversation wake arrives!
    const finishing1 = finishRun(state, run1Id, 'DONE', { actor: 'run:donna', exitCode: 0 });
    await new Promise((r) => setTimeout(r, 10));
    const r3 = await createRun(state, 'donna', { actor: 'factory:ingress', trigger: 'conversation' });
    const run3Id = (r3.body as { runId: string; state: string }).runId;
    assert.equal((r3.body as { state: string }).state, 'QUEUED', 'must queue behind finishing/queued runs, never launch concurrently');

    await finishing1;
    assert.equal(maxConcurrentContainers, 1, 'at most 1 container may run at once');
    assert.deepEqual(startedRunIds, [run1Id, run2Id], 'FIFO order preserved');

    // 4) Finish r2 -> r3 starts
    await finishRun(state, run2Id, 'DONE', { actor: 'run:donna', exitCode: 0 });
    assert.equal(maxConcurrentContainers, 1);
    assert.deepEqual(startedRunIds, [run1Id, run2Id, run3Id]);

    await finishRun(state, run3Id, 'DONE', { actor: 'run:donna', exitCode: 0 });
    assert.equal(liveContainers, 0);

    // Verify ledger rows carry authoritative trigger
    const run1Events = ledger.query().filter((e) => e.runId === run1Id);
    assert.ok(run1Events.length >= 2);
    for (const ev of run1Events) assert.equal(ev.trigger, 'schedule');
    const run3Events = ledger.query().filter((e) => e.runId === run3Id);
    assert.ok(run3Events.length >= 2);
    for (const ev of run3Events) assert.equal(ev.trigger, 'conversation');
  });

  it('F1: skips SLEEPING and offline ingress presence notification when handing straight off to a QUEUED run (#345)', async () => {
    const http = await import('node:http');
    const presenceEvents: Array<{ agentId: string; presence: string }> = [];
    const ingress = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        if (req.url === '/api/v1/presence') presenceEvents.push(JSON.parse(b));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise<void>((r) => ingress.listen(0, '127.0.0.1', r));
    const port = (ingress.address() as { port: number }).port;

    try {
      const agent: AgentRecord = {
        id: 'donna',
        name: 'Donna',
        role: 'agent',
        state: 'SLEEPING',
        provider: 'local',
        artifact: '',
        requires: [],
        triggers: [],
        memoryPrefix: 'donna',
        warmDownSeconds: 300,
        dir: '/tmp',
      };
      const state: PropertyManagerState = {
        agents: new Map([['donna', agent]]),
        ledger: new MemoryLedger(),
        providers: [envProvider({})],
        runtime: {
          start: async (_a, _s, ctx) => ({ handle: `h-${ctx.runId}` }),
          stop: async () => {},
          running: () => false,
        },
        runs: new MemoryRunStore(),
        runTokens: new RunTokens('pm-f1-test-key-0123456789abcdef01234567'),
        callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
        policies: { get: () => ({ routes: [], models: [] }), has: () => true },
        spend: new SpendTracker(),
        gatekeeperIngressUrl: `http://127.0.0.1:${port}`,
        gatekeeperIngressToken: 'test-tok', // secret-scan:allow
        idleMs: 0,
        idleTimers: new Map(),
        secretValues: new Set(),
      };

      const r1 = await createRun(state, 'donna', { actor: 'factory:scheduler', trigger: 'schedule' });
      const run1Id = (r1.body as { runId: string }).runId;
      const r2 = await createRun(state, 'donna', { actor: 'factory:ingress', trigger: 'conversation' });
      const run2Id = (r2.body as { runId: string }).runId;
      presenceEvents.length = 0;

      // Finishing r1 while r2 is QUEUED must NOT emit 'offline' or drop agent.state to SLEEPING
      await finishRun(state, run1Id, 'DONE', { actor: 'run:donna', exitCode: 0 });
      assert.equal(agent.state, 'WORKING');
      assert.deepEqual(
        presenceEvents.map((e) => e.presence),
        ['starting'],
        'must emit starting for r2 without an intervening offline',
      );

      // Finishing r2 with no more queued runs emits 'offline' and sets SLEEPING
      presenceEvents.length = 0;
      await finishRun(state, run2Id, 'DONE', { actor: 'run:donna', exitCode: 0 });
      assert.equal(agent.state, 'SLEEPING');
      assert.deepEqual(presenceEvents.map((e) => e.presence), ['offline']);
    } finally {
      await new Promise<void>((r) => ingress.close(() => r()));
    }
  });

  it('F3: pre-start failures when draining a QUEUED run mark it FAILED without rejecting finishRun and still advance subsequent QUEUED runs (#345)', async () => {
    let secretShouldThrow = false;
    let secretPresent = true;
    const startedRunIds: string[] = [];

    const agent: AgentRecord = {
      id: 'donna',
      name: 'Donna',
      role: 'agent',
      state: 'SLEEPING',
      provider: 'local',
      artifact: '',
      requires: ['DYNAMIC_SECRET'],
      ungated: ['DYNAMIC_SECRET'],
      triggers: [],
      memoryPrefix: 'donna',
      dir: '/tmp',
    };

    const state: PropertyManagerState = {
      agents: new Map([['donna', agent]]),
      ledger: new MemoryLedger(),
      providers: [
        {
          name: 'flaky',
          async get(name: string) {
            if (secretShouldThrow) throw new Error('secrets backend timeout');
            return secretPresent && name === 'DYNAMIC_SECRET' ? 'val-1234' : undefined;
          },
        },
      ],
      runtime: {
        start: async (_a, _s, ctx) => {
          startedRunIds.push(ctx.runId);
          return { handle: `h-${ctx.runId}` };
        },
        stop: async () => {},
        running: () => false,
      },
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('pm-f3-test-key-0123456789abcdef01234567'),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      policies: { get: () => ({ routes: [], models: [] }), has: () => true },
      spend: new SpendTracker(),
      idleMs: 0,
      idleTimers: new Map(),
      secretValues: new Set(),
    };

    const r1 = await createRun(state, 'donna', { actor: 'factory:scheduler', trigger: 'schedule' });
    const run1Id = (r1.body as { runId: string }).runId;
    const r2 = await createRun(state, 'donna', { actor: 'factory:ingress', trigger: 'conversation' });
    const run2Id = (r2.body as { runId: string }).runId;
    const r3 = await createRun(state, 'donna', { actor: 'factory:ingress', trigger: 'conversation' });
    const run3Id = (r3.body as { runId: string }).runId;
    const r4 = await createRun(state, 'donna', { actor: 'factory:ingress', trigger: 'conversation' });
    const run4Id = (r4.body as { runId: string }).runId;
    const r5 = await createRun(state, 'donna', { actor: 'factory:ingress', trigger: 'conversation' });
    const run5Id = (r5.body as { runId: string }).runId;

    // Force uncached bindAgentSecrets to throw on r2, miss secret on r3, throw in runTokens.mint on r4, then succeed on r5!
    state.secretCache?.clear();
    let bindCalls = 0;
    state.providers = [
      {
        name: 'flaky-seq',
        async get(name: string) {
          bindCalls++;
          if (bindCalls === 1) throw new Error('transient vault failure');
          if (bindCalls === 2) return undefined; // missing secret -> PRE_FLIGHT_MISSING_SECRET
          return name === 'DYNAMIC_SECRET' ? 'val-1234' : undefined;
        },
      },
    ];
    const realTokens = state.runTokens;
    state.runTokens = {
      mint: async (r) => {
        if (r.runId === run4Id) throw new Error('token signer unavailable');
        return realTokens.mint(r);
      },
    } as RunTokens;

    // finishRun(r1) must NOT reject even though r2 throws in bindAgentSecrets, r3 hits PRE_FLIGHT_MISSING_SECRET, and r4 throws in runTokens.mint; r5 must start!
    const done1 = await finishRun(state, run1Id, 'DONE', { actor: 'run:donna', exitCode: 0 });
    assert.equal(done1.state, 'DONE');
    assert.equal(state.runs.get(run2Id)?.state, 'FAILED', 'r2 transitioned to FAILED instead of wedging in STARTING');
    assert.equal(state.runs.get(run3Id)?.state, 'PRE_FLIGHT_MISSING_SECRET', 'r3 recorded PRE_FLIGHT_MISSING_SECRET');
    assert.equal(state.runs.get(run4Id)?.state, 'FAILED', 'r4 mint error transitioned to FAILED instead of wedging in STARTING');
    assert.equal(state.runs.get(run5Id)?.state, 'WORKING', 'r5 behind r2, r3, and r4 still advanced to WORKING');
    assert.deepEqual(startedRunIds, [run1Id, run5Id]);

    await finishRun(state, run5Id, 'DONE', { actor: 'run:donna', exitCode: 0 });
  });
});


describe('GAP-255 policy env and bound secrets', () => {
  it('never replaces a bound secret: the docker container gets the secret, and the other settings', async () => {
    const created: Array<{ Env: string[] }> = [];
    const api: DockerApi = async (_method, path, body: any) => {
      if (path.startsWith('/containers/create')) {
        created.push(body);
        return { status: 201, body: { Id: 'c-env' } };
      }
      if (path.endsWith('/start')) return { status: 204, body: {} };
      return { status: 200, body: {} };
    };
    const agent: AgentRecord = {
      id: 'flow',
      name: 'Flow',
      role: 'agent',
      state: 'SLEEPING',
      provider: 'local',
      artifact: '',
      requires: ['SDLC_SHARED'],
      triggers: [],
      memoryPrefix: 'flow',
      dir: '/tmp',
    };
    const state: PropertyManagerState = {
      agents: new Map([['flow', agent]]),
      ledger: new MemoryLedger(),
      providers: [envProvider({ SDLC_SHARED: 'bound-secret-value' })],
      runtime: dockerRuntime({ api, images: { flow: 'factory-agent-runtime:dev' }, network: 'test-net' }),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('pm-gap255-test-key-0123456789abcdef0123'),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      policies: { get: () => ({ routes: [], models: [], env: { SDLC_SHARED: 'policy-value', SDLC_FLEET_CONFIG: '{}' } }), has: () => true },
      spend: new SpendTracker(),
      idleMs: 0,
      idleTimers: new Map(),
      secretValues: new Set(),
    };
    const r = await createRun(state, 'flow', { actor: 'factory:scheduler', trigger: 'schedule' });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    const env = created.at(-1)!.Env;
    assert.ok(env.includes('SDLC_SHARED=bound-secret-value'), env.join(' '));
    assert.ok(!env.includes('SDLC_SHARED=policy-value'));
    assert.ok(env.includes('SDLC_FLEET_CONFIG={}'));
  });
});

describe('GAP-269 pre-flight secret invalidation (#503)', () => {
  it('a pre-flight read in flight at an invalidation does not cache the stale secret; a sibling secret still caches', async () => {
    const stored = new Map<string, string>([
      ['SECRET_A', 'old-secret-a-value'],
      ['SECRET_B', 'secret-b-value-ok'],
    ]);
    let releaseRead: () => void = () => {};
    const gate = new Promise<void>((resolve) => { releaseRead = resolve; });
    let entered: () => void = () => {};
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const reads: string[] = [];
    let seen: Record<string, string> = {};

    const agent: AgentRecord = {
      id: 'preflight',
      name: 'Preflight',
      role: 'agent',
      state: 'SLEEPING',
      provider: 'local',
      artifact: '',
      requires: ['SECRET_A', 'SECRET_B'],
      ungated: ['SECRET_A', 'SECRET_B'],
      triggers: [],
      memoryPrefix: 'preflight',
      dir: '/tmp',
    };
    const state: PropertyManagerState = {
      agents: new Map([['preflight', agent]]),
      ledger: new MemoryLedger(),
      providers: [{
        name: 'slow',
        async get(name: string) {
          reads.push(name);
          const atStart = stored.get(name);
          if (name === 'SECRET_A' && reads.filter((n) => n === 'SECRET_A').length === 1) {
            entered();
            await gate;
            return atStart;
          }
          return stored.get(name);
        },
      }],
      runtime: {
        start: async (_a, secrets) => {
          seen = secrets;
          return { handle: 'h-preflight' };
        },
        stop: async () => {},
        running: () => false,
      },
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('pm-gap269-test-key-0123456789abcdef012345'),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      policies: { get: () => ({ routes: [], models: [] }), has: () => true },
      spend: new SpendTracker(),
      idleMs: 0,
      idleTimers: new Map(),
      secretValues: new Set(),
    };

    const waking = createRun(state, 'preflight', { actor: 'factory:scheduler', trigger: 'schedule' });
    await started;
    stored.set('SECRET_A', 'new-secret-a-value');
    // The same bump `invalidateSecret` performs. Deleting the cache entry is the other half of that invalidation.
    bumpSecretGeneration(state, 'SECRET_A');
    state.secretCache?.delete('SECRET_A');
    assert.equal(secretGeneration(state, 'SECRET_A'), 1);
    assert.equal(secretGeneration(state, 'SECRET_B'), 0, 'invalidating A does not bump B');
    releaseRead();

    const first = await waking;
    assert.equal(first.status, 202, JSON.stringify(first.body));
    assert.equal(seen.SECRET_A, 'old-secret-a-value', 'the in-flight pre-flight still receives the value it read');
    assert.equal(seen.SECRET_B, 'secret-b-value-ok');
    assert.equal(state.secretCache?.has('SECRET_A'), false, 'the stale value is not written back to the cache');
    assert.equal(state.secretCache?.get('SECRET_B')?.value, 'secret-b-value-ok', 'a secret that was not invalidated stays cached');

    const runId = (first.body as { runId: string }).runId;
    await finishRun(state, runId, 'DONE', { actor: 'run:preflight', exitCode: 0 });

    const readsBefore = reads.length;
    const bReadsBefore = reads.filter((n) => n === 'SECRET_B').length;
    const second = await createRun(state, 'preflight', { actor: 'factory:scheduler', trigger: 'schedule' });
    assert.equal(second.status, 202, JSON.stringify(second.body));
    assert.equal(seen.SECRET_A, 'new-secret-a-value', 'the next pre-flight reads the new value');
    assert.equal(reads.length, readsBefore + 1, 'only the invalidated secret is read again');
    assert.equal(reads.filter((n) => n === 'SECRET_B').length, bReadsBefore, 'the cached sibling is not read again');
    assert.equal(state.secretCache?.get('SECRET_A')?.value, 'new-secret-a-value');

    await finishRun(state, (second.body as { runId: string }).runId, 'DONE', { actor: 'run:preflight', exitCode: 0 });
  });
});

describe('reconcileRuns batches status and never overlaps itself (control-plane CPU, Nov 29)', () => {
  function batchState(answer: (handles: string[]) => Promise<Map<string, { state: 'running' } | { state: 'stopped'; exitCode: number | null }>>) {
    const batches: string[][] = [];
    let singles = 0;
    const state: PropertyManagerState = {
      agents: new Map(),
      ledger: new MemoryLedger(),
      providers: [envProvider({})],
      runtime: {
        async start() {
          return { handle: 'unused' };
        },
        async stop() {},
        running: () => [],
        async status() {
          singles++;
          return { state: 'running' as const };
        },
        async statuses(handles: string[]) {
          batches.push(handles);
          return answer(handles);
        },
      },
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('pm-reconcile-test-key-0123456789abcdef'),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      policies: { get: () => ({ routes: [], models: [] }), has: () => true },
      spend: new SpendTracker(),
      idleMs: 0,
      idleTimers: new Map(),
      secretValues: new Set(),
    };
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push(state.runs.create({ agentId: `agent-${i}`, state: 'WORKING', actor: 't', trigger: 'test', taskHandle: `task-${i}`, startedAt: new Date().toISOString() }).runId);
    }
    return { state, ids, batches, singles: () => singles };
  }

  it('asks once for every active run, finishes the stopped one and retries the unanswered one', async () => {
    const { state, ids, batches, singles } = batchState(async (hs) => {
      const m = new Map<string, { state: 'running' } | { state: 'stopped'; exitCode: number | null }>();
      for (const h of hs) if (h !== 'task-4') m.set(h, h === 'task-0' ? { state: 'stopped', exitCode: 0 } : { state: 'running' });
      return m;
    });
    await reconcileRuns(state);
    assert.equal(batches.length, 1, 'one batched describe per pass');
    assert.equal(batches[0].length, 5);
    assert.equal(singles(), 0, 'no per-run describe');
    assert.equal(state.runs.get(ids[0])!.state, 'DONE');
    assert.equal(state.runs.get(ids[4])!.state, 'WORKING', 'no answer is not "task lost"');
  });

  it('a failed batch leaves every run for the next pass', async () => {
    const { state, ids } = batchState(async () => {
      throw new Error('Rate exceeded');
    });
    await reconcileRuns(state);
    for (const id of ids) assert.equal(state.runs.get(id)!.state, 'WORKING');
  });

  it('a tick while a pass is still running does not start a second pass', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { state, batches } = batchState(async (hs) => {
      await gate;
      return new Map(hs.map((h) => [h, { state: 'running' as const }]));
    });
    const first = reconcileRuns(state);
    await reconcileRuns(state);
    release();
    await first;
    assert.equal(batches.length, 1, 'the overlapping tick was skipped');
    await reconcileRuns(state);
    assert.equal(batches.length, 2, 'the next tick after the pass runs normally');
  });
});

describe('GAP-288 reconcileRuns asks for task status together, a few at a time', () => {
  function stateWith(statusDelayMs: number, taskCount: number) {
    let inFlight = 0;
    let peak = 0;
    const asked: string[] = [];
    const state: PropertyManagerState = {
      agents: new Map(),
      ledger: new MemoryLedger(),
      providers: [envProvider({})],
      runtime: {
        async start() {
          return { handle: 'unused' };
        },
        async stop() {},
        running: () => [],
        async status(handle: string) {
          asked.push(handle);
          inFlight++;
          peak = Math.max(peak, inFlight);
          await new Promise((r) => setTimeout(r, statusDelayMs));
          inFlight--;
          if (handle === 'task-stopped') return { state: 'stopped' as const, exitCode: 0 };
          if (handle === 'task-throttled') throw new Error('Rate exceeded');
          return { state: 'running' as const };
        },
      },
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('pm-reconcile-test-key-0123456789abcdef'),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      policies: { get: () => ({ routes: [], models: [] }), has: () => true },
      spend: new SpendTracker(),
      idleMs: 0,
      idleTimers: new Map(),
      secretValues: new Set(),
    };
    const ids: string[] = [];
    for (let i = 0; i < taskCount; i++) {
      const run = state.runs.create({ agentId: `agent-${i}`, state: 'WORKING', actor: 't', trigger: 'test', taskHandle: `task-${i}`, startedAt: new Date().toISOString() });
      ids.push(run.runId);
    }
    return { state, ids, asked, peak: () => peak };
  }

  it('overlaps the status calls (bounded) instead of running them one after the other', async () => {
    const { state, asked, peak } = stateWith(40, 12);
    const t0 = Date.now();
    await reconcileRuns(state);
    const took = Date.now() - t0;
    assert.equal(asked.length, 12, 'every run is asked about exactly once');
    assert.ok(peak() > 1, 'calls overlap');
    assert.ok(peak() <= 6, `at most 6 in flight, saw ${peak()}`);
    assert.ok(took < 12 * 40, `one pass took ${took} ms; sequential would be at least ${12 * 40} ms`);
  });

  it('still finishes a stopped task and leaves a throttled one for the next pass', async () => {
    const { state, ids } = stateWith(5, 2);
    state.runs.update(ids[0], { taskHandle: 'task-stopped' });
    state.runs.update(ids[1], { taskHandle: 'task-throttled' });
    await reconcileRuns(state);
    assert.equal(state.runs.get(ids[0])!.state, 'DONE');
    assert.equal(state.runs.get(ids[1])!.state, 'WORKING', 'a status call that failed says nothing about the task (#336)');
  });
});

describe('L4 the end of a run deploys nothing', () => {
  it('L4 a version staged earlier is not recorded as deployed when the run ends', async () => {
    const agent = { id: 'a', name: 'A', role: 'x', state: 'WORKING', provider: 'local', artifact: '', requires: [], triggers: [], dir: '/tmp', commit: 'old', deployedCommit: 'old', stagedCommit: 'new', pendingDrain: true } as unknown as AgentRecord;
    const runs = new MemoryRunStore();
    const state = { runs, agents: new Map([['a', agent]]), idleTimers: new Map(), idleMs: 0, ledger: new MemoryLedger(), runtime: { running: () => false, stop: async () => 0 }, registry: { update: () => undefined }, policies: { has: () => false } } as unknown as PropertyManagerState;
    const run = runs.create({ agentId: 'a', state: 'WORKING', actor: 'x', trigger: 'conversation' });
    await finishRun(state, run.runId, 'DONE', { actor: 'x' });
    assert.equal(agent.deployedCommit, 'old');
    assert.equal(agent.commit, 'old');
  });
});

describe('activation check beside a busy agent (#759)', () => {
  function setup(concurrentRuns: boolean) {
    const agent: AgentRecord = {
      id: 'busy',
      name: 'Busy',
      role: 'agent',
      state: 'IDLE',
      provider: 'cloud',
      artifact: '',
      requires: [],
      triggers: [],
      memoryPrefix: 'busy',
      dir: '/tmp',
    };
    const started: string[] = [];
    const envs = new Map<string, Record<string, string>>();
    const stopped: Array<string | undefined> = [];
    const state: PropertyManagerState = {
      agents: new Map([['busy', agent]]),
      ledger: new MemoryLedger(),
      providers: [envProvider({})],
      runtime: {
        ...(concurrentRuns ? { concurrentRuns: true } : {}),
        async start(_agent, _secrets, ctx) {
          started.push(ctx.runId);
          envs.set(ctx.runId, ctx.runEnv);
          return { handle: `h-${ctx.runId}` };
        },
        async stop(_agent, handle) {
          stopped.push(handle);
          return 0;
        },
        running: () => true,
      },
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('pm-smoke-queue-test-key-0123456789abcdef'),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      policies: { get: () => ({ routes: [], models: [] }), has: () => true },
      spend: new SpendTracker(),
      idleMs: 0,
      idleTimers: new Map(),
      secretValues: new Set(),
    };
    return { state, started, stopped, envs };
  }

  it('AM3 an activation check starts with no access to the mind store; the agent\'s own run keeps it', async () => {
    const { state, envs } = setup(true);
    const own = await createRun(state, 'busy', { actor: 'factory:ingress', trigger: 'conversation' });
    const smoke = await createRun(state, 'busy', { actor: 'factory:smoke', trigger: 'smoke', factoryKind: 'smoke', input: { factoryKind: 'smoke' } });
    assert.equal(envs.get((smoke.body as { runId: string }).runId)?.FACTORY_MEMORY, 'false');
    assert.equal(envs.get((own.body as { runId: string }).runId)?.FACTORY_MEMORY, undefined);
  });

  it('§6.20 AS6 (GAP-540) a run is given the address of each add-on its agent is granted; an activation check is given none', async () => {
    const { state, envs } = setup(true);
    state.gatekeeperEgressUrl = 'http://gw:8081';
    state.policies = { get: () => ({ routes: [], models: [], addons: { fleet: { actions: [] } } }), has: () => true };
    const own = await createRun(state, 'busy', { actor: 'factory:ingress', trigger: 'conversation' });
    const smoke = await createRun(state, 'busy', { actor: 'factory:smoke', trigger: 'smoke', factoryKind: 'smoke', input: { factoryKind: 'smoke' } });
    assert.equal(envs.get((own.body as { runId: string }).runId)?.FACTORY_ADDON_FLEET_URL, 'http://gw:8081/addons/fleet');
    assert.equal(envs.get((smoke.body as { runId: string }).runId)?.FACTORY_ADDON_FLEET_URL, undefined);
  });

  it('starts the activation check at once, ahead of the agent\'s queue, when every task is its own compute', async () => {
    const { state, started } = setup(true);
    const own = await createRun(state, 'busy', { actor: 'factory:ingress', trigger: 'conversation' });
    const ownId = (own.body as { runId: string }).runId;
    const queued = await createRun(state, 'busy', { actor: 'factory:ingress', trigger: 'conversation' });
    assert.equal((queued.body as { state: string }).state, 'QUEUED');

    const smoke = await createRun(state, 'busy', { actor: 'factory:smoke', trigger: 'smoke', factoryKind: 'smoke', input: { factoryKind: 'smoke' } });
    const smokeRun = smoke.body as { runId: string; state: string };
    assert.notEqual(smokeRun.state, 'QUEUED', 'the check does not wait behind the busy agent');
    assert.ok(started.includes(smokeRun.runId));
    assert.equal(state.runs.get((queued.body as { runId: string }).runId)?.state, 'QUEUED', 'the agent\'s own queue is untouched');

    // Finishing the check stops only its own task and leaves the agent's run and idle timer alone.
    state.idleTimers.set('busy', setTimeout(() => {}, 60_000));
    await finishRun(state, smokeRun.runId, 'DONE', { actor: 'run:busy' });
    assert.ok(state.idleTimers.has('busy'), 'the agent\'s own idle timer survives');
    clearTimeout(state.idleTimers.get('busy'));
    assert.equal(state.runs.get(ownId)?.state, 'WORKING', 'the agent\'s own run is still running');
  });

  it('still queues the activation check on a runtime keyed by agent (local, Docker)', async () => {
    const { state } = setup(false);
    await createRun(state, 'busy', { actor: 'factory:ingress', trigger: 'conversation' });
    const smoke = await createRun(state, 'busy', { actor: 'factory:smoke', trigger: 'smoke', factoryKind: 'smoke', input: { factoryKind: 'smoke' } });
    assert.equal((smoke.body as { state: string }).state, 'QUEUED');
  });

  it('does not call runtime.stop(agent, undefined) and kill the busy agent when a concurrent check fails before getting a handle', async () => {
    const { state, stopped } = setup(true);
    const own = await createRun(state, 'busy', { actor: 'factory:ingress', trigger: 'conversation' });
    const ownId = (own.body as { runId: string }).runId;

    const origStart = state.runtime.start;
    state.runtime.start = async () => {
      throw new Error('simulated RunTask failure');
    };
    const smoke = await createRun(state, 'busy', { actor: 'factory:smoke', trigger: 'smoke', factoryKind: 'smoke', input: { factoryKind: 'smoke' } });
    state.runtime.start = origStart;

    assert.equal((smoke.body as { state: string }).state, 'FAILED');
    assert.deepEqual(stopped, [], 'must not stop the busy agent\'s own task when the smoke run has no handle');
    assert.equal(state.runs.get(ownId)?.state, 'WORKING');
  });
});

describe('FileRunStore.open() reads many run documents at once (GAP-469)', () => {
  it('serves what each document says now, and takes no run from a leftover .runs-cache.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pm-runs-cache-'));
    try {
      const done = {
        runId: 'run-done',
        agentId: 'donna',
        state: 'DONE' as const,
        actor: 'token:t',
        trigger: 'wake',
        createdAt: '2026-12-27T00:00:00.000Z',
        updatedAt: '2026-12-27T00:00:05.000Z',
      };
      const working = {
        runId: 'run-work',
        agentId: 'higgins',
        state: 'WORKING' as const,
        actor: 'token:t',
        trigger: 'wake',
        createdAt: '2026-12-27T00:01:00.000Z',
        updatedAt: '2026-12-27T00:01:01.000Z',
      };
      writeFileSync(join(dir, 'run-done.json'), JSON.stringify(done));
      writeFileSync(join(dir, 'run-work.json'), JSON.stringify(working));

      // Left by an earlier release: a finished run can still change, so its copy here may be out of date.
      writeFileSync(join(dir, '.runs-cache.json'), JSON.stringify({ runs: { 'run-done.json': done } }));
      const first = await FileRunStore.open(dir);
      assert.equal(first.get('run-work')?.state, 'WORKING');
      first.update('run-done', { result: 'late' });

      for (const again of [await FileRunStore.open(dir), new FileRunStore(dir)]) {
        assert.equal(again.get('run-done')?.result, 'late');
        assert.equal(again.list().length, 2);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lists and fetches runs concurrently via GCS JSON API', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pm-runs-gcs-'));
    try {
      const objects = new Map<string, string>();
      for (let i = 0; i < 40; i++) {
        const id = `r-${i}`;
        objects.set(
          `runs/${id}.json`,
          JSON.stringify({
            runId: id,
            agentId: 'donna',
            state: i === 0 ? 'WORKING' : 'DONE',
            actor: 'token:t',
            trigger: 'wake',
            createdAt: `2026-12-27T00:00:${String(i).padStart(2, '0')}.000Z`,
            updatedAt: `2026-12-27T00:00:${String(i).padStart(2, '0')}.000Z`,
          }),
        );
      }
      objects.set('runs/.runs-cache.json', '{}');
      objects.set('runs/nested/ignore.json', '{}');

      let inFlight = 0;
      let maxInFlight = 0;
      const fetchMock: typeof fetch = async (input) => {
        const url = new URL(String(input));
        if (url.pathname === '/storage/v1/b/state-bkt/o') {
          const allNames = [...objects.keys()].sort();
          const pt = url.searchParams.get('pageToken');
          const items = (pt ? allNames.slice(20) : allNames.slice(0, 20)).map((name) => ({ name }));
          return new Response(JSON.stringify({ items, ...(pt ? {} : { nextPageToken: 'p2' }) }), { status: 200 });
        }
        const m = url.pathname.match(/^\/storage\/v1\/b\/state-bkt\/o\/(.+)$/);
        if (m) {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          try {
            await new Promise((r) => setTimeout(r, 10));
            const key = decodeURIComponent(m[1]);
            const body = objects.get(key);
            if (body === undefined) return new Response('', { status: 404 });
            return new Response(body, { status: 200 });
          } finally {
            inFlight--;
          }
        }
        return new Response('', { status: 404 });
      };

      const store = await FileRunStore.open(dir, {
        gcsUri: 'gcs://state-bkt/runs',
        concurrency: 16,
        fetch: fetchMock,
        getAccessToken: async () => 'tok',
      });
      assert.equal(store.list().length, 40);
      assert.equal(store.get('r-0')?.state, 'WORKING');
      assert.equal(store.get('r-39')?.state, 'DONE');
      assert.ok(maxInFlight > 1, `expected concurrent GCS run reads, got maxInFlight=${maxInFlight}`);

      // Cloud Storage refuses: the mounted directory answers.
      writeFileSync(join(dir, 'r-9.json'), objects.get('runs/r-9.json')!);
      const refused = await FileRunStore.open(dir, { gcsUri: 'gcs://state-bkt/runs', fetch: async () => new Response('', { status: 403 }), getAccessToken: async () => 'tok' });
      assert.deepEqual(refused.list().map((r) => r.runId), ['r-9']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a run that changes while old runs are being archived keeps its change', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pm-runs-archive-'));
    try {
      const ids = Array.from({ length: 200 }, (_, i) => `${i.toString(16).padStart(8, '0')}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`);
      for (const runId of ids) writeFileSync(join(dir, `${runId}.json`), JSON.stringify({ runId, agentId: 'donna', state: 'DONE', actor: 't', trigger: 'wake', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }));
      const store = await FileRunStore.open(dir);
      const moving = store.archive(new Date('2026-12-20T00:00:00.000Z'));
      for (const runId of ids) store.update(runId, { result: 'late' });
      await moving;
      const again = await FileRunStore.open(dir);
      for (const runId of ids) assert.equal(again.get(runId)?.result, 'late');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

