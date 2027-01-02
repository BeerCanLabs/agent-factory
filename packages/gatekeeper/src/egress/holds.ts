/**
 * E4: budget held for model calls. Each paid call holds its estimated highest cost before it is sent, settles to what
 * it cost, and stays counted until the control plane has accepted its ledger row. Held in this process only: with a
 * second gatekeeper-egress, each holds for its own calls, so together they could pass a budget by what the other holds.
 */
import { ratesFor, remainingBudget, type BudgetLimits, type BudgetWindow, type Price, type Spend } from '@beercanlabs/factory-budget';

/** The parts of a run context a hold is judged on. `asOf` is when its `spend` was asked for. */
export type Payer = { runId: string; agentId: string; helperOf?: string; limits?: BudgetLimits; spend: Spend; asOf: number };

type Entry = { runId: string; helper: boolean; usd: number; acceptedAt?: number };

/** The lowest output limit a call is lowered to so that it fits. */
export const MIN_OUTPUT_TOKENS = 1024;
/** How long an accepted cost is remembered for calls still judged on a spend read before it was accepted. */
const ACCEPTED_KEEP_MS = 10 * 60_000;

export type Fit = { ok: true; maxTokens: number } | { ok: false; window?: BudgetWindow; estimatedUsd: number; remainingUsd: number };

export class BudgetHolds {
  private readonly byPayer = new Map<string, Set<Entry>>();
  private readonly inFlight = new Map<string, number>();

  constructor(private readonly maxInFlight = 8, private readonly now: () => number = Date.now) {}

  /** Counts a model call in flight for this run, or undefined when it already has the most allowed. Call the result once done. */
  enter(runId: string): (() => void) | undefined {
    const n = this.inFlight.get(runId) ?? 0;
    if (n >= this.maxInFlight) return undefined;
    this.inFlight.set(runId, n + 1);
    let left = false;
    return () => {
      if (left) return;
      left = true;
      const now = (this.inFlight.get(runId) ?? 1) - 1;
      if (now > 0) this.inFlight.set(runId, now);
      else this.inFlight.delete(runId);
    };
  }

  /**
   * Spend held or not yet in `p.spend`: `shared` for the payer's day and month, `run` for its run. A helper's spend is
   * its parent's (E2.1) and this process does not know which of the parent's runs it is in, so it counts in all of them.
   */
  pending(p: Payer, except?: Entry): { pendingUsd: number; pendingRunUsd: number } {
    let pendingUsd = 0;
    let pendingRunUsd = 0;
    const entries = this.byPayer.get(p.helperOf ?? p.agentId);
    for (const e of entries ?? []) {
      if (e.acceptedAt !== undefined && this.now() - e.acceptedAt > ACCEPTED_KEEP_MS) {
        entries!.delete(e);
        continue;
      }
      if (e === except || (e.acceptedAt !== undefined && e.acceptedAt < p.asOf)) continue;
      pendingUsd += e.usd;
      if (p.helperOf || e.helper || e.runId === p.runId) pendingRunUsd += e.usd;
    }
    return { pendingUsd, pendingRunUsd };
  }

  open(p: Payer): Hold {
    const payer = p.helperOf ?? p.agentId;
    const entry: Entry = { runId: p.runId, helper: Boolean(p.helperOf), usd: 0 };
    const set = this.byPayer.get(payer) ?? new Set<Entry>();
    this.byPayer.set(payer, set.add(entry));
    return new Hold(this, entry, () => {
      set.delete(entry);
      if (!set.size && this.byPayer.get(payer) === set) this.byPayer.delete(payer);
    }, this.now);
  }
}

/** One model call's hold. It may cover several provider calls in a row; each is held when it is about to be sent. */
export class Hold {
  /** What this call's finished provider calls cost, before they are recorded together. */
  private spent = 0;
  private estimate = 0;
  private done = false;

