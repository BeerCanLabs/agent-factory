/**
 * GAP-440 (TSK-535, d17 demo d9): one way to read and say an agent's spend and budget, so Costs and Agents agree to the
 * cent and every budget is compared with spend in its own window (today, a UTC calendar day, against a daily budget, this
 * month against a monthly one). Pure, so a test can pin it.
 */
import type { AgentRecord } from '../api/types.js';

type SpendFields = Pick<AgentRecord, 'currentSpendUsd' | 'currentSpendMonthlyUsd'>;
type BudgetFields = Pick<AgentRecord, 'spendLimitUsd' | 'spendLimitMonthlyUsd'>;
/** What the budget line reads from an agent record: its budget, its spend, and the factory's computed standing. */
type BudgetLineFields = SpendFields &
  BudgetFields &
  Partial<Pick<AgentRecord, 'name' | 'budgetUsd' | 'budget' | 'placement' | 'budgetExempt' | 'isBuiltin' | 'category'>>;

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

/** Spend since the start of this month. Never today's figure in its place. */
export function monthSpend(a: SpendFields): number {
  return num(a.currentSpendMonthlyUsd ?? a.currentSpendUsd);
}

/** Spend today: the factory counts a day by UTC calendar day (packages/budget/src/spend.ts), from midnight UTC. */
export function daySpend(a: SpendFields): number {
  return num(a.currentSpendUsd);
}

/** What a set of agents spent, this month and today. Costs and Agents both total with this. */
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
  /** "$5.00 a day" or "$20.00 a month". */
  limitText: string;
  /** "$5.00 left today" or "$20.00 left this month". */
  leftText: string;
  /** "spent today" (since midnight UTC) or "spent this month". */
  spentWhen: string;
}

const WHEN: Record<BudgetWindow, { per: string; left: string; spent: string }> = {
  // GAP-455: the factory counts daily spend by UTC calendar day (packages/budget/src/spend.ts slices the ISO date), so a
  // daily budget is "today", and the screen says when the day resets (DAY_RESETS). It is never "the past 24 hours".
  day: { per: 'day', left: 'today', spent: 'spent today' },
  month: { per: 'month', left: 'this month', spent: 'spent this month' },
};

/** GAP-455: shown wherever a daily budget's spend or what is left is shown. */
export const DAY_RESETS = 'The day resets at midnight UTC.';

/** GAP-455: one plain sentence for what a token is, shown where a price per million tokens first appears. */
export const TOKENS_EXPLAINED = 'A token is a small piece of text, about three quarters of a word.';

/**
 * GAP-459: a rough price for one chat message, beside the prices per million tokens, because Sam still found those
 * technical. A typical message is taken as 2,000 tokens in (the message, the conversation so far and the agent's
 * instructions) and 500 tokens out (the reply); MESSAGE_ESTIMATE_NOTE says so on screen.
 */
export const MESSAGE_TOKENS = { in: 2000, out: 500 } as const;
export const MESSAGE_ESTIMATE_NOTE = 'A typical message is a rough guess of 2,000 tokens in and 500 out; a long conversation costs more.';
export function perMessageText(price: { inputPerMTok: number; outputPerMTok: number } | undefined): string {
  if (!price || !Number.isFinite(price.inputPerMTok) || !Number.isFinite(price.outputPerMTok)) return 'No price set';
  const usd = (MESSAGE_TOKENS.in * price.inputPerMTok + MESSAGE_TOKENS.out * price.outputPerMTok) / 1_000_000;
  if (usd === 0) return 'Free';
  if (usd < 0.01) return 'Less than 1 cent';
  return `About ${formatSpend(usd)}`;
}

function line(window: BudgetWindow, limitUsd: number, spentUsd: number): BudgetLine {
  const leftUsd = Math.max(0, limitUsd - spentUsd);
  return {
    window,
    limitUsd,
    spentUsd,
    leftUsd,
    limitText: `${formatSpend(limitUsd)} a ${WHEN[window].per}`,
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

/**
 * GAP-443 (TSK-538, the shared contract "budget line"): whether the agent has a budget someone chose. A $0 budget left by
 * an older editor is not one. Read from the policy (`budgetUsd`), its copies on the record, and the factory's standing.
 */
export function hasBudget(a: BudgetLineFields): boolean {
  const b = a.budgetUsd;
  return (
    positive(b?.perDay) || positive(b?.perMonth) || positive(b?.perRun) ||
    positive(a.spendLimitUsd) || positive(a.spendLimitMonthlyUsd) || positive(a.budget?.limitUsd)
  );
}

const budgetExempt = (a: BudgetLineFields): boolean => Boolean(a.budgetExempt || a.isBuiltin || a.category === 'builtin');

/**
 * The factory refuses this agent's wakes because it has never had a budget (fail-closed: `agentBudgetStanding` reports
 * exhausted with a $0 limit), not because a budget was used up. Needs the factory's standing on the record: an older
 * factory that sends none keeps reading "Out of budget".
 */
export function needsFirstBudget(a: BudgetLineFields): boolean {
  if (budgetExempt(a) || !a.budget || hasBudget(a)) return false;
  return a.budget.standing === 'exhausted' || a.placement?.state === 'out_of_budget';
}

export const NO_BUDGET_YET = 'No budget yet';

/** "No budget yet: set one so Ada can work". */
export const noBudgetYetText = (name: string): string => `${NO_BUDGET_YET}: set one so ${name} can work`;

export interface AgentBudgetText {
  /** "Budget $5.00 a day", "Budget $5.00 a day and $150.00 a month", "No budget yet", "No budget set" or "No budget applies". */
  budget: string;
  /** Spend in the budget's own window: "$0.00 spent today" or "$0.00 spent this month" (this month when there is no budget). */
  spent: string;
}

/**
 * The one way every screen writes an agent's budget and its spend (Agents, the agent page and Costs). Spend amounts go
 * through formatSpend, so a screen never shows $0.00 where another shows "under $0.01".
 */
export function budgetLine(a: BudgetLineFields): AgentBudgetText {
  const lines = budgetLines(a);
  const first = lines[0];
  const spent = first ? `${formatSpend(first.spentUsd)} ${first.spentWhen}` : `${formatSpend(monthSpend(a))} ${WHEN.month.spent}`;
  if (budgetExempt(a)) return { budget: 'No budget applies', spent };
  if (needsFirstBudget(a)) return { budget: NO_BUDGET_YET, spent };
  if (!lines.length) return { budget: NO_BUDGET, spent };
  return { budget: `Budget ${lines.map((b) => b.limitText).join(' and ')}`, spent };
}
