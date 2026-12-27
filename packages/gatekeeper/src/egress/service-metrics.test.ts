/** §6.5, E3: the two counts a landing zone alarms on (TSK-590, GAP-517). */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type net from 'node:net';
import { RunTokens } from '@beercanlabs/factory-auth';
import { ModelUpstreamError } from '@beercanlabs/factory-executive';
import { createGatekeeperEgress, type ControlClient, type RunContext } from './gatekeeper-egress.js';

const tokens = new RunTokens('metrics-test-run-token-key-0123456789ab');
const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));

describe('E3 the gatekeeper-egress counts what the factory alarms on (GAP-517)', { concurrency: false }, () => {
  const counts = new Map<string, number>();
  const labels: unknown[] = [];
  const meter = {
    createCounter: (name: string) => ({
      add: (n: number, attrs?: unknown) => {
        counts.set(name, (counts.get(name) ?? 0) + n);
        if (/^factory\.(ledger|model)\./.test(name) && attrs) labels.push(attrs);
      },
    }),
    createHistogram: () => ({ record() {} }),
  };
  const count = (name: string) => counts.get(name) ?? 0;
  let ledgerUp = true;
  let failure: ModelUpstreamError | undefined;
  let answer = 200;
  let token = '';
  let gk: http.Server;
  let upstream: http.Server;
  let port = 0;
  const ctx: RunContext = { run: { runId: 'r1', agentId: 'a', state: 'WORKING', live: true }, agentState: 'WORKING', policySet: true, policy: { routes: ['models', 'anthropic'], models: ['m1'] }, spend: { run: 0, day: 0, month: 0 } };
  const control: ControlClient = {
    ledgerAvailable: () => ledgerUp,
    async runContext() { return structuredClone(ctx); },
    async requestApproval() { throw new Error('unused'); },
    async consumeApproval() { return false; },
    async ledger() {},
  };
  before(async () => {
    upstream = http.createServer((q, r) => {
      q.resume();
      q.on('end', () => {
        if (answer === 0) return r.destroy();
        r.writeHead(answer, { 'content-type': 'application/json' }).end(JSON.stringify({ model: 'm1', usage: { input_tokens: 1, output_tokens: 1 } }));
      });
    });
    const up = await listen(upstream);
    const price = { inputPerMTok: 1, outputPerMTok: 1 };
    gk = createGatekeeperEgress({
      routes: [{ id: 'models', kind: 'models' }, { id: 'anthropic', kind: 'llm', provider: 'anthropic', upstream: `http://127.0.0.1:${up}` }],
      prices: { m1: price }, modelCatalog: { m1: { provider: 'p', id: 'x', price } }, defaultModel: 'm1',
      modelAdapters: { p: { async complete() { if (failure) throw failure; return { content: 'hi', finishReason: 'stop', usage: { input: 1, output: 1 } }; } } },
      runTokens: tokens, control, providers: [], contextTtlMs: 0, meter: meter as never,
    });
    port = await listen(gk);
    token = await tokens.mint({ runId: 'r1', agentId: 'a' });
  });
  after(() => {
    gk.close();
    upstream.closeAllConnections();
    upstream.close();
  });
  beforeEach(() => {
    counts.clear();
    labels.length = 0;
    ledgerUp = true;
    failure = undefined;
    answer = 200;
  });
  const post = async (path: string, body: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-factory-run-token': token, authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    await r.text();
    return r.status;
  };
  const chat = () => post('/models/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }] });
  const native = () => post('/anthropic/v1/messages', { model: 'm1', max_tokens: 5, messages: [] });

  it('every call refused because the ledger cannot be reached, a tunnel too', async () => {
    assert.equal(await chat(), 200);
    assert.equal(count('factory.ledger.unavailable'), 0);
    ledgerUp = false;
    assert.equal(await chat(), 503);
    await new Promise<void>((done) => {
      const r = http.request({ host: '127.0.0.1', port, method: 'CONNECT', path: 'example.com:443', headers: { 'proxy-authorization': `Bearer ${token}` } });
      r.on('connect', (_res, socket) => { socket.destroy(); done(); });
      r.on('error', () => done());
      r.end();
    });
    assert.equal(count('factory.ledger.unavailable'), 2);
    assert.deepEqual(labels, []);
  });

  it('model calls the provider failed, on both kinds of route; not a wrong request or a caller that left', async () => {
    for (const [error, n] of [
      [new ModelUpstreamError(502, 'upstream_error', 'x', 500), 1],
      [new ModelUpstreamError(504, 'upstream_timeout', 'x'), 1],
      [new ModelUpstreamError(502, 'upstream_error', 'x', 401), 1],
      [new ModelUpstreamError(502, 'upstream_error', 'x', 400), 0],
      [new ModelUpstreamError(499, 'cancelled', 'x'), 0],
    ] as const) {
      counts.clear();
      failure = error;
      await chat();
      assert.equal(count('factory.model.errors'), n, `${error.code} ${error.upstreamStatus}`);
    }
    for (const [status, n] of [[200, 0], [400, 0], [401, 1], [429, 1], [529, 1], [0, 1]]) {
      counts.clear();
      answer = status;
      await native();
      assert.equal(count('factory.model.errors'), n, `native ${status}`);
    }
    assert.deepEqual(labels, []);
  });
});
