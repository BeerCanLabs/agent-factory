// SK4: the pool of ready containers with the real control plane and the real start-up program, over HTTP.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { FileConfigBackend, VersionedConfigStore } from '@beercanlabs/factory-registrar';
import { MemoryRunStore, READY_POOL_COMPUTE, ReadyContainers, type Run, type RunContext, type Runtime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from './app.js';
import { ReadyPoolSettings, poolJob, readyPool } from './ready-pool.js';
import { loadSkills, skillRegistry } from './skills.js';

const [ADMIN, OPERATOR, VIEWER] = ['admin-pool', 'operator-pool', 'viewer-pool'];
const SHA = '7'.repeat(40);
const IMAGE = `shared@sha256:${'7'.repeat(64)}`;
const SHIM = fileURLToPath(new URL('../../hydrate/src/shim.ts', import.meta.url));

function tarball(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, text] of Object.entries(files)) {
    const body = Buffer.from(text);
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
    h.write('0', 156);
    h.write('ustar\0', 257);
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}
const PACKAGE = tarball({ 'skill.yaml': 'id: notes\nversion: 1.0.0\nlanguage: python\nentry: entry.py\n', 'entry.py': 'x = 1\n' });
const HASH = createHash('sha256').update(PACKAGE).digest('hex');
/** The agent's program: says what it can see, writes to its memory, and reports. */
const WORKER = `
const fs = require('fs'), e = process.env;
const seen = { agent: e.AGENT_ID, notebook: fs.readdirSync(e.MEMORY_DIR), skills: e.SKILLS_DIR ? fs.readdirSync(e.SKILLS_DIR) : [], secret: e.FACTORY_READY_SECRET ?? null };
fs.writeFileSync(e.SEEN, JSON.stringify(seen));
fs.writeFileSync(e.MEMORY_DIR + '/learned.md', 'learned by ' + e.AGENT_ID);
fs.writeFileSync(e.FACTORY_RESULT_FILE, JSON.stringify({ status: 'succeeded' }));
`;

type Launched = { agentId: string; env: Record<string, string>; handle: string; ready?: string; seen: string; child?: ChildProcess; exited?: Promise<unknown> };

