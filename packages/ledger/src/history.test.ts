import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archivePath, Checkpointer, FileCheckpointSink, FileLedger, finishArchive, historyGap, hydrateLedgerFromSink, readLedgerHistory, readSegment, recoverFailedLedger, S3CheckpointSink } from './index.js';

const NOW = '2026-12-20T00:00:00.000Z';
const MONTH = '2026-12-01T00:00:00.000Z';
const at = (i: number) => `2026-12-${String(1 + (i % 19)).padStart(2, '0')}T00:00:00.000Z`;

function segmentOf(n: number) {
  const dir = mkdtempSync(join(tmpdir(), 'hist-'));
  const path = join(dir, 'ledger.jsonl');
  const l = new FileLedger(path);
  l.append({ timestamp: at(0), agentId: 'control-plane', type: 'action', action: 'AUTH_CUTOVER' });
  for (let i = 0; i < n; i++) l.append({ timestamp: at(i), agentId: 'ada', type: 'llm', costUsd: 1 });
  return { dir, path, ledger: l };
}
const recover = (path: string) => {
  const v = new FileLedger(path, { genesis: readSegment(path)?.genesis }).verify();
  assert.equal(v.ok, false);
  recoverFailedLedger(path, { failedAtSeq: v.ok ? 0 : v.firstBadSeq, failure: 'x' });
};
const open = async (path: string, opts: Parameters<typeof readLedgerHistory>[1] = {}) => {
  const history = await readLedgerHistory(path, { since: MONTH, ...opts });
  return { history, ledger: new FileLedger(path, { genesis: readSegment(path)?.genesis, history }) };
};
const usd = (l: FileLedger) => [...l.replay({ types: ['llm'] })].reduce((n, r) => n + (r.costUsd ?? 0), 0);