  constructor(private readonly holds: BudgetHolds, private readonly entry: Entry, private readonly drop: () => void, private readonly now: () => number) {}

  /**
   * Holds the highest cost of the next provider call, lowering its output limit when `lower` allows and only that makes
   * it fit. Refused calls hold nothing more. `limited` is false when the payer has no budget to fit in.
   */
  fit(p: Payer, call: { price: Price; inputTokens: number; maxTokens: number; lower: boolean; limited: boolean }): Fit {
    const rates = ratesFor(call.price, call.inputTokens);
    const inUsd = (call.inputTokens * Math.max(rates.inputPerMTok, rates.cacheWritePerMTok ?? 0)) / 1e6;
    const outUsd = rates.outputPerMTok / 1e6;
    const cost = (maxTokens: number) => inUsd + maxTokens * outUsd;
    let maxTokens = call.maxTokens;
    if (call.limited && cost(maxTokens) > 0) {
      const left = remainingBudget({ limits: p.limits, spend: p.spend, ...this.holds.pending(p, this.entry) });
      const usd = left.usd - this.spent;
      if (cost(maxTokens) > usd) {
        const fits = outUsd > 0 ? Math.floor((usd - inUsd) / outUsd) : -1;
        if (!call.lower || fits < Math.min(MIN_OUTPUT_TOKENS, maxTokens)) return { ok: false, window: left.window, estimatedUsd: cost(call.maxTokens), remainingUsd: Math.max(0, usd) };
        maxTokens = Math.min(maxTokens, fits);
      }
    }
    this.estimate = cost(maxTokens);
    this.entry.usd = this.spent + this.estimate;
    return { ok: true, maxTokens };
  }

  /** A provider call ended: it cost `usd`, or its whole estimate when that is not known. */
  used(usd: number | undefined): void {
    this.spent += usd ?? this.estimate;
    this.estimate = 0;
    this.entry.usd = this.spent;
  }

  /** The call's cost is known and its row is on its way: it stays counted until `accepted`. */
  settle(usd: number): { accepted(): void } {
    this.done = true;
    this.entry.usd = usd;
    return { accepted: () => (usd > 0 ? void (this.entry.acceptedAt = this.now()) : this.drop()) };
  }

  /** Nothing was used. Does nothing once settled. */
  release(): void {
    if (this.done) return;
    this.done = true;
    this.drop();
  }
}

/** Input the body does not show: a stored conversation, prompt or file the provider adds. */
const HIDDEN_INPUT_TOKENS = 100_000;
const HIDDEN_INPUT_KEYS = new Set(['previous_response_id', 'conversation', 'file_id', 'file_url']);
const IMAGE_TOKENS = 5_000;

/** A model request's input, estimated a little high: a token per three bytes of text, and a flat count per image. */
export function estimateInputTokens(body: unknown): number {
  let bytes = 0;
  let tokens = 0;
  const seen = (v: unknown, key?: string, parent?: Record<string, unknown>): void => {
    if (typeof v === 'string') {
      if (key && HIDDEN_INPUT_KEYS.has(key)) tokens += HIDDEN_INPUT_TOKENS;
      else if (/^data:image\//i.test(v)) tokens += IMAGE_TOKENS;
      else if (key === 'data' && typeof parent?.media_type === 'string' && parent.media_type.startsWith('image/')) tokens += IMAGE_TOKENS;
      else if ((key === 'url' || key === 'image_url') && /^https?:/i.test(v)) tokens += IMAGE_TOKENS;
      else bytes += Buffer.byteLength(v) + 3;
    } else if (Array.isArray(v)) for (const x of v) seen(x);
    else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        bytes += k.length + 3;
        if (HIDDEN_INPUT_KEYS.has(k) && x && typeof x === 'object') tokens += HIDDEN_INPUT_TOKENS;
        seen(x, k, v as Record<string, unknown>);
      }
    } else bytes += 5;
  };
  seen(body);
  return Math.ceil(bytes / 3) + tokens;
}
