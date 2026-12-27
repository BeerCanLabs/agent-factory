import { existsSync } from 'node:fs';
import type { Anchor, ChainedEvent, VerifyResult } from './chain.js';
import type { CheckpointRef, CheckpointSink } from './checkpoints.js';
import { readLedgerHistory, type HistoryOptions, type LedgerHistory } from './history.js';
import { FileLedger, SEAL_ROWS, type LedgerOptions } from './index.js';
import { linesOf } from './lines.js';
import { finishArchive, readSegment, sealSegment, type SegmentRecord } from './segment.js';
import { verifyFileAside } from './verify-worker.js';

export type OpenLedgerOptions = Omit<HistoryOptions, 'since'> & {
  /** Makes the ledger once its file has been checked; what is given here goes to `FileLedger` as it is. */
  create?: (opts: LedgerOptions) => FileLedger;
  now?: () => Date;
  /** The write-once store for a segment (undefined record: the original ledger). */
  sinkOf: (record: SegmentRecord | undefined) => CheckpointSink | undefined;
  /** Segment numbers the write-once store already has. */
  occupied?: () => Promise<number[]>;
  sealRows?: number;
};

export type OpenedLedger = {
  check: VerifyResult;
  record?: SegmentRecord;
  sink?: CheckpointSink;
  /** The live segment's checkpoints, as listed for the check. */
  anchors: CheckpointRef[];
  history: LedgerHistory;
  /** Undefined when the check failed: the caller recovers (LG2) and opens again. */
  store?: FileLedger;
};

/** A segment sealed on time is never larger than this; one from before segments were planned is not held to be merged. */
const MERGE_ROWS = 200_000;

/** Rows of `path` after `seq`, a batch at a time. */
function* batchesAfter(path: string, seq: number, size = 5000): Generator<ChainedEvent[]> {
  let batch: ChainedEvent[] = [];
  for (const line of linesOf(path)) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as ChainedEvent;
    if (typeof row.hash !== 'string' || row.seq <= seq) continue;
    batch.push(row);
    if (batch.length === size) yield batch.splice(0);
  }
  if (batch.length) yield batch;
}

/**
 * Verify the live segment and open the ledger, holding one row at a time while it is checked. A segment that is already
 * due to be sealed (a ledger that grew large before segments were planned, or a month that ended while stopped) is
 * sealed before anything of it is loaded.
 */
export async function openLedger(path: string, opts: OpenLedgerOptions): Promise<OpenedLedger> {
  finishArchive(path);
  const now = opts.now ?? (() => new Date());
  const today = now();
  const since = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1)).toISOString();
  let record = readSegment(path);
  let sink = opts.sinkOf(record);
  let anchors: CheckpointRef[] = sink ? await sink.list() : [];
  const checked = await verifyFileAside({ path, genesis: record?.genesis, base: record?.baseSeq, anchors: anchors as Anchor[] });
  const check = checked.result;
  const history = () => readLedgerHistory(path, { since, copyOf: opts.copyOf, digestDir: opts.digestDir });
  if (!check.ok) return { check, record, sink, anchors, history: await history() };

  const due = check.rows >= (opts.sealRows ?? SEAL_ROWS) || (checked.firstAt !== undefined && checked.firstAt.slice(0, 7) < today.toISOString().slice(0, 7));
  if (due && existsSync(path)) {
    if (sink) {
      const shipped = anchors.reduce((m, a) => Math.max(m, a.toSeq), 0);
      for (const rows of batchesAfter(path, shipped)) await sink.write({ fromSeq: rows[0].seq, toSeq: rows.at(-1)!.seq, prevHash: rows[0].prevHash, hash: rows.at(-1)!.hash, rows });
    }
    if (sink?.writeMerged && check.rows <= MERGE_ROWS) {
      try {
        if ((await sink.mergedTo?.()) !== checked.lastSeq) {
          const rows = [...batchesAfter(path, record?.baseSeq ?? 0, MERGE_ROWS)].flat();
          await sink.writeMerged({ fromSeq: rows[0].seq, toSeq: rows.at(-1)!.seq, prevHash: rows[0].prevHash, hash: rows.at(-1)!.hash, rows });
        }
      } catch (err) {
        console.error(`[ledger] the checkpoints of a sealed segment were not merged: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const occupied = (await opts.occupied?.()) ?? [];
    record = sealSegment(path, { seq: checked.lastSeq, hash: check.head }, Math.max(record?.segment ?? 1, ...occupied) + 1, now);
    sink = opts.sinkOf(record);
    anchors = sink ? await sink.list() : [];
  }
  const known = await history();
  const store = (opts.create ?? ((o) => new FileLedger(path, o)))({ now: opts.now, genesis: record?.genesis, base: record?.baseSeq, segment: record?.segment ?? 1, history: known });
  // The first row of a sealed segment's successor; written here too when a start was cut short before it.
  if (record?.previous.sealed && store.live().length === 0) {
    store.append({ timestamp: record.startedAt, agentId: 'factory', type: 'action', action: 'LEDGER_SEGMENT_SEALED', actor: 'system:ledger', payloadSha256: record.previous.archiveSha256 });
  }
  return { check, record, sink, anchors, history: known, store };
}
