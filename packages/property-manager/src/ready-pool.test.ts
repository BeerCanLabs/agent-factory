// SK4: the pool of ready containers, as the property manager keeps it and gives it out.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentRecord } from '@beercanlabs/factory-registrar';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { MemoryRunStore, READY_POOL_COMPUTE, ReadyContainers, RunTokens, cloudRunRuntime, createRun, dockerRuntime, finishRun, type PropertyManagerState, type RunContext } from './index.js';

type Started = { agent: AgentRecord; secrets: Record<string, string>; env: Record<string, string>; ready?: string; handle: string };
const HOUR = 3_600_000;
const states: PropertyManagerState[] = [];
afterEach(() => {
  for (const s of states.splice(0)) for (const t of s.idleTimers.values()) clearTimeout(t);
});

function world(over: { prepare?: () => Promise<void> } = {}) {
  let now = Date.parse('2026-12-28T00:00:00Z');
  const started: Started[] = [];
  const stopped: string[] = [];
  const setting = { enabled: false, size: 2 };
  const pool = { image: 'shared@sha256:1', prepared: [] as string[], serves: new Set(['a', 'b']) };
  const agent = (id: string) => ({ id, name: id, role: 'x', state: 'SLEEPING', provider: 'local', artifact: 'img:1', requires: [], triggers: [], dir: '/tmp' }) as unknown as AgentRecord;
  const ledger = new MemoryLedger();
  const state = {
    runs: new MemoryRunStore(), runTokens: new RunTokens('k'.repeat(32)), agents: new Map(['a', 'b', 'own'].map((id) => [id, agent(id)])), idleTimers: new Map(), idleMs: 0, mailboxes: new Map(), ledger, secretValues: new Set<string>(),
    providers: [], spend: new SpendTracker(ledger), publicUrl: 'http://factory.example', policies: { has: () => true, get: () => ({}) }, registry: { update: () => undefined },
    runtime: {
      readyContainers: true, concurrentRuns: true, running: () => false, deliver: async () => undefined,
      stop: async (_a: unknown, h: string) => (stopped.push(h), 0),
      start: async (a: AgentRecord, secrets: Record<string, string>, c: RunContext) => {
        started.push({ agent: a, secrets, env: c.runEnv, ...(c.ready ? { ready: c.ready } : {}), handle: `h${started.length + 1}` });
        return { handle: started.at(-1)!.handle };
      },
    },
  } as unknown as PropertyManagerState;
  states.push(state);
  const ready = new ReadyContainers(state, {
    now: () => now, holdMs: 20, confirmMs: 60,
    pool: {
      settings: () => setting,
      image: () => pool.image,
      prepare: async (image) => (await over.prepare?.(), void pool.prepared.push(image)),
      job: (a) => (pool.serves.has(a.id) ? { AGENT_ID: a.id, MEMORY_PREFIX: a.id } : undefined),
    },
  });
  state.ready = ready;
  const ask = (s: Started, confirm = false) => ready.ask(s.env.FACTORY_READY_ID!, s.env.FACTORY_READY_SECRET!, confirm);
  const behave = async (s: Started) => {
    for (let i = 0; i < 100; i++) {
      const a = await ask(s);
      if (a.status === 200) return (await ask(s, true)).status === 200 ? (a.body as { env: Record<string, string> }).env : undefined;
      if (a.status !== 204) return undefined;
    }
    return undefined;
  };
  const wake = async (id: string) => state.runs.get(((await createRun(state, id, { actor: 'test', trigger: 'manual' })).body as { runId: string }).runId)!;
  const actions = () => ledger.query({}).filter((e) => e.action?.startsWith('READY_')).map((e) => e.action!);
  return { state, ready, setting, pool, started, stopped, ask, behave, wake, actions, waiting: () => started.filter((s) => s.ready && !stopped.includes(s.handle)), pass: (ms: number) => (now += ms) };
}

