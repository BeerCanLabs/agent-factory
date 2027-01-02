import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { complete, findModel } from './complete.js';
import { ModelUpstreamError, type CatalogEntry, type ChatRequest, type ChatResult, type ModelAdapter, type ModelCatalog } from './models.js';

const ENTRY: CatalogEntry = { provider: 'fake', id: 'fake-model-1', region: 'us-east-1' };
const BODY = { model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hello' }], max_tokens: 64 };
const RESULT: ChatResult = { content: 'Hi.', finishReason: 'stop', usage: { input: 5, output: 1 } };

/** An adapter that records what it was called with. */
const recording = (outcome: () => Promise<ChatResult>) => {
  const calls: Array<{ entry: CatalogEntry; req: ChatRequest }> = [];
  const adapter: ModelAdapter = {
    async complete(entry, req) {
      calls.push({ entry, req });
      return outcome();
    },
  };
  return { adapter, calls };
};

describe('findModel', () => {
  const catalog: ModelCatalog = { 'claude-sonnet-4-6': ENTRY };

  it('finds a model the catalog offers', () => {
    assert.equal(findModel(catalog, 'claude-sonnet-4-6'), ENTRY);
  });

  it('does not find a model it does not offer', () => {
    assert.equal(findModel(catalog, 'claude-sonnet-4-5'), undefined);
  });

  it('never treats an inherited object property as a model', () => {
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) assert.equal(findModel(catalog, name), undefined, name);
  });
});

describe('complete', () => {
  it('calls the provider\'s adapter with the entry and the parsed request, and returns both with the result', async () => {
    const { adapter, calls } = recording(async () => RESULT);
    const done = await complete({ entry: ENTRY, adapters: { fake: adapter }, body: BODY });
    assert.deepEqual(done, { ok: true, request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 64 }, result: RESULT });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].entry, ENTRY);
    assert.deepEqual(calls[0].req, { messages: [{ role: 'user', content: 'hello' }], maxTokens: 64 });
  });

  it('refuses a body that is not a valid chat request, with the reason, and calls no provider', async () => {
    const { adapter, calls } = recording(async () => RESULT);
    const adapters = { fake: adapter };
    assert.deepEqual(await complete({ entry: ENTRY, adapters, body: { model: 'm' } }), { ok: false, kind: 'refused', status: 400, code: 'messages_required' });
    assert.deepEqual(await complete({ entry: ENTRY, adapters, body: { model: 'm', messages: [{ role: 'function', content: 'x' }] } }), {
      ok: false,
      kind: 'refused',
      status: 400,
      code: 'unsupported_role',
    });
    // A tool result must name the call it answers (GAP-173).
    assert.deepEqual(await complete({ entry: ENTRY, adapters, body: { model: 'm', messages: [{ role: 'tool', content: 'x' }] } }), {
      ok: false,
      kind: 'refused',
      status: 400,
      code: 'invalid_tool_message',
    });
    assert.equal(calls.length, 0);
  });

  it('refuses a provider it has no adapter for, naming the provider', async () => {
    assert.deepEqual(await complete({ entry: ENTRY, adapters: {}, body: BODY }), { ok: false, kind: 'refused', status: 503, code: 'provider_unavailable', detail: { provider: 'fake' } });
  });

  it('never treats an inherited object property as an adapter', async () => {
    const entry = { ...ENTRY, provider: 'constructor' };
    const done = await complete({ entry, adapters: {}, body: BODY });
    assert.deepEqual(done, { ok: false, kind: 'refused', status: 503, code: 'provider_unavailable', detail: { provider: 'constructor' } });
  });

  it('checks the body before the provider, so a bad body is reported even when the provider is also missing', async () => {
    const done = await complete({ entry: ENTRY, adapters: {}, body: { model: 'm' } });
    assert.deepEqual(done, { ok: false, kind: 'refused', status: 400, code: 'messages_required' });
  });

  it('returns an upstream failure as the adapter reported it, not rewritten', async () => {
    const failure = new ModelUpstreamError(429, 'upstream_throttled', 'Too many requests', 429);
    const { adapter } = recording(async () => {
      throw failure;
    });
    const done = await complete({ entry: ENTRY, adapters: { fake: adapter }, body: BODY });
    assert.equal(done.ok === false && done.kind === 'upstream' && done.error, failure);
  });

  it('wraps any other failure as a 502 upstream_error carrying its message', async () => {
    const boom = recording(async () => {
      throw new Error('socket hang up');
    });
    const done = await complete({ entry: ENTRY, adapters: { fake: boom.adapter }, body: BODY });
    assert.ok(done.ok === false && done.kind === 'upstream');
    assert.equal(done.error.status, 502);
    assert.equal(done.error.code, 'upstream_error');
    assert.equal(done.error.message, 'socket hang up');
    assert.ok(done.error instanceof ModelUpstreamError);

    const odd = recording(async () => {
      throw 'not an error object';
    });
    const done2 = await complete({ entry: ENTRY, adapters: { fake: odd.adapter }, body: BODY });
    assert.ok(done2.ok === false && done2.kind === 'upstream');
    assert.equal(done2.error.message, 'not an error object');
  });
});

