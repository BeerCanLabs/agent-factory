import type { TokenUsage } from '@beercanlabs/factory-budget';
import { anthropicUsage, openAiUsage } from './usage.js';

export type Provider = 'anthropic' | 'openai';

/** Normalized usage: `input` excludes cached tokens; cache reads/writes are counted separately. */
export type Usage = TokenUsage & { model?: string; reasoning?: number };

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

/** Counts as they are ledgered. A field a stream has not reported yet is zero. */
function normalize(provider: Provider, u: Record<string, unknown>): Omit<Usage, 'model'> {
  const zero = provider === 'anthropic' ? { input_tokens: 0, output_tokens: 0 } : {};
  const filled = provider === 'anthropic' ? { ...zero, ...u } : { ...u, prompt_tokens: u.prompt_tokens ?? u.input_tokens ?? 0, completion_tokens: u.completion_tokens ?? u.output_tokens ?? 0 };
  const got = provider === 'anthropic' ? anthropicUsage(filled) : openAiUsage(filled);
  return { cacheRead: 0, cacheWrite: 0, ...(got ?? { input: 0, output: 0 }) };
}

/** Usage from a complete (non-streaming) JSON response body. */
export function usageFromJson(provider: Provider, body: unknown): Usage | null {
  const b = obj(body);
  const usage = obj(b.usage ?? obj(b.response).usage);
  if (!Object.keys(usage).length) return null;
  const model = typeof b.model === 'string' ? b.model : typeof obj(b.response).model === 'string' ? (obj(b.response).model as string) : undefined;
  return { model, ...normalize(provider, usage) };
}

const MAX_EVENT_CHARS = 4 * 1024 * 1024;

/**
 * Incremental SSE parser that extracts usage while bytes stream through to the client.
 * Anthropic: message_start carries input/cache usage, message_delta carries cumulative output.
 * OpenAI Chat: final chunk carries `usage` (the gatekeeper-egress forces stream_options.include_usage).
 * OpenAI Responses: `response.completed` carries response.usage.
 */
export class SseMeter {
  private buf = '';
  /** The provider said how the answer ended, and its usage is the final one. */
  private ended = false;
  private sawFinalUsage = false;
  private usage: Usage | null = null;
  raw = '';

  constructor(private readonly provider: Provider, private readonly keepRaw = 0) {}

  feed(chunk: Buffer | string) {
    const text = chunk.toString();
    if (this.keepRaw && this.raw.length < this.keepRaw) this.raw += text.slice(0, this.keepRaw - this.raw.length);
    this.buf += text;
    // No event is this long: a stream without line ends must not grow memory.
    if (this.buf.length > MAX_EVENT_CHARS && !this.buf.includes('\n')) this.buf = '';
    let idx: number;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (line.startsWith('data:')) this.onData(line.slice(5).trim());
    }
  }

  private onData(data: string) {
    if (data === '[DONE]') this.ended = true;
    if (!data || data === '[DONE]') return;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return;
    }
    if (this.provider === 'anthropic') {
      if (ev.type === 'message_start') {
        const m = obj(ev.message);
        this.usage = { model: typeof m.model === 'string' ? m.model : undefined, ...normalize('anthropic', obj(m.usage)) };
      } else if (ev.type === 'message_delta' && this.usage) {
        const u = obj(ev.usage);
        if (typeof u.output_tokens === 'number') {
          this.usage.output = u.output_tokens;
          this.sawFinalUsage = true;
        }
        if (typeof u.input_tokens === 'number') this.usage.input = u.input_tokens;
        if (typeof u.cache_read_input_tokens === 'number') this.usage.cacheRead = u.cache_read_input_tokens;
        if (typeof u.cache_creation_input_tokens === 'number') this.usage.cacheWrite = u.cache_creation_input_tokens;
      } else if (ev.type === 'message_stop') this.ended = true;
      return;
    }
    const direct = obj(ev.usage);
    if (Object.keys(direct).length) {
      this.usage = { model: typeof ev.model === 'string' ? ev.model : this.usage?.model, ...normalize('openai', direct) };
      this.sawFinalUsage = true;
      return;
    }
    if (ev.type === 'response.completed' || ev.type === 'response.incomplete' || ev.type === 'response.failed') {
      const r = obj(ev.response);
      this.ended = true;
      if (Object.keys(obj(r.usage)).length) this.sawFinalUsage = true;
      this.usage = { model: typeof r.model === 'string' ? r.model : undefined, ...normalize('openai', obj(r.usage)) };
      return;
    }
    if (typeof ev.model === 'string' && !this.usage) this.usage = { model: ev.model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  }

  /**
   * Whether `result()` is what the provider will bill. A stream that broke has only its usage so far, unless the
   * provider had already said the answer was over.
   */
  final(broken: boolean): boolean {
    this.result();
    return this.sawFinalUsage && (!broken || this.ended);
  }

  result(): Usage | null {
    if (this.buf.trim()) this.feed('\n');
    if (!this.usage || this.usage.input + this.usage.output + this.usage.cacheRead + this.usage.cacheWrite === 0) return null;
    return this.usage;
  }
}

