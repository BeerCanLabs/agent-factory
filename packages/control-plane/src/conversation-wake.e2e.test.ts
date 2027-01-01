// GAP-176, TSK-237: a message to an agent with no run wakes it through the one wake path (§6.15); a message to a live
// run goes to its mailbox and starts nothing; a WORKING agent that outlived its run goes back to sleep; and heartbeats are
// judged from this control plane's start, not across the gap a stop-then-start deploy leaves (prod 2026-10-18).
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { createFactoryServer, type FactoryState } from './app.js';
import { consoleDmStoreOf } from './console-dm.js';
import { MemoryRunStore, checkHealth, noopRuntime, reconcileRuns } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore, MemoryDocBackend, PrincipalStore, type PrincipalsDoc } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';

const OPERATOR = 'operator-token';

function setup() {
  const runtime = noopRuntime();
  const rosie = {
    id: 'rosie',
    name: 'Rosie',
    role: 'Smart Home',
    state: 'SLEEPING',
    provider: 'local',
    artifact: '',
    requires: [],
    ungated: [],
    gated: [],
    triggers: [],
    memoryPrefix: 'rosie',
    warmDownSeconds: 300,
    dir: '/tmp/rosie',
    requestedModels: [],
    approvedModels: [],
  };
  const state = {
    agents: new Map([['rosie', rosie]]),
    ledger: new MemoryLedger(),
    auth: bearerAuth([{ name: 'operator', token: OPERATOR, roles: ['operator'] }]),
    version: 'test',
    providers: [envProvider({})],
    runtime,
    runs: new MemoryRunStore(),
    runTokens: new RunTokens(undefined),
    callbacks: { allowInsecure: true, attempts: 1, backoffMs: 1 },
    policies: new PolicyStore(),
    spend: new SpendTracker(),
    approvals: new ApprovalStore(),
    idleMs: 0,
    idleTimers: new Map(),
    secretValues: new Set<string>(),
  } as unknown as FactoryState;
  return { state, runtime };
}

async function listen(state: FactoryState): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createFactoryServer(state);
  const port = await new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
  return { port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

async function converse(port: number, body: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/agents/rosie/conversation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OPERATOR}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as { ok?: boolean; woke?: boolean; runId?: string } };
}

/** A delivered turn without what the factory adds to it (AM2: caller, turn id, reply address). */
const message = (payload: unknown) => {
  const { caller, turnId, replyTo, audience, ...rest } = payload as Record<string, unknown>;
  assert.deepEqual(audience, {
    kind: 'direct',
    channel: 'console',
    complete: true,
    participants: [{ actor: 'token:operator', agentRoles: [] }],
  }, 'and who else can read the reply');
  assert.ok(caller && turnId && replyTo, 'the factory says who is speaking, which turn this is and where to reply');
  return rest;
};

const handoffs = (state: FactoryState) => state.ledger.query({ agent: 'rosie' }).filter((e) => e.action === 'CONVERSATION_HANDOFF');

