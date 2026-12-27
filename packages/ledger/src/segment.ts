import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { writeFileAtomic } from './state-file.js';

/**
 * Ledger segments (DESIGN_AUTHORITY.md LG2). A ledger that fails verification is never repaired: it is archived
 * unchanged and recording continues in a new segment whose genesis hash commits to the archive and the reason.
 * Segment 1 is the original ledger (no segment file). The record lives next to the ledger as `<ledger>.segment.json`.
 */
export type SegmentRecord = {
  segment: number;
  /** Chain genesis for this segment: sha256 of the canonical record without this field. */
  genesis: string;
  startedAt: string;
  previous: {
    segment: number;
    archive: string;
    archiveSha256: string;
    failedAtSeq: number;
    failure: string;
    reason: string;
  };
};

const recordPath = (ledgerPath: string) => `${ledgerPath}.segment.json`;
/** The record a segment started with, kept after later segments replace `<ledger>.segment.json`. */
const keptRecordPath = (ledgerPath: string, segment: number) => `${ledgerPath}.segment-${segment}.json`;

/** Where the archive of `segment` is. */
export function archivePath(ledgerPath: string, segment: number): string {
  return join(dirname(ledgerPath), `${basename(ledgerPath, '.jsonl')}.segment-${segment}.archived.jsonl`);
}

/** The record `segment` started with, when it was kept. */
export function readSegmentRecord(ledgerPath: string, segment: number): SegmentRecord | undefined {
  try {
    return JSON.parse(readFileSync(keptRecordPath(ledgerPath, segment), 'utf8')) as SegmentRecord;
  } catch {
    return undefined;
  }
}

function writeRecord(ledgerPath: string, record: SegmentRecord): void {
  const text = `${JSON.stringify(record, null, 2)}\n`;
  writeFileAtomic(keptRecordPath(ledgerPath, record.segment), text);
  writeFileAtomic(recordPath(ledgerPath), text);
}

/**
 * A start interrupted between recording a new segment and moving the old file aside is finished here: the file is moved
 * only when it is, byte for byte, the one the record names. Call before opening the ledger.
 */
export function finishArchive(ledgerPath: string): void {
  const previous = readSegment(ledgerPath)?.previous;
  if (!previous?.archive || !existsSync(ledgerPath)) return;
  const archive = join(dirname(ledgerPath), previous.archive);
  if (existsSync(archive)) return;
  if (createHash('sha256').update(readFileSync(ledgerPath)).digest('hex') === previous.archiveSha256) renameSync(ledgerPath, archive);
}

export function readSegment(ledgerPath: string): SegmentRecord | undefined {
  const p = recordPath(ledgerPath);
  return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as SegmentRecord) : undefined;
}

export function segmentGenesis(record: Omit<SegmentRecord, 'genesis'>): string {
  const { segment, startedAt, previous } = record;
  return createHash('sha256').update(JSON.stringify({ segment, startedAt, previous }), 'utf8').digest('hex');
}

/**
 * Move the current ledger file aside byte-for-byte and start the next segment. Throws rather than overwrite an
 * existing archive. Returns the new segment record; the caller opens a FileLedger with `genesis: record.genesis`.
 */
export function archiveAndStartSegment(
  ledgerPath: string,
  failure: { failedAtSeq: number; failure: string; reason: string },
  now: () => Date = () => new Date(),
  nextSegment?: number,
): SegmentRecord {
  if (!failure.reason.trim()) throw new Error('a recovery reason is required');
  const current = readSegment(ledgerPath)?.segment ?? 1;
  const segment = nextSegment ?? current + 1;
  if (!Number.isInteger(segment) || segment <= current) throw new Error(`next ledger segment must be greater than ${current}`);
  const archive = archivePath(ledgerPath, current);
  if (existsSync(archive)) throw new Error(`refusing to overwrite existing archive ${archive}`);
  const bytes = existsSync(ledgerPath) ? readFileSync(ledgerPath) : Buffer.alloc(0);
  const archiveSha256 = createHash('sha256').update(bytes).digest('hex');
  const base = {
    segment,
    startedAt: now().toISOString(),
    previous: { segment: current, archive: basename(archive), archiveSha256, ...failure },
  };
  const record: SegmentRecord = { ...base, genesis: segmentGenesis(base) };
  // The record goes first: a start interrupted here is finished by `finishArchive`.
  writeRecord(ledgerPath, record);
  if (existsSync(ledgerPath)) renameSync(ledgerPath, archive);
  return record;
}

