import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CheckpointSink } from './checkpoints.js';
import type { ChainedEvent } from './index.js';
import { canonicalJson } from './sanitize.js';
import { archivePath, readSegment, readSegmentRecord } from './segment.js';

/**
 * What the segments before the live one hold (DESIGN_AUTHORITY.md LG3): spend, token caps and one-time facts are rebuilt
 * from here at start, so a new segment never resets them. Archives are only read; nothing here writes.
 */
export type SegmentHistory = {
  segment: number;
  /** Rows whose chain is intact, oldest first, from the archive or its write-once copy, whichever reaches further. */
  rows: ChainedEvent[];
  /** Readable model-call rows that are not on that chain. They count toward spend: too much is safer than too little. */
  unverified: ChainedEvent[];
  /** Lines that could not be read at all. */
  unreadable: number;
  /** Why no row of this segment could be verified. */
  problem?: string;
  /** When the next segment took over. */
  endedAt?: string;
};

export type LedgerHistory = { segments: SegmentHistory[] };

export const NO_HISTORY: LedgerHistory = { segments: [] };

const isRow = (v: unknown): v is ChainedEvent => {
  const r = v as Partial<ChainedEvent> | null;
  return Boolean(r) && typeof r === 'object' && typeof r!.hash === 'string' && typeof r!.seq === 'number' && typeof r!.agentId === 'string' && typeof r!.timestamp === 'string';
};

const rowHash = (prev: string, row: ChainedEvent) => {
  const { hash: _, ...body } = row;
  return createHash('sha256').update(`${prev}\n${canonicalJson(body)}`, 'utf8').digest('hex');
};

/** Split lines into the rows that form one chain from the first and the readable rest. */
function walk(lines: Iterable<string>): { chain: ChainedEvent[]; rest: ChainedEvent[]; unreadable: number } {
  const chain: ChainedEvent[] = [];
  const rest: ChainedEvent[] = [];
  let unreadable = 0;
  let broken = false;
  for (const line of lines) {
    if (!line.trim()) continue;
    let row: unknown;
    try {
      row = JSON.parse(line.replace(/\0/g, ''));
    } catch {}
    if (!isRow(row)) {
      // A row from before chaining existed is sealed by the first chained row, not a damaged one.
      if (row && !chain.length && typeof (row as { hash?: unknown }).hash !== 'string') continue;
      unreadable += 1;
      broken ||= chain.length === 0;
      continue;
    }
    const head = chain.at(-1);
    const prev = head?.hash ?? row.prevHash;
    const links = !broken && row.seq === (head ? head.seq + 1 : 1) && row.prevHash === prev && rowHash(prev, row) === row.hash;
    (links ? chain : rest).push(row);
  }
  return { chain, rest, unreadable };
}

const isModelCall = (r: ChainedEvent) => r.type === 'llm';

/**
 * Read every segment before the live one. `copyOf` opens a segment's write-once copy; it is read when the archive is
 * missing, altered or damaged, unless the segment ended before `since` and its archive still has verified rows.
 */
export async function readLedgerHistory(
  ledgerPath: string,
  opts: { copyOf?: (segment: number) => CheckpointSink | undefined; since?: string } = {},
): Promise<LedgerHistory> {
  const live = readSegment(ledgerPath);
  if (!live || live.segment <= 1) return NO_HISTORY;
  const segments: SegmentHistory[] = [];
  let endedAt: string | undefined = live.startedAt;
  for (let segment = live.segment - 1; segment >= 1; segment--) {
    const next = segment + 1 === live.segment ? live : readSegmentRecord(ledgerPath, segment + 1);
    const expected = next?.previous.segment === segment ? next.previous : undefined;
    const path = expected?.archive ? join(dirname(ledgerPath), expected.archive) : archivePath(ledgerPath, segment);
    let problem: string | undefined;
    let found = { chain: [] as ChainedEvent[], rest: [] as ChainedEvent[], unreadable: 0 };
    if (!existsSync(path)) problem = 'its archive is missing';
    else {
      const bytes = readFileSync(path);
      found = walk(bytes.toString('utf8').split('\n'));
      if (expected?.archiveSha256 && createHash('sha256').update(bytes).digest('hex') !== expected.archiveSha256) {
        problem = 'its archive changed after it was closed';
        found = { ...found, chain: [], rest: [...found.chain, ...found.rest] };
      } else if (!found.chain.length) problem = 'its archive has no verifiable row';
    }
    let rows = found.chain;
    const old = opts.since !== undefined && endedAt !== undefined && endedAt < opts.since;
    if (!rows.length || (!old && (found.rest.length || found.unreadable || problem))) {
      const sink = opts.copyOf?.(segment);
      if (sink?.readAllRows) {
        try {
          const copy = walk(await sink.readAllRows()).chain;
          if (copy.length > rows.length) rows = copy;
        } catch (err) {
          console.error(`[ledger] the write-once copy of segment ${segment} could not be read: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    const trusted = new Set(rows.map((r) => r.hash));
    const unverified = [...found.chain, ...found.rest].filter((r) => isModelCall(r) && !trusted.has(r.hash));
    // A number the write-once store reserved and nothing ever used is not a segment.
    if (rows.length || existsSync(path) || expected) {
      segments.push({ segment, rows, unverified, unreadable: found.unreadable, ...(rows.length ? {} : { problem: problem ?? 'no verifiable row' }), endedAt });
    }
    endedAt = rows[0]?.timestamp ?? endedAt;
  }
  return { segments: segments.reverse() };
}

/**
 * Why spend since `from` cannot be rebuilt, or undefined when it can. It cannot when a segment that ran into the period
 * has no verified row at all, or lost several lines and has no verified row in the period.
 */
export function historyGap(history: LedgerHistory, from: string): string | undefined {
  for (const s of history.segments) {
    if (s.endedAt !== undefined && s.endedAt < from) continue;
    if (!s.rows.length) return `segment ${s.segment}: ${s.problem ?? 'no verifiable row'}`;
    if (s.unreadable > 1 && !s.rows.some((r) => r.timestamp >= from)) return `segment ${s.segment}: ${s.unreadable} lines could not be read and no row of this month is verified`;
  }
  return undefined;
}
