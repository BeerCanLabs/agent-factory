import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { rowHash, type ChainedEvent } from './chain.js';
import type { CheckpointSink } from './checkpoints.js';
import { linesOf } from './lines.js';
import { archivePath, readSegment, readSegmentRecord, type SegmentRecord } from './segment.js';
import { writeFileAtomic } from './state-file.js';

/**
 * What the segments before the live one hold (DESIGN_AUTHORITY.md LG2, LG3). A segment is closed either because it was
 * full or its month was over (sealed: the next one continues its chain) or because it failed verification (recovered:
 * the next one starts a chain of its own). Either way it is only ever read. What is needed from it at every start (its
 * bounds and the latest row of each kind) is kept in a digest file that can be rebuilt from the segment at any time.
 */
export type EarlierSegment = {
  segment: number;
  /** Rows whose chain is intact, from the archive or its write-once copy, whichever reaches further. */
  rows: number;
  firstSeq: number;
  lastSeq: number;
  genesis: string;
  lastHash: string;
  firstAt?: string;
  lastAt?: string;
  /** Readable model-call rows that are not on that chain. They count toward spend: too much is safer than too little. */
  unverified: number;
  /** Lines that could not be read at all. */
  unreadable: number;
  /** Why no row of this segment could be verified. */
  problem?: string;
  /** When the next segment took over. */
  endedAt?: string;
  /** The latest row of each action, per agent and connection: what the segment still has to say once it is old. */
  landmarks: ChainedEvent[];
  /** The archive, when it is on this disk, and what it was when it was closed. */
  path?: string;
  archiveSha256?: string;
  /** The rows of this segment since `from`, oldest first; those not on the chain only when asked for. */
  read(from: string, unverified?: boolean): Iterable<ChainedEvent>;
};

export type LedgerHistory = {
  segments: EarlierSegment[];
  /** `read` is complete from here on; before it, only an archive on this disk can answer. */
  since: string;
};

export const NO_HISTORY: LedgerHistory = { segments: [], since: '' };

const isRow = (v: unknown): v is ChainedEvent => {
  const r = v as Partial<ChainedEvent> | null;
  return Boolean(r) && typeof r === 'object' && typeof r!.hash === 'string' && typeof r!.seq === 'number' && typeof r!.agentId === 'string' && typeof r!.timestamp === 'string';
};

type Line = { row: ChainedEvent; linked: boolean } | 'unreadable';

/** Where a segment's chain begins, as far as it is known. */
type Start = { seq?: number; prevHash?: string };

/** Each readable row of `lines`, and whether it is on the chain that begins at `start`. */
function* walk(lines: Iterable<string>, start: Start): Generator<Line> {
  let head: ChainedEvent | undefined;
  let broken = false;
  for (const line of lines) {
    if (!line.trim()) continue;
    let row: unknown;
    try {
      row = JSON.parse(line.replace(/\0/g, ''));
    } catch {}
    if (!isRow(row)) {
      // A row from before chaining existed is sealed by the first chained row, not a damaged one.
      if (row && !head && typeof (row as { hash?: unknown }).hash !== 'string') continue;
      broken ||= !head;
      yield 'unreadable';
      continue;
    }
    const { hash, ...body } = row;
    const linked = !broken && (head ? row.seq === head.seq + 1 && row.prevHash === head.hash : (start.seq ?? row.seq) === row.seq && (start.prevHash ?? row.prevHash) === row.prevHash) && rowHash(row.prevHash, body) === hash;
    if (linked) head = row;
    else broken ||= !head;
    yield { row, linked };
  }
}

const landmarkKey = (r: ChainedEvent) => `${r.agentId}\0${r.action}\0${r.connection ?? ''}`;

/** Gathers what a digest keeps while rows go by. */
export class Summary {
  rows = 0;
  first?: ChainedEvent;
  last?: ChainedEvent;
  lastAt?: string;
  private readonly marks = new Map<string, ChainedEvent>();

  add(row: ChainedEvent): void {
    this.rows += 1;
    this.first ??= row;
    this.last = row;
    if (!this.lastAt || row.timestamp > this.lastAt) this.lastAt = row.timestamp;
    this.mark(row);
  }

  /** A fact counts as seen even when its row is not on the chain: a used code must never look unused. */
  mark(row: ChainedEvent): void {
    if (!row.action) return;
    const key = landmarkKey(row);
    this.marks.delete(key);
    this.marks.set(key, row);
  }

