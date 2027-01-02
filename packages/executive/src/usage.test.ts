import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { costUsd } from '@beercanlabs/factory-budget';
import { addUsage, anthropicUsage, converseUsage, geminiUsage, openAiUsage } from './usage.js';
import { usageFromJson, SseMeter } from './meter.js';
import { complete } from './complete.js';
import { fullReferencePrice, resolveModelReference } from './discovery.js';
import { toAnthropicMessages, toConverse, type ChatMessage, type ChatRequest } from './models.js';

describe('E5 every provider’s token counts are read in full (GAP-474)', () => {
  it('Claude: cached tokens are counted apart from the input', () => {
    assert.deepEqual(anthropicUsage({ input_tokens: 50, cache_read_input_tokens: 9000, cache_creation_input_tokens: 1000, output_tokens: 7, cache_creation: { ephemeral_1h_input_tokens: 400 } }), { input: 50, output: 7, cacheRead: 9000, cacheWrite: 1000, cacheWriteLong: 400 });
    assert.deepEqual(converseUsage({ inputTokens: 50, cacheReadInputTokens: 9000, cacheWriteInputTokens: 1000, outputTokens: 7, cacheDetails: [{ ttl: '1h', inputTokens: 400 }] }), { input: 50, output: 7, cacheRead: 9000, cacheWrite: 1000, cacheWriteLong: 400 });
    assert.equal(anthropicUsage(undefined), null);
  });
  it('Gemini: thinking is output, and an answer that is all thinking is still counted', () => {
    assert.deepEqual(geminiUsage({ promptTokenCount: 100, cachedContentTokenCount: 60, candidatesTokenCount: 10, thoughtsTokenCount: 900, toolUsePromptTokenCount: 5 }), { input: 45, output: 910, cacheRead: 60, reasoning: 900 });
    assert.deepEqual(geminiUsage({ promptTokenCount: 100, thoughtsTokenCount: 900 }), { input: 100, output: 900, reasoning: 900 });
    assert.equal(geminiUsage({ promptTokenCount: 100 }), null);
  });
  it('OpenAI formats: cached tokens leave the input; thinking is added only where the total shows it was apart', () => {
    assert.deepEqual(openAiUsage({ prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, prompt_tokens_details: { cached_tokens: 900 }, completion_tokens_details: { reasoning_tokens: 40 } }), { input: 100, output: 50, cacheRead: 900, reasoning: 40 });
    assert.deepEqual(openAiUsage({ prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1090, completion_tokens_details: { reasoning_tokens: 40 } }), { input: 1000, output: 90, reasoning: 40 });
    assert.deepEqual(openAiUsage({ prompt_tokens: 10, completion_tokens: 5, completion_tokens_details: { reasoning_tokens: 300 } }), { input: 10, output: 305, reasoning: 300 });
    assert.deepEqual(openAiUsage({ input_tokens: 1000, output_tokens: 50, input_tokens_details: { cached_tokens: 900 } }), { input: 100, output: 50, cacheRead: 900 });
  });
  it('native routes read the same counts, streamed or not', () => {
    assert.deepEqual(usageFromJson('openai', { model: 'm', usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 315, completion_tokens_details: { reasoning_tokens: 300 } } }), { model: 'm', input: 10, output: 305, cacheRead: 0, cacheWrite: 0, reasoning: 300 });
    const m = new SseMeter('anthropic');
    m.feed('data: {"type":"message_start","message":{"model":"m","usage":{"input_tokens":5,"cache_read_input_tokens":70,"cache_creation_input_tokens":20}}}\n\n');
    m.feed('data: {"type":"message_delta","usage":{"output_tokens":9}}\n\n');
    assert.deepEqual(m.result(), { model: 'm', input: 5, output: 9, cacheRead: 70, cacheWrite: 20 });
  });
  it('calls made together are summed, thinking and cache included', () => {
    assert.deepEqual(addUsage({ input: 1, output: 2, cacheRead: 3 }, { input: 10, output: 20, reasoning: 4 }), { input: 11, output: 22, cacheRead: 3, reasoning: 4 });
    assert.equal(addUsage(null, null), null);
  });
  it('a retry that also gives only thinking is still counted', async () => {
    const adapter = { complete: async () => ({ content: '', reasoning: 'hm', finishReason: 'stop', usage: { input: 100, output: 50 } }) };
    const r = await complete({ entry: { provider: 'p', id: 'x' }, adapters: { p: adapter }, body: { messages: [{ role: 'user', content: 'hi' }] } });
    assert.deepEqual(r.ok && r.result.usage, { input: 200, output: 100 });
  });
  it('d5.1 cost equals a hand calculation to 8 decimals', () => {
    const price = fullReferencePrice('claude-opus-5-6')!;
    assert.deepEqual(price, { inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.2, cacheWritePerMTok: 5 });
    const u = anthropicUsage({ input_tokens: 53, cache_read_input_tokens: 9001, cache_creation_input_tokens: 1003, output_tokens: 217 })!;
    // 53 x 4 + 217 x 20 + 9001 x 0.2 + 1003 x 5 = 11,367.2 per million
    assert.equal(costUsd({ cacheRead: 0, cacheWrite: 0, ...u }, price), 0.0113672);
    assert.equal(costUsd({ input: 0, output: 0, cacheRead: 0, cacheWrite: 1000, cacheWriteLong: 1000 }, price), 0.008);
  });
  it('a long prompt is billed at its own rates, cached input included', () => {
    const p = fullReferencePrice('claude-haiku-5-5')!;
    assert.equal(costUsd({ input: 100_000, output: 0, cacheRead: 0, cacheWrite: 0 }, p), 0.01);
    assert.equal(costUsd({ input: 1, output: 1000, cacheRead: 100_000, cacheWrite: 0 }, p), (0.5 + 2500 + 100_000 * 0.05) / 1e6);
  });
  it('a reference price is only for the exact model or its dated version', () => {
    const price = (id: string) => resolveModelReference(id).price?.inputPerMTok;
    assert.equal(price('claude-opus-5-6'), 4);
    assert.equal(price('claude-opus-5-20260101'), 5);
    assert.equal(price('claude-haiku-4-5@20251001'), 1);
    assert.equal(price('claude-3-opus'), 15);
    for (const id of ['claude-opus-5-9', 'gemini-2.5-flash-lite', 'claude-opus', 'gpt-4o-audio-preview', 'grok-4.7-fast']) assert.equal(price(id), undefined, id);
  });
});

