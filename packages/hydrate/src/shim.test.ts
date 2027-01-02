import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { fakeStore } from '../test/stores.js';
import { openMind } from './index.js';
import { openObjects } from './objects.js';
import { Saver, gatekeeperEgressEnv } from './shim.js';

/** A file as the next wake would find it. */
async function saved(root: string, prefix: string, name: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'saved-'));
  await openMind({ root }, prefix, dir);
  return readFileSync(join(dir, name), 'utf8');
}

const shim = fileURLToPath(new URL('./shim.ts', import.meta.url));

describe('gatekeeperEgressEnv', () => {
  it('points stock SDKs at the gatekeeper-egress with the run token as their key', () => {
    const env = gatekeeperEgressEnv({ FACTORY_GATEKEEPER_EGRESS_URL: 'http://gw:8081/', FACTORY_RUN_TOKEN: 'run-tok' });
    assert.equal(env.HTTP_PROXY, 'http://run:run-tok@gw:8081');
    assert.equal(env.HTTPS_PROXY, 'http://run:run-tok@gw:8081');
    assert.equal(env.ANTHROPIC_BASE_URL, 'http://gw:8081/anthropic');
    assert.equal(env.OPENAI_BASE_URL, 'http://gw:8081/openai/v1');
    assert.equal(env.FACTORY_MODEL_BASE_URL, 'http://gw:8081/models/v1');
    assert.equal(env.DISCORD_BASE_URL, 'http://gw:8081/discord');
    assert.equal(env.DISCORD_API_BASE, 'http://gw:8081/discord');
    assert.equal(env.BUZZ_BASE_URL, 'http://gw:8081/buzz');
    assert.equal(env.GOOGLE_CALENDAR_BASE_URL, 'http://gw:8081/google-calendar');
    assert.equal(env.GOOGLE_OAUTH_BASE_URL, 'http://gw:8081/google-oauth');
    assert.equal(env.GMAIL_BASE_URL, 'http://gw:8081/google-gmail');
    assert.equal(env.GOOGLE_DRIVE_BASE_URL, 'http://gw:8081/google-drive');
    assert.equal(env.GOOGLE_DRIVE_UPLOAD_BASE_URL, 'http://gw:8081/google-drive-upload');
    assert.equal(env.GOOGLE_HEALTH_BASE_URL, 'http://gw:8081/google-health');
    assert.equal(env.GOOGLE_STORAGE_BASE_URL, 'http://gw:8081/google-storage');
    assert.equal(env.NOTION_BASE_URL, 'http://gw:8081/notion');
    assert.equal(env.NOTION_API_KEY, undefined, 'agents never get the Notion key (S1)');
    assert.equal(env.ANTHROPIC_API_KEY, 'run-tok');
    assert.deepEqual(gatekeeperEgressEnv({ FACTORY_RUN_TOKEN: 'x' }), {});
    assert.equal(gatekeeperEgressEnv({ FACTORY_GATEKEEPER_EGRESS_URL: 'http://gw', FACTORY_RUN_TOKEN: 't', ANTHROPIC_BASE_URL: 'mine' }).ANTHROPIC_BASE_URL, undefined);
  });
});

