import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { RunTokens } from '@beercanlabs/factory-auth';
import { ModelUpstreamError } from '@beercanlabs/factory-executive';
import { createGatekeeperEgress, egressDrain, type ControlClient, type RunContext } from './gatekeeper-egress.js';
import { installGracefulShutdown } from '../shutdown.js';

const tokens = new RunTokens('broken-test-run-token-key-0123456789abc');
const listen = (s: net.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const START = 'data: {"type":"message_start","message":{"model":"m1","usage":{"input_tokens":1000,"cache_read_input_tokens":7,"output_tokens":1}}}\n\n';
const DELTA = 'data: {"type":"message_delta","usage":{"output_tokens":5}}\n\ndata: {"type":"message_stop"}\n\n';

type Answer = { status: number; text: string; complete: boolean };

describe('E3 E5 a call that times out, breaks or is abandoned is ended and counted once (GAP-472)', { concurrency: false }, () => {
  const rows: Array<Record<string, any>> = [];
  let ctx: RunContext;
  let token = '';
  let ledgerDelay = 0;
  let mode = '';
  let chunks = 0;
  let upstreamClosed = false;
  let adapterCalls: string[] = [];
  let upstream: http.Server;
  let port = 0;
  let gk: http.Server;
  let seq = 0;

  const control: ControlClient = {
    async runContext(id) { return id === ctx.run.runId ? structuredClone(ctx) : null; },
    async requestApproval() { throw new Error('unused'); },
    async consumeApproval() { return false; },
    async ledger(e) {
      await sleep(ledgerDelay);
      rows.push(e);
    },
  };
  const make = (up: number) =>
    createGatekeeperEgress({
      routes: [
        { id: 'models', kind: 'models' },
        { id: 'anthropic', kind: 'llm', provider: 'anthropic', upstream: `http://127.0.0.1:${up}` },
        { id: 'svc', kind: 'http', upstream: `http://127.0.0.1:${up}` },
        { id: 'slow-name', kind: 'http', upstream: `http://slow.example.com:${up}` },
      ],
      prices: { m1: { inputPerMTok: 1, outputPerMTok: 1 } },
      modelCatalog: { m1: { provider: 'p', id: 'v1', price: { inputPerMTok: 1, outputPerMTok: 1 } }, m2: { provider: 'p', id: 'v2', price: { inputPerMTok: 1, outputPerMTok: 1 } } },
      defaultModel: 'm1',
      modelAdapters: {
        p: {
          async complete(e, _req, call) {
            adapterCalls.push(e.id);
            if (mode === 'slow') {
              await new Promise<void>((r, x) => {
                const t = setTimeout(r, 300);
                call?.signal?.addEventListener('abort', () => (clearTimeout(t), x(new ModelUpstreamError(499, 'cancelled', 'x', undefined, { mayBeBilled: true }))));
              });
              return { content: 'late', finishReason: 'length', usage: { input: 3, output: 4 } };
            }
            if (mode === 'timeout' && e.id === 'v1') throw new ModelUpstreamError(504, 'upstream_timeout', 'x', undefined, { mayBeBilled: true });
            return { content: 'hi', finishReason: 'stop', usage: { input: 1, output: 1 } };
          },
        },
      },
      runTokens: tokens, control, providers: [], contextTtlMs: 0, upstreamTimeoutMs: 300,
      resolveHost: async () => {
        await sleep(100);
        return [{ address: '127.0.0.1', family: 4 }];
      },
    });

  before(async () => {
    upstream = http.createServer((q, r) => {
      q.resume();
      r.on('close', () => (upstreamClosed = true));
      q.on('end', async () => {
        if (mode === 'hang') return;
        if (mode === 'json-slow') {
          await sleep(200);
          r.setHeader('content-type', 'application/json');
          return void r.end(JSON.stringify({ model: 'm1', usage: { input_tokens: 11, output_tokens: 12 } }));
        }
        if (mode === 'big') {
          r.writeHead(200, { 'content-type': 'application/octet-stream' });
          const b = Buffer.alloc(1 << 20);
          const pump = () => {
            while (chunks < 300) {
              chunks++;
              if (!r.write(b)) return void r.once('drain', pump);
            }
            r.end();
          };
          return pump();
        }
        r.writeHead(200, { 'content-type': 'text/event-stream' });
        r.write(START);
        if (mode === 'cut') return void setTimeout(() => r.destroy(), 40);
        if (mode === 'stall') return;
        const t = setInterval(() => {
          chunks++;
          r.write('data: {}\n\n');
          if (chunks >= 30) {
            clearInterval(t);
            r.end(DELTA);
          }
        }, 20);
        r.on('close', () => clearInterval(t));
      });
    });
    const up = await listen(upstream);
    gk = make(up);
    port = await listen(gk);
  });
  after(() => {
    gk.closeAllConnections();
    gk.close();
    upstream.closeAllConnections();
    upstream.close();
  });
  beforeEach(async () => {
    rows.length = 0;
    adapterCalls = [];
    ledgerDelay = chunks = 0;
    upstreamClosed = false;
    mode = '';
    const runId = `r${++seq}`;
    ctx = { run: { runId, agentId: `a${seq}`, state: 'WORKING', live: true }, agentState: 'WORKING', policySet: true, policy: { routes: ['models', 'anthropic', 'svc', 'slow-name'], models: ['m1', 'm2'], currentModel: 'm1', primaryModel: 'm1', secondaryModel: 'm2' }, spend: { run: 0, day: 0, month: 0 } };
    token = await tokens.mint({ runId, agentId: ctx.run.agentId });
  });

  const send = (path: string, body: unknown, to = port) => {
    let req!: http.ClientRequest;
    const answer = new Promise<Answer>((resolve) => {
      req = http.request({ host: '127.0.0.1', port: to, path, method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } }, (r) => {
        let text = '';
        r.on('data', (c) => (text += c));
        r.on('error', () => {});
        r.on('close', () => resolve({ status: r.statusCode ?? 0, text, complete: r.complete }));
      });
      req.on('error', () => resolve({ status: 0, text: '', complete: false }));
      req.end(body ? JSON.stringify(body) : undefined);
    });
    return { req, answer };
  };
  const native = (stream = true, to = port) => send('/anthropic/v1/messages', { model: 'm1', stream, max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }, to);
  const chat = () => send('/models/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }], max_tokens: 100 });
  const llm = () => rows.filter((r) => r.type === 'llm');
  const settle = () => sleep(40);

  it('d3.1 a provider that never answers gives 504 at the limit, and the call is counted', async () => {
    mode = 'hang';
    const t = Date.now();
    const r = await native().answer;
    assert.equal(r.status, 504);
    assert.equal(JSON.parse(r.text).error, 'upstream_timeout');
    assert.ok(Date.now() - t < 900, `${Date.now() - t} ms`);
    await settle();
    assert.equal(llm().length, 1);
    assert.equal(llm()[0].action, 'METERING_GAP');
    assert.equal(llm()[0].outputTokens, 100);
    assert.equal((await send('/svc/x', undefined).answer).status, 504);
  });

  for (const m of ['cut', 'stall']) {
    it(`d3.2 a stream that is ${m} midway gives one row and an error the client can see`, async () => {
      mode = m;
      const r = await native().answer;
      assert.equal(r.status, 200);
      assert.equal(r.complete, false, 'the answer must not look complete');
      await settle();
      assert.equal(llm().length, 1);
      assert.deepEqual([llm()[0].inputTokens, llm()[0].outputTokens, llm()[0].action], [1007, 100, 'METERING_GAP']);
    });
  }

  it('a stream that ends well is counted as reported', async () => {
    assert.equal((await native().answer).complete, true);
    await settle();
    assert.deepEqual([llm().length, llm()[0].outputTokens, llm()[0].action], [1, 5, undefined]);
  });

  it('when the caller leaves, a stream is cancelled and counted once', async () => {
    const { req } = native();
    await sleep(100);
    req.destroy();
    await sleep(150);
    assert.equal(upstreamClosed, true);
    assert.ok(chunks < 12, `${chunks} chunks`);
    assert.deepEqual([llm().length, llm()[0].action], [1, 'METERING_GAP']);
  });

  it('a caller that left before the request went out does not keep the provider sending', async () => {
    const { req } = send('/slow-name/x', undefined);
    await sleep(40);
    req.destroy();
    await sleep(300);
    assert.ok(chunks < 5, `${chunks} chunks`);
  });

  it('when the caller leaves, a non-streamed native call finishes and is counted exactly', async () => {
    mode = 'json-slow';
    const { req } = native(false);
    await sleep(80);
    req.destroy();
    await sleep(250);
    assert.deepEqual([llm().length, llm()[0].inputTokens, llm()[0].outputTokens, llm()[0].action], [1, 11, 12, undefined]);
  });

  it('when the caller leaves, a factory model call finishes, is counted exactly, and no other starts', async () => {
    mode = 'slow';
    const { req } = chat();
    await sleep(100);
    req.destroy();
    await sleep(700);
    assert.deepEqual(adapterCalls, ['v1'], 'no continuation, failback or retry for a caller that left');
    assert.deepEqual([llm().length, llm()[0].inputTokens, llm()[0].outputTokens], [1, 3, 4]);
  });

  it('a factory model call that times out is counted, and failback still answers', async () => {
    mode = 'timeout';
    const r = await chat().answer;
    assert.equal(r.status, 200);
    await settle();
    assert.deepEqual(llm().map((x) => [x.model, x.action]), [['m1', 'METERING_GAP'], ['m2', undefined]]);
  });

  it('d3.3 a client that stops reading holds the provider back', async () => {
    mode = 'big';
    const req = http.request({ host: '127.0.0.1', port, path: '/svc/x', headers: { authorization: `Bearer ${token}` } }, (r) => r.pause());
    req.on('error', () => {});
    req.end();
    await sleep(250);
    const held = chunks;
    assert.ok(held < 40, `${held} MB taken from the provider`);
    req.destroy();
  });

  it('d3.4 shutdown writes the last usage row before it exits', async () => {
    const own = make((upstream.address() as net.AddressInfo).port);
    const p = await listen(own);
    const proc = new EventEmitter();
    const exited = new Promise<number>((r) => installGracefulShutdown(own, { name: 't', graceMs: 3000, proc, exit: () => r(rows.filter((x) => x.type === 'llm').length), ...egressDrain(own) }));
    ledgerDelay = 150;
    const { answer } = native(true, p);
    await sleep(100);
    proc.emit('SIGTERM');
    assert.equal((await answer).complete, true);
    assert.equal(await exited, 1);
  });

  it('a call still running when the shutdown time is up is ended and counted', async () => {
    const own = make((upstream.address() as net.AddressInfo).port);
    const p = await listen(own);
    const proc = new EventEmitter();
    mode = 'json-slow';
    const exited = new Promise<number>((r) => installGracefulShutdown(own, { name: 't', graceMs: 60, proc, exit: () => r(rows.filter((x) => x.type === 'llm').length), ...egressDrain(own) }));
    ledgerDelay = 50;
    const { answer } = native(false, p);
    await sleep(60);
    proc.emit('SIGTERM');
    await answer;
    assert.equal(await exited, 1);
    assert.equal(rows.find((x) => x.type === 'llm')!.action, 'METERING_GAP');
  });
});
