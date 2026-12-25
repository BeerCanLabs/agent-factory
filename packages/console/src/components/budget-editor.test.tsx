// GAP-443 (TSK-538, round 2 d17 fix map slice 1, demos d1 and d2): one budget editor on Costs, Agents and the agent
// page, the budget line every screen prints, the add form's budget, and "No budget yet" for an agent that never had one.
// Driven through the real components with a fetch stub standing in for the factory.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'react-dom/client';
import type { AgentRecord } from '../api/types.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import type { Whoami } from '../auth/access-gate.js';
import { FleetView } from '../views/FleetView.js';
import { FinOpsView } from '../views/FinOpsView.js';
import { AgentWorkbench } from '../views/AgentWorkbench.js';
import { BudgetEditor } from './BudgetEditor.js';
import { agentState } from '../copy/plain-state.js';
import { budgetLine, hasBudget, needsFirstBudget } from './spend-model.js';
import { budgetAmountProblem, policyWithBudget, policyWithoutBudget, startingPeriod } from './budget-model.js';
import { addAgentBudget, addAgentProblem } from './add-agent-model.js';
import { outOfBudgetDetail } from './fleet-model.js';

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://console.test/' });
  const assign = (key: string, value: unknown) => {
    try {
      (globalThis as Record<string, unknown>)[key] = value;
    } catch {
      Object.defineProperty(globalThis, key, { value, configurable: true });
    }
  };
  for (const key of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'Node', 'Event', 'KeyboardEvent', 'MutationObserver', 'sessionStorage', 'localStorage'] as const) {
    assign(key, dom.window[key]);
  }
  assign('navigator', dom.window.navigator);
  assign('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  return dom;
}

installDom();
const { createRoot } = await import('react-dom/client');

const adminWho: Whoami = { actor: 'user:alex', roles: ['admin'], privileges: { fleet: ['agents.create', 'policy.set', 'registry.deploy', 'registry.budget.set'] } };
const viewerWho: Whoami = { actor: 'user:sam', roles: ['viewer'], privileges: { fleet: [] } };
const auth = (whoami: Whoami, admin = true) => ({
  user: { email: 'alex@example.com', name: 'Alex', roles: whoami.roles ?? [], provider: 'test', actor: whoami.actor } as never,
  activeRole: (admin ? 'admin' : 'viewer') as 'admin' | 'viewer',
  setActiveRole: () => {},
  isLoading: false,
  hasRole: () => admin,
  whoami,
  actAs: null,
  setActAs: () => {},
});
const asAdmin = (node: React.ReactElement) => <AuthContext.Provider value={auth(adminWho)}>{node}</AuthContext.Provider>;
const asViewer = (node: React.ReactElement) => <AuthContext.Provider value={auth(viewerWho, false)}>{node}</AuthContext.Provider>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function waitFor(check: () => boolean, what: string, ms = 3000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (check()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
  }
  assert.fail(`timed out waiting for ${what}`);
}

const button = (text: string | RegExp) =>
  [...document.querySelectorAll('button')].find((b) => (typeof text === 'string' ? (b.textContent ?? '').trim() === text : text.test(b.textContent ?? ''))) as HTMLButtonElement | undefined;

function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new window.Event('input', { bubbles: true }));
}
function choose(el: HTMLSelectElement, value: string) {
  Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new window.Event('change', { bubbles: true }));
}

type Call = { method: string; url: string; body?: any };

let root: Root | undefined;
let originalFetch: typeof fetch | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  if (originalFetch) globalThis.fetch = originalFetch;
});

async function mount(node: React.ReactElement, answer: (c: Call) => Response | undefined = () => undefined): Promise<Call[]> {
  installDom();
  const calls: Call[] = [];
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const c: Call = { method: init?.method ?? 'GET', url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(c);
    if (c.url.endsWith('/subscriptions/spend')) return json({ agents: {}, connections: {} });
    return answer(c) ?? (c.url.endsWith('/api/v1/models') ? json({ models: [] }) : json({}));
  }) as typeof fetch;
  root = createRoot(document.getElementById('root')!);
  await act(async () => root!.render(node));
  return calls;
}

