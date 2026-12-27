import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

/**
 * The single-writer lease where instances do not share a disk (DESIGN_AUTHORITY.md LG1). It is one small record in a
 * store that can replace it only if nobody else has since; this file knows no cloud (`lease-gcs.ts` is one store).
 */
export type SharedLeaseRecord = {
  holder: string;
  /** Which release the holder runs. A release that has handed over does not ask for the lease back for a while. */
  release?: string;
  /** A starting instance that asks the holder to hand over. */
  wanted?: { holder: string; at: number };
  handedOver?: { release: string; at: number };
};

export type LeaseSnapshot = {
  record?: SharedLeaseRecord;
  /** Names exactly this version of the record; `''` when there is none. */
  tag: string;
  /** How long ago the store last saw it written, by the store's own clock. */
  ageMs: number;
};

export interface LeaseStore {
  readonly description: string;
  /** The release this process runs, when the platform names it. */
  readonly release?: string;
  read(): Promise<LeaseSnapshot>;
  /** Replace the version named by `tag`. Resolves the new tag, or undefined when the record has changed since. */
  write(record: SharedLeaseRecord, tag: string): Promise<string | undefined>;
}

export type SharedLeaseOptions = {
  ttlMs?: number;
  /** How often a waiting instance looks (default 1 s). */
  pollMs?: number;
  holder?: string;
  release?: string;
  /** Another instance holds the lease, or it could not be renewed in time: write nothing more. */
  onLost?: (why: string) => void;
  /** A starting instance asked: ship the last rows, stop writing, then call `release`. */
  onHandOver?: (to: string) => void;
  log?: (message: string) => void;
  now?: () => number;
};

const FREE = '';
/** How long a release that handed over leaves the lease to its successor. */
const NO_RETURN_MS = 10 * 60_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class SharedLease {
  readonly holder: string;
  private tag = '';
  private record?: SharedLeaseRecord;
  private renewedAt = -Infinity;
  private state: 'waiting' | 'held' | 'handing-over' | 'gone' = 'waiting';
  private timer?: ReturnType<typeof setInterval>;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly store: LeaseStore,
    private readonly opts: SharedLeaseOptions = {},
  ) {
    this.holder = opts.holder ?? `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  }

  private get releaseName() {
    return this.opts.release ?? this.store.release;
  }
  private get ttl() {
    return this.opts.ttlMs ?? 30_000;
  }
  private now() {
    return (this.opts.now ?? (() => performance.now()))();
  }

  /** Whether this process may write: it holds the lease and has renewed it within the TTL. */
  get held(): boolean {
    return (this.state === 'held' || this.state === 'handing-over') && this.now() - this.renewedAt < this.ttl;
  }

  /** Resolves once this process holds the lease, asking a live holder to hand over. */
  async acquire(): Promise<void> {
    const log = this.opts.log ?? (() => undefined);
    let told = false;
    for (;;) {
      const cur = await this.store.read();
      const holder = cur.record?.holder ?? FREE;
      if (holder === FREE || holder === this.holder || cur.ageMs >= this.ttl) {
        const at = this.now();
        const next = { holder: this.holder, ...(this.releaseName ? { release: this.releaseName } : {}), ...(cur.record?.handedOver ? { handedOver: cur.record.handedOver } : {}) };
        const tag = await this.store.write(next, cur.tag);
        if (tag !== undefined) {
          this.take(next, tag, at);
          this.state = 'held';
          return;
        }
        continue;
      }
      const left = cur.record?.handedOver;
      const retired = left !== undefined && left.release === this.releaseName && Date.now() - left.at < NO_RETURN_MS;
      if (!retired && cur.record!.wanted?.holder !== this.holder) {
        await this.store.write({ ...cur.record!, wanted: { holder: this.holder, at: Date.now() } }, cur.tag);
      }
      if (!told) log(`ledger lease held by ${holder}; ${retired ? 'this release handed over already, so it waits' : 'asked it to hand over'}`);
      told = true;
      await sleep(this.opts.pollMs ?? 1000);
    }
  }

  /** Renew now; false when this process no longer holds the lease. */
  renew(): Promise<boolean> {
    const run = this.chain.then(() => this.renewOnce());
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async renewOnce(): Promise<boolean> {
    if (this.state !== 'held' && this.state !== 'handing-over') return false;
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        const at = this.now();
        const tag = await this.store.write(this.record!, this.tag);
        if (tag !== undefined) {
          this.take(this.record!, tag, at);
          this.askedToHandOver();
          return this.held;
        }
        // Someone wrote: a waiting instance's request, or a successor.
        const cur = await this.store.read();
        if (cur.record?.holder !== this.holder) {
          this.lose(`it is held by ${cur.record?.holder || 'nobody'}`);
          return false;
        }
        this.record = cur.record;
        this.tag = cur.tag;
      }
    } catch (err) {
      if (!this.held) {
        this.lose(`it could not be renewed for ${Math.round(this.ttl / 1000)}s: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    }
    return this.held;
  }

  /** Renew every third of the TTL, and stop writing if that has not worked by the end of it. */
  keepAlive(): void {
    this.timer = setInterval(() => {
      if (this.state !== 'gone' && !this.held) return this.lose(`it could not be renewed for ${Math.round(this.ttl / 1000)}s`);
      void this.renew();
    }, Math.max(50, Math.floor(this.ttl / 3)));
  }

  /** Free the lease for the next instance. Only frees our own. */
  async release(): Promise<void> {
    clearInterval(this.timer);
    await this.chain;
    if (this.state !== 'held' && this.state !== 'handing-over') return;
    const handedOver = this.state === 'handing-over' && this.releaseName ? { release: this.releaseName, at: Date.now() } : this.record?.handedOver;
    this.state = 'gone';
    for (let attempt = 0; attempt < 3; attempt++) {
      if ((await this.store.write({ holder: FREE, ...(handedOver ? { handedOver } : {}) }, this.tag)) !== undefined) return;
      const cur = await this.store.read();
      if (cur.record?.holder !== this.holder) return;
      this.tag = cur.tag;
    }
  }

  private take(record: SharedLeaseRecord, tag: string, at: number): void {
    this.record = record;
    this.tag = tag;
    this.renewedAt = at;
  }

  private askedToHandOver(): void {
    const wanted = this.record?.wanted;
    if (!wanted || this.state !== 'held') return;
    this.state = 'handing-over';
    this.opts.onHandOver?.(wanted.holder);
  }

  private lose(why: string): void {
    if (this.state === 'gone') return;
    this.state = 'gone';
    clearInterval(this.timer);
    this.opts.onLost?.(why);
  }
}
