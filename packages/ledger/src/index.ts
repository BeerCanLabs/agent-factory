import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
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
export { historyGap, readLedgerHistory, NO_HISTORY, type EarlierSegment, type HistoryOptions, type LedgerHistory } from './history.js';
export { openLedger, type OpenedLedger, type OpenLedgerOptions } from './open.js';
export { archiveAndStartSegment, archivePath, finishArchive, readSegment, segmentGenesis, segmentWormUri, occupiedSegmentsFromKeys, nextRecoverySegment, genesisFromLedgerFile, writeRestoredSegment, recoverFailedLedger, sealSegment, type SegmentRecord } from './segment.js';
export { dataDirFromEnv } from './data-dir.js';
export { StateDir, StateFile, StateFileDamagedError, stateFileNames, writeFileAtomic, writeFileOnce, type AtomicWriteOptions, type StateFileOptions } from './state-file.js';
import type { CheckpointRef, CheckpointSink } from './checkpoints.js';
import { intactSegment, NO_HISTORY, Summary, writeDigest, type EarlierSegment, type LedgerHistory } from './history.js';

export { canonicalChain, GENESIS, rowHash, verifyChain, type Anchor, type ChainedEvent, type VerifyResult } from './chain.js';
import { canonicalChain, GENESIS, rowHash, verifyChain, verifyFile, type Anchor, type ChainedEvent, type VerifyResult } from './chain.js';
import { linesOf } from './lines.js';
import { archivePath, sealSegment, type SegmentRecord } from './segment.js';
import { verifyFileAside } from './verify-worker.js';

export type LedgerFilter = { agent?: string | null; from?: string | null; to?: string | null; limit?: number; offset?: number };

export type ReplayFilter = { from?: string; types?: readonly string[]; actions?: readonly string[] };

export type LedgerStore = {
  append(event: Record<string, unknown>): ChainedEvent;
  query(filter?: LedgerFilter): ChainedEvent[];
  head(): { seq: number; hash: string };
  /** How many rows the ledger holds. Costs nothing, unlike `query().length`. */
  readonly size: number;
  /**
   * The rows state is rebuilt from (LG3), oldest first, in every segment: all since the history's `since` (readable model
   * calls that are not on the chain included), and before it the latest row of each action per agent and connection.
   * `seq` starts again in a segment that followed a recovery, so keep the order given.
   */
  replay(filter?: ReplayFilter): Iterable<ChainedEvent>;
  /** Whether any row of any segment records `action` (for `agentId`, when given): a one-time fact outlives its segment. */
  seen(action: string, agentId?: string): boolean;
  verify(checkpoints?: Anchor[]): VerifyResult;
  /** Every segment, without holding up the caller's thread. */
  verifyAll?(anchorsOf?: (segment: number) => Promise<Anchor[]>): Promise<ChainVerifyResult>;
};