  close(segment: number): Pick<EarlierSegment, 'segment' | 'rows' | 'firstSeq' | 'lastSeq' | 'genesis' | 'lastHash' | 'firstAt' | 'lastAt' | 'landmarks'> {
    return {
      segment, rows: this.rows, firstSeq: this.first?.seq ?? 0, lastSeq: this.last?.seq ?? 0, genesis: this.first?.prevHash ?? '', lastHash: this.last?.hash ?? '',
      ...(this.first ? { firstAt: this.first.timestamp, lastAt: this.lastAt } : {}), landmarks: [...this.marks.values()],
    };
  }
}

/** The rows of a segment that verified when it was closed: read as they are, one at a time. */
function* rowsOf(path: string, from: string): Generator<ChainedEvent> {
  for (const line of linesOf(path)) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as ChainedEvent;
    if (typeof row.hash === 'string' && row.timestamp >= from) yield row;
  }
}

type Digest = ReturnType<Summary['close']> & { archiveSha256: string };

const digestPath = (dir: string, ledgerPath: string, segment: number) => join(dir, `${basename(ledgerPath, '.jsonl')}.segment-${segment}.digest.json`);

function readDigest(path: string, archiveSha256: string | undefined): Digest | undefined {
  try {
    const d = JSON.parse(readFileSync(path, 'utf8')) as Digest;
    return Array.isArray(d.landmarks) && typeof d.lastHash === 'string' && d.rows > 0 && (archiveSha256 === undefined || d.archiveSha256 === archiveSha256) ? d : undefined;
  } catch {
    return undefined; // missing or damaged: worked out again from the segment
  }
}

