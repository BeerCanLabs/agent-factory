import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { createFactoryServer, type FactoryState } from './app.js';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';

// #318: a parent run token reads only the helper runs it started.
const ADMIN = 'admin-token';

async function call(port: number, path: string, token?: string, method = 'GET', body?: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {}, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

describe('parent reads its helper runs (#318)', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  let state: FactoryState;
  const tokens = new RunTokens('helper-runs-run-token-key-0123456789abcdef');
  const registryDir = mkdtempSync(join(tmpdir(), 'helper-runs-e2e-'));
  const runs: Record<string, { runId: string; token: string }> = {};
  let mine = '';
  let theirs = '';
  let plain = '';

  before(async () => {
    state = {
      registryDir,
      agents: new Map(),
      ledger: new MemoryLedger(),
      auth: bearerAuth([{ name: 'admin', token: ADMIN, roles: ['admin'] }]),
      version: '0.1.0',
      providers: [],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: tokens,
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
    } as unknown as FactoryState;
    for (const id of ['reviewer', 'other']) {
      state.agents.set(id, { id, name: id, state: 'ACTIVE', roles: [], requires: [] } as any);
      const run = state.runs.create({ agentId: id, state: 'WORKING', actor: 'test', trigger: 'api' } as any);
      runs[id] = { runId: run.runId, token: await tokens.mint({ runId: run.runId, agentId: id }) };
    }
    const helper = (parent: string) =>
      state.runs.create({ agentId: 'juror-x', state: 'SUCCEEDED', actor: 'test', trigger: 'api', result: { response: 'keep' }, parentRunId: runs[parent].runId, parentAgentId: parent } as any).runId;
    mine = helper('reviewer');
    theirs = helper('other');
    plain = state.runs.create({ agentId: 'other', state: 'WORKING', actor: 'test', trigger: 'api' } as any).runId;
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
  });
  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(registryDir, { recursive: true, force: true });
  });

  const path = (helperRun: string) => `/api/v1/runs/${runs.reviewer.runId}/subagents/runs/${helperRun}`;

  it('a parent run token reads its own helper run (200, state and result)', async () => {
    const r = await call(port, path(mine), runs.reviewer.token);
    assert.equal(r.status, 200);
    assert.equal(r.body.runId, mine);
    assert.equal(r.body.state, 'SUCCEEDED');
    assert.deepEqual(r.body.result, { response: 'keep' });
    assert.equal(r.body.input, undefined);
  });

  it("another run's helper, a non-helper run and an unknown id are refused alike (403)", async () => {
    for (const id of [theirs, plain, 'no-such-run']) assert.equal((await call(port, path(id), runs.reviewer.token)).status, 403, id);
  });

  it("another run's token, an admin token or no token is refused (401)", async () => {
    assert.equal((await call(port, path(mine), runs.other.token)).status, 401);
    assert.equal((await call(port, path(mine), ADMIN)).status, 401);
    assert.equal((await call(port, path(mine))).status, 401);
  });

  // GAP-544: a run stops a helper it started.
  const start = (parent: string, extra: Record<string, unknown> = {}) =>
    state.runs.create({ agentId: 'juror-y', state: 'WORKING', actor: 'test', trigger: 'subagent', parentRunId: runs[parent].runId, parentAgentId: parent, ...extra } as any).runId;
  const cancelled = (runId: string) => state.ledger.query({}).filter((r) => r.runId === runId && r.action === 'RUN_CANCELLED');

  it('a run cancels its own helper once, and the ledger says who did (GAP-544)', async () => {
    const id = start('reviewer');
    const r = await call(port, `${path(id)}/cancel`, runs.reviewer.token, 'POST');
    assert.equal(r.status, 200);
    assert.equal(r.body.state, 'CANCELLED');
    assert.equal(state.runs.get(id)?.state, 'CANCELLED');
    const again = await Promise.all([1, 2, 3].map(() => call(port, `${path(id)}/cancel`, runs.reviewer.token, 'POST')));
    for (const x of again) assert.deepEqual([x.status, x.body.state], [200, 'CANCELLED']);
    const rows = cancelled(id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actor, `run:reviewer:${runs.reviewer.runId}`);
  });

  it('cancelling a helper that already ended leaves its result as it was', async () => {
    const id = start('reviewer', { state: 'DONE', result: { response: 'keep' } });
    const r = await call(port, `${path(id)}/cancel`, runs.reviewer.token, 'POST');
    assert.deepEqual([r.status, r.body.state], [200, 'DONE']);
    assert.deepEqual(state.runs.get(id)?.result, { response: 'keep' });
    assert.equal(cancelled(id).length, 0);
  });

  it("another run's helper, a run that is no helper, an unknown id and another token are refused, and nothing stops", async () => {
    const other = start('other');
    for (const id of [other, plain, runs.reviewer.runId, 'no-such-run']) {
      const r = await call(port, `${path(id)}/cancel`, runs.reviewer.token, 'POST');
      assert.deepEqual([r.status, r.body.error], [403, 'not_your_helper_run'], id);
    }
    assert.equal(state.runs.get(other)?.state, 'WORKING');
    assert.equal(state.runs.get(plain)?.state, 'WORKING');
    const own = start('reviewer');
    for (const t of [runs.other.token, ADMIN, undefined]) assert.equal((await call(port, `${path(own)}/cancel`, t, 'POST')).status, 401);
    assert.equal(state.runs.get(own)?.state, 'WORKING');
  });

  it('the wake for one ended helper may stop its siblings, and no other run of that agent may', async () => {
    const sibling = start('reviewer');
    const as = async (trigger: string) => {
      const run = state.runs.create({ agentId: 'reviewer', state: 'WORKING', actor: 'test', trigger, input: { event: { parentRunId: runs.reviewer.runId } } } as any);
      const token = await tokens.mint({ runId: run.runId, agentId: 'reviewer' });
      return call(port, `/api/v1/runs/${run.runId}/subagents/runs/${sibling}/cancel`, token, 'POST');
    };
    assert.equal((await as('api')).status, 403);
    assert.equal(state.runs.get(sibling)?.state, 'WORKING');
    assert.equal((await as('helper-run-ended')).status, 200);
    assert.equal(state.runs.get(sibling)?.state, 'CANCELLED');
  });

  it('the run MCP tool cancels the same way', async () => {
    const id = start('reviewer');
    const rpc = (helperRunId: string) =>
      call(port, '/mcp/run', runs.reviewer.token, 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cancel_subagent_run', arguments: { helperRunId } } });
    assert.equal((await rpc(theirs)).body.result.isError, true);
    const r = await rpc(id);
    assert.equal(r.body.result.structuredContent.state, 'CANCELLED');
    assert.equal(state.runs.get(id)?.state, 'CANCELLED');
  });

  it('a message over the turn limit is refused at every entry with 413 and the limit; one at the limit is taken (GAP-543)', async () => {
    const at = 'é'.repeat(200_000); // over 256 KiB as bytes: the body limit follows the character limit
    state.policies.set('reviewer', { routes: [], wakeAgents: ['other'] } as never);
    const entries: Array<[string, string, (m: string) => unknown]> = [
      ['/api/v1/agents/other/conversation', ADMIN, (m) => ({ input: m })],
      ['/api/v1/agents/other/conversation', ADMIN, (m) => ({ message: m })],
      ['/api/v1/agents/other/wake', ADMIN, (m) => ({ input: { message: m } })],
      ['/api/v1/agents/other/runs', ADMIN, (m) => ({ input: { content: m } })],
      [`/api/v1/runs/${runs.reviewer.runId}/wake/other`, runs.reviewer.token, (m) => ({ input: { message: m } })],
    ];
    for (const [route, token, body] of entries) {
      const before = state.runs.list({}).length;
      const over = await call(port, route, token, 'POST', body(`${at}x`));
      assert.deepEqual([over.status, over.body.error, over.body.max, over.body.length], [413, 'message_too_long', 200_000, 200_001], route);
      assert.equal(state.runs.list({}).length, before, route);
      assert.ok((await call(port, route, token, 'POST', body(at))).status < 300, route);
    }
  });
});
