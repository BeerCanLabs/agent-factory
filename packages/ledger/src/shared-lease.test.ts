import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { Checkpointer, FileLedger, GcsLeaseStore, LedgerFencedError, SharedLease, type LeaseStore, type SharedLeaseOptions, type SharedLeaseRecord } from './index.js';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

class MemoryStore implements LeaseStore {
  readonly description = 'memory';
  record?: SharedLeaseRecord;
  tag = '';
  at = 0;
  down = false;
  private n = 0;
  async read() {
    if (this.down) throw new Error('unreachable');
    return { ...(this.record ? { record: structuredClone(this.record) } : {}), tag: this.tag, ageMs: performance.now() - this.at };
  }
  async write(record: SharedLeaseRecord, tag: string) {
    if (this.down) throw new Error('unreachable');
    if (tag !== this.tag) return undefined;
    this.record = structuredClone(record);
    this.at = performance.now();
    return (this.tag = String(++this.n));
  }
}
const fast = { ttlMs: 600, pollMs: 10 };
const lease = (store: LeaseStore, holder: string, o: SharedLeaseOptions = {}) => new SharedLease(store, { ...fast, holder, ...o });

describe('LG1 the shared lease', () => {
  it('two starters on a free lease: one holds it', async () => {
    const store = new MemoryStore();
    const [a, b] = [lease(store, 'a'), lease(store, 'b')];
    void a.acquire();
    void b.acquire();
    await sleep(50);
    assert.equal(Number(a.held) + Number(b.held), 1);
    await (a.held ? a : b).release();
    await sleep(50);
  });

  it('the second waits, the first hands over when it has finished, and then holds nothing', async () => {
    const store = new MemoryStore();
    const order: string[] = [];
    const a: SharedLease = lease(store, 'a', { release: 'r1', onHandOver: (to) => void (async () => {
      order.push(`asked by ${to}`);
      assert.equal(a.held, true, 'still the writer while it ships its last rows');
      await sleep(100);
      order.push('released');
      await a.release();
    })() });
    await a.acquire();
    a.keepAlive();
    const b = lease(store, 'b', { release: 'r2' });
    const got = b.acquire().then(() => order.push('b holds'));
    await sleep(60);
    assert.equal(b.held, false);
    await got;
    assert.deepEqual(order, ['asked by b', 'released', 'b holds']);
    assert.equal(a.held, false);
    assert.equal(await a.renew(), false);
    // The release that handed over is started again: it does not take the lease back from its successor.
    let asked = false;
    const c = lease(store, 'c', { release: 'r1' });
    void c.acquire();
    await sleep(100);
    asked = store.record?.wanted !== undefined;
    assert.equal(asked, false);
    assert.equal(b.held, true);
    await b.release();
    await sleep(50);
    assert.equal(c.held, true, 'it takes a lease that is free');
  });

  it('a crashed holder\'s lease is taken after the TTL, not before', async () => {
    const store = new MemoryStore();
    await lease(store, 'a').acquire();
    const b = lease(store, 'b');
    const start = performance.now();
    await b.acquire();
    assert.ok(performance.now() - start >= 590);
  });

  it('a holder that cannot renew stops counting itself the holder by the end of the TTL', async () => {
    const store = new MemoryStore();
    let why = '';
    const a = lease(store, 'a', { onLost: (w) => (why = w) });
    await a.acquire();
    a.keepAlive();
    store.down = true;
    await sleep(300);
    assert.equal(a.held, true);
    await sleep(600);
    assert.equal(a.held, false);
    assert.match(why, /could not be renewed/);
  });

  it('a writer that lost its lease cannot append or checkpoint', async () => {
    const store = new MemoryStore();
    const a = lease(store, 'a');
    await a.acquire();
    const path = join(mkdtempSync(join(tmpdir(), 'fence-')), 'l.jsonl');
    const ledger = new FileLedger(path, { mayWrite: () => a.held });
    ledger.append({ agentId: 'a', type: 'action' });
    const shipped: number[] = [];
    const c = new Checkpointer(ledger, { list: async () => [], write: async (x) => void shipped.push(x.toSeq) }, { mayWrite: () => a.renew() });
    await c.init();
    await c.flush();
    ledger.append({ agentId: 'a', type: 'action' });
    const cur = await store.read();
    await store.write({ holder: 'b' }, cur.tag);
    await assert.rejects(c.flush(), LedgerFencedError);
    assert.deepEqual(shipped, [1]);
    const before = readFileSync(path, 'utf8');
    assert.throws(() => ledger.append({ agentId: 'a', type: 'action' }), LedgerFencedError);
    assert.equal(readFileSync(path, 'utf8'), before);
  });

  it('the Cloud Storage store writes only at the generation it read', async () => {
    let gen = 0;
    let body = '';
    const urls: string[] = [];
    const fake = (async (url: string, init?: RequestInit) => {
      urls.push(url);
      const u = new URL(url);
      if (init?.method === 'POST') {
        if (u.searchParams.get('ifGenerationMatch') !== String(gen)) return new Response('', { status: 412 });
        gen += 1;
        body = String(init.body);
        return Response.json({ generation: String(gen) });
      }
      if (!gen) return new Response('', { status: 404 });
      if (u.searchParams.get('alt') === 'media') return new Response(body);
      return Response.json({ generation: String(gen), updated: '2026-01-01T00:00:00Z' }, { headers: { date: 'Thu, 01 Jan 2026 00:00:12 GMT' } });
    }) as unknown as typeof fetch;
    const s = new GcsLeaseStore('gcs://state/control/ledger.lease', { fetch: fake, getAccessToken: async () => 't', apiEndpoint: 'http://gcs' });
    assert.deepEqual(await s.read(), { tag: '', ageMs: 0 });
    assert.equal(await s.write({ holder: 'a' }, ''), '1');
    assert.equal(await s.write({ holder: 'b' }, ''), undefined);
    assert.deepEqual(await s.read(), { record: { holder: 'a' }, tag: '1', ageMs: 12_000 });
    assert.ok(urls.every((u) => u.startsWith('http://gcs/') && u.includes('control%2Fledger.lease')));
  });
});