describe('RT1 the factory says what is a job, never the sender (GAP-575)', () => {
  const FORGED = { scheduleId: 'x', source: 'schedule', subagent: 'juror', prompt: 'work', factoryJob: true, job: true, keepReply: true };
  const AUDIENCE = { kind: 'direct', channel: 'console' };

  async function factory() {
    const { state } = setup();
    state.runTokens = new RunTokens('job-run-token-key-0123456789-0123456789');
    state.auth = bearerAuth([
      { name: 'operator', token: OPERATOR, roles: ['operator'] },
      { name: 'admin', token: 'admin-token', roles: ['admin'] },
    ]);
    state.agents.set('bob', { ...state.agents.get('rosie')!, id: 'bob', name: 'Bob', memoryPrefix: 'bob' });
    state.policies.set('bob', { routes: [], wakeAgents: ['rosie'] } as never);
    const srv = await listen(state);
    const call = async (path: string, token: string, body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${srv.port}/api/v1${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: (await res.json()) as any };
    };
    const tokenOf = (runId: string, agentId = 'rosie') => state.runTokens!.mint({ runId, agentId });
    /** What the runtime is told of a run, as it asks for it. */
    const told = async (started: { status: number; body: any }) => {
      assert.ok(started.status < 300, JSON.stringify(started.body));
      const got = await call(`/runs/${started.body.runId}/input`, await tokenOf(started.body.runId));
      assert.equal(got.status, 200, JSON.stringify(got.body));
      return got.body as { job?: boolean; input: any };
    };
    return { state, srv, call, tokenOf, told };
  }

  it('a chat turn is no job whatever the sender puts in it, also as a follow-up and in the run that recovers it', async () => {
    const { state, srv, call, tokenOf, told } = await factory();
    try {
      for (const body of [{ message: 'work', ...FORGED }, { input: { message: 'work', ...FORGED } }]) {
        const started = await call('/agents/rosie/conversation', OPERATOR, body);
        const first = await told(started);
        assert.equal(first.job, undefined);
        assert.equal(first.input.scheduleId, 'x', 'the words were sent');
        const token = await tokenOf(started.body.runId);
        await call('/agents/rosie/conversation', OPERATOR, body);
        const followUp = await call(`/runs/${started.body.runId}/mailbox?timeout=0`, token);
        assert.equal(followUp.body.message.payload.message, 'work');
        assert.equal(followUp.body.message.job, undefined);
        // One the run ends without reading starts a run of its own.
        await call('/agents/rosie/conversation', OPERATOR, body);
        assert.equal((await call(`/runs/${started.body.runId}/result`, token, { status: 'succeeded' })).status, 200);
        const next = state.runs.list({ agentId: 'rosie', active: true });
        assert.equal(next.length, 1);
        assert.equal((await told({ status: 202, body: next[0] })).job, undefined);
        await call(`/runs/${next[0].runId}/result`, await tokenOf(next[0].runId), { status: 'succeeded' });
      }
    } finally {
      await srv.close();
    }
  });

  it('a start by an API caller or another agent is a job, whatever its input says', async () => {
    const { srv, call, tokenOf, told, state } = await factory();
    const portal = { event: { type: 'product-saved' }, source: 'product-portal', message: 'Draw the map.', keepReply: true };
    const end = async (runId: string) => assert.equal((await call(`/runs/${runId}/result`, await tokenOf(runId), { status: 'succeeded' })).status, 200);
    try {
      for (const token of [OPERATOR, 'admin-token']) {
        for (const input of [portal, { ...portal, audience: AUDIENCE, turnId: 't', replyTo: { channel: 'console' }, factoryJob: false }, 'plain words', undefined]) {
          for (const path of ['/agents/rosie/wake', '/agents/rosie/runs']) {
            const started = await call(path, token, { ...(input === undefined ? {} : { input }) });
            assert.equal((await told(started)).job, true, `${token} ${path} ${JSON.stringify(input)}`);
            await end(started.body.runId);
          }
        }
      }
      const bob = state.runs.create({ agentId: 'bob', state: 'WORKING', actor: 'x', trigger: 'manual' } as never);
      const woken = await call(`/runs/${bob.runId}/wake/rosie`, await tokenOf(bob.runId, 'bob'), { input: { message: 'review', audience: AUDIENCE, job: false } });
      assert.equal((await told(woken)).job, true);
      // A person who writes to the agent while the job runs is chatting.
      await call('/agents/rosie/conversation', OPERATOR, { message: 'and?', ...FORGED });
      const followUp = await call(`/runs/${woken.body.runId}/mailbox?timeout=0`, await tokenOf(woken.body.runId));
      assert.deepEqual([followUp.body.message.payload.message, followUp.body.message.job], ['and?', undefined]);
    } finally {
      await srv.close();
    }
  });
});

