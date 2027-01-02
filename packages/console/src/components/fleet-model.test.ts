import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentRecord } from '../api/types.js';
import {
  EXHAUSTED_HEADROOM_LABEL,
  FACTORY_SYSTEM_SERVICES,
  PLACEMENT_STATE_LABELS,
  headroomExhausted,
  isFixtureAgent,
  isOutOfBudget,
  outOfBudgetDetail,
  rowSpend,
  visibleAgents,
} from './fleet-model.js';

const agent = (id: string, fixture?: boolean): AgentRecord => ({ id, name: id, version: '1.0.0', state: 'SLEEPING', model: 'm', ...(fixture === undefined ? {} : { fixture }) });

describe('visibleAgents', () => {
  const all = [agent('donna'), agent('echo-agent', true), agent('llm-summarizer', true), agent('nova', false)];
  it('hides fixtures by default and keeps everything else in order', () => {
    assert.deepEqual(visibleAgents(all, false).map((a) => a.id), ['donna', 'nova']);
  });
  it('shows fixtures when asked', () => {
    assert.deepEqual(visibleAgents(all, true).map((a) => a.id), ['donna', 'echo-agent', 'llm-summarizer', 'nova']);
  });
  it('treats only an explicit true as a fixture', () => {
    assert.equal(isFixtureAgent({}), false);
    assert.equal(isFixtureAgent({ fixture: true }), true);
  });
});

describe('factory services', () => {
  it('lists the two former built-in rows as services, not agents', () => {
    assert.deepEqual(FACTORY_SYSTEM_SERVICES.map((s) => s.id), ['gatekeeper-ingress', 'keymaster']);
  });
});

describe('out of budget (computed standing)', () => {
  const flow: AgentRecord = {
    ...agent('flow'),
    state: 'ERROR',
    budget: { standing: 'exhausted', window: 'perMonth', spentUsd: 30.41, limitUsd: 30 },
    placement: { state: 'out_of_budget', building: 'treasury', presence: 'roaming', indicator: '$!' },
  };
  it('the factory standing or the out_of_budget placement makes an agent out of budget, whatever its stored state', () => {
    assert.equal(isOutOfBudget(flow), true);
    assert.equal(isOutOfBudget({ budget: flow.budget }), true);
    assert.equal(isOutOfBudget({ placement: flow.placement }), true);
    assert.equal(isOutOfBudget({ budget: { standing: 'ok', window: null, spentUsd: 1, limitUsd: 30 } }), false);
    assert.equal(isOutOfBudget({}), false, 'an older factory that sends no standing');
  });
  it('the banner names the used-up window with its spend and cap', () => {
    assert.equal(outOfBudgetDetail(flow), 'It has spent $30.41 of its $30.00 monthly budget. New wakes and messages are refused until the budget is raised.');
    assert.equal(outOfBudgetDetail({ budget: { standing: 'exhausted', window: 'blocked', spentUsd: 5, limitUsd: 30 } }), 'Its current run was stopped for budget. New wakes and messages are refused until the budget is raised.');
    assert.equal(outOfBudgetDetail(agent('ok')), undefined);
  });
  it('a row shows month-to-date spend when a monthly cap is set, else the past 24 hours', () => {
    assert.deepEqual(rowSpend({ currentSpendUsd: 0, currentSpendMonthlyUsd: 30.41, spendLimitMonthlyUsd: 30 }), { usd: 30.41, period: 'month to date' });
    assert.deepEqual(rowSpend({ currentSpendUsd: 2, currentSpendMonthlyUsd: 9 }), { usd: 2, period: 'past 24h' });
  });
  it('FinOps headroom is exhausted when the standing says so or the period spend reached its limit', () => {
    assert.equal(headroomExhausted(flow, 30, 30.41), true);
    assert.equal(headroomExhausted({}, 30, 30), true);
    assert.equal(headroomExhausted({}, 30, 12), false);
    assert.equal(headroomExhausted({}, 0, 12), false, 'no limit set is not exhausted');
    assert.equal(EXHAUSTED_HEADROOM_LABEL, 'exhausted, wakes refused');
  });
  it('every placement state has plain words', () => {
    assert.deepEqual(Object.keys(PLACEMENT_STATE_LABELS).sort(), ['hold', 'idle', 'out_of_budget', 'sleeping', 'unhealthy', 'working']);
  });
});

describe('GAP-456 (d17 r5 d1): the Agents summary and state chips read agentState(), the same as the rows', async () => {
  const { fleetSummaryCounts, isDeployed, matchesStateFilter } = await import('./fleet-model.js');
  const a = (state: AgentRecord['state'], extra: Partial<AgentRecord> = {}): AgentRecord => ({ id: state, name: state, version: '1', state, model: 'm', ...extra });

  it('counts the factory WORKING as Working now, and SLEEPING as Ready, idle', () => {
    // Round 4: a row said "Working" (the factory reports WORKING) while the card counted only RUNNING: "Working now 0".
    assert.deepEqual(fleetSummaryCounts([a('WORKING'), a('RUNNING'), a('SLEEPING'), a('PAUSED'), a('PENDING_DEPLOY')]), { working: 2, readyIdle: 1 });
  });

  it('an out-of-budget working agent is counted as the row shows it, not as Working', () => {
    assert.deepEqual(fleetSummaryCounts([a('WORKING', { budget: { standing: 'exhausted' } as AgentRecord['budget'] })]), { working: 0, readyIdle: 0 });
  });

  it('the Working chip keeps WORKING rows, the Paused for safety chip only ISOLATED', () => {
    assert.equal(matchesStateFilter(a('WORKING'), 'RUNNING'), true);
    assert.equal(matchesStateFilter(a('SLEEPING'), 'RUNNING'), false);
    assert.equal(matchesStateFilter(a('ISOLATED'), 'ISOLATED'), true);
    assert.equal(matchesStateFilter(a('PAUSED'), 'ISOLATED'), false);
    assert.equal(matchesStateFilter(a('PAUSED'), 'ALL'), true);
  });

  it('deployed means the factory has started it and not retired it', () => {
    for (const s of ['DRAFT', 'PENDING_BUDGET', 'PENDING_DEPLOY', 'DEPLOYING', 'RETIRED_PENDING_PURGE', 'PURGED']) assert.equal(isDeployed(s), false, s);
    for (const s of ['SLEEPING', 'WORKING', 'RUNNING', 'ERROR', 'PAUSED', 'ISOLATED', 'BLOCKED_FOR_HUMAN']) assert.equal(isDeployed(s), true, s);
  });
});
