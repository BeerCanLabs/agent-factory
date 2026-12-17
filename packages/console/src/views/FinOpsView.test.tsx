// FinOps headroom: an agent that is out of budget shows red headroom labelled "exhausted, wakes refused".
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentRecord } from '../api/types.js';
import { FinOpsView } from './FinOpsView.js';

const agent = (over: Partial<AgentRecord>): AgentRecord => ({ id: 'a', name: 'A', version: '1.0.0', state: 'SLEEPING', model: 'm', ...over });

const headroomCell = (html: string, id: string) => html.match(new RegExp(`data-headroom="${id}"[\\s\\S]*?</td>`))?.[0] ?? '';

describe('FinOps headroom', () => {
  it('an exhausted agent shows $0.00 headroom in red, labelled exhausted, wakes refused', () => {
    const flow = agent({
      id: 'flow',
      name: 'Flow',
      state: 'ERROR',
      spendLimitMonthlyUsd: 30,
      currentSpendMonthlyUsd: 30.41,
      budget: { standing: 'exhausted', window: 'perMonth', spentUsd: 30.41, limitUsd: 30 },
    });
    const cell = headroomCell(renderToStaticMarkup(<FinOpsView agents={[flow]} onRefresh={() => {}} />), 'flow');
    assert.match(cell, /\$0\.00/);
    assert.match(cell, /text-red-600/);
    assert.match(cell, /exhausted, wakes refused/);
  });
  it('an agent with headroom left stays green and says remaining', () => {
    const ok = agent({ id: 'ok', spendLimitMonthlyUsd: 30, currentSpendMonthlyUsd: 10, budget: { standing: 'ok', window: null, spentUsd: 10, limitUsd: 30 } });
    const cell = headroomCell(renderToStaticMarkup(<FinOpsView agents={[ok]} onRefresh={() => {}} />), 'ok');
    assert.match(cell, /\$20\.00/);
    assert.match(cell, /remaining/);
    assert.doesNotMatch(cell, /exhausted/);
  });
});

describe('E1-S2 no submind wording in FinOps', () => {
  it('renders no text or attribute containing submind in any case', () => {
    const a: AgentRecord = { id: 'ada', name: 'Ada', version: '1.0.0', state: 'SLEEPING', model: 'test-model' };
    assert.doesNotMatch(renderToStaticMarkup(<FinOpsView agents={[a]} onRefresh={() => {}} />), /submind/i);
    assert.doesNotMatch(renderToStaticMarkup(<FinOpsView agents={[]} onRefresh={() => {}} />), /submind/i);
  });
});
