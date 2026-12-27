import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readSync } from 'node:fs';
import { dirname } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { canonicalJson, toLedgerEvent, type LedgerEvent } from './sanitize.js';

export type { LedgerEvent } from './sanitize.js';
export {
  LEDGER_TYPES,
  canonicalJson,
  payloadHash,
  redactSecrets,
  secretValuesFromEnv,
  toLedgerEvent,
} from './sanitize.js';
export { FileCheckpointSink, S3CheckpointSink, GcsCheckpointSink, checkpointSinkFromEnv, hydrateLedgerFromSink, listLedgerWormKeys } from './checkpoints.js';
export type { Checkpoint, CheckpointRef, CheckpointSink, GcsCheckpointOptions, S3ObjectReader } from './checkpoints.js';
export { LedgerLease, LeaseHeldError, type LeaseRecord } from './lease.js';
export { archiveAndStartSegment, readSegment, segmentGenesis, segmentWormUri, occupiedSegmentsFromKeys, nextRecoverySegment, genesisFromLedgerFile, writeRestoredSegment, recoverFailedLedger, type SegmentRecord } from './segment.js';
import type { CheckpointRef, CheckpointSink } from './checkpoints.js';

const LINE_READ_CHUNK_BYTES = 1024 * 1024;

/** Reads a UTF-8 file line by line without allocating a full-file string or line array. */
function forEachLineSync(filePath: string, onLine: (line: string, lineNo: number) => boolean | void): void {
  const fd = openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(LINE_READ_CHUNK_BYTES);
  const decoder = new StringDecoder('utf8');
  let remainder = '';
  let lineNo = 0;
  try {
    while (true) {
      const bytesRead = readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      const chunk = decoder.write(buf.subarray(0, bytesRead));
      let start = 0;
      while (true) {
        const nl = chunk.indexOf('\n', start);
        if (nl === -1) break;
        const line = start === 0 ? remainder + chunk.slice(0, nl) : chunk.slice(start, nl);
        remainder = '';
        lineNo++;
        if (onLine(line, lineNo) === false) return;
        start = nl + 1;
      }
      remainder += chunk.slice(start);
    }
    const tail = remainder + decoder.end();
    if (tail.length > 0) {
      lineNo++;
      onLine(tail, lineNo);
    }
  } finally {
    closeSync(fd);
  }
}

/** A stored row: the sanitized event plus its position and hash in the chain. */
export type ChainedEvent = LedgerEvent & { seq: number; prevHash: string; hash: string };

export type LedgerFilter = { agent?: string | null; from?: string | null; to?: string | null };

export type VerifyResult =
  | { ok: true; rows: number; head: string; checkpointsChecked: number }
  | { ok: false; rows: number; firstBadSeq: number; reason: string };

export type LedgerStore = {
  append(event: Record<string, unknown>): ChainedEvent;
  query(filter?: LedgerFilter): ChainedEvent[];
  head(): { seq: number; hash: string };
  verify(checkpoints?: Array<{ toSeq: number; hash: string }>): VerifyResult;
};

export type LedgerOptions = {
  secrets?: Iterable<string> | (() => Iterable<string>);
  /** Genesis hash of the current segment (LG2); defaults to the original ledger's genesis. */
  genesis?: string;
};

export const GENESIS = '0'.repeat(64);

function secretsOf(opts?: LedgerOptions): Iterable<string> {
  const s = opts?.secrets;
  if (!s) return [];
  return typeof s === 'function' ? s() : s;
}

/** hash = sha256(prevHash + "\n" + canonical(event without hash)). */
export function rowHash(prevHash: string, row: LedgerEvent & { seq: number; prevHash: string }): string {
  return createHash('sha256').update(`${prevHash}\n${canonicalJson(row)}`, 'utf8').digest('hex');
}

function chain(prev: { seq: number; hash: string }, event: LedgerEvent): ChainedEvent {
  const body = { ...event, seq: prev.seq + 1, prevHash: prev.hash };
  return { ...body, hash: rowHash(prev.hash, body) };
}

function matches(e: LedgerEvent, f: LedgerFilter): boolean {
  if (f.agent && e.agentId !== f.agent) return false;
  if (f.from && e.timestamp < f.from) return false;
  if (f.to && e.timestamp > f.to) return false;
  return true;
}

