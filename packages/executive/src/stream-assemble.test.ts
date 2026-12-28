import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { anthropicMessages, openAiCompatible, vertexAnthropic, vertexGemini, type CatalogEntry, type ChatRequest, type ModelAdapter, type ModelUpstreamError } from './models.js';

const req: ChatRequest = { messages: [{ role: 'user', content: 'hi' }], maxTokens: 100 };
let seq = 0;
/** Its own model id, so what one test teaches about a provider does not reach the next. */
const entry = (provider: string): CatalogEntry => ({ provider, id: `model-${++seq}`, region: 'r' });
const sse = (events: unknown[], opts: { done?: boolean; named?: boolean } = {}) =>
  events.map((e) => `${opts.named ? `event: ${(e as { type: string }).type}\n` : ''}data: ${JSON.stringify(e)}\n\n`).join('') + (opts.done ? 'data: [DONE]\n\n' : '');
/** Cut into small pieces, so an event or a character may be split anywhere. */
const body = (text: string, open = false) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      const bytes = new TextEncoder().encode(text);
      for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7));
      if (!open) c.close();
    },
  });
const stream = (text: string, open = false) => new Response(body(text, open), { headers: { 'content-type': 'text/event-stream' } });
type Sent = { url: string; body: Record<string, any> };
function provider(answer: (sent: Sent, n: number) => Response): { fetch: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    fetch: (async (url: any, init: any) => {
      sent.push({ url: String(url), body: JSON.parse(init.body) });
      return answer(sent.at(-1)!, sent.length);
    }) as typeof fetch,
  };
}
const thrown = async (p: Promise<unknown>) => p.then(() => assert.fail('it was answered'), (e) => e as ModelUpstreamError);

const anthropicWhole = {
  content: [
    { type: 'thinking', thinking: 'Look it up. Then say é.', signature: 'sig-1' },
    { type: 'redacted_thinking', data: 'zz' },
    { type: 'text', text: 'One moment, please.' },
    { type: 'tool_use', id: 't1', name: 'search', input: { q: 'a "b"', n: 2 } },
    { type: 'tool_use', id: 't2', name: 'list', input: {} },
  ],
  stop_reason: 'tool_use',
  usage: { input_tokens: 11, output_tokens: 42, cache_read_input_tokens: 5, cache_creation_input_tokens: 7, cache_creation: { ephemeral_1h_input_tokens: 3 }, output_tokens_details: { thinking_tokens: 20 } },
};
const anthropicEvents = [
  { type: 'message_start', message: { id: 'm', content: [], stop_reason: null, usage: { input_tokens: 11, output_tokens: 1, cache_read_input_tokens: 5, cache_creation_input_tokens: 7, cache_creation: { ephemeral_1h_input_tokens: 3 } } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
  { type: 'ping' },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Look it up. ' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Then say é.' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-1' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'zz' } },
  { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'One moment, ' } },
  { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'please.' } },
  { type: 'content_block_start', index: 3, content_block: { type: 'tool_use', id: 't1', name: 'search', input: {} } },
  { type: 'content_block_delta', index: 3, delta: { type: 'input_json_delta', partial_json: '{"q":"a \\"b' } },
  { type: 'content_block_delta', index: 3, delta: { type: 'input_json_delta', partial_json: '\\"","n":2}' } },
  { type: 'content_block_start', index: 4, content_block: { type: 'tool_use', id: 't2', name: 'list', input: {} } },
  { type: 'content_block_delta', index: 4, delta: { type: 'input_json_delta', partial_json: '' } },
  { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { input_tokens: null, output_tokens: 42, output_tokens_details: { thinking_tokens: 20 } } },
  { type: 'message_stop' },
];

const openAiWhole = {
  choices: [{ index: 0, message: { content: 'Hello there', reasoning_content: 'think twice', tool_calls: [
    { id: 'c1', type: 'function', function: { name: 'search', arguments: '{"q":1}' }, extra_content: { google: { thought_signature: 'ts' } } },
    { id: 'c2', type: 'function', function: { name: 'list', arguments: '{}' } },
  ] }, finish_reason: 'tool_calls' }],
  usage: { prompt_tokens: 30, completion_tokens: 12, total_tokens: 47, prompt_tokens_details: { cached_tokens: 10 }, completion_tokens_details: { reasoning_tokens: 5 } },
};
const delta = (d: unknown, finish_reason: string | null = null) => ({ choices: [{ index: 0, delta: d, finish_reason }], usage: null });
const openAiEvents = [
  delta({ role: 'assistant', content: '' }),
  delta({ reasoning_content: 'think ' }),
  delta({ reasoning_content: 'twice' }),
  delta({ content: 'Hello ' }),
  delta({ content: 'there' }),
  delta({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'search', arguments: '' }, extra_content: { google: { thought_signature: 'ts' } } }] }),
  delta({ tool_calls: [{ index: 0, function: { arguments: '{"q"' } }] }),
  delta({ tool_calls: [{ index: 0, function: { arguments: ':1}' } }] }),
  delta({ tool_calls: [{ index: 1, id: 'c2', type: 'function', function: { name: 'list', arguments: '{}' } }] }),
  delta({}, 'tool_calls'),
  { choices: [], usage: openAiWhole.usage },
];

