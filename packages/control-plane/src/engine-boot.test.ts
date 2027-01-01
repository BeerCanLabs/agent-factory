// The control plane started as a process, as a deployment does: where its state goes, and what survives a restart.
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FileLedger } from '@beercanlabs/factory-ledger';
import { FileMailboxStore } from '@beercanlabs/factory-property-manager';

const ENTRY = fileURLToPath(new URL('./index.ts', import.meta.url));
const AGENTS = fileURLToPath(new URL('../test-fixtures/agents', import.meta.url));
const TOKEN = randomUUID();

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });

type Booted = {
  child: ChildProcess;
  port: number;
  log: () => string;
  /** Resolves true once it listens, false when it exits first. */
  listening: Promise<boolean>;
  exited: Promise<number | null>;
  get: (path: string) => Promise<{ status: number; body: any }>;
  send: (method: string, path: string, body: unknown) => Promise<{ status: number; body: any }>;
  stop: (signal?: NodeJS.Signals) => Promise<number | null>;
};

/** Start the real composition root with nothing of this process's environment but PATH and HOME. */
async function boot(dir: string, env: Record<string, string> = {}): Promise<Booted> {
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', 'tsx', ENTRY], {
    cwd: join(ENTRY, '..', '..'),
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', PORT: String(port), FACTORY_TOKEN: TOKEN, FACTORY_SPAWN_WORKERS: '0', AGENTS_ROOT: AGENTS,
      FACTORY_LEDGER_PATH: join(dir, 'ledger.jsonl'), MEMORY_STORE_DIR: join(dir, 'mind'), MEMORY_EPHEMERAL_DIR: join(dir, 'ephemeral'), ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout!.on('data', (d) => (out += d));
  child.stderr!.on('data', (d) => (out += d));
  const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
  const listening = new Promise<boolean>((resolve) => {
    const timer = setInterval(() => out.includes('] listening on :') && (clearInterval(timer), resolve(true)), 25);
    void exited.then(() => (clearInterval(timer), resolve(false)));
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try { parsed = JSON.parse(text); } catch {}
    return { status: res.status, body: parsed as any };
  };
  return {
    child, port, log: () => out, listening, exited,
    get: (p) => call('GET', p),
    send: (m, p, b) => call(m, p, b),
    stop: async (signal = 'SIGTERM') => (child.kill(signal), exited),
  };
}

/** Waits for what a process does rather than for a time: a busy machine is slow, not wrong. */
async function until(done: () => boolean, log: () => string, ms = 30_000) {
  for (const end = Date.now() + ms; !done(); await sleep(50)) if (Date.now() > end) throw new Error(`timed out waiting; the log: ${log()}`);
}

const tempDir = () => mkdtempSync(join(tmpdir(), 'engine-boot-'));

describe('R1 the state directory of a running control plane', () => {
  it('FACTORY_DATA_DIR unset keeps every path beside the ledger; set, only the ledger stays there', async () => {
    const root = tempDir();
    try {
      const [plain, split, data] = ['plain', 'split', 'data'].map((n) => (mkdirSync(join(root, n)), join(root, n)));
      const a = await boot(plain);
      const b = await boot(split, { FACTORY_DATA_DIR: data, FACTORY_SKILL_PACKAGES_DIR: join(data, 'skill-packages') }); // skills.ts reads the ledger path itself
      assert.equal(await a.listening, true, a.log());
      assert.equal(await b.listening, true, b.log());
      assert.equal(await a.stop(), 0);
      assert.equal(await b.stop(), 0);
      const ledgerOnly = (n: string) => n.startsWith('ledger') || n === 'mind' || n === 'ephemeral';
      const state = readdirSync(plain).filter((n) => !ledgerOnly(n)).sort();
      assert.ok(['approvals', 'identity-links', 'policies', 'registry', 'runs'].every((n) => state.includes(n)), state.join());
      assert.deepEqual(readdirSync(data).sort(), state, 'the same files, in the other directory');
      assert.deepEqual(readdirSync(split).filter((n) => !ledgerOnly(n)), [], 'nothing but the ledger beside the ledger');
      assert.ok(existsSync(join(split, 'ledger.jsonl')));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('R2 a start over damaged state files', () => {
  it('R2 the factory starts, keeps every damaged file, reports each one and refuses changes to it; the ledger still verifies', async () => {
    const root = tempDir();
    try {
      const a = await boot(root, { FACTORY_DATA_DIR: join(root, 'data') });
      assert.equal(await a.listening, true, a.log());
      assert.equal((await a.send('PUT', '/api/v1/agents/echo-agent/policy', { hosts: ['example.com'] })).status, 200);
      await a.stop();
      const data = join(root, 'data');
      const written = (readdirSync(data, { recursive: true }) as string[]).filter((f) => f.endsWith('.json'));
      // And the files a longer life writes, for every store the start opens.
      const named = [
        'channels/channels.json', 'console-dms.json', 'fleet-state.json', 'models/access.json', 'models/catalog.json', 'budgets.json', 'schedules.json', 'tour-seen.json',
        'privacy-settings.json', 'spend-accounts.json', 'helper-wakes.json', 'registry/subagents/scout.json', 'approvals/x.json', 'identity-links/slack_U1.json',
        'groups/team.json', 'addons/cache.json', 'mailboxes/x.json', 'systems/x.json', 'runs/r1.json',
        ...['principals', 'grants', 'keys', 'speak-as', 'idp-config', 'setup', 'mcp-oauth', 'sessions', 'revocations'].flatMap((d) => [`auth/${d}/1.json`, `auth/${d}/current.json`]),
      ];
      const files = [...new Set([...written, ...named])].map((f) => join(data, f));
      for (const f of files) (mkdirSync(join(f, '..'), { recursive: true }), rmSync(`${f}.prev`, { force: true }), writeFileSync(f, '{ damaged'));

      // Who may do what cannot be read, so nobody may do anything: started, and closed.
      const shut = await boot(root, { FACTORY_DATA_DIR: data });
      assert.equal(await shut.listening, true, shut.log());
      const refused = await shut.get('/api/v1/agents');
      assert.ok([401, 403, 503].includes(refused.status), `${refused.status} ${JSON.stringify(refused.body)}`);
      await shut.stop();
      for (const f of files) assert.equal(readFileSync(f, 'utf8'), '{ damaged', `${f} is kept`);

      // With the access files repaired, every other damaged record refuses only its own changes.
      rmSync(join(data, 'auth'), { recursive: true });
      const b = await boot(root, { FACTORY_DATA_DIR: data });
      assert.equal(await b.listening, true, b.log());
      for (const f of files.filter((x) => !x.startsWith(join(data, 'auth')))) assert.equal(readFileSync(f, 'utf8'), '{ damaged', `${f} is kept`);
      assert.match(b.log(), /policies\/echo-agent\.json cannot be read/);
      assert.equal((await b.get('/api/v1/ledger/verify')).body.ok, true);
      const put = await b.send('PUT', '/api/v1/agents/echo-agent/policy', { hosts: ['example.com'] });
      assert.equal(put.status, 503, JSON.stringify(put.body));
      assert.equal(put.body.error, 'state_file_damaged');
      assert.equal(b.log().includes('{ damaged'), false, 'the log names the file, never its content');
      await b.stop();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('LG3 limits survive a ledger recovery at start', () => {
  const llm = (l: FileLedger, usd: number) => l.append({ timestamp: new Date().toISOString(), agentId: 'echo-agent', type: 'llm', model: 'm', costUsd: usd });
  const budget = (dir: string) => (mkdirSync(join(dir, 'policies'), { recursive: true }), writeFileSync(join(dir, 'policies', 'echo-agent.json'), JSON.stringify({ budgetUsd: { perDay: 10, perMonth: 10 } })));
  const rows = (dir: string) => readFileSync(join(dir, 'ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>);
  const echo = async (b: Booted) => ((await b.get('/api/v1/agents')).body as Array<Record<string, any>>).find((a) => a.id === 'echo-agent')!;

  it('damage at 90% of budget: spend is still 90% on this start and the next, and the recovery row says so', async () => {
    const dir = tempDir();
    try {
      const l = new FileLedger(join(dir, 'ledger.jsonl'));
      for (let i = 0; i < 9; i++) llm(l, 1);
      appendFileSync(join(dir, 'ledger.jsonl'), '{"torn":');
      budget(dir);
      for (const start of [1, 2]) {
        const b = await boot(dir);
        assert.equal(await b.listening, true, b.log());
        const spend = (await b.get('/api/v1/spend')).body;
        assert.equal(spend.agents['echo-agent'].month.usd, 9, `start ${start}`);
        assert.notEqual((await echo(b)).state, 'PAUSED');
        await b.stop();
      }
      const first = rows(dir)[0];
      assert.equal(first.action, 'LEDGER_RECOVERY');
      assert.deepEqual(first.carried.agents, { 'echo-agent': { dayUsd: 9, monthUsd: 9 } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an archive that cannot be verified: the agent with a budget starts paused with the reason, and stays resumed once resumed', async () => {
    const dir = tempDir();
    try {
      const l = new FileLedger(join(dir, 'ledger.jsonl'));
      llm(l, 1);
      writeFileSync(join(dir, 'ledger.jsonl'), 'not a row\nnor this\n');
      budget(dir);
      let b = await boot(dir);
      assert.equal(await b.listening, true, b.log());
      const agent = await echo(b);
      assert.equal(agent.state, 'PAUSED');
      assert.equal(agent.pausedBy, 'recovery');
      assert.equal((await b.send('POST', '/api/v1/agents/echo-agent/resume', {})).status, 200);
      await b.stop();
      b = await boot(dir);
      assert.equal(await b.listening, true, b.log());
      assert.notEqual((await echo(b)).state, 'PAUSED');
      await b.stop();
      assert.equal(rows(dir).filter((r) => r.action === 'LIMITS_NOT_RESTORED').length, 1);
      assert.equal(rows(dir).find((r) => r.action === 'LIMITS_NOT_RESTORED')!.reason, 'spend_not_verified');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** Just enough of the Cloud Storage JSON API for the lease and the checkpoints: generations and their preconditions. */
async function fakeStorage() {
  const objects = new Map<string, { body: string; generation: number; updated: string }>();
  let generation = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://storage');
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const reply = (status: number, body: unknown = {}) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      if (req.method === 'POST') {
        const key = `${u.pathname.split('/')[5]}/${u.searchParams.get('name')}`;
        const want = u.searchParams.get('ifGenerationMatch');
        if (want !== null && Number(want) !== (objects.get(key)?.generation ?? 0)) return reply(412);
        objects.set(key, { body: Buffer.concat(chunks).toString(), generation: ++generation, updated: new Date().toISOString() });
        return reply(200, { generation: String(generation) });
      }
      const [, , , , bucket, , name] = u.pathname.split('/');
      if (!name) {
        const prefix = `${bucket}/${u.searchParams.get('prefix') ?? ''}`;
        return reply(200, { items: [...objects.keys()].filter((k) => k.startsWith(prefix)).map((k) => ({ name: k.slice(bucket.length + 1) })) });
      }
      const o = objects.get(`${bucket}/${decodeURIComponent(name)}`);
      if (!o) return reply(404);
      if (u.searchParams.get('alt') === 'media') return res.end(o.body);
      return reply(200, { generation: String(o.generation), updated: o.updated });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`, objects, close: () => (server.closeAllConnections(), server.close()) };
}

describe('LG1 two instances that share no disk', () => {
  const leaseEnv = (gcs: string, data: string, release: string) => ({
    GCS_API_ENDPOINT: gcs, GOOGLE_OAUTH_ACCESS_TOKEN: randomUUID(), FACTORY_DATA_DIR: data, K_REVISION: release, FACTORY_LEDGER_LEASE_TTL_MS: '3000',
    FACTORY_LEDGER_WORM_URI: 'gcs://worm/ledger', FACTORY_LEDGER_LEASE_URI: 'gcs://state/control/ledger.lease',
  });

  it('the old one ships its last rows and hands over; the new one continues the same chain; the old release waits if started again', async () => {
    const root = tempDir();
    const gcs = await fakeStorage();
    const running: Booted[] = [];
    const start = async (name: string, release: string) => {
      mkdirSync(join(root, name));
      const b = await boot(join(root, name), leaseEnv(gcs.url, join(root, 'data'), release));
      running.push(b);
      return b;
    };
    const chain = (name: string) => readFileSync(join(root, name, 'ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { seq: number; hash: string; action?: string });
    try {
      const a = await start('a', 'r1');
      assert.equal(await a.listening, true, a.log());
      assert.equal((await a.send('POST', '/api/v1/agents/echo-agent/pause', {})).status, 200);
      const b = await start('b', 'r2');
      assert.equal(await b.listening, true, b.log());
      const [old, now] = [chain('a'), chain('b')];
      assert.ok(old.some((r) => r.action === 'PAUSE'), 'a row no checkpoint had shipped yet');
      assert.deepEqual(now.slice(0, old.length).map((r) => r.hash), old.map((r) => r.hash), 'every row of the old instance is in the new one\'s chain');
      assert.equal((await b.get('/api/v1/ledger/verify')).body.ok, true);
      await assert.rejects(a.get('/healthz'), 'the old instance takes no more requests');
      assert.equal(a.child.exitCode, null, 'and stays, so the platform does not start its release again');
      const size = chain('a').length;

      const again = await start('c', 'r1');
      await until(() => again.log().includes('this release handed over already'), again.log);
      await sleep(2000);
      assert.equal((await b.get('/api/v1/ledger/verify')).body.ok, true, 'the successor still serves');
      assert.equal(chain('a').length, size, 'the old instance wrote nothing more');
      assert.equal(await a.stop(), null, 'it still ends when told to');
      await b.stop();
      assert.equal(await again.listening, true, 'it takes the lease once it is free');
    } finally {
      for (const p of running) p.child.kill('SIGKILL');
      gcs.close();
      await sleep(700);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a holder whose lease was taken stops, and ships nothing', async () => {
    const root = tempDir();
    const gcs = await fakeStorage();
    try {
      mkdirSync(join(root, 'a'));
      const a = await boot(join(root, 'a'), leaseEnv(gcs.url, join(root, 'data'), 'r1'));
      assert.equal(await a.listening, true, a.log());
      const shipped = () => [...gcs.objects.keys()].filter((k) => k.startsWith('worm/')).length;
      const before = shipped();
      gcs.objects.set('state/control/ledger.lease', { body: '{"holder":"other"}', generation: 999, updated: new Date().toISOString() });
      assert.equal(await a.exited, 4);
      assert.equal(shipped(), before);
    } finally {
      gcs.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('R3 schedules across a restart', () => {
  it('a due minute missed while stopped is caught up once and ledgered; an old one is ledgered only', async () => {
    const dir = tempDir();
    try {
      const base = Math.floor(Date.now() / 60_000) * 60_000; // once: the clock may pass a minute while this runs
      const ago = (m: number) => new Date(base - m * 60_000);
      const cron = (d: Date) => `${d.getUTCMinutes()} ${d.getUTCHours()} * * *`;
      const s = (id: string, due: Date) => ({ id, agentId: 'echo-agent', name: id, cron: cron(due), timezone: 'UTC', prompt: 'private words', enabled: true, createdAt: '2026-01-01T00:00:00.000Z' });
      writeFileSync(join(dir, 'schedules.json'), JSON.stringify([s('recent', ago(5)), s('old', ago(60))]));
      writeFileSync(join(dir, 'timekeeper.json'), JSON.stringify({ minute: ago(90).toISOString() }));
      for (const start of [1, 2]) {
        const b = await boot(dir);
        assert.equal(await b.listening, true, b.log());
        await until(() => existsSync(join(dir, 'timekeeper.json')) && Date.parse((JSON.parse(readFileSync(join(dir, 'timekeeper.json'), 'utf8')) as { minute: string }).minute) > ago(2).getTime(), b.log);
        await sleep(300);
        await b.stop();
        const text = readFileSync(join(dir, 'ledger.jsonl'), 'utf8');
        const rows = text.trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>).filter((r) => r.agentId === 'echo-agent' && /^SCHEDULE_(CAUGHT_UP|MISSED)$/.test(r.action));
        assert.deepEqual(rows.map((r) => [r.action, r.requestId, r.agentId, r.dueCount]).sort(), [
          ['SCHEDULE_CAUGHT_UP', `recent@${ago(5).toISOString()}`, 'echo-agent', 1],
          ['SCHEDULE_MISSED', `old@${ago(60).toISOString()}`, 'echo-agent', 1],
        ].map((r) => (start === 1 ? r : [r[0], rows.find((x) => x.action === r[0])!.requestId, r[2], r[3]])), `start ${start}`);
        assert.ok(!text.includes('private words'));
      }
      const runs = readdirSync(join(dir, 'runs')).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(readFileSync(join(dir, 'runs', n), 'utf8')) as Record<string, any>);
      assert.equal(runs.filter((r) => r.agentId === 'echo-agent').length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('LG2 segments sealed while the control plane runs', () => {
  it('seals at the row limit, checkpoints each segment under its own prefix, and the next start agrees', async () => {
    const dir = tempDir();
    try {
      const env = { FACTORY_LEDGER_SEGMENT_ROWS: '30', FACTORY_LEDGER_CHECKPOINT_SECONDS: '1', FACTORY_LEDGER_WORM_URI: `file://${join(dir, 'worm')}`, FACTORY_CRON: '0' };
      const l = new FileLedger(join(dir, 'ledger.jsonl'));
      for (let i = 0; i < 10; i++) l.append({ timestamp: new Date().toISOString(), agentId: 'echo-agent', type: 'llm', costUsd: 0.5 });
      const b = await boot(dir, env);
      assert.equal(await b.listening, true, b.log());
      // E3 (GAP-520): a row sent again counts once although the segment it is in was sealed, and after a restart.
      const row = { agentId: 'echo-agent', type: 'action', action: 'NOTE', eventId: 'before-the-seal' };
      assert.equal((await b.send('POST', '/api/v1/ledger', row)).status, 201);
      for (let i = 0; i < 20; i++) await b.send('POST', `/api/v1/agents/echo-agent/${i % 2 ? 'resume' : 'pause'}`, {});
      await until(() => b.log().includes('sealed as'), b.log);
      assert.match(b.log(), /ledger segment 1 sealed as ledger\.segment-1\.archived\.jsonl; recording continues in segment 2/);
      assert.equal((await b.get('/api/v1/spend')).body.agents['echo-agent'].month.usd, 5);
      assert.equal((await b.send('POST', '/api/v1/ledger', row)).status, 200);
      const verified = (await b.get('/api/v1/ledger/verify')).body;
      assert.equal(verified.ok, true);
      assert.deepEqual(verified.segments.map((s: { segment: number }) => s.segment), [1, 2], 'LG2: every segment is checked');
      await b.stop();
      assert.ok(readdirSync(join(dir, 'worm', 'segment-2')).length > 0);
      assert.ok(readdirSync(join(dir, 'worm')).some((n) => n.startsWith('merged-')));
      const again = await boot(dir, env);
      assert.equal(await again.listening, true, again.log());
      assert.equal((await again.get('/api/v1/spend')).body.agents['echo-agent'].month.usd, 5);
      assert.equal((await again.send('POST', '/api/v1/ledger', row)).status, 200);
      const rows = (await again.get('/api/v1/ledger')).body as Array<{ seq: number }>;
      assert.deepEqual(rows.map((r) => r.seq), rows.map((_, i) => i + 1), 'one chain, every row once');
      await sleep(5500);
      assert.doesNotMatch(again.log(), /does not verify/);
      await again.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('settings read at start', () => {
  it('keeps the cache prices in FACTORY_MODEL_CATALOG', async () => {
    const dir = tempDir();
    try {
      const price = { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75 };
      const b = await boot(dir, { FACTORY_MODEL_CATALOG: JSON.stringify({ m1: { provider: 'anthropic', id: 'm1', price }, m2: { provider: 'anthropic', id: 'm2', price: { inputPerMTok: 1, outputPerMTok: 2, cacheReadPerMTok: -1 } } }) });
      assert.equal(await b.listening, true, b.log());
      await b.stop();
      const { models } = JSON.parse(readFileSync(join(dir, 'models', 'catalog.json'), 'utf8')) as { models: Record<string, { price: unknown }> };
      assert.deepEqual(models.m1.price, price);
      assert.deepEqual(models.m2.price, { inputPerMTok: 1, outputPerMTok: 2 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a default policy it refuses stops the start, naming the setting and the value', async () => {
    const dir = tempDir();
    try {
      for (const [value, says] of [['{"hosts":"example.com"}', /FACTORY_DEFAULT_POLICY is refused: hosts .*\(hosts is "example\.com"\)/], ['{', /FACTORY_DEFAULT_POLICY is not JSON/]] as const) {
        const b = await boot(dir, { FACTORY_DEFAULT_POLICY: value });
        assert.equal(await b.listening, false);
        assert.match(b.log(), says);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('AM7 unread messages across a restart', () => {
  it('a message kept from before the restart wakes its agent, once', async () => {
    const dir = tempDir();
    try {
      new FileMailboxStore(join(dir, 'mailboxes')).save({ agentId: 'echo-agent', messages: [{ id: 'm1', timestamp: new Date().toISOString(), payload: { content: 'kept' } }], seen: [] });
      const b = await boot(dir, { ECHO_WEBHOOK_SECRET: randomUUID() });
      assert.equal(await b.listening, true, b.log());
      await b.stop();
      const runs = readdirSync(join(dir, 'runs')).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(readFileSync(join(dir, 'runs', n), 'utf8')) as Record<string, any>).filter((r) => r.agentId === 'echo-agent');
      assert.equal(runs.length, 1);
      assert.match(JSON.stringify(runs[0].input), /kept/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('GAP-573 and GAP-574 a restart during a runtime rollout', () => {
  it('goes on with the agents that remain, and removes what helper runs left in the registry', async () => {
    const dir = tempDir();
    try {
      const pin = { repo: 'https://github.com/BeerCanLabs/agent-factory', commit: 'b'.repeat(40), image: `runtime@sha256:${'b'.repeat(64)}` };
      const record = (id: string, more: object) => ({
        id, name: id, role: 'Worker', state: 'SLEEPING', provider: 'cloud', artifact: '', requires: [], ungated: [], gated: [], triggers: [], dir: `/tmp/${id}`,
        repo: pin.repo, commit: 'a'.repeat(40), createdFrom: 'configuration', ...more,
      });
      const helper = 'juror.helper.0123456789ab';
      const file = (name: string, value: object) => (mkdirSync(join(dir, name, '..'), { recursive: true }), writeFileSync(join(dir, name), JSON.stringify(value)));
      file('registry/_runtime.json', pin);
      file('registry/_rollout.json', { ...pin, actor: 'token:admin', startedAt: new Date().toISOString(), remaining: ['ada'], retry: [], total: 1, done: false });
      file('registry/ada.json', record('ada', {}));
      file(`registry/${helper}.json`, record(helper, { role: 'Helper', ephemeral: { subagent: 'juror', parentRunId: 'r1' } }));
      file('registry/subagents/juror.json', { id: 'juror', prompt: 'p', egress: { github: { readOnly: true } }, kind: 'subagent', registeredBy: 'a', registeredAt: 't', approvedModels: [] });
      const b = await boot(dir);
      assert.equal(await b.listening, true, b.log());
      let now: any;
      for (let i = 0; i < 100 && !now?.rollout?.done; i++, await sleep(50)) now = (await b.get('/api/v1/runtime')).body;
      assert.deepEqual([now.rollout?.done, now.rollout?.remaining], [true, []], b.log());
      assert.deepEqual(now.agents.map((a: { id: string }) => a.id), ['ada']);
      assert.equal(JSON.parse(readFileSync(join(dir, 'registry', 'ada.json'), 'utf8')).commit, pin.commit, 'ada was given the pin');
      assert.equal(existsSync(join(dir, 'registry', `${helper}.json`)), false);
      const rows = (await b.get('/api/v1/ledger')).body as Array<{ agentId: string; action: string }>;
      assert.deepEqual(rows.filter((r) => r.agentId === helper).map((r) => r.action), ['HELPER_LEFTOVER_REMOVED']);
      await b.stop();

      // A rollout that cannot be read stops nothing and is reported.
      writeFileSync(join(dir, 'registry', '_rollout.json'), '{ damaged');
      const again = await boot(dir);
      assert.equal(await again.listening, true, again.log());
      assert.equal((await again.get('/api/v1/runtime')).body.rollout, null);
      assert.match(again.log(), /the stored runtime rollout cannot be read/);
      await again.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
