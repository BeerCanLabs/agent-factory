import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type net from 'node:net';
import { RunTokens } from '@beercanlabs/factory-auth';
import { createGatekeeperEgress, type ControlClient, type RunContext } from './gatekeeper-egress.js';
import { CredentialCache } from './credential-cache.js';

const tokens = new RunTokens('credential-test-run-token-key-012345678');
const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));

describe('K3 S1 E9 credentials are short-lived here, and holds cannot be dressed up as something else (GAP-476)', { concurrency: false }, () => {
  const rows: Array<Record<string, any>> = [];
  const seen: http.IncomingMessage[] = [];
  let secret: string | undefined;
  let reads = 0;
  let mints = 0;
  let now = 1_800_000_000_000;
  let answer: (r: http.ServerResponse, q: http.IncomingMessage) => void = (r) => r.end('{}');
  let modelStatus = (_key: string) => 200;
  let ctx: RunContext;
  let token = '';
  let upstream: http.Server;
  let gk: http.Server;
  let port = 0;
  let seq = 0;
  const control: ControlClient = {
    async runContext(id) { return id === ctx.run.runId ? structuredClone(ctx) : null; },
    async requestApproval() { throw new Error('unused'); },
    async holdRequest() { return { approvalId: 'h', state: 'pending' }; },
    async consumeApproval() { return false; },
    async ledger(e) { rows.push(e); },
    async connectionToken() {
      mints++;
      return secret ? { ok: true, accessToken: `conn-${secret}`, expiresAt: new Date(now + 3_600_000).toISOString() } : { ok: false, status: 404, error: 'no_connection' };
    },
  };
  before(async () => {
    upstream = http.createServer((q, r) => {
      q.resume();
      q.on('end', () => {
        seen.push(q);
        answer(r, q);
      });
    });
    const up = await listen(upstream);
    const u = `http://127.0.0.1:${up}`;
    gk = createGatekeeperEgress({
      routes: [
        { id: 'svc', kind: 'http', upstream: u, credential: { secret: 'SVC_KEY', header: 'authorization', format: 'Bearer {}' } },
        { id: 'git', kind: 'http', upstream: u, credential: { secret: 'SVC_KEY', header: 'authorization', format: 'x-access-token:{}', encoding: 'basic' } },
        { id: 'conn', kind: 'http', upstream: u, connection: 'google' },
        { id: 'open', kind: 'http', upstream: u },
        { id: 'models', kind: 'models' },
      ],
      prices: {}, runTokens: tokens, control, contextTtlMs: 0, now: () => now,
      providers: [{ name: 't', async get(n) { if (n === 'SVC_KEY' || n === 'OPENAI_API_KEY') { reads++; return secret; } return undefined; } }],
      modelCatalog: { m1: { provider: 'openai', id: 'gpt-x', price: { inputPerMTok: 1, outputPerMTok: 1 } } }, defaultModel: 'm1',
      modelFetch: async (_u, init) => {
        const status = modelStatus((init!.headers as Record<string, string>).Authorization);
        return new Response(JSON.stringify({ choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status });
      },
    });
    port = await listen(gk);
  });
  after(() => {
    gk.close();
    upstream.closeAllConnections();
    upstream.close();
  });
  beforeEach(async () => {
    rows.length = seen.length = 0;
    now += 3_600_000;
    secret = `secret-value-${++seq}-abcdef`;
    reads = mints = 0;
    answer = (r) => r.end('{}');
    modelStatus = () => 200;
    ctx = { run: { runId: `r${seq}`, agentId: 'a', state: 'WORKING', live: true }, agentState: 'WORKING', policySet: true, policy: { routes: ['svc', 'git', 'conn', 'open', 'models'], models: ['m1'] }, spend: { run: 0, day: 0, month: 0 }, credentialGeneration: seq };
    token = await tokens.mint({ runId: ctx.run.runId, agentId: 'a' });
  });
  const call = (path: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
    new Promise<{ status: number; text: string; complete: boolean; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path, method: o.method ?? 'GET', headers: { 'x-factory-run-token': token, ...o.headers } }, (r) => {
        let text = '';
        r.on('data', (c) => (text += c));
        r.on('error', () => {});
        r.on('close', () => resolve({ status: r.statusCode ?? 0, text, complete: r.complete, headers: r.headers }));
      });
      req.on('error', reject);
      req.end(o.body);
    });
  const chat = () => call('/models/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
  const lastAuth = () => seen.at(-1)!.headers.authorization;

  it('d7.2 a removed route credential or connection stops working within 60 seconds', async () => {
    const was = secret;
    for (const p of ['/svc/x', '/conn/x']) assert.equal((await call(p)).status, 200);
    secret = undefined;
    now += 59_000;
    assert.equal((await call('/svc/x')).status, 200);
    assert.equal(lastAuth(), `Bearer ${was}`);
    now += 2_000;
    seen.length = 0;
    assert.equal((await call('/svc/x')).status, 503);
    assert.equal((await call('/conn/x')).status, 404);
    assert.equal(seen.length, 0);
  });
  it('d7.2 it stops at once when the control plane reports a change', async () => {
    for (const p of ['/svc/x', '/conn/x']) await call(p);
    secret = undefined;
    ctx.credentialGeneration = `changed-${seq}`;
    assert.equal((await call('/svc/x')).status, 503);
    assert.equal((await call('/conn/x')).status, 404);
  });
  it('within that time a credential is read once', async () => {
    for (let i = 0; i < 5; i++) await call('/svc/x');
    for (let i = 0; i < 5; i++) await call('/conn/x');
    assert.deepEqual([reads, mints], [1, 1]);
  });
  it('a provider key is read once in 5 minutes, and again when the provider rejects it', async () => {
    for (let i = 0; i < 30; i++) assert.equal((await chat()).status, 200);
    assert.equal(reads, 1);
    now += 301_000;
    await chat();
    assert.equal(reads, 2);
    const old = `Bearer ${secret}`;
    secret = 'rotated-key-value';
    modelStatus = (key) => (key === old ? 401 : 200);
    now += 1000;
    assert.equal((await chat()).status, 200, 'a rotated key does not fail the call or switch the model');
    assert.equal(reads, 3);
    modelStatus = () => 401;
    now += 1000;
    assert.notEqual((await chat()).status, 200);
  });
  it('a value read while its source changed is not kept', async () => {
    const c = new CredentialCache<string>(1000, () => 0);
    let give!: (v: string) => void;
    const slow = c.get('k', () => new Promise<string>((r) => (give = r)));
    c.drop();
    give('old');
    assert.equal(await slow, 'old');
    assert.equal(await c.get('k', async () => 'new'), 'new');
  });

  it('d7.3 an echoed credential split over two chunks never reaches the agent, and is recorded', async () => {
    answer = (r) => {
      r.write(`{"you sent":"Bearer ${secret!.slice(0, 9)}`);
      setTimeout(() => r.end(`${secret!.slice(9)}"}`), 20);
    };
    const r = await call('/svc/echo');
    assert.equal(r.complete, false);
    assert.ok(!r.text.includes(secret!.slice(0, 9)), r.text);
    assert.ok(rows.some((x) => x.action === 'SECRET_ECHO_BLOCKED' && x.route === 'svc'));
  });
  it('an echo in a header or in base64 is refused', async () => {
    answer = (r) => {
      r.setHeader('x-debug', `key=${secret}`);
      r.end('{}');
    };
    const h = await call('/svc/echo');
    assert.deepEqual([h.status, JSON.parse(h.text).error, h.headers['x-debug']], [502, 'secret_echo_blocked', undefined]);
    answer = (r, q) => r.end(String(q.headers.authorization));
    const b = await call('/git/echo');
    assert.deepEqual([b.status, JSON.parse(b.text).error], [502, 'secret_echo_blocked']);
    answer = (r) => r.end(`token conn-${secret}`);
    assert.ok(!(await call('/conn/echo')).text.includes(secret!));
  });
  it('another answer passes whole', async () => {
    answer = (r) => r.end('secret-value-0-abc and more secret-');
    const r = await call('/svc/x');
    assert.deepEqual([r.text, r.complete], ['secret-value-0-abc and more secret-', true]);
  });

  it('d7.1 a request that asks to be read as another method is refused on every route', async () => {
    const form = { 'content-type': 'application/x-www-form-urlencoded' };
    for (const [path, headers, body] of [
      ['/svc/e/1', { 'x-http-method-override': 'DELETE' }], ['/svc/e/1', { 'X-HTTP-Method': 'DELETE' }], ['/svc/e/1', { 'x-method-override': 'DELETE' }],
      ['/svc/e/1?_method=DELETE', {}], ['/svc/e/1?a=1&%24httpMethod=DELETE', {}], ['/svc/e/1?%5fMethod=delete', {}],
      ['/svc/e/1', form, 'a=1&_method=delete'], ['/conn/e/1', { 'x-http-method-override': 'DELETE' }], ['/open/e/1?_method=PUT', {}],
    ] as Array<[string, Record<string, string>, string?]>) {
      const r = await call(path, { method: 'POST', headers, body: body ?? '{}' });
      assert.deepEqual([r.status, JSON.parse(r.text).error], [403, 'method_override'], `${path} ${JSON.stringify(headers)}`);
    }
    assert.equal(seen.length, 0);
    assert.equal((await call('/svc/e/1?method=x&my_method=y', { method: 'POST', headers: form, body: 'note=_method%3Dx' })).status, 200);
  });
  it('x-restli-method is allowed, and held on a route that holds anything', async () => {
    const send = () => call('/svc/posts', { method: 'POST', headers: { 'x-restli-method': 'BATCH_DELETE' }, body: '{}' });
    assert.equal((await send()).status, 200);
    ctx.skillHolds = [{ actionId: 'del', route: 'svc', method: 'DELETE', path: '/posts/{id}', hold: true }];
    assert.equal((await send()).status, 202);
  });
  it('a held action is held in any letter case', async () => {
    ctx.skillHolds = [{ actionId: 'send', route: 'svc', method: 'POST', path: '/v1.0/{who}/sendMail', hold: true }];
    for (const p of ['/v1.0/me/sendMail', '/v1.0/me/SENDMAIL', '/V1.0/Me/sendmail', '/v1.0/me/%53endMail']) assert.equal((await call(`/svc${p}`, { method: 'POST', body: '{}' })).status, 202, p);
    assert.equal((await call('/svc/v1.0/me/messages', { method: 'POST', body: '{}' })).status, 200);
  });
});
