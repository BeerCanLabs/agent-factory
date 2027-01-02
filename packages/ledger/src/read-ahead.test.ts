import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answerStateFilesFrom, fenceStateFiles, GcsReadAhead, LedgerFencedError, StateFile, writeFileAtomic, writeFileOnce } from './index.js';

/** A bucket: objects with generations, listed by prefix and delimiter. */
function bucket(objects: Record<string, string>, { header = true } = {}) {
  let last = 0;
  const held = new Map(Object.entries(objects).map(([name, text]) => [name, { text, generation: String(++last) }]));
  const asked: string[] = [];
  const fetchFn = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const name = url.pathname.split('/o/')[1];
    asked.push(`${init?.method ?? 'GET'} ${name ? decodeURIComponent(name) : `?${url.searchParams.get('prefix') ?? url.searchParams.get('name')}`}`);
    if (init?.method === 'POST') return (held.set(url.searchParams.get('name')!, { text: String(init.body), generation: String(++last) }), Response.json({ generation: String(last) }));
    if (name === undefined) {
      const prefix = url.searchParams.get('prefix') ?? '';
      const under = [...held].filter(([n]) => n.startsWith(prefix));
      const deep = (n: string) => url.searchParams.get('delimiter') === '/' && n.slice(prefix.length).includes('/');
      return Response.json({
        items: under.filter(([n]) => !deep(n)).map(([n, o]) => ({ name: n, generation: o.generation })),
        prefixes: [...new Set(under.filter(([n]) => deep(n)).map(([n]) => `${prefix}${n.slice(prefix.length).split('/')[0]}/`))],
      });
    }
    const o = held.get(decodeURIComponent(name));
    if (!o) return new Response('', { status: 404 });
    if (url.searchParams.get('ifGenerationNotMatch') === o.generation) return new Response(null, { status: 304 });
    return new Response(o.text, { headers: header ? { 'x-goog-generation': o.generation } : {} });
  }) as typeof fetch;
  return { fetchFn, asked, put: (name: string, text: string) => held.set(name, { text, generation: String(++last) }), remove: (name: string) => held.delete(name) };
}
const API = 'http://store/storage/v1/b/state/o';
const reader = (b: ReturnType<typeof bucket>, mayWrite?: () => boolean) => new GcsReadAhead({ fetch: b.fetchFn, getAccessToken: async () => 't', apiEndpoint: 'http://store', ...(mayWrite ? { mayWrite } : {}) });

describe('LG1 what a waiting instance read ahead', () => {
  afterEach(() => (fenceStateFiles(undefined), answerStateFilesFrom()));

  for (const header of [true, false]) {
    it(`after the handover only what changed is read again, whatever changed and however late (generation ${header ? 'in the answer' : 'only in the listing'})`, async () => {
      const b = bucket({ 'policies/a.json': 'a1', 'policies/b.json': 'b1', 'gone.json': 'g', 'runs/r.json': 'r', 'policies/notes.txt': 'n' }, { header });
      const ahead = reader(b);
      const before = await ahead.documents('gcs://state', '/data', ['runs']);
      assert.deepEqual([...before.keys()].sort(), ['/data/gone.json', '/data/policies/a.json', '/data/policies/b.json']);
      b.put('policies/a.json', 'a2');
      b.put('policies/c.json', 'c1');
      b.remove('gone.json');
      ahead.takeOver();
      b.asked.length = 0;
      const after = await ahead.documents('gcs://state', '/data', ['runs']);
      assert.deepEqual([...after].sort(), [['/data/policies/a.json', 'a2'], ['/data/policies/b.json', 'b1'], ['/data/policies/c.json', 'c1']]);
      assert.deepEqual(b.asked.filter((x) => !x.startsWith('GET ?')).sort(), ['GET policies/a.json', 'GET policies/c.json']);
      assert.deepEqual(ahead.counts, { unchanged: 1, read: 2 });
    });
  }

  it('a listing from before the handover proves nothing: a document read by name is asked for again', async () => {
    const b = bucket({ 'current.json': '1' });
    const ahead = reader(b);
    const read = async () => (await ahead.fetch(`${API}/current.json?alt=media`)).text();
    await ahead.fetch(`${API}?prefix=`);
    assert.equal(await read(), '1');
    ahead.takeOver();
    assert.equal(await read(), '1');
    assert.equal(ahead.counts.unchanged, 1);
    b.put('current.json', '2');
    assert.equal(await read(), '2');
    await ahead.fetch(`http://store/upload/storage/v1/b/state/o?uploadType=media&name=current.json`, { method: 'POST', body: '3' });
    assert.equal(await read(), '3', 'its own write is never hidden');
    b.remove('current.json');
    assert.equal((await ahead.fetch(`${API}/current.json?alt=media`)).status, 404);
    ahead.done();
    b.put('current.json', '4');
    assert.equal(await read(), '4');
  });

  it('a process that is not the writer changes no document and no state file; it may still read', async () => {
    let writer = false;
    const b = bucket({ 'x.json': '1' });
    const ahead = reader(b, () => writer);
    const upload = () => ahead.fetch('http://store/upload/storage/v1/b/state/o?name=x.json', { method: 'POST', body: '2' });
    await assert.rejects(upload(), LedgerFencedError);
    await assert.rejects(ahead.fetch(`${API}/x.json`, { method: 'DELETE' }), LedgerFencedError);
    const dir = mkdtempSync(join(tmpdir(), 'read-ahead-'));
    try {
      const path = join(dir, 's.json');
      writeFileSync(path, '{"n":1}');
      fenceStateFiles(() => writer);
      const file = new StateFile<{ n: number }>(path);
      assert.deepEqual(file.read(), { n: 1 });
      assert.throws(() => file.write({ n: 2 }), LedgerFencedError);
      assert.throws(() => file.remove(), LedgerFencedError);
      assert.throws(() => writeFileAtomic(join(dir, 'new.json'), 'x'), LedgerFencedError);
      assert.throws(() => writeFileOnce(join(dir, 'new.json'), 'x'), LedgerFencedError);
      assert.equal(readFileSync(path, 'utf8'), '{"n":1}');
      assert.equal(existsSync(join(dir, 'new.json')), false);
      writer = true;
      file.write({ n: 2 });
      assert.equal((await upload()).status, 200);
      assert.deepEqual(file.read(), { n: 2 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a state file is answered from the copy until it is written or removed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'read-ahead-'));
    try {
      const path = join(dir, 's.json');
      answerStateFilesFrom(new Map([[path, '{"n":1}'], [join(dir, 'bad.json'), '{ damaged']]));
      const file = new StateFile<{ n: number }>(path);
      assert.deepEqual(file.read(), { n: 1 });
      const bad = new StateFile(join(dir, 'bad.json'), { report: () => undefined });
      assert.equal(bad.read(), undefined);
      assert.ok(bad.damaged, 'R2: damage is seen in the copy too');
      file.write({ n: 2 });
      assert.deepEqual(file.read(), { n: 2 });
      file.remove();
      assert.equal(file.read(), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
