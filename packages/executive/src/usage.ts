/**
 * E5: one reading of each provider's token counts. `input` never includes cached tokens; `output` always includes
 * thinking, because every provider bills it as output. Each reader returns null when the provider gave no counts.
 */
export type ModelUsage = {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** The part of `cacheWrite` kept for longer than five minutes, which costs more to write. */
  cacheWriteLong?: number;
  /** The part of `output` that was thinking. */
  reasoning?: number;
};

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

function usage(u: Required<Pick<ModelUsage, 'input' | 'output'>> & ModelUsage): ModelUsage {
  const out: ModelUsage = { input: u.input, output: u.output };
  for (const k of ['cacheRead', 'cacheWrite', 'cacheWriteLong', 'reasoning'] as const) if (u[k]) out[k] = u[k];
  return out;
}

/** Claude's Messages API: `input_tokens` excludes both cache counts. */
export function anthropicUsage(raw: unknown): ModelUsage | null {
  const u = obj(raw);
  const input = num(u.input_tokens);
  const output = num(u.output_tokens);
  if (input === undefined || output === undefined) return null;
  return usage({
    input,
    output,
    cacheRead: num(u.cache_read_input_tokens),
    cacheWrite: num(u.cache_creation_input_tokens),
    cacheWriteLong: num(obj(u.cache_creation).ephemeral_1h_input_tokens),
    reasoning: num(obj(u.output_tokens_details).thinking_tokens),
  });
}

/** Bedrock Converse: like the Messages API, `inputTokens` is what was neither read from nor written to the cache. */
export function converseUsage(raw: unknown): ModelUsage | null {
  const u = obj(raw);
  const input = num(u.inputTokens);
  const output = num(u.outputTokens);
  if (input === undefined || output === undefined) return null;
  const long = Array.isArray(u.cacheDetails) ? u.cacheDetails.reduce((n: number, d) => n + (obj(d).ttl === '1h' ? (num(obj(d).inputTokens) ?? 0) : 0), 0) : 0;
  return usage({ input, output, cacheRead: num(u.cacheReadInputTokens), cacheWrite: num(u.cacheWriteInputTokens), cacheWriteLong: long });
}

/**
 * Gemini: the prompt count includes cached content; thinking and tool-use prompts are counted apart from both totals. An
 * answer that failed has no output count, and its total then says what the output was. `answered` is whether the answer
 * held anything: one that did is never taken to have cost no output.
 */
export function geminiUsage(raw: unknown, answered = true): ModelUsage | null {
  const u = obj(raw);
  const prompt = num(u.promptTokenCount);
  const answer = num(u.candidatesTokenCount);
  const thoughts = num(u.thoughtsTokenCount);
  if (prompt === undefined) return null;
  const toolUse = num(u.toolUsePromptTokenCount) ?? 0;
  let output = (answer ?? 0) + (thoughts ?? 0);
  if (answer === undefined && thoughts === undefined) {
    const total = num(u.totalTokenCount);
    if (total === undefined || total < prompt + toolUse || (answered && total === prompt + toolUse)) return null;
    output = total - prompt - toolUse;
  }
  const cached = Math.min(num(u.cachedContentTokenCount) ?? 0, prompt);
  return usage({ input: prompt - cached + toolUse, output, cacheRead: cached, reasoning: thoughts });
}

/**
 * OpenAI's formats, Chat Completions and Responses, and those who copy them. Cached tokens are part of the input. Most
 * count thinking in the output; where the provider's own total shows that it does not (xAI's Chat Completions), it is added.
 */
export function openAiUsage(raw: unknown): ModelUsage | null {
  const u = obj(raw);
  const prompt = num(u.prompt_tokens ?? u.input_tokens);
  const answer = num(u.completion_tokens ?? u.output_tokens);
  if (prompt === undefined || answer === undefined) return null;
  const cached = num(obj(u.prompt_tokens_details ?? u.input_tokens_details).cached_tokens) ?? 0;
  const reasoning = num(obj(u.completion_tokens_details ?? u.output_tokens_details).reasoning_tokens) ?? 0;
  const total = num(u.total_tokens);
  const apart = reasoning > 0 && (reasoning > answer || (total !== undefined && total >= prompt + answer + reasoning));
  return usage({ input: cached <= prompt ? prompt - cached : prompt, output: apart ? answer + reasoning : answer, cacheRead: cached, reasoning });
}

/** Two calls' counts together. A missing one adds nothing here; the caller decides what to charge for it. */
export function addUsage(a: ModelUsage | null | undefined, b: ModelUsage | null | undefined): ModelUsage | null {
  if (!a || !b) return a ?? b ?? null;
  const sum = (k: keyof ModelUsage) => (a[k] ?? 0) + (b[k] ?? 0);
  return usage({ input: sum('input'), output: sum('output'), cacheRead: sum('cacheRead'), cacheWrite: sum('cacheWrite'), cacheWriteLong: sum('cacheWriteLong'), reasoning: sum('reasoning') });
}
