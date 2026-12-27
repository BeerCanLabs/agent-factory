import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type net from 'node:net';
import { RunTokens } from '@beercanlabs/factory-auth';
import type { ChatRequest, ChatResult } from '@beercanlabs/factory-executive';
import { createGatekeeperEgress, unpricedOption, type ControlClient, type RunContext } from './gatekeeper-egress.js';

const tokens = new RunTokens('usage-test-run-token-key-0123456789abcd');
const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));

describe('E5 model calls are counted and priced in full on the routes (GAP-474)', { concurrency: false }, () => {
  const rows: Array<Record<string, any>> = [];
  const sent: ChatRequest[] = [];
  let answers: Array<Partial<ChatResult>> = [];
  let ctx: RunContext;
  let token = '';
  let now = 1_800_000_000_000;
  let gk: http.Server;
  let port = 0;
  let seq = 0;
  const cached = { inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.2, cacheWritePerMTok: 5 };
  const control: ControlClient = {
    async runContext(id) { return id === ctx.run.runId ? structuredClone(ctx) : null; },
    async requestApproval() { throw new Error('unused'); },
    async consumeApproval() { return false; },
    async ledger(e) { rows.push(e); },
  };
  before(async () => {
    gk = createGatekeeperEgress({
      routes: [{ id: 'models', kind: 'models' }, { id: 'openai', kind: 'llm', provider: 'openai', upstream: 'http://127.0.0.1:1' }],
      prices: { m1: cached },
      modelCatalog: { m1: { provider: 'p', id: 'claude-opus-5-6', price: cached }, plain: { provider: 'p', id: 'claude-opus-5-6', price: { inputPerMTok: 4, outputPerMTok: 20 } } },
      defaultModel: 'm1',
      modelAdapters: { p: { async complete(_e, req) { sent.push(req); return { content: 'hi', finishReason: 'stop', usage: { input: 1, output: 1 }, ...answers.shift() }; } } },
      runTokens: tokens, control, providers: [], contextTtlMs: 0, now: () => now,
    });
    port = await listen(gk);
  });
  after(() => void gk.close());
  beforeEach(async () => {
    rows.length = sent.length = 0;
    answers = [];
    ctx = { run: { runId: `r${++seq}`, agentId: 'a', state: 'WORKING', live: true }, agentState: 'WORKING', policySet: true, policy: { routes: ['models', 'openai'], models: ['m1', 'plain'] }, spend: { run: 0, day: 0, month: 0 } };
    token = await tokens.mint({ runId: ctx.run.runId, agentId: 'a' });
  });
  const post = async (path: string, body: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    return { status: r.status, json: (await r.json()) as any };
  };
  const chat = (messages: unknown[] = [{ role: 'user', content: 'hi' }]) => post('/models/v1/chat/completions', { messages });
  const llm = () => rows.filter((r) => r.type === 'llm');

  it('d5.1 the ledgered cost of a cached answer equals a hand calculation', async () => {
    answers = [{ usage: { input: 53, output: 217, cacheRead: 9001, cacheWrite: 1003, reasoning: 100 } }];
    const r = await chat();
    const row = llm()[0];
    assert.equal(row.costUsd, 0.0113672);
    assert.deepEqual([row.inputTokens, row.outputTokens, row.cacheReadTokens, row.cacheWriteTokens, row.reasoningTokens], [10057, 217, 9001, 1003, 100]);
    assert.deepEqual(r.json.usage, { prompt_tokens: 10057, completion_tokens: 217, total_tokens: 10274, prompt_tokens_details: { cached_tokens: 9001 }, completion_tokens_details: { reasoning_tokens: 100 } });
  });
  it('one of several calls without usage is charged on top of the others', async () => {
    answers = [{ content: 'part', finishReason: 'length', usage: { input: 10, output: 20 } }, { usage: null }];
    await chat();
    assert.equal(llm().length, 1);
    assert.equal(llm()[0].action, 'METERING_GAP');
    assert.ok(llm()[0].inputTokens > 10 && llm()[0].outputTokens > 8000, JSON.stringify(llm()[0]));
  });
  it('caching is asked for once a turn uses tools or the run called moments ago, never for a single call', async () => {
    const tool = [{ role: 'user', content: 'x' }, { role: 'assistant', content: null, tool_calls: [{ id: 't', type: 'function', function: { name: 'f', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 't', content: 'r' }];
    await chat();
    await chat();
    now += 6 * 60_000;
    await chat();
    now += 6 * 60_000;
    await chat(tool);
    assert.deepEqual(sent.map((r) => Boolean(r.cachePrompt)), [false, true, false, true]);
  });
  it('a model without cache prices is never asked to cache', async () => {
    ctx.policy.currentModel = ctx.policy.primaryModel = 'plain';
    await chat();
    await chat();
    assert.deepEqual(sent.map((r) => r.cachePrompt), [undefined, undefined]);
  });
  it('a native request for something without a price is refused and recorded', async () => {
    const r = await post('/openai/v1/responses', { model: 'm1', input: 'x', background: true });
    assert.deepEqual([r.status, r.json.error, r.json.option], [400, 'option_not_priced', 'background']);
    assert.equal(rows.at(-1)!.action, 'EGRESS_DENIED_OPTION_NOT_PRICED');
  });
  it('names each option it cannot price, and leaves ordinary requests alone', () => {
    const a = (b: object) => unpricedOption('anthropic', '/v1/messages', b as Record<string, unknown>);
    const o = (b: object, path = '/v1/responses') => unpricedOption('openai', path, b as Record<string, unknown>);
    assert.equal(a({ speed: 'fast' }), 'speed');
    assert.equal(a({ fallbacks: 'default' }), 'fallbacks');
    assert.equal(a({ mcp_servers: [{}] }), 'mcp_servers');
    assert.equal(a({ tools: [{ name: 'f', input_schema: {} }, { type: 'web_search_20260318', name: 'web_search' }] }), 'tools.web_search_20260318');
    assert.equal(a({ tools: [{ name: 'f', input_schema: {} }, { type: 'bash_20250124', name: 'bash' }, { type: 'memory_20250818' }, { type: 'computer_toolset_20260801' }], service_tier: 'auto', mcp_servers: [] }), undefined);
    assert.equal(o({ service_tier: 'priority' }), 'service_tier');
    assert.equal(o({ tools: [{ type: 'function', name: 'f' }, { type: 'file_search' }] }), 'tools.file_search');
    assert.equal(o({ web_search_options: {} }, '/v1/chat/completions'), 'web_search_options');
    assert.equal(o({ modalities: ['text', 'audio'] }, '/v1/chat/completions'), 'modalities');
    assert.equal(o({ background: false, service_tier: null, tools: [{ type: 'function', function: {} }] }), undefined);
  });
});