// Ada has a budget; Bo was just added and never had one, so the factory refuses his wakes (fail-closed, $0 limit).
const ada: AgentRecord = {
  id: 'ada', name: 'Ada', version: '1', state: 'SLEEPING', model: 'test-small', kind: 'personal',
  budgetUsd: { perMonth: 150 }, spendLimitUsd: 0, spendLimitMonthlyUsd: 150, currentSpendUsd: 0, currentSpendMonthlyUsd: 0,
  budget: { standing: 'ok', window: null, spentUsd: 0, limitUsd: 150 },
};
const bo: AgentRecord = {
  id: 'bo', name: 'Bo', version: '1', state: 'PENDING_DEPLOY', model: 'test-small', kind: 'personal',
  spendLimitUsd: 0, spendLimitMonthlyUsd: 0, currentSpendUsd: 0, currentSpendMonthlyUsd: 0,
  budget: { standing: 'exhausted', window: 'perMonth', spentUsd: 0, limitUsd: 0 },
  placement: { state: 'out_of_budget', building: 'treasury', presence: 'roaming' },
};
const storedPolicy = { routes: ['models'], models: ['test-small'], budgetUsd: { perMonth: 150 }, env: { NOTE: 'kept' } };

/** Answers the policy read and the budget save, as the factory does. */
const budgetAnswer = (policy: Record<string, unknown>) => (c: Call) => {
  if (/\/agents\/(ada|bo)\/policy$/.test(c.url) && c.method === 'GET') return json(policy);
  if (/\/registry\/agents\/(ada|bo)\/budget$/.test(c.url) && c.method === 'PUT') return json({ ...ada, budgetUsd: c.body.budgetUsd });
  return undefined;
};
const budgetPut = (calls: Call[]) => calls.filter((c) => c.method === 'PUT' && c.url.endsWith('/budget'));

