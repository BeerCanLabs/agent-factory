import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archivePath, Checkpointer, FileCheckpointSink, FileLedger, LedgerRangeError, openLedger, readSegment, rowHash, type OpenLedgerOptions, type SegmentRecord } from './index.js';

const dir = () => mkdtempSync(join(tmpdir(), 'seal-'));
const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');
const usd = (l: FileLedger, month = '') => [...l.replay({ types: ['llm'] })].filter((r) => r.timestamp.startsWith(month)).reduce((n, r) => n + (r.costUsd ?? 0), 0);

/** A ledger whose clock the test sets. */
function rig(sealRows = 1_000_000) {
  const root = dir();
  const path = join(root, 'ledger.jsonl');
  let at = new Date('2026-10-05T00:00:00.000Z');
  const sinkOf = (record: SegmentRecord | undefined) => new FileCheckpointSink(join(root, 'worm', `s${record?.segment ?? 1}`));
  const opts: OpenLedgerOptions = { now: () => at, sinkOf, sealRows };
  const open = async () => {
    const o = await openLedger(path, opts);
    assert.ok(o.store, JSON.stringify(o.check));
    return o.store!;
  };
  return {
    root, path, open, opts, sinkOf,
    set: (iso: string) => (at = new Date(iso)),
    spend: (l: FileLedger, n: number, agentId = 'ada') => { for (let i = 0; i < n; i++) l.append({ timestamp: at.toISOString(), agentId, type: 'llm', costUsd: 1 }); },
    act: (l: FileLedger, action: string, more: Record<string, unknown> = {}) => l.append({ timestamp: at.toISOString(), agentId: 'ada', type: 'action', action, ...more }),
  };
}

