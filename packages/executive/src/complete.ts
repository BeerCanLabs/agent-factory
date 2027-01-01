import { parseChatRequest, ModelUpstreamError, type CatalogEntry, type ChatRequest, type ChatResult, type ModelAdapter } from './models.js';
import { applyMaxTokens, CONTINUE_PROMPT, JSON_RETRY_PROMPT, VISIBLE_ANSWER_PROMPT } from './capabilities.js';
import { extractJson } from './json.js';
import { addUsage } from './usage.js';
import { SubscriptionLimitError, SubscriptionNeedsReconsentError } from './responses.js';

/**
 * One completion against a catalog entry: parse, call the provider's adapter, optionally continue a
 * truncated reply or extract JSON, and isolate reasoning so a visible reply is never empty.
 * Failures are returned, not thrown.
 */
export type Completion =
  | { ok: true; request: ChatRequest; result: ChatResult }
  | { ok: false; kind: 'refused'; status: number; code: string; detail?: Record<string, unknown> }
  /** `emptyStop`: why an earlier try of this call was empty, when a later one failed in another way. */
  | { ok: false; kind: 'upstream'; error: ModelUpstreamError; emptyStop?: string };

/** The catalog entry for `name`, or undefined. Inherited object properties are never treated as models. */
export function findModel(catalog: Record<string, CatalogEntry>, name: string): CatalogEntry | undefined {
  return Object.hasOwn(catalog, name) ? catalog[name] : undefined;
}

/**
 * E4: asked before each provider call and told after it, so the caller can hold what the call may cost. `before` returns
 * the output limit to use, or why the call may not be made. `after` gets the provider's usage, `null` when it reported
 * none, or `undefined` with the error when the call failed.
 */
export type CallGuard = {
  before(req: ChatRequest & { maxTokens: number }): { ok: true; maxTokens: number } | { ok: false; status: number; code: string; detail?: Record<string, unknown> };
  after(usage: ChatResult['usage'] | undefined, sent: ChatRequest, error?: ModelUpstreamError): void;
};

/** What to do with an answer that holds neither text nor a tool call (M2). */
export type EmptyAnswers = {
  /**
   * The call is part of work nobody is watching: a plain stop is asked again once before it is taken as the end (unless
   * `endsInSilence`), and an answer the provider's filter blocked is a failure unless the caller can ask again with less
   * (`canDropHistory`).
   */
  unattended?: boolean;
  endsInSilence?: boolean;
  canDropHistory?: boolean;
  /** Hears of each empty answer that is asked for again, with the provider's reason. */
  onRetry?: (stopReason: string) => void;
  /** Replaces the pause, for tests. */
  waitMs?: () => number;
};

/** How often a call is made again after an empty answer that was not meant to end the turn. */
export const EMPTY_RETRIES = 2;

/** Why an answer with no text and no tool call ended, or undefined when it holds something or only thinking to repair. */
function emptyStop(r: ChatResult): string | undefined {
  if (r.content.trim() || r.toolCalls?.length) return undefined;
  if (r.finishReason === 'content_filter') return r.stopReason ?? r.finishReason;
  if (r.reasoning && !r.stopReason && (r.finishReason === 'stop' || r.finishReason === 'length')) return undefined;
  return r.stopReason ?? r.finishReason;
}

const blockedBy = (stop: string) => `the provider's safety filter blocked this call (${stop}); it is not sent to another model`;

/** The longest wait a provider may ask for and still be tried once more. */
const MAX_RETRY_WAIT_MS = 5_000;

/**
 * M2: how long to wait before trying a busy provider once more, or undefined when it should not be: only an ordinary
 * 429, 503 or 529, with a stated wait of at most 5 seconds or none. Never a plan limit or a lapsed consent (M5).
 */
export function busyRetryWaitMs(err: ModelUpstreamError, random: () => number = Math.random): number | undefined {
  if (err instanceof SubscriptionLimitError || err instanceof SubscriptionNeedsReconsentError) return undefined;
  if (err.upstreamStatus === undefined || ![429, 503, 529].includes(err.upstreamStatus)) return undefined;
  const asked = err.detail.retryAfterMs;
  if (asked === undefined) return 500 + random() * 1000;
  return asked <= MAX_RETRY_WAIT_MS ? asked + random() * 250 : undefined;
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done);
  });
}