describe('LG3 limits survive recovery', () => {
  it('a torn last line: spend and one-time facts are what they were, and the archive is unchanged', async () => {
    const { path } = segmentOf(40);
    writeFileSync(path, readFileSync(path, 'utf8') + '{"torn":');
    const bytes = readFileSync(path);
    recover(path);
    const { ledger, history } = await open(path);
    assert.equal(usd(ledger), 40);
    assert.equal(ledger.size, 0, 'the live segment is still its own');
    assert.equal(ledger.seen('AUTH_CUTOVER'), true);
    assert.equal(ledger.seen('AUTH_CUTOVER', 'control-plane'), true);
    assert.equal(ledger.seen('AUTH_CUTOVER', 'ada'), false);
    assert.equal(historyGap(history, MONTH), undefined);
    assert.deepEqual(readFileSync(archivePath(path, 1)), bytes);
  });

  it('damage in the middle: the calls recorded after it still count', async () => {
    const { path } = segmentOf(40);
    const lines = readFileSync(path, 'utf8').split('\n');
    lines[10] = lines[10].slice(0, 30);
    writeFileSync(path, lines.join('\n'));
    recover(path);
    const { ledger, history } = await open(path);
    assert.equal(usd(ledger), 39, 'all but the unreadable row');
    assert.equal(history.segments[0].rows, 10);
    assert.equal(history.segments[0].unverified, 30);
  });

  it('the write-once copy supplies the row the archive lost', async () => {
    const { dir, path, ledger } = segmentOf(40);
    const sink = new FileCheckpointSink(join(dir, 'worm'));
    const c = new Checkpointer(ledger, sink);
    await c.init();
    await c.flush();
    const lines = readFileSync(path, 'utf8').split('\n');
    lines[10] = '';
    writeFileSync(path, lines.join('\n'));
    recover(path);
    assert.equal(usd((await open(path, { copyOf: () => sink })).ledger), 40);
    rmSync(archivePath(path, 1));
    assert.equal(usd((await open(path, { copyOf: () => sink })).ledger), 40, 'also when the archive is gone');
  });

  it('the write-once copy on S3 answers for a closed segment, and never fills in a live file', async () => {
    const { path, ledger } = segmentOf(10);
    const objects = new Map<string, string>();
    const sink = new S3CheckpointSink('s3://b/ledger', 1, async (args) => {
      if (args[1] === 'put-object') objects.set(args[args.indexOf('--key') + 1], readFileSync(args[args.indexOf('--body') + 1], 'utf8'));
      return '{}';
    }, { listKeys: async (_b, prefix) => [...objects.keys()].filter((k) => k.startsWith(prefix)), getText: async (_b, k) => objects.get(k)! });
    const c = new Checkpointer(ledger, sink);
    await c.init();
    await c.flush();
    assert.equal(await hydrateLedgerFromSink(join(path, '..', 'other.jsonl'), sink), 0);
    writeFileSync(path, 'x\ny\n');
    recover(path);
    assert.equal(usd((await open(path, { copyOf: () => sink })).ledger), 10);
  });

  it('two recoveries: every segment counts, in order', async () => {
    const { path } = segmentOf(5);
    writeFileSync(path, readFileSync(path, 'utf8') + 'x\n');
    recover(path);
    const second = (await open(path)).ledger;
    for (let i = 0; i < 3; i++) second.append({ timestamp: at(i), agentId: 'ada', type: 'llm', costUsd: 10 });
    writeFileSync(path, readFileSync(path, 'utf8') + 'x\n');
    recover(path);
    const { ledger, history } = await open(path);
    assert.deepEqual(history.segments.map((s) => s.segment), [1, 2]);
    assert.equal(usd(ledger), 35);
  });

  it('an altered or missing archive with no copy is a gap this month, and not for a month it did not reach', async () => {
    for (const damage of ['alter', 'remove'] as const) {
      const { path } = segmentOf(5);
      writeFileSync(path, readFileSync(path, 'utf8') + 'x\n');
      recover(path);
      if (damage === 'alter') writeFileSync(archivePath(path, 1), readFileSync(archivePath(path, 1), 'utf8').replace('"costUsd":1', '"costUsd":0'));
      else rmSync(archivePath(path, 1));
      const { history, ledger } = await open(path);
      assert.match(historyGap(history, MONTH) ?? '', damage === 'alter' ? /changed after/ : /missing/);
      assert.equal(historyGap(history, '2999-01-01T00:00:00.000Z'), undefined);
      if (damage === 'alter') assert.equal(usd(ledger), 4, 'what can be read still counts');
    }
  });

  it('a start interrupted before the old file was moved is finished on the next one', async () => {
    const { path } = segmentOf(5);
    writeFileSync(path, readFileSync(path, 'utf8') + 'x\n');
    recover(path);
    copyFileSync(archivePath(path, 1), path);
    rmSync(archivePath(path, 1));
    const sha = createHash('sha256').update(readFileSync(path)).digest('hex');
    finishArchive(path);
    assert.equal(existsSync(path), false);
    assert.equal(createHash('sha256').update(readFileSync(archivePath(path, 1))).digest('hex'), sha);
    assert.equal(usd((await open(path)).ledger), 5);
    const live = (await open(path)).ledger;
    live.append({ timestamp: NOW, agentId: 'ada', type: 'llm', costUsd: 1 });
    finishArchive(path);
    assert.equal(existsSync(path), true, 'a live segment is never moved');
  });

  it('the recovery row keeps the totals it was given, and nothing else', () => {
    const { ledger } = segmentOf(0);
    const row = ledger.append({
      agentId: 'factory', type: 'action', action: 'LEDGER_RECOVERY',
      carried: { day: '2026-12-20', month: 'x', verifiedRows: 3, unverifiedRows: 1, note: 'text', agents: { ada: { dayUsd: 1, monthUsd: 2.5, extra: 'y' }, 'bad id': { dayUsd: 1 }, bob: { dayUsd: -1, monthUsd: 'x' } } },
    });
    assert.deepEqual(row.carried, { day: '2026-12-20', month: '2026-12', verifiedRows: 3, unverifiedRows: 1, agents: { ada: { dayUsd: 1, monthUsd: 2.5 }, bob: { dayUsd: 0, monthUsd: 0 } } });
    assert.equal(ledger.verify().ok, true);
  });
});
