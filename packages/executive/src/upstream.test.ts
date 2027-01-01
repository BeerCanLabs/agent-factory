import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { badRequestReason, blockedError, callProvider, refused, retryAfterMs } from './upstream.js';
import { SseMeter } from './meter.js';
import { ModelUpstreamError } from './models.js';

const hang: typeof fetch = (_u, init) => new Promise((_r, x) => init!.signal!.addEventListener('abort', () => x(init!.signal!.reason)));
const thrown = async (p: Promise<unknown>) => p.then(() => assert.fail('no error'), (e) => e as ModelUpstreamError);

describe('E3 a provider call says how it ended', () => {
  // AbortSignal.timeout does not keep the process alive.
  let alive: NodeJS.Timeout;
  before(() => void (alive = setInterval(() => {}, 1000)));
  after(() => clearInterval(alive));
  it('a timeout is a 504 that may be billed; a cancelled call is not a timeout; no connection is not billed', async () => {
    const t = await thrown(callProvider('http://x', {}, { fetch: hang, timeoutMs: 20 }));
    assert.deepEqual([t.status, t.code, t.detail.mayBeBilled], [504, 'upstream_timeout', true]);
    const c = new AbortController();
    setTimeout(() => c.abort(new Error('stop')), 10);
    const a = await thrown(callProvider('http://x', {}, { fetch: hang, signal: c.signal }));
    assert.deepEqual([a.code, a.detail.mayBeBilled], ['cancelled', true]);
    const u = await thrown(callProvider('http://x', {}, { fetch: async () => { throw new TypeError('fetch failed'); } }));
    assert.deepEqual([u.status, u.code, u.detail.mayBeBilled], [502, 'upstream_unreachable', undefined]);
  });
  it('an answer that breaks while it is read may be billed', async () => {
    const body = new ReadableStream({ start: (s) => (s.enqueue(new Uint8Array([123])), setTimeout(() => s.error(new Error('reset')), 5)) });
    const b = await thrown(callProvider('http://x', {}, { fetch: async () => new Response(body) }));
    assert.deepEqual([b.status, b.code, b.detail.mayBeBilled], [502, 'upstream_broken', true]);
  });
  it('reads how long the provider asks to wait', () => {
    assert.equal(retryAfterMs('2'), 2000);
    assert.equal(retryAfterMs('0.5'), 500);
    assert.equal(retryAfterMs(new Date(10_000).toUTCString(), 4_000), 6_000);
    assert.equal(retryAfterMs('soon'), undefined);
    assert.equal(retryAfterMs(null), undefined);
    const r = refused(new Response('', { status: 503, headers: { 'retry-after': '3' } }), 'busy');
    assert.deepEqual([r.status, r.upstreamStatus, r.detail.retryAfterMs], [502, 503, 3000]);
  });
});

describe('E5 when a stream’s usage is final', () => {
  const feed = (provider: 'anthropic' | 'openai', ...events: object[]) => {
    const m = new SseMeter(provider);
    for (const e of events) m.feed(`data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`);
    return m;
  };
  const start = { type: 'message_start', message: { model: 'm', usage: { input_tokens: 5, output_tokens: 1 } } };
  it('Anthropic: only after a message_delta; after a break, only when the message had stopped', () => {
    assert.equal(feed('anthropic', start).final(false), false);
    const m = feed('anthropic', start, { type: 'message_delta', usage: { output_tokens: 9 } });
    assert.deepEqual([m.final(false), m.final(true)], [true, false]);
    assert.equal(feed('anthropic', start, { type: 'message_delta', usage: { output_tokens: 9 } }, { type: 'message_stop' }).final(true), true);
  });
  it('OpenAI: usage seen, and after a break only when the stream was done; incomplete responses are counted', () => {
    const u = { model: 'm', choices: [], usage: { prompt_tokens: 3, completion_tokens: 4 } };
    assert.deepEqual([feed('openai', u).final(false), feed('openai', u).final(true)], [true, false]);
    const r = feed('openai', { type: 'response.incomplete', response: { model: 'm', usage: { input_tokens: 3, output_tokens: 4 } } });
    assert.deepEqual([r.final(true), r.result()?.output], [true, 4]);
  });
  it('a stream without line ends does not grow memory', () => {
    const m = new SseMeter('openai');
    for (let i = 0; i < 12; i++) m.feed('x'.repeat(1 << 20));
    assert.ok((m as unknown as { buf: string }).buf.length <= 5 << 20);
  });
});

describe('M2 a filter refusal is read from its whole text', () => {
  const policy = 'Output blocked by content filtering policy';
  const xai = 'Content violates usage guidelines. Failed check: SAFETY_CHECK_TYPE_DATA_LEAKAGE';
  it("knows the sentence in Bedrock's wrapper, and xAI's 403", () => {
    assert.equal(blockedError({ message: `The model returned the following errors: ${policy}.` }), true);
    assert.equal(refused(new Response(null, { status: 403 }), 'x', xai).detail.blocked, true);
    assert.equal(blockedError('Content violates usage guidelines. Team: t, API key ID: k, Model: grok-3, Failed check: SAFETY_CHECK_TYPE_BIO', 403), true);
  });
  it('knows nothing else', () => {
    assert.equal(blockedError({ message: `Note: The model returned the following errors: ${policy}` }), false);
    assert.equal(blockedError({ message: `The model returned the following errors: ${policy} and more` }), false);
    assert.equal(blockedError(xai), false);
    assert.equal(blockedError(xai, 400), false);
    assert.equal(blockedError(`${xai} is a setting`, 403), false);
    assert.equal(blockedError(`Blocked? ${xai}`, 403), false);
    assert.equal(blockedError('Content violates usage guidelines.', 403), false);
  });
});

describe('E3 a refused request is named, never quoted (GAP-577)', () => {
  it('knows what the providers say about tool results, signatures, schemas and length', () => {
    for (const [text, reason] of [
      ['Please ensure that the number of function response parts is equal to the number of function call parts of the function call turn.', 'tool_results_missing'],
      ['messages.2: `tool_use` ids were found without `tool_result` blocks immediately after: toolu_1', 'tool_results_missing'],
      ["An assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'.", 'tool_results_missing'],
      ['Expected toolResult blocks at messages.2.content for the following Ids: t1', 'tool_results_missing'],
      ['Please ensure that function call turn comes immediately after a user turn or after a function response turn.', 'tool_turn_order'],
      ['Function call is missing a thought_signature in functionCall parts.', 'thought_signature'],
      ['GenerateContentRequest.tools[0].function_declarations[0].parameters.properties[a].items: missing field.', 'tool_schema'],
      ['The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).', 'prompt_too_long'],
    ]) assert.equal(badRequestReason(text), reason, text);
  });
  it('gives one fixed name for anything else', () => {
    for (const text of ['', 'Invalid value: "my private prompt"']) assert.equal(badRequestReason(text), 'bad_request_other');
  });
});
