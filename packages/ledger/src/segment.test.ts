import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileLedger } from './index.js';
import { archiveAndStartSegment, genesisFromLedgerFile, nextRecoverySegment, occupiedSegmentsFromKeys, readSegment, recoverFailedLedger, segmentGenesis, segmentWormUri, writeRestoredSegment } from './segment.js';
import { listLedgerWormKeys } from './checkpoints.js';

describe('ledger segments (LG2: archive, never repair)', () => {
  const damaged = () => {
    const dir = mkdtempSync(join(tmpdir(), 'seg-'));
    const path = join(dir, 'ledger.jsonl');
    const l = new FileLedger(path);
    l.append({ agentId: 'a', type: 'action', action: 'ONE' });
    l.append({ agentId: 'a', type: 'action', action: 'TWO' });
    writeFileSync(path, readFileSync(path, 'utf8') + '{"seq":3,"torn\n}\n'); // a torn row, as concurrent writers produce
    return { dir, path, bytes: readFileSync(path) };
  };

  it('loading a damaged ledger never rewrites the file', () => {
    const { path, bytes } = damaged();
    new FileLedger(path);
    assert.deepEqual(readFileSync(path), bytes);
  });

  it('an unreadable line fails verification instead of being skipped', () => {
    const { path } = damaged();
    const res = new FileLedger(path).verify([]);
    assert.equal(res.ok, false);
    assert.equal(res.ok === false && res.firstBadSeq, 3);
  });

  it('archives the file byte-for-byte and starts a segment whose genesis commits to it', () => {
    const { dir, path, bytes } = damaged();
    const rec = archiveAndStartSegment(path, { failedAtSeq: 3, failure: 'seq gap', reason: 'concurrent writers (GAP-043)' });
    const archive = join(dir, rec.previous.archive);
    assert.deepEqual(readFileSync(archive), bytes, 'archive must be unchanged');
    assert.equal(rec.previous.archiveSha256, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(rec.segment, 2);
    assert.equal(existsSync(path), false);
    const { genesis, ...base } = rec;
    assert.equal(genesis, segmentGenesis(base));
    assert.deepEqual(readSegment(path), rec);

    const next = new FileLedger(path, { genesis });
    const first = next.append({ agentId: 'factory', type: 'action', action: 'LEDGER_RECOVERY', payloadSha256: genesis });
    assert.equal(first.seq, 1);
    assert.equal(first.prevHash, genesis);
    assert.equal(next.verify([]).ok, true);
    // Reopening continues the same segment and still verifies.
    assert.equal(new FileLedger(path, { genesis }).verify([]).ok, true);
  });

  it('refuses without a reason and never overwrites an archive', () => {
    const { path } = damaged();
    assert.throws(() => archiveAndStartSegment(path, { failedAtSeq: 3, failure: 'x', reason: ' ' }));
    archiveAndStartSegment(path, { failedAtSeq: 3, failure: 'x', reason: 'r' });
    writeFileSync(path, 'x\n');
    const rec3 = archiveAndStartSegment(path, { failedAtSeq: 1, failure: 'x', reason: 'r' });
    assert.equal(rec3.segment, 3, 'a second recovery archives segment 2 under its own name');
  });

  it('checkpoints for later segments live under their own prefix', () => {
    const rec = { segment: 2 } as never;
    assert.equal(segmentWormUri('s3://b/ledger', rec), 's3://b/ledger/segment-2');
    assert.equal(segmentWormUri('s3://b/ledger', undefined), 's3://b/ledger');
  });

  it('does not reuse a segment whose write-once prefix already holds checkpoints', async () => {
    assert.deepEqual(occupiedSegmentsFromKeys(['ledger/ckpt-1.jsonl', 'ledger/segment-2/ckpt-000000000001-' + 'a'.repeat(64) + '.jsonl']), [2]);
    assert.equal(nextRecoverySegment(1, [2]), 3);
    assert.equal(nextRecoverySegment(2, [2]), 3);
    const { path } = damaged();
    const rec = archiveAndStartSegment(path, { failedAtSeq: 3, failure: 'seq gap', reason: 'reuse guard' }, undefined, 3);
    assert.equal(rec.segment, 3);
    const dir = mkdtempSync(join(tmpdir(), 'worm-'));
    mkdirSync(join(dir, 'segment-2'));
    writeFileSync(join(dir, 'segment-2', 'ckpt-000000000001-' + 'b'.repeat(64) + '.jsonl'), '{}\n');
    const keys = await listLedgerWormKeys(`file://${dir}`);
    assert.deepEqual(occupiedSegmentsFromKeys(keys), [2]);
  });

  it('recovers a later integrity failure even when a stale recover seq is still set, and never deletes locked checkpoints', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stale-recover-'));
    const path = join(dir, 'ledger.jsonl');
    const worm = join(dir, 'worm');
    mkdirSync(join(worm, 'segment-2'), { recursive: true });
    const locked = join(worm, 'segment-2', 'ckpt-000000000089-' + 'd'.repeat(64) + '.jsonl');
    writeFileSync(locked, '{"toSeq":89}\n');
    const ledger = new FileLedger(path);
    for (let i = 1; i <= 40; i++) ledger.append({ agentId: 'a', type: 'action', action: `ROW${i}` });
    writeFileSync(path, readFileSync(path, 'utf8').split('\n').slice(0, 31).join('\n') + '\n');
    const check = new FileLedger(path).verify([{ toSeq: 89, hash: 'e'.repeat(64) }]);
    assert.equal(check.ok, false);
    assert.equal(check.ok === false && check.firstBadSeq, 32);
    const staleSeq = '1';
    assert.notEqual(staleSeq, String(check.ok === false && check.firstBadSeq));
    const rec = recoverFailedLedger(path, { failedAtSeq: 32, failure: check.ok === false ? check.reason : '' }, [2]);
    assert.equal(rec.segment, 3);
    assert.equal(rec.previous.failedAtSeq, 32);
    assert.match(rec.previous.reason, /automatic recovery/);
    assert.equal(existsSync(locked), true, 'locked checkpoint objects stay in place');
    assert.equal(readFileSync(locked, 'utf8'), '{"toSeq":89}\n');
    const next = new FileLedger(path, { genesis: rec.genesis });
    next.append({ agentId: 'factory', type: 'action', action: 'LEDGER_RECOVERY', payloadSha256: rec.genesis });
    assert.equal(next.verify([]).ok, true);
  });

  it('restores a missing segment record from the hydrated chain without rewriting checkpoints', () => {
    const dir = mkdtempSync(join(tmpdir(), 'restore-'));
    const path = join(dir, 'ledger.jsonl');
    const genesis = 'c'.repeat(64);
    const ledger = new FileLedger(path, { genesis });
    ledger.append({ agentId: 'factory', type: 'action', action: 'LEDGER_RECOVERY', payloadSha256: genesis });
    assert.equal(genesisFromLedgerFile(path), genesis);
    const rec = writeRestoredSegment(path, 2, genesis);
    assert.equal(rec.segment, 2);
    assert.deepEqual(readSegment(path), rec);
    assert.equal(new FileLedger(path, { genesis }).verify([]).ok, true);
  });
});