export type LedgerOptions = {
  secrets?: Iterable<string> | (() => Iterable<string>);
  /** Genesis hash of the current segment (LG2); defaults to the original ledger's genesis. */
  genesis?: string;
  /** The seq this segment continues from, when the one before it was sealed. */
  base?: number;
  segment?: number;
  now?: () => Date;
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

function secretsOf(opts?: LedgerOptions): Iterable<string> {
  const s = opts?.secrets;
  if (!s) return [];
  return typeof s === 'function' ? s() : s;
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

/** The rows of a ledger that is still being read by its time range are bounded: past this a caller must ask for a page. */
const MAX_OLD_ROWS = 250_000;

/** A query over old segments asked for more rows than can be held at once. */
export class LedgerRangeError extends Error {
  readonly code = 'ledger_range_too_large';
  constructor() {
    super(`more than ${MAX_OLD_ROWS} rows match; ask for a shorter range, or a page with limit and offset`);
  }
}

const monthOf = (iso: string) => iso.slice(0, 7);
/** Rows are held in memory from the start of this month, and at least a week back for work that crosses it. */
function heldSince(now: Date): string {
  const week = new Date(now.getTime() - 7 * 86_400_000).toISOString();
  const month = `${monthOf(now.toISOString())}-01T00:00:00.000Z`;
  return week < month ? week : month;
}

function* replayed(history: LedgerHistory, live: Iterable<ChainedEvent>, f: ReplayFilter = {}): Generator<ChainedEvent> {
  const keep = (r: ChainedEvent) =>
    (!f.from || r.timestamp >= f.from) && (!f.types || f.types.includes(r.type)) && (!f.actions || (r.action !== undefined && f.actions.includes(r.action)));
  for (const s of history.segments) for (const r of s.landmarks) if (r.timestamp < history.since && keep(r)) yield r;
  const from = f.from && f.from > history.since ? f.from : history.since;
  for (const s of history.segments) for (const r of s.read(from, true)) if (keep(r)) yield r;
  for (const r of live) if (keep(r)) yield r;
}

/** The actions recorded so far, in any segment: the part of a ledger that outlives a segment. */
class Seen {
  private readonly actions = new Set<string>();

  constructor(...rows: Array<Iterable<ChainedEvent>>) {
    for (const some of rows) for (const r of some) this.note(r);
  }

  note(r: ChainedEvent): void {
    if (!r.action) return;
    this.actions.add(r.action);
    this.actions.add(`${r.agentId}\0${r.action}`);
  }

  has(action: string, agentId?: string): boolean {
    return this.actions.has(agentId === undefined ? action : `${agentId}\0${action}`);
  }
}

/**
 * Append-only, hash-chained JSONL with one writer. Schema and redaction run before the row is
 * hashed, so no prompt text or secret value is ever part of the chain. There is no update or delete.
 *
 * LG2: the file is one segment. Segments sealed before it continue the same chain; this month's rows of theirs are held
 * in memory with the live ones, and older rows are read from the archives when a query names a time that far back.
 */
export class FileLedger implements LedgerStore {
  private rows: ChainedEvent[] = [];
  /** Rows of sealed segments of this chain, from `held` on. */
  private recent: ChainedEvent[] = [];
  private held: string;
  private genesis: string;
  private base: number;
  private history: LedgerHistory;
  private readonly known: Seen;
  /** The file also holds rows of an abandoned branch: only a start, which reads it row by row, seals it. */
  private readonly forked: boolean;
  private readonly openedAt: number;

  constructor(
    private readonly filePath: string,
    private readonly opts: LedgerOptions = {},
  ) {
    mkdirSync(dirname(filePath), { recursive: true });
    let legacy = '';
    const rawRows: ChainedEvent[] = [];
    if (existsSync(filePath)) {
      for (const line of linesOf(filePath)) {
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
    this.base = opts.base ?? 0;
    this.history = opts.history ?? NO_HISTORY;
    // LG2: never rewrite the file. If rows do not form one chain, verification reports it and the control plane
    // refuses to start; recovery archives the file unchanged and starts a new segment.
    this.rows = canonicalChain(rawRows, this.genesis, this.base);
    this.forked = this.rows.length !== rawRows.length;
    this.known = new Seen(...this.history.segments.map((s) => s.landmarks), this.rows);
    this.openedAt = this.base;
    this.held = heldSince(this.now());
    for (const s of this.chainSegments()) for (const r of s.read(this.held)) this.recent.push(r);
  }

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }

  /** The sealed segments this one continues, oldest first: back to the last recovery, or the start. */
  private chainSegments(): EarlierSegment[] {
    const out: EarlierSegment[] = [];
    let next = { genesis: this.genesis, base: this.base };
    for (const s of [...this.history.segments].reverse()) {
      if (next.base === 0 || !s.rows || s.lastSeq !== next.base || s.lastHash !== next.genesis) break;
      out.unshift(s);
      next = { genesis: s.genesis, base: s.firstSeq - 1 };
    }
    return out;
  }

  replay(filter?: ReplayFilter): Iterable<ChainedEvent> {
    return replayed(this.history, this.rows, filter);
  }

  seen(action: string, agentId?: string): boolean {
    return this.known.has(action, agentId);
  }

  head() {
    const last = this.rows.at(-1);
    return last ? { seq: last.seq, hash: last.hash } : { seq: this.base, hash: this.genesis };
  }

  get size(): number {
    return this.rows.length + this.chainSegments().reduce((n, s) => n + s.rows, 0);
  }

  append(event: Record<string, unknown>): ChainedEvent {
    if (this.opts.mayWrite && !this.opts.mayWrite()) throw new LedgerFencedError();
    const row = chain(this.head(), toLedgerEvent(event, secretsOf(this.opts)));
    appendFileSync(this.filePath, `${JSON.stringify(row)}\n`, { encoding: 'utf8' });
    this.rows.push(row);
    this.known.note(row);
    return row;
  }

  /**
   * Rows of this chain, oldest first. Without a time range, or with one inside it: the rows held in memory (this month
   * and at least a week), preceded by the latest older row of each action per agent. With an older one: every row in it.
   */
  query(filter: LedgerFilter = {}): ChainedEvent[] {
    const older = this.chainSegments().filter((s) => (s.firstAt ?? '') < this.held);
    const reachesBack = filter.from ? filter.from < this.held : Boolean(filter.to && filter.to < this.held);
    const out: ChainedEvent[] = [];
    const { limit } = filter;
    let skip = filter.offset ?? 0;
    const full = () => limit !== undefined && out.length >= limit;
    const take = (r: ChainedEvent) => {
      if (matches(r, filter) && --skip < 0) out.push(r);
    };
    if (reachesBack) {
      for (const s of older) {
        if (full() || (filter.from && (s.lastAt ?? '') < filter.from) || (filter.to && (s.firstAt ?? '') > filter.to)) continue;
        for (const r of s.read(filter.from ?? '')) {
          if (r.timestamp < this.held) take(r);
          if (full()) break;
          if (out.length > MAX_OLD_ROWS) throw new LedgerRangeError();
        }
      }
    } else if (!filter.from) {
      const latest = new Map<string, ChainedEvent>();
      for (const s of older) for (const r of s.landmarks) if (r.timestamp < this.held) latest.set(`${r.agentId}\0${r.action}\0${r.connection ?? ''}`, r);
      for (const r of [...latest.values()].sort((a, b) => a.seq - b.seq)) if (!full()) take(r);
    }
    for (const rows of [this.recent, this.rows]) {
      for (const r of rows) {
        if (full()) return out;
        take(r);
      }
    }
    return out;
  }

  /** Rows of this chain after `seq` that are held in memory: this month's and at least a week's, whatever was sealed since. */
  since(seq: number): ChainedEvent[] {
    return seq >= this.base ? this.live(seq) : [...this.recent.filter((r) => r.seq > seq), ...this.rows];
  }

  /** Rows of the live segment after `seq`: what its checkpoints may hold. */
  live(seq = 0): ChainedEvent[] {
    return this.rows.slice(Math.max(0, seq - this.base));
  }

  /** Verifies what is on disk now, not the in-memory copy: the live segment (`verifyAll` covers the sealed ones). */
  verify(checkpoints: Anchor[] = []): VerifyResult {
    return verifyFile({ path: this.filePath, genesis: this.genesis, base: this.base, anchors: checkpoints }).result;
  }

  /**
   * Verify every segment of this chain, and that every other closed one is still what it was, without holding up this
   * thread. `anchorsOf` gives a segment's checkpoints.
   */
  async verifyAll(anchorsOf?: (segment: number) => Promise<Anchor[]>): Promise<ChainVerifyResult> {
    const own = this.chainSegments();
    const liveSegment = this.segment;
    const segments: SegmentVerdict[] = [];
    for (const s of [...this.history.segments]) {
      const mine = own.includes(s);
      if (!s.path) {
        segments.push({ segment: s.segment, ok: s.problem === undefined, rows: s.rows, ...(s.problem ? { reason: s.problem } : {}), note: 'not on this disk; its write-once copy holds it' });
        continue;
      }
      const checked = await verifyFileAside({ path: s.path, genesis: mine ? s.genesis : undefined, base: mine ? s.firstSeq - 1 : 0, anchors: mine ? await anchorsOf?.(s.segment) : undefined });
      const unchanged = s.archiveSha256 === undefined || checked.sha256 === s.archiveSha256;
      if (!unchanged) segments.push({ segment: s.segment, ok: false, rows: s.rows, reason: 'its archive changed after it was closed' });
      else if (!mine) segments.push({ segment: s.segment, ok: true, rows: s.rows, note: 'kept as evidence, unchanged since it was recovered' });
      else if (!checked.result.ok) segments.push({ segment: s.segment, ok: false, rows: checked.result.rows, reason: `seq ${checked.result.firstBadSeq}: ${checked.result.reason}` });
      else if (checked.result.head !== s.lastHash) segments.push({ segment: s.segment, ok: false, rows: checked.result.rows, reason: 'the next segment does not continue it' });
      else segments.push({ segment: s.segment, ok: true, rows: checked.result.rows });
    }
    // The oldest segment of this chain continues from somewhere: the one before it must be there, and end where it begins.
    const begins = own[0] ? { segment: own[0].segment, base: own[0].firstSeq - 1 } : { segment: liveSegment, base: this.base };
    if (begins.base > 0) {
      const before = segments.filter((s) => s.segment < begins.segment).at(-1);
      if (before) Object.assign(before, { ok: false, reason: 'the next segment does not continue it' });
      else segments.unshift({ segment: begins.segment - 1, ok: false, rows: 0, reason: 'it is missing, and the next segment continues it' });
    }
    // The live segment last: first its checkpoints, then how far the file goes, so that rows added meanwhile are not missed.
    const anchors = await anchorsOf?.(liveSegment);
    const maxBytes = existsSync(this.filePath) ? statSync(this.filePath).size : 0;
    const now = await verifyFileAside({ path: this.filePath, genesis: this.genesis, base: this.base, maxBytes, anchors });
    // It was sealed while this ran: look again.
    if (this.segment !== liveSegment) return this.verifyAll(anchorsOf);
    segments.push({ segment: liveSegment, ok: now.result.ok, rows: now.result.rows, ...(now.result.ok ? {} : { reason: `seq ${now.result.firstBadSeq}: ${now.result.reason}` }) });
    return { ok: segments.every((s) => s.ok), rows: segments.filter((s) => own.some((o) => o.segment === s.segment) || s.segment === liveSegment).reduce((n, s) => n + s.rows, 0), head: now.result.ok ? now.result.head : '', segments };
  }

  private get segment(): number {
    return this.opts.segment ?? (this.history.segments.at(-1)?.segment ?? 0) + 1;
  }

  /** Why the live segment should be sealed: it is full, or its month is over. */
  sealDue(maxRows = SEAL_ROWS): 'full' | 'month' | undefined {
    if (!this.rows.length || (this.forked && this.base === this.openedAt)) return undefined;
    if (this.rows.length >= maxRows) return 'full';
    return monthOf(this.rows[0].timestamp) < monthOf(this.now().toISOString()) ? 'month' : undefined;
  }

  /**
   * LG2: close the live segment and continue in the next. Every row must be in the write-once store already. The first
   * row of the new segment names the hash of the closed file.
   */
  seal(nextSegment?: number, digestDir = dirname(this.filePath)): SegmentRecord {
    if (this.opts.mayWrite && !this.opts.mayWrite()) throw new LedgerFencedError();
    const summary = new Summary();
    for (const r of this.rows) summary.add(r);
    const closed = this.segment;
    const record = sealSegment(this.filePath, this.head(), nextSegment, () => this.now());
    const digest = { ...summary.close(closed), archiveSha256: record.previous.archiveSha256 };
    writeDigest(digestDir, this.filePath, digest);
    this.history = { ...this.history, segments: [...this.history.segments, intactSegment(digest, archivePath(this.filePath, closed), record.startedAt)] };
    this.held = heldSince(this.now());
    this.recent = [...this.recent, ...this.rows].filter((r) => r.timestamp >= this.held);
    this.rows = [];
    this.genesis = record.genesis;
    this.base = record.baseSeq ?? 0;
    this.opts.segment = record.segment;
    this.append({ timestamp: record.startedAt, agentId: 'factory', type: 'action', action: 'LEDGER_SEGMENT_SEALED', actor: 'system:ledger', payloadSha256: record.previous.archiveSha256 });
    return record;
  }
}

/** LG2: a segment is sealed at this many rows, or when its month is over. */
export const SEAL_ROWS = 100_000;

export type SegmentVerdict = { segment: number; ok: boolean; rows: number; reason?: string; note?: string };
export type ChainVerifyResult = { ok: boolean; rows: number; head: string; segments: SegmentVerdict[] };

export class MemoryLedger implements LedgerStore {
  readonly events: ChainedEvent[] = [];
  private readonly known: Seen;

  constructor(private readonly opts: LedgerOptions = {}) {
    this.known = new Seen(...(opts.history ?? NO_HISTORY).segments.map((s) => s.landmarks));
  }

  replay(filter?: ReplayFilter): Iterable<ChainedEvent> {
    return replayed(this.opts.history ?? NO_HISTORY, this.events, filter);
  }

  seen(action: string, agentId?: string): boolean {
    // Tests also push rows straight into `events`.
    return this.known.has(action, agentId) || this.events.some((e) => e.action === action && (agentId === undefined || e.agentId === agentId));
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
    const rows = this.events.filter((e) => matches(e, filter));
    return filter.limit === undefined && !filter.offset ? rows : rows.slice(filter.offset ?? 0, (filter.offset ?? 0) + (filter.limit ?? Infinity));
  }

  since(seq: number): ChainedEvent[] {
    return this.events.slice(seq);
  }

  verify(checkpoints: Anchor[] = []): VerifyResult {
    return verifyChain(this.events, GENESIS, checkpoints);
  }
}

/** A start reads at most about this many checkpoints one by one. */
const MERGE_AFTER = 2000;

/**
 * Ship every row since the last checkpoint to write-once storage. The WORM copy is both the
 * retention copy and the anchor `verify` compares the local chain against.
 */
export class Checkpointer {
  private lastSeq = 0;
  private busy = false;
  /** Checkpoints written since the last merged one. */
  private loose = 0;

  constructor(
    private readonly ledger: LedgerStore & { since(seq: number): ChainedEvent[]; live?(seq?: number): ChainedEvent[] },
    private sink: CheckpointSink,
    /** LG1: asked before each checkpoint whether this process still holds the lease. */
    private readonly opts: { mayWrite?: () => boolean | Promise<boolean> } = {},
  ) {}

  /** `anchors`: the sink's listing, when the caller already has it (start-up lists the sink once, not twice). */
  async init(anchors?: CheckpointRef[]): Promise<void> {
    const refs = anchors ?? (await this.sink.list());
    this.lastSeq = refs.reduce((m, r) => Math.max(m, r.toSeq), 0);
    const merged = (await this.sink.mergedTo?.()) ?? 0;
    this.loose = refs.filter((r) => r.toSeq > merged).length;
  }

  /** Ship to another segment's checkpoints from here on. Every row so far has been shipped (`drain`). */
  continueIn(sink: CheckpointSink): void {
    this.sink = sink;
    this.loose = 0;
  }

  private unshipped(seq: number): ChainedEvent[] {
    return this.ledger.live ? this.ledger.live(seq) : this.ledger.since(seq);
  }

  /**
   * Write everything shipped of this segment as one more object, so that a start without the ledger's disk reads that
   * and the few checkpoints after it. The checkpoints stay, and remain what the chain is verified against.
   */
  async merge(): Promise<void> {
    if (!this.sink.writeMerged || !this.loose) return;
    const rows = this.unshipped(0).filter((r) => r.seq <= this.lastSeq);
    if (!rows.length) return;
    const last = rows[rows.length - 1];
    await this.sink.writeMerged({ fromSeq: rows[0].seq, toSeq: last.seq, prevHash: rows[0].prevHash, hash: last.hash, rows });
    this.loose = 0;
  }

  /** The last seq in the write-once store. */
  get shippedTo(): number {
    return this.lastSeq;
  }

  /** Ship every row there is, waiting out a checkpoint already under way. For the last checkpoint before stopping. */
  async drain(): Promise<void> {
    while (this.busy) await new Promise((r) => setTimeout(r, 20));
    while (this.ledger.head().seq > this.lastSeq) if (!(await this.flush())) break;
  }

  async flush(): Promise<{ toSeq: number; hash: string } | null> {
    if (this.busy) return null;
    const rows = this.unshipped(this.lastSeq);
    if (!rows.length) return null;
    this.busy = true;
    try {
      if (this.opts.mayWrite && !(await this.opts.mayWrite())) throw new LedgerFencedError();
      const last = rows[rows.length - 1];
      await this.sink.write({ fromSeq: rows[0].seq, toSeq: last.seq, prevHash: rows[0].prevHash, hash: last.hash, rows });
      this.lastSeq = last.seq;
      this.loose += 1;
      if (this.loose >= MERGE_AFTER) await this.merge().catch((err) => console.error(`[ledger] checkpoints were not merged, and stay as they are: ${err instanceof Error ? err.message : String(err)}`));
      return { toSeq: last.seq, hash: last.hash };
    } finally {
      this.busy = false;
    }
  }
}
