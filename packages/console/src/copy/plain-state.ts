// Agent states in plain words (shared contract, GAP-426). Every screen shows an agent's state through plainState, never
// the stored constant (RUNNING, PENDING_DEPLOY, RETIRED_PENDING_PURGE...).
import type { AgentRecord, AgentState, PlacementState } from '../api/types.js';

export type PlainState = 'Working' | 'Asleep' | 'Paused' | 'Out of budget' | 'Needs attention' | 'Setting up' | 'Retiring';

/** Every stored state, with its plain label. A Record, so a new state fails to compile until it has a label. */
export const PLAIN_STATE_LABELS: Record<AgentState, PlainState> = {
  DRAFT: 'Setting up',
  PENDING_BUDGET: 'Setting up',
  PENDING_DEPLOY: 'Setting up',
  DEPLOYING: 'Setting up',
  SLEEPING: 'Asleep',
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

/** plainState for an agent record, using its placement and budget standing. */
export function plainAgentState(agent: Pick<AgentRecord, 'state' | 'placement' | 'budget'>): PlainState {
  if (agent.budget?.standing === 'exhausted') return 'Out of budget';
  return plainState(agent.state, agent.placement?.state);
}

/** What a house-staff agent does, shown beside its name when the name does not already say it. */
const HOUSE_STAFF_JOBS: Record<string, string> = {
  finley: 'cost assistant',
};

/** The job to show beside a house-staff agent's name, or undefined when its name is already its job. */
export function houseStaffJob(agent: Pick<AgentRecord, 'id' | 'houseStaff'>): string | undefined {
  return HOUSE_STAFF_JOBS[agent.id];
}

/** An agent's name with its job when it is house staff: "Chuck Finley, cost assistant". */
export function agentDisplayName(agent: Pick<AgentRecord, 'id' | 'name' | 'houseStaff'>): string {
  const job = houseStaffJob(agent);
  return job ? `${agent.name}, ${job}` : agent.name;
}
