import { parseChatRequest, ModelUpstreamError, type CatalogEntry, type ChatRequest, type ChatResult, type ModelAdapter } from './models.js';
import { applyMaxTokens, CONTINUE_PROMPT, JSON_RETRY_PROMPT, VISIBLE_ANSWER_PROMPT } from './capabilities.js';
import { extractJson } from './json.js';
import { addUsage } from './usage.js';

/**
 * One completion against a catalog entry: parse, call the provider's adapter, optionally continue a
 * truncated reply or extract JSON, and isolate reasoning so a visible reply is never empty.
 * Failures are returned, not thrown.
 */
export type Completion =
  | { ok: true; request: ChatRequest; result: ChatResult }
  | { ok: false; kind: 'refused'; status: number; code: string; detail?: Record<string, unknown> }
  | { ok: false; kind: 'upstream'; error: ModelUpstreamError };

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

export async function complete(args: {
  entry: CatalogEntry;
  adapters: Record<string, ModelAdapter>;
  body: Record<string, unknown>;
  guard?: CallGuard;
  /** Ask the provider to cache the prompt (E5): the caller knows whether it is likely to be sent again. */
  cachePrompt?: boolean;
  /** Cancels the provider call in progress. */
  signal?: AbortSignal;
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
  const call = async (want: ChatRequest): Promise<Completion> => {
    let r = want;
    if (args.guard) {
      const admitted = args.guard.before({ ...want, maxTokens: want.maxTokens ?? 0 });
      if (!admitted.ok) return { ok: false, kind: 'refused', status: admitted.status, code: admitted.code, ...(admitted.detail ? { detail: admitted.detail } : {}) };
      r = { ...want, maxTokens: admitted.maxTokens };
    }
    try {
      const result = asResult(await adapter.complete(args.entry, r, { signal: args.signal }));
      args.guard?.after(result.usage, r);
      return { ok: true, request: r, result };
    } catch (err) {
      const error = err instanceof ModelUpstreamError ? err : new ModelUpstreamError(502, 'upstream_error', err instanceof Error ? err.message : String(err));
      args.guard?.after(undefined, r, error);
      return { ok: false, kind: 'upstream', error };
    }
  };

  let done = await call(req);
  if (!done.ok) return done;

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
