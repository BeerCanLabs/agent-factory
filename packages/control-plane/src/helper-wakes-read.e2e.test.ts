// GAP-578: a helper whose end was read by a run that then finished wakes nobody. Everything else still wakes the parent.
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { FileRunStore, applyKillSwitch, finishRun, noopRuntime, type Run } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from './app.js';
import { HELPER_RUN_ENDED, HelperWakeLog, resumeHelperWakes } from './helper-wakes.js';
import { cancelHelperRun } from './subagents.js';

const tokens = new RunTokens('helper-wakes-read-token-key-0123456789abcdef');
const settled = async (done: () => boolean = () => false) => {
  for (let i = 0; i < 3000 && !done(); i++) await new Promise((r) => setImmediate(r));
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
};

type Factory = {
  state: FactoryState;
  /** The reviewer's runs that got a container, in order. */
  starts: string[];
  ledger: MemoryLedger;
  port: number;
  /** As if the process died: nothing it still does reaches the disk or the next one. */
  stop(): Promise<void>;
};
const open: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of open.splice(0).reverse()) await close();
});
const newDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'helper-wakes-read-'));
  open.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** A factory on `dir`: a second one on the same directory is the same factory after a restart. */
async function factory(dir: string, ledger = new MemoryLedger(), setup: (state: FactoryState) => void = () => {}): Promise<Factory> {
  const starts: string[] = [];
  const runtime = noopRuntime();
  const start = runtime.start.bind(runtime);
  runtime.start = async (agent, secrets, ctx) => {
    if (agent.id === 'reviewer') starts.push(ctx.runId);
    return start(agent, secrets, ctx);
  };
  const state = {
    registryDir: dir,
    agents: new Map([['reviewer', { id: 'reviewer', name: 'reviewer', state: 'SLEEPING', roles: [], requires: [], triggers: [] }]]),
    ledger,
    auth: bearerAuth([{ name: 'admin', token: 'admin-token', roles: ['admin'] }]),
    version: '0.1.0',
    providers: [],
    runtime,
    runs: new FileRunStore(join(dir, 'runs')),
    runTokens: tokens,
    approvals: new ApprovalStore(),
    policies: new PolicyStore(join(dir, 'policies')),
    spend: new SpendTracker(),
    secretValues: new Set(),
    idleMs: 0,
    idleTimers: new Map(),
    callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
    modelCatalog: { 'grok-4': {} },
    sharedRuntime: { repo: 'BeerCanLabs/agent-factory', commit: 'a'.repeat(40), image: 'runtime:test', updatedAt: '', updatedBy: 'test' },
    helperWakes: new HelperWakeLog(join(dir, 'helper-wakes.json')),
  } as unknown as FactoryState;
  state.policies.set('reviewer', { routes: [], subagents: ['juror'] } as never);
  setup(state);
  const server = createFactoryServer(state);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  let up = true;
  const stop = async () => {
    if (!up) return;
    up = false;
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  };
  open.push(stop);
  const f = { state, starts, ledger, port, stop };
  await call(f, 'admin-token', 'POST', '/api/v1/registry/subagents', { id: 'juror', prompt: 'You are a juror.' });
  await call(f, 'admin-token', 'PUT', '/api/v1/registry/subagents/juror/models', { approvedModels: ['grok-4'] });
  return f;
}

async function call(f: Pick<Factory, 'port'>, token: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`http://127.0.0.1:${f.port}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}
const as = async (f: Factory, run: Run, method: string, path: string, body?: unknown) => call(f, await tokens.mint(run), method, `/api/v1/runs/${run.runId}${path}`, body);

const working = (f: Factory, fields: Partial<Run> = {}): Run => f.state.runs.create({ agentId: 'reviewer', state: 'WORKING', actor: 'test', trigger: 'api', job: true, ...fields } as never);
async function spawn(f: Factory, parent: Run, count: number): Promise<Run[]> {
  const out: Run[] = [];
  for (let i = 0; i < count; i++) {
    const r = await as(f, parent, 'POST', '/subagents/spawn', { subagent: 'juror', model: 'grok-4', prompt: 'vote' });
    assert.equal(r.status < 300, true, JSON.stringify(r.body));
    out.push(f.state.runs.get(r.body.runId)!);
  }
  return out;
}
const read = async (f: Factory, reader: Run, helper: Run) => {
  const r = await as(f, reader, 'GET', `/subagents/runs/${helper.runId}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body as Run;
};
const end = (f: Factory, run: Run, how: 'DONE' | 'FAILED' | 'TIMED_OUT' | 'CANCELLED' = 'DONE', result: unknown = { message: 'finished' }) =>
  finishRun(f.state, run.runId, how, { actor: 'test', ...(how === 'DONE' ? { result } : {}) });
