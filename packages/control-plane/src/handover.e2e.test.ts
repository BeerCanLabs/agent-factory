// DESIGN_AUTHORITY.md §6.10 LG1: a control-plane update where the platform starts the new instance before it stops the
// old one. Two processes at a time, a shared state directory that is also a bucket (as a mount is), and a ledger each.
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApiKeyStore, ApprovalStore, docBackendFromUri, GrantStore, PrincipalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { fenceStateFiles, FileLedger } from '@beercanlabs/factory-ledger';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { createFactoryServer, type FactoryState } from './app.js';
import { githubAppSecretNames } from './github-app-names.js';
import { McpOAuthStore } from './mcp-oauth.js';

const ENTRY = fileURLToPath(new URL('./index.ts', import.meta.url));
const AGENTS = fileURLToPath(new URL('../test-fixtures/agents', import.meta.url));
const TOKEN = randomUUID();
const TTL_MS = 3000;

/** The Cloud Storage JSON API over memory, and over `data` for the objects of bucket `state` that were written as files. */
async function storage(data: string) {
  const objects = new Map<string, { body: string; generation: number; updated: string }>();
  let generation = 0;
  /** Every write, with the access token of the process that made it. */
  const writes: Array<{ by: string; key: string }> = [];
  const file = (key: string) => {
    const path = join(data, key.slice('state/'.length));
    if (!key.startsWith('state/') || !existsSync(path) || !statSync(path).isFile()) return undefined;
    const s = statSync(path, { bigint: true });
    return { body: readFileSync(path, 'utf8'), generation: `${s.ino}${s.mtimeNs}`, updated: s.mtime.toISOString() };
  };
  const names = (prefix: string) => [
    ...objects.keys(),
    ...(readdirSync(data, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && !e.name.endsWith('.tmp')).map((e) => `state/${join(e.parentPath, e.name).slice(data.length + 1)}`)),
  ].filter((k) => k.startsWith(prefix));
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
        writes.push({ by: String(req.headers.authorization), key });
        objects.set(key, { body: Buffer.concat(chunks).toString(), generation: ++generation, updated: new Date().toISOString() });
        return reply(200, { generation: String(generation) });
      }
      const [, , , , bucket, , name] = u.pathname.split('/');
      if (!name) {
        const prefix = `${bucket}/${u.searchParams.get('prefix') ?? ''}`;
        const deep = (k: string) => u.searchParams.get('delimiter') === '/' && k.slice(prefix.length).includes('/');
        const under = names(prefix);
        return reply(200, {
          items: under.filter((k) => !deep(k)).flatMap((k) => {
            const o = objects.get(k) ?? file(k);
            return o ? [{ name: k.slice(bucket.length + 1), generation: String(o.generation) }] : [];
          }),
          prefixes: [...new Set(under.filter(deep).map((k) => `${prefix}${k.slice(prefix.length).split('/')[0]}/`.slice(bucket.length + 1)))],
        });
      }
      const key = `${bucket}/${decodeURIComponent(name)}`;
      const o = objects.get(key) ?? file(key);
      if (!o) return reply(404);
      if (u.searchParams.get('alt') !== 'media') return reply(200, { generation: String(o.generation), updated: o.updated });
      if (u.searchParams.get('ifGenerationNotMatch') === String(o.generation)) return res.writeHead(304).end();
      res.writeHead(200, { 'x-goog-generation': String(o.generation) }).end(o.body);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`, objects, writes, close: () => (server.closeAllConnections(), server.close()) };
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

type Instance = { child: ChildProcess; port: number; token: string; dir: string; log: () => string; exited: Promise<number | null>; up: () => boolean };
type Answer = { status: number; body: any };

/** A factory whose instances are started one after another, and a client that goes to the newest one that serves. */
async function factory(ttlMs = TTL_MS, more: { env?: NodeJS.ProcessEnv; preload?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'handover-'));
  const data = join(root, 'data');
  mkdirSync(data);
  const store = await storage(data);
  const instances: Instance[] = [];
  const start = async (): Promise<Instance> => {
    const release = `r${instances.length + 1}`;
    const dir = join(root, release);
    mkdirSync(dir);
    const [port, token] = [await freePort(), randomUUID()];
    const uri = (name: string) => `gcs://state/auth/${name}`;
    const child = spawn(process.execPath, ['--import', 'tsx', ...(more.preload ? ['--import', more.preload] : []), ENTRY], {
      cwd: join(ENTRY, '..', '..'),
      env: {
        PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', PORT: String(port), FACTORY_TOKEN: TOKEN, FACTORY_SPAWN_WORKERS: '0', AGENTS_ROOT: AGENTS,
        FACTORY_LEDGER_PATH: join(dir, 'ledger.jsonl'), MEMORY_STORE_DIR: join(dir, 'mind'), MEMORY_EPHEMERAL_DIR: join(dir, 'ephemeral'), FACTORY_DATA_DIR: data,
        GCS_API_ENDPOINT: store.url, GOOGLE_OAUTH_ACCESS_TOKEN: token, K_REVISION: release, FACTORY_LEDGER_LEASE_TTL_MS: String(ttlMs), FACTORY_LEDGER_CHECKPOINT_SECONDS: '10',
        FACTORY_LEDGER_WORM_URI: 'gcs://worm/ledger', FACTORY_LEDGER_LEASE_URI: 'gcs://state/lease/ledger.json', FACTORY_DATA_STORE_URI: 'gcs://state', FACTORY_RUNS_STORE_URI: 'gcs://state/runs',
        FACTORY_CONFIG_STORE_URI: 'gcs://config/configs', FACTORY_PRINCIPALS_STORE_URI: uri('principals'), FACTORY_GRANTS_STORE_URI: uri('grants'), FACTORY_KEYS_STORE_URI: uri('keys'),
        FACTORY_SESSIONS_STORE_URI: uri('sessions'), FACTORY_REVOCATION_STORE_URI: uri('revocations'), FACTORY_MCP_OAUTH_STORE_URI: uri('mcp-oauth'), ...more.env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout!.on('data', (d) => (out += d));
    child.stderr!.on('data', (d) => (out += d));
    const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
    const it: Instance = { child, port, token, dir, log: () => out, exited, up: () => out.includes('] listening on :') };
    instances.push(it);
    return it;
  };
  const ask = async (port: number, method: string, path: string, body?: unknown): Promise<Answer> => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method, headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, signal: AbortSignal.timeout(20_000), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json().catch(() => undefined) };
  };
  /** Ask whichever instance serves, again and again until one answers. */
  const call = async (method: string, path: string, body?: unknown): Promise<Answer> => {
    for (const end = Date.now() + 60_000; ; await sleep(20)) {
      const to = instances.findLast((i) => i.up());
      const got = to && (await ask(to.port, method, path, body).catch(() => undefined));
      if (got && got.status < 500) return got;
      if (Date.now() > end) throw new Error(`no answer to ${method} ${path}: ${instances.at(-1)?.log()}`);
    }
  };
  const close = async () => {
    for (const i of instances) i.child.kill('SIGKILL');
    await Promise.all(instances.map((i) => i.exited));
    store.close();
    rmSync(root, { recursive: true, force: true });
  };
  return { start, ask, call, store, data, instances, close };
}

