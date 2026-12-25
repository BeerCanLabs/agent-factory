// Which agents the console lists. Pure so a test can pin it.
import type { AgentRecord, PlacementState } from '../api/types.js';
import { formatSpend, needsFirstBudget } from './spend-model.js';
import { READY_IDLE } from '../copy/plain-state.js';

/**
 * The factory's own services that used to be registered as agents (#GAP-114). They are not agents: there is no
 * cartridge, run, budget or wake. The System tab lists them so an operator still sees what the perimeter is made of.
 */
export const FACTORY_SYSTEM_SERVICES: readonly { id: string; title: string; role: string }[] = [
  { id: 'gatekeeper-ingress', title: 'Front door', role: 'Receives messages and scheduled jobs for every agent and wakes the agent they are for (part of the factory itself).' },
  { id: 'keymaster', title: 'Saved logins', role: 'Keeps the logins agents use, adds them to agent requests without showing them to agents, and asks you when a login is missing (part of the factory itself).' },
];

/** A test fixture is a cartridge the factory runs on itself (deploy check, compose proof). Lists hide it unless asked. */
export function isFixtureAgent(agent: Pick<AgentRecord, 'fixture'>): boolean {
  return agent.fixture === true;
}

/** The agents a list shows: everything, except fixtures unless `showFixtures`. */
export function visibleAgents(agents: AgentRecord[], showFixtures: boolean): AgentRecord[] {
  return showFixtures ? agents : agents.filter((a) => !isFixtureAgent(a));
}

/** Plain words for every Overworld placement state (a conformance test checks none is missing). */
export const PLACEMENT_STATE_LABELS: Record<PlacementState, string> = {
  sleeping: READY_IDLE,
  idle: 'Awake and waiting for work',
  working: 'Working',
  hold: 'Waiting on a person',
  out_of_budget: 'Out of budget',
  unhealthy: 'Needs attention',
};

type BudgetView = Pick<AgentRecord, 'budget' | 'placement'>;

/**
 * Out of budget: the factory's computed standing says a wake is refused. It outranks every stored state (ERROR included),
 * because the agent cannot do anything until its budget is raised.
 */
export function isOutOfBudget(agent: BudgetView): boolean {
  return agent.budget?.standing === 'exhausted' || agent.placement?.state === 'out_of_budget';
}

type SpendView = Pick<AgentRecord, 'currentSpendUsd' | 'currentSpendMonthlyUsd' | 'spendLimitMonthlyUsd'>;

/** The spend a row shows: month to date when the agent has a monthly cap, else the past 24 hours. */
export function rowSpend(agent: SpendView): { usd: number; period: 'month to date' | 'past 24h' } {
  const monthly = Number.isFinite(agent.spendLimitMonthlyUsd) && (agent.spendLimitMonthlyUsd ?? 0) > 0;
  return monthly
    ? { usd: agent.currentSpendMonthlyUsd ?? 0, period: 'month to date' }
    : { usd: agent.currentSpendUsd ?? 0, period: 'past 24h' };
}

const WINDOW_WORDS: Record<string, string> = { perMonth: 'monthly', perDay: 'daily', perRun: 'per-run' };

/**
 * The detail an out-of-budget agent's banner shows; undefined when the agent is not out of budget, or (GAP-443) has never
 * had a budget, which reads "No budget yet" instead.
 */
export function outOfBudgetDetail(agent: BudgetView & Parameters<typeof needsFirstBudget>[0]): string | undefined {
  if (!isOutOfBudget(agent) || needsFirstBudget(agent)) return undefined;
  const b = agent.budget;
  const used =
    b && b.limitUsd !== null && b.window && b.window !== 'blocked'
      ? `It has spent ${formatSpend(b.spentUsd)} of its ${formatSpend(b.limitUsd)} ${WINDOW_WORDS[b.window]} budget. `
      : b?.window === 'blocked'
        ? 'Its current run was stopped for budget. '
        : '';
  return `${used}New wakes and messages are refused until the budget is raised.`;
}

/**
 * A FinOps headroom cell is exhausted when the factory says the agent is out of budget, or when the period's spend has
 * reached its limit (an older factory that sends no standing).
 */
export function headroomExhausted(agent: BudgetView, limitUsd: number, spendUsd: number): boolean {
  return isOutOfBudget(agent) || (limitUsd > 0 && spendUsd >= limitUsd);
}

export const EXHAUSTED_HEADROOM_LABEL = 'exhausted, wakes refused';
