import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { WORK_KINDS, spendByWork, workOf, workOfCall, type StartedRun } from './work.js';

const NOW = new Date('2026-12-28T12:00:00Z');
const row = (usd: number, over: Record<string, unknown> = {}) => ({ timestamp: '2026-12-10T00:00:00.000Z', agentId: 'ada', type: 'llm', costUsd: usd, inputTokens: 10, outputTokens: 2, ...over });
const none = () => undefined;

describe('what kind of work a run is', () => {
  it('is read from the trigger and the parent on the run record', () => {
    const kinds: Array<[StartedRun | undefined, string]> = [
      [{ trigger: 'conversation' }, 'conversation'],
      [{ trigger: 'manual', requestedBy: { provider: 'discord', id: '1' } }, 'conversation'],
      [{ trigger: 'manual' }, 'other'],
      [{ trigger: 'api' }, 'other'],
      [{ trigger: 'schedule' }, 'schedule'],
      [{ trigger: 'cron' }, 'schedule'],
      [{ trigger: 'schedule', requestedBy: { provider: 'discord', id: '1' } }, 'schedule'],
      [{ trigger: 'subagent', parentRunId: 'p' }, 'helper'],
      [{ trigger: 'schedule', parentRunId: 'p' }, 'helper'],
      [{ trigger: 'agent' }, 'agent'],
      [{ trigger: 'webhook' }, 'event'],
      [{ trigger: 'event:crash' }, 'event'],
      [{ trigger: 'helper-run-ended' }, 'event'],
      [{ trigger: 'smoke' }, 'checks'],
      [{}, 'unknown'],
      [undefined, 'unknown'],
    ];
    for (const [run, kind] of kinds) assert.equal(workOf(run), kind, JSON.stringify(run));
  });

  it('a background claim never changes what a scheduled, helper or check run is', () => {
    assert.equal(workOfCall('conversation', true), 'background');
    assert.equal(workOfCall('conversation', false), 'conversation');
    for (const k of ['schedule', 'helper', 'checks', 'unknown'] as const) assert.equal(workOfCall(k, true), k);
  });
});

describe('model spend by what started the work', () => {
  it('covers every model charge in the month, adds up to the ledger total, and says what is not conversation', () => {
    const rows = [
      row(61.2, { work: 'conversation' }),
      row(19.8, { trigger: 'schedule' }),
      row(9, { trigger: 'schedule', parentRunId: 'p' }),
      row(5, { action: 'BUDGET_NOTE', type: 'action' }), // not a model charge
      row(7, { timestamp: '2026-11-30T23:59:59.999Z', work: 'conversation' }), // another month
      row(0, { work: 'background' }), // a subscription call: counted, costs nothing
    ];
    const r = spendByWork(rows, none, 'current', NOW);
    assert.equal(r.totalUsd, 90);
    assert.equal(r.calls, 4);
    assert.deepEqual([r.byWork.conversation.usd, r.byWork.schedule.usd, r.byWork.helper.usd], [61.2, 19.8, 9]);
    assert.deepEqual([r.byWork.conversation.share, r.byWork.schedule.share, r.byWork.helper.share], [0.68, 0.22, 0.1]);
    assert.equal(r.byWork.background.calls, 1);
    assert.deepEqual(r.notConversation, { usd: 28.8, share: 0.32 });
    assert.equal(spendByWork(rows, none, 'last', NOW).totalUsd, 7);
  });

  it('shows a row whose run is not known as unknown and never drops it', () => {
    const rows = [row(1, { runId: 'gone' }), row(2, {}), row(4, { runId: 'gone', trigger: 'manual' }), row(8, { runId: 'kept', trigger: 'manual' }), row(16, { work: 'made-up' })];
    const r = spendByWork(rows, (id) => (id === 'kept' ? { trigger: 'manual', requestedBy: { provider: 'discord', id: '1' } } : undefined), 'current', NOW);
    assert.equal(r.byWork.unknown.usd, 23, 'a manual start whose run is gone may have been a message or a job');
    assert.equal(r.byWork.conversation.usd, 8);
    assert.equal(r.totalUsd, 31);
    assert.equal(r.notConversation.usd, 23);
  });

  it('an empty month has no share rather than a made-up one', () => {
    const r = spendByWork([], none, 'current', NOW);
    assert.deepEqual([r.totalUsd, r.notConversation.share, r.byWork.conversation.share], [0, null, null]);
  });

  it('the parts add up to the total to the cent on many small charges', () => {
    const rows = Array.from({ length: 5000 }, (_, i) => row(((i * 7919) % 1000) / 1_000_000, { work: WORK_KINDS[i % WORK_KINDS.length] }));
    const r = spendByWork(rows, none, 'current', NOW);
    const ledger = rows.reduce((n, x) => n + x.costUsd, 0);
    const parts = Object.values(r.byWork).reduce((n, p) => n + p.usd, 0);
    assert.equal(r.totalUsd.toFixed(2), ledger.toFixed(2));
    assert.equal(parts.toFixed(2), ledger.toFixed(2));
  });
});
