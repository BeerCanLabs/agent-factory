// GAP-573, GAP-574: what a restart finds of a runtime rollout (PUT /api/v1/runtime) and of helper runs. A restart here is
// a second state opened on the same files; the first one's deploys never end, as those of a process that is gone.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { FileConfigBackend, VersionedConfigStore, loadDynamicRegistry, loadRuntimeRollout, loadSharedRuntime, registryOf, saveRuntimeRollout, saveSharedRuntime, type AgentRecord, type RuntimeRollout } from '@beercanlabs/factory-registrar';
import type { FactoryState } from './app.js';
import { resumeRuntimeRollout } from './agent-creation.js';
import { applyConfig, recoverInterruptedDeploys } from './apply.js';
import { removeHelperLeftovers } from './subagents.js';

const REPO = 'https://github.com/BeerCanLabs/agent-factory';
const pinOf = (c: string) => ({ repo: REPO, commit: c.repeat(40), image: `runtime@sha256:${c.repeat(64)}` });
const OLD = pinOf('1');
const NEW = pinOf('2');

const record = (id: string, over: Partial<AgentRecord> = {}): AgentRecord =>
  ({
    id, name: id, role: 'Worker', state: 'SLEEPING', provider: 'cloud', artifact: OLD.image, requires: [], ungated: [], gated: [], triggers: [], dir: `/tmp/${id}`,
    repo: OLD.repo, commit: OLD.commit, createdFrom: 'configuration', ...over,
  }) as AgentRecord;
const deployed = (id: string, over: Partial<AgentRecord> = {}) => record(id, { deployedCommit: OLD.commit, deployedRuntime: { ...OLD }, ...over });

/** The control plane opened on `dir`. `ends` says how this process's deploy of an agent ends; never, when not given. */
async function start(dir: string, ends?: (id: string) => Promise<boolean>, atOnce = 2) {
  const deploys: string[] = [];
  const running = { now: 0, most: 0 };
  const state = {
    registryDir: join(dir, 'registry'),
    agents: new Map(loadDynamicRegistry(join(dir, 'registry')).map((a) => [a.id, a])),
    ledger: new MemoryLedger(),
    providers: [],
    runtime: noopRuntime(),
    runs: new MemoryRunStore(),
    approvals: new ApprovalStore(),
    policies: new PolicyStore(join(dir, 'policies')),
    spend: new SpendTracker(),
    secretValues: new Set(),
    idleMs: 0,
    idleTimers: new Map(),
    defaultModel: 'm',
    sharedRuntime: loadSharedRuntime(join(dir, 'registry'), {}),
    deployProvider: {
      rolloutsAtOnce: atOnce,
      provisionIdentity: async () => ({ identity: 'i' }),
      registerCompute: async (id: string, image: string) => {
        if (image !== state.sharedRuntime?.image) return; // the image from before, put back after a failure
        deploys.push(id);
        running.most = Math.max(running.most, ++running.now);
        if (!ends) await new Promise(() => {});
        else if (!(await ends(id))) {
          running.now--;
          throw new Error('simulated');
        }
        running.now--;
      },
    },
    smokeHandler: async () => ({ ok: true }),
  } as unknown as FactoryState;
  state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
  return { state, deploys, running, restart: () => resumeRuntimeRollout(state, recoverInterruptedDeploys(state)) };
}

async function fleet(dir: string, agents: AgentRecord[], rollout?: Partial<RuntimeRollout>) {
  const { state } = await start(dir);
  for (const a of agents) {
    registryOf(state).save(a);
    state.policies.set(a.id, { routes: ['models'] });
    await state.configs!.put({ agentId: a.id, source: { repo: OLD.repo, commit: OLD.commit }, skills: [], policy: { routes: ['models'] }, owners: ['token:admin'] }, { updatedBy: 'test', reason: 'init' });
  }
  saveSharedRuntime(state.registryDir, NEW);
  saveRuntimeRollout(state.registryDir, { ...NEW, actor: 'token:admin', startedAt: 't', remaining: agents.map((a) => a.id), retry: [], total: agents.length, done: false, ...rollout });
}

