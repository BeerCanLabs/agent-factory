import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LedgerQueue, type LedgerAnswer, type LedgerQueueOptions } from './ledger-queue.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A control plane that can be down, slow to say yes, or refuse, and counts each eventId once. */
function plane(o: { dedupes?: boolean } = {}) {
  const p = {
    mode: 'up' as 'up' | 'down' | '503' | '400' | 'lost-answer',
    stored: new Map<string, Record<string, unknown>>(),
    arrivals: 0,
    async send(row: Record<string, unknown> & { eventId: string }): Promise<LedgerAnswer> {
      await sleep(1);
      if (p.mode === 'down') throw new Error('ECONNREFUSED');
      if (p.mode === '503') return { status: 503 };
      if (p.mode === '400') return { status: 400 };
      p.arrivals++;
      p.stored.set(row.eventId, row);
      if (p.mode === 'lost-answer') throw new Error('timeout');
      return { status: 201, ...(o.dedupes === false ? {} : { eventId: row.eventId }) };
    },
  };
  return p;
}
const queue = (p: ReturnType<typeof plane>, o: Partial<LedgerQueueOptions> = {}) => new LedgerQueue({ send: (r) => p.send(r), retryMs: 10, maxRetryMs: 20, probeMs: 40, ...o });

describe('E3 ledger rows survive a control-plane restart (GAP-473)', () => {
  it('d4.1 rows written while it is down are stored once each, with their own time, when it is back', async () => {
    const p = plane();
    const q = queue(p);
    await q.write({ n: 0 });
    p.mode = 'down';
    const t0 = Date.now();
    const writes = Array.from({ length: 20 }, (_, n) => q.write({ n: n + 1 }));
    await sleep(60);
    assert.equal(q.available(), false, 'new calls are refused meanwhile');
    p.mode = '503';
    await sleep(40);
    p.mode = 'up';
    await Promise.all(writes);
    assert.equal(p.stored.size, 21);
    assert.equal(q.available(), true);
    for (const r of p.stored.values()) assert.ok(Date.parse(String(r.occurredAt)) <= t0 + 20, 'its own time, not the time it was delivered');
  });
  it('a row stored without an answer is sent again under the same id', async () => {
    const p = plane();
    const q = queue(p);
    await q.write({});
    p.mode = 'lost-answer';
    const w = q.write({ n: 1 });
    await sleep(15);
    p.mode = 'up';
    await w;
    assert.equal(p.stored.size, 2);
    assert.ok(p.arrivals > 2);
  });
  it('a control plane that does not count repeats once gets each row once, and the caller is told', async () => {
    const p = plane({ dedupes: false });
    const q = queue(p);
    await q.write({});
    p.mode = 'lost-answer';
    await assert.rejects(q.write({ n: 1 }), /timeout/);
    await sleep(70);
    assert.equal(p.arrivals, 2);
    assert.equal(q.available(), true, 'after a while one call may find out whether it is back');
  });
  it('a refused row is not kept and pauses nothing', async () => {
    const p = plane();
    const q = queue(p);
    await q.write({});
    p.mode = '400';
    await assert.rejects(q.write({}), /refused the ledger row: 400/);
    assert.equal(q.available(), true);
  });
  it('d4.2 a full queue refuses new calls and says so for a row it cannot keep', async () => {
    const p = plane();
    const q = queue(p, { maxRows: 3 });
    await q.write({});
    p.mode = 'down';
    const kept = Array.from({ length: 3 }, () => q.write({}));
    await sleep(10);
    assert.equal(q.available(), false);
    await assert.rejects(q.write({}), /queue is full/);
    p.mode = 'up';
    await Promise.all(kept);
    assert.equal(p.stored.size, 4);
  });
});
