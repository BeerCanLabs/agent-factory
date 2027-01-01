import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type net from 'node:net';
import { RunTokens } from '@beercanlabs/factory-auth';
import { anthropicMessages, bedrockConverse, fromConverse, ModelUpstreamError, openAiCompatible, vertexGemini, type ChatResult } from '@beercanlabs/factory-executive';
import { createGatekeeperEgress, type ControlClient, type RunContext } from './gatekeeper-egress.js';

const tokens = new RunTokens('empty-answer-test-run-token-key-01234567');
const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));

/** Gemini's own answers. One that fails to write its tool call reports the prompt and a total, and no output count. */
const ended = (finishReason: string | undefined, usageMetadata: unknown = { promptTokenCount: 1000, totalTokenCount: 1000 }) => ({ candidates: [{ content: { role: 'model' }, ...(finishReason ? { finishReason } : {}) }], usageMetadata });
const MALFORMED = ended('MALFORMED_FUNCTION_CALL');
const STOP = ended('STOP', { promptTokenCount: 1000, candidatesTokenCount: 0, totalTokenCount: 1000 });
const CALL = { candidates: [{ content: { parts: [{ functionCall: { name: 'work', args: {} } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 20, totalTokenCount: 1020 } };
const TEXT = { candidates: [{ content: { parts: [{ text: 'done' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 5, totalTokenCount: 1005 } };
const BLOCKED = { promptFeedback: { blockReason: 'PROHIBITED_CONTENT' }, usageMetadata: { promptTokenCount: 1000, totalTokenCount: 1000 } };

const TOOLS = [{ type: 'function', function: { name: 'work', parameters: { type: 'object', properties: {} } } }];
const MID_TURN = [
  { role: 'user', content: 'do the job' },
  { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'work', arguments: '{}' } }] },
  { role: 'tool', tool_call_id: 'c1', content: 'read something' },
];

describe('M2 E5 an empty model answer is not a success (GAP-576)', { concurrency: false }, () => {
  const rows: Array<Record<string, any>> = [];
  let answers: Record<string, unknown[]> = {};
  let asked: string[] = [];
  let switched = 0;
  let pause = 1;
  /** Stands in for the adapter of a model when set. */
  let instead: Record<string, Array<(call?: Parameters<ReturnType<typeof vertexGemini>['complete']>[2]) => ChatResult | Promise<ChatResult>>> = {};
  let ctx: RunContext;
  let token = '';
  let gk: http.Server;
  let data: http.Server;
  let port = 0;
  let seq = 0;
  const control: ControlClient = {
    async runContext(id) { return id === ctx.run.runId ? structuredClone(ctx) : null; },
    async requestApproval() { throw new Error('unused'); },
    async consumeApproval() { return false; },
    async ledger(e) { rows.push(e); },
    async modelFailover() { switched++; return { ok: true }; },
  };

  before(async () => {
    data = http.createServer((q, r) => void (q.resume(), r.end('{}')));
    const upstream = await listen(data);
    // The last answer given for a model is repeated. A list is a stream of those chunks.
    const fakeFetch = (async (url: unknown) => {
      const id = /models\/(v\d)/.exec(String(url))![1];
      asked.push(id);
      const queue = answers[id] ?? [TEXT];
      const next = queue.length > 1 ? queue.shift() : queue[0];
      const chunks = Array.isArray(next) ? next : [next];
      return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;
    const gemini = vertexGemini({ project: 'p', accessToken: async () => 't', fetch: fakeFetch });
    const price = { inputPerMTok: 1, outputPerMTok: 10, longPrompt: { overInputTokens: 2500, inputPerMTok: 100, outputPerMTok: 100 } };
    gk = createGatekeeperEgress({
      routes: [{ id: 'models', kind: 'models' }, { id: 'svc', kind: 'http', upstream: `http://127.0.0.1:${upstream}` }],
      prices: {}, defaultModel: 'm1',
      modelCatalog: { m1: { provider: 'vertex-gemini', id: 'v1', price }, m2: { provider: 'vertex-gemini', id: 'v2', price } },
      modelAdapters: {
        'vertex-gemini': {
          async complete(entry, req, call) {
            const own = instead[entry.id];
            if (!own?.length) return gemini.complete(entry, req, call);
            asked.push(entry.id);
            return (own.length > 1 ? own.shift()! : own[0])(call);
          },
        },
      },
      runTokens: tokens, control, providers: [], contextTtlMs: 0, modelDeadlineMs: 1000, busyRetryWaitMs: () => pause,
    });
    port = await listen(gk);
  });
  after(() => {
    gk.close();
    data.closeAllConnections();
    data.close();
  });
  beforeEach(async () => {
    rows.length = 0;
    answers = {};
    instead = {};
    asked = [];
    switched = 0;
    pause = 1;
    ctx = {
      run: { runId: `r${++seq}`, agentId: `a${seq}`, state: 'WORKING', live: true, work: 'other' }, agentState: 'WORKING', policySet: true,
      policy: { routes: ['models', 'svc'], models: ['m1'], currentModel: 'm1', primaryModel: 'm1' }, spend: { run: 0, day: 0, month: 0 },
    };
    token = await tokens.mint({ runId: ctx.run.runId, agentId: ctx.run.agentId });
  });
  const chat = async (messages: unknown[] = MID_TURN) => {
    const r = await fetch(`http://127.0.0.1:${port}/models/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ messages, tools: TOOLS, max_tokens: 8192 }) });
    return { status: r.status, json: (await r.json()) as any };
  };
  const withSecondary = () => Object.assign(ctx.policy, { models: ['m1', 'm2'], secondaryModel: 'm2' });
  const llm = () => rows.filter((r) => r.type === 'llm');
  const retries = () => rows.filter((r) => r.action === 'MODEL_EMPTY_RETRY').map((r) => r.finishReason);

  it('a malformed tool call is asked again, and the run goes on with the tool call', async () => {
    answers.v1 = [MALFORMED, CALL];
    const r = await chat();
    assert.equal(r.status, 200);
    assert.equal(r.json.choices[0].message.tool_calls[0].function.name, 'work');
    assert.deepEqual([asked, retries()], [['v1', 'v1'], ['malformed_function_call']]);
    // Both calls are in the one row, as the provider counted them: no output was made up for the empty one.
    assert.deepEqual(llm().map((x) => [x.inputTokens, x.outputTokens, x.action, x.finishReason]), [[2000, 20, undefined, 'tool_calls']]);
  });

  for (const [name, answer, reason] of [
    ['MALFORMED_FUNCTION_CALL', MALFORMED, 'malformed_function_call'],
    ['UNEXPECTED_TOOL_CALL', ended('UNEXPECTED_TOOL_CALL'), 'unexpected_tool_call'],
    ['OTHER', ended('OTHER'), 'other'],
    ['a reason nobody knows yet', ended('SOMETHING_NEW'), 'something_new'],
  ] as const) {
    it(`${name}, every time: three calls, then a failure that is paid for and named`, async () => {
      answers.v1 = [answer];
      const r = await chat();
      assert.deepEqual([r.status, r.json.error], [502, 'empty_model_answer']);
      assert.equal(asked.length, 3);
      assert.deepEqual(llm().map((x) => [x.inputTokens, x.outputTokens, x.finishReason]), [[3000, 0, reason]]);
      assert.ok(Math.abs(llm()[0].costUsd - 0.003) < 1e-9, 'three short prompts are not priced as a long one');
      assert.equal(rows.find((x) => x.action === 'MODEL_UPSTREAM_ERROR')?.finishReason, reason);
      assert.equal(rows.some((x) => x.action === 'MODEL_REPLY'), false);
    });
  }

  it('a conversation fails the same way: a broken answer is never its silence', async () => {
    ctx.run.work = 'conversation';
    answers.v1 = [MALFORMED];
    assert.equal((await chat()).status, 502);
    assert.equal(asked.length, 3);
  });

  it('the output limit used up by thinking is asked again only once', async () => {
    answers.v1 = [ended('MAX_TOKENS', { promptTokenCount: 1000, thoughtsTokenCount: 8192, totalTokenCount: 9192 })];
    assert.equal((await chat()).status, 502);
    assert.deepEqual([asked.length, llm()[0].outputTokens, llm()[0].thinkingTokens, llm()[0].finishReason], [2, 16384, 16384, 'length']);
  });

  it('an empty answer with no counts at all is still charged at the most it could cost, and says so', async () => {
    answers.v1 = [ended('MALFORMED_FUNCTION_CALL', null), CALL];
    await chat();
    assert.deepEqual([llm()[0].action, llm()[0].outputTokens], ['METERING_GAP', 8192 + 20]);
  });

  it('a total that the provider gives is the output, when it names no output', async () => {
    answers.v1 = [ended('MALFORMED_FUNCTION_CALL', { promptTokenCount: 1000, totalTokenCount: 1300 }), CALL];
    await chat();
    assert.deepEqual([llm()[0].action, llm()[0].outputTokens], [undefined, 320]);
  });

  it('a stream cut off before its end is a failure, counted once, as before', async () => {
    answers.v1 = [[{ candidates: [{ content: { parts: [] } }], usageMetadata: { promptTokenCount: 1000 } }]];
    const r = await chat();
    assert.deepEqual([r.status, r.json.error, asked.length, llm().length, llm()[0].action], [502, 'upstream_broken', 1, 1, 'METERING_GAP']);
  });

  it('the secondary model answers when the first stays empty, and the owner keeps the chosen model', async () => {
    withSecondary();
    answers = { v1: [MALFORMED], v2: [CALL] };
    const r = await chat();
    assert.deepEqual([r.status, r.json.model, asked], [200, 'm2', ['v1', 'v1', 'v1', 'v2']]);
    assert.equal(switched, 0);
    assert.deepEqual(rows.find((x) => x.action === 'MODEL_FAILOVER')?.failoverReason, 'empty_model_answer');
    assert.deepEqual(llm().map((x) => [x.model, x.inputTokens]), [['m1', 3000], ['m2', 1000]]);
  });

  it('both models empty: six calls at most, then a failure', async () => {
    withSecondary();
    answers = { v1: [MALFORMED], v2: [MALFORMED] };
    assert.equal((await chat()).status, 502);
    assert.equal(asked.length, 6);
  });

  it('each try must fit the budget: the next is refused, and what was used is recorded', async () => {
    // One call may cost 0.082 at most; a used-up output limit costs all of it.
    ctx.policy.budgetUsd = { perRun: 0.09 };
    answers.v1 = [ended('OTHER', { promptTokenCount: 1000, candidatesTokenCount: 8192, totalTokenCount: 9192 })];
    const r = await chat();
    assert.equal(r.status, 402);
    assert.deepEqual([asked.length, llm().length, llm()[0].inputTokens, llm()[0].outputTokens], [1, 1, 1000, 8192]);
  });

  it('the pause before another try stays inside the time limit', async () => {
    pause = 5000;
    answers.v1 = [MALFORMED];
    const t = Date.now();
    const r = await chat();
    assert.deepEqual([r.status, r.json.error, asked.length], [502, 'empty_model_answer', 1]);
    assert.ok(Date.now() - t < 1500, `${Date.now() - t} ms`);
  });

  it('a conversation may end in silence: a plain stop is asked once and answered as it is', async () => {
    ctx.run.work = 'conversation';
    answers.v1 = [STOP];
    const r = await chat();
    assert.deepEqual([r.status, r.json.choices[0].message.content, r.json.choices[0].finish_reason, asked.length], [200, '', 'stop', 1]);
    assert.equal(rows.find((x) => x.action === 'MODEL_REPLY')?.finishReason, 'stop');
  });

  it('a job that changed nothing is asked once more before its silence is believed', async () => {
    answers.v1 = [STOP, CALL];
    assert.ok((await chat()).json.choices[0].message.tool_calls);
    assert.deepEqual(retries(), ['stop']);
    asked = [];
    answers.v1 = [STOP];
    assert.equal((await chat()).status, 200);
    assert.equal(asked.length, 2);
  });

  it('a job that changed something may end in silence at once', async () => {
    const svc = (method: string) => fetch(`http://127.0.0.1:${port}/svc/x`, { method, headers: { authorization: `Bearer ${token}` } });
    answers.v1 = [STOP];
    assert.equal((await svc('GET')).status, 200);
    await chat();
    assert.equal(asked.length, 2, 'it only read');
    asked = [];
    assert.equal((await svc('POST')).status, 200);
    assert.equal((await chat()).status, 200);
    assert.equal(asked.length, 1);
  });

  it('after a broken answer, the silence of a job is not believed', async () => {
    answers.v1 = [MALFORMED, STOP];
    assert.equal((await chat()).status, 502);
    assert.equal(asked.length, 3);
  });

  it('a blocked prompt is never sent to the same model again, and fails a job', async () => {
    answers.v1 = [BLOCKED];
    const r = await chat();
    assert.deepEqual([r.status, asked.length, llm()[0].finishReason, llm()[0].outputTokens], [502, 1, 'prompt_blocked', 0]);
  });

  it('a blocked prompt is named to an agent that can ask again without the earlier turns, and to a conversation', async () => {
    answers.v1 = [BLOCKED];
    const earlier = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'do the job' }];
    const job = await chat(earlier);
    ctx.run.work = 'conversation';
    const talk = await chat();
    for (const r of [job, talk]) assert.deepEqual([r.status, r.json.choices[0].finish_reason], [200, 'content_filter']);
    assert.equal(asked.length, 2);
  });

  const broken = () => { throw new ModelUpstreamError(500, 'upstream_error', 'x', 500); };
  const late = () => { throw new ModelUpstreamError(504, 'upstream_timeout', 'x', undefined, { mayBeBilled: true }); };
  const mute = (finishReason: string, stopReason?: string): ChatResult => ({ content: '', finishReason, ...(stopReason ? { stopReason } : {}), usage: { input: 1000, output: 0 } });
  const openai = (body: unknown, status = 200) => () =>
    openAiCompatible({ apiKey: async () => 'k', fetch: (async () => new Response(JSON.stringify(body), { status })) as typeof fetch }).complete({ provider: 'p', id: 'm', region: 'r' }, { messages: [{ role: 'user', content: 'x' }] });

  for (const [name, answer] of [
    ['a prompt Gemini blocked', () => answers.v1 = [BLOCKED]],
    ['a blocked prompt that also has a candidate', () => answers.v1 = [{ ...BLOCKED, ...ended('OTHER') }]],
    ['Model Armor', () => answers.v1 = [ended('MODEL_ARMOR')]],
    ['a Gemini safety stop', () => answers.v1 = [ended('SAFETY')]],
    ['a Bedrock guardrail', () => instead.v1 = [() => fromConverse({ output: { message: { content: [] } }, stopReason: 'guardrail_intervened', usage: { inputTokens: 1, outputTokens: 0 } })]],
    ['an OpenAI-format filter', () => instead.v1 = [openai({ choices: [{ message: { content: null }, finish_reason: 'content_filter' }] })]],
    ['an OpenAI-format filter in other words', () => instead.v1 = [openai({ choices: [{ message: { content: null }, finish_reason: 'SAFETY' }] })]],
    ['a block with thinking', () => instead.v1 = [() => ({ ...mute('content_filter'), reasoning: 'hm' })]],
    ['a block after a broken answer', () => answers.v1 = [MALFORMED, BLOCKED]],
  ] as const) {
    it(`${name} is never sent to the secondary model`, async () => {
      withSecondary();
      answer();
      const job = await chat();
      assert.deepEqual([job.status, job.json.error], [502, 'empty_model_answer']);
      assert.match(job.json.message, /safety filter/);
      answer();
      ctx.run.work = 'conversation';
      const talk = await chat();
      assert.deepEqual([talk.status, talk.json.model, talk.json.choices[0].finish_reason, talk.json.choices[0].message.content], [200, 'm1', 'content_filter', '']);
      assert.deepEqual([asked.includes('v2'), switched], [false, 0]);
      assert.equal(asked.length, name.includes('after') ? 4 : 2);
    });
  }

  const policy = 'Output blocked by content filtering policy';
  const claude = () => anthropicMessages({ apiKey: async () => 'k', fetch: (async () => new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: policy } }), { status: 400 })) as typeof fetch }).complete({ provider: 'p', id: 'm', region: 'r' }, { messages: [{ role: 'user', content: 'x' }] });
  const bedrock = () => bedrockConverse({ credentials: async () => ({ accessKeyId: 'a', secretAccessKey: 'b' }), fetch: (async () => new Response(JSON.stringify({ message: policy }), { status: 400 })) as typeof fetch }).complete({ provider: 'p', id: 'm', region: 'us-east-1' }, { messages: [{ role: 'user', content: 'x' }] });
  const wrapped = `The model returned the following errors: ${policy}`;
  // A body captured from xAI, with its team and key ids replaced.
  const guidelines = 'Content violates usage guidelines. Team: t-0, API key ID: k-0, Model: grok-3-mini, Failed check: SAFETY_CHECK_TYPE_BIO';
  const xai = (error: string, status = 403) => openai({ code: 'The caller does not have permission to execute the specified operation', error }, status);
  const bedrockWrapped = () => bedrockConverse({ credentials: async () => ({ accessKeyId: 'a', secretAccessKey: 'b' }), fetch: (async () => new Response(JSON.stringify({ message: wrapped }), { status: 400 })) as typeof fetch }).complete({ provider: 'p', id: 'm', region: 'us-east-1' }, { messages: [{ role: 'user', content: 'x' }] });
  for (const [name, refuse] of [
    ["Claude's message in Bedrock's wrapper", bedrockWrapped],
    ["xAI's usage guidelines 403", xai(guidelines)],
    ['content_filter', openai({ error: { code: 'content_filter', message: 'x' } }, 400)],
    ['invalid_prompt', openai({ error: { code: 'invalid_prompt', message: 'x' } }, 400)],
    ['ResponsibleAIPolicyViolation', openai({ error: { code: 'x', innererror: { code: 'ResponsibleAIPolicyViolation' }, message: 'x' } }, 400)],
    ["Claude's message", claude],
    ["Claude's message through Bedrock", bedrock],
  ] as const) {
    it(`a request refused with ${name} is a block like any other, and goes to no other model`, async () => {
      withSecondary();
      instead.v1 = [refuse];
      const job = await chat();
      assert.deepEqual([job.status, job.json.error], [502, 'empty_model_answer']);
      const earlier = await chat([{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'do the job' }]);
      ctx.run.work = 'conversation';
      const talk = await chat();
      for (const r of [earlier, talk]) assert.deepEqual([r.status, r.json.model, r.json.choices[0].finish_reason], [200, 'm1', 'content_filter']);
      assert.deepEqual([asked, switched], [['v1', 'v1', 'v1'], 0]);
      assert.equal(rows.find((x) => x.action === 'MODEL_UPSTREAM_ERROR')?.finishReason, 'request_blocked');
    });
  }

  for (const [name, refuse] of [
    ['a wrapped message that goes on', openai({ error: { message: `${wrapped} is a setting` } }, 400)],
    ['the wrapper around another error', openai({ error: { message: 'The model returned the following errors: too many tokens' } }, 400)],
    ['another 403 from xAI', xai('The team has no credits left.')],
    ['a 403 that only mentions the guidelines', xai('Your account was closed: Content violates usage guidelines. Failed check: SAFETY_CHECK_TYPE_BIO')],
    ['the guidelines text without a failed check', xai('Content violates usage guidelines. Read them in the console.')],
    ["xAI's text with another status", xai(guidelines, 400)],
  ] as const) {
    it(`${name} is an ordinary failure`, async () => {
      withSecondary();
      instead.v1 = [refuse];
      const r = await chat();
      assert.deepEqual([r.status, r.json.model, switched], [200, 'm2', 1]);
    });
  }

  /** An answer streamed by an adapter that reads the provider's own events. */
  const streamed = (format: 'openai' | 'anthropic', events: unknown[]) => (call?: Parameters<ReturnType<typeof vertexGemini>['complete']>[2]) => {
    const fetched = (async () => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })) as typeof fetch;
    assert.ok(call?.stream, 'a stream is asked for while another model remains');
    const adapter = (format === 'openai' ? openAiCompatible : anthropicMessages)({ apiKey: async () => 'k', fetch: fetched });
    return adapter.complete({ provider: 'p', id: `streamed-${format}`, region: 'r' }, { messages: [{ role: 'user', content: 'x' }] }, call);
  };
  const filtered = { error: { code: 'content_filter', message: 'x' } };
  for (const [name, refuse, billed] of [
    ['a filter code as the first event', streamed('openai', [filtered]), false],
    ['a filter code after part of an answer', streamed('openai', [{ choices: [{ index: 0, delta: { content: 'a' } }] }, filtered]), true],
    ["Claude's wrapped message after the answer began", streamed('anthropic', [{ type: 'message_start', message: { content: [] } }, { type: 'error', error: { type: 'invalid_request_error', message: wrapped } }]), true],
  ] as const) {
    it(`${name}, inside a stream, goes to no other model`, async () => {
      withSecondary();
      instead.v1 = [refuse];
      const r = await chat();
      assert.deepEqual([r.status, r.json.error, asked, switched], [502, 'empty_model_answer', ['v1'], 0]);
      // A refusal that came after part of an answer may be billed; one that came first is not.
      assert.deepEqual(llm().map((x) => [x.model, x.action]), billed ? [['m1', 'METERING_GAP']] : []);
      assert.equal(rows.find((x) => x.action === 'MODEL_UPSTREAM_ERROR')?.finishReason, 'request_blocked');
    });
  }

  it('a refused request frees its budget hold and leaves no usage row', async () => {
    withSecondary();
    // Room for one call at its most (0.082), not for a second while the first is still held.
    ctx.policy.budgetUsd = { perRun: 0.09 };
    instead.v1 = [xai(guidelines), () => mute('stop')];
    assert.equal((await chat()).status, 502);
    assert.deepEqual(rows.filter((x) => x.action !== 'AGENT_TOOL_RESULT').map((x) => [x.type, x.action, x.model, x.finishReason]), [['action', 'MODEL_UPSTREAM_ERROR', 'm1', 'request_blocked']]);
    ctx.run.work = 'conversation';
    assert.equal((await chat()).status, 200);
    assert.deepEqual([llm().length, asked, switched], [1, ['v1', 'v1'], 0]);
  });

  it('an error that only mentions a filter is an ordinary failure', async () => {
    withSecondary();
    instead.v1 = [openai({ error: { code: 'invalid_request_error', message: `Unknown field. ${policy} is a setting` } }, 400)];
    assert.equal((await chat()).json.model, 'm2');
    assert.equal(switched, 1);
  });

  it('a job that ended in silence stays ended when the call that should confirm it fails', async () => {
    for (const fail of [broken, late, () => mute('content_filter')]) {
      withSecondary();
      asked = [];
      instead.v1 = [() => mute('stop'), fail];
      const r = await chat();
      assert.deepEqual([r.status, r.json.model, r.json.choices[0].finish_reason, asked], [200, 'm1', 'stop', ['v1', 'v1']]);
    }
    assert.equal(switched, 0);
  });

  it('a job that ended in silence stays ended when the budget has no room to confirm it', async () => {
    ctx.policy.budgetUsd = { perRun: 0.09 };
    answers.v1 = [ended('STOP', { promptTokenCount: 1000, thoughtsTokenCount: 8192, totalTokenCount: 9192 })];
    assert.equal((await chat()).status, 200);
    assert.deepEqual([asked.length, llm().length, llm()[0].outputTokens], [1, 1, 8192]);
  });

  it('a broken answer followed by a failure still changes the model for this call only', async () => {
    for (const fail of [broken, late]) {
      withSecondary();
      asked = [];
      rows.length = 0;
      instead.v1 = [() => mute('stop', 'malformed_function_call'), fail];
      const r = await chat();
      assert.deepEqual([r.status, r.json.model, asked, switched], [200, 'm2', ['v1', 'v1', 'v2'], 0]);
      assert.equal(llm().find((x) => x.model === 'm1' && x.requestId === rows.find((y) => y.action === 'MODEL_UPSTREAM_ERROR')?.requestId)?.finishReason, 'malformed_function_call');
      assert.equal(rows.find((x) => x.action === 'MODEL_UPSTREAM_ERROR')?.finishReason, 'malformed_function_call');
    }
  });

  it('an ordinary failure still changes the chosen model', async () => {
    withSecondary();
    instead.v1 = [broken];
    assert.equal((await chat()).json.model, 'm2');
    assert.equal(switched, 1);
  });

  it('the tokens of empty answers do not keep the next model from answering, and count for the next call', async () => {
    withSecondary();
    ctx.policy.tokensPerMinute = 2500;
    answers = { v1: [MALFORMED], v2: [CALL] };
    assert.deepEqual([(await chat()).status, asked.at(-1)], [200, 'v2']);
    assert.equal((await chat()).status, 429);
  });
});