describe('complete request shaping and reply repair', () => {
  it('fills a default maxTokens when the body omits one, above the old 4096 cap', async () => {
    const { adapter, calls } = recording(async () => RESULT);
    const done = await complete({
      entry: ENTRY,
      adapters: { fake: adapter },
      body: { model: 'claude-sonnet-5-5', messages: [{ role: 'user', content: 'hello' }] },
    });
    assert.equal(done.ok, true);
    if (!done.ok) return;
    assert.equal(done.request.maxTokens, 16384);
    assert.equal(calls[0].req.maxTokens, 16384);
  });

  it('continues once when the first reply is truncated, and concatenates the visible text', async () => {
    const replies: ChatResult[] = [
      { content: 'one ', finishReason: 'length', usage: { input: 5, output: 10 } },
      { content: 'two', finishReason: 'stop', usage: { input: 8, output: 3 } },
    ];
    const { adapter, calls } = recording(async () => replies.shift()!);
    const done = await complete({ entry: ENTRY, adapters: { fake: adapter }, body: BODY });
    assert.equal(done.ok, true);
    if (!done.ok) return;
    assert.equal(done.result.content, 'one two');
    assert.equal(done.result.finishReason, 'stop');
    assert.deepEqual(done.result.usage, { input: 13, output: 13 });
    assert.equal(calls.length, 2);
  });

  it('extracts JSON from a fenced reply, and retries once when the first reply is not JSON', async () => {
    const { adapter, calls } = recording(async () => ({
      content: 'Sure:\n```json\n{"ok":true,"model":"x"}\n```',
      finishReason: 'stop',
      usage: { input: 2, output: 8 },
    }));
    const done = await complete({
      entry: ENTRY,
      adapters: { fake: adapter },
      body: { model: 'm', messages: [{ role: 'user', content: 'json please' }], response_format: { type: 'json_object' } },
    });
    assert.equal(done.ok, true);
    if (!done.ok) return;
    assert.equal(done.result.content, '{"ok":true,"model":"x"}');
    assert.equal(calls.length, 1);

    const replies: ChatResult[] = [
      { content: 'I cannot.', finishReason: 'stop', usage: { input: 2, output: 3 } },
      { content: '{"ok":true}', finishReason: 'stop', usage: { input: 5, output: 4 } },
    ];
    const retry = recording(async () => replies.shift()!);
    const done2 = await complete({
      entry: ENTRY,
      adapters: { fake: retry.adapter },
      body: { model: 'm', messages: [{ role: 'user', content: 'json please' }], response_format: { type: 'json_object' } },
    });
    assert.equal(done2.ok, true);
    if (!done2.ok) return;
    assert.equal(done2.result.content, '{"ok":true}');
    assert.equal(retry.calls.length, 2);
  });

  it('never returns an empty reply when the model only emitted reasoning: retries, then fills from reasoning', async () => {
    const replies: ChatResult[] = [
      { content: '', reasoning: 'the answer is 42', finishReason: 'stop', usage: { input: 2, output: 6 } },
      { content: '42', finishReason: 'stop', usage: { input: 4, output: 1 } },
    ];
    const first = recording(async () => replies.shift()!);
    const done = await complete({
      entry: ENTRY,
      adapters: { fake: first.adapter },
      body: { model: 'deepseek-v3.2', messages: [{ role: 'user', content: 'what?' }] },
    });
    assert.equal(done.ok, true);
    if (!done.ok) return;
    assert.equal(done.result.content, '42');
    assert.equal(first.calls.length, 2);

    const only = recording(async () => ({
      content: '',
      reasoning: 'the answer is 7',
      finishReason: 'stop',
      usage: { input: 1, output: 2 },
    }));
    const done2 = await complete({
      entry: ENTRY,
      adapters: { fake: only.adapter },
      body: { model: 'deepseek-v3.2', messages: [{ role: 'user', content: 'what?' }] },
    });
    assert.equal(done2.ok, true);
    if (!done2.ok) return;
    assert.equal(done2.result.content, 'the answer is 7');
    // first call + one visible-answer retry that still came back empty, then fill
    assert.equal(only.calls.length, 2);
  });

  it('GAP-576 hands an empty answer back as it is unless told to ask again, and adds up what each try used', async () => {
    const empty: ChatResult = { content: '', finishReason: 'tool_calls', usage: { input: 5, output: 1 } };
    const plain = recording(async () => empty);
    assert.equal((await complete({ entry: ENTRY, adapters: { fake: plain.adapter }, body: BODY })).ok, true);
    assert.equal(plain.calls.length, 1);

    const replies = [empty, empty, RESULT];
    const heard: string[] = [];
    const third = recording(async () => replies.shift()!);
    const done = await complete({ entry: ENTRY, adapters: { fake: third.adapter }, body: BODY, empty: { waitMs: () => 1, onRetry: (r) => heard.push(r) } });
    assert.ok(done.ok);
    assert.deepEqual([done.result.content, done.result.usage, heard], ['Hi.', { input: 15, output: 3 }, ['tool_calls', 'tool_calls']]);
  });

  it('treats a null content tool-call reply as empty text, not a crash', async () => {
    const { adapter } = recording(async () => ({
      content: null as unknown as string,
      finishReason: 'tool_calls',
      usage: null,
      toolCalls: [{ id: 'c1', type: 'function', function: { name: 'factory_get_models', arguments: '{}' } }],
    }));
    const done = await complete({ entry: ENTRY, adapters: { fake: adapter }, body: BODY });
    assert.equal(done.ok, true);
    if (!done.ok) return;
    assert.equal(done.result.content, '');
    assert.equal(done.result.toolCalls?.[0].function.name, 'factory_get_models');
  });
});