describe('d1: one budget editor, everywhere', () => {
  it('starts empty, with a labelled Amount and Per day / Per month, and saves nothing until an amount is typed', async () => {
    const calls = await mount(asAdmin(<BudgetEditor agent={ada} onClose={() => {}} onSaved={() => {}} />), budgetAnswer(storedPolicy));
    const amount = document.querySelector('#budget-amount-ada') as HTMLInputElement;
    assert.equal(amount.value, '', 'the amount starts empty, never 100');
    assert.equal(document.querySelector('label[for="budget-amount-ada"]')?.textContent, 'Amount (USD)');
    assert.equal(document.querySelector('label[for="budget-period-ada"]')?.textContent, 'Period');
    const options = [...(document.querySelector('#budget-period-ada') as HTMLSelectElement).options].map((o) => o.textContent);
    assert.deepEqual(options, ['Per day', 'Per month']);
    assert.ok(button('Save')!.disabled, 'Save is off with no amount');
    await act(async () => button('Save')!.click());
    assert.equal(budgetPut(calls).length, 0, 'nothing is saved');
    assert.match(document.body.textContent ?? '', /Now: Budget \$150\.00 a month/);
  });

  it('saving $5 per day sets exactly one budget, replacing the monthly one, and keeps every other policy field', async () => {
    let saved = '';
    const calls = await mount(asAdmin(<BudgetEditor agent={ada} onClose={() => {}} onSaved={(m) => (saved = m)} />), budgetAnswer(storedPolicy));
    await act(async () => {
      type(document.querySelector('#budget-amount-ada') as HTMLInputElement, '5');
      choose(document.querySelector('#budget-period-ada') as HTMLSelectElement, 'day');
    });
    await act(async () => button('Save')!.click());
    await waitFor(() => saved !== '', 'the save');
    const [put] = budgetPut(calls);
    assert.deepEqual(put.body.budgetUsd, { perDay: 5 }, 'one budget, not a second one beside $150 a month');
    assert.deepEqual(put.body.routes, ['models']);
    assert.deepEqual(put.body.env, { NOTE: 'kept' });
    assert.equal(saved, "Ada's budget is now $5.00 a day.");
  });

  it('changing the period replaces the budget, and Remove clears it with no $0 budget left behind', () => {
    const daily = policyWithBudget({ routes: [], budgetUsd: { perDay: 5, perRun: 1 } }, 5, 'month');
    assert.deepEqual(daily.budgetUsd, { perRun: 1, perMonth: 5 }, 'per month replaces per day; the per-run cap stays');
    assert.equal('budgetUsd' in policyWithoutBudget({ routes: [], budgetUsd: { perDay: 5, perMonth: 0 } }), false, 'no key at all, not a $0 one');
    assert.deepEqual(policyWithoutBudget({ routes: [], budgetUsd: { perMonth: 5, perRun: 1 } }).budgetUsd, { perRun: 1 });
    assert.match(budgetAmountProblem('0') ?? '', /more than \$0.*Remove/);
    assert.match(budgetAmountProblem('') ?? '', /Type an amount/);
    assert.equal(budgetAmountProblem('5'), null);
    assert.equal(startingPeriod(ada), 'month');
    assert.equal(startingPeriod(bo), 'day');
  });

  it('Remove sends the policy with no budget, and a $0 amount is refused before anything is sent', async () => {
    let saved = '';
    const calls = await mount(asAdmin(<BudgetEditor agent={ada} onClose={() => {}} onSaved={(m) => (saved = m)} />), budgetAnswer(storedPolicy));
    await act(async () => type(document.querySelector('#budget-amount-ada') as HTMLInputElement, '0'));
    await act(async () => button('Save')!.click());
    assert.match(document.querySelector('[role="alert"]')?.textContent ?? '', /more than \$0/);
    assert.equal(budgetPut(calls).length, 0);
    await act(async () => button('Remove')!.click());
    await waitFor(() => saved !== '', 'the remove');
    const [put] = budgetPut(calls);
    assert.equal(put.body.budgetUsd, undefined, 'Remove leaves no budget, not a $0 one');
    assert.deepEqual(put.body.env, { NOTE: 'kept' });
    assert.equal(saved, "Ada's budget was removed.");
  });

  it('an agent with no budget has no Remove', async () => {
    await mount(asAdmin(<BudgetEditor agent={bo} onClose={() => {}} onSaved={() => {}} />), budgetAnswer({ routes: [] }));
    assert.equal(button('Remove'), undefined);
    assert.match(document.body.textContent ?? '', /Now: No budget yet/);
  });

  it('Costs, the Agents row and the agent page each open the same editor', async () => {
    const opened = () => document.querySelector('[role="dialog"][aria-label="Budget for Ada"] #budget-amount-ada') as HTMLInputElement | null;
    for (const node of [
      <FinOpsView agents={[ada]} onRefresh={() => {}} />,
      <FleetView agents={[ada]} onSelectAgent={() => {}} onRefresh={() => {}} />,
      <AgentWorkbench agent={ada} agents={[ada]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="status" unreadCount={0} />,
    ]) {
      await mount(asAdmin(node), budgetAnswer(storedPolicy));
      assert.equal(opened(), null);
      const open = document.querySelector('[data-set-budget="ada"]') as HTMLButtonElement;
      assert.ok(open, 'a Set budget or Change button');
      await act(async () => open.click());
      assert.ok(opened(), 'the one budget editor opens');
      assert.equal(opened()!.value, '', 'and it starts empty');
      act(() => root?.unmount());
      root = undefined;
    }
  });

  it('only a person who may set budgets sees the button', () => {
    for (const html of [
      renderToStaticMarkup(asViewer(<FinOpsView agents={[ada, bo]} onRefresh={() => {}} />)),
      renderToStaticMarkup(asViewer(<FleetView agents={[ada, bo]} onSelectAgent={() => {}} onRefresh={() => {}} />)),
      renderToStaticMarkup(asViewer(<AgentWorkbench agent={bo} agents={[bo]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="status" unreadCount={0} />)),
    ]) {
      assert.doesNotMatch(html, /data-set-budget/);
    }
  });

  it('Agents, the agent page and Costs print the budget and the spend in the same words', () => {
    const daily: AgentRecord = { ...ada, budgetUsd: { perDay: 5 }, spendLimitUsd: 5, spendLimitMonthlyUsd: 0, currentSpendUsd: 0.004, currentSpendMonthlyUsd: 0.004 };
    assert.deepEqual(budgetLine(daily), { budget: 'Budget $5.00 a day', spent: 'under $0.01 spent in the past 24 hours' });
    const fleet = renderToStaticMarkup(asAdmin(<FleetView agents={[daily]} onSelectAgent={() => {}} onRefresh={() => {}} />));
    const page = renderToStaticMarkup(asAdmin(<AgentWorkbench agent={daily} agents={[daily]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="status" unreadCount={0} />));
    const costs = renderToStaticMarkup(asAdmin(<FinOpsView agents={[daily]} onRefresh={() => {}} />));
    for (const html of [fleet, page, costs]) assert.match(html, /Budget \$5\.00 a day/);
    for (const html of [fleet, page]) assert.match(html, /under \$0\.01 spent in the past 24 hours/);
    assert.match(costs, /under \$0\.01/);
    for (const html of [fleet, page, costs]) assert.doesNotMatch(html, /\/mo\b|\/day|Limit \$|Spend Cap|\$0\.00 spent in the past 24 hours|spent today|left today/);
  });
});

describe('d2: a new agent asks for a budget', () => {
  const catalog = { models: [{ name: 'test-small', provider: 'test' }], default: 'test-small' };
  const addAnswer = (c: Call) => {
    if (c.url.endsWith('/api/v1/models')) return json(catalog);
    if (c.url.endsWith('/api/v1/agents') && c.method === 'POST') return json({ id: c.body.id, name: c.body.name, version: '1', state: 'PENDING_DEPLOY', model: 'test-small' }, 201);
    if (/\/agents\/\w+\/policy$/.test(c.url) && c.method === 'GET') return json({ routes: [] });
    if (/\/registry\/agents\/\w+\/budget$/.test(c.url) && c.method === 'PUT') {
      const id = c.url.match(/agents\/(\w+)\/budget/)![1];
      return json({ id, name: 'Ada', version: '1', state: 'PENDING_DEPLOY', model: 'test-small', budgetUsd: c.body.budgetUsd, spendLimitUsd: c.body.budgetUsd.perDay });
    }
    return undefined;
  };
  const fill = async (name: string, budget: string) => {
    await act(async () => button('Add an agent')!.click());
    await waitFor(() => document.querySelector('#add-agent-budget') !== null, 'the budget field');
    assert.equal(document.querySelector('label[for="add-agent-budget"]')?.textContent, 'Budget (USD), needed to work');
    assert.equal(document.querySelector('label[for="add-agent-budget-period"]')?.textContent, 'Period');
    await act(async () => {
      type(document.querySelector('#add-agent-name') as HTMLInputElement, name);
      type(document.querySelector('#add-agent-purpose') as HTMLTextAreaElement, 'Helps the team');
      if (budget) type(document.querySelector('#add-agent-budget') as HTMLInputElement, budget);
    });
    await act(async () => (document.querySelector('[data-add-agent-submit]') as HTMLButtonElement).click());
    await waitFor(() => new RegExp(`${name} added`).test(document.body.textContent ?? ''), 'the added message');
  };

  it('the add form has a budget field; Ada added with $5 a day gets exactly that budget', async () => {
    const calls = await mount(asAdmin(<FleetView agents={[]} onSelectAgent={() => {}} onRefresh={() => {}} />), addAnswer);
    await fill('Ada', '5');
    const [put] = budgetPut(calls);
    assert.ok(put, 'the budget is saved after the agent is created');
    assert.deepEqual(put.body.budgetUsd, { perDay: 5 });
    assert.ok(calls.findIndex((c) => c.method === 'POST') < calls.indexOf(put), 'create, then budget');
    assert.match(document.body.textContent ?? '', /Ada added \(Not deployed, budget \$5\.00 a day\)/);
  });

  it('Bo added with no budget saves none and says No budget yet', async () => {
    const calls = await mount(asAdmin(<FleetView agents={[]} onSelectAgent={() => {}} onRefresh={() => {}} />), addAnswer);
    await fill('Bo', '');
    assert.equal(budgetPut(calls).length, 0);
    assert.match(document.body.textContent ?? '', /Bo added \(Not deployed\)\. No budget yet: set one so Bo can work\./);
    assert.equal(addAgentBudget({ name: 'Bo', purpose: 'x', model: '', budget: ' ' }), null);
    assert.deepEqual(addAgentBudget({ name: 'Ada', purpose: 'x', model: '', budget: '20', budgetPeriod: 'month' }), { amountUsd: 20, period: 'month' });
    assert.match(addAgentProblem({ name: 'Ada', purpose: 'x', model: '', budget: '-1' }) ?? '', /more than \$0/);
  });

  it('an agent that never had a budget reads No budget yet with Set budget, never Out of budget', async () => {
    assert.equal(needsFirstBudget(bo), true);
    assert.equal(hasBudget(bo), false);
    assert.equal(agentState(bo), 'No budget yet');
    assert.equal(outOfBudgetDetail(bo), undefined, 'no out-of-budget banner');
    const fleet = renderToStaticMarkup(asAdmin(<FleetView agents={[bo]} onSelectAgent={() => {}} onRefresh={() => {}} />));
    const page = renderToStaticMarkup(asAdmin(<AgentWorkbench agent={bo} agents={[bo]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="status" unreadCount={0} />));
    const costs = renderToStaticMarkup(asAdmin(<FinOpsView agents={[bo]} onRefresh={() => {}} />));
    for (const html of [fleet, page, costs]) {
      assert.match(html, /No budget yet: set one so Bo can work/);
      assert.doesNotMatch(html, /Out of budget|out of budget|exhausted/);
    }
    for (const html of [fleet, page]) assert.match(html, /Set budget/);

    await mount(asAdmin(<FleetView agents={[bo]} onSelectAgent={() => {}} onRefresh={() => {}} />), budgetAnswer({ routes: [] }));
    await act(async () => (document.querySelector('[data-no-budget="bo"] [data-set-budget="bo"]') as HTMLButtonElement).click());
    assert.ok(document.querySelector('[role="dialog"][aria-label="Budget for Bo"] #budget-amount-bo'), 'Set budget opens the editor from Demo 1');
  });

  it('Out of budget shows only when a real budget is used up', () => {
    const spent: AgentRecord = { ...ada, budgetUsd: { perDay: 5 }, spendLimitUsd: 5, spendLimitMonthlyUsd: 0, currentSpendUsd: 5, budget: { standing: 'exhausted', window: 'perDay', spentUsd: 5, limitUsd: 5 } };
    assert.equal(agentState(spent), 'Out of budget');
    assert.equal(needsFirstBudget(spent), false);
    assert.match(outOfBudgetDetail(spent) ?? '', /spent \$5\.00 of its \$5\.00 daily budget/);
    const fleet = renderToStaticMarkup(asAdmin(<FleetView agents={[spent]} onSelectAgent={() => {}} onRefresh={() => {}} />));
    assert.match(fleet, />Out of budget</);
    assert.doesNotMatch(fleet, /No budget yet/);
    // A $0 budget left by the old editor is not a real budget.
    const zero: AgentRecord = { ...bo, budgetUsd: { perMonth: 0 } };
    assert.equal(agentState(zero), 'No budget yet');
    // A factory that sends no standing keeps the old reading.
    const old: AgentRecord = { ...bo, budget: undefined };
    assert.equal(agentState(old), 'Out of budget');
  });
});
