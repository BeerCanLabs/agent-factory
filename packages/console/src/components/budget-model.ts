// GAP-443 (TSK-538, round 2 d17 demo d1): the one budget editor's rules. An agent has one budget, a day's or a month's.
// Saving sets exactly that one (a new period replaces the old one), and Remove clears it with no $0 budget left behind.
// Kept free of React so it is testable on its own.
import type { AgentPolicy, AgentRecord } from '../api/types.js';

export type BudgetPeriod = 'day' | 'month';

export const BUDGET_PERIODS: ReadonlyArray<{ id: BudgetPeriod; label: string }> = [
  { id: 'day', label: 'Per day' },
  { id: 'month', label: 'Per month' },
];

const KEY: Record<BudgetPeriod, 'perDay' | 'perMonth'> = { day: 'perDay', month: 'perMonth' };

/** A problem with the typed amount, in plain words, or null when it can be saved. Nothing typed is not a budget. */
export function budgetAmountProblem(text: string): string | null {
  if (!text.trim()) return 'Type an amount, such as 5.';
  const n = Number(text);
  if (!Number.isFinite(n) || n <= 0) return 'The budget is a dollar amount more than $0, such as 5. To clear it, use Remove.';
  return null;
}

/** The period the editor starts on: the agent's current one, else a day. The amount always starts empty. */
export function startingPeriod(agent: Pick<AgentRecord, 'spendLimitUsd' | 'spendLimitMonthlyUsd' | 'budgetUsd'>): BudgetPeriod {
  const month = agent.budgetUsd?.perMonth ?? agent.spendLimitMonthlyUsd;
  const day = agent.budgetUsd?.perDay ?? agent.spendLimitUsd;
  return (month ?? 0) > 0 && !((day ?? 0) > 0) ? 'month' : 'day';
}

/** The policy with only the per-run cap of the old budget kept (it is not edited here). */
function withoutDayAndMonth(policy: AgentPolicy): AgentPolicy {
  const next: AgentPolicy = { ...policy };
  const { perDay: _d, perMonth: _m, ...rest } = policy.budgetUsd ?? {};
  if (Object.keys(rest).length) next.budgetUsd = rest;
  else delete next.budgetUsd;
  return next;
}

/** The policy with this one budget: the other period's budget is replaced, never kept beside it. */
export function policyWithBudget(policy: AgentPolicy, amountUsd: number, period: BudgetPeriod): AgentPolicy {
  const next = withoutDayAndMonth(policy);
  next.budgetUsd = { ...(next.budgetUsd ?? {}), [KEY[period]]: amountUsd };
  return next;
}

/** The policy with the budget removed: no daily or monthly key at all, not a $0 one. */
export function policyWithoutBudget(policy: AgentPolicy): AgentPolicy {
  return withoutDayAndMonth(policy);
}

/** What the editor saves: an amount and a period, or null for Remove. */
export type BudgetChange = { amountUsd: number; period: BudgetPeriod } | null;

interface BudgetApi {
  getPolicy(id: string): Promise<AgentPolicy>;
  saveAgentBudgetPolicy(id: string, policy: AgentPolicy, reason?: string): Promise<AgentRecord>;
}

/**
 * Save a budget change: read the agent's current policy, change only its budget, and save it through the budget route
 * (registry.budget.set). Every other field, the run environment included, goes back as it was read.
 */
export async function saveBudget(api: BudgetApi, agentId: string, change: BudgetChange): Promise<AgentRecord> {
  const policy = await api.getPolicy(agentId);
  const next = change ? policyWithBudget(policy, change.amountUsd, change.period) : policyWithoutBudget(policy);
  return api.saveAgentBudgetPolicy(agentId, next, change ? 'budget set in console' : 'budget removed in console');
}