describe('E5 prompt caching is asked for only where it can save (GAP-474)', () => {
  const long = 'word '.repeat(4000);
  const history: ChatMessage[] = [
    { role: 'system', content: long },
    { role: 'user', content: 'a' },
    { role: 'assistant', content: '', toolCalls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
    { role: 'tool', toolCallId: 't1', content: 'r' },
  ];
  const req = (o: Partial<ChatRequest> = {}): ChatRequest => ({ messages: history, maxTokens: 10, ...o });
  const marks = (x: unknown) => JSON.stringify(x).match(/cache_control|cachePoint/g)?.length ?? 0;

  it('marks the system prompt and the last two user turns', () => {
    const a = toAnthropicMessages(req({ cachePrompt: true }), 'claude-opus-5-6') as any;
    assert.equal(marks(a), 3);
    assert.deepEqual(a.system.at(-1).cache_control, { type: 'ephemeral' });
    assert.deepEqual(a.messages.at(-1).content.at(-1), { type: 'tool_result', tool_use_id: 't1', content: 'r', cache_control: { type: 'ephemeral' } });
    assert.ok(a.messages[0].content[0].cache_control);
    const c = toConverse(req({ cachePrompt: true }), 'us.anthropic.claude-sonnet-4-6') as any;
    assert.equal(marks(c), 3);
    assert.deepEqual(c.system.at(-1), { cachePoint: { type: 'default' } });
    assert.deepEqual(c.messages.at(-1).content.at(-1), { cachePoint: { type: 'default' } });
  });
  it('what the last call marked is an unchanged prefix of the next', () => {
    // A plain string is the API's shorthand for one text block, so both render the same prompt.
    const strip = (x: any) => JSON.stringify(x, (k, v) => (k === 'cache_control' ? undefined : k === 'content' && typeof v === 'string' ? [{ type: 'text', text: v }] : v));
    const first = toAnthropicMessages(req({ cachePrompt: true }), 'claude-opus-5-6') as any;
    const next = toAnthropicMessages(req({ cachePrompt: true, messages: [...history, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'more' }] }), 'claude-opus-5-6') as any;
    assert.equal(strip(next.messages.slice(0, 3)), strip(first.messages));
    assert.ok(next.messages[2].content.at(-1).cache_control, 'the earlier mark is still there to be found');
  });
  it('d5.3 without the request, for another model or a short prompt, the request is unchanged', () => {
    for (const [id, o] of [['claude-opus-5-6', {}], ['deepseek.v3.2', { cachePrompt: true }]] as const) {
      const plain = JSON.stringify(toConverse(req(), id));
      assert.equal(JSON.stringify(toConverse(req(o), id)), plain, id);
      assert.equal(JSON.stringify(toAnthropicMessages(req(o), id)), JSON.stringify(toAnthropicMessages(req(), id)), id);
    }
    const short: ChatMessage[] = [{ role: 'user', content: 'hi' }];
    assert.equal(marks(toAnthropicMessages({ messages: short, cachePrompt: true }, 'claude-opus-5-6')), 0);
    assert.equal(marks(toAnthropicMessages(req({ cachePrompt: true, messages: [{ role: 'user', content: 'word '.repeat(1000) }] }), 'claude-haiku-4-5')), 0, 'under Haiku 4.5’s 4,096 tokens');
  });
});

describe('GAP-576 Gemini counts of an answer that failed', () => {
  it('takes the output from the total, and never takes an answer with content to be free', () => {
    assert.deepEqual(geminiUsage({ promptTokenCount: 10, totalTokenCount: 10 }, false), { input: 10, output: 0 });
    assert.deepEqual(geminiUsage({ promptTokenCount: 10, toolUsePromptTokenCount: 2, totalTokenCount: 15 }, false), { input: 12, output: 3 });
    assert.equal(geminiUsage({ promptTokenCount: 10, totalTokenCount: 10 }), null);
    assert.equal(geminiUsage({ promptTokenCount: 10 }, false), null);
    assert.equal(geminiUsage({ promptTokenCount: 10, totalTokenCount: 4 }, false), null);
  });
});