/** Checkpoints of segment N > 1 live under `<worm uri>/segment-N` so they never mix with another segment's. */
export function segmentWormUri(uri: string | undefined, record: SegmentRecord | undefined): string | undefined {
  if (!uri || !record || record.segment <= 1) return uri;
  return `${uri.replace(/\/$/, '')}/segment-${record.segment}`;
}

/** Segment numbers already present as `segment-N/` prefixes in a write-once listing. Segment 1 lives at the root. */
export function occupiedSegmentsFromKeys(keys: string[]): number[] {
  const found = new Set<number>();
  for (const key of keys) {
    const m = String(key).match(/(?:^|\/)segment-(\d+)(?:\/|$)/);
    if (m) found.add(Number(m[1]));
  }
  return [...found].sort((a, b) => a - b);
}

/** Next unused segment: never reuse a number whose write-once prefix already holds checkpoints. */
export function nextRecoverySegment(localSegment: number, occupied: number[]): number {
  return Math.max(localSegment, 1, ...occupied, 0) + 1;
}

/**
 * Archive a ledger that failed verification and start the next unused segment (LG2).
 * A stale operator sequence does not block this: the failing seq from verification is the one recorded.
 * Write-once checkpoint objects are listed by the caller and never deleted here.
 */
export function recoverFailedLedger(
  ledgerPath: string,
  failure: { failedAtSeq: number; failure: string; reason?: string },
  occupied: number[] = [],
): SegmentRecord {
  const reason = (failure.reason ?? '').trim() || `automatic recovery after ledger integrity failure at seq ${failure.failedAtSeq}`;
  const current = readSegment(ledgerPath)?.segment ?? 1;
  return archiveAndStartSegment(
    ledgerPath,
    { failedAtSeq: failure.failedAtSeq, failure: failure.failure, reason },
    undefined,
    nextRecoverySegment(current, occupied),
  );
}

export function genesisFromLedgerFile(ledgerPath: string): string | undefined {
  if (!existsSync(ledgerPath)) return undefined;
  for (const line of readFileSync(ledgerPath, 'utf8').split('\n')) {
    const clean = line.replace(/\0/g, '').trim();
    if (!clean) continue;
    try {
      const row = JSON.parse(clean) as { prevHash?: string };
      return typeof row.prevHash === 'string' && /^[0-9a-f]{64}$/.test(row.prevHash) ? row.prevHash : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Recreate a missing segment record from a restored chain. Does not touch write-once objects. */
export function writeRestoredSegment(ledgerPath: string, segment: number, genesis: string, now: () => Date = () => new Date()): SegmentRecord {
  if (!Number.isInteger(segment) || segment < 2) throw new Error('a restored segment record is only written for segment 2 or later');
  if (!/^[0-9a-f]{64}$/.test(genesis)) throw new Error('restored segment genesis must be a sha256 hex string');
  const record: SegmentRecord = {
    segment,
    genesis,
    startedAt: now().toISOString(),
    previous: {
      segment: segment - 1,
      archive: '',
      archiveSha256: '',
      failedAtSeq: 0,
      failure: 'segment record missing on the ledger volume',
      reason: 'restored from write-once checkpoints',
    },
  };
  writeRecord(ledgerPath, record);
  return record;
}