describe('LG2 segments sealed on a plan', () => {
  it('a roll changes no total and no fact; the closed file is unchanged and the chain runs through every segment', async () => {
    const r = rig();
    const l = await r.open();
    r.act(l, 'SETUP_CODE_CONSUMED:x');
    r.spend(l, 5);
    assert.equal(l.sealDue(), undefined);
    assert.equal(l.sealDue(6), 'full');
    const bytes = sha(r.path);
    const head = l.head();
    const record = l.seal();
    assert.equal(sha(archivePath(r.path, 1)), bytes);
    const first = l.live()[0];
    assert.deepEqual([first.seq, first.prevHash, first.action, first.payloadSha256], [head.seq + 1, head.hash, 'LEDGER_SEGMENT_SEALED', bytes]);
    assert.equal(record.genesis, head.hash);
    r.spend(l, 2);
    for (const x of [l, await r.open()]) {
      assert.equal(usd(x), 7);
      assert.equal(x.size, 9);
      assert.equal(x.seen('SETUP_CODE_CONSUMED:x'), true);
      assert.deepEqual(x.query().map((e) => e.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
      assert.equal(x.verify().ok, true);
      const all = await x.verifyAll();
      assert.deepEqual([all.ok, all.rows, all.segments.map((s) => s.segment)], [true, 9, [1, 2]]);
      assert.equal(all.head, x.head().hash);
    }
  });

  it('a change anywhere in a sealed segment is found, and named', async () => {
    const r = rig();
    const l = await r.open();
    r.spend(l, 5);
    l.seal();
    r.spend(l, 5);
    l.seal();
    r.spend(l, 1);
    const archive = archivePath(r.path, 1);
    const good = readFileSync(archive, 'utf8');
    writeFileSync(archive, good.replace('"costUsd":1', '"costUsd":0'));
    const all = await (await r.open()).verifyAll();
    assert.equal(all.ok, false);
    assert.deepEqual(all.segments.filter((s) => !s.ok).map((s) => s.segment), [1]);

    // Rewritten with every hash made right again: the next segment no longer continues it.
    const rows = good.trim().split('\n').map((x) => JSON.parse(x) as Record<string, unknown>);
    let prev = '0'.repeat(64);
    const forged = rows.map(({ hash: _h, ...b }) => { const body = { ...b, costUsd: 0, prevHash: prev } as never; prev = rowHash(prev, body); return JSON.stringify({ ...(body as object), hash: prev }); });
    writeFileSync(archive, `${forged.join('\n')}\n`);
    rmSync(join(r.root, 'ledger.segment-1.digest.json'));
    rmSync(join(r.root, 'ledger.jsonl.segment-2.json'));
    assert.equal((await (await r.open()).verifyAll()).ok, false);
  });

  it('a month that ended while stopped is sealed at the next start; last month stays readable, older months keep their facts', async () => {
    const r = rig();
    let l = await r.open();
    r.act(l, 'PAUSE');
    r.spend(l, 3);
    r.set('2026-11-10T00:00:00.000Z');
    l = await r.open();
    assert.equal(readSegment(r.path)?.segment, 2);
    r.spend(l, 10);
    r.set('2026-12-20T00:00:00.000Z');
    l = await r.open();
    assert.equal(readSegment(r.path)?.segment, 3);
    r.spend(l, 100);
    for (const x of [l, await r.open()]) {
      assert.deepEqual([usd(x, '2026-12'), usd(x, '2026-11'), usd(x, '2026-10')], [100, 10, 0], 'October is not replayed, and nothing asks for it');
      const held = x.query();
      assert.equal(held.filter((e) => e.type === 'llm').length, 100, 'only this month is held in memory');
      assert.ok(held.some((e) => e.action === 'PAUSE'), 'with the latest row of each older action');
      assert.equal(x.query({ from: '2026-10-01', to: '2026-10-31' }).length, 4, 'an older range is read from the archive');
      assert.deepEqual(x.query({ from: '2026-10-01', limit: 2, offset: 3 }).map((e) => e.seq), [4, 5]);
      assert.equal(x.query({ from: '2026-10-01' }).length, x.size);
      assert.equal((await x.verifyAll()).ok, true);
    }
  });

  it('every row is in the write-once store before the file moves, and each segment verifies against its own checkpoints', async () => {
    const r = rig(4);
    let l = await r.open();
    r.spend(l, 3);
    const c = new Checkpointer(l, r.sinkOf(undefined));
    await c.init();
    await c.flush();
    r.spend(l, 3);
    l = await r.open(); // six rows: due, and three of them not shipped yet
    assert.equal(readSegment(r.path)?.segment, 2);
    assert.equal((await r.sinkOf(undefined).readAllRows!()).length, 6);
    const c2 = new Checkpointer(l, r.sinkOf(readSegment(r.path)));
    await c2.init();
    r.spend(l, 1);
    await c2.drain();
    assert.equal((await r.sinkOf(readSegment(r.path)).list()).at(-1)?.toSeq, 8);
    const all = await l.verifyAll((n) => r.sinkOf({ segment: n } as SegmentRecord).list());
    assert.equal(all.ok, true);

    // The archive is gone (a disk that does not outlive the instance): the copy still answers for this month.
    rmSync(archivePath(r.path, 1));
    rmSync(join(r.root, 'ledger.segment-1.digest.json'));
    const o = await openLedger(r.path, { ...r.opts, copyOf: (n) => r.sinkOf({ segment: n } as SegmentRecord) });
    assert.equal(usd(o.store!), 7);
    assert.equal(o.store!.size, 8);
  });

  it('a recovery after a seal, and a seal after a recovery, keep every total', async () => {
    const { recoverFailedLedger } = await import('./index.js');
    const r = rig();
    let l = await r.open();
    r.act(l, 'AUTH_CUTOVER');
    r.spend(l, 3);
    l.seal();
    r.spend(l, 4);
    writeFileSync(r.path, readFileSync(r.path, 'utf8') + '{"torn":');
    const failed = await openLedger(r.path, r.opts);
    assert.equal(failed.store, undefined);
    recoverFailedLedger(r.path, { failedAtSeq: 1, failure: 'x' });
    l = await r.open();
    assert.equal(usd(l), 7);
    r.spend(l, 5);
    l.seal();
    r.spend(l, 1);
    for (const x of [l, await r.open()]) {
      assert.equal(usd(x), 13);
      assert.equal(x.seen('AUTH_CUTOVER'), true);
      assert.equal(x.query().filter((e) => e.type === 'llm').length, 6, 'a query is about the chain since the recovery, as before');
      assert.equal((await x.verifyAll()).ok, true, 'the recovered file is evidence, not a failure');
    }
  });

  it('a start cut short at any step of a seal is finished by the next', async () => {
    const r = rig();
    const l = await r.open();
    r.spend(l, 3);
    l.seal();
    copyFileSync(archivePath(r.path, 1), r.path); // recorded, not yet moved, no first row
    rmSync(archivePath(r.path, 1));
    const again = await r.open();
    assert.ok(existsSync(archivePath(r.path, 1)));
    assert.equal(again.live()[0].action, 'LEDGER_SEGMENT_SEALED');
    assert.equal(usd(again), 3);
    assert.equal((await again.verifyAll()).ok, true);
  });

  it('rows added, shipped and sealed while the check runs are not reported as damage', async () => {
    const r = rig();
    const l = await r.open();
    r.spend(l, 30_000);
    const sink = r.sinkOf(undefined);
    const c = new Checkpointer(l, sink);
    await c.init();
    await c.drain();
    let grown = 0;
    const checking = l.verifyAll(async (n) => {
      const anchors = await r.sinkOf({ segment: n } as SegmentRecord).list();
      r.spend(l, 5);
      await c.drain();
      if (grown++ === 0) c.continueIn(r.sinkOf(l.seal()));
      return anchors;
    });
    const all = await checking;
    assert.deepEqual(all.segments.filter((s) => !s.ok), []);
    assert.equal(all.segments.length, 2);
  });

  it('recent event ids stay readable through a seal and a restart, so a row sent again is recognised', async () => {
    const r = rig();
    const l = await r.open();
    l.append({ timestamp: '2026-10-05T00:00:00.000Z', agentId: 'ada', type: 'llm', actor: 'run:ada', costUsd: 1, eventId: 'ev-1' });
    const reader = l.head().seq;
    l.append({ timestamp: '2026-10-05T00:00:00.000Z', agentId: 'ada', type: 'llm', actor: 'run:ada', costUsd: 1, eventId: 'ev-2' });
    l.seal();
    const ids = (rows: Iterable<{ eventId?: string }>) => [...rows].flatMap((x) => x.eventId ?? []);
    assert.deepEqual(ids(l.since(reader)), ['ev-2'], 'a reader that had not caught up before the seal misses nothing');
    assert.deepEqual(ids((await r.open()).since(0)), ['ev-1', 'ev-2']);
    r.set('2026-11-02T00:00:00.000Z'); // two days into the next month, after another seal
    l.append({ timestamp: '2026-10-31T00:00:00.000Z', agentId: 'ada', type: 'llm', actor: 'run:ada', costUsd: 1, eventId: 'ev-3' });
    const next = await r.open();
    assert.ok(ids(next.since(0)).includes('ev-3'), 'at least a week is held');
    assert.equal(next.live().length, 1, 'and only the live segment is checkpointed');

    // Even across a recovery, which starts a chain of its own.
    writeFileSync(r.path, readFileSync(r.path, 'utf8') + '{"torn":');
    const { recoverFailedLedger } = await import('./index.js');
    recoverFailedLedger(r.path, { failedAtSeq: 1, failure: 'x' });
    assert.ok(ids((await r.open()).replay({ from: '2026-10-26' })).includes('ev-3'));
  });

  it('a start without the ledger\'s disk reads one merged object and the checkpoints after it', async () => {
    const r = rig();
    const l = await r.open();
    const sink = r.sinkOf(undefined);
    const c = new Checkpointer(l, sink);
    await c.init();
    for (let i = 0; i < 5; i++) (r.spend(l, 2), await c.flush());
    await c.merge();
    r.spend(l, 1);
    await c.flush();
    const at = join(r.root, 'worm', 's1');
    const names = readdirSync(at);
    assert.equal((await sink.list()).length, 6, 'the checkpoints stay, and are still what a chain is verified against');
    const merged = names.find((n) => n.startsWith('merged-'))!;
    const text = readFileSync(join(at, merged), 'utf8');
    const parse = (rows: string[]) => rows.map((x) => (JSON.parse(x) as { seq: number }).seq);
    const all = Array.from({ length: 11 }, (_, i) => i + 1);
    // Checkpoints the merged object covers are not read: here they are unreadable.
    const covered = names.filter((n) => n.startsWith('ckpt-')).sort().slice(0, 5);
    const kept = covered.map((n) => readFileSync(join(at, n), 'utf8'));
    for (const n of covered) writeFileSync(join(at, n), '');
    assert.deepEqual(parse(await sink.readAllRows()), all);
    covered.forEach((n, i) => writeFileSync(join(at, n), kept[i]));
    // A merged object that is not whole is set aside.
    writeFileSync(join(at, merged), text.slice(0, text.length / 2));
    const error = console.error;
    console.error = () => {};
    try {
      assert.deepEqual(parse(await sink.readAllRows()), all);
    } finally {
      console.error = error;
    }
  });

  it('a segment sealed at start is merged too', async () => {
    const r = rig();
    r.spend(await r.open(), 3);
    r.set('2026-11-10T00:00:00.000Z');
    await r.open();
    assert.equal(await r.sinkOf(undefined).mergedTo(), 3);
  });

  it('a range too large to hold is refused, a page of it is not', async () => {
    const r = rig();
    const l = await r.open();
    const big = join(r.root, 'ledger.jsonl');
    let prev = l.head();
    const lines: string[] = [];
    for (let i = 0; i < 250_010; i++) {
      const body = { timestamp: '2026-08-01T00:00:00.000Z', agentId: 'a', type: 'mcp', seq: prev.seq + 1, prevHash: prev.hash };
      prev = { seq: body.seq, hash: rowHash(prev.hash, body as never) };
      lines.push(JSON.stringify({ ...body, hash: prev.hash }));
    }
    writeFileSync(big, `${lines.join('\n')}\n`);
    const x = await r.open();
    assert.equal(readSegment(r.path)?.segment, 2);
    assert.throws(() => x.query({ from: '2026-01-01' }), LedgerRangeError);
    assert.equal(x.query({ from: '2026-01-01', limit: 100, offset: 200_000 })[0].seq, 200_001);
    assert.equal(x.size, 250_011);

    // The same file, opened in a process with a heap far smaller than the ledger.
    rmSync(join(r.root, 'ledger.segment-1.digest.json'));
    const code = `import { openLedger } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
      const o = await openLedger(${JSON.stringify(big)}, { sinkOf: () => undefined, now: () => new Date('2026-10-05T00:00:00.000Z') });
      const v = await o.store.verifyAll(); console.log(JSON.stringify([v.ok, v.rows]));`;
    const small = spawnSync(process.execPath, ['--max-old-space-size=96', '--import', 'tsx', '--input-type=module', '-e', code], { encoding: 'utf8' });
    assert.equal(small.stdout.trim(), '[true,250011]', small.stderr.slice(-500));
    assert.ok(readdirSync(r.root).includes('ledger.segment-1.digest.json'));
  });
});