/**
 * If multiple writers appended concurrent branches (e.g. during a service deployment race),
 * extract the unbroken, linearly incrementing canonical chain that reaches the highest valid sequence.
 */
export function canonicalChain(rows: ChainedEvent[], genesis: string): ChainedEvent[] {
  if (rows.length <= 1) return rows;

  const seenSeqs = new Set<number>();
  let hasDuplicates = false;
  for (const r of rows) {
    if (seenSeqs.has(r.seq)) {
      hasDuplicates = true;
      break;
    }
    seenSeqs.add(r.seq);
  }

  if (!hasDuplicates) return rows;

  const byHash = new Map<string, ChainedEvent>();
  for (const r of rows) byHash.set(r.hash, r);

  let maxSeq = 0;
  for (const r of rows) {
    if (r.seq > maxSeq) maxSeq = r.seq;
  }
  const candidates = rows.filter((r) => r.seq === maxSeq);
  for (const tip of candidates) {
    const chain: ChainedEvent[] = [];
    let curr: ChainedEvent | undefined = tip;
    let valid = true;

    while (curr) {
      chain.push(curr);
      if (curr.prevHash === genesis) {
        if (curr.seq !== 1) valid = false;
        break;
      }
      const parent = byHash.get(curr.prevHash);
      if (!parent || parent.seq !== curr.seq - 1) {
        valid = false;
        break;
      }
      curr = parent;
    }
    chain.reverse();

    if (valid && chain.length === tip.seq && chain[0]?.prevHash === genesis) {
      return chain;
    }
  }

  return rows;
}

/** Recompute the chain from `genesis`, then confirm each externally held checkpoint lands on it. */
export function verifyChain(
  rows: ChainedEvent[],
  genesis: string,
  checkpoints: Array<{ toSeq: number; hash: string }> = [],
): VerifyResult {
  const chain = canonicalChain(rows, genesis);
  let prev = genesis;
  for (let i = 0; i < chain.length; i++) {
    const { hash, ...body } = chain[i];
    if (body.seq !== i + 1) return { ok: false, rows: chain.length, firstBadSeq: i + 1, reason: `seq gap: found ${body.seq}` };
    if (body.prevHash !== prev) return { ok: false, rows: chain.length, firstBadSeq: body.seq, reason: 'prevHash does not link' };
    if (rowHash(prev, body) !== hash) return { ok: false, rows: chain.length, firstBadSeq: body.seq, reason: 'row content altered' };
    prev = hash;
  }
  if (!checkpoints.length) {
    return { ok: true, rows: chain.length, head: prev, checkpointsChecked: 0 };
  }

  // Find checkpoints that match rows on disk.
  const confirmedSeqs = new Set<number>();
  for (const c of checkpoints) {
    if (chain[c.toSeq - 1]?.hash === c.hash) {
      confirmedSeqs.add(c.toSeq);
    }
  }

  let maxConfirmedSeq = 0;
  for (const seq of confirmedSeqs) {
    if (seq > maxConfirmedSeq) maxConfirmedSeq = seq;
  }

  let maxCheckpointSeq = 0;
  for (const c of checkpoints) {
    if (c.toSeq > maxCheckpointSeq) maxCheckpointSeq = c.toSeq;
  }

  // The ledger must cover all checkpoints up to the highest one.
  if (chain.length < maxCheckpointSeq) {
    return { ok: false, rows: chain.length, firstBadSeq: chain.length + 1, reason: `rows missing: checkpoint covers seq ${maxCheckpointSeq}` };
  }

  // If the highest checkpoint has not been confirmed, the head has diverged.
  if (!confirmedSeqs.has(maxCheckpointSeq)) {
    return { ok: false, rows: chain.length, firstBadSeq: maxCheckpointSeq, reason: 'chain diverges from WORM checkpoint' };
  }

  // Any checkpoint whose toSeq > maxConfirmedSeq has diverged.
  // Checkpoints with toSeq <= maxConfirmedSeq that do not match are abandoned forks,
  // because a later checkpoint on the verified unbroken chain already mathematically seals earlier rows.
  for (const c of checkpoints) {
    if (c.toSeq > maxConfirmedSeq) {
      return { ok: false, rows: chain.length, firstBadSeq: c.toSeq, reason: 'chain diverges from WORM checkpoint' };
    }
  }

  return { ok: true, rows: chain.length, head: prev, checkpointsChecked: confirmedSeqs.size };
}

