import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type net from 'node:net';
import { RunTokens } from '@beercanlabs/factory-auth';
import { busyRetryWaitMs, ModelUpstreamError, SubscriptionLimitError, SubscriptionNeedsReconsentError, type ModelCallOptions } from '@beercanlabs/factory-executive';
import { createGatekeeperEgress, type ControlClient, type RunContext } from './gatekeeper-egress.js';

const tokens = new RunTokens('failover-test-run-token-key-0123456789a');
const busy = (status = 429, retryAfterMs?: number) => new ModelUpstreamError(status === 429 ? 429 : 502, 'busy', 'x', status, { retryAfterMs });

describe('M2 failback answers in time, and one busy answer does not switch the model (GAP-475)', { concurrency: false }, () => {
  const rows: Array<Record<string, any>> = [];
  let calls: string[] = [];
  let switched = 0;
  let behave: (id: string, n: number, call?: ModelCallOptions) => Promise<void> = async () => {};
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
    async modelFailover() { switched++; return { ok: true }; },
  };
  const hang = (call?: ModelCallOptions) => new Promise<void>((_r, x) => call!.signal!.addEventListener('abort', () => x(new ModelUpstreamError(504, 'upstream_timeout', String((call!.signal!.reason as Error).name), undefined, { mayBeBilled: true }))));
  before(async () => {
    const price = { inputPerMTok: 1, outputPerMTok: 1 };
    gk = createGatekeeperEgress({
      routes: [{ id: 'models', kind: 'models' }], prices: {}, defaultModel: 'm1',
      modelCatalog: { m1: { provider: 'p', id: 'v1', price }, m2: { provider: 'p', id: 'v2', price } },
      modelAdapters: { p: { async complete(e, _r, call) { calls.push(e.id); await behave(e.id, calls.length, call); return { content: `from ${e.id}`, finishReason: 'stop', usage: { input: 1, output: 1 } }; } } },
      runTokens: tokens, control, providers: [], contextTtlMs: 0, modelDeadlineMs: 600, busyRetryWaitMs: () => 5,
    });
    port = await new Promise<number>((r) => gk.listen(0, '127.0.0.1', () => r((gk.address() as net.AddressInfo).port)));
  });
  after(() => void gk.close());
  beforeEach(async () => {
    rows.length = 0;
    calls = [];
    switched = 0;
    ctx = { run: { runId: `r${++seq}`, agentId: 'a', state: 'WORKING', live: true }, agentState: 'WORKING', policySet: true, policy: { routes: ['models'], models: ['m1', 'm2'], currentModel: 'm1', primaryModel: 'm1', secondaryModel: 'm2' }, spend: { run: 0, day: 0, month: 0 } };
    token = await tokens.mint({ runId: ctx.run.runId, agentId: 'a' });
  });
  const chat = async () => {
    const t = Date.now();
    const r = await fetch(`http://127.0.0.1:${port}/models/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
    return { status: r.status, json: (await r.json()) as any, ms: Date.now() - t };
  };

  it('d6.1 the primary hangs: the fallback answers inside the deadline', async () => {
    behave = async (id, _n, call) => (id === 'v1' ? hang(call) : undefined);
    const r = await chat();
    assert.deepEqual([r.status, r.json.model], [200, 'm2']);
    assert.ok(r.ms >= 280 && r.ms < 550, `${r.ms} ms`);
  });
  it('every candidate hangs: 504 at the deadline', async () => {
    behave = async (_id, _n, call) => hang(call);
    const r = await chat();
    assert.equal(r.status, 504);
    assert.ok(r.ms < 900, `${r.ms} ms`);
    assert.deepEqual(calls, ['v1', 'v2']);
  });
  it('the last candidate gets all the time that is left', async () => {
    ctx.policy.models = ['m1'];
    delete ctx.policy.secondaryModel;
    behave = async () => void (await new Promise((r) => setTimeout(r, 450)));
    assert.equal((await chat()).status, 200);
  });
  for (const status of [429, 503, 529]) {
    it(`d6.2 one ${status} followed by success stays on the same model, and the busy call is recorded`, async () => {
      behave = async (_id, n) => { if (n === 1) throw busy(status, 1000); };
      const r = await chat();
      assert.deepEqual([r.json.model, calls, switched], ['m1', ['v1', 'v1'], 0]);
      assert.equal(rows.filter((x) => x.type === 'llm').length, 1);
      assert.equal(rows.find((x) => x.action === 'MODEL_BUSY_RETRY')?.status, status);
    });
  }
  it('a provider that stays busy is tried once more, then failback applies as before', async () => {
    behave = async (id) => { if (id === 'v1') throw busy(); };
    const r = await chat();
    assert.deepEqual([r.json.model, calls, switched], ['m2', ['v1', 'v1', 'v2'], 1]);
  });
  it('a long wait, another failure, a plan limit or a lapsed consent is not retried', () => {
    assert.equal(busyRetryWaitMs(busy(429, 5000), () => 0), 5000);
    assert.equal(busyRetryWaitMs(busy(429, 5001)), undefined);
    assert.ok(busyRetryWaitMs(busy(503))! >= 500);
    assert.equal(busyRetryWaitMs(busy(500)), undefined);
    assert.equal(busyRetryWaitMs(new ModelUpstreamError(502, 'upstream_unreachable', 'x')), undefined);
    assert.equal(busyRetryWaitMs(new SubscriptionLimitError('c', 'plan-limit', 'x', undefined, 429)), undefined);
    assert.equal(busyRetryWaitMs(new SubscriptionNeedsReconsentError('c')), undefined);
  });
});
