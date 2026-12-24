import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentRecord, AgentState, TriageIncident } from '../api/types.js';
import { CRASH_LOOP_THRESHOLD, CRASH_LOOP_WINDOW_MS, loadTriage, watchdogSummary } from './triage-model.js';

const NOW = Date.parse('2026-06-01T12:00:00Z');
const agent = (id: string, state: AgentState, extra: Partial<AgentRecord> = {}): AgentRecord => ({ id, name: id, version: '1.0.0', state, model: 'm', ...extra });
const crash = (agentId: string, n: number, ageMs = 60_000): TriageIncident => ({
  id: `inc-${agentId}-${n}`,
  timestamp: new Date(NOW - ageMs).toISOString(),
  agentId,
  severity: 'CRITICAL',
  category: 'CRASH_LOOP',
  message: 'worker exited 1',
});
const at = { now: NOW };

describe('watchdogSummary (#1332)', () => {
  it('reads Normal only when nothing is quarantined, crash-looping or in error', () => {
    const s = watchdogSummary([agent('a', 'SLEEPING'), agent('b', 'RUNNING')], [], at);
    assert.equal(s.tone, 'normal');
    assert.equal(s.label, 'Normal (0 stopped for crashing)');
  });

  it('counts a watchdog-paused agent and ERROR agents with recent CRASH_LOOP incidents', () => {
    const agents = [agent('manager', 'PAUSED', { pausedBy: 'watchdog' }), agent('builder-a', 'ERROR'), agent('builder-b', 'ERROR'), agent('ok', 'SLEEPING')];
    const incidents = [1, 2, 3].map((n) => crash('builder-a', n)).concat([4, 5].map((n) => crash('builder-b', n)));
    const s = watchdogSummary(agents, incidents, at);
    assert.equal(s.tone, 'attention');
    assert.deepEqual(s.quarantined, ['manager']);
    assert.deepEqual(s.crashLooping, ['builder-a'], 'three failures in the window make a loop');
    assert.deepEqual(s.inError, ['builder-b'], 'two failures do not, but the agent is still in ERROR');
    assert.equal(s.label, '1 stopped for crashing, 1 crash-looping, 1 in error');
  });

  it('an operator pause is not a quarantine: it is shown apart and does not raise the card', () => {
    const s = watchdogSummary([agent('held', 'PAUSED', { pausedBy: 'operator' }), agent('old', 'PAUSED')], [crash('held', 1)], at);
    assert.deepEqual(s.quarantined, []);
    assert.deepEqual(s.operatorPaused, ['held', 'old'], 'an older factory that does not say who paused is not counted as the watchdog');
    assert.deepEqual(s.crashLooping, []);
    assert.equal(s.tone, 'normal');
    assert.equal(s.label, 'Normal (0 stopped for crashing, 2 paused by an operator)');
  });

  it('counts ISOLATED by the watchdog as quarantined, once', () => {
    const s = watchdogSummary([agent('x', 'ISOLATED', { pausedBy: 'watchdog' })], [crash('x', 1)], at);
    assert.deepEqual(s.quarantined, ['x']);
    assert.deepEqual(s.crashLooping, []);
    assert.equal(s.label, '1 stopped for crashing');
  });

  it('only CRASH_LOOP incidents inside the 10-minute window count; an ERROR agent without a loop is "in error"', () => {
    const old = [1, 2, 3].map((n) => crash('y', n, CRASH_LOOP_WINDOW_MS + 1));
    const s = watchdogSummary([agent('y', 'SLEEPING'), agent('e', 'ERROR')], [...old, crash('e', 9, CRASH_LOOP_WINDOW_MS * 3)], at);
    assert.deepEqual(s.crashLooping, []);
    assert.deepEqual(s.recentFailures, []);
    assert.deepEqual(s.inError, ['e']);
    assert.equal(s.label, '0 stopped for crashing, 1 in error');
    const fresh = watchdogSummary([agent('y', 'SLEEPING')], [1, 2, 3].map((n) => crash('y', n, 5_000)).concat([{ ...crash('z', 1), category: 'OOM' }]), at);
    assert.deepEqual(fresh.crashLooping, ['y']);
  });

  it('fewer failures than the threshold are "recent failures", not a crash loop', () => {
    assert.equal(CRASH_LOOP_THRESHOLD, 3);
    const s = watchdogSummary([agent('one', 'SLEEPING'), agent('two', 'SLEEPING')], [crash('one', 1), crash('two', 1), crash('two', 2)], at);
    assert.deepEqual(s.crashLooping, []);
    assert.deepEqual(s.recentFailures, ['one', 'two']);
    assert.equal(s.tone, 'normal');
    assert.equal(s.label, 'Normal (0 stopped for crashing, 2 with recent failures)');
    const err = watchdogSummary([agent('e', 'ERROR')], [crash('e', 1)], at);
    assert.deepEqual(err.inError, ['e'], 'an ERROR agent with one failure is in error, not counted twice');
    assert.deepEqual(err.recentFailures, []);
  });

  it('a failed load reads Unknown, never Normal', () => {
    const s = watchdogSummary([], [], { ...at, loadFailed: true });
    assert.equal(s.tone, 'unknown');
    assert.equal(s.label, 'Unknown: could not load');
  });
});

describe('loadTriage (#1332)', () => {
  const ok = { getTriageIncidents: async () => [crash('a', 1)], listAgents: async () => [agent('a', 'ERROR')] };
  const boom = async (): Promise<never> => {
    throw new Error('503');
  };
  it('returns both reads when they succeed', async () => {
    const d = await loadTriage(ok);
    assert.equal(d.loadFailed, false);
    assert.equal(d.incidents.length, 1);
    assert.equal(d.agents.length, 1);
  });
  it('a failed fleet read or a failed incident read is a failed load, and the card says Unknown', async () => {
    for (const api of [{ ...ok, listAgents: boom }, { ...ok, getTriageIncidents: boom }]) {
      const d = await loadTriage(api);
      assert.equal(d.loadFailed, true);
      assert.equal(watchdogSummary(d.agents, d.incidents, { now: NOW, loadFailed: d.loadFailed }).label, 'Unknown: could not load');
    }
  });
});
