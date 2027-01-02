import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentRecord } from '@beercanlabs/factory-registrar';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { MemoryRunStore, ReadyContainers, RunTokens, applyKillSwitch, bumpSecretGeneration, createRun, finishRun, type PropertyManagerState, type ReadyOptions, type RunContext } from './index.js';

type Started = { agentId: string; env: Record<string, string>; ready?: string; runId: string; handle: string };
const HOUR = 3_600_000;

function world(opts: ReadyOptions & { requires?: string[]; startFails?: () => boolean; startWaits?: () => Promise<void> } = {}) {
  let now = Date.parse('2026-12-28T00:00:00Z');
  const started: Started[] = [];
  const stopped: string[] = [];
  const agent = { id: 'a', name: 'A', role: 'x', state: 'SLEEPING', provider: 'local', artifact: 'img:1', requires: opts.requires ?? [], triggers: [], dir: '/tmp' } as unknown as AgentRecord;
  const policy: { alwaysWarm?: boolean; budgetUsd?: { perDay: number } } = { alwaysWarm: true };
  const ledger = new MemoryLedger();
  const state = {
    runs: new MemoryRunStore(), runTokens: new RunTokens('k'.repeat(32)), agents: new Map([['a', agent]]), idleTimers: new Map(), idleMs: 0, mailboxes: new Map(), ledger, secretValues: new Set<string>(),
    providers: [{ name: 'test', get: async (n: string) => `value-of-${n}` }], spend: new SpendTracker(ledger), publicUrl: 'http://factory.example', policies: { has: () => true, get: () => policy }, registry: { update: () => undefined },
    runtime: {
      readyContainers: true, running: () => false, deliver: async () => undefined,
      stop: async (_a: unknown, h: string) => (stopped.push(h), 0),
      start: async (a: AgentRecord, _s: unknown, c: RunContext) => {
        await opts.startWaits?.();
        if (opts.startFails?.()) throw new Error('no room');
        const handle = `h${started.length + 1}`;
        started.push({ agentId: a.id, env: c.runEnv, ready: c.ready, runId: c.runId, handle });
        return { handle };
      },
    },
  } as unknown as PropertyManagerState;
  const ready = new ReadyContainers(state, { now: () => now, holdMs: 20, confirmMs: 60, ...opts });
  state.ready = ready;
  const waiting = () => started.filter((s) => s.ready && !stopped.includes(s.handle));
  /** One question for work, as the container asks it. */
  const ask = (s: Started, confirm = false) => ready.ask(s.env.FACTORY_READY_ID!, s.env.FACTORY_READY_SECRET!, confirm);
  /** A container that behaves: asks until it has a run, and takes it. */
  const behave = async (s: Started) => {
    for (let i = 0; i < 200; i++) {
      const a = await ask(s);
      if (a.status === 200) return (await ask(s, true)).status === 200 ? (a.body as { env: Record<string, string> }).env : undefined;
      if (a.status !== 204) return undefined;
    }
    return undefined;
  };
  const actions = () => ledger.query({}).filter((e) => e.action?.startsWith('READY_')).map((e) => e.action);
  return { state, ready, agent, policy, started, stopped, waiting, ask, behave, actions, pass: (ms: number) => (now += ms), wake: () => createRun(state, 'a', { actor: 'test', trigger: 'manual' }), run: (id: string) => state.runs.get(id)! };
}

const timers: PropertyManagerState[] = [];
afterEach(() => {
  for (const s of timers.splice(0)) for (const t of s.idleTimers.values()) clearTimeout(t);
});
const make = (...a: Parameters<typeof world>) => {
  const w = world(...a);
  timers.push(w.state);
  return w;
};

