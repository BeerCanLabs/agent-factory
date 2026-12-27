import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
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
export { GcsLeaseStore, leaseStoreFromEnv } from './lease-gcs.js';
export { SharedLease, type LeaseSnapshot, type LeaseStore, type SharedLeaseOptions, type SharedLeaseRecord } from './shared-lease.js';
export { historyGap, readLedgerHistory, NO_HISTORY, type LedgerHistory, type SegmentHistory } from './history.js';
export { archiveAndStartSegment, archivePath, finishArchive, readSegment, segmentGenesis, segmentWormUri, occupiedSegmentsFromKeys, nextRecoverySegment, genesisFromLedgerFile, writeRestoredSegment, recoverFailedLedger, type SegmentRecord } from './segment.js';
export { dataDirFromEnv } from './data-dir.js';
export { StateFile, StateFileDamagedError, writeFileAtomic, type AtomicWriteOptions, type StateFileOptions } from './state-file.js';
import type { CheckpointRef, CheckpointSink } from './checkpoints.js';
import { NO_HISTORY, type LedgerHistory } from './history.js';

/** A stored row: the sanitized event plus its position and hash in the chain. */
export type ChainedEvent = LedgerEvent & { seq: number; prevHash: string; hash: string };

export type LedgerFilter = { agent?: string | null; from?: string | null; to?: string | null };

export type ReplayFilter = { from?: string; types?: readonly string[]; actions?: readonly string[] };

export type VerifyResult =
  | { ok: true; rows: number; head: string; checkpointsChecked: number }
  | { ok: false; rows: number; firstBadSeq: number; reason: string };

export type LedgerStore = {
  append(event: Record<string, unknown>): ChainedEvent;
  query(filter?: LedgerFilter): ChainedEvent[];
  head(): { seq: number; hash: string };
  /** How many rows the ledger holds. Costs nothing, unlike `query().length`. */
  readonly size: number;
  /**
   * The rows state is rebuilt from (LG3), oldest first: every earlier segment's verified rows and its readable model
   * calls, then this ledger's own. `seq` starts again in a segment that followed a recovery, so keep the order given.
   */
  replay(filter?: ReplayFilter): ChainedEvent[];
  /** Whether any row of any segment records `action` (for `agentId`, when given): a one-time fact outlives its segment. */
  seen(action: string, agentId?: string): boolean;
  verify(checkpoints?: Array<{ toSeq: number; hash: string }>): VerifyResult;
};

export type LedgerOptions = {
  secrets?: Iterable<string> | (() => Iterable<string>);
  /** Genesis hash of the current segment (LG2); defaults to the original ledger's genesis. */
  genesis?: string;
  /** What earlier segments hold (`readLedgerHistory`); without it only this segment is replayed. */
  history?: LedgerHistory;
  /** LG1: false once this process has lost or handed over the lease; an append then throws and writes nothing. */
  mayWrite?: () => boolean;
};

/** LG1: this process no longer holds the ledger lease. */
export class LedgerFencedError extends Error {
  readonly code = 'ledger_lease_lost';
  constructor() {
    super('this process no longer holds the ledger lease; nothing was written');
  }
}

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

/** Earlier segments and the actions seen so far: the part of a ledger that outlives a segment. */
class Memory {
  private readonly actions = new Set<string>();

  constructor(private readonly history: LedgerHistory, live: Iterable<ChainedEvent>) {
    for (const s of history.segments) for (const r of s.rows) this.note(r);
    for (const r of live) this.note(r);
  }

  note(r: ChainedEvent): void {
    if (!r.action) return;
    this.actions.add(r.action);
    this.actions.add(`${r.agentId}\0${r.action}`);
  }

  seen(action: string, agentId?: string): boolean {
    return this.actions.has(agentId === undefined ? action : `${agentId}\0${action}`);
  }

  replay(live: ChainedEvent[], f: ReplayFilter = {}): ChainedEvent[] {
    const keep = (r: ChainedEvent) =>
      (!f.from || r.timestamp >= f.from) && (!f.types || f.types.includes(r.type)) && (!f.actions || (r.action !== undefined && f.actions.includes(r.action)));
    return [...this.history.segments.flatMap((s) => [...s.rows, ...s.unverified]), ...live].filter(keep);
  }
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
  private readonly memory: Memory;

  constructor(
    private readonly filePath: string,
    private readonly opts: LedgerOptions = {},
  ) {
    mkdirSync(dirname(filePath), { recursive: true });
    let legacy = '';
    const rawRows: ChainedEvent[] = [];
    if (existsSync(filePath)) {
      for (const line of readFileSync(filePath, 'utf8').split('\n')) {
        const cleanLine = line.replace(/\0/g, '').trim();
        if (!cleanLine) continue;
        try {
          const row = JSON.parse(cleanLine) as ChainedEvent;
          if (typeof row.hash !== 'string') {
            if (rawRows.length) throw new Error(`${filePath}: unchained row after chained rows`);
            legacy += `${cleanLine}\n`;
            continue;
          }
          rawRows.push(row);
        } catch (e) {
          console.warn(`[FileLedger] Skipping corrupted row: ${e}`);
        }
      }
    }
    // Rows written before chaining existed are sealed under the genesis hash.
    this.genesis = opts.genesis ?? (legacy ? createHash('sha256').update(legacy, 'utf8').digest('hex') : GENESIS);
    // LG2: never rewrite the file. If rows do not form one chain, verification reports it and the control plane
    // refuses to start; recovery archives the file unchanged and starts a new segment.
    this.rows = canonicalChain(rawRows, this.genesis);
    this.memory = new Memory(opts.history ?? NO_HISTORY, this.rows);
  }

