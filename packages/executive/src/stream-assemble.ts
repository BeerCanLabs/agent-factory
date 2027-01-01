/**
 * M2, E5: asks a provider for a stream and hands back the one JSON answer the provider would have given without it.
 * Bytes arriving show that the provider is at work, so a silent one is noticed long before a whole answer is overdue.
 * Everything after this (tokens, cost, thinking, tool calls) reads the rebuilt answer exactly as it reads a plain one.
 */
import { ModelUpstreamError } from './models.js';
import { blockedError, callProvider, type UpstreamCallOptions } from './upstream.js';

export type StreamFormat = 'anthropic' | 'openai' | 'gemini';
type Json = Record<string, any>;

const isObject = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);
/** `next` over `prev`; a count the provider left out or sent as null keeps its earlier value. */
const over = (prev: Json | undefined, next: unknown): Json | undefined =>
  isObject(next) ? { ...prev, ...Object.fromEntries(Object.entries(next).filter(([, v]) => v !== null && v !== undefined)) } : prev;

/** The JSON events of a server-sent event stream, in order. `[DONE]` is not one. */
function events(text: string): Json[] {
  const out: Json[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
    if (!data || data.trim() === '[DONE]') continue;
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      throw broken('the provider sent a stream that could not be read');
    }
    if (isObject(event)) out.push(event);
  }
  return out;
}

const broken = (message: string) => new ModelUpstreamError(502, 'upstream_broken', message, undefined, { mayBeBilled: true });

const ERROR_STATUS: Record<string, number> = { rate_limit_error: 429, rate_limit_exceeded: 429, overloaded_error: 529, api_error: 500, server_error: 500, RESOURCE_EXHAUSTED: 429, UNAVAILABLE: 503 };

/** An error sent inside a stream. The call may be billed once part of an answer came before it. */
function failedInside(error: Json, answered: boolean): ModelUpstreamError {
  const named = [error.code, error.status, error.type];
  const status = named.find((v): v is number => typeof v === 'number') ?? named.map((v) => (typeof v === 'string' && Object.hasOwn(ERROR_STATUS, v) ? ERROR_STATUS[v] : undefined)).find((v) => v !== undefined);
  const message = String(error.message ?? error.type ?? 'the provider failed while it was answering').slice(0, 500);
  return new ModelUpstreamError(status === 429 ? 429 : 502, status === 429 ? 'upstream_throttled' : 'upstream_error', message, status, { mayBeBilled: answered, ...(blockedError(error) ? { blocked: true } : {}) });
}

function anthropic(list: Json[]): Json | undefined {
  let message: Json | undefined;
  let ended = false;
  const blocks: Json[] = [];
  const inputs: string[] = [];
  for (const e of list) {
    if (e.type === 'message_start') message = { ...e.message };
    else if (e.type === 'content_block_start') blocks[e.index] = { ...e.content_block };
    else if (e.type === 'content_block_delta' && blocks[e.index]) {
      const block = blocks[e.index];
      const d = e.delta ?? {};
      if (d.type === 'text_delta') block.text = (block.text ?? '') + d.text;
      else if (d.type === 'thinking_delta') block.thinking = (block.thinking ?? '') + d.thinking;
      else if (d.type === 'signature_delta') block.signature = (block.signature ?? '') + d.signature;
      else if (d.type === 'input_json_delta') inputs[e.index] = (inputs[e.index] ?? '') + d.partial_json;
    } else if (e.type === 'message_delta' && message) {
      message = { ...message, ...e.delta, usage: over(message.usage, e.usage) };
    } else if (e.type === 'message_stop') ended = true;
  }
  if (!message || !ended) return undefined;
  // Input that is not whole JSON (cut at the output limit) stays text; the reader of the answer treats it as it always has.
  inputs.forEach((text, i) => {
    if (!text) return;
    try {
      blocks[i].input = JSON.parse(text);
    } catch {
      blocks[i].input = text;
    }
  });
  return { ...message, content: blocks.filter(Boolean) };
}