describe('shim process', () => {
  let server: http.Server;
  let port = 0;
  const calls: Array<{ path: string; auth?: string; body: any }> = [];

  before(async () => {
    server = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        calls.push({ path: req.url ?? '', auth: req.headers.authorization, body: b ? JSON.parse(b) : null });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const a = server.address();
    if (!a || typeof a === 'string') throw new Error('no port');
    port = a.port;
  });
  after(() => new Promise<void>((r) => server.close(() => r())));

  async function run(workerCode: string, extraEnv: Record<string, string> = {}) {
    const root = mkdtempSync(join(tmpdir(), 'shim-'));
    const store = join(root, 'store');
    mkdirSync(join(store, 'agent-x'), { recursive: true });
    writeFileSync(join(store, 'agent-x', 'remembered.md'), 'from last run');
    const worker = join(root, 'worker.mjs');
    writeFileSync(worker, workerCode);
    const child = spawn(process.execPath, ['--import', 'tsx', shim, '--', process.execPath, worker], {
      env: {
        PATH: process.env.PATH,
        MEMORY_DIR: join(root, 'mind'),
        MEMORY_STORE_DIR: store,
        MEMORY_PREFIX: 'agent-x',
        FACTORY_URL: `http://127.0.0.1:${port}`,
        FACTORY_RUN_ID: 'run-9',
        FACTORY_RUN_TOKEN: 'run-token-9',
        FACTORY_GATEKEEPER_EGRESS_URL: 'http://gw.internal:8081',
        FACTORY_HEARTBEAT_SECONDS: '0.05',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (c) => (stderr += c));
    const status: number | null = await new Promise((r) => child.on('exit', (c) => r(c)));
    const out = { status, stderr };
    return { out, root, store };
  }

  it('hydrates, heartbeats, exposes gatekeeper-egress env, and replicates mind on exit', async () => {
    const { out, store } = await run(`
      import { readFileSync, writeFileSync } from 'node:fs';
      const dir = process.env.MEMORY_DIR;
      const prior = readFileSync(dir + '/remembered.md', 'utf8');
      writeFileSync(dir + '/new.md', prior + ' + ' + process.env.ANTHROPIC_BASE_URL + ' + ' + process.env.ANTHROPIC_API_KEY);
      await new Promise((r) => setTimeout(r, 200));
    `);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(await saved(store, 'agent-x', 'new.md'), 'from last run + http://gw.internal:8081/anthropic + run-token-9');
    const beats = calls.filter((c) => c.path === '/api/v1/runs/run-9/heartbeat');
    assert.ok(beats.length >= 2, `beats=${beats.length}`);
    assert.equal(beats[0].auth, 'Bearer run-token-9');
    // RT4: the container's own part of the start timing, once.
    assert.deepEqual(Object.keys(beats[0].body.stages), ['containerStarted', 'memoryReady', 'workerStarted']);
    assert.ok(beats[0].body.stages.containerStarted <= beats[0].body.stages.memoryReady);
    assert.equal(beats.at(-1)!.body.stages, undefined);
    assert.equal(calls.some((c) => c.path.endsWith('/result')), false, 'a clean exit leaves reporting to the agent');
  });

  it('propagates a crash exit code and reports the failure', async () => {
    calls.length = 0;
    const { out } = await run(`process.exit(7)`);
    assert.equal(out.status, 7);
    const result = calls.find((c) => c.path === '/api/v1/runs/run-9/result');
    assert.deepEqual(result?.body, { status: 'failed', error: 'worker exited 7' });
  });

  it('bridges input and automatically posts result for decoupled worker', async () => {
    calls.length = 0;
    const { out } = await run(
      `
      import { readFileSync, writeFileSync } from 'node:fs';
      const input = process.env.FACTORY_INPUT;
      const resultFile = process.env.FACTORY_RESULT_FILE;
      writeFileSync(resultFile, JSON.stringify({ status: 'succeeded', output: { echo: input } }));
      `,
      { FACTORY_INPUT: 'hello-from-test' }
    );
    assert.equal(out.status, 0, out.stderr);
    const result = calls.find((c) => c.path === '/api/v1/runs/run-9/result');
    assert.ok(result, 'result should have been automatically posted by shim');
    assert.deepEqual(result.body, { status: 'succeeded', output: { echo: 'hello-from-test' } });
  });

  it('RT9 a job’s memory is opened with access the factory limited to it, never with the container’s own identity', async () => {
    const s3 = await fakeStore('s3');
    let answer: { status: number; body: unknown } = { status: 200, body: { prefix: '.teams/cody/a', access: { kind: 'aws', accessKeyId: 'AK', secretAccessKey: 'sk', sessionToken: 'st', expiresAt: new Date(Date.now() + 3_600_000).toISOString() } } };
    const asked: string[] = [];
    const results: any[] = [];
    const f = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        if (req.url?.endsWith('/memory-access')) {
          asked.push(String(req.headers.authorization));
          return void res.writeHead(answer.status).end(JSON.stringify(answer.body));
        }
        if (req.url?.endsWith('/result')) results.push(JSON.parse(b));
        res.writeHead(200).end('{}');
      });
    });
    await new Promise<void>((r) => f.listen(0, '127.0.0.1', r));
    const env = { AWS_ENDPOINT_URL_S3: s3.env.AWS_ENDPOINT_URL_S3!, AWS_REGION: 'us-west-2', AWS_ACCESS_KEY_ID: 'OWN', AWS_SECRET_ACCESS_KEY: 'own', MEMORY_STORE_URI: 's3://bucket', MEMORY_STORE_DIR: '', MEMORY_PREFIX: '.teams/cody/a', FACTORY_MEMORY_ACCESS: 'run', FACTORY_MIND_PULL_BACKOFF_SECONDS: '0.01', FACTORY_URL: `http://127.0.0.1:${(f.address() as { port: number }).port}` };
    const work = `import { writeFileSync } from 'node:fs'; writeFileSync(process.env.MEMORY_DIR + '/new.md', 'x');`;
    const good = await run(work, env);
    assert.equal(good.out.status, 0, good.out.stderr);
    assert.deepEqual(asked, ['Bearer run-token-9'], 'asked once, with the run token');
    assert.ok([...s3.objects.keys()].length > 0 && [...s3.objects.keys()].every((k) => k.startsWith('.teams/cody/a/')), [...s3.objects.keys()].join());
    answer = { status: 403, body: {} };
    s3.objects.clear();
    const refused = await run(work, env);
    assert.equal(refused.out.status, 1);
    assert.deepEqual(results.at(-1), { status: 'failed', error: 'mind_unavailable' });
    assert.equal(s3.objects.size, 0);
    f.close();
    await s3.close();
  });

  it('RT6 a stalled last save is bounded, heartbeats continue, and the result still lands (#339)', async () => {
    calls.length = 0;
    const s3 = await fakeStore('s3');
    s3.hook = (m) => (m === 'PUT' ? 'hang' : undefined);
    const started = Date.now();
    const { out } = await run(
      `
      import { writeFileSync } from 'node:fs';
      writeFileSync(process.env.MEMORY_DIR + '/new.md', 'x');
      writeFileSync(process.env.FACTORY_RESULT_FILE, JSON.stringify({ status: 'succeeded', output: { reply: 'pong' } }));
      `,
      { ...s3.env, MEMORY_STORE_URI: 's3://bucket/minds', MEMORY_STORE_DIR: '', FACTORY_FINAL_SYNC_SECONDS: '1' }
    );
    await s3.close();
    assert.equal(out.status, 0, out.stderr);
    assert.ok(Date.now() - started < 15_000, 'the save must not hold the shim for its full duration');
    assert.match(out.stderr, /timed out|aborted/);
    assert.match(out.stderr, /final mind save failed/);
    assert.equal(calls.filter((c) => c.body?.mindSaveFailed === true).length, 1, 'and the factory is told');
    const resultAt = calls.findIndex((c) => c.path === '/api/v1/runs/run-9/result');
    assert.ok(resultAt >= 0, 'result posted');
    assert.deepEqual(calls[resultAt].body, { status: 'succeeded', output: { reply: 'pong' } });
    assert.ok(calls.slice(0, resultAt).filter((c) => c.path.endsWith('/heartbeat')).length >= 5, 'heartbeats kept flowing during the save');
  });

  it('RT6 heartbeats continue during slow saves while the agent works', async () => {
    const s3 = await fakeStore('s3');
    const beats: number[] = [];
    const f = http.createServer((req, res) => {
      if (req.url?.endsWith('/heartbeat')) beats.push(Date.now());
      req.resume().on('end', () => res.end('{}'));
    });
    await new Promise<void>((r) => f.listen(0, '127.0.0.1', r));
    s3.hook = (m) => (m === 'PUT' ? 'hang' : undefined);
    await run(`import { writeFileSync } from 'node:fs'; writeFileSync(process.env.MEMORY_DIR + '/new.md', 'x'); await new Promise((r) => setTimeout(r, 3500));`, {
      ...s3.env, MEMORY_STORE_URI: 's3://bucket', FACTORY_URL: `http://127.0.0.1:${(f.address() as { port: number }).port}`, FACTORY_MIND_SAVE_LIMIT_SECONDS: '20', FACTORY_FINAL_SYNC_SECONDS: '0.5',
    });
    await s3.close();
    f.close();
    assert.ok(s3.log.some((l) => l.startsWith('PUT')), 'a save was under way');
    const gaps = beats.slice(1).map((b, i) => b - beats[i]);
    assert.ok(Math.max(...gaps) < 600, `longest gap ${Math.max(...gaps)}ms`);
  });

  it('retries POST /result once on transient 503 or socket reset so slow finishRun handoffs succeed (#345)', async () => {
    let resultAttempts = 0;
    const flakyServer = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        if (req.url === '/api/v1/runs/run-9/result') {
          resultAttempts++;
          if (resultAttempts === 1) {
            res.writeHead(503, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'busy' }));
            return;
          }
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise<void>((r) => flakyServer.listen(0, '127.0.0.1', r));
    const addr = flakyServer.address();
    const flakyPort = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      const { out } = await run(
        `
        import { writeFileSync } from 'node:fs';
        writeFileSync(process.env.FACTORY_RESULT_FILE, JSON.stringify({ status: 'succeeded', output: { silent: true } }));
        `,
        { FACTORY_URL: `http://127.0.0.1:${flakyPort}` },
      );
      assert.equal(out.status, 0, out.stderr);
      assert.equal(resultAttempts, 2, 'shim retried POST /result after transient 503');
      assert.equal(out.stderr.includes('result was not accepted'), false, out.stderr);
    } finally {
      await new Promise<void>((r) => flakyServer.close(() => r()));
    }
  });

  /** A worker that adds one row to its notebook and says it ran. */
  const addRow = `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.env.MEMORY_DIR + '/agent_state.db');
    db.exec('create table if not exists t(x); insert into t values (1)');
    db.close();
    await new Promise((r) => setTimeout(r, 200));
    console.error('worker ran');
  `;
  type S3 = Awaited<ReturnType<typeof fakeStore>>;
  const onS3 = (s3: S3) => ({ ...s3.env, MEMORY_STORE_URI: s3.uri, FACTORY_MIND_PULL_BACKOFF_SECONDS: '0.01' });
  /** The notebook of agent-x as an earlier image left it, with n rows. */
  function seed(s3: S3, n: number) {
    const at = join(mkdtempSync(join(tmpdir(), 'seed-')), 'agent_state.db');
    const db = new DatabaseSync(at);
    db.exec('create table t(x)');
    for (let i = 0; i < n; i++) db.exec(`insert into t values (${i})`);
    db.close();
    s3.objects.set('agent-x/agent_state.db', { body: readFileSync(at), generation: 1 });
  }
  /** What the next wake would find. */
  async function rowsIn(store: { root: string; uri?: string }, prefix = 'agent-x', env: Record<string, string> = {}): Promise<number> {
    const dir = mkdtempSync(join(tmpdir(), 'rows-'));
    await openMind(store, prefix, dir, { objects: openObjects(store, prefix, env) });
    if (!existsSync(join(dir, 'agent_state.db'))) return 0;
    const db = new DatabaseSync(join(dir, 'agent_state.db'));
    try {
      return (db.prepare('select count(*) n from t').get() as { n: number }).n;
    } finally {
      db.close();
    }
  }
  const inS3 = (s3: S3) => rowsIn({ root: '', uri: s3.uri }, 'agent-x', s3.env);

  it('AM3 a notebook that cannot be read ends the run as mind_unavailable: no worker, nothing written', async () => {
    calls.length = 0;
    const s3 = await fakeStore('s3');
    seed(s3, 50);
    s3.hook = (m) => (m === 'GET' ? 403 : undefined);
    const { out } = await run(addRow, onS3(s3));
    assert.notEqual(out.status, 0);
    assert.equal(out.stderr.includes('worker ran'), false);
    assert.equal(s3.log.filter((l) => l.startsWith('GET')).length, 4, 'one read and three retries');
    assert.equal(s3.log.some((l) => /^(PUT|DELETE)/.test(l)), false, 'never a write');
    s3.hook = () => undefined;
    assert.equal(await inS3(s3), 50);
    await s3.close();
    assert.deepEqual(calls.map((c) => [c.path, c.body]), [['/api/v1/runs/run-9/result', { status: 'failed', error: 'mind_unavailable' }]]);
  });

  it('AM3 a read that fails once and then succeeds wakes with every row', async () => {
    const s3 = await fakeStore('s3');
    seed(s3, 50);
    let failures = 1;
    s3.hook = (m) => (m === 'GET' && failures-- > 0 ? 403 : undefined);
    const { out } = await run(addRow, onS3(s3));
    assert.equal(out.status, 0, out.stderr);
    assert.equal(await inS3(s3), 51);
    await s3.close();
  });

  it('AM3 a first wake, with nothing in the store yet, starts and saves (S3 and local folder)', async () => {
    const s3 = await fakeStore('s3');
    const first = await run(addRow, onS3(s3));
    assert.equal(first.out.status, 0, first.out.stderr);
    assert.equal(await inS3(s3), 1);
    await s3.close();
    const local = await run(addRow, { MEMORY_PREFIX: 'brand-new' });
    assert.equal(local.out.status, 0, local.out.stderr);
    assert.equal(await rowsIn({ root: local.store }, 'brand-new'), 1);
  });

  it('AM3 an activation check, or a helper, neither reads nor writes the store, whatever the store would answer', async () => {
    const s3 = await fakeStore('s3');
    seed(s3, 50);
    s3.hook = () => 403;
    // FACTORY_MEMORY=false is what the Property Manager starts a check with; its folder exists and is empty.
    const { out } = await run(addRow, { ...onS3(s3), FACTORY_MEMORY: 'false' });
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(s3.log, []);
    assert.equal(out.stderr.includes('mind save'), false, out.stderr);
    s3.hook = () => undefined;
    assert.equal(await inS3(s3), 50);
    await s3.close();
  });

  it('AM6 a container killed 5 seconds after a turn was written loses nothing', async () => {
    const s3 = await fakeStore('s3');
    seed(s3, 50);
    const root = mkdtempSync(join(tmpdir(), 'shim-kill-'));
    writeFileSync(join(root, 'worker.mjs'), `
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(process.env.MEMORY_DIR + '/agent_state.db');
      db.exec('pragma journal_mode = wal');
      await new Promise((r) => setTimeout(r, 1500));
      db.exec('insert into t values (1)');
      console.log('replied');
      setInterval(() => {}, 1000);
    `);
    const child = spawn(process.execPath, ['--import', 'tsx', shim, '--', process.execPath, join(root, 'worker.mjs')], {
      env: { PATH: process.env.PATH, MEMORY_DIR: join(root, 'mind'), MEMORY_PREFIX: 'agent-x', ...onS3(s3) },
      stdio: ['ignore', 'pipe', 'inherit'],
      detached: true,
    });
    await new Promise((r) => child.stdout.once('data', r));
    await new Promise((r) => setTimeout(r, 5000));
    process.kill(-child.pid!, 'SIGKILL');
    assert.equal(await inS3(s3), 51);
    await s3.close();
  });

  it('AM6 a run that lost to another says so to the factory, and the other memory stays', async () => {
    calls.length = 0;
    const s3 = await fakeStore('s3');
    seed(s3, 50);
    const other = mkdtempSync(join(tmpdir(), 'other-'));
    const mind = await openMind({ root: '', uri: s3.uri }, 'agent-x', other, { runId: 'other', objects: openObjects({ root: '', uri: s3.uri }, 'agent-x', s3.env) });
    let done = false;
    s3.hook = (m, k) => void (m === 'GET' && k.endsWith('agent_state.db') && !done && (done = true) && setTimeout(async () => {
      const db = new DatabaseSync(join(other, 'agent_state.db'));
      db.exec('insert into t values (1), (2), (3)');
      db.close();
      await mind.save();
    }, 50));
    const { out } = await run(addRow.replace('200', '1500'), onS3(s3));
    assert.equal(out.status, 0, out.stderr);
    assert.equal(await inS3(s3), 53);
    assert.equal([...s3.objects.keys()].filter((k) => k.includes('/conflicts/')).length, 1);
    assert.equal(calls.filter((c) => c.body?.mindConflict === true).length, 1, 'told once');
    await s3.close();
  });

  it('refuses to start without MEMORY_DIR', () => {

    const out = spawnSync(process.execPath, ['--import', 'tsx', shim, '--', 'true'], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
    assert.equal(out.status, 2);
    assert.equal(existsSync('/nonexistent'), false);
  });
});

