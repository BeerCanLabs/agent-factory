// TSK-052 (§6.14 SK3, §6.13 R1): the deployment configuration store's backends and versioning.
import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FileConfigBackend,
  S3ConfigBackend,
  VersionedConfigStore,
  canonicalJson,
  configBackendFromEnv,
  adoptionProvenance,
  configHash,
  type ConfigContent,
  type ConfigRecord,
} from './config-store.js';

const SHA = 'a'.repeat(40);
const meta = { updatedBy: 'admin', reason: 'test' };

function content(over: Partial<ConfigContent> = {}): ConfigContent {
  return { agentId: 'ada', source: { repo: 'https://github.com/x/ada', commit: SHA }, skills: [], policy: { routes: ['models'] }, ...over };
}

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'config-store-unit-'));
}

describe('configuration content hash', () => {
  it('is the sha256 of the canonical JSON of the content, independent of key order and metadata', () => {
    const a = configHash(content({ policy: { routes: ['models'], budgetUsd: { perDay: 1, perMonth: 9 } } }));
    const b = configHash({ policy: { budgetUsd: { perMonth: 9, perDay: 1 }, routes: ['models'] }, skills: [], source: { commit: SHA, repo: 'https://github.com/x/ada' }, agentId: 'ada' });
    assert.equal(a, b);
    assert.match(a, /^[0-9a-f]{64}$/);
    const withMeta = { ...content(), version: 7, updatedAt: 'x', updatedBy: 'y', reason: 'z', hash: 'h' } as ConfigRecord;
    assert.equal(configHash(withMeta), configHash(content()));
    assert.notEqual(configHash(content({ policy: null })), configHash(content()));
    assert.equal(canonicalJson({ b: 1, a: { d: undefined, c: [2, 1] } }), '{"a":{"c":[2,1]},"b":1}');
  });
});