/** Keep `summary` of a closed segment so that the next start need not read it. */
export function writeDigest(dir: string, ledgerPath: string, digest: Digest): void {
  try {
    writeFileAtomic(digestPath(dir, ledgerPath, digest.segment), JSON.stringify(digest));
  } catch (err) {
    console.error(`[ledger] the digest of segment ${digest.segment} was not kept: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** An intact closed segment, described by its digest and read from its archive. */
export function intactSegment(digest: Digest, path: string | undefined, endedAt?: string): EarlierSegment {
  return {
    ...digest, unverified: 0, unreadable: 0, ...(path ? { path } : {}), ...(endedAt ? { endedAt } : {}),
    read: (from) => (path && (digest.lastAt ?? '') >= from ? rowsOf(path, from) : []),
  };
}

export type HistoryOptions = {
  /** Opens a segment's write-once copy. */
  copyOf?: (segment: number) => CheckpointSink | undefined;
  /** Rows from here on must be readable; older segments are asked only for what their digest says. */
  since?: string;
  /** Where digests are kept (default: beside the ledger). A directory that outlives the ledger's saves reading copies. */
  digestDir?: string;
};

/** Describe every segment before the live one, oldest first. */
export async function readLedgerHistory(ledgerPath: string, opts: HistoryOptions = {}): Promise<LedgerHistory> {
  const since = opts.since ?? '';
  const live = readSegment(ledgerPath);
  if (!live || live.segment <= 1) return { segments: [], since };
  const digestDir = opts.digestDir ?? dirname(ledgerPath);
  const closedBy = new Map<number, SegmentRecord>();
  for (let r: SegmentRecord | undefined = live; r && !closedBy.has(r.previous.segment); r = r.previous.segment > 1 ? readSegmentRecord(ledgerPath, r.previous.segment) : undefined) {
    closedBy.set(r.previous.segment, r);
  }
  const segments: EarlierSegment[] = [];
  let endedAt: string | undefined = live.startedAt;
  for (let segment = live.segment - 1; segment >= 1; segment--) {
    const closing = closedBy.get(segment)?.previous;
    const path = closing?.archive ? join(dirname(ledgerPath), closing.archive) : archivePath(ledgerPath, segment);
    const found = await describe(segment, path, closing?.archiveSha256 || undefined, Boolean(closing));
    if (!found) continue;
    segments.push(found);
    endedAt = found.firstAt ?? endedAt;
  }
  return { segments: segments.reverse(), since };

  async function describe(segment: number, path: string, sha256: string | undefined, recorded: boolean): Promise<EarlierSegment | undefined> {
    const here = existsSync(path);
    const own = segment > 1 ? readSegmentRecord(ledgerPath, segment) : undefined;
    const start: Start = segment === 1 ? { seq: 1 } : own ? { seq: (own.baseSeq ?? 0) + 1, prevHash: own.genesis } : {};
    const old = endedAt !== undefined && endedAt < since;
    const kept = readDigest(digestPath(digestDir, ledgerPath, segment), sha256);
    if (kept && (here || old)) return intactSegment(kept, here ? path : undefined, endedAt);

    const all = new Summary();
    const loose: ChainedEvent[] = [];
    let unreadable = 0;
    let problem: string | undefined;
    let actual = '';
    if (!here) problem = 'its archive is missing';
    else {
      const sha = createHash('sha256');
      for (const line of walk(linesOf(path, { onBytes: (b) => sha.update(b) }), start)) {
        if (line === 'unreadable') unreadable += 1;
        else if (line.linked) {
          all.add(line.row);
        } else {
          all.mark(line.row);
          if (line.row.type === 'llm') loose.push(line.row);
        }
      }
      actual = sha.digest('hex');
      if (sha256 && actual !== sha256) problem = 'its archive changed after it was closed';
      else if (!all.rows) problem = 'its archive has no verifiable row';
    }
    if (!problem && !unreadable && !loose.length) {
      const digest = { ...all.close(segment), archiveSha256: actual };
      writeDigest(digestDir, ledgerPath, digest);
      return intactSegment(digest, path, endedAt);
    }

    // Damaged, altered or gone: the write-once copy may reach further.
    let copy: ChainedEvent[] = [];
    if (!old || !all.rows || problem) {
      const sink = opts.copyOf?.(segment);
      const readCopy = sink?.readAllRows?.bind(sink) ?? sink?.readCopy?.bind(sink);
      if (readCopy) {
        try {
          for (const line of walk(await readCopy(), start)) if (line !== 'unreadable' && line.linked) copy.push(line.row);
        } catch (err) {
          copy = [];
          console.error(`[ledger] the write-once copy of segment ${segment} could not be read: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    const verified = problem ? 0 : all.rows;
    /** Model calls of an archive that is no longer trusted or no longer the longest. */
    const demoted = () => (here ? [...walk(linesOf(path), start)].flatMap((l) => (l !== 'unreadable' && l.linked && l.row.type === 'llm' && l.row.timestamp >= since ? [l.row] : [])) : []);
    if (copy.length > verified) {
      const s = new Summary();
      const trusted = new Set<string>();
      for (const r of copy) {
        s.add(r);
        trusted.add(r.hash);
      }
      for (const r of all.close(segment).landmarks) if (!trusted.has(r.hash)) s.mark(r);
      const extra = [...demoted(), ...loose].filter((r) => !trusted.has(r.hash));
      const summary = s.close(segment);
      // A segment whose archive is gone for good (the ledger's disk does not outlive the instance) but whose copy is whole.
      if (!here) writeDigest(digestDir, ledgerPath, { ...summary, archiveSha256: sha256 ?? '' });
      return held(summary, copy.filter((r) => r.timestamp >= since), extra);
    }
    if (!recorded && !here) return undefined; // a number the write-once store reserved and nothing ever used
    if (problem) return { ...held({ ...all.close(segment), rows: 0, firstSeq: 0, lastSeq: 0, genesis: '', lastHash: '' }, [], [...demoted(), ...loose]), problem };
    return held(all.close(segment), undefined, loose);

    /** Kept in memory from `since` on: damage is rare, and its rows cannot be told apart again without the whole chain. */
    function held(s: ReturnType<Summary['close']>, rows: ChainedEvent[] | undefined, extra: ChainedEvent[]): EarlierSegment {
      const spare = extra.filter((r) => r.timestamp >= since);
      return {
        ...s, unverified: extra.length, unreadable, ...(here ? { path } : {}), ...(sha256 ? { archiveSha256: sha256 } : {}), ...(endedAt ? { endedAt } : {}),
        *read(from, unverified = false) {
          if (rows) yield* rows.filter((r) => r.timestamp >= from);
          else for (const line of walk(linesOf(path), start)) if (line !== 'unreadable' && line.linked && line.row.timestamp >= from) yield line.row;
          if (unverified) yield* spare.filter((r) => r.timestamp >= from);
        },
      };
    }
  }
}

/**
 * Why spend since `from` cannot be rebuilt, or undefined when it can. It cannot when a segment that ran into the period
 * has no verified row at all, or lost several lines and has no verified row in the period.
 */
export function historyGap(history: LedgerHistory, from: string): string | undefined {
  for (const s of history.segments) {
    if (s.endedAt !== undefined && s.endedAt < from) continue;
    if (!s.rows) return `segment ${s.segment}: ${s.problem ?? 'no verifiable row'}`;
    if (s.unreadable > 1 && (s.lastAt ?? '') < from) return `segment ${s.segment}: ${s.unreadable} lines could not be read and no row of this month is verified`;
  }
  return undefined;
}
