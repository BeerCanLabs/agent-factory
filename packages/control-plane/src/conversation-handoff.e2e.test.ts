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
import { routeToHolder, ConversationHolders } from './conversation-handoff.js';

// E7-S7 (#1218): hand-off allow-list, holder and routing.
const ADMIN = 'admin-token';
const PERSON = 'token:admin';

async function call(port: number, path: string, method: string, token?: string, body?: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

describe('conversation hand-off (E7-S7)', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  let state: FactoryState;
  const tokens = new RunTokens('handoff-run-token-key-0123456789abcdefgh');
  const registryDir = mkdtempSync(join(tmpdir(), 'handoff-e2e-'));
  const runs: Record<string, { runId: string; token: string }> = {};

  async function mkRun(key: string, agentId: string, extra: Record<string, unknown> = {}) {
    const run = state.runs.create({
      agentId, state: 'WORKING', actor: 'test', trigger: 'api',
      caller: { actor: PERSON, channel: 'console', role: 'agent-owner', verified: true }, ...extra,
    } as any);
    runs[key] = { runId: run.runId, token: await tokens.mint({ runId: run.runId, agentId }) };
  }
  const handoff = (who: string, body: unknown) => call(port, `/api/v1/runs/${runs[who].runId}/handoff`, 'POST', runs[who].token, body);
  const handback = (who: string) => call(port, `/api/v1/runs/${runs[who].runId}/handback`, 'POST', runs[who].token, {});
  const actions = (a: string) => state.ledger.query({}).filter((e: any) => e.action === a);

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
      policies: new PolicyStore(undefined, { routes: [], handoffAgents: ['builder'] }),
      spend: new SpendTracker(),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
    } as unknown as FactoryState;
    for (const id of ['manager', 'builder', 'other']) state.agents.set(id, { id, name: id, state: 'ACTIVE', roles: [], requires: [] } as any);
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
    assert.equal((await call(port, '/api/v1/agents/manager/policy', 'PUT', ADMIN, { routes: [], handoffAgents: ['builder'] })).status, 200);
    await mkRun('manager', 'manager');
    await mkRun('builder', 'builder');
    await mkRun('sched', 'manager', { trigger: 'schedule' });
    await mkRun('helper', 'manager', { parentRunId: runs.manager.runId, parentAgentId: 'manager' });
  });
  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(registryDir, { recursive: true, force: true });
  });

  it('validates handoffAgents in a policy; never in the global policy', async () => {
    assert.equal((await call(port, '/api/v1/agents/manager/policy', 'PUT', ADMIN, { routes: [], handoffAgents: [3] })).status, 400);
    assert.equal((await call(port, '/api/v1/policies/budget', 'PUT', ADMIN, { routes: [], handoffAgents: ['builder'] })).status, 400);
  });

  it('refuses an agent not on the list, a scheduled turn and a helper turn, and ledgers each', async () => {
    assert.equal((await handoff('manager', { to: 'other', summary: 's' })).status, 403);
    assert.equal((await handoff('sched', { to: 'builder', summary: 's' })).status, 403);
    assert.equal((await handoff('helper', { to: 'builder', summary: 's' })).status, 403);
    assert.equal(actions('HANDOFF_REFUSED').length, 3);
    assert.equal((actions('HANDOFF_REFUSED')[0] as any).subject, PERSON);
    assert.equal(actions('HANDOFF').length, 0);
  });

  it('a hand-off routes the next turn to the builder with the summary and page context', async () => {
    const ok = await handoff('manager', { to: 'builder', summary: 'wants a new agent', pageContext: { page: '/agents' } });
    assert.equal(ok.status, 200);
    assert.equal(actions('HANDOFF').length, 1);
    assert.equal((actions('HANDOFF')[0] as any).subject, PERSON);
    assert.equal((actions('HANDOFF')[0] as any).surface, 'console');
    const turn = await call(port, '/api/v1/agents/manager/conversation', 'POST', ADMIN, { content: 'make it' });
    assert.equal(turn.status < 300, true, JSON.stringify(turn.body));
    // The turn lands on the builder's run (its mailbox), carrying the summary and page context; the manager gets nothing.
    const seen = JSON.stringify([state.runs.list({ agentId: 'builder' }), (await call(port, `/api/v1/runs/${runs.builder.runId}/mailbox`, 'GET', runs.builder.token)).body]);
    assert.match(seen, /wants a new agent/);
    assert.match(seen, /\/agents/);
    const managerSeen = JSON.stringify([state.runs.list({ agentId: 'manager' }), state.ledger.query({})]);
    assert.doesNotMatch(managerSeen, /make it/);
  });

  it('a hand-back returns the next turn to the manager', async () => {
    assert.equal((await handback('manager')).status, 409);
    assert.equal((await handback('builder')).status, 200);
    assert.equal(actions('HANDBACK').length, 1);
    assert.equal((actions('HANDBACK')[0] as any).subject, PERSON);
    assert.equal((actions('HANDBACK')[0] as any).surface, 'console');
    const holders = (state as any).conversationHolders as ConversationHolders;
    assert.equal(holders.get(PERSON, 'console'), undefined);
    assert.equal(routeToHolder(state, 'manager', PERSON, 'console', { text: 'x' }).agentId, 'manager');
  });

  it('a restart falls back to the manager (holders are not persisted)', async () => {
    assert.equal((await handoff('manager', { to: 'builder', summary: 'again' })).status, 200);
    assert.equal(routeToHolder(state, 'manager', PERSON, 'console', { text: 'x' }).agentId, 'builder');
    (state as any).conversationHolders = new ConversationHolders();
    assert.equal(routeToHolder(state, 'manager', PERSON, 'console', { text: 'x' }).agentId, 'manager');
  });

  it('a reply from the holder to a routed turn reaches the console', async () => {
    assert.equal((await handoff('manager', { to: 'builder', summary: 'again' })).status, 200);
    const turn = await call(port, '/api/v1/agents/manager/conversation', 'POST', ADMIN, { content: 'next' });
    assert.equal(turn.status < 300, true, JSON.stringify(turn.body));
    const rep = await call(port, `/api/v1/runs/${runs.builder.runId}/reply`, 'POST', runs.builder.token, { turnId: turn.body.turnId, content: 'done' });
    assert.equal(rep.status < 300, true, JSON.stringify(rep.body));
    const front = await call(port, `/api/v1/runs/${runs.manager.runId}/reply`, 'POST', runs.manager.token, { turnId: turn.body.turnId, content: 'x' });
    assert.equal(front.status, 404);
    const managerFeed = await call(port, '/api/v1/agents/manager/replies?after=0', 'GET', ADMIN);
    assert.equal(managerFeed.status, 200, JSON.stringify(managerFeed.body));
    const handed = managerFeed.body.replies.find((r: { turnId: string; content: string }) => r.turnId === turn.body.turnId && r.content === 'done');
    assert.ok(handed, JSON.stringify(managerFeed.body));
    assert.equal(handed.agentId, 'builder');
    assert.equal(handed.frontDoorAgentId, 'manager');
    assert.deepEqual(managerFeed.body.handoff, {
      holder: 'builder',
      frontDoor: 'manager',
      handedAt: managerFeed.body.handoff.handedAt,
      summary: 'again',
    });
    assert.equal(typeof managerFeed.body.handoff.handedAt, 'string');
    const holderFeed = await call(port, '/api/v1/agents/builder/replies?after=0', 'GET', ADMIN);
    assert.ok(holderFeed.body.replies.some((r: { turnId: string; content: string }) => r.turnId === turn.body.turnId && r.content === 'done'), JSON.stringify(holderFeed.body));
    assert.equal(holderFeed.body.handoff, null, 'the holder page is not the front door');
  });

  it('a hold is dropped when the holder leaves the allow-list', async () => {
    assert.equal(routeToHolder(state, 'manager', PERSON, 'console', { text: 'x' }).agentId, 'builder');
    assert.equal((await call(port, '/api/v1/agents/manager/policy', 'PUT', ADMIN, { routes: [], handoffAgents: [] })).status, 200);
    assert.equal(routeToHolder(state, 'manager', PERSON, 'console', { text: 'x' }).agentId, 'manager');
    assert.equal(((state as any).conversationHolders as ConversationHolders).get(PERSON, 'console'), undefined);
    assert.equal((await call(port, '/api/v1/agents/manager/policy', 'PUT', ADMIN, { routes: [], handoffAgents: ['builder'] })).status, 200);
  });

  it('a chained hand-off is checked against the granting holder allow-list', async () => {
    const holders = (state as any).conversationHolders as ConversationHolders;
    holders.set(PERSON, 'console', { from: 'manager', grantedBy: 'builder', holder: 'other', summary: 's', at: new Date().toISOString() });
    assert.equal((await call(port, '/api/v1/agents/builder/policy', 'PUT', ADMIN, { routes: [], handoffAgents: ['other'] })).status, 200);
    assert.equal(routeToHolder(state, 'manager', PERSON, 'console', { text: 'x' }).agentId, 'other');
    assert.equal((await call(port, '/api/v1/agents/builder/policy', 'PUT', ADMIN, { routes: [], handoffAgents: [] })).status, 200);
    assert.equal(routeToHolder(state, 'manager', PERSON, 'console', { text: 'x' }).agentId, 'manager');
  });

  it('ledgers validation refusals', async () => {
    const before = actions('HANDOFF_REFUSED').length;
    assert.equal((await handoff('manager', { to: 'builder', summary: '' })).status, 400);
    assert.equal((await handoff('manager', { to: 'builder', summary: 'x'.repeat(9000) })).status, 400);
    assert.equal(actions('HANDOFF_REFUSED').length, before + 2);
  });

  it('a hold is per person and surface', () => {
    const h = new ConversationHolders();
    h.set('a', 'console', { from: 'manager', holder: 'builder', summary: 's', at: 'now' });
    assert.equal(h.get('a', 'discord'), undefined);
    assert.equal(h.get('b', 'console'), undefined);
  });

  it('a direct reply carries the speaking agent and no front door', async () => {
    const holders = (state as any).conversationHolders as ConversationHolders;
    holders.clear(PERSON, 'console');
    const turn = await call(port, '/api/v1/agents/manager/conversation', 'POST', ADMIN, { content: 'hello' });
    assert.equal(turn.status < 300, true, JSON.stringify(turn.body));
    const posted = await call(port, `/api/v1/runs/${runs.manager.runId}/reply`, 'POST', runs.manager.token, { turnId: turn.body.turnId, content: 'hi from manager' });
    assert.equal(posted.status < 300, true, JSON.stringify(posted.body));
    const feed = await call(port, '/api/v1/agents/manager/replies?after=0', 'GET', ADMIN);
    const got = feed.body.replies.find((r: { turnId: string }) => r.turnId === turn.body.turnId);
    assert.ok(got, JSON.stringify(feed.body));
    assert.equal(got.agentId, 'manager');
    assert.equal(got.frontDoorAgentId, undefined);
    assert.equal(feed.body.handoff, null);
  });

  it('POST /agents/:id/handback returns the conversation to the front door', async () => {
    assert.equal((await handoff('manager', { to: 'builder', summary: 'need a builder' })).status, 200);
    const held = await call(port, '/api/v1/agents/manager/replies?after=0', 'GET', ADMIN);
    assert.equal(held.body.handoff?.holder, 'builder');
    const back = await call(port, '/api/v1/agents/manager/handback', 'POST', ADMIN, {});
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.deepEqual(back.body, { ok: true, returnedTo: 'manager', cleared: true });
    assert.equal(routeToHolder(state, 'manager', PERSON, 'console', { text: 'x' }).agentId, 'manager');
    const after = await call(port, '/api/v1/agents/manager/replies?after=0', 'GET', ADMIN);
    assert.equal(after.body.handoff, null);
    const again = await call(port, '/api/v1/agents/manager/handback', 'POST', ADMIN, {});
    assert.deepEqual(again.body, { ok: true, returnedTo: 'manager', cleared: false });
    assert.equal((await call(port, '/api/v1/agents/nope/handback', 'POST', ADMIN, {})).status, 404);
  });

  it('resetting the holder clears holds pointing at it', async () => {
    assert.equal((await handoff('manager', { to: 'builder', summary: 'reset me' })).status, 200);
    assert.equal(routeToHolder(state, 'manager', PERSON, 'console', { text: 'x' }).agentId, 'builder');
    state.agents.get('builder')!.state = 'SLEEPING';
    const reset = await call(port, '/api/v1/agents/builder/reset', 'POST', ADMIN, {});
    assert.equal(reset.status, 200, JSON.stringify(reset.body));
    assert.equal(((state as any).conversationHolders as ConversationHolders).get(PERSON, 'console'), undefined);
    assert.equal(routeToHolder(state, 'manager', PERSON, 'console', { text: 'x' }).agentId, 'manager');
    const feed = await call(port, '/api/v1/agents/manager/replies?after=0', 'GET', ADMIN);
    assert.equal(feed.body.handoff, null);
  });

  it('resetting the front door does not clear a hold whose holder is someone else', async () => {
    assert.equal((await handoff('manager', { to: 'builder', summary: 'keep holding' })).status, 200);
    state.agents.get('manager')!.state = 'SLEEPING';
    assert.equal((await call(port, '/api/v1/agents/manager/reset', 'POST', ADMIN, {})).status, 200);
    assert.equal(routeToHolder(state, 'manager', PERSON, 'console', { text: 'x' }).agentId, 'builder');
    assert.equal((await call(port, '/api/v1/agents/manager/handback', 'POST', ADMIN, {})).body.cleared, true);
  });

  it('an idle hold expires and the next replies poll reports no hand-off', async () => {
    const holders = (state as any).conversationHolders as ConversationHolders;
    const stale = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    holders.set(PERSON, 'console', { from: 'manager', grantedBy: 'manager', holder: 'builder', summary: 'abandoned', at: stale, lastActivityAt: stale });
    assert.equal(routeToHolder(state, 'manager', PERSON, 'console', { text: 'x' }).agentId, 'manager');
    const feed = await call(port, '/api/v1/agents/manager/replies?after=0', 'GET', ADMIN);
    assert.equal(feed.body.handoff, null);
  });
});