describe('RT6 saves run one at a time', () => {
  it('RT6 a save that is still running is never joined by a second one, and a failed one is tried again', async () => {
    let running = 0;
    let most = 0;
    let saves = 0;
    const mind = {
      conflict: undefined,
      async save() {
        most = Math.max(most, ++running);
        saves++;
        await new Promise((r) => setTimeout(r, 1200));
        running--;
        if (saves === 1) throw new Error('store is away');
        return 'saved' as const;
      },
    };
    const saver = new Saver(mind, () => undefined);
    saver.start();
    await new Promise((r) => setTimeout(r, 4700));
    assert.equal(await saver.finish(), true);
    assert.equal(most, 1);
    assert.ok(saves >= 2, `saves ${saves}`);
  });
});

describe('RT3 the shim rides through a control-plane restart', () => {
  /** A factory that can go away. `onResult` answers each result. */
  async function factory(onResult: (n: number) => number | 'cut', input?: (n: number) => number) {
    const seen: Array<{ path: string; at: number; body: any; key?: string }> = [];
    const count = (end: string) => seen.filter((c) => c.path.endsWith(end)).length;
    const server = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        seen.push({ path: req.url ?? '', at: Date.now(), body: b ? JSON.parse(b) : null, key: req.headers['idempotency-key'] as string | undefined });
        let status: number | 'cut' = 200;
        if (req.url?.endsWith('/result')) status = onResult(count('/result'));
        if (req.url?.endsWith('/input') && input) status = input(count('/input'));
        if (status === 'cut') return void req.socket.destroy();
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(req.url?.endsWith('/input') ? { input: { message: 'hello' } } : {}));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return { seen, count, url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => server.close() };
  }

  function start(url: string, workerCode: string, env: Record<string, string> = {}) {
    const root = mkdtempSync(join(tmpdir(), 'shim-rt3-'));
    writeFileSync(join(root, 'worker.mjs'), workerCode);
    const child = spawn(process.execPath, ['--import', 'tsx', shim, '--', process.execPath, join(root, 'worker.mjs')], {
      env: { PATH: process.env.PATH, MEMORY_DIR: join(root, 'mind'), FACTORY_URL: url, FACTORY_RUN_ID: 'r', FACTORY_RUN_TOKEN: 't', FACTORY_HEARTBEAT_SECONDS: '0.1', FACTORY_RESULT_FILE: join(root, 'result.json'), ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (c) => (stderr += c));
    return { child, done: new Promise<{ code: number | null; stderr: string }>((r) => child.on('exit', (code) => r({ code, stderr }))) };
  }
  const report = `import { writeFileSync } from 'node:fs'; writeFileSync(process.env.FACTORY_RESULT_FILE, JSON.stringify({ status: 'succeeded', output: 'kept' }));`;

  it('RT3 a finished result is delivered once the factory answers, with heartbeats all the while', async () => {
    const f = await factory((n) => (n === 1 ? 'cut' : n < 5 ? 501 + (n - 1) : 200));
    const { code, stderr } = await start(f.url, report).done;
    f.close();
    assert.equal(code, 0, stderr);
    const results = f.seen.filter((c) => c.path.endsWith('/result'));
    assert.equal(results.length, 5);
    assert.ok(results.every((r) => r.body.output === 'kept'));
    assert.ok(results[0].key && results.every((r) => r.key === results[0].key), 'every try carries the same key');
    assert.doesNotMatch(stderr, /not accepted/);
    const beats = f.seen.filter((c) => c.path.endsWith('/heartbeat') && c.at > results[0].at && c.at < results[4].at);
    assert.ok(beats.length >= 3, `beats while waiting: ${beats.length}`);
  });

  it('RT3 a try that arrived although its answer was lost counts as delivered', async () => {
    const f = await factory((n) => (n === 1 ? 'cut' : 401));
    const { stderr } = await start(f.url, report).done;
    f.close();
    assert.equal(f.count('/result'), 2);
    assert.doesNotMatch(stderr, /not accepted/);
  });

  it('RT3 a result the factory refuses is not sent again', async () => {
    const f = await factory(() => 401);
    const { stderr } = await start(f.url, report).done;
    f.close();
    assert.equal(f.count('/result'), 1);
    assert.match(stderr, /not accepted: 401/);
  });

  it('RT3 the worker starts with its input even if the factory was away when it was asked', async () => {
    const f = await factory(() => 200, (n) => (n < 3 ? 503 : 200));
    const { code, stderr } = await start(f.url, `process.exit(JSON.parse(process.env.FACTORY_INPUT).message === 'hello' ? 0 : 9)`).done;
    f.close();
    assert.equal(code, 0, stderr);
  });

  it('RT3 a task told to stop does not wait for the factory, and one that waits gives up at the limit', async () => {
    const f = await factory(() => 503);
    const limited = await start(f.url, report, { FACTORY_RETRY_SECONDS: '0.5' }).done;
    assert.match(limited.stderr, /not accepted: 503/);
    const before = f.count('/result');
    const run = start(f.url, report);
    while (f.count('/result') < before + 3) await new Promise((r) => setTimeout(r, 20));
    const t0 = Date.now();
    run.child.kill('SIGTERM');
    await run.done;
    f.close();
    assert.ok(Date.now() - t0 < 2000);
  });
});
