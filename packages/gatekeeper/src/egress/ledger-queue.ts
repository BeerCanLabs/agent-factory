/**
 * E3: ledger rows on their way to the control plane. A row that could not be delivered waits here and is sent again
 * with the same `eventId` and its own `occurredAt`, so it counts once. Bounded, and in memory only: a crash loses it.
 *
 * Rows are sent again only to a control plane that answers a row with its `eventId`, which says it counts a repeat
 * once. With any other, a row that was stored but not acknowledged would be counted twice, so it is sent once, as before.
 */
import { randomUUID } from 'node:crypto';

type Row = Record<string, unknown> & { eventId: string; occurredAt: string };
type Waiting = { row: Row; bytes: number; accept: () => void; refuse: (err: Error) => void };

export type LedgerAnswer = { status: number; eventId?: unknown };
export type LedgerQueueOptions = {
  /** Sends one row. Rejects when no answer came. */
  send: (row: Row) => Promise<LedgerAnswer>;
  maxRows?: number;
  maxBytes?: number;
  /** First and longest wait between attempts while the ledger is down. */
  retryMs?: number;
  maxRetryMs?: number;
  /** Without the queue: how long new calls are refused after a failure before one may try again. */
  probeMs?: number;
};

const DRAIN_TOGETHER = 8;

/** The control plane is failing, for every row; anything else in the 4xx range refuses this one row. */
const unavailable = (status: number) => status >= 500 || status === 408 || status === 429;

export class LedgerQueue {
  private readonly waiting: Waiting[] = [];
  private bytes = 0;
  /** Rows being sent for the first time. */
  private sending = 0;
  private up = true;
  private lastFailure = 0;
  private countsOnce = false;
  private timer?: NodeJS.Timeout;
  private wait: number;

  constructor(private readonly opts: LedgerQueueOptions) {
    this.wait = opts.retryMs ?? 250;
  }

  /** Whether a new call may start: its rows could be written, or kept. */
  available(): boolean {
    if (this.sending + this.waiting.length >= (this.opts.maxRows ?? 5_000) || this.bytes >= (this.opts.maxBytes ?? 8 * 1024 * 1024)) return false;
    if (this.up) return true;
    // While rows wait, their retries find out when the ledger is back. Otherwise a new call has to.
    return !this.waiting.length && Date.now() - this.lastFailure > (this.opts.probeMs ?? 5_000);
  }

  /** Resolves once the control plane has accepted the row; rejects when it never will. */
  async write(event: Record<string, unknown>): Promise<void> {
    const row: Row = { ...event, eventId: randomUUID(), occurredAt: new Date().toISOString() };
    if (!this.up && this.countsOnce && this.waiting.length) return this.keep(row, new Error('ledger unavailable'));
    this.sending++;
    let failed: Error;
    try {
      failed = await this.attempt(row);
    } finally {
      this.sending--;
    }
    if (failed === ACCEPTED) return;
    if (failed instanceof RowRefused || !this.countsOnce) throw failed;
    return this.keep(row, failed);
  }

  private async attempt(row: Row): Promise<Error> {
    let answer: LedgerAnswer;
    try {
      answer = await this.opts.send(row);
    } catch (err) {
      this.down();
      return err instanceof Error ? err : new Error(String(err));
    }
    if (unavailable(answer.status)) {
      this.down();
      return new Error(`control plane could not take the ledger row: ${answer.status}`);
    }
    if (answer.status < 200 || answer.status >= 300) return new RowRefused(`control plane refused the ledger row: ${answer.status}`);
    this.countsOnce = answer.eventId === row.eventId;
    if (!this.up) console.log('[gatekeeper-egress] ledger connection recovered');
    this.up = true;
    return ACCEPTED;
  }

  private down(): void {
    this.up = false;
    this.lastFailure = Date.now();
  }

  private keep(row: Row, cause: Error): Promise<void> {
    const bytes = Buffer.byteLength(JSON.stringify(row));
    if (this.waiting.length >= (this.opts.maxRows ?? 5_000) || this.bytes + bytes > (this.opts.maxBytes ?? 8 * 1024 * 1024)) {
      return Promise.reject(new Error(`ledger queue is full: ${cause.message}`));
    }
    this.bytes += bytes;
    return new Promise<void>((accept, refuse) => {
      this.waiting.push({ row, bytes, accept, refuse });
      this.schedule();
    });
  }

  private schedule(): void {
    if (this.timer || !this.waiting.length) return;
    this.timer = setTimeout(() => void this.drain(), this.up ? 0 : this.wait);
  }

  /** One row finds out whether the ledger is back; then the rest follow. */
  private async drain(): Promise<void> {
    try {
      while (this.waiting.length) {
        const batch = this.waiting.slice(0, this.up ? DRAIN_TOGETHER : 1);
        const results = await Promise.all(batch.map((w) => this.attempt(w.row)));
        batch.forEach((w, i) => {
          const r = results[i];
          if (r !== ACCEPTED && !(r instanceof RowRefused)) return;
          this.waiting.splice(this.waiting.indexOf(w), 1);
          this.bytes -= w.bytes;
          if (r === ACCEPTED) w.accept();
          else w.refuse(r);
        });
        if (results.some((r) => r !== ACCEPTED && !(r instanceof RowRefused))) {
          this.wait = Math.min(this.wait * 2, this.opts.maxRetryMs ?? 2_000);
          return;
        }
        this.wait = this.opts.retryMs ?? 250;
      }
    } finally {
      this.timer = undefined;
      this.schedule();
    }
  }
}

class RowRefused extends Error {}
const ACCEPTED = new Error('accepted');