/**
 * Append-only, hash-chained JSONL with one writer. Schema and redaction run before the row is
 * hashed, so no prompt text or secret value is ever part of the chain. There is no update or delete.
 */
export class FileLedger implements LedgerStore {
  private rows: ChainedEvent[] = [];
  private readonly genesis: string;

  constructor(
    private readonly filePath: string,
    private readonly opts: LedgerOptions = {},
  ) {
    mkdirSync(dirname(filePath), { recursive: true });
    let legacy = '';
    const rawRows: ChainedEvent[] = [];
    if (existsSync(filePath)) {
      forEachLineSync(filePath, (line) => {
        const cleanLine = line.replace(/\0/g, '').trim();
        if (!cleanLine) return;
        try {
          const row = JSON.parse(cleanLine) as ChainedEvent;
          if (typeof row.hash !== 'string') {
            if (rawRows.length) throw new Error(`${filePath}: unchained row after chained rows`);
            legacy += `${cleanLine}\n`;
            return;
          }
          rawRows.push(row);
        } catch (e) {
          console.warn(`[FileLedger] Skipping corrupted row: ${e}`);
        }
      });
    }
    // Rows written before chaining existed are sealed under the genesis hash.
    this.genesis = opts.genesis ?? (legacy ? createHash('sha256').update(legacy, 'utf8').digest('hex') : GENESIS);
    // LG2: never rewrite the file. If rows do not form one chain, verification reports it and the control plane
    // refuses to start; recovery archives the file unchanged and starts a new segment.
    this.rows = canonicalChain(rawRows, this.genesis);
  }

  head() {
    const last = this.rows.at(-1);
    return last ? { seq: last.seq, hash: last.hash } : { seq: 0, hash: this.genesis };
  }

  append(event: Record<string, unknown>): ChainedEvent {
    const row = chain(this.head(), toLedgerEvent(event, secretsOf(this.opts)));
    appendFileSync(this.filePath, `${JSON.stringify(row)}\n`, { encoding: 'utf8' });
    this.rows.push(row);
    return row;
  }

  query(filter: LedgerFilter = {}): ChainedEvent[] {
    return this.rows.filter((e) => matches(e, filter));
  }

  since(seq: number): ChainedEvent[] {
    return this.rows.slice(seq);
  }

