import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { linesOf } from './lines.js';
import { canonicalJson, type LedgerEvent } from './sanitize.js';

/** A stored row: the sanitized event plus its position and hash in the chain. */
export type ChainedEvent = LedgerEvent & { seq: number; prevHash: string; hash: string };

export type Anchor = { toSeq: number; hash: string };

export type VerifyResult =
  | { ok: true; rows: number; head: string; checkpointsChecked: number }
  | { ok: false; rows: number; firstBadSeq: number; reason: string };

export const GENESIS = '0'.repeat(64);

/** hash = sha256(prevHash + "\n" + canonical(event without hash)). */
export function rowHash(prevHash: string, row: LedgerEvent & { seq: number; prevHash: string }): string {
  return createHash('sha256').update(`${prevHash}\n${canonicalJson(row)}`, 'utf8').digest('hex');
}

/**
 * If multiple writers appended concurrent branches (e.g. during a service deployment race),
 * extract the unbroken, linearly incrementing canonical chain that reaches the highest valid sequence.
 * `base` is the seq the chain continues from (a sealed segment before this one), 0 for a chain of its own.
 */
export function canonicalChain(rows: ChainedEvent[], genesis: string, base = 0): ChainedEvent[] {
  if (rows.length <= 1) return rows;
  if (new Set(rows.map((r) => r.seq)).size === rows.length) return rows;

  const byHash = new Map<string, ChainedEvent>();
  let maxSeq = 0;
  for (const r of rows) {
    byHash.set(r.hash, r);
    if (r.seq > maxSeq) maxSeq = r.seq;
  }
  for (const tip of rows.filter((r) => r.seq === maxSeq)) {
    const chain: ChainedEvent[] = [];
    let curr: ChainedEvent | undefined = tip;
    let valid = true;

    while (curr) {
      chain.push(curr);
      if (curr.prevHash === genesis) {
        if (curr.seq !== base + 1) valid = false;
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

    if (valid && chain.length === tip.seq - base && chain[0]?.prevHash === genesis) return chain;
  }

  return rows;
}

/** Checks rows one by one against the chain, and the externally held checkpoints against the rows. */
export class ChainCheck {
  rows = 0;
  head: string;
  private bad?: { firstBadSeq: number; reason: string };
  private readonly wanted: Map<number, Set<string>>;
  private readonly confirmed = new Set<number>();

  constructor(genesis: string, private readonly base: number, private readonly anchors: readonly Anchor[]) {
    this.head = genesis;
    this.wanted = new Map();
    for (const a of anchors) this.wanted.set(a.toSeq, (this.wanted.get(a.toSeq) ?? new Set()).add(a.hash));
  }

  get failed(): boolean {
    return this.bad !== undefined;
  }
  get lastSeq(): number {
    return this.base + this.rows;
  }

  fail(firstBadSeq: number, reason: string): void {
    this.bad ??= { firstBadSeq, reason };
  }

  add(row: ChainedEvent): void {
    if (this.bad) return;
    const { hash, ...body } = row;
    if (body.seq !== this.lastSeq + 1) return this.fail(this.lastSeq + 1, `seq gap: found ${body.seq}`);
    if (body.prevHash !== this.head) return this.fail(body.seq, 'prevHash does not link');
    if (rowHash(this.head, body) !== hash) return this.fail(body.seq, 'row content altered');
    this.head = hash;
    this.rows += 1;
    if (this.wanted.get(row.seq)?.has(hash)) this.confirmed.add(row.seq);
  }

  result(): VerifyResult {
    if (this.bad) return { ok: false, rows: this.rows, ...this.bad };
    if (this.anchors.length) {
      const highest = this.anchors.reduce((m, a) => Math.max(m, a.toSeq), 0);
      // The ledger must cover all checkpoints up to the highest one.
      if (this.lastSeq < highest) return { ok: false, rows: this.rows, firstBadSeq: this.lastSeq + 1, reason: `rows missing: checkpoint covers seq ${highest}` };
      // If the highest checkpoint is not on the chain, the head has diverged. Lower ones that are not are abandoned
      // forks: a later checkpoint on the verified chain already seals the rows before it.
      if (!this.confirmed.has(highest)) return { ok: false, rows: this.rows, firstBadSeq: highest, reason: 'chain diverges from WORM checkpoint' };
    }
    return { ok: true, rows: this.rows, head: this.head, checkpointsChecked: this.confirmed.size };
  }
}

/** Recompute the chain from `genesis`, then confirm each externally held checkpoint lands on it. */
export function verifyChain(rows: ChainedEvent[], genesis: string, checkpoints: Anchor[] = [], base = 0): VerifyResult {
  const check = new ChainCheck(genesis, base, checkpoints);
  const chain = canonicalChain(rows, genesis, base);
  for (const r of chain) check.add(r);
  const result = check.result();
  return result.ok ? result : { ...result, rows: chain.length };
}

export type FileCheck = {
  path: string;
  /** Unset: the original ledger's genesis, or the seal of rows older than chaining. */
  genesis?: string;
  base?: number;
  anchors?: Anchor[];
  /** Read no further than this (the length when the check began, for a file still being appended to). */
  maxBytes?: number;
};

export type FileCheckResult = {
  result: VerifyResult;
  genesis: string;
  sha256: string;
  lastSeq: number;
  firstAt?: string;
  lastAt?: string;
};

/** A larger file is not read whole to look for a fork left by two writers. */
const FORK_SEARCH_BYTES = 200 * 1024 * 1024;

/** Verify a segment's file row by row, holding one row at a time. */
export function verifyFile(f: FileCheck): FileCheckResult {
  const sha = createHash('sha256');
  const base = f.base ?? 0;
  const anchors = f.anchors ?? [];
  let check: ChainCheck | undefined = f.genesis === undefined ? undefined : new ChainCheck(f.genesis, base, anchors);
  let genesis = f.genesis ?? GENESIS;
  let firstAt: string | undefined;
  let lastAt: string | undefined;
  const legacy = createHash('sha256');
  let hasLegacy = false;
  let n = 0;
  if (existsSync(f.path)) {
    for (const line of linesOf(f.path, { onBytes: (b) => sha.update(b), maxBytes: f.maxBytes })) {
      n += 1;
      if (!line.trim()) continue;
      // LG2: an unreadable line (torn write, NUL bytes) is damage, never something to skip or clean up.
      let row: ChainedEvent | undefined;
      try {
        row = line.includes('\0') ? undefined : (JSON.parse(line) as ChainedEvent);
      } catch {}
      if (row && typeof row.hash !== 'string') {
        // Rows written before chaining existed are sealed under the genesis hash.
        if (!check) {
          legacy.update(`${line.trim()}\n`, 'utf8');
          hasLegacy = true;
        }
        continue;
      }
      check ??= new ChainCheck((genesis = hasLegacy ? legacy.digest('hex') : GENESIS), base, anchors);
      if (!row) {
        check.fail(check.lastSeq + 1, `unreadable line ${n}`);
        continue;
      }
      check.add(row);
      firstAt ??= row.timestamp;
      lastAt = row.timestamp;
    }
  }
  check ??= new ChainCheck((genesis = f.genesis ?? (hasLegacy ? legacy.digest('hex') : GENESIS)), base, anchors);
  let result = check.result();
  let lastSeq = check.lastSeq;
  if (!result.ok && /seq gap|does not link|altered/.test(result.reason) && statSync(f.path).size <= FORK_SEARCH_BYTES) {
    const rows: ChainedEvent[] = [];
    let readable = true;
    for (const line of linesOf(f.path, { maxBytes: f.maxBytes })) {
      try {
        const row = line.trim() ? (JSON.parse(line) as ChainedEvent) : undefined;
        if (typeof row?.hash === 'string') rows.push(row);
      } catch {
        readable = false;
      }
    }
    if (readable) {
      result = verifyChain(rows, genesis, anchors, base);
      if (result.ok) lastSeq = base + result.rows;
    }
  }
  return { result, genesis, sha256: sha.digest('hex'), lastSeq, firstAt, lastAt };
}
