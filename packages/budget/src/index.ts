/** USD ceilings for one agent. Each window is optional; an unset window is not enforced. */
export type BudgetLimits = { perRun?: number; perDay?: number; perMonth?: number };

/** USD already spent in the three windows the rule compares. */
export type Spend = { run: number; day: number; month: number };

/** The windows, in the order `exceededWindow` checks them. */
export type BudgetWindow = 'perRun' | 'perDay' | 'perMonth';

/**
 * The first budget window that is at or over its limit, if any.
 * `limits` is the agent's `budgetUsd` (or undefined when the agent has none).
 */
export function exceededWindow(limits: BudgetLimits | undefined, spend: Spend): BudgetWindow | undefined {
  const b = limits;
  if (!b) return undefined;
  if (b.perRun !== undefined && spend.run >= b.perRun) return 'perRun';
  if (b.perDay !== undefined && spend.day >= b.perDay) return 'perDay';
  if (b.perMonth !== undefined && spend.month >= b.perMonth) return 'perMonth';
  return undefined;
}

export type {
  SpendDetail,
  SpendWindow,
  SubscriptionAgentWindow,
  SubscriptionConnectionWindow,
  SubscriptionSpendFilter,
  SubscriptionSpendReport,
  SubscriptionTokenTotals,
} from './spend.js';
export { spendDetail, SpendTracker } from './spend.js';
export type { StartedRun, WorkKind, WorkSpend, WorkSpendReport } from './work.js';
export { WORK_KINDS, spendByWork, workOf, workOfCall } from './work.js';
export type { Price, Rates, TokenUsage } from './pricing.js';
export { ZERO_PRICE, costUsd, isZeroPrice, priceFor, ratesFor } from './pricing.js';
export { validateBudgetLimits } from './limits.js';
export type { StandingDenied, StandingOk, StandingRequest, StandingResult } from './standing.js';
export { ZERO_BUDGET_LIMITS, checkStanding, remainingBudget } from './standing.js';
export type { TrainingAccount, TrainingCharge } from './training.js';
export { chargeTraining } from './training.js';
export type {
  BudgetStatus,
  CloudCostSnapshot,
  CloudCostSource,
  CloudSummary,
  ComputeInventory,
  ComputePrice,
  ComputeService,
  ComputeSource,
  ComputeTask,
  CostLine,
  FactoryBudgetScope,
  FactoryBudgets,
  Period,
  PeriodWindow,
  RunInterval,
  SpendReportInput,
  TaskSize,
  UsageLine,
} from './cloud.js';
export {
  DEFAULT_ALERT_AT,
  FARGATE_US_EAST_1,
  HOURS_PER_MONTH,
  MODEL_SERVICE,
  TtlCache,
  attributeCompute,
  budgetCrossings,
  budgetStatus,
  buildSpendReport,
  hourlyUsd,
  isCloudCredit,
  periodWindow,
  summarizeCloud,
  validateFactoryBudgets,
} from './cloud.js';
export type {
  AllocationTag,
  CostAllocation,
  ExportRow,
  ExportTags,
  TagBackfillProposal,
  TagBackfillReason,
} from './data-export.js';
export {
  BEERCANLABS_COST_CENTER,
  UNTAGGED_SUB_CENTER,
  allocationTag,
  beerCanLabsFallback,
  parseCsv,
  rowsFromDataExport,
  snapshotFromRows,
} from './data-export.js';
