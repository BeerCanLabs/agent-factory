/**
 * One request to a model provider: a time limit that covers the whole answer, the caller's cancellation, and errors
 * that say whether the provider may have billed the call (E3, E5) and how long it asked to wait (M2).
 */
import { ModelUpstreamError } from './models.js';

export type UpstreamCallOptions = {
  fetch: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** M2: gives up when nothing at all arrives for this long, before the first bytes or between them. For streamed answers. */
  silenceMs?: number;
  /** Matches the end of a stream; reading stops there. */
  lastEvent?: RegExp;
};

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
  const silent = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const heard = () => {
    clearTimeout(timer);
    if (opts.silenceMs !== undefined && Number.isFinite(opts.silenceMs)) timer = setTimeout(() => silent.abort(new DOMException('the provider went silent', 'TimeoutError')), opts.silenceMs);
  };
  const signal = AbortSignal.any([...(opts.signal ? [opts.signal] : []), AbortSignal.timeout(opts.timeoutMs ?? 300_000), silent.signal]);
  heard();
  let answering = false;
  try {
    const res = await opts.fetch(url, { ...init, signal });
    answering = true;
    heard();
    if (opts.silenceMs === undefined && !opts.lastEvent) return { res, text: await res.text() };
    return { res, text: await readAll(res, heard, opts.lastEvent) };
  } catch (err) {
    throw failure(err, signal, answering);
  } finally {
    clearTimeout(timer);
  }
}

async function readAll(res: Response, heard: () => void, lastEvent?: RegExp): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    heard();
    const from = Math.max(0, text.length - 256);
    text += decoder.decode(value, { stream: true });
    if (lastEvent?.test(text.slice(from))) {
      void reader.cancel().catch(() => {});
      return text;
    }
  }
}

/** Compared in small letters and without separators, since providers write the same code in several ways. */
const BLOCK_CODES = new Set(['contentfilter', 'contentpolicyviolation', 'responsibleaipolicyviolation', 'safety', 'prohibitedcontent', 'modelarmor', 'cyberpolicy', 'moderationblocked', 'invalidprompt']);
/** Claude's whole message for a block, here and through Bedrock: it has no code of its own. */
const BLOCK_MESSAGE = 'Output blocked by content filtering policy';
/** Bedrock puts this before a model's own message. */
const BEDROCK_WRAPPER = 'The model returned the following errors: ';
/** xAI's whole answer to a refused request: a 403 whose `error` is this text, with the team, key and model between. */
const XAI_BLOCK = /^Content violates usage guidelines\.(?: Team: [^\n]*?,)? Failed check: SAFETY_CHECK_[A-Z0-9_]+\.?$/;

/**
 * M2: whether a provider's error says its safety filter refused the request. Read from its codes, or from a text that is
 * the whole of a known one; never from a part of a text. `status` is the HTTP status the error came with.
 */
export function blockedError(error: unknown, status?: number): boolean {
  if (typeof error === 'string') return status === 403 && XAI_BLOCK.test(error.trim());
  if (!error || typeof error !== 'object') return false;
  const e = error as { message?: unknown; code?: unknown; type?: unknown; status?: unknown; innererror?: { code?: unknown } | null };
  if (typeof e.message === 'string') {
    const text = e.message.trim().replace(/\.$/, '');
    if ((text.startsWith(BEDROCK_WRAPPER) ? text.slice(BEDROCK_WRAPPER.length) : text) === BLOCK_MESSAGE) return true;
  }
  return [e.code, e.type, e.status, e.innererror?.code].some((v) => typeof v === 'string' && BLOCK_CODES.has(v.toLowerCase().replace(/[^a-z0-9]/g, '')));
}

/** The error for an answer with a failure status. `error` is the provider's own error object. */
export function refused(res: Response, message: string, error?: unknown): ModelUpstreamError {
  const detail = { retryAfterMs: retryAfterMs(res.headers.get('retry-after')), ...(blockedError(error, res.status) ? { blocked: true } : {}) };
  if (res.status === 429) return new ModelUpstreamError(429, 'upstream_throttled', message, res.status, detail);
  return new ModelUpstreamError(502, 'upstream_error', message, res.status, detail);
}

const BAD_REQUESTS: Array<[RegExp, string]> = [
  [/number of function response parts|tool_use.{0,80}without.{0,20}tool_result|tool_calls.{0,80}must be followed by tool messages|expected toolResult/is, 'tool_results_missing'],
  [/function (call|response) turn comes/i, 'tool_turn_order'],
  [/thought.?signature/i, 'thought_signature'],
  [/function_?declaration|input_?schema|invalid schema/i, 'tool_schema'],
  [/token count|context.?(length|window)|prompt is too long/i, 'prompt_too_long'],
];

/** What a provider's 400 was about, as one of a few fixed names: its text can quote the prompt, so the text is never recorded. */
export function badRequestReason(message: string): string {
  return BAD_REQUESTS.find(([text]) => text.test(message))?.[1] ?? 'bad_request_other';
}
