import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type net from 'node:net';
import { RunTokens } from '@beercanlabs/factory-auth';
import { vertexGemini } from '@beercanlabs/factory-executive';
import { createGatekeeperEgress, type ControlClient, type RunContext } from './gatekeeper-egress.js';

const tokens = new RunTokens('tool-results-test-run-token-key-01234567');
const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));

type Part = { text?: string; functionCall?: { name: string; args: object }; functionResponse?: { name: string; response: { content: string } }; thoughtSignature?: string };
const call = (name: string, thoughtSignature?: string): Part => ({ functionCall: { name, args: {} }, ...(thoughtSignature ? { thoughtSignature } : {}) });
const MODELS = call('factory_get_models', 'sig');
/** A tool the agent's prompt names and the request does not offer. */
const UNOFFERED = call('read_rules');
const OK: Part = { text: 'ok' };
const TOOLS = [{ type: 'function', function: { name: 'work', parameters: { type: 'object', properties: {} } } }];
const MISSING = 'Please ensure that the number of function response parts is equal to the number of function call parts of the function call turn.';

describe('M2 every tool call gets its result (GAP-577)', { concurrency: false }, () => {
  const rows: Array<Record<string, any>> = [];
  const sent: Array<Array<{ role: string; parts: Part[] }>> = [];
  /** The model's answers in turn, the last one repeated. An answer that is a list of lists is a stream of those parts. */
  let answers: Array<Part[] | Part[][]> = [];
  /** Answers every request with this 400 when set. */
  let refusal: string | undefined;
  let ctx: RunContext;
  let token = '';
  let gk: http.Server;
  let port = 0;
  let seq = 0;
  const control: ControlClient = {
    async runContext(id) { return id === ctx.run.runId ? structuredClone(ctx) : null; },
    async requestApproval() { throw new Error('unused'); },
    async consumeApproval() { return false; },
    async ledger(e) { rows.push(e); },
    async getRunModels() { return { agentId: ctx.run.agentId, approvedModels: ['m1'], currentModel: 'm1', canManageModels: false }; },
  };
  const bad = (message: string) => new Response(JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message } }), { status: 400 });

  before(async () => {
    // Gemini's rule: the turn after a turn with calls holds as many results as that turn has calls.
    const fakeFetch = (async (_url: unknown, init?: RequestInit) => {
      const { contents } = JSON.parse(String(init?.body));
      sent.push(contents);
      if (refusal) return bad(refusal);
      const count = (i: number, kind: 'functionCall' | 'functionResponse') => (contents[i]?.parts ?? []).filter((p: Part) => p[kind]).length;
      if (contents.some((_: unknown, i: number) => count(i, 'functionCall') > 0 && count(i, 'functionCall') !== count(i + 1, 'functionResponse'))) return bad(MISSING);
      const next = answers.length > 1 ? answers.shift()! : answers[0];
      const chunks = (Array.isArray(next[0]) ? next : [next]) as Part[][];
      const events = chunks.map((parts, i) => ({
        candidates: [{ content: { role: 'model', parts }, ...(i === chunks.length - 1 ? { finishReason: 'STOP' } : {}) }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, totalTokenCount: 110 },
      }));
      return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;
    const price = { inputPerMTok: 1, outputPerMTok: 10 };
    gk = createGatekeeperEgress({
      routes: [{ id: 'models', kind: 'models' }], prices: {}, defaultModel: 'm1',
      modelCatalog: { m1: { provider: 'vertex-gemini', id: 'gemini-3-test', price } },
      modelAdapters: { 'vertex-gemini': vertexGemini({ project: 'p', accessToken: async () => 't', fetch: fakeFetch }) },
      runTokens: tokens, control, providers: [], contextTtlMs: 0, busyRetryWaitMs: () => 1,
    });
    port = await listen(gk);
  });
  after(() => void gk.close());
  beforeEach(async () => {
    rows.length = 0;
    sent.length = 0;
    answers = [[OK]];
    refusal = undefined;
    ctx = {
      run: { runId: `r${++seq}`, agentId: `a${seq}`, state: 'WORKING', live: true }, agentState: 'WORKING', policySet: true,
      policy: { routes: ['models'], models: ['m1'], currentModel: 'm1', primaryModel: 'm1' }, spend: { run: 0, day: 0, month: 0 },
    };
    token = await tokens.mint({ runId: ctx.run.runId, agentId: ctx.run.agentId });
  });
  const chat = async (tools?: unknown[], messages: unknown[] = [{ role: 'user', content: 'hello' }]) => {
    const r = await fetch(`http://127.0.0.1:${port}/models/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ messages, ...(tools ? { tools } : {}), max_tokens: 1024 }) });
    return { status: r.status, json: (await r.json()) as any };
  };
  const results = (request: number) => sent[request].at(-1)!.parts.map((p) => [p.functionResponse?.name, p.functionResponse?.response.content.startsWith('error: ')]);
  const actions = () => rows.filter((r) => r.type === 'action').map((r) => r.action);

  for (const [name, script, calls] of [
    ['together with a factory tool', [[MODELS, UNOFFERED], [OK]], 2],
    ['before a factory tool', [[call('read_rules', 'sig'), call('factory_get_models')], [OK]], 2],
    ['together with a factory tool, in pieces of a stream', [[[MODELS], [UNOFFERED]], [OK]], 2],
    ['after a factory tool', [[MODELS], [UNOFFERED], [OK]], 3],
    ['alone', [[UNOFFERED], [OK]], 2],
  ] as Array<[string, Array<Part[] | Part[][]>, number]>) {
    it(`a caller without tools gets its answer when the model calls one that is not offered ${name}`, async () => {
      answers = script;
      const r = await chat();
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.deepEqual([r.json.choices[0].message, r.json.choices[0].finish_reason], [{ role: 'assistant', content: 'ok' }, 'stop']);
      assert.equal(sent.length, calls);
      assert.deepEqual(actions(), ['MODEL_REPLY']);
      assert.ok(results(calls - 1).some(([tool, failed]) => tool === 'read_rules' && failed));
    });
  }

  it("the agent's own tool called together with a factory tool is not run; called again, it is the agent's to run", async () => {
    answers = [[MODELS, call('work')], [call('work', 'sig2')]];
    const r = await chat(TOOLS);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(results(1), [['factory_get_models', false], ['work', true]]);
    assert.match(sent[1].at(-1)!.parts[1].functionResponse!.response.content, /not run/);
    assert.deepEqual(r.json.choices[0].message.tool_calls.map((c: any) => c.function.name), ['work']);
    assert.equal(r.json.choices[0].finish_reason, 'tool_calls');
  });

  it('a call that is not offered still goes to an agent with tools, which answers it itself', async () => {
    answers = [[UNOFFERED]];
    const r = await chat(TOOLS);
    assert.deepEqual([sent.length, r.json.choices[0].message.tool_calls[0].function.name], [1, 'read_rules']);
  });

  it('a model that only ever calls tools fails a caller without tools after three rounds', async () => {
    answers = [[MODELS, UNOFFERED]];
    const r = await chat();
    assert.deepEqual([r.status, r.json.error, sent.length], [502, 'empty_model_answer', 3]);
    assert.deepEqual(actions(), ['MODEL_UPSTREAM_ERROR']);
    assert.equal(rows.find((x) => x.action === 'MODEL_UPSTREAM_ERROR')?.finishReason, 'tool_calls');
    assert.equal(rows.filter((x) => x.type === 'llm').length, 3, 'every round is paid for');
  });

  it('text beside the calls of the last round is the answer, without the calls', async () => {
    answers = [[OK, MODELS]];
    const r = await chat();
    assert.deepEqual([r.status, r.json.choices[0].message, r.json.choices[0].finish_reason], [200, { role: 'assistant', content: 'ok' }, 'stop']);
    assert.deepEqual([sent.length, actions()], [3, ['MODEL_REPLY']]);
  });

  it('text beside a call that is not offered is the answer at once, so no later round can lose it', async () => {
    answers = [[OK, UNOFFERED], [UNOFFERED]];
    const r = await chat();
    assert.deepEqual([r.status, r.json.choices[0].message, r.json.choices[0].finish_reason], [200, { role: 'assistant', content: 'ok' }, 'stop']);
    assert.deepEqual([sent.length, actions()], [1, ['MODEL_REPLY']]);
  });

  it('an agent with tools can go on after the last round: every call it got can be answered', async () => {
    answers = [[MODELS, call('work')]];
    const r = await chat(TOOLS);
    const { message } = r.json.choices[0];
    assert.deepEqual([sent.length, message.tool_calls.map((c: any) => c.function.name)], [3, ['factory_get_models', 'work']]);
    answers = [[OK]];
    const next = await chat(TOOLS, [{ role: 'user', content: 'hello' }, message, ...message.tool_calls.map((c: any) => ({ role: 'tool', tool_call_id: c.id, content: 'done' }))]);
    assert.deepEqual([next.status, next.json.choices[0].message.content], [200, 'ok']);
  });

  it('the ledger names why a provider refused a request, and never quotes it', async () => {
    for (const [text, reason] of [[`${MISSING} private-words`, 'tool_results_missing'], ['Invalid value: "private-words"', 'bad_request_other']]) {
      rows.length = 0;
      refusal = text;
      assert.equal((await chat()).status, 502);
      const row = rows.find((x) => x.action === 'MODEL_UPSTREAM_ERROR');
      assert.deepEqual([row?.status, row?.reason], [400, reason]);
      assert.doesNotMatch(JSON.stringify(rows), /private-words/);
    }
  });
});