async function until(done: () => boolean, what: () => string, ms = 60_000) {
  for (const end = Date.now() + ms; !done(); await sleep(20)) if (Date.now() > end) throw new Error(`timed out: ${what()}`);
}

describe('LG1 the next control plane loads while the old one serves', () => {
  it('LG1 20 updates under load: at least 19 stop the factory for under 5 seconds, nothing accepted is lost, one unbroken chain', { timeout: 300_000 }, async () => {
    const UPDATES = 20;
    const f = await factory();
    try {
      const first = await f.start();
      await until(first.up, first.log);
      let stop = false;
      const accepted: string[] = [];
      let policy = '';
      const rows = async () => {
        while (!stop) {
          const eventId = randomUUID();
          const got = await f.call('POST', '/api/v1/ledger', { agentId: 'echo-agent', type: 'action', action: 'NOTE', eventId });
          assert.ok([200, 201].includes(got.status), JSON.stringify(got));
          accepted.push(eventId);
          await sleep(5);
        }
      };
      const policies = async () => {
        for (let n = 0; !stop; n++) {
          const host = `host-${n}.example.com`;
          const got = await f.call('PUT', '/api/v1/agents/echo-agent/policy', { hosts: [host] });
          assert.equal(got.status, 200, JSON.stringify(got));
          policy = host;
          await sleep(20);
        }
      };
      // How long nobody answered, as someone outside sees it.
      const gaps: number[] = [];
      let last = performance.now();
      const probe = async () => {
        while (!stop) {
          const to = f.instances.findLast((i) => i.up())!;
          const ok = await f.ask(to.port, 'GET', '/api/v1/agents/echo-agent/policy').then((r) => r.status === 200, () => false);
          if (ok) {
            gaps.push(performance.now() - last);
            last = performance.now();
          }
          await sleep(10);
        }
      };
      const load = Promise.all([rows(), rows(), policies(), probe()]);
      load.catch(() => (stop = true));
      const outages: number[] = [];
      const began = Date.now();
      // The next release is started while this one takes over, as fast as updates can follow each other.
      let next = f.start();
      for (let n = 0; n < UPDATES; n++) {
        const now = await next;
        gaps.length = 0;
        await until(() => now.up() || stop, now.log);
        const after = gaps.length;
        if (n + 1 < UPDATES) next = f.start();
        await until(() => gaps.length > after || stop, now.log);
        outages.push(Math.max(...gaps));
        const old = f.instances[n];
        await until(() => old.log().includes('standing by'), old.log);
        old.child.kill('SIGKILL');
      }
      const took = Date.now() - began;
      stop = true;
      await load;
      console.log(`# ${UPDATES} updates in ${Math.round(took / 1000)}s; outages ms: ${outages.map(Math.round).join(' ')}; ${accepted.length} rows accepted`);
      assert.ok(outages.filter((ms) => ms < 5000).length >= UPDATES - 1, `outages: ${outages.map(Math.round).join(' ')}`);

      const newest = f.instances.at(-1)!;
      assert.equal((await f.call('GET', '/api/v1/ledger/verify')).body.ok, true);
      const chain = readFileSync(join(newest.dir, 'ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { seq: number; hash: string; prevHash: string; eventId?: string });
      chain.forEach((r, i) => assert.equal(r.seq, i + 1));
      const ids = chain.flatMap((r) => (r.eventId ? [r.eventId] : []));
      assert.equal(new Set(ids).size, ids.length, 'no row twice');
      const kept = new Set(ids);
      assert.deepEqual(accepted.filter((id) => !kept.has(id)), [], 'every accepted row is in the last instance’s ledger');
      assert.ok(accepted.length > UPDATES);
      assert.deepEqual((await f.call('GET', '/api/v1/agents/echo-agent/policy')).body.hosts, [policy], 'the last accepted change to a state file is the one in force');
      assert.match(newest.log(), /since the handover: \d+ document\(s\) read, [1-9]\d* unchanged/);
    } finally {
      await f.close();
    }
  });

  it('LG1 a waiting instance serves nothing and writes nothing until it holds the lease', { timeout: 120_000 }, async () => {
    const f = await factory(120_000); // longer than the test: the lease must not lapse while the next one loads
    try {
      const a = await f.start();
      await until(a.up, a.log);
      assert.equal((await f.call('PUT', '/api/v1/agents/echo-agent/policy', { hosts: ['before.example.com'] })).status, 200);
      a.child.kill('SIGSTOP'); // holds the lease and cannot answer
      const stateFiles = () => (readdirSync(f.data, { recursive: true }) as string[]).map((n) => join(f.data, n)).filter((p) => statSync(p).isFile()).map((p) => `${p} ${statSync(p, { bigint: true }).mtimeNs}`).sort();
      const before = stateFiles();
      const b = await f.start();
      await until(() => b.log().includes('asked it to hand over'), b.log);
      assert.match(b.log(), /read ahead \d+ document\(s\)/, 'it had loaded by then');
      await assert.rejects(f.ask(b.port, 'GET', '/healthz'));
      assert.deepEqual(stateFiles(), before);
      assert.deepEqual([...new Set(f.store.writes.filter((w) => w.by === `Bearer ${b.token}`).map((w) => w.key))], ['state/lease/ledger.json'], 'only its request for the lease');
      assert.deepEqual(readdirSync(b.dir), []);
    } finally {
      await f.close();
    }
  });

  it('LG1 an old instance that was paused while another took over writes nothing after it wakes, and stops', { timeout: 120_000 }, async () => {
    const f = await factory();
    try {
      const a = await f.start();
      await until(a.up, a.log);
      assert.equal((await f.call('PUT', '/api/v1/agents/echo-agent/policy', { hosts: ['old.example.com'] })).status, 200);
      const shipped = () => f.store.writes.filter((w) => w.by === `Bearer ${a.token}`).length;
      a.child.kill('SIGSTOP');
      const b = await f.start();
      await until(b.up, b.log);
      assert.equal((await f.ask(b.port, 'PUT', '/api/v1/agents/echo-agent/policy', { hosts: ['new.example.com'] })).status, 200);
      const [size, writes] = [statSync(join(a.dir, 'ledger.jsonl')).size, shipped()];
      // Requests that reached the old one while it stood still are the first thing it sees when it wakes.
      const late = Array.from({ length: 5 }, (_, i) =>
        f.ask(a.port, i % 2 ? 'PUT' : 'POST', i % 2 ? '/api/v1/agents/echo-agent/policy' : '/api/v1/ledger', i % 2 ? { hosts: ['late.example.com'] } : { agentId: 'echo-agent', type: 'action', action: 'NOTE', eventId: randomUUID() }).catch(() => ({ status: 0, body: undefined })),
      );
      await sleep(300);
      a.child.kill('SIGCONT');
      for (const got of await Promise.all(late)) assert.ok([0, 503].includes(got.status), `answered ${got.status} ${JSON.stringify(got.body)}`);
      assert.equal(await a.exited, 4, a.log());
      assert.equal(statSync(join(a.dir, 'ledger.jsonl')).size, size);
      assert.equal(shipped(), writes);
      assert.deepEqual((await f.ask(b.port, 'GET', '/api/v1/agents/echo-agent/policy')).body.hosts, ['new.example.com']);
      assert.deepEqual(JSON.parse(readFileSync(join(f.data, 'policies', 'echo-agent.json'), 'utf8')).hosts, ['new.example.com']);
      assert.equal((await f.ask(b.port, 'GET', '/api/v1/ledger/verify')).body.ok, true);
    } finally {
      await f.close();
    }
  });
});

describe('GAP-572 a person\'s token at GitHub does not outlive the control plane that uses it', () => {
  /** GitHub, as far as this goes: it answers the create call only once the token was revoked. */
  async function github() {
    const revoked: string[] = [];
    let creating = 0;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks).toString();
      const path = req.url!.split('?')[0]!;
      const reply = (status: number, b?: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(b === undefined ? undefined : JSON.stringify(b));
      if (path === '/login/oauth/access_token') return reply(200, { access_token: 'ghu_of_the_person' });
      if (path === '/orgs/acme/installation') return reply(200, { id: 1, permissions: { contents: 'write' } });
      if (path === '/user/installations') return reply(200, { installations: [{ id: 2, account: { login: 'acme' }, repository_selection: 'all', permissions: { administration: 'write', contents: 'read', metadata: 'read', installation_repositories: 'write' } }] });
      if (path === '/app/installations/1/access_tokens') return reply(201, { token: 'ghs_of_the_app', expires_at: new Date(Date.now() + 3_600_000).toISOString() });
      if (path === '/user') return reply(200, { login: 'pat-example' });
      if (path === '/applications/Iv1.reg/token') return revoked.push(JSON.parse(body).access_token), release(), reply(204);
      if (path === '/orgs/acme/repos') return creating++, await held, reply(502);
      reply(404, { message: 'Not Found' });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return { url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`, revoked, creating: () => creating, close: () => (server.closeAllConnections(), server.close()) };
  }

  for (const how of ['is replaced', 'is stopped'] as const) {
    it(`when it ${how}`, { timeout: 150_000 }, async () => {
      const gh = await github();
      const names = githubAppSecretNames('echo-agent');
      const pem = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
      const f = await factory(TTL_MS, {
        preload: `data:text/javascript,${encodeURIComponent(`const real = fetch; globalThis.fetch = (u, i) => real(String(u).replace(/^https:\\/\\/(api\\.)?github\\.com/, '${gh.url}'), i);`)}`,
        env: {
          FACTORY_PRINCIPALS_STORE_URI: '', FACTORY_GRANTS_STORE_URI: '', FACTORY_KEYS_STORE_URI: '', FACTORY_MCP_OAUTH_STORE_URI: '', FACTORY_CONSOLE_BASE_URL: 'https://factory.example', FACTORY_PUBLIC_BASE_URL: 'https://factory.example',
          FACTORY_CALLBACK_SIGNING_KEY: randomUUID() + randomUUID(), [names.id]: '1', [names.privateKey]: pem, 'shared/github-sign-in/oauth-client': JSON.stringify({ client_id: 'Iv1.reg', client_secret: randomUUID() }),
          FACTORY_SYSTEMS_IMPORT: JSON.stringify([{
            id: 'github-sign-in', name: 'GitHub sign-in of a person', kind: 'http', upstream: 'https://github.com',
            oauth: { kind: 'oauth-user', authUrl: 'https://github.com/login/oauth/authorize', tokenUrl: 'https://github.com/login/oauth/access_token', forAddon: { name: 'fleet', agents: ['echo-agent'] } },
          }]),
        },
      });
      try {
        const auth = <T>(name: string) => docBackendFromUri<T>(undefined, join(f.data, 'auth', name));
        const principals = await PrincipalStore.open(auth('principals'));
        await principals.create({ id: 'user:pat', displayName: 'Pat', emails: ['pat@example.com'], by: 'user:admin' });
        await (await GrantStore.open(auth('grants'), { principals })).grant({ subject: 'user:pat', scope: { kind: 'fleet' }, role: 'operator', by: 'user:admin', granterIsAdmin: true });
        await (await McpOAuthStore.open(auth('mcp-oauth'))).upsertAdminClient({ clientId: 'addon-fleet', clientName: 'Fleet', redirectUris: ['https://factory.example/fleet/auth/callback'], firstParty: true });
        const { plaintext } = await (await ApiKeyStore.open(auth('keys'))).create({ owner: 'user:pat', deviceFamily: 'portal', by: 'user:admin', oauthClientId: 'addon-fleet' });
        for (const [dir, file, content] of [
          ['registry/github-apps', 'echo-agent', { orgs: ['acme'] }],
          ['registry/github-apps', '_registration', { appId: 2, slug: 'registration', org: 'acme', clientId: 'Iv1.reg', at: '', by: '' }],
          ['addons', 'fleet', { name: 'fleet', path: '/fleet', image: `registry.example/fleet@sha256:${'0'.repeat(64)}`, port: 8080, healthPath: '/healthz', settings: {}, egress: { routes: [] } }],
        ] as const) {
          mkdirSync(join(f.data, dir), { recursive: true });
          writeFileSync(join(f.data, dir, `${file}.json`), JSON.stringify(content));
        }
        const a = await f.start();
        await until(a.up, a.log);
        const post = async (path: string, body: unknown) => {
          const res = await fetch(`http://127.0.0.1:${a.port}/api/v1/keymaster/${path}`, { method: 'POST', headers: { authorization: `Bearer ${plaintext}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
          return { status: res.status, body: (await res.json()) as any };
        };
        const begun = await post('agents/echo-agent/github-app/repo-setup/start', {
          repo: 'acme/widget-shop', create: { visibility: 'private', topics: ['made-m1'] }, apps: ['echo-agent'], redirectUri: 'https://factory.example/fleet/ui/setup/github-repo/callback',
        });
        assert.equal(begun.status, 200, JSON.stringify(begun.body));
        void post('github-app/repo-setup/finish', { code: 'code1', state: begun.body.state }).catch(() => undefined);
        await until(() => gh.creating() === 1, a.log);
        assert.deepEqual(gh.revoked, []);
        if (how === 'is replaced') {
          const b = await f.start();
          await until(b.up, b.log);
        } else {
          a.child.kill('SIGTERM');
          await a.exited;
        }
        assert.deepEqual(gh.revoked, ['ghu_of_the_person'], a.log());
        const rows = readFileSync(join(a.dir, 'ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => String(r.action).startsWith('SIGN_IN_TOKEN_'));
        assert.deepEqual(rows.map((r) => r.action), ['SIGN_IN_TOKEN_ISSUED', 'SIGN_IN_TOKEN_REVOKED']);
        const [kept] = readdirSync(join(f.data, 'github-repos')).filter((n) => n.endsWith('.json'));
        assert.equal(JSON.parse(readFileSync(join(f.data, 'github-repos', kept!), 'utf8')).asked[0].attempts[0].login, 'pat-example', 'the next try knows of the create call');
      } finally {
        await f.close();
        gh.close();
      }
    });
  }
});

describe('LG1 a control plane that is no longer the writer', () => {
  it('LG1 answers every request with 503, and a request it was already handling can change no row and no state file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fenced-'));
    let holds = true;
    /** What the server is told, apart from what the stores see: a request may be let in just before the lease is lost. */
    let serves = true;
    const state = {
      registryDir: join(dir, 'registry'), agents: new Map([['echo', { id: 'echo', name: 'echo', state: 'SLEEPING', roles: [], requires: [] }]]), ledger: new FileLedger(join(dir, 'ledger.jsonl'), { mayWrite: () => holds }),
      auth: bearerAuth([{ name: 'admin', token: TOKEN, roles: ['admin'] }]), version: '0.1.0', providers: [], runtime: noopRuntime(), runs: new MemoryRunStore(), runTokens: new RunTokens(randomUUID() + randomUUID()),
      approvals: new ApprovalStore(), policies: new PolicyStore(join(dir, 'policies')), spend: new SpendTracker(), secretValues: new Set(), idleMs: 0, idleTimers: new Map(), mayServe: () => serves,
    } as unknown as FactoryState;
    const server = createFactoryServer(state);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    fenceStateFiles(() => holds);
    try {
      const put = async (host: string) => {
        const res = await fetch(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}/api/v1/agents/echo/policy`, { method: 'PUT', headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ hosts: [host] }) });
        return { status: res.status, body: (await res.json()) as { error?: string } };
      };
      assert.equal((await put('one.example.com')).status, 200);
      const file = join(dir, 'policies', 'echo.json');
      const [policy, rows] = [readFileSync(file, 'utf8'), readFileSync(join(dir, 'ledger.jsonl'), 'utf8')];
      holds = false;
      assert.deepEqual([(await put('two.example.com'))].map((r) => [r.status, r.body.error]), [[503, 'not_the_writer']]);
      serves = false;
      assert.deepEqual([(await put('three.example.com'))].map((r) => [r.status, r.body.error]), [[503, 'not_the_writer']]);
      assert.equal(readFileSync(file, 'utf8'), policy);
      assert.equal(readFileSync(join(dir, 'ledger.jsonl'), 'utf8'), rows);
    } finally {
      fenceStateFiles(undefined);
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
