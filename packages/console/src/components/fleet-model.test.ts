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
