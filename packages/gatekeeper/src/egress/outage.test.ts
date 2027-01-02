/** E3 through the real process: `main.ts`, a control plane that restarts or hangs, and a stub provider (GAP-473). */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RunTokens } from '@beercanlabs/factory-auth';

const KEY = 'test-run-token-key-test-run-token-key';
const tokens = new RunTokens(KEY);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const listen = (s: http.Server, port = 0) => new Promise<number>((r) => s.listen(port, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));

describe('E3 the running gatekeeper-egress through a control-plane outage', { concurrency: false }, () => {
  const stored = new Map<string, Record<string, any>>();
  let hang = false;
  let cp: http.Server;
  let cpPort = 0;
  let upstream: http.Server;
  /** Calls the provider has received, and what its answers wait for. */
  let received = 0;
  let answer: Promise<void> = Promise.resolve();
  let fail = false;
  let child: ChildProcess;
  let port = 0;
  let dir = '';
  let log = '';

  const controlPlane = () =>
    http.createServer((q, r) => {
      let b = '';
      q.on('data', (c) => (b += c));
      q.on('end', () => {
        if (hang) return;
        r.setHeader('content-type', 'application/json');
        const url = q.url ?? '';
        if (url === '/api/v1/ledger') {
          const row = JSON.parse(b);
          stored.set(row.eventId, row);
          return r.end(JSON.stringify({ ok: true, eventId: row.eventId }));
        }
        if (url.includes('/gatekeeper-egress/runs/')) return r.end(JSON.stringify({ run: { runId: url.split('/').at(-1), agentId: 'a', state: 'WORKING', live: true }, agentState: 'WORKING', policySet: true, policy: { routes: ['anthropic'], models: ['m1'] }, spend: { run: 0, day: 0, month: 0 } }));
        r.end(url.endsWith('/routes') ? '{"routes":[]}' : '{"models":{}}');
      });
    });

  before(async () => {
    cp = controlPlane();
    cpPort = await listen(cp);
    upstream = http.createServer((q, r) => {
      q.resume();
      q.on('end', async () => {
        received++;
        await answer;
        r.setHeader('content-type', 'application/json');
        r.setHeader('x-factory-not-sent', '1'); // a provider's word on this is never passed on
        if (fail) r.statusCode = 503;
        r.end(JSON.stringify({ model: 'm1', usage: { input_tokens: 10, output_tokens: 1 } }));
      });
    });
    const up = await listen(upstream);
    const free = http.createServer();
    port = await listen(free);
    await new Promise<void>((r) => free.close(() => r()));
    dir = mkdtempSync(join(tmpdir(), 'egress-outage-'));
    const config = join(dir, 'config.json');
    writeFileSync(config, JSON.stringify({ routes: [{ id: 'anthropic', kind: 'llm', provider: 'anthropic', upstream: `http://127.0.0.1:${up}` }], prices: { m1: { inputPerMTok: 1, outputPerMTok: 1 } } }));
    child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./main.ts', import.meta.url))], {
      env: { PATH: process.env.PATH, PORT: String(port), FACTORY_URL: `http://127.0.0.1:${cpPort}`, FACTORY_GATEKEEPER_EGRESS_TOKEN: 'k', FACTORY_RUN_TOKEN_KEY: KEY, FACTORY_GATEKEEPER_EGRESS_CONFIG: config, FACTORY_SECRET_PROVIDERS: 'env' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const s of [child.stdout!, child.stderr!]) s.on('data', (c) => (log += c));
    for (let i = 0; i < 300 && !log.includes(`:${port} routes=`); i++) await sleep(50);
  });
  after(() => {
    child?.kill('SIGKILL');
    for (const s of [cp, upstream]) {
      s.closeAllConnections();
      s.close();
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const call = async (_: unknown = undefined, i = 0) => {
    // At most 8 calls in flight per run (E4).
    const token = await tokens.mint({ runId: `r${i % 4}`, agentId: 'a' });
    const t = Date.now();
    const r = await fetch(`http://127.0.0.1:${port}/anthropic/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-factory-run-token': token }, body: JSON.stringify({ model: 'm1', max_tokens: 5, messages: [] }) });
    return { status: r.status, text: await r.text(), retryAfter: r.headers.get('retry-after'), notSent: r.headers.get('x-factory-not-sent'), ms: Date.now() - t };
  };
  const llm = () => [...stored.values()].filter((r) => r.type === 'llm');

  it('d4.1 a control-plane restart during running calls: each has exactly one row', async () => {
    assert.equal((await call()).status, 200);
    await sleep(50);
    stored.clear();
    received = 0;
    let release!: () => void;
    answer = new Promise((r) => (release = r));
    const running = Array.from({ length: 20 }, call);
    // Every call is with the provider before the control plane goes away, however slow this machine is.
    for (let i = 0; i < 400 && received < 20; i++) await sleep(50);
    assert.equal(received, 20);
    cp.closeAllConnections();
    await new Promise<void>((r) => cp.close(() => r()));
    release();
    assert.deepEqual((await Promise.all(running)).map((r) => r.status), Array(20).fill(200), 'running calls finish');
    await sleep(100);
    const refused = await call();
    assert.deepEqual([refused.status, refused.retryAfter, refused.notSent], [503, '2', '1'], 'new calls are refused, and say nothing was sent');
    assert.equal(received, 20, 'and nothing was (RT3)');
    assert.equal(llm().length, 0);
    cp = controlPlane();
    await listen(cp, cpPort);
    for (let i = 0; i < 60 && llm().length < 20; i++) await sleep(50);
    assert.equal(llm().length, 20);
    assert.equal((await call()).status, 200);
  });

  it('a control plane that hangs gives 503 with Retry-After in about 2 seconds', async () => {
    await sleep(1100);
    hang = true;
    const r = await call();
    assert.deepEqual([r.status, r.retryAfter, JSON.parse(r.text).error], [503, '2', 'control_plane_unavailable']);
    assert.equal(r.notSent, '1');
    assert.ok(r.ms < 3500, `${r.ms} ms`);
    hang = false;
  });

  it('RT3 a call that reached the provider never says that nothing was sent, whatever the provider answers', async () => {
    await sleep(1100);
    assert.deepEqual([(await call()).status, (await call()).notSent], [200, null]);
    fail = true;
    const r = await call();
    assert.deepEqual([r.status, r.notSent], [503, null]);
    fail = false;
  });
});