describe('filesystem configuration store', () => {
  it('writes each version once, keeps a current pointer and reloads every version', async () => {
    const dir = tmp();
    try {
      const store = await VersionedConfigStore.open(new FileConfigBackend(dir));
      const v1 = await store.put(content({ policy: null }), meta);
      const v2 = await store.put(content(), { updatedBy: 'root', reason: 'grant models' });
      assert.equal(v1.created, true);
      assert.equal(v1.record.version, 1);
      assert.equal(v2.record.version, 2);
      assert.equal(v2.record.updatedBy, 'root');
      assert.equal(v2.record.reason, 'grant models');
      assert.equal(v2.record.hash, configHash(content()));

      const same = await store.put(content(), meta);
      assert.equal(same.created, false, 'unchanged content is not a new version');
      assert.equal(same.record.version, 2);

      assert.ok(existsSync(join(dir, 'ada', '1.json')));
      assert.ok(existsSync(join(dir, 'ada', '2.json')));
      assert.deepEqual(JSON.parse(readFileSync(join(dir, 'ada', 'current.json'), 'utf8')), { agentId: 'ada', version: 2, hash: v2.record.hash });

      const reopened = await VersionedConfigStore.open(new FileConfigBackend(dir));
      assert.deepEqual(reopened.history('ada'), [v1.record, v2.record]);
      assert.deepEqual(reopened.current('ada'), v2.record);
      assert.deepEqual(reopened.version('ada', 1), v1.record);
      assert.equal(reopened.version('ada', 3), undefined);
      const exported = reopened.exportAll();
      assert.equal(exported.store, `file://${dir}`);
      assert.deepEqual(exported.agents, [{ agentId: 'ada', current: 2, versions: [v1.record, v2.record] }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never overwrites an existing version', async () => {
    const dir = tmp();
    try {
      const backend = new FileConfigBackend(dir);
      const record: ConfigRecord = { ...content(), version: 1, updatedAt: 'now', updatedBy: 'a', reason: 'r', hash: configHash(content()) };
      await backend.write(record);
      await assert.rejects(backend.write({ ...record, reason: 'rewrite' }), /EEXIST/);
      assert.equal(JSON.parse(readFileSync(join(dir, 'ada', '1.json'), 'utf8')).reason, 'r');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('assigns versions in order under concurrent writes', async () => {
    const dir = tmp();
    try {
      const store = await VersionedConfigStore.open(new FileConfigBackend(dir));
      const out = await Promise.all([1, 2, 3].map((n) => store.put(content({ policy: { routes: [`r${n}`] } }), meta)));
      assert.deepEqual(out.map((o) => o.record.version), [1, 2, 3]);
      assert.deepEqual(store.history('ada').map((r) => r.policy?.routes[0]), ['r1', 'r2', 'r3']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses an agent id that cannot name a record, and a failed write leaves memory unchanged', async () => {
    const dir = tmp();
    try {
      const store = await VersionedConfigStore.open(new FileConfigBackend(dir));
      await assert.rejects(store.put(content({ agentId: '../escape' }), meta), /cannot name a configuration record/);
      const failing = await VersionedConfigStore.open({ description: 'broken', loadAll: async () => [], write: async () => { throw new Error('disk full'); }, remove: async () => undefined });
      await assert.rejects(failing.put(content(), meta), /disk full/);
      assert.equal(failing.current('ada'), undefined);
      await assert.rejects(failing.put(content(), meta), /disk full/, 'a failed write does not wedge the queue');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('S3 configuration store with an injected reader (GAP-288)', () => {
  const rec = (agentId: string, version: number, over: Partial<ConfigContent> = {}): ConfigRecord => {
    const c = content({ agentId, ...over });
    return { ...c, version, updatedAt: `t${version}`, updatedBy: 'admin', reason: 'r', hash: configHash(c) };
  };

  it('lists the prefix and reads only the version files, in parallel, with no CLI process', async () => {
    const files: Record<string, string> = {
      'config/ada/1.json': JSON.stringify(rec('ada', 1)),
      'config/ada/2.json': JSON.stringify(rec('ada', 2, { policy: { routes: ['x'] } })),
      'config/ada/current.json': JSON.stringify({ agentId: 'ada', version: 2, hash: 'h' }),
      'config/bob/1.json': JSON.stringify(rec('bob', 1)),
      'config/not an agent/1.json': '{}',
      'config/ada/nested/3.json': '{}',
      'other/ada/9.json': '{}',
    };
    let inFlight = 0;
    let peak = 0;
    const read: string[] = [];
    const backend = new S3ConfigBackend(
      's3://factory-config/config',
      async () => {
        throw new Error('the CLI must not be used to load');
      },
      undefined,
      {
        listKeys: async (bucket, prefix) => {
          assert.equal(bucket, 'factory-config');
          assert.equal(prefix, 'config/');
          return Object.keys(files);
        },
        getText: async (_bucket, key) => {
          read.push(key);
          inFlight++;
          peak = Math.max(peak, inFlight);
          await new Promise((r) => setTimeout(r, 5));
          inFlight--;
          return files[key];
        },
      },
    );
    const store = await VersionedConfigStore.open(backend);
    assert.deepEqual(store.agentIds(), ['ada', 'bob']);
    assert.equal(store.current('ada')!.version, 2);
    assert.deepEqual(read.sort(), ['config/ada/1.json', 'config/ada/2.json', 'config/bob/1.json']);
    assert.ok(peak > 1, 'reads overlap');
  });

  it('R2 a record whose body names another agent or version is reported and refuses changes to that agent, and a failed list is retried', async () => {
    let lists = 0;
    const flaky = new S3ConfigBackend('s3://factory-config/config', undefined, { retryDelayMs: 0 }, {
      listKeys: async () => {
        if (++lists < 2) throw new Error('throttled');
        return ['config/ada/1.json'];
      },
      getText: async () => JSON.stringify(rec('ada', 1)),
    });
    assert.equal((await flaky.loadAll()).length, 1);
    assert.equal(lists, 2);
    const wrong = new S3ConfigBackend('s3://factory-config/config', undefined, { maxAttempts: 1 }, {
      listKeys: async () => ['config/ada/1.json'],
      getText: async () => JSON.stringify(rec('bob', 1)),
    });
    const errors = mock.method(console, 'error', () => {});
    try {
      assert.deepEqual(await wrong.loadAll(), []);
      assert.match(String(errors.mock.calls[0].arguments[0]), /names bob version 1/);
    } finally {
      errors.mock.restore();
    }
    await assert.rejects(wrong.write(rec('ada', 2)), /changes are refused/);
  });

  it('a start reads from S3 only the versions whose ETag is new or changed, and keeps the cache in step with the listing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'config-cache-'));
    try {
      const cacheFile = join(dir, 'config-cache.json');
      let objects: Record<string, { etag: string; text: string }> = {
        'config/ada/1.json': { etag: '"a1"', text: JSON.stringify(rec('ada', 1)) },
        'config/ada/2.json': { etag: '"a2"', text: JSON.stringify(rec('ada', 2, { policy: { routes: ['x'] } })) },
        'config/bob/1.json': { etag: '"b1"', text: JSON.stringify(rec('bob', 1)) },
      };
      let reads: string[] = [];
      const reader = {
        listKeys: async () => Object.keys(objects),
        listObjects: async () => Object.entries(objects).map(([key, o]) => ({ key, etag: o.etag })),
        getText: async (_b: string, key: string) => (reads.push(key), objects[key].text),
      };
      const open = () => new S3ConfigBackend('s3://factory-config/config', undefined, { cacheFile }, reader).loadAll();

      assert.equal((await open()).length, 3);
      assert.equal(reads.length, 3, 'a cold start reads everything');

      reads = [];
      assert.equal((await open()).length, 3);
      assert.deepEqual(reads, [], 'a warm start with nothing new reads nothing');

      // A new version arrives; bob is removed and later re-created from version 1 with different content.
      objects['config/ada/3.json'] = { etag: '"a3"', text: JSON.stringify(rec('ada', 3, { policy: { routes: ['y'] } })) };
      objects['config/bob/1.json'] = { etag: '"b1-again"', text: JSON.stringify(rec('bob', 1, { policy: { routes: ['z'] } })) };
      reads = [];
      const records = await open();
      assert.deepEqual(reads.sort(), ['config/ada/3.json', 'config/bob/1.json'], 'only the new and the changed object are read');
      assert.deepEqual(records.find((r) => r.agentId === 'bob')!.policy, { routes: ['z'] }, 'a changed ETag is never served from the cache');

      // An object gone from the listing is gone from the result and from the cache.
      delete objects['config/bob/1.json'];
      reads = [];
      assert.equal((await open()).some((r) => r.agentId === 'bob'), false);
      assert.deepEqual(Object.keys(JSON.parse(readFileSync(cacheFile, 'utf8')).objects).sort(), ['config/ada/1.json', 'config/ada/2.json', 'config/ada/3.json']);

      // A damaged cache is ignored, not trusted.
      writeFileSync(cacheFile, '{not json');
      reads = [];
      assert.equal((await open()).length, 3);
      assert.equal(reads.length, 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('configBackendFromEnv passes the reader to an s3 uri', async () => {
    const backend = configBackendFromEnv('s3://factory-config/config', '/unused', undefined, { listKeys: async () => [], getText: async () => '' });
    assert.deepEqual(await backend.loadAll(), []);
  });
});

describe('S3 configuration store (AWS CLI, no SDK)', () => {
  it('puts each version with a conditional write, then the current pointer', async () => {
    const calls: string[][] = [];
    const bodies: string[] = [];
    const backend = new S3ConfigBackend('s3://factory-config/config/', async (args) => {
      calls.push(args);
      const i = args.indexOf('--body');
      if (i >= 0) bodies.push(readFileSync(args[i + 1], 'utf8'));
      return '';
    });
    const store = await VersionedConfigStore.open({ description: backend.description, loadAll: async () => [], write: (r) => backend.write(r), remove: (id, m) => backend.remove(id, m) });
    const { record } = await store.put(content(), meta);

    assert.equal(calls.length, 2);
    const bodyArg = (args: string[]) => args.map((a, i) => (args[i - 1] === '--body' ? '<file>' : a));
    assert.deepEqual(bodyArg(calls[0]), [
      's3api', 'put-object',
      '--bucket', 'factory-config',
      '--key', 'config/ada/1.json',
      '--body', '<file>',
      '--content-type', 'application/json',
      '--checksum-algorithm', 'SHA256',
      '--if-none-match', '*',
    ]);
    assert.deepEqual(bodyArg(calls[1]), [
      's3api', 'put-object',
      '--bucket', 'factory-config',
      '--key', 'config/ada/current.json',
      '--body', '<file>',
      '--content-type', 'application/json',
      '--checksum-algorithm', 'SHA256',
    ]);
    assert.deepEqual(JSON.parse(bodies[0]), record);
    assert.deepEqual(JSON.parse(bodies[1]), { agentId: 'ada', version: 1, hash: record.hash });
    assert.equal(backend.description, 's3://factory-config/config/');
  });

  it('loads every version with one sync of the prefix', async () => {
    const calls: string[][] = [];
    const v1: ConfigRecord = { ...content({ policy: null }), version: 1, updatedAt: 't1', updatedBy: 'migration', reason: 'm', hash: configHash(content({ policy: null })) };
    const v2: ConfigRecord = { ...content(), version: 2, updatedAt: 't2', updatedBy: 'admin', reason: 'p', hash: configHash(content()) };
    let dest = '';
    const backend = new S3ConfigBackend('s3://factory-config', async (args) => {
      calls.push(args);
      dest = args[3];
      mkdirSync(join(dest, 'ada'), { recursive: true });
      writeFileSync(join(dest, 'ada', '1.json'), JSON.stringify(v1));
      writeFileSync(join(dest, 'ada', '2.json'), JSON.stringify(v2));
      writeFileSync(join(dest, 'ada', 'current.json'), JSON.stringify({ agentId: 'ada', version: 2, hash: v2.hash }));
      return '';
    });
    const store = await VersionedConfigStore.open(backend);
    assert.deepEqual(calls, [['s3', 'sync', 's3://factory-config/', dest, '--only-show-errors', '--no-progress']]);
    assert.deepEqual(store.history('ada'), [v1, v2]);
    assert.equal(existsSync(dest), false, 'the scratch copy is removed');
  });

  it('a failed put is raised and the version is not recorded', async () => {
    const backend = new S3ConfigBackend('s3://factory-config/config', async (args) => {
      if (args.includes('--if-none-match')) throw new Error('PreconditionFailed');
      return '';
    });
    const store = await VersionedConfigStore.open({ description: backend.description, loadAll: async () => [], write: (r) => backend.write(r), remove: (id, m) => backend.remove(id, m) });
    await assert.rejects(store.put(content(), meta), /PreconditionFailed/);
    assert.equal(store.current('ada'), undefined);
  });

  it('retries transient s3 sync failures during loadAll before succeeding or raising', async () => {
    const v1: ConfigRecord = { ...content(), version: 1, updatedAt: 't1', updatedBy: 'admin', reason: 'r', hash: configHash(content()) };
    let attempts = 0;
    const backend = new S3ConfigBackend(
      's3://factory-config/config',
      async (args) => {
        attempts += 1;
        if (attempts === 1) throw new Error('Command failed: aws s3 sync s3://factory-config/config/');
        const dest = args[3];
        mkdirSync(join(dest, 'ada'), { recursive: true });
        writeFileSync(join(dest, 'ada', '1.json'), JSON.stringify(v1));
        return '';
      },
      { maxAttempts: 3, retryDelayMs: 1 },
    );
    const store = await VersionedConfigStore.open(backend);
    assert.equal(attempts, 2);
    assert.deepEqual(store.current('ada'), v1);

    let failAttempts = 0;
    const alwaysFails = new S3ConfigBackend(
      's3://factory-config/config',
      async () => {
        failAttempts += 1;
        throw new Error('persistent s3 sync failure');
      },
      { maxAttempts: 2, retryDelayMs: 1 },
    );
    await assert.rejects(VersionedConfigStore.open(alwaysFails), /persistent s3 sync failure/);
    assert.equal(failAttempts, 2);
  });
});

describe('GCS configuration store (native GCS JSON API, no SDK)', () => {
  it('writes each version with ifGenerationMatch=0, loads versions with retry, and removes agent prefix', async () => {
    const { GcsConfigBackend } = await import('./config-store.js');
    const objects = new Map<string, string>();
    let listCalls = 0;
    let failFirstList = false;
    const fetchMock: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.pathname === '/upload/storage/v1/b/factory-config/o') {
        const name = url.searchParams.get('name') ?? '';
        const ifGen = url.searchParams.get('ifGenerationMatch');
        if (ifGen === '0' && objects.has(name)) {
          return new Response('{}', { status: 412 });
        }
        objects.set(name, String(init?.body ?? ''));
        return new Response(JSON.stringify({ name }), { status: 200 });
      }
      if (method === 'GET' && url.pathname === '/storage/v1/b/factory-config/o') {
        listCalls += 1;
        if (failFirstList && listCalls === 1) {
          return new Response('{}', { status: 503 });
        }
        const prefix = url.searchParams.get('prefix') ?? '';
        const items = [...objects.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
        return new Response(JSON.stringify({ items }), { status: 200 });
      }
      const objMatch = url.pathname.match(/^\/storage\/v1\/b\/factory-config\/o\/(.+)$/);
      if (method === 'GET' && objMatch && url.searchParams.get('alt') === 'media') {
        const name = decodeURIComponent(objMatch[1]);
        const val = objects.get(name);
        if (val === undefined) return new Response('', { status: 404 });
        return new Response(val, { status: 200 });
      }
      if (method === 'DELETE' && objMatch) {
        const name = decodeURIComponent(objMatch[1]);
        objects.delete(name);
        return new Response(null, { status: 204 });
      }
      return new Response('', { status: 404 });
    };

    const backend = new GcsConfigBackend('gs://factory-config/config/', {
      fetch: fetchMock,
      getAccessToken: async () => 'tok-gcs',
      maxAttempts: 3,
      retryDelayMs: 1,
    });
    assert.equal(backend.description, 'gs://factory-config/config/');
    const store = await VersionedConfigStore.open(backend);
    const v1 = await store.put(content({ policy: null }), meta);
    const v2 = await store.put(content(), { updatedBy: 'admin', reason: 'grant models' });
    assert.equal(v1.record.version, 1);
    assert.equal(v2.record.version, 2);
    assert.equal(objects.has('config/ada/1.json'), true);
    assert.equal(objects.has('config/ada/2.json'), true);
    assert.equal(objects.has('config/ada/current.json'), true);

    // Overwriting an existing version fails with PreconditionFailed (ifGenerationMatch=0)
    await assert.rejects(backend.write(v1.record), /PreconditionFailed/);

    // Reloading with a transient 503 on first attempt succeeds via retry
    failFirstList = true;
    listCalls = 0;
    const reopened = await VersionedConfigStore.open(backend);
    assert.equal(listCalls, 2);
    assert.deepEqual(reopened.history('ada'), [v1.record, v2.record]);

    // Remove deletes only the agent's prefix
    await reopened.remove('ada', 'admin', 'purge');
    assert.equal(objects.size, 0);
  });
});

describe('FACTORY_CONFIG_STORE_URI', () => {
  it('selects S3, GCS, a file URI, a path, or the default directory', async () => {
    const { GcsConfigBackend } = await import('./config-store.js');
    assert.ok(configBackendFromEnv('s3://b/p', '/d') instanceof S3ConfigBackend);
    assert.ok(configBackendFromEnv('gs://b/p', '/d') instanceof GcsConfigBackend);
    assert.ok(configBackendFromEnv('gcs://b/p', '/d') instanceof GcsConfigBackend);
    assert.equal(configBackendFromEnv('file:///data/config', '/d').description, 'file:///data/config');
    assert.equal(configBackendFromEnv('/data/config', '/d').description, 'file:///data/config');
    assert.equal(configBackendFromEnv(undefined, '/d').description, 'file:///d');
    assert.equal(configBackendFromEnv('  ', '/d').description, 'file:///d');
    assert.throws(() => configBackendFromEnv('az://b/p', '/d'), /must be s3:\/\/, gs:\/\/, gcs:\/\/, file:\/\/ or a path/);
  });
});

// TSK-157 (§6.14 SK3): adoption provenance sits beside the version and outside the content hash.
describe('adoption provenance', () => {
  const adopt = { id: 'tavily-search', version: '0.1.0' };
  const prov = { id: 'tavily-search', version: '0.1.0', requestedBy: 'token:ops', requestedAt: '2026-10-10T01:00:00.000Z', approvedBy: 'cloudflare:dale@example.com', approvedAt: '2026-10-10T02:00:00.000Z' };

  // Computed from `configHash` before this change; a record that exists on main must keep hashing to the same bytes.
  it('does not change the hash of any configuration: pinned vectors', () => {
    assert.equal(configHash(content()), '77b2d0c39432d64a2a8d6e9428ddf05ab507839cefb8c593ea2949636b0fbc24');
    assert.equal(configHash(content({ skills: [adopt] })), 'a9f2a5df1ed989014b3e8b2fe6259c744e89228930f2b542374772d7adc2758c');
    assert.equal(configHash(content({ skills: [adopt], owners: ['cloudflare:dale@example.com'] })), '198333ca69d8940f3310371028db474c9b8da23a4da079eccac267273c353cdb');
    const withProvenance = { ...content({ skills: [adopt] }), version: 2, updatedAt: 'x', updatedBy: 'y', reason: 'z', skillAdoptions: [prov], hash: 'h' } as ConfigRecord;
    assert.equal(configHash(withProvenance), configHash(content({ skills: [adopt] })));
  });

  it('is stored beside the version, survives a reload and gives the same hash with or without it', async () => {
    const dir = tmp();
    try {
      const store = await VersionedConfigStore.open(new FileConfigBackend(dir));
      await store.put(content(), meta);
      const v2 = await store.put(content({ skills: [adopt] }), { ...meta, skillAdoptions: [prov] });
      assert.equal(v2.created, true);
      assert.deepEqual(v2.record.skillAdoptions, [prov]);
      assert.equal(v2.record.hash, configHash(content({ skills: [adopt] })));
      const again = await VersionedConfigStore.open(new FileConfigBackend(dir));
      assert.deepEqual(again.current('ada')!.skillAdoptions, [prov]);
      assert.equal(again.history('ada')[0].skillAdoptions, undefined);
      assert.deepEqual(adoptionProvenance(again, 'ada', 'tavily-search'), prov);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records provenance only with a real configuration change: re-applying an adoption the configuration has keeps the first', async () => {
    const dir = tmp();
    try {
      const store = await VersionedConfigStore.open(new FileConfigBackend(dir));
      await store.put(content({ skills: [adopt] }), { ...meta, skillAdoptions: [prov] });
      const again = await store.put(content({ skills: [adopt] }), { ...meta, skillAdoptions: [{ ...prov, approvedBy: 'token:someone-else' }] });
      assert.equal(again.created, false);
      assert.equal(again.record.version, 1);
      assert.equal(again.record.skillAdoptions![0].approvedBy, 'cloudflare:dale@example.com');
      assert.equal(store.history('ada').length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses provenance for an adoption the configuration does not carry', async () => {
    const dir = tmp();
    try {
      const store = await VersionedConfigStore.open(new FileConfigBackend(dir));
      await assert.rejects(store.put(content(), { ...meta, skillAdoptions: [prov] }), /does not adopt it/);
      await assert.rejects(store.put(content({ skills: [{ id: 'tavily-search', version: '0.2.0' }] }), { ...meta, skillAdoptions: [prov] }), /does not adopt it/);
      assert.equal(store.current('ada'), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('finds the provenance of the version now adopted, through later versions that changed something else', async () => {
    const dir = tmp();
    try {
      const store = await VersionedConfigStore.open(new FileConfigBackend(dir));
      assert.equal(adoptionProvenance(store, 'ada', 'tavily-search'), undefined);
      await store.put(content({ skills: [adopt] }), { ...meta, skillAdoptions: [prov] });
      await store.put(content({ skills: [adopt], policy: { routes: ['models', 'tavily'] } }), meta);
      assert.deepEqual(adoptionProvenance(store, 'ada', 'tavily-search'), prov);
      const up = { id: 'tavily-search', version: '0.2.0' };
      await store.put(content({ skills: [up], policy: { routes: ['models', 'tavily'] } }), meta);
      assert.equal(adoptionProvenance(store, 'ada', 'tavily-search'), undefined, 'adopted before provenance was recorded for this version');
      assert.equal(adoptionProvenance(store, 'ada', 'other'), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a change takes the parts it does not author from the latest record, at write time (CF1)', () => {
  const settings = { soul: 'be kind' };
  it('does not put back an older owners list, soul or adoption set, and applies only its own part', async () => {
    const dir = tmp();
    try {
      const store = await VersionedConfigStore.open(new FileConfigBackend(dir));
      await store.put(content(), meta);
      const stale = content(); // read before the two changes below landed
      await store.put(content({ owners: ['token:a'] }), { ...meta, replaces: ['owners'] });
      await store.put(content({ agent: settings }), { ...meta, replaces: ['agent'] });
      await store.put(content({ skills: [{ id: 'notes', version: '1.0.0' } as never] }), { ...meta, replaces: ['skills'] });
      // A policy change built from the stale read: replaces nothing, so all three survive.
      const after = await store.put({ ...stale, policy: { routes: ['models', 'gmail'] } }, { ...meta, replaces: [] });
      assert.equal(after.created, true);
      assert.deepEqual(store.current('ada')!.owners, ['token:a']);
      assert.deepEqual(store.current('ada')!.agent, settings);
      assert.deepEqual(store.current('ada')!.skills.map((s) => s.id), ['notes']);
      assert.deepEqual(store.current('ada')!.policy, { routes: ['models', 'gmail'] });
      // An owners change authors only owners: it cannot clear the soul.
      await store.put(content({ owners: ['token:b'] }), { ...meta, replaces: ['owners'] });
      assert.deepEqual(store.current('ada')!.agent, settings);
      // Without `replaces`, the content is stored exactly as given (every existing caller and test).
      await store.put(content({ owners: ['token:b'] }), meta);
      assert.equal(store.current('ada')!.agent, undefined);
      // S23 (#369): changing skill holds creates a new immutable version and preserves holds on reload.
      const withDefaults = await store.put(
        content({ skills: [{ id: 'mail', version: '1.0.0', holds: { send_email: true, search_mail: false } }] }),
        { ...meta, replaces: ['skills'] },
      );
      assert.equal(withDefaults.created, true);
      const tightened = await store.put(
        content({ skills: [{ id: 'mail', version: '1.0.0', holds: { send_email: true, search_mail: true } }] }),
        { ...meta, replaces: ['skills'] },
      );
      assert.equal(tightened.created, true);
      assert.equal(tightened.record.version, withDefaults.record.version + 1);
      const reopened = await VersionedConfigStore.open(new FileConfigBackend(dir));
      assert.deepEqual(reopened.current('ada')!.skills, [
        { id: 'mail', version: '1.0.0', holds: { send_email: true, search_mail: true } },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
