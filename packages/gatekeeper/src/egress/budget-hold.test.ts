import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type net from 'node:net';
import { RunTokens } from '@beercanlabs/factory-auth';
import { ModelUpstreamError, type ChatRequest } from '@beercanlabs/factory-executive';
import { createGatekeeperEgress, type ControlClient, type RunContext } from './gatekeeper-egress.js';

const tokens = new RunTokens('hold-test-run-token-key-0123456789abcdef');
const listen = (s: net.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('E4 budget is held before each model call (GAP-542)', { concurrency: false }, () => {
  const rows: Array<Record<string, any>> = [];
  const native: Array<Record<string, any>> = [];
  const factory: ChatRequest[] = [];
  let ctx: RunContext;
  /** Other runs of the same agent, at work at the same time (RT9). */
  let sameAgent: string[] = [];
  let token = '';
  let ledgerDelay = 0;
  let fail = false;
  let used = { input_tokens: 0, output_tokens: 0 } as Record<string, number> | undefined;
  let upstream: http.Server;
  let gk: http.Server;
  let port = 0;
  let seq = 0;

  const control: ControlClient = {
    async runContext(id) {
      if (id === ctx.run.runId) return structuredClone(ctx);
      return sameAgent.includes(id) ? { ...structuredClone(ctx), run: { ...ctx.run, runId: id } } : null;
    },
    async requestApproval() { throw new Error('unused'); },
    async consumeApproval() { return false; },
    async ledger(e) {
      await sleep(ledgerDelay);
      rows.push(e);
      if (typeof e.costUsd === 'number') for (const k of ['run', 'day', 'month'] as const) ctx.spend[k] += e.costUsd;
    },
  };

  before(async () => {
    upstream = http.createServer((q, r) => {
      let b = '';
      q.on('data', (c) => (b += c));
      q.on('end', async () => {
        const body = JSON.parse(b) as Record<string, any>;
        native.push(body);
        await sleep(40);
        r.setHeader('content-type', 'application/json');
        if (fail) r.statusCode = 500;
        r.end(JSON.stringify(fail ? { error: 'x' } : { model: body.model, usage: used }));
      });
    });
    const up = await listen(upstream);
    gk = createGatekeeperEgress({
      routes: [
        { id: 'models', kind: 'models' },
        { id: 'anthropic', kind: 'llm', provider: 'anthropic', upstream: `http://127.0.0.1:${up}` },
        { id: 'openai', kind: 'llm', provider: 'openai', upstream: `http://127.0.0.1:${up}` },
      ],
      prices: { m1: { inputPerMTok: 1, outputPerMTok: 10 } },
      modelCatalog: { m1: { provider: 'p', id: 'v1', price: { inputPerMTok: 1, outputPerMTok: 10 } }, free: { provider: 'p', id: 'v0', price: { inputPerMTok: 0, outputPerMTok: 0 } } },
      defaultModel: 'm1',
      modelAdapters: {
        p: {
          async complete(_e, req) {
            factory.push(req);
            await sleep(40);
            if (fail) throw new ModelUpstreamError(502, 'upstream_error', 'x', 500);
            // The dearest answer the request allows.
            return { content: 'hi', finishReason: 'stop', usage: { input: 10, output: req.maxTokens ?? 0 } };
          },
        },
      },
      runTokens: tokens, control, providers: [], contextTtlMs: 0,
    });
    port = await listen(gk);
  });
  after(() => {
    gk.closeAllConnections();
    gk.close();
    upstream.close();
  });
  beforeEach(async () => {
    await sleep(25);
    rows.length = native.length = factory.length = 0;
    ledgerDelay = 0;
    sameAgent = [];
    fail = false;
    used = { input_tokens: 0, output_tokens: 10_000 };
    const runId = `r${++seq}`;
    ctx = { run: { runId, agentId: `a${seq}`, state: 'WORKING', live: true }, agentState: 'WORKING', policySet: true, policy: { routes: ['models', 'anthropic', 'openai'], models: ['m1'], budgetUsd: { perRun: 1 } }, spend: { run: 0, day: 0, month: 0 } };
    token = await tokens.mint({ runId, agentId: ctx.run.agentId });
  });

  const post = (path: string, body: unknown, as = token) =>
    new Promise<{ status: number; json: any; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${as}` } }, (r) => {
        let t = '';
        r.on('data', (c) => (t += c));
        r.on('end', () => resolve({ status: r.statusCode ?? 0, json: t ? JSON.parse(t) : undefined, headers: r.headers }));
      });
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
  const claude = (max_tokens = 10_000) => post('/anthropic/v1/messages', { model: 'm1', max_tokens, messages: [{ role: 'user', content: 'hi' }] });
  const chat = (extra: object = {}) => post('/models/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }], ...extra });
  const settle = () => sleep(30 + ledgerDelay);

  for (const [name, one] of [['a provider-native route', claude], ['the factory model API', () => chat({ max_tokens: 10_000 })]] as const) {
    it(`d2.1 50 parallel calls against a $1 cap never settle above it on ${name}`, async () => {
      ledgerDelay = 15;
      const all: number[] = [];
      await Promise.all(Array.from({ length: 50 }, async () => {
        for (let i = 0; i < 6; i++) {
          const { status } = await one();
          all.push(status);
          if (status === 402) return;
          await sleep(5);
        }
      }));
      await settle();
      assert.ok(all.filter((s) => s === 200).length >= 8, 'calls that fit are served');
      assert.ok(all.includes(402));
      assert.ok(ctx.spend.run <= 1.0001, `spent ${ctx.spend.run}`);
      assert.ok(ctx.spend.run > 0.85, `spent only ${ctx.spend.run}`);
    });
  }

  it('E4 RT9 jobs of one agent running at the same time share its daily budget and never settle above it', async () => {
    ledgerDelay = 15;
    ctx.policy.budgetUsd = { perDay: 1 };
    sameAgent = Array.from({ length: 20 }, (_, i) => `side-${seq}-${i}`);
    const all: number[] = [];
    await Promise.all(sameAgent.map(async (runId) => {
      const mine = await tokens.mint({ runId, agentId: ctx.run.agentId });
      for (let i = 0; i < 4; i++) {
        const { status } = await post('/anthropic/v1/messages', { model: 'm1', max_tokens: 10_000, messages: [{ role: 'user', content: 'hi' }] }, mine);
        all.push(status);
        if (status === 402) return;
        await sleep(5);
      }
    }));
    await settle();
    assert.ok(all.filter((s) => s === 200).length >= 8, 'calls that fit are served');
    assert.ok(all.includes(402));
    assert.ok(ctx.spend.day <= 1.0001 && ctx.spend.day > 0.85, `spent ${ctx.spend.day}`);
  });

  it('d2.2 a failed call releases its hold', async () => {
    fail = true;
    for (let i = 0; i < 12; i++) assert.equal((await claude(90_000)).status, 500);
    for (let i = 0; i < 3; i++) assert.equal((await chat({ max_tokens: 60_000 })).status, 502);
    fail = false;
    assert.equal((await claude(90_000)).status, 200);
  });

  it('a call that does not fit is refused with what it needs, and leaves a row', async () => {
    const r = await claude(200_000);
    assert.equal(r.status, 402);
    assert.equal(r.json.error, 'budget_exceeded');
    assert.equal(r.json.window, 'perRun');
    assert.deepEqual([r.json.estimatedUsd > 2, r.json.remainingUsd], [true, 1], JSON.stringify(r.json));
    assert.equal(native.length, 0);
    await settle();
    const denied = rows.find((x) => x.action === 'EGRESS_DENIED_BUDGET_EXCEEDED');
    assert.equal(denied?.reason, 'per_run', 'the row names the budget period, for the alert');
    assert.match(denied.reason, /^[a-z0-9_]{1,64}$/, 'in the form the ledger keeps');
  });

  it('the factory model API lowers the output limit to what fits, not below 1,024 tokens', async () => {
    ctx.spend.run = 0.95;
    assert.equal((await chat({ max_tokens: 8192 })).status, 200);
    assert.ok(factory[0].maxTokens! < 5000 && factory[0].maxTokens! > 4900, String(factory[0].maxTokens));
    ctx.spend.run = 0.995;
    const r = await chat({ max_tokens: 8192 });
    assert.equal(r.status, 402);
    assert.equal(factory.length, 1);
  });

  it('a small cap still allows a call with the usual output limit', async () => {
    ctx.policy.budgetUsd = { perRun: 0.05 };
    assert.equal((await chat({ max_tokens: 8192 })).status, 200);
  });

  it('a native call with no output limit gets the model’s default one', async () => {
    used = { prompt_tokens: 1, completion_tokens: 1 };
    await post('/openai/v1/chat/completions', { model: 'm1', messages: [], max_tokens: null });
    await post('/openai/v1/responses', { model: 'm1', input: 'x' });
    await post('/openai/v1/chat/completions', { model: 'm1', messages: [], max_tokens: 50 });
    assert.equal(native[0].max_completion_tokens, 8192);
    assert.equal(native[1].max_output_tokens, 8192);
    assert.deepEqual(native[2], { model: 'm1', messages: [], max_tokens: 50 });
  });

  it('several answers per request are all held', async () => {
    assert.equal((await post('/openai/v1/chat/completions', { model: 'm1', messages: [], max_tokens: 10_000, n: 20 })).status, 402);
  });

  it('an answer without usage is charged its estimated input and output limit', async () => {
    used = undefined;
    await post('/anthropic/v1/messages', { model: 'm1', max_tokens: 16, messages: [{ role: 'user', content: 'x'.repeat(90_000) }] });
    await settle();
    const row = rows.find((x) => x.type === 'llm')!;
    assert.equal(row.action, 'METERING_GAP');
    assert.ok(row.inputTokens >= 30_000);
    assert.equal(row.outputTokens, 16);
  });

  it('no more than 8 model calls in flight per run', async () => {
    ctx.policy.budgetUsd = undefined;
    const all = await Promise.all(Array.from({ length: 12 }, () => claude(10)));
    assert.equal(all.filter((r) => r.status === 200).length, 8);
    const busy = all.filter((r) => r.status === 429);
    assert.equal(busy.length, 4);
    assert.equal(busy[0].json.error, 'too_many_model_calls');
    assert.equal(busy[0].headers['retry-after'], '1');
    assert.equal((await claude(10)).status, 200);
  });

  it('a $0 model is served with no budget left', async () => {
    ctx.policy.models = ['free'];
    ctx.policy.budgetUsd = { perDay: 0 };
    assert.equal((await chat()).status, 200);
  });
});