const inDir = (body: (dir: string) => Promise<void>) => async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rollout-restart-'));
  try {
    await body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
const until = async (done: () => boolean) => {
  for (let i = 0; i < 500 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(done());
};
const quick = async () => (await new Promise((r) => setTimeout(r, 5)), true);

describe('RT1 a runtime rollout and a restart (GAP-574)', () => {
  it('goes on with the agents that remain, several in progress included, each deployed once; a paused one stays paused', inDir(async (dir) => {
    await fleet(dir, [deployed('ada'), deployed('bob'), deployed('cy', { state: 'PAUSED' }), deployed('dee'), deployed('eve', { state: 'PAUSED' }), deployed('fay')]);
    // The first process finishes ada, and is stopped with bob and cy in progress.
    let first = true;
    const one = await start(dir, async () => (first ? ((first = false), true) : new Promise<boolean>(() => {})));
    void one.restart();
    await until(() => one.deploys.length === 3);
    assert.deepEqual(loadRuntimeRollout(one.state.registryDir)!.remaining, ['bob', 'cy', 'dee', 'eve', 'fay']);

    const two = await start(dir, quick);
    await two.restart();
    assert.deepEqual([...two.deploys].sort(), ['bob', 'cy', 'dee', 'eve', 'fay'], 'each once, and ada not again');
    assert.equal(two.running.most, 2);
    for (const a of two.state.agents.values()) assert.equal(a.deployedRuntime?.image, NEW.image, a.id);
    assert.deepEqual([...two.state.agents.values()].map((a) => a.state), ['SLEEPING', 'SLEEPING', 'PAUSED', 'SLEEPING', 'PAUSED', 'SLEEPING']);
    for (const id of ['bob', 'cy', 'fay']) assert.equal(two.state.configs!.current(id)?.source?.commit, NEW.commit, `${id} has the pin in its configuration`);
    const rows = two.state.ledger.query().map((e) => e.action);
    assert.equal(rows.filter((a) => a === 'AGENT_DEPLOY_INTERRUPTED').length, 2);
    assert.equal(rows.filter((a) => a === 'RUNTIME_ROLLOUT_RESUMED').length, 1);
    assert.deepEqual([two.state.runtimeRollout?.done, two.state.runtimeRollout?.remaining], [true, []]);

    const three = await start(dir, quick);
    await three.restart();
    assert.deepEqual(three.deploys, [], 'once');
    assert.equal(three.state.runtimeRollout?.done, true);
  }));

  it('a pause or isolation survives an interruption after the image was admitted, with a save in between', inDir(async (dir) => {
    await fleet(dir, [deployed('ada', { state: 'PAUSED' }), deployed('bob', { state: 'ISOLATED' })]);
    const one = await start(dir, quick);
    let smoking = 0;
    one.state.smokeHandler = () => (smoking++, new Promise(() => {}));
    void one.restart();
    await until(() => smoking === 2);
    for (const a of one.state.agents.values()) registryOf(one.state).save(a); // a model retired, a rename, a budget
    const two = await start(dir, quick);
    assert.deepEqual([...two.state.agents.values()].map((a) => [a.state, a.admission?.status]), [['DEPLOYING', 'admitted'], ['DEPLOYING', 'admitted']]);
    const recovered = recoverInterruptedDeploys(two.state, { reapply: false });
    assert.deepEqual([...two.state.agents.values()].map((a) => a.state), ['PAUSED', 'ISOLATED']);
    await resumeRuntimeRollout(two.state, []);
    assert.equal(recovered.length, 2);
    for (const a of two.state.agents.values()) assert.deepEqual([a.deployedRuntime?.image, a.admission?.held], [NEW.image, undefined]);
    assert.deepEqual([...two.state.agents.values()].map((a) => a.state), ['PAUSED', 'ISOLATED']);
  }));

  for (const pinNow of [NEW, pinOf('3')]) {
    it(`a failed deploy after an interrupted smoke check goes back to the last good version${pinNow === NEW ? '' : ', under a pin that superseded it too'}`, inDir(async (dir) => {
      await fleet(dir, [deployed('ada'), deployed('bob')]);
      const one = await start(dir, quick);
      let smoking = 0;
      one.state.smokeHandler = () => (smoking++, new Promise(() => {}));
      void one.restart();
      await until(() => smoking === 2);
      one.state.agents.get('bob')!.state = 'PAUSED'; // by a person, meanwhile
      for (const a of one.state.agents.values()) registryOf(one.state).save(a);
      if (pinNow !== NEW) {
        saveSharedRuntime(one.state.registryDir, pinNow);
        saveRuntimeRollout(one.state.registryDir, { ...pinNow, actor: 'token:admin', startedAt: 't', remaining: ['ada', 'bob'], retry: [], total: 2, done: false });
      }
      const two = await start(dir, quick);
      const images: string[] = [];
      two.state.deployProvider!.registerCompute = async (_id, image) => void images.push(image);
      two.state.smokeHandler = async () => ({ ok: false, error: 'simulated' });
      await two.restart();
      for (const a of two.state.agents.values()) {
        assert.deepEqual([a.artifact, a.deployedCommit, a.deployedRuntime, a.lastGood], [OLD.image, OLD.commit, OLD, undefined], a.id);
        assert.deepEqual(loadDynamicRegistry(two.state.registryDir!).find((x) => x.id === a.id)!.deployedRuntime, OLD);
      }
      assert.deepEqual([...two.state.agents.values()].map((a) => a.state), ['SLEEPING', 'PAUSED']);
      assert.deepEqual([...new Set(images)].sort(), [OLD.image, pinNow.image], 'only the last good one is put back');
      assert.equal(images.at(-1), OLD.image);
    }));
  }

  it('an interrupted deploy is always registered again, also when the record already matches the pin', inDir(async (dir) => {
    await fleet(dir, [deployed('ada'), deployed('bob')]);
    const one = await start(dir, async (id) => (id === 'bob' ? new Promise<boolean>(() => {}) : true));
    let smoking = 0;
    one.state.smokeHandler = () => (smoking++, new Promise(() => {}));
    void one.restart();
    await until(() => smoking === 1 && one.deploys.length === 2);
    // ada is saved in its smoke check; bob's file is the one from before its compute was registered.
    registryOf(one.state).save(one.state.agents.get('ada')!);
    assert.equal(loadDynamicRegistry(one.state.registryDir!).find((a) => a.id === 'bob')!.lastGood, undefined);
    // Meanwhile an admin sets the old runtime again, which is what both records name.
    saveSharedRuntime(one.state.registryDir, OLD);
    saveRuntimeRollout(one.state.registryDir, { ...OLD, actor: 'token:admin', startedAt: 't', remaining: ['ada', 'bob'], retry: [], total: 2, done: false });
    const two = await start(dir, quick);
    const registered = new Map<string, string>();
    two.state.deployProvider!.registerCompute = async (id, image) => void registered.set(id, image);
    await two.restart();
    assert.deepEqual(Object.fromEntries(registered), { ada: OLD.image, bob: OLD.image });
    for (const a of two.state.agents.values()) assert.deepEqual([a.state, a.deployedRuntime, a.computeUncertain], ['SLEEPING', OLD, undefined], a.id);
    const three = await start(dir, quick);
    await three.restart();
    assert.deepEqual(three.deploys, [], 'once');
  }));

  it('goes on without an agent whose deploy never ends, and the next start deploys it', inDir(async (dir) => {
    await fleet(dir, [record('new'), deployed('ada')]);
    const one = await start(dir, async (id) => (id === 'new' ? new Promise<boolean>(() => {}) : true), 1);
    one.state.rolloutWaitMs = 30;
    void one.restart();
    await until(() => Boolean(one.state.runtimeRollout?.done));
    assert.equal(one.state.agents.get('ada')!.deployedCommit, NEW.commit);
    const left = loadRuntimeRollout(one.state.registryDir)!;
    assert.deepEqual([left.remaining, left.done], [['new'], true]);
    const two = await start(dir, quick);
    await two.restart();
    assert.deepEqual(two.deploys, ['new']);
    assert.deepEqual([two.state.agents.get('new')!.deployedCommit, two.state.runtimeRollout!.remaining, two.state.runtimeRollout!.done], [NEW.commit, [], true]);
  }));

  it('an agent that waits for another deploy stays on the list, and a restart deploys it', inDir(async (dir) => {
    await fleet(dir, [deployed('ada'), record('new')]);
    const one = await start(dir, quick);
    const first = one.state.agents.get('new')!;
    // Its first deploy ever, on the old pin, runs when the rollout comes to it.
    one.state.sharedRuntime = OLD;
    let begun = false;
    one.state.deployProvider!.registerCompute = () => ((begun = true), new Promise(() => {}));
    assert.equal(applyConfig(one.state, 'new', 'token:admin', 'deploy', { firstDeploy: true }).status, 'started');
    await until(() => begun);
    one.state.sharedRuntime = NEW;
    one.state.deployProvider!.registerCompute = async () => {};
    void resumeRuntimeRollout(one.state, []);
    await until(() => one.state.agents.get('ada')!.deployedCommit === NEW.commit && loadRuntimeRollout(one.state.registryDir)!.remaining.length === 1);
    assert.equal(first.state, 'DEPLOYING');
    assert.deepEqual([loadRuntimeRollout(one.state.registryDir)!.remaining, one.state.runtimeRollout!.done], [['new'], false]);

    const two = await start(dir, quick);
    await two.restart();
    assert.deepEqual(two.deploys, ['new']);
    assert.equal(two.state.agents.get('new')!.deployedCommit, NEW.commit);
  }));

  it('an agent that had failed before the restart gets only its one more try, and one that failed twice none', inDir(async (dir) => {
    await fleet(dir, [deployed('ada'), deployed('bob')], { retry: ['ada'] });
    const { state, deploys, restart } = await start(dir, async (id) => id !== 'ada');
    await restart();
    assert.deepEqual(deploys, ['bob', 'ada']);
    assert.equal(state.agents.get('ada')!.deployedCommit, OLD.commit);
    assert.deepEqual([state.runtimeRollout?.done, state.runtimeRollout?.remaining], [true, []]);
  }));

  it('is not resumed under another pin', inDir(async (dir) => {
    await fleet(dir, [deployed('ada')]);
    saveSharedRuntime(join(dir, 'registry'), pinOf('3'));
    const { state, deploys, restart } = await start(dir, quick);
    await restart();
    assert.deepEqual(deploys, []);
    assert.equal(state.runtimeRollout, undefined);
  }));

  it('one that cannot be read is set aside and the next can be stored', inDir(async (dir) => {
    await fleet(dir, [deployed('ada')]);
    const file = join(dir, 'registry', '_rollout.json');
    for (const text of ['{ damaged', '{"commit":"x"}', 'null']) {
      writeFileSync(file, text);
      const { state, deploys, restart } = await start(dir, quick);
      await restart();
      assert.deepEqual(deploys, [], text);
      assert.equal(state.runtimeRollout, undefined);
      saveRuntimeRollout(state.registryDir, { ...NEW, actor: 'a', startedAt: 't', remaining: [], retry: [], total: 0, done: true });
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).done, true);
    }
  }));

  it('a process that hands over starts no more agents and leaves the list to the next one', inDir(async (dir) => {
    await fleet(dir, [deployed('ada'), deployed('bob'), deployed('cy')]);
    let fail!: () => void;
    const one = await start(dir, () => new Promise((resolve) => (fail = () => resolve(false))), 1);
    const gone = one.restart();
    await until(() => one.deploys.length === 1);
    one.state.stopping = true;
    fail();
    await gone;
    assert.deepEqual(one.deploys, ['ada']);
    const kept = loadRuntimeRollout(one.state.registryDir)!;
    assert.deepEqual([kept.remaining, kept.retry, kept.done], [['ada', 'bob', 'cy'], [], false]);
  }));
});

