import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentRecord, AgentState, TriageIncident } from '../api/types.js';
import { watchdogSummary } from './triage-model.js';

const agent = (id: string, state: AgentState): AgentRecord => ({ id, name: id, version: '1.0.0', state, model: 'm' });
const crash = (agentId: string, n: number): TriageIncident => ({
  id: `inc-${agentId}-${n}`,
  timestamp: '2026-01-01T00:00:00Z',
  agentId,
  severity: 'CRITICAL',
  category: 'CRASH_LOOP',
  message: 'worker exited 1',
});

describe('watchdogSummary (#1332)', () => {
  it('reads Normal only when nothing is quarantined or crash-looping', () => {
    const s = watchdogSummary([agent('a', 'SLEEPING'), agent('b', 'RUNNING')], []);
    assert.equal(s.tone, 'normal');
    assert.equal(s.label, 'Normal (0 quarantined)');
  });

  it('counts a PAUSED (Quarantine) agent and ERROR agents with CRASH_LOOP incidents', () => {
    const agents = [agent('manager', 'PAUSED'), agent('builder-a', 'ERROR'), agent('builder-b', 'ERROR'), agent('ok', 'SLEEPING')];
    const incidents = [1, 2, 3].map((n) => crash('builder-a', n)).concat([4, 5].map((n) => crash('builder-b', n)));
    const s = watchdogSummary(agents, incidents);
    assert.equal(s.tone, 'attention');
    assert.deepEqual(s.quarantined, ['manager']);
    assert.deepEqual(s.crashLooping, ['builder-a', 'builder-b']);
    assert.equal(s.label, '1 quarantined, 2 crash-looping');
  });

  it('counts ISOLATED as quarantined and does not count a quarantined agent twice', () => {
    const s = watchdogSummary([agent('x', 'ISOLATED')], [crash('x', 1)]);
    assert.deepEqual(s.quarantined, ['x']);
    assert.deepEqual(s.crashLooping, []);
    assert.equal(s.label, '1 quarantined');
  });

  it('flags a CRASH_LOOP incident even when the fleet list does not show the agent in ERROR', () => {
    const s = watchdogSummary([agent('y', 'SLEEPING')], [crash('y', 1), { ...crash('z', 1), category: 'OOM' }]);
    assert.deepEqual(s.crashLooping, ['y']);
    assert.equal(s.label, '0 quarantined, 1 crash-looping');
  });
});
