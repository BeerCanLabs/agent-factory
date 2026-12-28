import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryRunStore, noteStartStages, stageSeconds, startStages } from './index.js';

describe('RT4 every start is timed', () => {
  const zero = Date.UTC(2026, 0, 1);
  const t = (s: number) => new Date(zero + s * 1000).toISOString();
  const world = () => {
    const runs = new MemoryRunStore();
    const { runId } = runs.create({ agentId: 'a', state: 'WORKING', actor: 'x', trigger: 'conversation' });
    return { owner: { runs }, runId, stages: () => ({ ...startStages({ runs }, runs.get(runId)!) }) };
  };

  it('RT4 takes stages from any source and in any order, keeps them on the run, and they add up to the total', () => {
    const { owner, runId } = world();
    noteStartStages(owner, runId, { containerStarted: t(28), memoryReady: t(33), workerStarted: t(34) });
    noteStartStages(owner, runId, { launchRequested: t(1), launchAccepted: t(2) });
    noteStartStages(owner, runId, { imagePullStarted: (zero + 10_000) / 1000, imagePulled: new Date(t(25)), containerStarted: t(29) });
    noteStartStages(owner, runId, { firstModelCall: t(36) });
    const spans = stageSeconds(startStages(owner, { ...owner.runs.get(runId)!, createdAt: t(0) }));
    assert.deepEqual(spans.map((s) => s.stage), ['launchRequested', 'launchAccepted', 'imagePullStarted', 'imagePulled', 'containerStarted', 'memoryReady', 'workerStarted', 'firstModelCall']);
    assert.equal(spans.reduce((n, s) => n + s.seconds, 0), 36);
    assert.equal(owner.runs.get(runId)!.stages?.memoryReady, t(33));
    assert.equal(owner.runs.get(runId)!.stages?.containerStarted, t(28), 'the first time stands');
  });

  it('RT4 ignores what is not a stage or a time, and a run it does not know', () => {
    const { owner, runId } = world();
    noteStartStages(owner, runId, { launchRequested: 'soon', other: t(2), memoryReady: null, queued: t(5), resultReceived: t(6) });
    noteStartStages(owner, runId, 'nonsense');
    noteStartStages(owner, 'unknown', { memoryReady: t(1) });
    const run = owner.runs.get(runId)!;
    assert.deepEqual(startStages(owner, run), { queued: run.createdAt });
    assert.equal(run.stages, undefined);
  });
});