describe('GAP-573 leftovers of helper runs', () => {
  it('removes them with configuration and policy, one row each, and keeps every look-alike', inDir(async (dir) => {
    const mark = (subagent: string) => ({ role: 'Helper', ephemeral: { subagent, parentRunId: 'r1' } });
    const hex = '0123456789ab';
    const gone = [`juror.helper.${hex}`, `old-scout.helper.${hex}`];
    const kept: Record<string, Partial<AgentRecord>> = {
      [`juror.helper.ba9876543210`]: { role: 'Helper' }, // no mark: a person could name an agent so
      [`juror.helper.short`]: mark('juror'),
      [`juror.helper.aaaaaaaaaaaa`]: mark('scout'),
      [`nobody.helper.${hex}`]: mark('nobody'), // never a registered helper
      [`juror.helper.bbbbbbbbbbbb`]: { ...mark('juror'), deployedCommit: OLD.commit },
      [`juror.helper.cccccccccccc`]: mark('juror'), // still has a run
      ada: {},
    };
    const { state } = await start(dir);
    const write = async (a: AgentRecord) => {
      // As an earlier release wrote it: the registry itself no longer does.
      writeFileSync(join(state.registryDir!, `${a.id}.json`), JSON.stringify(a));
      await state.configs!.put({ agentId: a.id, skills: [], policy: { routes: ['models'] }, owners: [] }, { updatedBy: 'migration', reason: 'x' });
      state.policies.set(a.id, { routes: ['models'] });
    };
    registryOf(state).save(record('ada'));
    for (const id of gone) await write(record(id, mark(id.split('.')[0])));
    for (const [id, over] of Object.entries(kept)) await write(record(id, over));

    const next = (await start(dir)).state;
    next.subagents = new Map([['juror', { id: 'juror' } as never]]);
    next.ledger.append({ agentId: 'old-scout', type: 'action', action: 'SUBAGENT_REGISTERED', actor: 'token:admin' });
    next.runs.create({ agentId: 'juror.helper.cccccccccccc', state: 'WORKING', actor: 'test', trigger: 'subagent' } as never);
    const before = next.ledger.query().length;
    assert.deepEqual((await removeHelperLeftovers(next)).sort(), gone);
    for (const id of gone) {
      assert.equal(next.agents.has(id), false);
      assert.equal(existsSync(join(dir, 'registry', `${id}.json`)), false);
      assert.equal(existsSync(join(dir, 'policies', `${id}.json`)), false);
      assert.equal(next.configs!.current(id), undefined);
    }
    for (const id of Object.keys(kept)) {
      assert.ok(next.agents.has(id) && existsSync(join(dir, 'registry', `${id}.json`)) && existsSync(join(dir, 'policies', `${id}.json`)) && next.configs!.current(id), id);
    }
    assert.deepEqual(next.ledger.query().slice(before).map((e) => e.action), ['HELPER_LEFTOVER_REMOVED', 'CONFIG_REMOVED', 'HELPER_LEFTOVER_REMOVED', 'CONFIG_REMOVED']);
    assert.deepEqual(await removeHelperLeftovers(next), []);
  }));
});