function openai(list: Json[], done: boolean): Json | undefined {
  const message: Json = {};
  const calls: Json[] = [];
  const at = new Map<number, Json>();
  let usage: Json | undefined;
  let finish: string | undefined;
  let answered = false;
  const add = (key: string, v: unknown) => {
    if (typeof v === 'string') message[key] = (message[key] ?? '') + v;
  };
  for (const e of list) {
    usage = over(usage, e.usage);
    const choice = Array.isArray(e.choices) ? e.choices.find((c: Json) => (c?.index ?? 0) === 0) : undefined;
    if (!choice) continue;
    answered = true;
    if (typeof choice.finish_reason === 'string') finish = choice.finish_reason;
    const delta = choice.delta ?? choice.message ?? {};
    if (Array.isArray(delta.content)) message.content = [...(Array.isArray(message.content) ? message.content : message.content ? [message.content] : []), ...delta.content];
    else if (Array.isArray(message.content)) {
      if (delta.content) message.content.push(delta.content);
    } else add('content', delta.content);
    add('reasoning_content', delta.reasoning_content);
    add('reasoning', delta.reasoning);
    for (const part of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      if (!isObject(part)) continue;
      // Some providers give no index, or index 0 to every call: a new id is then a new call.
      let call = typeof part.index === 'number' ? at.get(part.index) : part.id ? undefined : calls.at(-1);
      if (!call || (part.id && call.id && part.id !== call.id)) {
        call = { type: 'function', function: { arguments: '' } };
        calls.push(call);
        if (typeof part.index === 'number') at.set(part.index, call);
      }
      if (part.id) call.id = part.id;
      if (part.function?.name && !call.function.name) call.function.name = part.function.name;
      const args = part.function?.arguments;
      if (typeof args === 'string') call.function.arguments += args;
      else if (isObject(args)) call.function.arguments += JSON.stringify(args);
      if (part.extra_content) call.extra_content = over(call.extra_content, part.extra_content);
    }
  }
  if (!answered || (!finish && !done)) return undefined;
  if (calls.length) message.tool_calls = calls;
  return { choices: [{ index: 0, message, finish_reason: finish }], ...(usage ? { usage } : {}) };
}

function gemini(list: Json[]): Json | undefined {
  const parts: Json[] = [];
  let candidate: Json | undefined;
  let usageMetadata: Json | undefined;
  let refused: Json | undefined;
  const onlyText = (p: Json | undefined): p is Json => typeof p?.text === 'string' && !p.functionCall;
  for (const e of list) {
    usageMetadata = over(usageMetadata, e.usageMetadata);
    if (e.promptFeedback?.blockReason) refused = e.promptFeedback;
    const c = e.candidates?.[0];
    if (!c) continue;
    candidate = over(candidate, c);
    for (const p of c.content?.parts ?? []) {
      const last = parts.at(-1);
      // One text, sent in pieces, is one part again.
      if (onlyText(p) && onlyText(last) && Boolean(p.thought) === Boolean(last.thought)) Object.assign(last, p, { text: last.text + p.text });
      else parts.push({ ...p });
    }
  }
  if (!candidate?.finishReason && !refused) return undefined;
  return { ...(candidate ? { candidates: [{ ...candidate, content: { ...candidate.content, parts } }] } : {}), ...(refused ? { promptFeedback: refused } : {}), ...(usageMetadata ? { usageMetadata } : {}) };
}

/** The whole JSON answer a finished stream describes. A stream that stopped early or failed throws. */
export function assembleStream(format: StreamFormat, text: string): Json {
  const list = events(text);
  const at = list.findIndex((e) => isObject(e.error));
  if (at >= 0) throw failedInside(list[at].error, at > 0);
  const whole = format === 'anthropic' ? anthropic(list) : format === 'gemini' ? gemini(list) : openai(list, /^data:\s*\[DONE\]/m.test(text));
  if (!whole) throw broken('the provider stopped before its answer was complete');
  return whole;
}

/** The last event of a stream. Nothing after it matters, even when the provider leaves the connection open. */
const LAST_EVENT = /(^|\n)(data:\s*\[DONE\]|event:\s*message_stop\r?\ndata:[^\n]*)\r?\n/;

/** Models at endpoints that refused a stream, did not send one, or left out the token counts: asked without one from then on. */
const plainOnly = new Set<string>();

/**
 * One provider call. With `opts.stream` it asks for a stream (`streamed`) and returns the rebuilt answer; where the
 * provider does not take part, it makes the `plain` call as before. Without it, only the `plain` call is made.
 */
export async function callModel(
  format: StreamFormat,
  model: string,
  plain: { url: string; init: RequestInit },
  streamed: { url: string; init: RequestInit },
  opts: UpstreamCallOptions & { stream?: { silenceMs?: number } },
): Promise<{ res: Response; text: string }> {
  const { stream, ...rest } = opts;
  const key = `${plain.url} ${model}`;
  if (!stream || plainOnly.has(key)) return callProvider(plain.url, plain.init, rest);
  const { res, text } = await callProvider(streamed.url, streamed.init, { ...rest, silenceMs: stream.silenceMs, lastEvent: LAST_EVENT });
  if (!res.ok) {
    if (![400, 404, 405, 406, 415, 422, 501].includes(res.status) || !/stream/i.test(text)) return { res, text };
    // Refused before it answered, so nothing was billed.
    const again = await callProvider(plain.url, plain.init, rest);
    if (again.res.ok) plainOnly.add(key);
    return again;
  }
  if (!/text\/event-stream/i.test(res.headers.get('content-type') ?? '') && !/^\s*(data|event|id|:)/.test(text)) {
    plainOnly.add(key);
    return { res, text };
  }
  const whole = assembleStream(format, text);
  if (format === 'openai' && !whole.usage) plainOnly.add(key);
  return { res, text: JSON.stringify(whole) };
}

/** The same JSON request, asking for a stream. */
export function streamBody(init: RequestInit, extra: Json = {}): RequestInit {
  return { ...init, body: JSON.stringify({ ...(JSON.parse(String(init.body)) as Json), stream: true, ...extra }) };
}