export async function complete(args: {
  entry: CatalogEntry;
  adapters: Record<string, ModelAdapter>;
  body: Record<string, unknown>;
  guard?: CallGuard;
  /** Ask the provider to cache the prompt (E5): the caller knows whether it is likely to be sent again. */
  cachePrompt?: boolean;
  /** Ends the provider call in progress, and starts no other. */
  signal?: AbortSignal;
  /** Ask the provider for a stream and put it together here (M2). The answer is the same as without it. */
  stream?: { silenceMs?: number };
  /** Try a briefly busy provider once more (M2). `waitMs` replaces the wait, for tests; `onRetry` hears of it. */
  retryBusy?: { waitMs?: (err: ModelUpstreamError) => number | undefined; onRetry?: (err: ModelUpstreamError) => void };
  /** Ask again for an empty answer, and fail when it stays empty. Without it an empty answer is handed back as it is. */
  empty?: EmptyAnswers;
}): Promise<Completion> {
  const parsed = parseChatRequest(args.body);
  if (!parsed.ok) return { ok: false, kind: 'refused', status: 400, code: parsed.error };
  const adapter = Object.hasOwn(args.adapters, args.entry.provider) ? args.adapters[args.entry.provider] : undefined;
  if (!adapter) return { ok: false, kind: 'refused', status: 503, code: 'provider_unavailable', detail: { provider: args.entry.provider } };

  const modelId = typeof args.body.model === 'string' && args.body.model ? args.body.model : args.entry.id;
  const req: ChatRequest = { ...parsed.req, maxTokens: applyMaxTokens(modelId, parsed.req.maxTokens), ...(args.cachePrompt ? { cachePrompt: true } : {}) };

  const asResult = (result: ChatResult): ChatResult => ({
    ...result,
    content: typeof result.content === 'string' ? result.content : '',
  });
  let mayRetry = Boolean(args.retryBusy);
  const call = async (want: ChatRequest): Promise<Completion> => {
    const done = await callOnce(want);
    if (done.ok || done.kind !== 'upstream' || !mayRetry) return done;
    const ms = busyRetryWaitMs(done.error);
    if (ms === undefined) return done;
    mayRetry = false;
    args.retryBusy?.onRetry?.(done.error);
    await wait(args.retryBusy?.waitMs?.(done.error) ?? ms, args.signal);
    return args.signal?.aborted ? done : callOnce(want);
  };
  const callOnce = async (want: ChatRequest): Promise<Completion> => {
    if (args.signal?.aborted) return { ok: false, kind: 'upstream', error: new ModelUpstreamError(504, 'upstream_timeout', 'no time left for the call') };
    let r = want;
    if (args.guard) {
      const admitted = args.guard.before({ ...want, maxTokens: want.maxTokens ?? 0 });
      if (!admitted.ok) return { ok: false, kind: 'refused', status: admitted.status, code: admitted.code, ...(admitted.detail ? { detail: admitted.detail } : {}) };
      r = { ...want, maxTokens: admitted.maxTokens };
    }
    try {
      const result = asResult(await adapter.complete(args.entry, r, { signal: args.signal, ...(args.stream ? { stream: args.stream } : {}) }));
      args.guard?.after(result.usage, r);
      return { ok: true, request: r, result };
    } catch (err) {
      const error = err instanceof ModelUpstreamError ? err : new ModelUpstreamError(502, 'upstream_error', err instanceof Error ? err.message : String(err));
      args.guard?.after(undefined, r, error);
      return { ok: false, kind: 'upstream', error };
    }
  };

  /**
   * M2: an empty answer is a success only when the model meant to stop. A blocked one is not asked again, since the same
   * prompt is blocked again; one that used up its output limit is asked again once, because each try costs that limit.
   */
  const answered = async (): Promise<Completion> => {
    let used: ChatResult['usage'] = null;
    let failed: string | undefined;
    /** A plain stop that is being asked about once more: it stands when that brings nothing better. */
    let silent: Completion | undefined;
    for (let tries = 0; ; tries++) {
      const got = await call(req);
      if (!args.empty) return got;
      if (!got.ok && got.kind === 'upstream' && got.error.detail.blocked) {
        // A filter that refuses the request instead of ending an answer blocked it all the same.
        if (silent) return silent;
        const result: ChatResult = { content: '', finishReason: 'content_filter', stopReason: 'request_blocked', usage: used };
        if (!args.empty.unattended || args.empty.canDropHistory) return { ok: true, request: req, result };
        return { ok: false, kind: 'upstream', error: new ModelUpstreamError(502, 'empty_model_answer', blockedBy('request_blocked'), got.error.upstreamStatus, { stopReason: 'request_blocked', blocked: true }) };
      }
      if (!got.ok) return silent ?? (failed && got.kind === 'upstream' ? { ...got, emptyStop: failed } : got);
      used = addUsage(used, got.result.usage);
      const stop = emptyStop(got.result);
      const whole: Completion = { ...got, result: { ...got.result, usage: used } };
      if (stop === undefined) return whole;
      const { unattended, endsInSilence, canDropHistory, onRetry, waitMs } = args.empty;
      const blocked = got.result.finishReason === 'content_filter';
      // After an answer that broke, silence is no sign that unattended work is finished.
      const ended = stop === 'stop' && !(unattended && failed);
      const again = blocked ? 0 : ended ? (unattended && !endsInSilence ? 1 : 0) : got.result.finishReason === 'length' ? 1 : EMPTY_RETRIES;
      if (tries < again && !args.signal?.aborted) {
        if (ended) silent = whole;
        else [failed, silent] = [stop, undefined];
        onRetry?.(stop);
        await wait(waitMs?.() ?? 500 + Math.random() * 1000, args.signal);
        if (!args.signal?.aborted) continue;
      }
      if (blocked && silent) return silent;
      if (ended || (blocked && (!unattended || canDropHistory))) return whole;
      const why = blocked ? blockedBy(stop) : `the model gave neither text nor a tool call (${stop})`;
      return { ok: false, kind: 'upstream', error: new ModelUpstreamError(502, 'empty_model_answer', why, undefined, { stopReason: stop, ...(blocked ? { blocked } : {}) }) };
    }
  };

  let done = await answered();
  if (!done.ok) return done;
  // What a filter blocked is not asked for again in other words.
  if (done.result.finishReason === 'content_filter') return done;

  if (done.result.finishReason === 'length' && done.result.content) {
    const more = await call({
      ...req,
      messages: [...req.messages, { role: 'assistant', content: done.result.content }, { role: 'user', content: CONTINUE_PROMPT }],
    });
    if (more.ok) {
      done = {
        ok: true,
        request: req,
        result: {
          ...more.result,
          content: done.result.content + (more.result.content ?? ''),
          reasoning: [done.result.reasoning, more.result.reasoning].filter((s): s is string => Boolean(s)).join('\n') || undefined,
          usage: addUsage(done.result.usage, more.result.usage),
        },
      };
    }
  }

  if (!done.result.content.trim() && done.result.reasoning && !done.result.toolCalls?.length) {
    const retry = await call({
      ...req,
      messages: [...req.messages, { role: 'user', content: VISIBLE_ANSWER_PROMPT }],
    });
    if (retry.ok && retry.result.content.trim()) {
      done = {
        ok: true,
        request: req,
        result: { ...retry.result, usage: addUsage(done.result.usage, retry.result.usage) },
      };
    } else {
      done = { ok: true, request: req, result: { ...done.result, content: done.result.reasoning, usage: retry.ok ? addUsage(done.result.usage, retry.result.usage) : done.result.usage } };
    }
  }

  const wantsJson = req.responseFormat === 'json';
  if (wantsJson && done.ok && !done.result.toolCalls?.length) {
    const first = extractJson(done.result.content);
    if (first.ok) {
      done = { ok: true, request: req, result: { ...done.result, content: first.text } };
    } else {
      const retry = await call({
        ...req,
        messages: [...req.messages, { role: 'assistant', content: done.result.content }, { role: 'user', content: JSON_RETRY_PROMPT }],
      });
      if (retry.ok) {
        const second = extractJson(retry.result.content);
        done = {
          ok: true,
          request: req,
          result: {
            ...retry.result,
            content: second.ok ? second.text : retry.result.content || done.result.content,
            usage: addUsage(done.result.usage, retry.result.usage),
          },
        };
      }
    }
  }

  return done;
}
