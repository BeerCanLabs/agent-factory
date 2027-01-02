// FinOps headroom: an agent that is out of budget shows red headroom labelled "exhausted, wakes refused".
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentRecord, WorkSpendReport } from '../api/types.js';
import { SpendByWorkTable } from '../components/SpendByWork.js';
import { WORK_WORDS } from '../components/spend-by-work-model.js';
import { FinOpsView } from './FinOpsView.js';
import { FleetView } from './FleetView.js';
import { budgetLines, formatSpend, shareText, totalSpend } from '../components/spend-model.js';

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
  it('an agent with headroom left stays green and says what is left this month', () => {
    const ok = agent({ id: 'ok', spendLimitMonthlyUsd: 30, currentSpendMonthlyUsd: 10, budget: { standing: 'ok', window: null, spentUsd: 10, limitUsd: 30 } });
    const cell = headroomCell(renderToStaticMarkup(<FinOpsView agents={[ok]} onRefresh={() => {}} />), 'ok');
    assert.match(cell, /\$20\.00/);
    assert.match(cell, /\$20\.00 left this month/);
    assert.doesNotMatch(cell, /exhausted/);
  });
});

describe('GAP-551: what the spending was for', () => {
  const report = (over: Partial<WorkSpendReport> = {}): WorkSpendReport => ({
    period: { month: '2026-12', start: '2026-12-01', end: '2026-12-29' },
    totalUsd: 90,
    calls: 9,
    byWork: { conversation: { usd: 61.2, share: 0.68, calls: 5 }, schedule: { usd: 19.8, share: 0.22, calls: 2 }, helper: { usd: 9, share: 0.1, calls: 2 }, checks: { usd: 0, share: 0, calls: 0 }, unknown: { usd: 0, share: 0, calls: 0 } },
    notConversation: { usd: 28.8, share: 0.32 },
    ...over,
  });
  const html = (r: WorkSpendReport) => renderToStaticMarkup(<SpendByWorkTable report={r} period="current" onPeriod={() => {}} />);

  it('lists each kind of work that was used, with its spend and share, and the share that is not conversation', () => {
    const out = html(report());
    assert.match(out, /32% of \$90\.00 was for something other than conversations\./);
    assert.match(out, /data-work="schedule"[\s\S]*?\$19\.80[\s\S]*?22%/);
    assert.doesNotMatch(out, /data-work="checks"|data-work="unknown"/);
  });

  it('shows work it cannot place and says so, and an empty month says nothing was spent', () => {
    const out = html(report({ byWork: { unknown: { usd: 90, share: 1, calls: 3 } }, notConversation: { usd: 90, share: 1 } }));
    assert.match(out, /data-work="unknown"/);
    assert.match(out, /including work the factory can no longer place/);
    assert.match(html(report({ totalUsd: 0, byWork: {}, notConversation: { usd: 0, share: null } })), /Nothing was spent/);
  });

  it('has words for every kind of work the factory reports', () => {
    const source = readFileSync(new URL('../../../budget/src/work.ts', import.meta.url), 'utf8');
    const kinds = /WORK_KINDS = \[([^\]]*)\]/.exec(source)![1].match(/[a-z]+/g)!;
    assert.deepEqual(WORK_WORDS.map(([k]) => k).sort(), [...kinds].sort());
  });
});

describe('E1-S2 no submind wording in FinOps', () => {
  it('renders no text or attribute containing submind in any case', () => {
    const a: AgentRecord = { id: 'ada', name: 'Ada', version: '1.0.0', state: 'SLEEPING', model: 'test-model' };
    assert.doesNotMatch(renderToStaticMarkup(<FinOpsView agents={[a]} onRefresh={() => {}} />), /submind/i);
    assert.doesNotMatch(renderToStaticMarkup(<FinOpsView agents={[]} onRefresh={() => {}} />), /submind/i);
  });
});

