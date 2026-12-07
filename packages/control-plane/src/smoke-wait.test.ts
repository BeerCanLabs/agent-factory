import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryRunStore } from '@beercanlabs/factory-property-manager';
import { waitForRun } from './smoke.js';
import type { FactoryState } from './app.js';

// #759: the activation check's timeout counts from when the run starts, not from when it was queued.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function stateWith(state: 'QUEUED' | 'WORKING') {
  const runs = new MemoryRunStore();
  const run = runs.create({ agentId: 'busy', state, actor: 'factory:smoke', trigger: 'smoke' });
  return { fs: { runs } as unknown as FactoryState, runs, runId: run.runId };
}

describe('activation check wait (#759)', () => {
  it('does not time out while queued; the clock starts when the run starts', async () => {
    const { fs, runs, runId } = stateWith('QUEUED');
    const waiting = waitForRun(fs, runId, 300, 5_000);
    await sleep(500); // longer than the execution timeout, still queued
    runs.update(runId, { state: 'WORKING' });
    await sleep(100);
    runs.update(runId, { state: 'DONE' });
    const done = await waiting;
    assert.equal(done.state, 'DONE');
  });

  it('times out an execution that starts and never finishes', async () => {
    const { fs, runId } = stateWith('WORKING');
    await assert.rejects(waitForRun(fs, runId, 150, 5_000), /timed out after 150ms/);
  });

  it('cancels a run that never leaves the queue and says it never started', async () => {
    const { fs, runs, runId } = stateWith('QUEUED');
    await assert.rejects(waitForRun(fs, runId, 150, 200), /never started: still queued/);
    assert.equal(runs.get(runId)?.state, 'CANCELLED', 'a stale check cannot run later');
  });
});