const geminiWhole = {
  candidates: [{ content: { role: 'model', parts: [{ text: 'first think', thought: true }, { text: 'Hello there' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 9, thoughtsTokenCount: 4, cachedContentTokenCount: 6 },
};
const geminiEvents = [
  { candidates: [{ content: { role: 'model', parts: [{ text: 'first ', thought: true }] } }], usageMetadata: { promptTokenCount: 20 } },
  { candidates: [{ content: { role: 'model', parts: [{ text: 'think', thought: true }] } }] },
  { candidates: [{ content: { role: 'model', parts: [{ text: 'Hello ' }] } }], usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 2 } },
  { candidates: [{ content: { role: 'model', parts: [{ text: 'there' }] }, finishReason: 'STOP' }], usageMetadata: geminiWhole.usageMetadata },
];

type Format = { name: string; adapter(f: typeof fetch): ModelAdapter; whole: unknown; events: string; streamed(s: Sent): boolean };
const formats: Format[] = [
  { name: 'anthropic', adapter: (f) => anthropicMessages({ fetch: f, apiKey: async () => 'k' }), whole: anthropicWhole, events: sse(anthropicEvents, { named: true }), streamed: (s) => s.body.stream === true },
  { name: 'vertex-anthropic', adapter: (f) => vertexAnthropic({ fetch: f, accessToken: async () => 't', project: 'p' }), whole: anthropicWhole, events: sse(anthropicEvents, { named: true }), streamed: (s) => s.body.stream === true && s.url.endsWith(':streamRawPredict') },
  { name: 'openai', adapter: (f) => openAiCompatible({ fetch: f, apiKey: async () => 'k', googleThoughtSignatures: true }), whole: openAiWhole, events: sse(openAiEvents, { done: true }), streamed: (s) => s.body.stream === true && s.body.stream_options.include_usage === true },
  { name: 'vertex-gemini', adapter: (f) => vertexGemini({ fetch: f, accessToken: async () => 't', project: 'p' }), whole: geminiWhole, events: sse(geminiEvents), streamed: (s) => s.url.endsWith(':streamGenerateContent?alt=sse') },
];

for (const f of formats) {
  describe(`E5 M2 a streamed answer is the same answer: ${f.name} (GAP-553)`, () => {
    it('text, thinking, tool calls, finish and token counts equal the answer without a stream', async () => {
      const p = provider((s) => (f.streamed(s) ? stream(f.events) : Response.json(f.whole)));
      const e = entry(f.name);
      const plain = await f.adapter(p.fetch).complete(e, req);
      const streamed = await f.adapter(p.fetch).complete(e, req, { stream: { silenceMs: 1000 } });
      assert.deepEqual(p.sent.map(f.streamed), [false, true]);
      assert.ok(plain.usage && plain.usage.output > 0);
      // A thinking model's calls carry the entry that wrote them; both calls name the same one.
      assert.deepEqual(streamed, plain);
    });
    it('a provider that refuses streams is asked the plain way, then and afterwards', async () => {
      const p = provider((s) => (f.streamed(s) ? Response.json({ error: { message: 'stream is not supported for this model' } }, { status: 400 }) : Response.json(f.whole)));
      const e = entry(f.name);
      for (let i = 0; i < 2; i++) assert.ok((await f.adapter(p.fetch).complete(e, req, { stream: { silenceMs: 1000 } })).usage);
      assert.deepEqual(p.sent.map(f.streamed), [true, false, false]);
    });
    it('a plain answer to a streamed request is read as it is', async () => {
      const p = provider(() => Response.json(f.whole));
      assert.ok((await f.adapter(p.fetch).complete(entry(f.name), req, { stream: {} })).usage);
      assert.equal(p.sent.length, 1);
    });
    it('another refusal is not retried without a stream', async () => {
      const p = provider(() => Response.json({ error: { message: 'too busy' } }, { status: 429, headers: { 'retry-after': '2' } }));
      const e = await thrown(f.adapter(p.fetch).complete(entry(f.name), req, { stream: {} }));
      assert.deepEqual([e.status, e.upstreamStatus, e.detail.retryAfterMs, p.sent.length], [429, 429, 2000, 1]);
    });
    it('silence before the first bytes, and between bytes, ends the call and it counts as billed', async () => {
      const silent = (async (_u: any, init: any) => new Promise((_r, x) => init.signal.addEventListener('abort', () => x(init.signal.reason)))) as typeof fetch;
      const half = (async (_u: any, init: any) => {
        const text = f.events.slice(0, 120);
        return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)); init.signal.addEventListener('abort', () => c.error(init.signal.reason)); } }), { headers: { 'content-type': 'text/event-stream' } });
      }) as typeof fetch;
      for (const fetching of [silent, half]) {
        const t = Date.now();
        const e = await thrown(f.adapter(fetching).complete(entry(f.name), req, { stream: { silenceMs: 40 } }));
        assert.deepEqual([e.code, e.detail.mayBeBilled], ['upstream_timeout', true]);
        assert.ok(Date.now() - t < 1500);
      }
    });
    it('a stream that stops early is no answer, and counts as billed', async () => {
      const cut = f.events.slice(0, f.events.lastIndexOf('data: ', f.events.length - (f.name === 'openai' ? 400 : 10)));
      const e = await thrown(f.adapter(provider(() => stream(cut)).fetch).complete(entry(f.name), req, { stream: {} }));
      assert.deepEqual([e.code, e.detail.mayBeBilled], ['upstream_broken', true]);
    });
  });
}