describe('SK4 the ready pool, over HTTP', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let state: FactoryState;
  let port = 0;
  let served = PACKAGE;
  const ledger = new MemoryLedger();
  const launched: Launched[] = [];
  const stopped: string[] = [];
  const call = async (method: string, path: string, body?: unknown, token = ADMIN, headers: Record<string, string> = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, body: text.startsWith('{') ? JSON.parse(text) : null };
  };
  const until = async (what: string, ok: () => boolean | undefined) => {
    for (let i = 0; i < 400; i++) {
      if (ok()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.fail(`never: ${what}`);
  };
  const waiting = () => launched.filter((l) => l.ready && !stopped.includes(l.handle));
  const poolIsReady = () => until('a pool container is ready', () => state.ready!.poolStatus().waiting > 0);
  /** Wakes an agent and waits for its run to end. */
  const work = async (id: string): Promise<{ run: Run; at: Launched }> => {
    const woken = await call('POST', `/api/v1/agents/${id}/wake`, { input: { text: 'hello' } });
    assert.equal(woken.status, 202, woken.text);
    const runId = woken.body.runId as string;
    const at = launched.find((l) => l.handle === state.runs.get(runId)!.taskHandle)!;
    if (at.ready) await until('the run ends', () => ['DONE', 'FAILED'].includes(state.runs.get(runId)!.state));
    return { run: state.runs.get(runId)!, at };
  };
  const agent = (id: string) => state.agents.get(id)!;
  const add = async (id: string, configured = true) => {
    assert.equal((await call('POST', '/api/v1/registry/agents', { repo: `https://github.com/example/SM-${id}`, commit: SHA, cartridge: { id, name: id, memory: { archetype: 'personal-assistant' } } })).status, 201);
    Object.assign(agent(id), { state: 'SLEEPING' }, configured ? { createdFrom: 'configuration', deployedCommit: SHA, deployedRuntime: { repo: 'r', commit: SHA, image: IMAGE }, deployedSkills: [] } : {});
    assert.equal((await call('PUT', `/api/v1/agents/${id}/policy`, { routes: ['models'], budgetUsd: { perDay: 5 } })).status, 200);
  };

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-pool-'));
    const runtime: Runtime = {
      readyContainers: true,
      concurrentRuns: true,
      running: () => false,
      deliver: async () => undefined,
      start: async (a, secrets, c: RunContext) => {
        const n = launched.length + 1;
        const l: Launched = { agentId: a.id, env: c.runEnv, handle: `h${n}`, seen: join(dir, `seen-${n}.json`), ...(c.ready ? { ready: c.ready } : {}) };
        launched.push(l);
        if (c.ready) {
          assert.deepEqual(secrets, {});
          l.child = spawn(process.execPath, ['--import', 'tsx', SHIM, '--', process.execPath, '-e', WORKER], { env: { PATH: process.env.PATH, ...c.runEnv, MEMORY_DIR: join(dir, `mind-${n}`), SEEN: l.seen, FACTORY_RETRY_SECONDS: '2' }, stdio: 'ignore' });
          l.exited = new Promise((r) => l.child!.on('exit', r));
        }
        return { handle: l.handle };
      },
      stop: async (_a, handle) => {
        stopped.push(handle!);
        launched.find((l) => l.handle === handle)?.child?.kill();
        return 0;
      },
    };
    const store = { get: async (h: string) => (h === HASH ? served : null), isQuarantined: async () => false };
    state = {
      agents: new Map(), registryDir: join(dir, 'registry'), defaultModel: 'test-model', ledger, version: '0.1.0', providers: [], runtime, runs: new MemoryRunStore(), runTokens: new RunTokens('pool-run-token-key-0123456789abcdef'),
      auth: bearerAuth([{ name: 'admin', token: ADMIN!, roles: ['admin'] }, { name: 'operator', token: OPERATOR!, roles: ['operator'] }, { name: 'viewer', token: VIEWER!, roles: ['viewer'] }]),
      callbacks: { allowedProtocols: ['http:'], allowedHostnames: [], allowPrivateIps: true }, approvals: new ApprovalStore(), policies: new PolicyStore(), spend: new SpendTracker(), resolveCommit: async () => SHA,
      secretValues: new Set(), idleMs: 0, idleTimers: new Map(), mailboxes: new Map(), skillPackages: store, mind: { store: { root: join(dir, 'minds') } }, sharedRuntime: { repo: 'r', commit: SHA, image: IMAGE },
      deployProvider: { provisionHelperCompute: async () => undefined },
    } as unknown as FactoryState;
    state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
    loadSkills(state, join(dir, 'skills'));
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
    state.publicUrl = `http://127.0.0.1:${port}`;
    for (const id of ['ada', 'bo']) await add(id);
    await add('own', false);
    mkdirSync(join(dir, 'minds', 'bo'), { recursive: true });
    writeFileSync(join(dir, 'minds', 'bo', 'private.md'), 'of bo');
  });
  after(async () => {
    for (const l of launched) l.child?.kill();
    for (const t of state.idleTimers.values()) clearTimeout(t);
    cp.closeAllConnections();
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('SK4 is off by default, and only a factory admin changes it', async () => {
    assert.equal((await call('PUT', '/api/v1/ready-pool', { enabled: true })).status, 501);
    state.readyPool = new ReadyPoolSettings(join(dir, 'ready-pool.json'));
    state.ready = new ReadyContainers(state, { pool: readyPool(state), holdMs: 100, confirmMs: 5000 });
    const got = await call('GET', '/api/v1/ready-pool', undefined, VIEWER);
    assert.deepEqual([got.status, got.body.enabled, got.body.supported, got.body.waiting], [200, false, true, 0]);
    for (const token of [OPERATOR, VIEWER]) assert.equal((await call('PUT', '/api/v1/ready-pool', { enabled: true }, token)).status, 403);
    for (const bad of [{}, { enabled: 'yes' }, { size: 0 }, { size: 21 }, { size: 1.5 }, { other: 1 }]) assert.equal((await call('PUT', '/api/v1/ready-pool', bad)).status, 400, JSON.stringify(bad));
    await state.ready.tick();
    assert.equal(launched.length, 0);
    const on = await call('PUT', '/api/v1/ready-pool', { enabled: true, size: 1 });
    assert.deepEqual([on.status, on.body.enabled, on.body.size], [200, true, 1]);
    assert.ok(ledger.query({ agentId: 'factory' }).some((e) => e.action === 'READY_POOL_ON:1' && e.actor === 'token:admin'));
    assert.deepEqual(new ReadyPoolSettings(join(dir, 'ready-pool.json')).get(), { enabled: true, size: 1 }, 'kept over a restart');
    await poolIsReady();
    assert.equal(waiting()[0]!.agentId, READY_POOL_COMPUTE);
  });

  it('SK4, S1 a waiting container can open no agent’s memory, skills or systems', async () => {
    const [c] = waiting();
    assert.equal(c!.env.FACTORY_RUN_TOKEN, undefined);
    const secret = c!.env.FACTORY_READY_SECRET!;
    for (const path of ['/api/v1/agents', '/api/v1/ready-pool', '/api/v1/runs/x/memory-objects', '/api/v1/runs/x/memory-access', '/api/v1/runs/x/skills/notes/package', '/api/v1/runs/x/input']) {
      assert.equal((await call('GET', path, undefined, secret)).status, 401, path);
    }
  });

  it('SK4, RT4 a run is served with its own agent’s skills and memory; then the container is destroyed and replaced', async () => {
    skillRegistry(state).save({ id: 'notes', version: '1.0.0', status: 'approved', tests: 'passed', packageHash: HASH, repo: '', path: '.', commit: HASH } as never);
    await state.configs!.put({ ...state.configs!.current('ada')!, skills: [{ id: 'notes', version: '1.0.0' }] } as never, { updatedBy: 'test', reason: 'skill' });
    agent('ada').deployedSkills = [{ id: 'notes', version: '1.0.0' }] as never;
    await poolIsReady();
    const { run, at } = await work('ada');
    assert.deepEqual([run.state, run.startedFrom, at.ready], ['DONE', 'pool', 'pool'], JSON.stringify(run));
    assert.deepEqual(JSON.parse(readFileSync(at.seen, 'utf8')), { agent: 'ada', notebook: [], skills: ['notes'], secret: null });
    assert.ok(stopped.includes(at.handle), 'one run each');
    assert.ok(run.stages?.launchRequested && run.stages.workerStarted);
    await poolIsReady();
    assert.notEqual(waiting()[0]!.handle, at.handle);
    const { body } = await call('GET', '/api/v1/ready-pool');
    assert.equal(typeof body.secondsToReady, 'number');
    // What it learned is in its own memory, for its next run, and nowhere else.
    const again = await work('ada');
    assert.ok(JSON.parse(readFileSync(again.at.seen, 'utf8')).notebook.includes('learned.md'));
    assert.ok(!existsSync(join(dir, 'minds', 'bo', 'learned.md')));
  });

  it('SK4, RT9 a claimed container is refused every other agent’s memory and skills, and all of it when its run ends', async () => {
    const run = state.runs.create({ agentId: 'ada', trigger: 'manual', state: 'WORKING' } as never);
    const token = await state.runTokens!.mint(run);
    const at = (p: string) => `/api/v1/runs/${run.runId}/memory-objects${p}`;
    const other = state.runs.create({ agentId: 'bo', trigger: 'manual', state: 'WORKING' } as never);
    assert.equal((await call('GET', `/api/v1/runs/${other.runId}/memory-objects`, undefined, await state.runTokens!.mint(other))).body.objects['private.md'] !== undefined, true);
    for (const path of [`/api/v1/runs/${other.runId}/memory-objects`, `/api/v1/runs/${other.runId}/memory-objects/private.md`, `/api/v1/runs/${other.runId}/memory-access`, `/api/v1/runs/${other.runId}/skills/notes/package`]) assert.equal((await call('GET', path, undefined, token)).status, 401, path);
    for (const key of ['../bo/private.md', '/bo/private.md', 'a/../../bo/private.md', './..', 'a\\b']) assert.equal((await call('GET', at(`/${encodeURIComponent(key)}`), undefined, token)).status, 400, key);
    symlinkSync(join(dir, 'minds', 'bo'), join(dir, 'minds', 'ada', 'way'));
    for (const method of ['GET', 'PUT', 'DELETE']) assert.equal((await call(method, at(`/${encodeURIComponent('way/private.md')}`), method === 'PUT' ? {} : undefined, token)).status, 403, method);
    assert.equal(readFileSync(join(dir, 'minds', 'bo', 'private.md'), 'utf8'), 'of bo');
    assert.equal(Object.keys((await call('GET', at(''), undefined, token)).body.objects).some((k) => k.startsWith('way')), false);
    assert.equal((await call('GET', `/api/v1/runs/${run.runId}/skills/other/package`, undefined, token)).status, 404);
    // AM6: a save over a version it did not read is refused.
    const first = await call('PUT', at('/a.md'), { n: 1 }, token, { 'if-none-match': '*' });
    assert.equal(first.status, 200);
    assert.equal((await call('PUT', at('/a.md'), { n: 2 }, token, { 'if-none-match': '*' })).status, 412);
    assert.equal((await call('PUT', at('/a.md'), { n: 2 }, token, { 'if-match': first.body.version })).status, 200);
    assert.equal((await call('DELETE', at('/a.md'), undefined, token)).status, 204);
    assert.equal((await call('GET', at('/a.md'), undefined, token)).status, 404);
    for (const r of [run, other]) state.runs.update(r.runId, { state: 'DONE' });
    assert.ok((await call('GET', at(''), undefined, token)).status >= 401);
  });

  it('SK4, RT9 a run for one team is given that team’s folder and not the agent’s own', () => {
    const job = poolJob(state, agent('ada'), { runId: 'x', agentId: 'ada', teamId: 'sales' } as Run, {})!;
    assert.equal(job.MEMORY_PREFIX, '.teams/ada/sales');
  });

  it('SK4 a skill that is not byte for byte the approved version is refused, and the run fails and says so', async () => {
    served = tarball({ 'skill.yaml': 'id: notes\nversion: 1.0.0\nlanguage: python\nentry: entry.py\n', 'entry.py': 'x = 2\n' });
    await poolIsReady();
    const { run, at } = await work('ada');
    served = PACKAGE;
    assert.equal(run.state, 'FAILED');
    assert.match(String(run.error), /skill_mismatch: notes@1\.0\.0 is not the approved version/);
    assert.equal(existsSync(at.seen), false, 'its program never started');
  });

  it('SK4, L4, RT1 an agent with its own code, a secret, an older runtime or a skill without a package has its own container', async () => {
    await poolIsReady();
    const own = await work('own');
    assert.deepEqual([own.run.startedFrom, own.at.ready], [undefined, undefined]);
    const run = { runId: 'x', agentId: 'bo' } as Run;
    assert.ok(poolJob(state, agent('bo'), run, {}));
    assert.equal(poolJob(state, agent('own'), run, {}), undefined);
    assert.equal(poolJob(state, agent('bo'), run, { TOKEN: 'v' }), undefined);
    assert.equal(poolJob(state, { ...agent('bo'), deployedRuntime: { repo: 'r', commit: SHA, image: 'older' } } as never, run, {}), undefined);
    assert.equal(poolJob(state, { ...agent('bo'), ephemeral: true } as never, run, {}), undefined);
    assert.equal(poolJob(state, { ...agent('bo'), deployedSkills: [{ id: 'gone', version: '1.0.0' }] } as never, run, {}), undefined);
    const bucket = { ...state, mind: { store: { root: '', uri: 's3://minds' } } } as FactoryState;
    assert.equal(poolJob(bucket, agent('bo'), run, {}, {}), undefined, 'no way to limit access to one agent');
    assert.equal(poolJob(bucket, agent('bo'), run, {}, { FACTORY_MEMORY_ACCESS_ROLE_ARN: 'role' })?.MEMORY_STORE_URI, 's3://minds');
  });

  it('SK4 turned off, none is kept and an agent starts as before', async () => {
    assert.equal((await call('PUT', '/api/v1/ready-pool', { enabled: false })).body.enabled, false);
    await until('the pool is empty', () => waiting().filter((l) => l.ready === 'pool').length === 0);
    assert.equal((await work('bo')).run.startedFrom, undefined);
  });

  it('SK4 a setting that cannot be read keeps the pool off', () => {
    const file = join(dir, 'broken.json');
    writeFileSync(file, '{"enabled":true,"size":"many"}');
    assert.equal(new ReadyPoolSettings(file).get().enabled, false);
  });
});
