// Background work (Dale, 2026-12-09): an agent answers at once and keeps working beside its chat. The factory lets a run
// that says it is busy stay open past its idle window (bounded), and lets a console turn take its "on it" and then the
// work's result, a few answers, never an unbounded number. A new message still goes to the run's mailbox, never stops it.
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { BUSY_RUN_MAX_MS, CONSOLE_REPLIES_PER_TURN, createFactoryServer, type FactoryState } from './app.js';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';

const OPERATOR = 'operator-token';

function setup() {
  const rosie = {
    id: 'rosie', name: 'Rosie', role: 'Smart Home', state: 'SLEEPING', provider: 'local', artifact: '', requires: [], ungated: [], gated: [],
    triggers: [], memoryPrefix: 'rosie', warmDownSeconds: 300, dir: '/tmp/rosie', requestedModels: [], approvedModels: [],
  };
  return {
    agents: new Map([['rosie', rosie]]),
    ledger: new MemoryLedger(),
    auth: bearerAuth([{ name: 'operator', token: OPERATOR, roles: ['operator'] }]),
    version: 'test',
    providers: [envProvider({})],
    runtime: noopRuntime(),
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
}

async function listen(state: FactoryState) {
  const server = createFactoryServer(state);
  const port = await new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
  return { port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

async function call(port: number, path: string, token: string, body: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function liveRun(state: FactoryState, port: number) {
  const woke = await call(port, '/api/v1/agents/rosie/conversation', OPERATOR, { input: { content: 'make the report' }, turnId: 'turn-1', replyTo: { channel: 'console' } });
  assert.equal(woke.status, 202);
  const runId = String(woke.body.runId);
  // Ready already: a run's first sign of life starts its idle window (RT6), whatever the heartbeat says.
  state.runs.update(runId, { state: 'WORKING', startedAt: new Date().toISOString(), readyAt: new Date().toISOString() });
  return { runId, token: await state.runTokens.mint({ runId, agentId: 'rosie' }) };
}

describe('background work beside the chat (Dale, 2026-12-09)', () => {
  it('a busy heartbeat keeps the run open (a fresh idle timer); a plain heartbeat does not touch it', async () => {
    const state = setup();
    const srv = await listen(state);
    try {
      const { runId, token } = await liveRun(state, srv.port);
      const before = state.idleTimers!.get('rosie');
      assert.ok(before, 'the run has an idle timer');
      assert.equal((await call(srv.port, `/api/v1/runs/${runId}/heartbeat`, token, {})).status, 200);
      assert.equal(state.idleTimers!.get('rosie'), before, 'a plain heartbeat leaves the idle timer as it was');
      assert.equal((await call(srv.port, `/api/v1/runs/${runId}/heartbeat`, token, { busy: true })).status, 200);
      assert.notEqual(state.idleTimers!.get('rosie'), before, 'a busy heartbeat starts the idle window again');
    } finally {
      await srv.close();
    }
  });

  it('a busy heartbeat stops extending the run once it is older than the cap', async () => {
    const state = setup();
    const srv = await listen(state);
    try {
      const { runId, token } = await liveRun(state, srv.port);
      state.runs.update(runId, { startedAt: new Date(Date.now() - BUSY_RUN_MAX_MS - 1000).toISOString() });
      const before = state.idleTimers!.get('rosie');
      await call(srv.port, `/api/v1/runs/${runId}/heartbeat`, token, { busy: true });
      assert.equal(state.idleTimers!.get('rosie'), before);
    } finally {
      await srv.close();
    }
  });

  it(`a console turn takes up to ${CONSOLE_REPLIES_PER_TURN} answers ("on it", then results), then no more`, async () => {
    const state = setup();
    const srv = await listen(state);
    try {
      const { runId, token } = await liveRun(state, srv.port);
      const turnId = String((state.runs.get(runId)?.input as { turnId?: string } | undefined)?.turnId ?? 'turn-1');
      for (let i = 0; i < CONSOLE_REPLIES_PER_TURN; i++) {
        const r = await call(srv.port, `/api/v1/runs/${runId}/reply`, token, { turnId, content: `answer ${i}` });
        assert.equal(r.status, 200, `answer ${i}`);
      }
      const extra = await call(srv.port, `/api/v1/runs/${runId}/reply`, token, { turnId, content: 'one too many' });
      assert.equal(extra.status, 404);
      assert.deepEqual((state.consoleReplies ?? []).map((r) => r.content), ['answer 0', 'answer 1', 'answer 2', 'answer 3'].slice(0, CONSOLE_REPLIES_PER_TURN));
    } finally {
      await srv.close();
    }
  });
});