describe('E5 M2 what a stream may hold besides the answer (GAP-553)', () => {
  const claude = (f: typeof fetch) => anthropicMessages({ fetch: f, apiKey: async () => 'k' });
  const open = (f: typeof fetch) => openAiCompatible({ fetch: f, apiKey: async () => 'k' });

  it('a slow provider that keeps sending is not silent', async () => {
    const slow = (async () => new Response(new ReadableStream({
      async start(c) {
        for (const e of anthropicEvents) {
          await new Promise((r) => setTimeout(r, 15));
          c.enqueue(new TextEncoder().encode(sse([e], { named: true })));
        }
        c.close();
      },
    }), { headers: { 'content-type': 'text/event-stream' } })) as typeof fetch;
    assert.equal((await claude(slow).complete(entry('anthropic'), req, { stream: { silenceMs: 120 } })).usage?.output, 42);
  });
  it('the answer is complete at its last event, even when the connection stays open', async () => {
    for (const [adapter, text] of [[claude, sse(anthropicEvents, { named: true })], [open, sse(openAiEvents, { done: true })]] as const) {
      const r = await adapter(provider(() => stream(text, true)).fetch).complete(entry('x'), req, { stream: { silenceMs: 500 } });
      assert.equal(r.toolCalls?.length, 2);
    }
  });
  it('an error inside the stream is the provider failing; it is billed only when an answer had begun', async () => {
    const error = { type: 'error', error: { type: 'overloaded_error', message: 'busy' } };
    for (const [events, billed] of [[[error], false], [[...anthropicEvents.slice(0, 5), error], true]] as const) {
      const e = await thrown(claude(provider(() => stream(sse([...events], { named: true }))).fetch).complete(entry('anthropic'), req, { stream: {} }));
      assert.deepEqual([e.upstreamStatus, e.detail.mayBeBilled], [529, billed]);
    }
  });
  it('a provider that streams without token counts is asked without a stream from then on', async () => {
    const p = provider((s) => (s.body.stream ? stream(sse(openAiEvents.slice(0, -1), { done: true })) : Response.json(openAiWhole)));
    const e = entry('openai');
    assert.equal((await open(p.fetch).complete(e, req, { stream: {} })).usage, null);
    assert.equal((await open(p.fetch).complete(e, req, { stream: {} })).usage?.input, 20);
  });
  it('tool calls that all carry index 0, or none, stay apart', async () => {
    for (const index of [{ index: 0 }, {}]) {
      const events = [
        delta({ tool_calls: [{ ...index, id: 'a', function: { name: 'one', arguments: '{"x":' } }] }),
        delta({ tool_calls: [{ ...index, function: { arguments: '1}' } }] }),
        delta({ tool_calls: [{ ...index, id: 'b', function: { name: 'two', arguments: '{}' } }] }, 'tool_calls'),
      ];
      const r = await open(provider(() => stream(sse(events, { done: true }))).fetch).complete(entry('openai'), req, { stream: {} });
      assert.deepEqual(r.toolCalls?.map((t) => [t.id, t.function.name, t.function.arguments]), [['a', 'one', '{"x":1}'], ['b', 'two', '{}']]);
    }
  });
  it('Gemini function calls keep their signature, and a refused prompt is an empty answer with its count', async () => {
    const g = (t: string) => vertexGemini({ fetch: provider(() => stream(t)).fetch, accessToken: async () => 't', project: 'p' }).complete(entry('vertex-gemini'), req, { stream: {} });
    const r = await g(sse([{ candidates: [{ content: { parts: [{ functionCall: { name: 'f', args: { a: 1 } }, thoughtSignature: 's' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } }]));
    assert.equal(r.toolCalls?.[0].extra_content?.google?.thought_signature, 's');
    assert.deepEqual((await g(sse([{ promptFeedback: { blockReason: 'SAFETY' }, usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 0 } }]))).usage, { input: 3, output: 0 });
  });
});