describe('SK4 the ready pool', () => {
  it('SK4 off by default; on, it keeps the number asked for, and off again it keeps none', async () => {
    const w = world();
    await w.ready.tick();
    assert.equal(w.started.length, 0);
    w.setting.enabled = true;
    await w.ready.tick();
    await w.ready.tick();
    assert.equal(w.waiting().length, 2);
    assert.deepEqual(w.pool.prepared.at(0), 'shared@sha256:1');
    w.setting.size = 3;
    await w.ready.tick();
    assert.equal(w.waiting().length, 3);
    w.setting.size = 1;
    await w.ready.tick();
    assert.equal(w.waiting().length, 1);
    w.setting.enabled = false;
    await w.ready.tick();
    assert.equal(w.waiting().length, 0);
    assert.ok(w.actions().includes('READY_CONTAINER_STOPPED:TURNED_OFF'));
  });

  it('SK4, S1 a waiting container names no agent and is given no secret, run token or memory', async () => {
    const w = world();
    w.setting.enabled = true;
    await w.ready.tick();
    const [c] = w.started;
    assert.equal(c!.agent.computeId, READY_POOL_COMPUTE);
    assert.equal(c!.agent.artifact, 'shared@sha256:1');
    assert.deepEqual(c!.secrets, {});
    assert.deepEqual(Object.keys(c!.env).sort(), ['FACTORY_MEMORY', 'FACTORY_READY_ID', 'FACTORY_READY_SECRET', 'FACTORY_URL']);
  });

  it('SK4 a run takes one, with only its own agent in it; it serves one run, is destroyed and replaced', async () => {
    const w = world();
    w.setting.enabled = true;
    w.setting.size = 1;
    await w.ready.tick();
    const [c] = w.started;
    await w.ask(c!);
    assert.deepEqual([w.ready.poolStatus().waiting, w.ready.poolStatus().secondsToReady], [1, 0]);
    const container = w.behave(c!);
    const run = await w.wake('a');
    const env = await container;
    assert.deepEqual([env?.AGENT_ID, env?.MEMORY_PREFIX, env?.FACTORY_RUN_ID], ['a', 'a', run.runId]);
    assert.ok(env?.FACTORY_RUN_TOKEN);
    assert.deepEqual([run.startedFrom, run.taskHandle, run.state], ['pool', c!.handle, 'WORKING']);
    assert.equal((await w.ask(c!)).status, 401, 'its secret opens nothing more');
    await w.ready.tick();
    assert.equal(w.waiting().filter((x) => x.handle !== c!.handle).length, 1, 'replaced');
    await finishRun(w.state, run.runId, 'DONE', { actor: 'test' });
    assert.ok(w.stopped.includes(c!.handle));
    const rows = w.state.ledger.query({}).filter((e) => e.action?.startsWith('READY_CONTAINER_'));
    assert.equal(rows.find((e) => e.action === 'READY_CONTAINER_TAKEN')?.agentId, 'a');
    assert.equal(rows.find((e) => e.action === 'READY_CONTAINER_READY')?.agentId, 'factory');
  });

  it('SK4 two agents at once never get the same container', async () => {
    const w = world();
    w.setting.enabled = true;
    w.setting.size = 1;
    await w.ready.tick();
    const [c] = w.started;
    await w.ask(c!);
    const container = w.behave(c!);
    const [a, b] = await Promise.all([w.wake('a'), w.wake('b')]);
    const env = await container;
    const served = [a, b].filter((r) => r.startedFrom === 'pool');
    assert.equal(served.length, 1);
    assert.equal(env?.FACTORY_RUN_ID, served[0]!.runId);
    assert.equal(w.started.filter((s) => !s.ready).length, 1, 'the other had its own container');
  });

  it('SK4 an empty pool, one still starting, or a run it may not serve is an ordinary start', async () => {
    const w = world();
    w.setting.enabled = true;
    await w.ready.tick();
    assert.equal((await w.wake('a')).startedFrom, undefined, 'none has said it is ready');
    for (const c of w.waiting()) await w.ask(c);
    const own = await w.wake('own');
    assert.deepEqual([own.startedFrom, own.state], [undefined, 'WORKING']);
  });

  it('SK4 a container that does not take the run is destroyed, and the run starts by itself', async () => {
    const w = world();
    w.setting.enabled = true;
    w.setting.size = 1;
    await w.ready.tick();
    const [c] = w.started;
    await w.ask(c!);
    const run = await w.wake('a');
    assert.deepEqual([run.startedFrom, run.state], [undefined, 'WORKING']);
    assert.ok(w.stopped.includes(c!.handle));
    assert.ok(w.actions().includes('READY_CONTAINER_STOPPED:NO_ANSWER'));
  });

  it('SK4, L4, RT1 a new runtime version replaces them, and an old one is replaced before it is too old', async () => {
    const w = world();
    w.setting.enabled = true;
    w.setting.size = 1;
    await w.ready.tick();
    const first = w.waiting()[0]!;
    w.pool.image = 'shared@sha256:2';
    await w.ready.tick();
    assert.ok(w.stopped.includes(first.handle));
    assert.equal(w.waiting()[0]!.agent.artifact, 'shared@sha256:2');
    const second = w.waiting()[0]!;
    await w.ask(second);
    for (let i = 0; i < 10; i++) {
      w.pass(HOUR / 2);
      if (!w.stopped.includes(second.handle)) await w.ask(second);
      await w.ready.tick();
    }
    const next = w.waiting().find((x) => x !== second)!;
    assert.ok(next, 'one is started before the old one goes');
    assert.ok(!w.stopped.includes(second.handle));
    await w.ask(next);
    await w.ready.tick();
    assert.ok(w.stopped.includes(second.handle));
  });

  it('SK4 when the pool cannot be made it waits longer each time, and agents still start', async () => {
    let tries = 0;
    const w = world({ prepare: async () => (tries++, Promise.reject(new Error('no'))) });
    w.setting.enabled = true;
    await w.ready.tick();
    await w.ready.tick();
    assert.equal(tries, 1);
    assert.ok(w.ready.poolStatus().retryAt);
    assert.equal((await w.wake('a')).state, 'WORKING');
  });

  it('SK4 a Docker pool container has no part of the memory volume in it', async () => {
    const made: Array<{ Env: string[]; Image: string; HostConfig: { Mounts: unknown[] } }> = [];
    const paths: string[] = [];
    const runtime = dockerRuntime({
      api: async (method, path, body) => {
        if (path.startsWith('/containers/create')) made.push(body as never);
        return { status: method === 'POST' && path.includes('create') ? 201 : 204, body: { Id: 'c1' } };
      },
      images: {}, network: 'n', mindVolume: 'minds', ensureMindPath: (p) => void paths.push(p),
    });
    const agent = { id: READY_POOL_COMPUTE, computeId: READY_POOL_COMPUTE, createdFrom: 'configuration', artifact: 'shared:1', provider: 'cloud' } as AgentRecord;
    await runtime.start(agent, {}, { runId: 'ready-1', runEnv: {}, ready: 'pool' });
    assert.deepEqual([made[0]!.Image, made[0]!.HostConfig.Mounts, paths], ['shared:1', [], []]);
    assert.ok(!made[0]!.Env.some((e) => e.startsWith('MEMORY_STORE_DIR=')));
  });

  it('SK4 on Cloud Run the pool has a job of its own', async () => {
    const jobs: string[] = [];
    const runtime = cloudRunRuntime({ projectId: 'p', region: 'r', jobMap: {}, api: { runJob: async (job: string) => (jobs.push(job), { executionName: 'x' }), cancelExecution: async () => undefined, getExecution: async () => null } as never });
    await runtime.start({ id: READY_POOL_COMPUTE, computeId: READY_POOL_COMPUTE, provider: 'cloud' } as AgentRecord, {}, { runId: 'ready-1', runEnv: {}, ready: 'pool' });
    assert.deepEqual(jobs, ['factory-agent--ready-pool']);
    assert.match(jobs[0]!, /^[a-z][a-z0-9-]{0,62}$/);
  });
});
