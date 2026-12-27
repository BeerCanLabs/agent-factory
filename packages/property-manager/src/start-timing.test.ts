import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { noteStartStages, stageSeconds, startStages } from './start-timing.js';

describe('RT4 every start is timed', () => {
  const t = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();

  it('RT4 takes stages from any source and in any order, and they add up to the total', () => {
    const owner = {};
    noteStartStages(owner, 'r', { shimStarted: t(30), memoryLoaded: t(33) });
    noteStartStages(owner, 'r', { queued: t(0), accepted: t(2) });
    noteStartStages(owner, 'r', { pullStarted: Date.parse(t(10)) / 1000, pullStopped: new Date(t(25)), containerStarted: t(28) });
    noteStartStages(owner, 'r', { firstModelCall: t(36) });
    const spans = stageSeconds(startStages(owner, 'r'));
    assert.deepEqual(spans.map((s) => s.stage), ['accepted', 'pullStarted', 'pullStopped', 'containerStarted', 'shimStarted', 'memoryLoaded', 'firstModelCall']);
    assert.equal(spans.reduce((n, s) => n + s.seconds, 0), 36);
  });

  it('RT4 keeps the first time given, and ignores what is not a stage or a time', () => {
    const owner = {};
    noteStartStages(owner, 'r', { queued: t(1) });
    noteStartStages(owner, 'r', { queued: t(9), accepted: 'soon', other: t(2), pullStarted: null });
    noteStartStages(owner, 'r', 'nonsense');
    assert.deepEqual(startStages(owner, 'r'), { queued: t(1) });
    assert.deepEqual(startStages(owner, 'unknown'), {});
    assert.deepEqual(startStages({}, 'r'), {});
  });
});
