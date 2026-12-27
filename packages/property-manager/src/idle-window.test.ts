import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentRecord } from '@beercanlabs/factory-registrar';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { MemoryRunStore, markRunReady, scheduleTimeout, type PropertyManagerState } from './index.js';

describe('RT6 the idle window starts when the agent is ready', () => {
  beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'] }));
  afterEach(() => mock.timers.reset());

  function warm(warmDownSeconds: number, idleMs = 0) {
    const runs = new MemoryRunStore();
    const agent = { id: 'a', state: 'WORKING', warmDownSeconds, ephemeral: true } as unknown as AgentRecord;
    const state = {
      runs, agents: new Map([['a', agent]]), idleTimers: new Map(), idleMs, ledger: new MemoryLedger(),
      runtime: { running: () => false, stop: async () => 0 }, policies: { has: () => false },
    } as unknown as PropertyManagerState;
    const run = runs.create({ agentId: 'a', state: 'WORKING', actor: 'x', trigger: 'conversation', startedAt: new Date().toISOString() });
    scheduleTimeout(state, run);
    return { state, now: () => runs.get(run.runId)!.state, id: run.runId };
  }

  it('RT6 a cold start longer than the window does not end the run, and the whole window follows readiness', async () => {
    const w = warm(60);
    mock.timers.tick(100_000);
    assert.equal(w.now(), 'WORKING');
    await markRunReady(w.state, w.id);
    mock.timers.tick(65_000);
    assert.equal(w.now(), 'WORKING');
    mock.timers.tick(2_000);
    assert.equal(w.now(), 'TIMED_OUT');
  });

  it('RT6 a container that never becomes ready is still ended', () => {
    const w = warm(60);
    mock.timers.tick(5 * 60_000 + 1);
    assert.equal(w.now(), 'TIMED_OUT');
  });

  it('RT6 the operator\'s cap still ends a run, ready or not', async () => {
    const w = warm(60, 90_000);
    mock.timers.tick(80_000);
    await markRunReady(w.state, w.id);
    mock.timers.tick(20_000);
    assert.equal(w.now(), 'TIMED_OUT');
    const never = warm(60, 90_000);
    mock.timers.tick(91_000);
    assert.equal(never.now(), 'TIMED_OUT');
  });
});
