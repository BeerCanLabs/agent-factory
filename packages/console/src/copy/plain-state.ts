// Agent states in plain words (shared contract, GAP-426). Every screen shows an agent's state through plainState, never
// the stored constant (RUNNING, PENDING_DEPLOY, RETIRED_PENDING_PURGE...).
import type { AgentRecord, AgentState, PlacementState } from '../api/types.js';
import { needsFirstBudget } from '../components/spend-model.js';
import { ADMITTED_AGENT_ID } from '../api/client.js';

/**
 * GAP-452: the one name for a deployed agent that is ready and costs nothing until someone talks to it (the factory's
 * SLEEPING). People read the old word as "switched off". Every screen, pill and message says this.
 */
export const READY_IDLE = 'Ready, idle';

export type PlainState = 'Working' | typeof READY_IDLE | 'Paused' | 'Out of budget' | 'No budget yet' | 'Needs attention' | 'Not deployed' | 'Being deployed' | 'Retiring';

/** Every stored state, with its plain label. A Record, so a new state fails to compile until it has a label. */
export const PLAIN_STATE_LABELS: Record<AgentState, PlainState> = {
  DRAFT: 'Not deployed',
  PENDING_BUDGET: 'Not deployed',
  PENDING_DEPLOY: 'Not deployed',
  DEPLOYING: 'Being deployed',
  SLEEPING: READY_IDLE,
  RUNNING: 'Working',
  WORKING: 'Working',
  IDLE: 'Working',
  TRAINING: 'Working',
  PAUSED: 'Paused',
  ISOLATED: 'Paused',
  BLOCKED_FOR_HUMAN: 'Needs attention',
  ERROR: 'Needs attention',
  RETIRED_PENDING_PURGE: 'Retiring',
  PURGED: 'Retiring',
};

/**
 * The plain label for an agent's state. Pass the factory's computed placement when you have it: out of budget outranks
 * every stored state, because the agent cannot do anything until its budget is raised. An unknown state reads as
 * "Needs attention" rather than showing a raw constant.
 */
export function plainState(state: AgentState | string, placement?: PlacementState): PlainState {
  if (placement === 'out_of_budget') return 'Out of budget';
  return PLAIN_STATE_LABELS[state as AgentState] ?? 'Needs attention';
}

/**
 * The agent state (GAP-439, the shared contract "agent state"): the one place an agent record becomes the state a person
 * reads. Agents, the agent page and the chat header all call it with the same record from the one fleet read, so they
 * cannot disagree. Out of budget (by budget standing or placement) outranks every stored state. GAP-443: an agent the
 * factory refuses because it has never had a budget reads "No budget yet", never "Out of budget".
 */
export function agentState(
  agent: Pick<AgentRecord, 'state' | 'placement' | 'budget'> &
    Partial<Pick<AgentRecord, 'budgetUsd' | 'spendLimitUsd' | 'spendLimitMonthlyUsd' | 'budgetExempt' | 'isBuiltin' | 'category'>>,
): PlainState {
  if (needsFirstBudget(agent)) return 'No budget yet';
  if (agent.budget?.standing === 'exhausted') return 'Out of budget';
  return plainState(agent.state, agent.placement?.state);
}

/** Older name for agentState, kept for existing callers. */
export const plainAgentState = agentState;

/** What a house-staff agent does, shown beside its name when the name does not already say it. */
const HOUSE_STAFF_JOBS: Record<string, string> = {
  finley: 'Cloud FinOps',
  // GAP-448: Sam could not tell whether "Factory Manager" was a person, a boss agent or a system.
  [ADMITTED_AGENT_ID]: 'built-in assistant',
};

/** GAP-448: one line saying what the Factory Manager is, wherever a person is introduced to it. */
export const FACTORY_MANAGER_ABOUT = "The Factory Manager is the factory's built-in assistant: an AI helper that comes with the factory, not a person.";

/** GAP-459: what Chuck Finley does, in plain words beside his job label "Cloud FinOps" (Dale chose the label). */
export const FINLEY_ABOUT = "Chuck keeps an eye on cloud costs: the factory's cloud bill and what each agent spends against its budget.";

/** The job to show beside a house-staff agent's name, or undefined when its name is already its job. */
export function houseStaffJob(agent: Pick<AgentRecord, 'id' | 'houseStaff'>): string | undefined {
  return HOUSE_STAFF_JOBS[agent.id];
}

/** An agent's name with its job when it is house staff: "Chuck Finley, Cloud FinOps". */
export function agentDisplayName(agent: Pick<AgentRecord, 'id' | 'name' | 'houseStaff'>): string {
  const job = houseStaffJob(agent);
  return job ? `${agent.name}, ${job}` : agent.name;
}
