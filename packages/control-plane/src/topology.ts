/**
 * Overworld topology on the control plane (issue #638, GAP-296 / TSK-377). The rules and stations are the contract's
 * (`@beercanlabs/factory-contract`); this file only maps an agent's registry state to a topology state, so every head
 * reads one `placement` instead of keeping its own table.
 */
import {
  DEFAULT_TOPOLOGY,
  placementFor,
  validateTopology,
  type Placement,
  type Topology,
  type TopologyState,
} from '@beercanlabs/factory-contract';

const TOPOLOGY = validateTopology(DEFAULT_TOPOLOGY);

/** The topology the factory serves. Stations are seeded in the contract; a Console editor is out of scope for #638. */
export function topologyOf(): Topology {
  return structuredClone(TOPOLOGY);
}

/**
 * Registry state (and the live run's state, when there is one) to the six topology states. Budget comes first: an agent
 * whose budget is used up (`budgetExhausted`, the computed standing) or whose live run was stopped for budget stands at
 * the Treasury whatever its stored state says, because a wake would be refused until the budget is raised. Then a
 * blocked run says why the agent is not working before the stored state does. States the table does not name (drafts,
 * deploys, pauses, retired agents) rest in a bunk, and TRAINING counts as working.
 */
export function topologyStateOf(agentState: string | undefined, runState?: string, budgetExhausted = false): TopologyState {
  if (budgetExhausted || runState === 'BLOCKED_BUDGET_EXCEEDED') return 'out_of_budget';
  if (runState === 'BLOCKED_UNHEALTHY') return 'unhealthy';
  if (runState === 'BLOCKED_FOR_HUMAN') return 'hold';
  switch (agentState) {
    case 'ERROR':
    case 'ISOLATED':
      return 'unhealthy';
    case 'BLOCKED_FOR_HUMAN':
      return 'hold';
    case 'RUNNING':
    case 'WORKING':
    case 'TRAINING':
      return 'working';
    case 'IDLE':
      return 'idle';
    default:
      return 'sleeping';
  }
}

/** The placement of one agent. */
export function placementOfAgent(agentId: string, agentState: string | undefined, runState?: string, budgetExhausted = false): Placement {
  return placementFor(TOPOLOGY, agentId, topologyStateOf(agentState, runState, budgetExhausted));
}
