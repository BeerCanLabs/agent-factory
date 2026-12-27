/**
 * One request to a model provider: a time limit that covers the whole answer, the caller's cancellation, and errors
 * that say whether the provider may have billed the call (E3, E5) and how long it asked to wait (M2).
 */
import { ModelUpstreamError } from './models.js';

export type UpstreamCallOptions = { fetch: typeof fetch; timeoutMs?: number; signal?: AbortSignal };

/** Milliseconds a `Retry-After` header asks to wait: seconds or an HTTP date. Undefined when absent or unreadable. */
export function retryAfterMs(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  if (/^\d+(\.\d+)?$/.test(value.trim())) return Math.ceil(Number(value) * 1000);
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

function failure(err: unknown, signal: AbortSignal | undefined, answering: boolean): ModelUpstreamError {
  const e = err as { name?: string; message?: string; cause?: { code?: string } } | undefined;
  const message = err instanceof Error ? err.message : String(err);
  const code = e?.cause?.code ?? '';
  const reason = signal?.aborted ? (signal.reason as { name?: string } | undefined) : undefined;
  if (e?.name === 'TimeoutError' || reason?.name === 'TimeoutError' || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT') {
    return new ModelUpstreamError(504, 'upstream_timeout', 'the provider did not answer in time', undefined, { mayBeBilled: true });
  }
  if (signal?.aborted) return new ModelUpstreamError(499, 'cancelled', 'the call was cancelled', undefined, { mayBeBilled: true });
  if (answering) return new ModelUpstreamError(502, 'upstream_broken', message, undefined, { mayBeBilled: true });
  return new ModelUpstreamError(502, 'upstream_unreachable', message);
}

/** Sends the request and reads the whole answer. Any status is returned; a call that gets no complete answer throws. */
export async function callProvider(url: string | URL, init: RequestInit, opts: UpstreamCallOptions): Promise<{ res: Response; text: string }> {
  const limit = AbortSignal.timeout(opts.timeoutMs ?? 300_000);
  const signal = opts.signal ? AbortSignal.any([opts.signal, limit]) : limit;
  let res: Response;
  try {
    res = await opts.fetch(url, { ...init, signal });
  } catch (err) {
    throw failure(err, opts.signal, false);
  }
  try {
    return { res, text: await res.text() };
  } catch (err) {
    throw failure(err, opts.signal, true);
  }
}

/** The error for an answer with a failure status. */
export function refused(res: Response, message: string): ModelUpstreamError {
  const detail = { retryAfterMs: retryAfterMs(res.headers.get('retry-after')) };
  if (res.status === 429) return new ModelUpstreamError(429, 'upstream_throttled', message, res.status, detail);
  return new ModelUpstreamError(502, 'upstream_error', message, res.status, detail);
}