describe('RT7 an agent that is always warm', () => {
  it('RT7 off by default: nothing is started ahead of time', async () => {
    const w = make();
    w.policy.alwaysWarm = undefined;
    await w.ready.tick();
    assert.equal(w.started.length, 0);
  });

  it('RT7 keeps one container waiting, with no run token and no memory, and gives it the next run', async () => {
    const w = make();
    await w.ready.tick();
    await w.ready.tick();
    assert.equal(w.started.length, 1);
    const [c] = w.started;
    assert.equal(c!.ready, 'warm');
    assert.deepEqual(Object.keys(c!.env).sort(), ['FACTORY_MEMORY', 'FACTORY_READY_ID', 'FACTORY_READY_SECRET', 'FACTORY_URL']);
    assert.equal(c!.env.FACTORY_MEMORY, 'false');
    await w.ask(c!);
    assert.equal(w.ready.status('a').waiting, true);
    const container = w.behave(c!);
    const out = await w.wake();
    const env = await container;
    const run = w.run((out.body as { runId: string }).runId);
    assert.equal(env?.FACTORY_RUN_ID, run.runId);
    assert.ok(env?.FACTORY_RUN_TOKEN);
    assert.equal(run.state, 'WORKING');
    assert.equal(run.taskHandle, 'h1');
    assert.equal(run.startedFrom, 'warm');
    assert.equal(w.started.filter((s) => !s.ready).length, 0, 'no second container for the run');
    // The next one is started at once, so one is always waiting.
    await w.ready.tick();
    assert.equal(w.waiting().length, 2);
    await finishRun(w.state, run.runId, 'DONE', { actor: 'test' });
    assert.ok(w.stopped.includes('h1'), 'one run each');
    assert.deepEqual(w.actions(), ['READY_CONTAINER_STARTED', 'READY_CONTAINER_READY', 'READY_CONTAINER_TAKEN', 'READY_CONTAINER_STARTED']);
  });

  it('RT7 the secret is kept as a hash, is good for one run and for one container', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'ready-')), 'ready.json');
    const w = make({ file });
    await w.ready.tick();
    const [c] = w.started;
    assert.ok(!readFileSync(file, 'utf8').includes(c!.env.FACTORY_READY_SECRET!));
    assert.equal((await w.ready.ask(c!.env.FACTORY_READY_ID!, 'wrong', false)).status, 401);
    assert.equal((await w.ready.ask('unknown', c!.env.FACTORY_READY_SECRET!, false)).status, 401);
    assert.equal((await w.ask(c!, true)).status, 410, 'nothing to confirm');
    await w.ask(c!);
    const container = w.behave(c!);
    await w.wake();
    await container;
    assert.equal((await w.ask(c!)).status, 401, 'the run is given once');
    assert.equal((await w.ask(c!, true)).status, 200, 'a confirmation sent twice is one confirmation, and tells nothing');
  });

  it('RT7 two runs at once never get the same container', async () => {
    const w = make();
    const other = { ...w.agent, id: 'b' } as AgentRecord;
    w.state.agents.set('b', other);
    await w.ready.tick();
    const mine = w.started.find((s) => s.agentId === 'a')!;
    await w.ask(mine);
    const container = w.behave(mine);
    const run = (id: string, agentId: string) => ({ runId: id, agentId, trigger: 'manual' }) as never;
    const got = await Promise.all([w.ready.take(w.agent, run('r1', 'a'), { FACTORY_RUN_ID: 'r1' }, {}), w.ready.take(w.agent, run('r2', 'a'), { FACTORY_RUN_ID: 'r2' }, {}), w.ready.take(other, run('r3', 'b'), { FACTORY_RUN_ID: 'r3' }, {})]);
    assert.deepEqual(got.map(Boolean), [true, false, false]);
    assert.equal((await container)?.FACTORY_RUN_ID, 'r1');
  });

  it('RT7 a container that does not take the run in time is ended, and the run starts its own', async () => {
    const w = make();
    await w.ready.tick();
    const [c] = w.started;
    await w.ask(c!);
    const out = await w.wake();
    const run = w.run((out.body as { runId: string }).runId);
    assert.equal(run.state, 'WORKING');
    assert.equal(run.startedFrom, undefined);
    assert.ok(w.stopped.includes(c!.handle));
    assert.equal((await w.ask(c!, true)).status, 401, 'too late: it may not begin');
  });

  it('RT7, RT10 an agent given a workspace keeps none waiting, and its run starts a container with the workspace', async () => {
    const w = make();
    const asked: (boolean | undefined)[] = [];
    const start = w.state.runtime.start.bind(w.state.runtime);
    w.state.runtime.start = (agent, secrets, c) => (asked.push(c.workspace), start(agent, secrets, c));
    await w.ready.tick();
    const [c] = w.started;
    await w.ask(c!);
    w.agent.deployedWorkspace = 'workspace:1';
    (w.policy as { workspace?: unknown }).workspace = { repositories: ['o/r'] };
    const out = await w.wake();
    const run = w.run((out.body as { runId: string }).runId);
    assert.equal(run.state, 'WORKING');
    assert.equal(run.startedFrom, undefined, 'not the one that waits');
    assert.equal(asked.at(-1), true);
    await w.ready.tick();
    assert.equal(w.waiting().length, 0);
    assert.ok(w.actions().includes('READY_CONTAINER_STOPPED:HAS_WORKSPACE'));
  });

  it('RT7 pause, isolate, out of budget and retire stop it, and it stays stopped', async () => {
    for (const [stop, why] of [
      [(w: ReturnType<typeof make>) => applyKillSwitch(w.state, 'a', 'PAUSE', 'admin'), 'PAUSED'],
      [(w: ReturnType<typeof make>) => applyKillSwitch(w.state, 'a', 'ISOLATE', 'admin'), 'ISOLATED'],
      [(w: ReturnType<typeof make>) => (w.policy.budgetUsd = { perDay: 0 }), 'OUT_OF_BUDGET'],
      [(w: ReturnType<typeof make>) => (w.agent.state = 'RETIRED_PENDING_PURGE'), 'NOT_RUNNING'],
      [(w: ReturnType<typeof make>) => (w.policy.alwaysWarm = false), 'TURNED_OFF'],
    ] as const) {
      const w = make();
      await w.ready.tick();
      await w.ask(w.started[0]!);
      await stop(w);
      await w.ready.tick();
      assert.deepEqual(w.stopped, ['h1'], why);
      assert.ok(w.actions().includes(`READY_CONTAINER_STOPPED:${why}`), why);
      w.pass(24 * HOUR);
      await w.ready.tick();
      assert.equal(w.started.length, 1, `${why}: stays stopped`);
      assert.equal((await w.ask(w.started[0]!)).status, 401);
    }
  });

  it('RT7 a resumed agent is warm again', async () => {
    const w = make();
    await w.ready.tick();
    await applyKillSwitch(w.state, 'a', 'PAUSE', 'admin');
    await w.ready.tick();
    await applyKillSwitch(w.state, 'a', 'RESUME', 'admin');
    await w.ready.tick();
    assert.equal(w.waiting().length, 1);
  });

  it('RT7 paused while it was starting: it is stopped as soon as it exists', async () => {
    let go!: () => void;
    const w = make({ startWaits: () => new Promise<void>((r) => (go = r)) });
    const first = w.ready.tick();
    await new Promise((r) => setTimeout(r, 5));
    w.agent.state = 'PAUSED';
    const second = w.ready.tick();
    go();
    await Promise.all([first, second]);
    assert.equal(w.waiting().length, 0);
    assert.deepEqual(w.stopped, ['h1']);
  });

  it('RT7 replaced before a run token would end: the new one is ready before the old one goes', async () => {
    const w = make();
    await w.ready.tick();
    await w.ask(w.started[0]!);
    for (let h = 0; h < 5; h++) {
      w.pass(HOUR);
      await w.ask(w.started[0]!);
      await w.ready.tick();
    }
    assert.equal(w.started.length, 2);
    assert.deepEqual(w.stopped, [], 'the old one still answers');
    await w.ask(w.started[1]!);
    await w.ready.tick();
    assert.deepEqual(w.stopped, ['h1']);
    assert.ok(w.actions().includes('READY_CONTAINER_STOPPED:REPLACED'));
  });

  it('RT7 after a crash it starts again, waiting longer each time', async () => {
    const w = make();
    await w.ready.tick();
    await w.ask(w.started[0]!);
    w.pass(120_000);
    await w.ready.tick();
    assert.ok(w.actions().includes('READY_CONTAINER_STOPPED:LOST'));
    assert.equal(w.started.length, 1, 'not at once');
    assert.ok(w.ready.status('a').retryAt);
    w.pass(31_000);
    await w.ready.tick();
    assert.equal(w.started.length, 2);
    w.pass(6 * 60_000);
    await w.ready.tick();
    assert.ok(w.actions().includes('READY_CONTAINER_STOPPED:NEVER_READY'));
    w.pass(31_000);
    await w.ready.tick();
    assert.equal(w.started.length, 2, 'the second wait is longer');
    w.pass(31_000);
    await w.ready.tick();
    assert.equal(w.started.length, 3);
  });

  it('RT7 a start that fails is recorded and tried again later', async () => {
    let fails = true;
    const w = make({ startFails: () => fails });
    await w.ready.tick();
    await w.ready.tick();
    assert.deepEqual(w.actions(), ['READY_CONTAINER_FAILED']);
    fails = false;
    w.pass(31_000);
    await w.ready.tick();
    assert.equal(w.waiting().length, 1);
  });

  it('RT7 a new version or a changed credential replaces it, and an old one is never given a run', async () => {
    const w = make({ requires: ['API_KEY'] });
    await w.ready.tick();
    await w.ask(w.started[0]!);
    w.agent.artifact = 'img:2';
    const out = await w.wake();
    assert.equal(w.run((out.body as { runId: string }).runId).startedFrom, undefined);
    await w.ready.tick();
    assert.ok(w.stopped.includes('h1'));
    bumpSecretGeneration(w.state, 'API_KEY');
    const before = w.waiting()[0]!;
    await w.ready.tick();
    assert.ok(w.stopped.includes(before.handle));
  });

  it('RT7 a restarted control plane knows the container that is still waiting', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'ready-')), 'ready.json');
    const w = make({ file });
    await w.ready.tick();
    const [c] = w.started;
    await w.ask(c!);
    const again = new ReadyContainers(w.state, { file, holdMs: 20, now: () => Date.parse('2026-12-28T00:01:00Z') });
    assert.equal((await again.ask(c!.env.FACTORY_READY_ID!, c!.env.FACTORY_READY_SECRET!, false)).status, 204);
    await again.tick();
    assert.equal(w.started.length, 1);
  });

  it('RT7 a control plane that is not the writer starts and stops nothing', async () => {
    const w = make({ active: () => false });
    await w.ready.tick();
    assert.equal(w.started.length, 0);
  });

  it('RT7, RT9 an activation check and a team run start their own container', async () => {
    const w = make();
    await w.ready.tick();
    await w.ask(w.started[0]!);
    assert.equal(await w.ready.take(w.agent, { runId: 's', agentId: 'a', trigger: 'smoke' } as never, {}, {}), undefined);
    assert.equal(await w.ready.take(w.agent, { runId: 't', agentId: 'a', trigger: 'manual', teamId: 'blue' } as never, {}, {}), undefined);
  });
});
