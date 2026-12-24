/**
 * E7-S3 (#1214): a read-only answer to "which first-run steps are done", so the assistant says what is next from the
 * factory's real state. `GET /api/v1/first-run/steps` (privilege `policy.budget.read`, admin) returns step names and
 * booleans only: no secrets, hostnames or ids. It reads the stored model probe and live state; it makes no live call.
 */
import { defaultModelOf, type FactoryState } from './app.js';
import { FIRST_RUN_IDS, FIRST_RUN_ORDER, firstRunNext, type FirstRunStepId } from '@beercanlabs/factory-contract/first-run-order';
import { configuredChannels, hasLinkedPerson } from './channel-state.js';
import { isHouseStaff } from './house-staff.js';
/** The Agent Builder's house-staff id (the same id its admit route uses). */
const AGENT_BUILDER_ID = 'agent-builder';

export const FIRST_RUN_STEP_ORDER = FIRST_RUN_IDS;
export type FirstRunStep = FirstRunStepId;

export const FIRST_RUN_STEP_LABELS: Record<FirstRunStep, string> = Object.fromEntries(FIRST_RUN_ORDER.map((s) => [s.id, s.title])) as Record<FirstRunStep, string>;

/**
 * GAP-440: an agent someone built. House staff (the Factory Manager, the Agent Builder, the Skill Builder, Chuck Finley),
 * the factory's own test fixtures (the deploy check and the compose proof), built-in services and retired agents are not.
 */
function isBuiltAgent(a: { id: string; isBuiltin?: boolean; category?: string; state?: unknown; fixture?: boolean }, assistantId: string): boolean {
  if (a.id === assistantId || a.id === AGENT_BUILDER_ID || isHouseStaff(a.id)) return false;
  if (a.fixture === true || a.isBuiltin || a.category === 'builtin') return false;
  return !String(a.state).startsWith('RETIRED');
}

/** `assistantId` is the id of the house-staff assistant; `modelReady` is whether the default model's last probe succeeded. */
export function firstRunSteps(state: FactoryState, assistantId: string, modelReady: boolean): {
  steps: Record<FirstRunStep, boolean>;
  next: FirstRunStep | null;
  nextLabel: string | null;
} {
  const manager = state.agents.get(assistantId);
  const live = (id: string): boolean => {
    const a = state.agents.get(id);
    return Boolean(a) && a?.state !== 'PENDING_BUDGET' && !String(a?.state).startsWith('RETIRED');
  };
  const steps: Record<FirstRunStep, boolean> = {
    models: Boolean(defaultModelOf(state)) && modelReady,
    'manager-model': Boolean(manager) && manager?.state !== 'PENDING_BUDGET' && !String(manager?.state).startsWith('RETIRED') && modelReady,
    'agent-builder': live(AGENT_BUILDER_ID),
    channels: configuredChannels(state).length > 0,
    'link-ids': hasLinkedPerson(state),
    'hand-off': [...state.agents.values()].some((a) => isBuiltAgent(a, assistantId)),
  };
  // GAP-408: optional channel steps stay in `steps` so they can still be done, but they never become `next`.
  const next = firstRunNext(steps);
  return { steps, next, nextLabel: next ? FIRST_RUN_STEP_LABELS[next] : null };
}
