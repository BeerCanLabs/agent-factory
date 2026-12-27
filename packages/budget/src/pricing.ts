/** Token counts for one model call. `input` excludes cached tokens. */
export type TokenUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** The part of `cacheWrite` kept for longer than five minutes. */
  cacheWriteLong?: number;
};

/** USD per million tokens. Cache rates fall back to the input rate when unset. Operations data: the factory does not ship a price table (M3). */
export type Rates = { inputPerMTok: number; outputPerMTok: number; cacheReadPerMTok?: number; cacheWritePerMTok?: number };

/** `longPrompt` replaces every rate for a call whose whole input, cached or not, is more than `overInputTokens`. */
export type Price = Rates & { longPrompt?: Rates & { overInputTokens: number } };

/** The rates a call with this much input is billed at. */
export function ratesFor(p: Price, inputTokens: number): Rates {
  return p.longPrompt && inputTokens > p.longPrompt.overInputTokens ? p.longPrompt : p;
}

/** Fixed immutable `$0` price for Owner BYOM catalog entries and explicit `$0` factory entries (M5(1), (8)). */
export const ZERO_PRICE: Price = Object.freeze({ inputPerMTok: 0, outputPerMTok: 0 });

/** True when `p` is an explicit `$0` price across input, output, and any cache rates (never true for unset `undefined`). */
export function isZeroPrice(p: Price | undefined | null): boolean {
  if (!p) return false;
  return (
    p.inputPerMTok === 0 &&
    p.outputPerMTok === 0 &&
    (p.cacheReadPerMTok ?? 0) === 0 &&
    (p.cacheWritePerMTok ?? 0) === 0 &&
    (!p.longPrompt || isZeroPrice({ ...p.longPrompt, longPrompt: undefined }))
  );
}

/** Exact model id wins; otherwise the longest `prefix*` entry. No match means the model is unpriced. */
export function priceFor(prices: Record<string, Price>, model: string | undefined): Price | undefined {
  if (!model) return undefined;
  if (prices[model]) return prices[model];
  let best: [string, Price] | undefined;
  for (const [k, p] of Object.entries(prices)) {
    if (k.endsWith('*') && model.startsWith(k.slice(0, -1)) && (!best || k.length > best[0].length)) best = [k, p];
  }
  return best?.[1];
}

export function costUsd(u: TokenUsage, p: Price): number {
  const r = ratesFor(p, u.input + u.cacheRead + u.cacheWrite);
  const long = Math.min(u.cacheWriteLong ?? 0, u.cacheWrite);
  const write = r.cacheWritePerMTok ?? r.inputPerMTok;
  const usd =
    u.input * r.inputPerMTok +
    u.output * r.outputPerMTok +
    u.cacheRead * (r.cacheReadPerMTok ?? r.inputPerMTok) +
    (u.cacheWrite - long) * write +
    // Keeping a prompt for an hour costs twice its input to write.
    long * Math.max(write, 2 * r.inputPerMTok);
  return Math.round((usd / 1_000_000) * 1e8) / 1e8;
}