  /** Verifies what is on disk now, not the in-memory copy, streaming linearly in O(1) memory. */
  verify(checkpoints: Array<{ toSeq: number; hash: string }> = []): VerifyResult {
    if (!existsSync(this.filePath)) {
      return verifyChain([], this.genesis, checkpoints);
    }

    const cpBySeq = new Map<number, string[]>();
    for (const c of checkpoints) {
      let arr = cpBySeq.get(c.toSeq);
      if (!arr) {
        arr = [];
        cpBySeq.set(c.toSeq, arr);
      }
      arr.push(c.hash);
    }
    const confirmedSeqs = new Set<number>();

    let count = 0;
    let lastSeq = 0;
    let prev = this.genesis;
    let unreadable: VerifyResult | undefined;
    let needsFallback = false;

    forEachLineSync(this.filePath, (line, lineNo) => {
      if (!line.trim()) return;
      // LG2: an unreadable line (torn write, NUL bytes) is damage, never something to skip or clean up.
      let row: ChainedEvent | undefined;
      try {
        row = line.includes('\0') ? undefined : (JSON.parse(line) as ChainedEvent);
      } catch {}
      if (!row) {
        unreadable = { ok: false, rows: count, firstBadSeq: lastSeq + 1, reason: `unreadable line ${lineNo}` };
        return false;
      }
      if (typeof row.hash !== 'string') return;
      const { hash, ...body } = row;
      if (body.seq !== count + 1 || body.prevHash !== prev || rowHash(prev, body) !== hash) {
        needsFallback = true;
        return false;
      }
      count++;
      lastSeq = body.seq;
      prev = hash;
      const expected = cpBySeq.get(body.seq);
      if (expected?.includes(hash)) {
        confirmedSeqs.add(body.seq);
      }
    });

    if (unreadable) return unreadable;

    if (needsFallback) {
      // Fall back to full canonicalChain/verifyChain so concurrent-writer forks and mismatch reasons match identically.
      const onDisk: ChainedEvent[] = [];
      let fallbackUnreadable: VerifyResult | undefined;
      forEachLineSync(this.filePath, (line, lineNo) => {
        if (!line.trim()) return;
        let row: ChainedEvent | undefined;
        try {
          row = line.includes('\0') ? undefined : (JSON.parse(line) as ChainedEvent);
        } catch {}
        if (!row) {
          const afterSeq = onDisk.at(-1)?.seq ?? 0;
          fallbackUnreadable = { ok: false, rows: onDisk.length, firstBadSeq: afterSeq + 1, reason: `unreadable line ${lineNo}` };
          return false;
        }
        if (typeof row.hash === 'string') onDisk.push(row);
      });
      if (fallbackUnreadable) return fallbackUnreadable;
      return verifyChain(onDisk, this.genesis, checkpoints);
    }

    if (!checkpoints.length) {
      return { ok: true, rows: count, head: prev, checkpointsChecked: 0 };
    }

    let maxConfirmedSeq = 0;
    for (const seq of confirmedSeqs) {
      if (seq > maxConfirmedSeq) maxConfirmedSeq = seq;
    }

    let maxCheckpointSeq = 0;
    for (const c of checkpoints) {
      if (c.toSeq > maxCheckpointSeq) maxCheckpointSeq = c.toSeq;
    }

    if (count < maxCheckpointSeq) {
      return { ok: false, rows: count, firstBadSeq: count + 1, reason: `rows missing: checkpoint covers seq ${maxCheckpointSeq}` };
    }

    if (!confirmedSeqs.has(maxCheckpointSeq)) {
      return { ok: false, rows: count, firstBadSeq: maxCheckpointSeq, reason: 'chain diverges from WORM checkpoint' };
    }

    for (const c of checkpoints) {
      if (c.toSeq > maxConfirmedSeq) {
        return { ok: false, rows: count, firstBadSeq: c.toSeq, reason: 'chain diverges from WORM checkpoint' };
      }
    }

    return { ok: true, rows: count, head: prev, checkpointsChecked: confirmedSeqs.size };
  }
}

export class MemoryLedger implements LedgerStore {
  readonly events: ChainedEvent[] = [];
  constructor(private readonly opts: LedgerOptions = {}) {}

  head() {
    const last = this.events.at(-1);
    return last ? { seq: last.seq, hash: last.hash } : { seq: 0, hash: GENESIS };
  }

  append(event: Record<string, unknown>): ChainedEvent {
    const row = chain(this.head(), toLedgerEvent(event, secretsOf(this.opts)));
    this.events.push(row);
    return row;
  }

  query(filter: LedgerFilter = {}): ChainedEvent[] {
    return this.events.filter((e) => matches(e, filter));
  }

  since(seq: number): ChainedEvent[] {
    return this.events.slice(seq);
  }

  verify(checkpoints: Array<{ toSeq: number; hash: string }> = []): VerifyResult {
    return verifyChain(this.events, GENESIS, checkpoints);
  }
}

/**
 * Ship every row since the last checkpoint to write-once storage. The WORM copy is both the
 * retention copy and the anchor `verify` compares the local chain against.
 */
export class Checkpointer {
  private lastSeq = 0;
  private busy = false;

  constructor(
    private readonly ledger: LedgerStore & { since(seq: number): ChainedEvent[] },
    private readonly sink: CheckpointSink,
  ) {}

  /** `anchors`: the sink's listing, when the caller already has it (start-up lists the sink once, not twice). */
  async init(anchors?: CheckpointRef[]): Promise<void> {
    const refs = anchors ?? (await this.sink.list());
    this.lastSeq = refs.reduce((m, r) => Math.max(m, r.toSeq), 0);
  }

  async flush(): Promise<{ toSeq: number; hash: string } | null> {
    if (this.busy) return null;
    const rows = this.ledger.since(this.lastSeq);
    if (!rows.length) return null;
    this.busy = true;
    try {
      const last = rows[rows.length - 1];
      await this.sink.write({ fromSeq: rows[0].seq, toSeq: last.seq, prevHash: rows[0].prevHash, hash: last.hash, rows });
      this.lastSeq = last.seq;
      return { toSeq: last.seq, hash: last.hash };
    } finally {
      this.busy = false;
    }
  }
}
