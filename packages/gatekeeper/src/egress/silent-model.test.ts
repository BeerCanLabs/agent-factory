import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type net from 'node:net';
import { RunTokens } from '@beercanlabs/factory-auth';
import { anthropicMessages, openAiCompatible } from '@beercanlabs/factory-executive';
import { createGatekeeperEgress, type ControlClient, type RunContext } from './gatekeeper-egress.js';

const tokens = new RunTokens('silent-model-test-run-token-key-012345678');
const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));
const DEADLINE_MS = 2400;
/** The shipped limits' proportions: 60 s of silence in a 285 s deadline. */
const SILENCE_MS = Math.round((DEADLINE_MS * 60) / 285);

describe('E5 M2 a provider that accepts a call and goes silent is replaced sooner (GAP-553)', { concurrency: false }, () => {
  const rows: Array<Record<string, any>> = [];
  const asked: Array<{ provider: string; stream: boolean }> = [];
  let silentAfter = '';
  const closing: http.Server[] = [];
  let ports: { before: number; now: number };
  let ctx: RunContext;
  let seq = 0;

  before(async () => {
    // Accepts the call, sends what `silentAfter` holds, and says nothing more.
    const silent = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        asked.push({ provider: 'silent', stream: JSON.parse(body).stream === true });
        if (silentAfter) res.writeHead(200, { 'content-type': 'text/event-stream' }).write(silentAfter);
      });
    });
    const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 40 } };
    const answers = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        const stream = JSON.parse(body).stream === true;
        asked.push({ provider: 'answers', stream });
        if (!stream) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: 'All done.' }, finish_reason: 'stop' }], usage }));
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const e of [{ choices: [{ index: 0, delta: { content: 'All ' } }] }, { choices: [{ index: 0, delta: { content: 'done.' }, finish_reason: 'stop' }] }, { choices: [], usage }]) res.write(`data: ${JSON.stringify(e)}\n\n`);
        res.end('data: [DONE]\n\n');
      });
    });
    const [s, a] = [await listen(silent), await listen(answers)];
    closing.push(silent, answers);
    const control: ControlClient = {
      async runContext(id) { return id === ctx.run.runId ? structuredClone(ctx) : null; },
      async requestApproval() { throw new Error('unused'); },
      async consumeApproval() { return false; },
      async ledger(e) { rows.push(e); },
      async modelFailover() { return { ok: true }; },
    };
    const price = { inputPerMTok: 1, outputPerMTok: 10, cacheReadPerMTok: 0.1 };
    const start = async (modelSilenceMs: number) => {
      const gk = createGatekeeperEgress({
        routes: [{ id: 'models', kind: 'models' }], prices: {}, defaultModel: 'm1',
        modelCatalog: { m1: { provider: 'silent', id: 'v1', price }, m2: { provider: 'answers', id: 'v2', price } },
        modelAdapters: {
          silent: anthropicMessages({ endpoint: `http://127.0.0.1:${s}`, apiKey: async () => 'k' }),
          answers: openAiCompatible({ endpoint: `http://127.0.0.1:${a}`, apiKey: async () => 'k' }),
        },
        runTokens: tokens, control, providers: [], contextTtlMs: 0, modelDeadlineMs: DEADLINE_MS, modelSilenceMs,
      });
      closing.push(gk);
      return listen(gk);
    };
    ports = { before: await start(Infinity), now: await start(SILENCE_MS) };
  });
  after(() => closing.forEach((s) => { s.closeAllConnections(); s.close(); }));

  const chat = async (port: number, over: Partial<RunContext['policy']> = {}, body: Record<string, unknown> = {}) => {
    rows.length = 0;
    asked.length = 0;
    ctx = { run: { runId: `r${++seq}`, agentId: 'a', state: 'WORKING', live: true }, agentState: 'WORKING', policySet: true, policy: { routes: ['models'], models: ['m1', 'm2'], currentModel: 'm1', primaryModel: 'm1', secondaryModel: 'm2', ...over }, spend: { run: 0, day: 0, month: 0 } };
    const token = await tokens.mint({ runId: ctx.run.runId, agentId: 'a' });
    const t = Date.now();
    const r = await fetch(`http://127.0.0.1:${port}/models/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], ...body }) });
    return { status: r.status, type: r.headers.get('content-type'), json: (await r.json()) as any, ms: Date.now() - t };
  };

  it('the next model answers sooner than before; both times are recorded', async (t) => {
    silentAfter = '';
    const old = await chat(ports.before);
    const now = await chat(ports.now);
    t.diagnostic(`time to the backup model's answer, at a deadline of ${DEADLINE_MS} ms: before ${old.ms} ms, now ${now.ms} ms (shipped limits: 142.5 s before, 60 s now)`);
    for (const r of [old, now]) assert.deepEqual([r.status, r.json.model, r.json.choices[0].message.content], [200, 'm2', 'All done.']);
    assert.ok(old.ms >= DEADLINE_MS / 2 - 20, `${old.ms} ms`);
    assert.ok(now.ms >= SILENCE_MS - 20 && now.ms < old.ms * 0.75, `${now.ms} ms, before ${old.ms} ms`);
    assert.deepEqual(asked, [{ provider: 'silent', stream: true }, { provider: 'answers', stream: true }]);
  });

  it('silence after part of an answer changes the model too; the abandoned call is in the ledger and nothing of it is passed on', async () => {
    silentAfter = `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 5, output_tokens: 1 } } })}\n\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Half an answ' } })}\n\n`;
    const r = await chat(ports.now);
    assert.deepEqual([r.status, r.json.model, r.json.choices[0].message.content], [200, 'm2', 'All done.']);
    assert.doesNotMatch(JSON.stringify(r.json), /Half/);
    const gaps = rows.filter((x) => x.action === 'METERING_GAP');
    assert.deepEqual([gaps.length, gaps[0].model], [1, 'm1']);
    assert.ok(gaps[0].costUsd > 0);
    assert.equal(rows.filter((x) => x.action === 'MODEL_UPSTREAM_ERROR').length, 1);
    assert.equal(rows.filter((x) => x.type === 'llm' && x.model === 'm2').length, 1);
  });

  it('with no other model to change to, the silent one keeps the whole deadline', async () => {
    silentAfter = '';
    const r = await chat(ports.now, { models: ['m1'], secondaryModel: undefined });
    assert.equal(r.status, 504);
    assert.ok(r.ms >= DEADLINE_MS - 50, `${r.ms} ms`);
  });

  it('the agent gets one complete answer, metered as an unstreamed one, and may still not ask for a stream', async () => {
    const r = await chat(ports.now, { models: ['m2'], currentModel: 'm2', primaryModel: 'm2', secondaryModel: undefined });
    assert.match(r.type ?? '', /application\/json/);
    assert.deepEqual([r.json.choices[0].message.content, asked[0].stream], ['All done.', true]);
    const row = rows.find((x) => x.type === 'llm')!;
    assert.ok(Math.abs(row.costUsd - (60 * 1 + 40 * 0.1 + 20 * 10) / 1e6) < 1e-12, String(row.costUsd));
    const refused = await chat(ports.now, {}, { stream: true });
    assert.deepEqual([refused.status, asked.length], [400, 0]);
  });
});