  replay(filter?: ReplayFilter): ChainedEvent[] {
    return this.memory.replay(this.rows, filter);
  }

  seen(action: string, agentId?: string): boolean {
    return this.memory.seen(action, agentId);
  }

  head() {
    const last = this.rows.at(-1);
    return last ? { seq: last.seq, hash: last.hash } : { seq: 0, hash: this.genesis };
  }

  get size(): number {
    return this.rows.length;
  }

  append(event: Record<string, unknown>): ChainedEvent {
    if (this.opts.mayWrite && !this.opts.mayWrite()) throw new LedgerFencedError();
    const row = chain(this.head(), toLedgerEvent(event, secretsOf(this.opts)));
    appendFileSync(this.filePath, `${JSON.stringify(row)}\n`, { encoding: 'utf8' });
    this.rows.push(row);
    this.memory.note(row);
    return row;
  }

  query(filter: LedgerFilter = {}): ChainedEvent[] {
    return this.rows.filter((e) => matches(e, filter));
  }

  since(seq: number): ChainedEvent[] {
    return this.rows.slice(seq);
  }

  /** Verifies what is on disk now, not the in-memory copy. */
  verify(checkpoints: Array<{ toSeq: number; hash: string }> = []): VerifyResult {
    const onDisk: ChainedEvent[] = [];
    if (existsSync(this.filePath)) {
      const lines = readFileSync(this.filePath, 'utf8').split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim()) continue;
        // LG2: an unreadable line (torn write, NUL bytes) is damage, never something to skip or clean up.
        let row: ChainedEvent | undefined;
        try {
          row = line.includes('\0') ? undefined : (JSON.parse(line) as ChainedEvent);
        } catch {}
        if (!row) {
          const afterSeq = onDisk.at(-1)?.seq ?? 0;
          return { ok: false, rows: onDisk.length, firstBadSeq: afterSeq + 1, reason: `unreadable line ${i + 1}` };
        }
        if (typeof row.hash === 'string') onDisk.push(row);
      }
    }
    return verifyChain(onDisk, this.genesis, checkpoints);
  }
}

export class MemoryLedger implements LedgerStore {
  readonly events: ChainedEvent[] = [];
  private readonly memory: Memory;

  constructor(private readonly opts: LedgerOptions = {}) {
    this.memory = new Memory(opts.history ?? NO_HISTORY, []);
  }

  replay(filter?: ReplayFilter): ChainedEvent[] {
    return this.memory.replay(this.events, filter);
  }

  seen(action: string, agentId?: string): boolean {
    // Tests also push rows straight into `events`.
    return this.memory.seen(action, agentId) || this.events.some((e) => e.action === action && (agentId === undefined || e.agentId === agentId));
  }

  head() {
    const last = this.events.at(-1);
    return last ? { seq: last.seq, hash: last.hash } : { seq: 0, hash: GENESIS };
  }

  get size(): number {
    return this.events.length;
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
    /** LG1: asked before each checkpoint whether this process still holds the lease. */
    private readonly opts: { mayWrite?: () => boolean | Promise<boolean> } = {},
  ) {}

  /** `anchors`: the sink's listing, when the caller already has it (start-up lists the sink once, not twice). */
  async init(anchors?: CheckpointRef[]): Promise<void> {
    const refs = anchors ?? (await this.sink.list());
    this.lastSeq = refs.reduce((m, r) => Math.max(m, r.toSeq), 0);
  }

  /** Ship every row there is, waiting out a checkpoint already under way. For the last checkpoint before stopping. */
  async drain(): Promise<void> {
    while (this.busy) await new Promise((r) => setTimeout(r, 20));
    while (this.ledger.head().seq > this.lastSeq) if (!(await this.flush())) break;
  }

  async flush(): Promise<{ toSeq: number; hash: string } | null> {
    if (this.busy) return null;
    const rows = this.ledger.since(this.lastSeq);
    if (!rows.length) return null;
    this.busy = true;
    try {
      if (this.opts.mayWrite && !(await this.opts.mayWrite())) throw new LedgerFencedError();
      const last = rows[rows.length - 1];
      await this.sink.write({ fromSeq: rows[0].seq, toSeq: last.seq, prevHash: rows[0].prevHash, hash: last.hash, rows });
      this.lastSeq = last.seq;
      return { toSeq: last.seq, hash: last.hash };
    } finally {
      this.busy = false;
    }
  }
}
