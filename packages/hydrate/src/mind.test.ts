import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fakeStore, type FakeStore } from '../test/stores.js';
import { pack, unpack } from './archive.js';
import { CONFLICTS_PREFIX, Mind, ORIGINAL_KEY, SNAPSHOT_KEY, openMind } from './mind.js';
import { openObjects, signS3, type ObjectStore } from './objects.js';

const root = mkdtempSync(join(tmpdir(), 'mind-test-'));
after(() => rmSync(root, { recursive: true, force: true }));
const folder = (name = 'd') => mkdtempSync(join(root, `${name}-`));
const file = (dir: string, name: string, text: string | Buffer) => {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), text);
};
/** Adds rows to the notebook in `dir`, leaving them in the write-ahead log as a running agent does. Returns the open database. */
function write(dir: string, ...rows: string[]): DatabaseSync {
  const db = new DatabaseSync(join(dir, 'agent_state.db'));
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS t (x TEXT)');
  for (const r of rows) db.prepare('INSERT INTO t VALUES (?)').run(r);
  return db;
}
function rows(dir: string): string[] {
  const db = new DatabaseSync(join(dir, 'agent_state.db'));
  try {
    assert.equal((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
    return (db.prepare('SELECT x FROM t ORDER BY rowid').all() as Array<{ x: string }>).map((r) => r.x);
  } finally {
    db.close();
  }
}
const keysOf = async (o: ObjectStore, prefix = '') => [...(await o.list(prefix)).keys()].sort();

for (const kind of ['folder', 's3', 'gcs'] as const) {
  describe(`AM6 a memory save never overwrites a newer one (${kind})`, () => {
    let fake: FakeStore | undefined;
    let n = 0;
    before(async () => {
      if (kind !== 'folder') fake = await fakeStore(kind);
    });
    after(() => fake?.close());
    /** A new, empty mind in this kind of store. */
    const fresh = () => {
      const prefix = `minds/agent ${++n}`;
      const store = kind === 'folder' ? { root: join(root, 'store') } : { root: '', uri: fake!.uri };
      const objects = openObjects(store, prefix, { ...process.env, ...fake?.env });
      if (fake) fake.hook = () => undefined;
      return { objects, wake: async (runId = 'run', dir = folder()) => ({ dir, mind: await openMind(store, prefix, dir, { runId, objects }) }) };
    };

    it('AM6 two overlapping runs both write: neither is lost, and the one that lost is told', async () => {
      const { objects, wake } = fresh();
      const first = await wake('r0');
      write(first.dir, 'seed').close();
      assert.equal(await first.mind.save({ files: true }), 'saved');

      const a = await wake('run-a');
      const b = await wake('run-b');
      write(b.dir, 'b1', 'b2').close();
      assert.equal(await b.mind.save({ files: true }), 'saved');
      write(a.dir, 'a1').close();
      assert.equal(await a.mind.save({ files: true }), 'conflict');
      assert.ok(a.mind.conflict);
      write(a.dir, 'a2').close();
      assert.equal(await a.mind.save({ files: true }), 'conflict', 'it keeps saving, beside the current one');

      assert.deepEqual(rows((await wake()).dir), ['seed', 'b1', 'b2']);
      const kept = await keysOf(objects, CONFLICTS_PREFIX);
      assert.equal(kept.length, 1);
      assert.match(kept[0], /run-a/);
      const dir = folder();
      for (const e of await unpack((await objects.get(kept[0])).body)) file(dir, e.name, e.body);
      assert.deepEqual(rows(dir), ['seed', 'a1', 'a2']);
      write(b.dir, 'b3').close();
      assert.equal(await b.mind.save(), 'saved', 'the run that won goes on');
    });

    it('AM6 two first saves at once: one wins and the other is kept', async () => {
      const { objects, wake } = fresh();
      const [a, b] = [await wake('a'), await wake('b')];
      write(a.dir, 'a').close();
      write(b.dir, 'b').close();
      const got = await Promise.all([a.mind.save(), b.mind.save()]);
      assert.deepEqual([...got].sort(), ['conflict', 'saved']);
      assert.equal((await keysOf(objects, CONFLICTS_PREFIX)).length, 1);
    });

    it('AM6 a copy taken while the agent is writing is whole and holds what was committed', async () => {
      const { wake } = fresh();
      const a = await wake();
      const db = write(a.dir, 'one', 'two');
      db.exec('BEGIN');
      db.prepare('INSERT INTO t VALUES (?)').run('not yet');
      assert.equal(await a.mind.save(), 'saved');
      db.exec('COMMIT');
      const b = await wake();
      assert.deepEqual(rows(b.dir), ['one', 'two']);
      assert.equal(await a.mind.save(), 'saved');
      db.close();
      assert.deepEqual(rows((await wake()).dir), ['one', 'two', 'not yet']);
    });

    it('AM6 an older mind is converted once, intact, and the original kept', async () => {
      const { objects, wake } = fresh();
      const old = folder();
      const db = write(old, 'x', 'y');
      for (const f of ['agent_state.db', 'agent_state.db-wal', 'agent_state.db-shm']) await objects.put(f, readFileSync(join(old, f)));
      db.close();
      await objects.put('notes/héllo & (1).md', Buffer.from('note'));
      await objects.put('volumes/2026-07/agent_state.db', Buffer.from('closed'));
      await objects.put('.volume-requests/2026-07.done', Buffer.from(''));
      const before = await objects.get('agent_state.db-wal');

      const a = await wake();
      assert.equal(existsSync(join(a.dir, 'volumes')), false, 'closed volumes are not read on a wake');
      assert.equal(existsSync(join(a.dir, '.volume-requests')), false);
      assert.equal(await a.mind.save({ files: true }), 'saved', 'converted by the first save although nothing changed');
      assert.deepEqual(rows(a.dir), ['x', 'y']);
      const original = await unpack((await objects.get(ORIGINAL_KEY)).body);
      assert.deepEqual(original.map((e) => e.name).sort(), ['agent_state.db', 'agent_state.db-shm', 'agent_state.db-wal', 'notes/héllo & (1).md']);
      assert.deepEqual(original.find((e) => e.name === 'agent_state.db-wal')?.body, before.body);

      const b = await wake();
      assert.deepEqual(rows(b.dir), ['x', 'y']);
      assert.equal(readFileSync(join(b.dir, 'notes/héllo & (1).md'), 'utf8'), 'note');
      write(b.dir, 'z').close();
      await b.mind.save({ files: true });
      assert.deepEqual((await objects.get(ORIGINAL_KEY)).body.length > 0, true);
      assert.deepEqual((await unpack((await objects.get(ORIGINAL_KEY)).body)).map((e) => e.name).sort(), original.map((e) => e.name).sort(), 'kept as it was');
      assert.equal((await objects.get('volumes/2026-07/agent_state.db')).body.toString(), 'closed');
    });

    it('AM6 an agent put back on an earlier image has its recent memory, and what it adds there is not lost', async () => {
      const { objects, wake } = fresh();
      const a = await wake();
      write(a.dir, 'new image').close();
      await a.mind.save({ files: true });
      /** What an earlier image does: copy the files down, work, copy them back, and drop the journals SQLite removed. */
      const older = async (...add: string[]) => {
        const dir = folder('old');
        for (const k of await keysOf(objects)) if (!k.startsWith('volumes/')) file(dir, k, (await objects.get(k)).body);
        if (add.length) write(dir, ...add).close();
        for (const k of readdirSync(dir)) await objects.put(k, readFileSync(join(dir, k)));
        return rows(dir);
      };
      assert.deepEqual(await older('old image'), ['new image', 'old image']);

      const b = await wake('back');
      assert.deepEqual(rows(b.dir), ['new image', 'old image']);
      write(b.dir, 'new again').close();
      assert.equal(await b.mind.save({ files: true }), 'saved');
      assert.equal((await keysOf(objects, CONFLICTS_PREFIX)).length, 1, 'the save it stepped past is kept');
      assert.deepEqual(rows((await wake()).dir), ['new image', 'old image', 'new again']);
      await older(); // it woke and changed nothing
      assert.deepEqual(rows((await wake()).dir), ['new image', 'old image', 'new again']);
      assert.equal((await keysOf(objects, CONFLICTS_PREFIX)).length, 1);
    });

    it('AM6 a write of the older format cut off half way is known as ours: the save stays current', async () => {
      const { objects, wake } = fresh();
      const a = await wake();
      write(a.dir, 'one').close();
      file(a.dir, 'z.md', 'first');
      await a.mind.save({ files: true });
      write(a.dir, 'two').close();
      file(a.dir, 'z.md', 'second');
      const real = objects.put;
      objects.put = async (key, ...rest) => {
        if (key === 'z.md') throw new Error('killed');
        return real(key, ...rest);
      };
      await assert.rejects(a.mind.save({ files: true }), /killed/);
      objects.put = real;
      const b = await wake();
      assert.deepEqual(rows(b.dir), ['one', 'two']);
      assert.equal(readFileSync(join(b.dir, 'z.md'), 'utf8'), 'second');
      assert.equal(await a.mind.save({ files: true }), 'unchanged', 'and the rest follows on the next try');
      assert.equal((await objects.get('z.md')).body.toString(), 'second');
    });

    it('AM6 nothing is sent when nothing changed', async () => {
      const { objects, wake } = fresh();
      const a = await wake();
      write(a.dir, 'one').close();
      await a.mind.save({ files: true });
      const puts: string[] = [];
      const real = objects.put;
      objects.put = async (key, ...rest) => (puts.push(key), real(key, ...rest));
      assert.equal(await a.mind.save({ files: true }), 'unchanged');
      const db = new DatabaseSync(join(a.dir, 'agent_state.db'));
      db.prepare('SELECT * FROM t').all(); // reading is not a change
      assert.equal(await a.mind.save({ files: true }), 'unchanged');
      db.close();
      assert.deepEqual(puts, []);
    });

    it('AM3 a closed volume is saved before the notebook that no longer holds its turns, and fetched on request', async () => {
      const { objects, wake } = fresh();
      const a = await wake();
      file(a.dir, 'volumes/2026-10/agent_state.db', 'just closed');
      write(a.dir, 'fresh page').close();
      const puts: string[] = [];
      const real = objects.put;
      objects.put = async (key, ...rest) => (puts.push(key), real(key, ...rest));
      await a.mind.save();
      assert.ok(puts.indexOf('volumes/2026-10/agent_state.db') < puts.indexOf(SNAPSHOT_KEY));
      const b = await wake();
      assert.equal(existsSync(join(b.dir, 'volumes')), false);
      await b.mind.fetchVolume('2026-10');
      assert.equal(readFileSync(join(b.dir, 'volumes/2026-10/agent_state.db'), 'utf8'), 'just closed');
      puts.length = 0;
      await b.mind.save();
      assert.deepEqual(puts.filter((k) => k.startsWith('volumes/2026')), [], 'a fetched volume is not sent back');
      await assert.rejects(b.mind.fetchVolume('never-closed'), /no volume never-closed/);
      assert.equal(existsSync(join(b.dir, 'volumes/never-closed')), false);
      await assert.rejects(b.mind.fetchVolume('../other-agent'), /invalid volume name/);
      await assert.rejects(b.mind.fetchVolume('.mind'), /invalid volume name/);
    });

    it('AM3 a mind that was not read is never written', async () => {
      const { objects } = fresh();
      const dir = folder();
      write(dir, 'x').close();
      const mind = new Mind({ root: '' }, 'p', dir, { objects });
      await assert.rejects(mind.save(), /was not read/);
      assert.deepEqual(await keysOf(objects), []);
    });
  });
}

for (const kind of ['s3', 'gcs'] as const) {
  describe(`AM6 the object store over the network (${kind})`, () => {
    let fake: FakeStore;
    before(async () => void (fake = await fakeStore(kind)));
    after(() => fake.close());
    const open = async (prefix: string, dir = folder()) => ({ dir, mind: await openMind({ root: '', uri: fake.uri }, prefix, dir, { runId: 'r', objects: openObjects({ root: '', uri: fake.uri }, prefix, fake.env) }) });

    it('AM6 a save whose answer was lost is not taken for another run\'s', async () => {
      const a = await open('lost');
      write(a.dir, '1').close();
      let cut = 1;
      fake.hook = (m, k) => (m === 'PUT' && k.endsWith('snapshot.tgz') && cut-- > 0 ? 'cut' : undefined);
      assert.equal(await a.mind.save(), 'saved');
      write(a.dir, '2').close();
      cut = 1;
      assert.equal(await a.mind.save(), 'saved');
      fake.hook = () => undefined;
      assert.equal(a.mind.conflict, undefined);
      assert.deepEqual(rows((await open('lost')).dir), ['1', '2']);
    });

    it('AM3 a read that fails part way throws and leaves the folder as it was', async () => {
      const a = await open('part');
      write(a.dir, '1').close();
      file(a.dir, 'notes.md', 'n');
      await a.mind.save({ files: true });
      const dir = folder();
      file(dir, 'notes.md', 'mine');
      fake.hook = (m, k) => (m === 'GET' && k.endsWith('snapshot.tgz') ? 403 : undefined);
      await assert.rejects(open('part', dir), /403 Injected/);
      fake.hook = (m) => (m === 'LIST' ? 403 : undefined);
      await assert.rejects(open('part', dir), /403/);
      fake.hook = () => undefined;
      assert.deepEqual(readdirSync(dir), ['notes.md']);
      assert.equal(readFileSync(join(dir, 'notes.md'), 'utf8'), 'mine');
    });

    it('AM6 a save stops at its limit, and the next one goes through', async () => {
      const a = await open('slow');
      write(a.dir, '1').close();
      fake.hook = (m) => (m === 'PUT' ? 'hang' : undefined);
      const t0 = Date.now();
      await assert.rejects(a.mind.save({ signal: AbortSignal.timeout(200) }));
      assert.ok(Date.now() - t0 < 2000);
      fake.hook = () => undefined;
      assert.equal(await a.mind.save(), 'saved');
    });

    it('passing faults are tried again', async () => {
      const a = await open('faults');
      write(a.dir, '1').close();
      let n = 0;
      fake.hook = () => (n++ % 2 === 0 ? 503 : undefined);
      assert.equal(await a.mind.save({ files: true }), 'saved');
      fake.hook = () => undefined;
      assert.deepEqual(rows((await open('faults')).dir), ['1']);
    });
  });
}

describe('requests to S3 are signed as AWS documents', () => {
  const creds = { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' };
  const at = new Date('2013-05-24T00:00:00Z');
  const empty = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  const signature = (method: string, path: string, headers: Record<string, string>, bodySha256 = empty) =>
    signS3({ method, url: `https://examplebucket.s3.amazonaws.com${path}`, headers, bodySha256 }, creds, 'us-east-1', at).authorization.split('Signature=')[1];

  it('matches the published examples for a read, a write and a listing', () => {
    assert.equal(signature('GET', '/test.txt', { Range: 'bytes=0-9' }), 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
    assert.equal(
      signature('PUT', '/test%24file.text', { Date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' }, '44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072'),
      '98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd',
    );
    assert.equal(signature('GET', '/?max-keys=2&prefix=J', {}), '34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7');
  });
});

describe('the archive', () => {
  it('holds long and non-ASCII names, empty files and any size, and opens with tar', async () => {
    const entries = [
      { name: `${'long/'.repeat(30)}ñame.txt`, body: Buffer.from('a') },
      { name: 'empty', body: Buffer.alloc(0) },
      { name: 'block', body: Buffer.alloc(512, 7) },
      { name: 'more', body: Buffer.alloc(100_001, 9) },
    ];
    const packed = await pack(entries);
    assert.deepEqual(await unpack(packed), entries);
    const dir = folder('tar');
    writeFileSync(join(dir, 'm.tgz'), packed);
    const { execFileSync } = await import('node:child_process');
    execFileSync('tar', ['xzf', 'm.tgz'], { cwd: dir });
    assert.equal(readFileSync(join(dir, entries[0].name), 'utf8'), 'a');
  });

  it('AM3 refuses one that is cut short, damaged, or names a file outside the folder', async () => {
    const { gunzipSync, gzipSync } = await import('node:zlib');
    const tar = gunzipSync(await pack([{ name: 'a', body: Buffer.alloc(600, 1) }]));
    await assert.rejects(unpack(gzipSync(tar.subarray(0, 1024))), /cut short|damaged/);
    const bad = Buffer.from(tar);
    bad[0] = 98;
    await assert.rejects(unpack(gzipSync(bad)), /damaged/);
    for (const name of ['../x', '/etc/x', 'a/../../x', 'a//b']) await assert.rejects(unpack(await pack([{ name, body: Buffer.from('x') }])), /should not/);
  });
});