// GAP-440 (TSK-535, d17 demo d9): Costs tells the truth.
describe('d9: Costs tells the truth', () => {
  const ada = (over: Partial<AgentRecord> = {}) => agent({ id: 'ada', name: 'Ada', category: 'user', ...over });
  const render = (agents: AgentRecord[]) => renderToStaticMarkup(<FinOpsView agents={agents} onRefresh={() => {}} />);
  const text = (html: string, testId: string) => (html.match(new RegExp(`data-testid="${testId}"[^>]*>([\\s\\S]*?)</(?:p|div)>`))?.[1] ?? '').replace(/<[^>]+>/g, ' ');

  it('says No budget set when no agent has a budget, never "Limit: $0.00" or "0.0% of limit"', () => {
    for (const agents of [[], [ada({ currentSpendUsd: 0, currentSpendMonthlyUsd: 0 })]]) {
      const html = render(agents);
      assert.match(text(html, 'costs-budget'), /No budget set/);
      assert.doesNotMatch(html, /Limit: \$0\.00|% of limit|Monthly Budget|Daily Budget/);
    }
    assert.match(headroomCell(render([ada()]), 'ada'), /No limit/);
  });

  it('GAP-455: a daily budget is compared with today (a UTC day): Ada with $5.00/day and nothing spent has $5.00 left today, and the day resets at midnight UTC', () => {
    const html = render([ada({ spendLimitUsd: 5, spendLimitMonthlyUsd: 0, currentSpendUsd: 0, currentSpendMonthlyUsd: 0 })]);
    const cell = headroomCell(html, 'ada');
    assert.match(cell, /\$5\.00 left today/);
    assert.match(cell, /\$0\.00 spent today of \$5\.00 a day/);
    assert.match(cell, /The day resets at midnight UTC\./);
    assert.doesNotMatch(html, /past 24 hours/);
    assert.doesNotMatch(cell, /\$0\.00 left|remaining|month/);
    const budget = html.slice(html.indexOf('data-testid="costs-budget"'), html.indexOf('How spending is counted'));
    assert.match(budget, /\$0\.00 spent today, 0% used/);
    assert.match(budget, /Budgets: \$5\.00 a day/);
  });

  it('a monthly budget is compared with this month, and an agent with both shows each against its own window', () => {
    const both = ada({ spendLimitUsd: 5, spendLimitMonthlyUsd: 50, currentSpendUsd: 1, currentSpendMonthlyUsd: 12 });
    const cell = headroomCell(render([both]), 'ada');
    assert.match(cell, /\$4\.00 left today/);
    assert.match(cell, /\$38\.00 left this month/);
    assert.deepEqual(budgetLines(both).map((b) => [b.window, b.spentUsd, b.leftUsd]), [['day', 1, 4], ['month', 12, 38]]);
  });

  it('amounts under $1 keep their cents, and spend under a cent is not shown as $0.00', () => {
    assert.equal(formatSpend(0), '$0.00');
    assert.equal(formatSpend(0.004), 'under $0.01');
    assert.equal(formatSpend(0.0123), '$0.01');
    assert.equal(formatSpend(0.57), '$0.57');
    assert.equal(formatSpend(1234.5), '$1,234.50');
    assert.equal(shareText(0, 5), '0% used');
    assert.equal(shareText(0.004, 5), 'under 1% used');
    assert.equal(shareText(2.5, 5), '50% used');
  });

  it('Costs and Agents show the same amount spent this month', () => {
    for (const month of [0.004, 0.0123, 0.005, 3.456]) {
      const agents = [ada({ spendLimitUsd: 5, currentSpendUsd: month, currentSpendMonthlyUsd: month }), agent({ id: 'agent-builder', name: 'Agent Builder', houseStaff: true, budgetExempt: true, currentSpendUsd: 0.006, currentSpendMonthlyUsd: 0.006 })];
      const costs = text(render(agents), 'costs-month-total').trim();
      const fleet = renderToStaticMarkup(<FleetView agents={agents} onSelectAgent={() => {}} onRefresh={() => {}} />);
      const spent = fleet.match(/Spent this month[\s\S]*?<div class="text-2xl[^"]*">([^<]*)<\/div>/)?.[1];
      assert.equal(costs, formatSpend(totalSpend(agents).month));
      assert.equal(spent, costs, `month ${month}`);
    }
  });
});
