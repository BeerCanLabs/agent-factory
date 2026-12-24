/**
 * GAP-440 (TSK-535, d17 demo d9): one way to read and say an agent's spend and budget, so Costs and Agents agree to the
 * cent and every budget is compared with spend in its own window (the past 24 hours against a daily budget, this month
 * against a monthly one). Pure, so a test can pin it.
 */
import type { AgentRecord } from '../api/types.js';

type SpendFields = Pick<AgentRecord, 'currentSpendUsd' | 'currentSpendMonthlyUsd'>;
type BudgetFields = Pick<AgentRecord, 'spendLimitUsd' | 'spendLimitMonthlyUsd'>;

const num = (n: number | null | undefined): number => (typeof n === 'number' && Number.isFinite(n) ? n : 0);
const positive = (n: number | null | undefined): boolean => typeof n === 'number' && Number.isFinite(n) && n > 0;

/**
 * A dollar amount in plain words. Amounts under a dollar keep their cents, and spend under one cent is "under $0.01"
 * rather than a $0.00 that hides it.
 */
export function formatSpend(usd: number | null | undefined): string {
  const n = num(usd);
  if (n > 0 && n < 0.005) return 'under $0.01';
  const [whole, frac] = (Math.round(Math.abs(n) * 100) / 100).toFixed(2).split('.');
  return `${n < 0 ? '-' : ''}$${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${frac}`;
}

/** Spend since the start of this month. Never the past-24-hours figure in its place. */
export function monthSpend(a: SpendFields): number {
  return num(a.currentSpendMonthlyUsd ?? a.currentSpendUsd);
}

/** Spend in the past 24 hours. */
export function daySpend(a: SpendFields): number {
  return num(a.currentSpendUsd);
}

/** What a set of agents spent, this month and in the past 24 hours. Costs and Agents both total with this. */
export function totalSpend(agents: ReadonlyArray<SpendFields>): { month: number; day: number } {
  return agents.reduce((t, a) => ({ month: t.month + monthSpend(a), day: t.day + daySpend(a) }), { month: 0, day: 0 });
}

export type BudgetWindow = 'day' | 'month';

export interface BudgetLine {
  window: BudgetWindow;
  limitUsd: number;
  /** Spend in the same window as the budget. */
  spentUsd: number;
  leftUsd: number;
  /** "$5.00/day" or "$20.00/month". */
  limitText: string;
  /** "$5.00 left today" or "$20.00 left this month". */
  leftText: string;
  /** "spent in the past 24 hours" or "spent this month". */
  spentWhen: string;
}

const WHEN: Record<BudgetWindow, { per: string; left: string; spent: string }> = {
  day: { per: 'day', left: 'today', spent: 'spent in the past 24 hours' },
  month: { per: 'month', left: 'this month', spent: 'spent this month' },
};

function line(window: BudgetWindow, limitUsd: number, spentUsd: number): BudgetLine {
  const leftUsd = Math.max(0, limitUsd - spentUsd);
  return {
    window,
    limitUsd,
    spentUsd,
    leftUsd,
    limitText: `${formatSpend(limitUsd)}/${WHEN[window].per}`,
    leftText: `${formatSpend(leftUsd)} left ${WHEN[window].left}`,
    spentWhen: WHEN[window].spent,
  };
}

/** Each budget an agent has, daily first, with spend from the same window. Empty when it has none: "No budget set". */
export function budgetLines(a: SpendFields & BudgetFields): BudgetLine[] {
  const out: BudgetLine[] = [];
  if (positive(a.spendLimitUsd)) out.push(line('day', a.spendLimitUsd!, daySpend(a)));
  if (positive(a.spendLimitMonthlyUsd)) out.push(line('month', a.spendLimitMonthlyUsd!, monthSpend(a)));
  return out;
}

export const NO_BUDGET = 'No budget set';

/** The share of a budget used, said so it never contradicts the amount: "0%" when nothing was spent, "under 1%" for a little. */
export function shareText(spentUsd: number, limitUsd: number): string {
  if (!(limitUsd > 0)) return '';
  if (!(spentUsd > 0)) return '0% used';
  const pct = (spentUsd / limitUsd) * 100;
  if (pct < 1) return 'under 1% used';
  return `${Math.round(pct)}% used`;
}

/**
 * The factory line on Costs: each budget window summed over the agents that have one, against their spend in that
 * window. Empty when no agent has a budget.
 */
export function factoryBudgetLines(agents: ReadonlyArray<SpendFields & BudgetFields>): BudgetLine[] {
  const day = agents.filter((a) => positive(a.spendLimitUsd));
  const month = agents.filter((a) => positive(a.spendLimitMonthlyUsd));
  const out: BudgetLine[] = [];
  if (day.length) out.push(line('day', day.reduce((s, a) => s + a.spendLimitUsd!, 0), day.reduce((s, a) => s + daySpend(a), 0)));
  if (month.length) out.push(line('month', month.reduce((s, a) => s + a.spendLimitMonthlyUsd!, 0), month.reduce((s, a) => s + monthSpend(a), 0)));
  return out;
}