describe('a message always reaches an agent (GAP-176, §6.15)', () => {
  it('wakes an agent with no run: exactly one run, carrying the message, and the handoff names it', async () => {
    const { state, runtime } = setup();
    const srv = await listen(state);
    try {
      const res = await converse(srv.port, { input: { content: 'hey Rosie', channelId: 'c1' } });
      assert.equal(res.status, 202);
      assert.equal(res.body.woke, true);
      const runs = state.runs.list({ agentId: 'rosie' });
      assert.equal(runs.length, 1, 'exactly one run');
      assert.equal(runs[0].runId, res.body.runId);
      assert.equal(runs[0].trigger, 'conversation');
      assert.deepEqual(message(runs[0].input), { content: 'hey Rosie', channelId: 'c1' });
      assert.equal(runtime.started.length, 1, 'the container was started once');
      assert.equal(state.mailboxes?.get('rosie')?.messages.length ?? 0, 0, 'nothing parked in the mailbox');
      const rows = handoffs(state);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].runId, res.body.runId, 'the handoff is tied to the run that serves it');
    } finally {
      await srv.close();
    }
  });

  it('delivers to the mailbox of a live run and starts nothing', async () => {
    const { state, runtime } = setup();
    const srv = await listen(state);
    try {
      const first = await converse(srv.port, { input: { content: 'one' } });
      const second = await converse(srv.port, { input: { content: 'two' } });
      assert.equal(second.status, 202);
      assert.equal(second.body.woke, undefined);
      assert.equal(state.runs.list({ agentId: 'rosie' }).length, 1, 'no second run');
      assert.equal(runtime.started.length, 1);
      assert.deepEqual(state.mailboxes?.get('rosie')?.messages.map((m) => message(m.payload)), [{ content: 'two' }]);
      assert.equal(handoffs(state)[1].runId, first.body.runId);
    } finally {
      await srv.close();
    }
  });

  it('a turn is never parked in a webhook or agent-wake run of a shared-runtime agent with no warm-down (it reads no mailbox)', async () => {
    for (const trigger of ['webhook', 'agent'] as const) {
      const { state } = setup();
      Object.assign(state.agents.get('rosie')!, { createdFrom: 'configuration', warmDownSeconds: 0 });
      const live = state.runs.create({ agentId: 'rosie', state: 'WORKING', actor: `${trigger}:rosie`, trigger } as never);
      const srv = await listen(state);
      try {
        const res = await converse(srv.port, { input: { content: 'dispatch the review' } });
        assert.equal(res.status, 202);
        assert.notEqual(res.body.runId, live.runId, `the turn is not parked in the live ${trigger} run`);
        assert.equal(state.mailboxes?.get('rosie')?.messages.length ?? 0, 0, 'nothing parked in a mailbox no one reads');
        const own = state.runs.get(res.body.runId!);
        assert.equal(own?.trigger, 'conversation');
        assert.deepEqual(message(own?.input), { content: 'dispatch the review' }, 'its own run carries the message');
      } finally {
        await srv.close();
      }
    }
  });

  it('a second conversation request while a no-stay-awake run is starting gets its own run and a reply', async () => {
    const { state } = setup();
    Object.assign(state.agents.get('rosie')!, { createdFrom: 'configuration', warmDownSeconds: 0 });
    state.runTokens = new RunTokens('starting-handoff-run-token-key-0123456789');
    const srv = await listen(state);
    const call = async (path: string, token: string, init?: { method?: string; body?: unknown }) => {
      const res = await fetch(`http://127.0.0.1:${srv.port}/api/v1${path}`, {
        method: init?.method ?? 'GET',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
      return { status: res.status, body: (await res.json()) as any };
    };
    try {
      const sleeping = await call('/agents/rosie/conversation', OPERATOR, { method: 'POST', body: { content: 'wake once' } });
      assert.equal(sleeping.status, 202, JSON.stringify(sleeping.body));
      assert.equal(sleeping.body.woke, true);
      assert.equal(state.runs.list({ agentId: 'rosie' }).length, 1, 'a single message to a sleeping agent wakes one run');
      const firstRunId = sleeping.body.runId as string;
      const firstToken = await state.runTokens.mint({ runId: firstRunId, agentId: 'rosie' });
      assert.equal((await call(`/runs/${firstRunId}/result`, firstToken, { method: 'POST', body: { status: 'succeeded', output: { silent: true } } })).status, 200);

      const first = await call('/agents/rosie/conversation-requests', OPERATOR, { method: 'POST', body: { op: 'list' } });
      assert.equal(first.status, 202, JSON.stringify(first.body));
      assert.equal(first.body.woke, true);
      const startingRunId = first.body.runId as string;
      state.runs.update(startingRunId, { state: 'STARTING' });
      assert.equal(state.runs.get(startingRunId)?.state, 'STARTING');

      const second = await call('/agents/rosie/conversation-requests', OPERATOR, { method: 'POST', body: { op: 'turns', conversation: 'owner-check', limit: 5 } });
      assert.equal(second.status, 202, JSON.stringify(second.body));
      assert.equal(second.body.woke, true, 'the later request gets its own run');
      assert.notEqual(second.body.runId, startingRunId);
      assert.equal(state.runs.get(second.body.runId)?.state, 'QUEUED');
      assert.equal(state.runs.get(second.body.runId)?.trigger, 'conversation');
      assert.equal(state.mailboxes?.get('rosie')?.messages.length ?? 0, 0, 'nothing parked in a mailbox the starting run will not read');
      const queuedInput = state.runs.get(second.body.runId)?.input as Record<string, unknown>;
      assert.equal(queuedInput.kind, 'conversation-request');
      assert.equal(queuedInput.factoryKind, 'conversation-request');
      assert.deepEqual(queuedInput.request, { op: 'turns', conversation: 'owner-check', limit: 5 });
      assert.equal(queuedInput.turnId, second.body.turnId);

      const startingToken = await state.runTokens.mint({ runId: startingRunId, agentId: 'rosie' });
      const firstInput = await call(`/runs/${startingRunId}/input`, startingToken);
      assert.equal(firstInput.status, 200, JSON.stringify(firstInput.body));
      assert.equal((await call(`/runs/${startingRunId}/reply`, startingToken, { method: 'POST', body: { turnId: first.body.turnId, content: 'listed' } })).status, 200);
      assert.equal((await call(`/runs/${startingRunId}/result`, startingToken, { method: 'POST', body: { status: 'succeeded', output: { silent: true } } })).status, 200);

      const next = state.runs.get(second.body.runId);
      assert.ok(next && next.state !== 'QUEUED', `the queued request starts after the first run ends, got ${next?.state}`);
      const nextToken = await state.runTokens.mint({ runId: second.body.runId, agentId: 'rosie' });
      const nextInput = await call(`/runs/${second.body.runId}/input`, nextToken);
      assert.equal(nextInput.status, 200, JSON.stringify(nextInput.body));
      assert.equal(nextInput.body.input.turnId, second.body.turnId);
      assert.equal((await call(`/runs/${second.body.runId}/reply`, nextToken, { method: 'POST', body: { turnId: second.body.turnId, content: 'turns for owner-check' } })).status, 200);
      const feed = await call('/agents/rosie/replies?after=0', OPERATOR);
      assert.ok(feed.body.replies.some((r: { turnId: string; content: string }) => r.turnId === second.body.turnId && /turns for owner-check/.test(r.content)), JSON.stringify(feed.body));
    } finally {
      await srv.close();
    }
  });

  it('a conversation request delivered to a run that is ending gets a new run and a reply', async () => {
    const { state } = setup();
    Object.assign(state.agents.get('rosie')!, { createdFrom: 'configuration', warmDownSeconds: 0 });
    state.runTokens = new RunTokens('ending-run-request-token-key-0123456789');
    const srv = await listen(state);
    const call = async (path: string, token: string, init?: { method?: string; body?: unknown }) => {
      const res = await fetch(`http://127.0.0.1:${srv.port}/api/v1${path}`, {
        method: init?.method ?? 'GET',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
      return { status: res.status, body: (await res.json()) as any };
    };
    try {
      const first = await call('/agents/rosie/conversation-requests', OPERATOR, { method: 'POST', body: { op: 'list' } });
      assert.equal(first.status, 202, JSON.stringify(first.body));
      const liveRunId = first.body.runId as string;
      const liveToken = await state.runTokens.mint({ runId: liveRunId, agentId: 'rosie' });
      assert.equal((await call(`/runs/${liveRunId}/input`, liveToken)).status, 200);
      assert.equal(state.runs.get(liveRunId)?.state, 'WORKING', 'the first request is on a live run');
      assert.equal((await call(`/runs/${liveRunId}/reply`, liveToken, { method: 'POST', body: { turnId: first.body.turnId, content: 'listed' } })).status, 200);

      const open = await call('/agents/rosie/conversation-requests', OPERATOR, {
        method: 'POST',
        body: { op: 'turns', conversation: 's_7440c417a8f8', limit: 5 },
      });
      assert.equal(open.status, 202, JSON.stringify(open.body));
      assert.equal(open.body.runId, liveRunId, 'the saved-conversation open is accepted onto the live run');
      assert.equal(state.mailboxes?.get('rosie')?.messages.length, 1, 'the open is parked for that live run');

      assert.equal((await call(`/runs/${liveRunId}/result`, liveToken, { method: 'POST', body: { status: 'succeeded', output: { silent: true } } })).status, 200);
      assert.equal(state.runs.get(liveRunId)?.state, 'DONE');

      const recovered = state.runs.list({ agentId: 'rosie' }).find((r) => r.runId !== liveRunId);
      assert.ok(recovered, 'the accepted open starts a new run instead of being dropped');
      assert.notEqual(recovered.runId, liveRunId);
      assert.equal(recovered.trigger, 'conversation');
      const recoveredInput = recovered.input as Record<string, unknown>;
      assert.equal(recoveredInput.kind, 'conversation-request');
      assert.equal(recoveredInput.factoryKind, 'conversation-request');
      assert.deepEqual(recoveredInput.request, { op: 'turns', conversation: 's_7440c417a8f8', limit: 5 });
      assert.equal(recoveredInput.turnId, open.body.turnId);
      assert.equal(state.mailboxes?.get('rosie')?.messages.length ?? 0, 0, 'the recovered open is the new run input, not left unread');

      const nextToken = await state.runTokens.mint({ runId: recovered.runId, agentId: 'rosie' });
      const nextInput = await call(`/runs/${recovered.runId}/input`, nextToken);
      assert.equal(nextInput.status, 200, JSON.stringify(nextInput.body));
      assert.equal(nextInput.body.input.turnId, open.body.turnId);
      assert.equal((await call(`/runs/${recovered.runId}/reply`, nextToken, { method: 'POST', body: { turnId: open.body.turnId, content: 'turns for s_7440c417a8f8' } })).status, 200);
      const feed = await call('/agents/rosie/replies?after=0', OPERATOR);
      assert.ok(feed.body.replies.some((r: { turnId: string; content: string }) => r.turnId === open.body.turnId && /turns for s_7440c417a8f8/.test(r.content)), JSON.stringify(feed.body));
    } finally {
      await srv.close();
    }
  });

  it('a tool result returned as the run finishes gets a new run and a reply', async () => {
    const { state } = setup();
    Object.assign(state.agents.get('rosie')!, { createdFrom: 'configuration', warmDownSeconds: 0 });
    state.runTokens = new RunTokens('ending-run-tool-result-token-key-01234567');
    const srv = await listen(state);
    const call = async (path: string, token: string, init?: { method?: string; body?: unknown }) => {
      const res = await fetch(`http://127.0.0.1:${srv.port}/api/v1${path}`, {
        method: init?.method ?? 'GET',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
      return { status: res.status, body: (await res.json()) as any };
    };
    try {
      const first = await call('/agents/rosie/conversation', OPERATOR, {
        method: 'POST',
        body: { content: 'What setup steps are still left for this factory? Please just tell me; do not change anything.' },
      });
      assert.equal(first.status, 202, JSON.stringify(first.body));
      const liveRunId = first.body.runId as string;
      const liveToken = await state.runTokens.mint({ runId: liveRunId, agentId: 'rosie' });
      assert.equal((await call(`/runs/${liveRunId}/input`, liveToken)).status, 200);
      assert.equal((await call(`/runs/${liveRunId}/reply`, liveToken, {
        method: 'POST',
        body: { turnId: first.body.turnId, content: JSON.stringify({ type: 'tool_calls', text: 'Let me check the current readiness status now.', calls: [{ id: '1', name: 'get_readiness', arguments: {} }] }) },
      })).status, 200);

      const toolTurn = await call('/agents/rosie/conversation', OPERATOR, {
        method: 'POST',
        body: { toolResults: [{ id: '1', name: 'get_readiness', ok: true, result: { ready: false } }] },
      });
      assert.equal(toolTurn.status, 202, JSON.stringify(toolTurn.body));
      assert.equal(toolTurn.body.runId, liveRunId, 'the tool result is accepted onto the live run');
      const parked = state.mailboxes?.get('rosie')?.messages[0]?.payload as Record<string, unknown>;
      assert.deepEqual(parked.toolResults, [{ id: '1', name: 'get_readiness', ok: true, result: { ready: false } }]);
      assert.equal(parked.turnId, toolTurn.body.turnId);

      assert.equal((await call(`/runs/${liveRunId}/result`, liveToken, { method: 'POST', body: { status: 'succeeded', output: { silent: true } } })).status, 200);

      const recovered = state.runs.list({ agentId: 'rosie' }).find((r) => r.runId !== liveRunId);
      assert.ok(recovered, 'the accepted tool result starts a new run instead of being dropped');
      const recoveredInput = recovered.input as Record<string, unknown>;
      assert.deepEqual(recoveredInput.toolResults, [{ id: '1', name: 'get_readiness', ok: true, result: { ready: false } }]);
      assert.equal(recoveredInput.turnId, toolTurn.body.turnId);

      const nextToken = await state.runTokens.mint({ runId: recovered.runId, agentId: 'rosie' });
      const nextInput = await call(`/runs/${recovered.runId}/input`, nextToken);
      assert.equal(nextInput.status, 200, JSON.stringify(nextInput.body));
      assert.equal(nextInput.body.input.turnId, toolTurn.body.turnId);
      assert.equal((await call(`/runs/${recovered.runId}/reply`, nextToken, { method: 'POST', body: { turnId: toolTurn.body.turnId, content: 'Readiness is not ready yet.' } })).status, 200);
      const feed = await call('/agents/rosie/replies?after=0', OPERATOR);
      assert.ok(feed.body.replies.some((r: { turnId: string; content: string }) => r.turnId === toolTurn.body.turnId && /Readiness is not ready yet/.test(r.content)), JSON.stringify(feed.body));
    } finally {
      await srv.close();
    }
  });

  it('a warm agent still takes a turn in a live webhook run, and so does an agent not created from a configuration', async () => {
    for (const extra of [{ createdFrom: 'configuration', warmDownSeconds: 300 }, { warmDownSeconds: 0 }]) {
      const { state } = setup();
      Object.assign(state.agents.get('rosie')!, extra);
      const live = state.runs.create({ agentId: 'rosie', state: 'WORKING', actor: 'webhook:rosie', trigger: 'webhook' } as never);
      const srv = await listen(state);
      try {
        const res = await converse(srv.port, { input: { content: 'hello' } });
        assert.equal(res.body.runId, live.runId, JSON.stringify(extra));
        assert.equal(state.mailboxes?.get('rosie')?.messages.length, 1);
      } finally {
        await srv.close();
      }
    }
  });

  it('a wake refusal is returned and starts nothing', async () => {
    const { state, runtime } = setup();
    Object.assign(state.agents.get('rosie')!, { requires: ['ROSIE_HA_TOKEN'], ungated: ['ROSIE_HA_TOKEN'] });
    const srv = await listen(state);
    try {
      const res = await converse(srv.port, { input: { content: 'hey' } });
      assert.equal(res.status, 412, 'unbound secrets refuse the wake, as on /wake');
      assert.equal(runtime.started.length, 0);
      assert.equal(handoffs(state).length, 0, 'nothing was handed off');
    } finally {
      await srv.close();
    }
  });
});

describe('agent state and health follow the runs (GAP-176)', () => {
  it('reconcile puts a WORKING agent with no live run back to sleep', async () => {
    const { state } = setup();
    state.agents.get('rosie')!.state = 'WORKING';
    await reconcileRuns(state);
    assert.equal(state.agents.get('rosie')!.state, 'SLEEPING');
  });

  it('reconcile leaves a WORKING agent with a live run alone', async () => {
    const { state } = setup();
    const srv = await listen(state);
    try {
      await converse(srv.port, { input: { content: 'hi' } });
      assert.equal(state.agents.get('rosie')!.state, 'WORKING');
      await reconcileRuns(state);
      assert.equal(state.agents.get('rosie')!.state, 'WORKING');
    } finally {
      await srv.close();
    }
  });

  it('a heartbeat older than this control plane is not lost until a full timeout after it started', async () => {
    const { state } = setup();
    const srv = await listen(state);
    try {
      const res = await converse(srv.port, { input: { content: 'hi' } });
      const t0 = Date.parse('2026-10-18T06:20:19Z');
      // Last heartbeat before the deploy's gap; this control plane started six minutes later.
      state.runs.update(res.body.runId!, { lastHeartbeatAt: '2026-10-18T06:14:07Z' });
      Object.assign(state, { heartbeatTimeoutMs: 90_000, healthSince: t0 });
      await checkHealth(state, t0 + 15_000);
      assert.equal(state.runs.get(res.body.runId!)!.state, 'WORKING', 'not halted on a gap the agent did not cause');
      await checkHealth(state, t0 + 91_000);
      assert.equal(state.runs.get(res.body.runId!)!.state, 'BLOCKED_UNHEALTHY', 'still halted once silent for a full timeout');
    } finally {
      await srv.close();
    }
  });
});

// E5-S1 (#1160, #1131): a message sent from the console conversation tab produces a reply the same tab reads back.
// The fixture agent is the factory's own side of the loop: it wakes, reads its input with its run token, and answers on
// `/runs/:id/reply` with the turn id the factory gave it. The model route is a healthy fixture: the agent's answer is
// what a model call returned, so nothing here depends on a real model or on agent runtime code (AGENTS.md rule 7).
describe('a console conversation turn gets a reply in the conversation tab (E5-S1)', () => {
  async function api(port: number, path: string, init: { method?: string; token: string; body?: unknown }) {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
      method: init.method ?? 'GET',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${init.token}` },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  it('the exact body the console sends wakes the agent, the agent answers, and the tab reads the reply', async () => {
    const { state } = setup();
    state.runTokens = new RunTokens('e5-s1-run-token-key-0123456789abcdef');
    const srv = await listen(state);
    try {
      // What AgentWorkbench sends: factoryApi.converse(agent.id, text) => POST /conversation { content }
      const sent = await api(srv.port, '/agents/rosie/conversation', { method: 'POST', token: OPERATOR, body: { content: 'Hello Rosie, are you there?' } });
      assert.equal(sent.status, 202, JSON.stringify(sent.body));
      assert.equal(sent.body.woke, true);
      assert.ok(sent.body.turnId, 'the console is told which turn to wait for');

      // The fixture agent: read the turn from its run input, then answer it.
      const runToken = await state.runTokens.mint({ runId: sent.body.runId, agentId: 'rosie' });
      const input = await api(srv.port, `/runs/${sent.body.runId}/input`, { token: runToken });
      assert.equal(input.status, 200, JSON.stringify(input.body));
      assert.equal(input.body.input.content, 'Hello Rosie, are you there?');
      assert.equal(input.body.input.turnId, sent.body.turnId);
      assert.deepEqual(input.body.input.replyTo, { channel: 'console' });
      const reply = await api(srv.port, `/runs/${sent.body.runId}/reply`, { method: 'POST', token: runToken, body: { turnId: input.body.input.turnId, content: 'Hi, I am here.' } });
      assert.equal(reply.status, 200, JSON.stringify(reply.body));

      // The conversation tab polls this.
      const feed = await api(srv.port, '/agents/rosie/replies?after=0', { token: OPERATOR });
      assert.equal(feed.status, 200);
      assert.equal(feed.body.replies.length, 1, JSON.stringify(feed.body));
      assert.equal(feed.body.replies[0].turnId, sent.body.turnId);
      assert.match(feed.body.replies[0].content, /Hi, I am here\./);
    } finally {
      await srv.close();
    }
  });
});

describe('the signed-in person reads their own reply whichever way they signed in (E5-S1)', () => {
  // A web console sign-in is a factory session: verifySession gives `oidc:<email>` with emailVerified, which
  // resolveVerifiedPrincipal turns into the principal id when the email belongs to one.
  const SIGN_INS: Array<[string, string, boolean]> = [
    ['principal id', 'user:alice', false],
    ['Cloudflare Access email', 'cloudflare:alice@example.com', false],
    ['verified OIDC (Entra) email', 'oidc:alice@example.com', true],
    ['verified OIDC email with no principal record', 'oidc:stranger@example.com', true],
    ['unverified OIDC email (a bearer token, not a console session)', 'oidc:alice@example.com', false],
  ];
  for (const [label, actor, verified] of SIGN_INS) {
    it(`${label}: ${actor}`, async () => {
      const { state } = setup();
      state.runTokens = new RunTokens('e5-s1-run-token-key-0123456789abcdef');
      const principals = await PrincipalStore.open(new MemoryDocBackend<PrincipalsDoc>());
      await principals.create({ id: 'user:alice', displayName: 'Alice', emails: ['alice@example.com'], by: 'test' });
      (state as unknown as { principals: unknown }).principals = principals;
      state.auth = { name: 'test', async verify(a?: string) { return a === 'Bearer person' ? { ok: true, principal: { actor, roles: ['operator'], ...(verified ? { emailVerified: true } : {}) } } : { ok: false, status: 401, error: 'no' }; } } as never;
      const srv = await listen(state);
      try {
        const get = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${srv.port}/api/v1${path}`, { ...init, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer person' } });
        const sent = await get('/agents/rosie/conversation', { method: 'POST', body: JSON.stringify({ content: 'hi' }) });
        const sentBody = (await sent.json()) as { runId: string; turnId: string };
        assert.equal(sent.status, 202, JSON.stringify(sentBody));
        const runToken = await state.runTokens.mint({ runId: sentBody.runId, agentId: 'rosie' });
        const r = await fetch(`http://127.0.0.1:${srv.port}/api/v1/runs/${sentBody.runId}/reply`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${runToken}` }, body: JSON.stringify({ turnId: sentBody.turnId, content: 'hello back' }) });
        assert.equal(r.status, 200, await r.text());
        const feed = (await (await get('/agents/rosie/replies?after=0')).json()) as { replies: Array<{ content: string }> };
        assert.deepEqual(feed.replies.map((x) => x.content), ['hello back']);
      } finally {
        await srv.close();
      }
    });
  }
});

describe('a follow-up turn to a live run is answered in the tab too (E5-S1)', () => {
  it('the mailbox turn carries the same turn id, and the reply to it reaches the person', async () => {
    const { state } = setup();
    state.runTokens = new RunTokens('e5-s1-run-token-key-0123456789abcdef');
    const srv = await listen(state);
    const call = async (path: string, token: string, init?: { method?: string; body?: unknown }) => {
      const res = await fetch(`http://127.0.0.1:${srv.port}/api/v1${path}`, {
        method: init?.method ?? 'GET',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
      return { status: res.status, body: (await res.json()) as any };
    };
    try {
      const first = await call('/agents/rosie/conversation', OPERATOR, { method: 'POST', body: { content: 'one' } });
      const second = await call('/agents/rosie/conversation', OPERATOR, { method: 'POST', body: { content: 'two' } });
      assert.equal(second.status, 202);
      assert.equal(second.body.runId, first.body.runId, 'handed to the live run');
      assert.ok(second.body.turnId && second.body.turnId !== first.body.turnId);
      const runToken = await state.runTokens.mint({ runId: first.body.runId, agentId: 'rosie' });
      const mail = await call(`/runs/${first.body.runId}/mailbox?timeout=0`, runToken);
      assert.equal(mail.body.message.payload.content, 'two');
      assert.equal(mail.body.message.payload.turnId, second.body.turnId);
      const reply = await call(`/runs/${first.body.runId}/reply`, runToken, { method: 'POST', body: { turnId: mail.body.message.payload.turnId, content: 'answer two' } });
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
      const feed = await call('/agents/rosie/replies?after=0', OPERATOR);
      assert.deepEqual(feed.body.replies.map((r: { content: string }) => r.content), ['answer two']);
    } finally {
      await srv.close();
    }
  });
});

describe('an unverified OIDC bearer reads only its own replies and unread count (E5-S1)', () => {
  async function boot() {
    const { state } = setup();
    state.runTokens = new RunTokens('e5-s1-run-token-key-0123456789abcdef');
    const principals = await PrincipalStore.open(new MemoryDocBackend<PrincipalsDoc>());
    await principals.create({ id: 'user:alice', displayName: 'Alice', emails: ['alice@example.com'], by: 'test' });
    (state as unknown as { principals: unknown }).principals = principals;
    state.auth = {
      name: 'test',
      async verify(a?: string) {
        if (a === 'Bearer verified') return { ok: true, principal: { actor: 'user:alice', roles: ['operator'] } };
        if (a === 'Bearer verified-oidc') return { ok: true, principal: { actor: 'oidc:alice@example.com', roles: ['operator'], emailVerified: true } };
        if (a === 'Bearer unverified') return { ok: true, principal: { actor: 'oidc:alice@example.com', roles: ['operator'] } };
        return { ok: false, status: 401, error: 'no' };
      },
    } as never;
    const srv = await listen(state);
    const call = async (path: string, token: string, body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${srv.port}/api/v1${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: (await res.json()) as any };
    };
    return { state, srv, call };
  }

  it('replies: the unverified bearer sees its own answer, never a verified user\'s, and they never see its', async () => {
    const { state, srv, call } = await boot();
    try {
      const answer = async (token: string, content: string) => {
        const sent = await call('/agents/rosie/conversation', token, { content: 'hi' });
        assert.equal(sent.status, 202, JSON.stringify(sent.body));
        const rt = await state.runTokens.mint({ runId: sent.body.runId, agentId: 'rosie' });
        const r = await call(`/runs/${sent.body.runId}/reply`, rt, { turnId: sent.body.turnId, content });
        assert.equal(r.status, 200, JSON.stringify(r.body));
      };
      await answer('verified', 'for the verified user');
      await answer('verified-oidc', 'for the verified oidc session');
      await answer('unverified', 'for the unverified bearer');
      const contents = async (token: string) => (await call('/agents/rosie/replies?after=0', token)).body.replies.map((r: { content: string }) => r.content);
      assert.deepEqual(await contents('unverified'), ['for the unverified bearer'], 'no verified reply leaks to it');
      assert.ok(!(await contents('verified')).includes('for the unverified bearer'), 'and it is not shown to the verified user');
      assert.ok(!(await contents('verified-oidc')).includes('for the unverified bearer'));
      assert.ok((await contents('verified')).includes('for the verified user'));
    } finally {
      await srv.close();
    }
  });

  it('replies: a verified oidc:<email> record with no principal is not readable by an unverified bearer for that email', async () => {
    const { state, srv, call } = await boot();
    try {
      const store = consoleDmStoreOf(state);
      store.append({ agentId: 'rosie', actor: 'oidc:carol@example.com', runId: 'rc', content: 'for verified carol' });
      state.auth = { name: 'test', async verify(a?: string) {
        if (a === 'Bearer carol-unverified') return { ok: true, principal: { actor: 'oidc:carol@example.com', roles: ['operator'] } };
        if (a === 'Bearer carol-verified') return { ok: true, principal: { actor: 'oidc:carol@example.com', roles: ['operator'], emailVerified: true } };
        return { ok: false, status: 401, error: 'no' };
      } } as never;
      const feed = await call('/agents/rosie/replies?after=0', 'carol-unverified');
      assert.deepEqual(feed.body.replies, [], 'not readable');
      assert.deepEqual((await call('/me/unread', 'carol-unverified')).body, { total: 0, byAgent: {} });
      assert.deepEqual((await call('/me/unread', 'carol-verified')).body, { total: 1, byAgent: { rosie: 1 } }, 'and not marked read by the unverified bearer');
      const own = await call('/agents/rosie/replies?after=0', 'carol-verified');
      assert.deepEqual(own.body.replies.map((r: { content: string }) => r.content), ['for verified carol']);
    } finally {
      await srv.close();
    }
  });

  it('unread: counts its own oidc-unverified DMs and not a verified user\'s', async () => {
    const { state, srv, call } = await boot();
    try {
      const store = consoleDmStoreOf(state);
      store.append({ agentId: 'rosie', actor: 'user:alice', runId: 'r1', content: 'for the verified user' });
      store.append({ agentId: 'rosie', actor: 'user:alice', runId: 'r1b', content: 'second for the verified user' });
      store.append({ agentId: 'rosie', actor: 'oidc:alice@example.com', runId: 'r1c', content: 'for a verified oidc session, no principal' });
      store.append({ agentId: 'rosie', actor: 'oidc-unverified:alice@example.com', runId: 'r2', content: 'for the unverified bearer' });
      const unverified = await call('/me/unread', 'unverified');
      assert.equal(unverified.status, 200);
      assert.deepEqual(unverified.body, { total: 1, byAgent: { rosie: 1 } }, 'only its own oidc-unverified DM, not the three verified ones (two user:alice, one oidc:alice)');
      const verified = await call('/me/unread', 'verified');
      assert.deepEqual(verified.body, { total: 3, byAgent: { rosie: 3 } });
      // Reading marks only that reader's DM read: the verified user's DM is still unread after the unverified bearer reads.
      const feed = await call('/agents/rosie/replies?after=0', 'unverified');
      assert.deepEqual(feed.body.replies.map((r: { content: string }) => r.content), ['for the unverified bearer']);
      assert.deepEqual((await call('/me/unread', 'verified')).body, { total: 3, byAgent: { rosie: 3 } });
      assert.deepEqual((await call('/me/unread', 'verified-oidc')).body, { total: 3, byAgent: { rosie: 3 } }, 'the raw oidc: record is still unread');
      assert.deepEqual((await call('/me/unread', 'unverified')).body, { total: 0, byAgent: {} });
    } finally {
      await srv.close();
    }
  });
});
