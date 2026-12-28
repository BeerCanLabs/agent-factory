/** S1, E9: a gated secret is added by the gatekeeper-egress to one approved request, and to nothing else (TSK-591, GAP-479). */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type net from 'node:net';
import { RunTokens } from '@beercanlabs/factory-auth';
import type { HoldOutcome, HoldRequest } from '@beercanlabs/factory-bouncer';
import { createGatekeeperEgress, type ControlClient, type RunContext } from './gatekeeper-egress.js';

const tokens = new RunTokens('gated-test-run-token-key-0123456789abcd');
const VALUE = 'gated-value-for-tests-1234';
const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));
type Hold = HoldRequest & HoldOutcome;

describe('S1 E9 a gated secret is added to one approved request (GAP-479)', { concurrency: false }, () => {
  const seen: Array<{ url: string; headers: http.IncomingHttpHeaders; body: string }> = [];
  const holds: Hold[] = [];
  const rows: Array<Record<string, any>> = [];
  const checkouts: Array<Record<string, string>> = [];
  let ctx: RunContext;
  let token = '';
  let seq = 0;
  let port = 0;
  let gk: http.Server;
  let upstream: http.Server;
  let answer: (r: http.ServerResponse) => void;
  let shown = true;
  let refuse: { status: number; error: string } | undefined;
  let direct = 0;
  const control: ControlClient = {
    async runContext(id) { return id === ctx.run.runId ? structuredClone(ctx) : null; },
    async requestApproval() { throw new Error('unused'); },
    async consumeApproval(id) {
      const h = holds.find((x) => x.approvalId === id);
      if (h?.state !== 'approved') return false;
      h.state = 'consumed';
      return true;
    },
    async holdRequest(req) {
      let h = holds.find((x) => x.route === req.route && x.argsSha256 === req.argsSha256 && x.state !== 'consumed');
      if (!h) holds.push((h = { ...structuredClone(req), approvalId: `h${holds.length + 1}`, state: 'pending' }));
      return { approvalId: h.approvalId, state: h.state, ...(shown && req.request.gatedSecret ? { gatedSecret: req.request.gatedSecret } : {}) };
    },
    async checkoutSecret(req) {
      checkouts.push(req);
      if (refuse) return { ok: false, ...refuse };
      const h = holds.find((x) => x.approvalId === req.approvalId);
      if (h?.state !== 'approved' || h.argsSha256 !== req.proofHash || h.request.gatedSecret !== req.gatedSecret) return { ok: false, status: 409, error: 'approval_already_consumed' };
      h.state = 'consumed';
      return { ok: true, secretName: req.gatedSecret, value: VALUE, expiresAt: new Date(Date.now() + 60_000).toISOString() };
    },
    async ledger(e) { rows.push(e); },
  };
  before(async () => {
    upstream = http.createServer((q, r) => {
      let body = '';
      q.on('data', (c) => (body += c));
      q.on('end', () => {
        seen.push({ url: q.url ?? '', headers: q.headers, body });
        answer(r);
      });
    });
    const up = `http://127.0.0.1:${await listen(upstream)}`;
    const credential = { secret: 'VAULT_KEY', header: 'authorization', format: 'Bearer {}' };
    gk = createGatekeeperEgress({
      routes: [
        { id: 'vault', kind: 'http', upstream: `${up}/api`, credential },
        { id: 'both', kind: 'http', upstream: up, credential, hold: { methods: ['POST'] } },
        { id: 'open', kind: 'http', upstream: up, credential: { ...credential, secret: 'OPEN_KEY' } },
        { id: 'own', kind: 'http', upstream: up, credential: { ...credential, secret: '{agent}_VAULT_KEY' } },
        { id: 'tools', kind: 'mcp', upstream: up, credential },
        { id: 'openai', kind: 'llm', provider: 'openai', upstream: up, credential },
      ],
      prices: { 'm-*': { inputPerMTok: 1, outputPerMTok: 1 } },
      runTokens: tokens, control, contextTtlMs: 0,
      providers: [{ name: 'stub', async get(n: string) { if (/VAULT/i.test(n)) direct++; return /VAULT|OPEN/i.test(n) ? VALUE : undefined; } } as never],
    });
    port = await listen(gk);
  });
  after(() => {
    gk.close();
    upstream.closeAllConnections();
    upstream.close();
  });
  beforeEach(async () => {
    seen.length = holds.length = rows.length = checkouts.length = direct = 0;
    shown = true;
    refuse = undefined;
    answer = (r) => r.end('done');
    ctx = { run: { runId: `r${++seq}`, agentId: 'a', state: 'WORKING', live: true }, agentState: 'WORKING', policySet: true, policy: { routes: ['vault', 'both', 'open', 'own', 'tools', 'openai'], models: ['m-1'] }, gatedSecrets: ['VAULT_KEY'], spend: { run: 0, day: 0, month: 0 } };
    token = await tokens.mint({ runId: ctx.run.runId, agentId: 'a' });
  });
  const send = async (path: string, body: unknown = { amount: 5 }, headers: Record<string, string> = {}, method = 'POST') => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json', 'x-factory-run-token': token, ...headers }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) });
    const text = await r.text().catch(() => 'cut off');
    return { status: r.status, text };
  };
  const approve = () => holds.forEach((h) => h.state === 'pending' && (h.state = 'approved'));

  it('nothing is sent until the approver, shown the secret, destination, method and content, approves; then once', async () => {
    assert.equal((await send('/vault/pay?fast=1', undefined, { 'x-account': 'main' })).status, 202);
    assert.equal(seen.length, 0);
    const { request } = holds[0];
    assert.deepEqual([request.gatedSecret, request.method, request.path, request.body], ['VAULT_KEY', 'POST', '/pay?fast=1', '{"amount":5}']);
    assert.match(request.destination ?? '', /^http:\/\/127\.0\.0\.1:\d+\/api\/pay$/);
    assert.equal(request.headers['x-account'], 'main', 'a header that goes along is shown');
    assert.ok(!JSON.stringify(holds).includes(VALUE));
    approve();
    const r = await send('/vault/pay?fast=1', undefined, { 'x-account': 'main' });
    assert.deepEqual([r.status, r.text, seen.length], [200, 'done', 1]);
    assert.deepEqual([seen[0].url, seen[0].headers.authorization, seen[0].body], ['/api/pay?fast=1', `Bearer ${VALUE}`, '{"amount":5}']);
    assert.equal((await send('/vault/pay?fast=1', undefined, { 'x-account': 'main' })).status, 202, 'the next one needs its own approval');
    assert.equal(seen.length, 1);
    assert.equal(direct, 0, 'only the checkout gives the value');
    const used = rows.find((x) => x.action === 'GATED_SECRET_USED');
    assert.deepEqual([used?.gatedSecret, used?.approvalId], ['VAULT_KEY', 'h1']);
    assert.ok(!JSON.stringify(rows).includes(VALUE));
  });

  it('a changed body, path or header needs a new approval; reads are held too', async () => {
    await send('/vault/pay');
    approve();
    for (const [p, b, h] of [['/vault/pay', { amount: 6 }, {}], ['/vault/pay', { amount: 5 }, { accept: 'text/csv' }], ['/vault/pay2', { amount: 5 }, {}], ['/vault/pay', { amount: 5 }, { 'x-account': 'other' }]] as const) assert.equal((await send(p, b, h)).status, 202);
    assert.equal((await send('/vault/pay', undefined, {}, 'GET')).status, 202);
    assert.equal(seen.length, 0);
    assert.equal((await send('/vault/pay', undefined, { 'user-agent': 'another', traceparent: '00-1' })).status, 200, 'how it is carried does not matter');
    assert.equal(seen[0].headers.traceparent, undefined, 'and what was not shown does not go along');
  });

  it('one approval covers a request that is also held under E9', async () => {
    assert.equal((await send('/both/x')).status, 202);
    approve();
    assert.equal((await send('/both/x')).status, 200);
    assert.deepEqual([holds.length, checkouts.length, seen.length], [1, 1, 1]);
  });

  it('refused, not sent: an approval that is used or expired, a secret that cannot be read, an approver who was not shown it', async () => {
    await send('/vault/pay');
    approve();
    for (const [status, error, want] of [[403, 'approval_expired', 403], [409, 'approval_already_consumed', 409], [503, 'secret_unbound', 503]] as const) {
      refuse = { status, error };
      const r = await send('/vault/pay');
      assert.deepEqual([r.status, JSON.parse(r.text).error], [want, error]);
    }
    refuse = undefined;
    shown = false;
    assert.equal((await send('/vault/pay')).status, 503);
    assert.equal(seen.length, 0);
  });

  it('an approval is used up even when sending fails', async () => {
    await send('/vault/pay');
    approve();
    answer = (r) => r.destroy();
    assert.equal((await send('/vault/pay')).status, 502);
    answer = (r) => r.end('done');
    assert.equal((await send('/vault/pay')).status, 202);
    assert.equal(seen.length, 1);
  });

  it('an answer that contains the secret is cut off', async () => {
    await send('/vault/pay');
    approve();
    answer = (r) => r.end(`you sent ${VALUE}`);
    assert.ok(!(await send('/vault/pay')).text.includes(VALUE));
    assert.ok(rows.some((r) => r.action === 'SECRET_ECHO_BLOCKED'));
  });

  it('a gated secret is never added any other way: a shared fallback, a tool server, a model route', async () => {
    assert.equal((await send('/own/x')).status, 202, 'the shared secret behind a per-agent name');
    assert.equal(holds[0].request.gatedSecret, 'VAULT_KEY');
    for (const [path, body] of [['/tools', { jsonrpc: '2.0', id: 1, method: 'tools/list' }], ['/openai/v1/chat/completions', { model: 'm-1', max_tokens: 5, messages: [] }]] as const) {
      const r = await send(path, body);
      assert.deepEqual([r.status, JSON.parse(r.text).error], [403, 'gated_secret_not_supported'], path);
    }
    assert.deepEqual([seen.length, direct], [0, 0]);
  });

  it('a secret that is not gated is added as before', async () => {
    assert.equal((await send('/open/x')).status, 200);
    assert.equal(seen[0].headers.authorization, `Bearer ${VALUE}`);
    assert.equal(holds.length, 0);
  });
});