const helperOf = (run: Run) => (run.input as { event: { helperRunId: string } }).event.helperRunId;
const wakes = (f: Factory) => f.state.runs.list({ agentId: 'reviewer' }).filter((r) => r.trigger === HELPER_RUN_ENDED);
const wakeOf = (f: Factory, helper: Run) => wakes(f).find((r) => helperOf(r) === helper.runId);
const outcomes = (f: Factory, helper: Run) =>
  f.ledger.query({}).filter((e) => e.action === 'HELPER_RUN_ENDED_WAKE' && e.mcpName?.startsWith(`helper-run-ended:${helper.runId}:`)).map((e) => e.mcpName!.split(':').slice(3).join(':'));
/** Helpers that ended while their parent still runs: each wake waits in the queue. */
async function endAll(f: Factory, helpers: Run[]) {
  for (const h of helpers) await end(f, h, 'DONE', { vote: 'approve' });
  await settled(() => helpers.every((h) => outcomes(f, h).length > 0));
}

describe('GAP-578 a helper wake nobody needs starts nothing', { concurrency: false }, () => {
  it('20 helpers read by a parent that ends DONE: no launch, no failure, one row each, and the agent sleeps', async () => {
    const f = await factory(newDir());
    const parent = working(f);
    f.state.agents.get('reviewer')!.state = 'WORKING';
    const helpers = await spawn(f, parent, 20);
    await endAll(f, helpers);
    assert.equal(wakes(f).filter((r) => r.state === 'QUEUED').length, 20, 'each waits behind the parent');
    for (const h of helpers) assert.deepEqual((await read(f, parent, h)).result, { vote: 'approve' });
    await end(f, parent);
    await settled();
    assert.deepEqual(f.starts, []);
    assert.deepEqual(wakes(f).map((r) => [r.state, r.startedAt, r.error, r.result]), helpers.map(() => ['CANCELLED', undefined, undefined, { skipped: 'not_needed' }]));
    for (const h of helpers) {
      assert.deepEqual(outcomes(f, h), ['woken', 'read']);
      assert.equal(f.state.helperWakes!.get(h.runId)?.status, 'read');
    }
    assert.equal(f.state.agents.get('reviewer')!.state, 'SLEEPING');
    assert.equal(f.state.runs.list({ agentId: 'reviewer', active: true }).length, 0);
  });

  it("the agent's next real work starts at once, not after the wakes", async () => {
    const f = await factory(newDir());
    const parent = working(f);
    const helpers = await spawn(f, parent, 3);
    await endAll(f, helpers);
    for (const h of helpers) await read(f, parent, h);
    const next = (await call(f, 'admin-token', 'POST', '/api/v1/agents/reviewer/runs', { input: { message: 'review the next one' } })).body as Run;
    assert.equal(f.state.runs.get(next.runId)!.state, 'QUEUED');
    await end(f, parent);
    await settled();
    assert.deepEqual(f.starts, [next.runId]);
  });

  for (const how of ['FAILED', 'TIMED_OUT', 'CANCELLED'] as const) {
    it(`20 helpers read by a parent that ended ${how}: one run is woken, and when it has read them all and is DONE, no more`, async () => {
      const f = await factory(newDir());
      const parent = working(f);
      const helpers = await spawn(f, parent, 20);
      await endAll(f, helpers);
      for (const h of helpers) await read(f, parent, h);
      await end(f, parent, how);
      await settled(() => f.starts.length > 0);
      assert.deepEqual(f.starts, [wakeOf(f, helpers[0])!.runId], 'the wake is the way back');
      const woken = f.state.runs.get(f.starts[0])!;
      for (const h of helpers) await read(f, woken, h);
      await end(f, woken);
      await settled();
      assert.equal(f.starts.length, 1);
      assert.deepEqual(helpers.map((h) => outcomes(f, h)), helpers.map((_, i) => (i ? ['woken', 'read'] : ['woken'])));
    });
  }

  it('helpers nobody read wake the parent one after another, as before', async () => {
    const f = await factory(newDir());
    const parent = working(f);
    const helpers = await spawn(f, parent, 3);
    await end(f, parent);
    await endAll(f, helpers);
    for (const h of helpers) {
      const run = f.state.runs.get(f.starts.at(-1)!)!;
      assert.equal(helperOf(run), h.runId);
      await read(f, run, h);
      await end(f, run);
      await settled();
    }
    assert.equal(f.starts.length, 3);
    assert.deepEqual(helpers.map((h) => outcomes(f, h)), [['woken'], ['woken'], ['woken']]);
  });

  it('only what was read counts: not one still running, not a late result, not by a run that ran out of steps', async () => {
    const f = await factory(newDir());
    const parent = working(f);
    const [running, late, seen] = await spawn(f, parent, 3);
    assert.equal((await read(f, parent, running)).state, 'WORKING');
    await end(f, late, 'TIMED_OUT');
    assert.equal((await read(f, parent, late)).state, 'TIMED_OUT');
    await end(f, late, 'DONE', { vote: 'late' });
    await endAll(f, [running, seen]);
    await read(f, parent, seen);
    await end(f, parent);
    await settled(() => f.starts.length > 0);
    assert.deepEqual(outcomes(f, seen), ['woken', 'read']);
    assert.deepEqual([wakeOf(f, running)!.state, wakeOf(f, late)!.state].sort(), ['QUEUED', 'WORKING']);

    const g = await factory(newDir());
    const cut = working(g);
    const [h] = await spawn(g, cut, 1);
    await endAll(g, [h]);
    await read(g, cut, h);
    await end(g, cut, 'DONE', { stopped: 'step_limit' });
    await settled(() => g.starts.length > 0);
    assert.deepEqual(g.starts, [wakeOf(g, h)!.runId]);
  });

  it('a reader whose work is not known to be finished settles nothing: a chat run, and one that left without a result', async () => {
    for (const [name, fields, result] of [['chat', { job: undefined, trigger: 'conversation' }, { message: 'sorry' }], ['no result', {}, undefined]] as const) {
      const f = await factory(newDir());
      const parent = working(f, fields);
      const [h] = await spawn(f, parent, 1);
      await endAll(f, [h]);
      await read(f, parent, h);
      await finishRun(f.state, parent.runId, 'DONE', { actor: 'test', exitCode: 0, ...(result ? { result } : {}) });
      await settled(() => f.starts.length > 0);
      assert.deepEqual(f.starts, [wakeOf(f, h)!.runId], name);
      assert.equal(f.state.runs.get(f.starts[0])!.job, true, 'the woken run is a job, so it can settle the others');
    }
  });

  it('a read is noted only while the wake of that helper is still to start', async () => {
    const f = await factory(newDir());
    const parent = working(f);
    const helpers = await spawn(f, parent, 3);
    await end(f, parent, 'FAILED');
    await endAll(f, helpers);
    const log = f.state.helperWakes!;
    const noted: string[] = [];
    const setReads = log.setReads.bind(log);
    log.setReads = (id, reads) => (noted.push(id), setReads(id, reads));
    const first = f.state.runs.get(f.starts[0])!;
    for (const h of helpers) await read(f, first, h);
    assert.deepEqual(noted, [helpers[1].runId, helpers[2].runId], 'not its own: that wake has started');
    await end(f, first, 'FAILED');
    await settled(() => f.starts.length > 1);
    noted.length = 0;
    for (const h of helpers) await read(f, f.state.runs.get(f.starts[1])!, h);
    assert.deepEqual(noted, [helpers[2].runId]);
  });

  it('a helper its parent cancelled wakes nobody when the parent ends DONE, and wakes it when the parent fails', async () => {
    for (const how of ['DONE', 'FAILED'] as const) {
      const f = await factory(newDir());
      const parent = working(f);
      const [h] = await spawn(f, parent, 1);
      const r = await as(f, parent, 'POST', `/subagents/runs/${h.runId}/cancel`);
      assert.equal(r.body.state, 'CANCELLED');
      await settled(() => outcomes(f, h).length > 0);
      await end(f, parent, how);
      await settled(() => how === 'FAILED' && f.starts.length > 0);
      assert.equal(f.starts.length, how === 'DONE' ? 0 : 1, how);
    }
  });

  it('the parent reads and ends before the wake is made: no run is made at all', async () => {
    const f = await factory(newDir());
    const parent = working(f);
    const [h] = await spawn(f, parent, 1);
    const hook = f.state.onRunEnded;
    f.state.onRunEnded = undefined;
    await end(f, h);
    await read(f, parent, h);
    await end(f, parent);
    f.state.onRunEnded = hook;
    hook!(f.state.runs.get(h.runId)!);
    await settled(() => outcomes(f, h).length > 0);
    assert.deepEqual([wakes(f).length, f.starts.length, outcomes(f, h)], [0, 0, ['read']]);
  });

  it('the parent reads and ends while the wake is being made: the run ends without starting, with one row', async () => {
    let open = () => {};
    const gate = new Promise<void>((r) => (open = r));
    let asked = 0;
    const f = await factory(newDir(), undefined, (state) => {
      state.providers = [{ name: 'slow', get: async () => (asked++, await gate, 'value') }] as never;
      (state.agents.get('reviewer') as { requires: string[] }).requires = ['SLOW_KEY'];
    });
    const parent = working(f);
    const [h] = await spawn(f, parent, 1);
    await end(f, h);
    await settled(() => asked > 0);
    assert.equal(asked, 1);
    await read(f, parent, h);
    await end(f, parent);
    assert.equal(wakes(f).length, 0, 'not made yet');
    open();
    await settled(() => outcomes(f, h).length > 0);
    assert.deepEqual([wakes(f).map((r) => r.state), f.starts.length, outcomes(f, h)], [['CANCELLED'], 0, ['read']]);
    assert.equal(f.state.helperWakes!.get(h.runId)?.status, 'read');
  });

  it('an owed wake (the agent was paused) of a helper that is handled is settled at RESUME without a run', async () => {
    const f = await factory(newDir());
    const parent = working(f);
    const [readOne, unread] = await spawn(f, parent, 2);
    await applyKillSwitch(f.state, 'reviewer', 'PAUSE', 'test');
    await endAll(f, [readOne, unread]);
    assert.equal(f.state.helperWakes!.get(readOne.runId)?.status, 'owed');
    await read(f, parent, readOne);
    await end(f, parent);
    await settled();
    assert.deepEqual(f.starts, [], 'nothing starts while it is paused');
    await applyKillSwitch(f.state, 'reviewer', 'RESUME', 'test');
    await settled(() => outcomes(f, readOne).length > 1 && f.starts.length > 0);
    assert.deepEqual([outcomes(f, readOne), outcomes(f, unread)], [['deferred:agent_paused', 'read'], ['deferred:agent_paused', 'woken']]);
    assert.deepEqual(f.starts, [wakeOf(f, unread)!.runId]);
  });

  it('RT9 an agent that works for teams: a wake that is needed keeps its team and lane, and one that is not ends in its own', async () => {
    const f = await factory(newDir());
    const has = f.state.teams;
    f.state.teams = { ...has, has: () => true } as never;
    f.state.policies.set('reviewer', { routes: [], subagents: ['juror'], teams: ['shop', 'bank'] } as never);
    const shop = working(f, { teamId: 'shop', lane: 'shop-lane' });
    const bank = working(f, { teamId: 'bank', lane: 'bank-lane' });
    const [s] = await spawn(f, shop, 1);
    const [b] = await spawn(f, bank, 1);
    await endAll(f, [s, b]);
    await read(f, shop, s);
    await end(f, shop);
    await settled();
    assert.deepEqual([wakeOf(f, s)!.state, wakeOf(f, b)!.state], ['CANCELLED', 'QUEUED']);
    await end(f, bank);
    await settled(() => f.starts.length > 0);
    const woken = wakeOf(f, b)!;
    assert.deepEqual([woken.state, woken.teamId, woken.lane, f.starts], ['WORKING', 'bank', 'bank-lane', [woken.runId]]);
  });

  describe('a restart', () => {
    /** Up to a parent that ended `how`, with its end on disk and nothing done about it yet. */
    async function cutOff(dir: string, how: 'DONE' | 'FAILED', readAll = true) {
      const f = await factory(dir);
      const parent = working(f);
      const helpers = await spawn(f, parent, 3);
      await endAll(f, helpers);
      if (readAll) for (const h of helpers) await read(f, parent, h);
      f.state.runs.update(parent.runId, { state: how, ...(how === 'DONE' ? { result: {} } : {}) });
      await f.stop();
      return { f, helpers };
    }

    it('after a parent that had read them ended DONE: still no launch, one row each, also at the start after that', async () => {
      const dir = newDir();
      const { f, helpers } = await cutOff(dir, 'DONE');
      let g = await factory(dir, f.ledger);
      await settled();
      assert.deepEqual([g.starts, wakes(g).map((r) => r.state)], [[], helpers.map(() => 'CANCELLED')]);
      await g.stop();
      g = await factory(dir, f.ledger);
      await settled();
      assert.deepEqual(g.starts, []);
      for (const h of helpers) assert.deepEqual(outcomes(g, h), ['woken', 'read']);
    });

    for (const [name, how, readAll] of [['FAILED', 'FAILED', true], ['DONE without reading', 'DONE', false]] as const) {
      it(`after a parent ended ${name}: the waiting wake starts, once`, async () => {
        const dir = newDir();
        const { f, helpers } = await cutOff(dir, how, readAll);
        const g = await factory(dir, f.ledger);
        await settled(() => g.starts.length > 0);
        assert.deepEqual(g.starts, [wakeOf(g, helpers[0])!.runId]);
        await resumeHelperWakes(g.state);
        await settled();
        assert.equal(g.starts.length, 1, 'never twice');
        assert.equal(wakes(g).length, 3);
      });
    }

    it('between the settled wake and the end of its run: the run ends, with its one row, whether that was written or not', async () => {
      const dir = newDir();
      const { f, helpers } = await cutOff(dir, 'DONE');
      const [noRow, hasRow] = helpers;
      const log = new HelperWakeLog(join(dir, 'helper-wakes.json'));
      for (const h of [noRow, hasRow]) log.settle(h.runId, 'read');
      f.ledger.append({ timestamp: new Date().toISOString(), agentId: 'reviewer', type: 'action', action: 'HELPER_RUN_ENDED_WAKE', actor: 'test', runId: wakeOf(f, hasRow)!.runId, mcpName: `helper-run-ended:${hasRow.runId}:DONE:read` });
      const g = await factory(dir, f.ledger);
      await settled();
      assert.deepEqual(g.starts, []);
      for (const h of [noRow, hasRow]) assert.deepEqual([wakeOf(g, h)!.state, outcomes(g, h)], ['CANCELLED', ['woken', 'read']]);
    });

    it('with one wake that cannot be claimed: the others are made, and the one that waits starts', async () => {
      const dir = newDir();
      const f = await factory(dir);
      const parent = working(f);
      const [waits, bad, good] = await spawn(f, parent, 3);
      await endAll(f, [waits]);
      // The process stops as the other two end, and as the parent fails.
      for (const r of [bad, good]) f.state.runs.update(r.runId, { state: 'DONE' });
      f.state.runs.update(parent.runId, { state: 'FAILED' });
      await f.stop();
      const g = await factory(dir, f.ledger, (state) => {
        const claim = state.helperWakes!.claim.bind(state.helperWakes);
        state.helperWakes!.claim = (id, ...rest) => {
          if (id === bad.runId) throw new Error('disk');
          return claim(id, ...rest);
        };
      });
      await settled(() => g.starts.length > 0);
      assert.deepEqual(g.starts, [wakeOf(g, waits)!.runId]);
      assert.deepEqual([wakeOf(g, good)!.state, wakeOf(g, bad), g.state.helperWakes!.get(bad.runId)?.status], ['QUEUED', undefined, 'pending']);
    });

    it('a read is on disk before the parent ends, and what an earlier release stored still loads', async () => {
      const dir = newDir();
      const f = await factory(dir);
      const parent = working(f);
      const [h, old] = await spawn(f, parent, 2);
      await endAll(f, [h, old]);
      await read(f, parent, h);
      await f.stop();
      const file = join(dir, 'helper-wakes.json');
      const stored = JSON.parse(readFileSync(file, 'utf8'));
      assert.deepEqual(stored[h.runId].reads, [{ runId: parent.runId, state: 'DONE' }]);
      assert.equal('reads' in stored[old.runId], false, 'as an earlier release wrote it');
      stored[old.runId].reads = 'not a list';
      writeFileSync(file, JSON.stringify(stored));
      const g = await factory(dir, f.ledger);
      await end(g, g.state.runs.get(parent.runId)!);
      await settled(() => g.starts.length > 0);
      assert.deepEqual(g.starts, [wakeOf(g, old)!.runId]);
      assert.equal(wakeOf(g, h)!.state, 'CANCELLED');
    });
  });

  it('a read that cannot be noted keeps the wake, and the reader still gets the result', async () => {
    const f = await factory(newDir());
    const parent = working(f);
    const [h] = await spawn(f, parent, 1);
    await endAll(f, [h]);
    f.state.helperWakes!.setReads = () => {
      throw new Error('disk');
    };
    assert.equal((await read(f, parent, h)).state, 'DONE');
    assert.equal((await cancelHelperRun(f.state, parent, h.runId)).status, 200);
    await end(f, parent);
    await settled(() => f.starts.length > 0);
    assert.equal(f.starts.length, 1);
  });
});
