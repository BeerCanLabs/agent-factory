// GAP-437 (d17 demo d2): what an agent's Rules tab lists and saves. Each row is a connection the factory has (a route):
// the AI models connection every agent thinks with, and each approved connected service. Kept free of React so it is
// testable on its own.
import type { AgentPolicy, AgentRecord, SystemSummary } from '../api/types.js';

/** The route every agent's model calls go through. */
export const MODELS_ROUTE = 'models';
/** GAP-448: the one row that is how the agent thinks, named so it is not mistaken for a service called OpenAI or Anthropic. */
export const MODELS_LABEL = 'AI model connection';

export interface ConnectionRow {
  /** The route id the policy stores. */
  id: string;
  /** What a person reads. */
  label: string;
  /** Why the switch is off and cannot be turned on, when it cannot. */
  locked?: string;
  /** GAP-448: the AI model connection (how the agent thinks) or a connected service it may call. */
  kind: 'model' | 'service';
}

const isConfigured = (agent: AgentRecord) => agent.createdFrom === 'configuration';

/**
 * The connections the Rules tab lists for an agent. An agent added from the console asks for nothing, so every
 * connection the factory has is offered. An agent with its own code repository lists what it asks for: a connection it
 * does not ask for cannot be allowed (E8), but one already allowed is still shown so it can be switched off.
 */
export function connectionRows(agent: AgentRecord, systems: readonly SystemSummary[], allowed: readonly string[]): ConnectionRow[] {
  const names = new Map<string, string>([[MODELS_ROUTE, MODELS_LABEL]]);
  for (const s of systems) if (s.status === 'approved') names.set(s.id, s.name || s.id);
  const asked = isConfigured(agent) ? [...names.keys()] : [MODELS_ROUTE, ...(agent.egress?.routes ?? [])];
  const ids = [...new Set([MODELS_ROUTE, ...names.keys(), ...asked, ...allowed])];
  return ids.map((id) => ({
    id,
    label: names.get(id) ?? id,
    kind: id === MODELS_ROUTE ? ('model' as const) : ('service' as const),
    ...(asked.includes(id) ? {} : { locked: `${agent.name} doesn't ask for this one` }),
  }));
}

/** The daily budget field's text for a stored policy. */
export const dailyBudgetText = (policy: AgentPolicy | null): string =>
  policy?.budgetUsd?.perDay !== undefined ? String(policy.budgetUsd.perDay) : '';

/** A problem with the daily budget text, in plain words, or null. Empty means no daily limit. */
export function dailyBudgetProblem(text: string): string | null {
  if (!text.trim()) return null;
  const n = Number(text);
  return Number.isFinite(n) && n >= 0 ? null : 'The budget per day is a dollar amount, such as 5.';
}

/** The policy a save sends: the allowed connections and the daily budget; every other field stays as stored. */
export function policyForSave(policy: AgentPolicy, routes: readonly string[], hosts: readonly string[], dailyBudget: string | null): AgentPolicy {
  const next: AgentPolicy = { ...policy, routes: [...routes], hosts: [...hosts] };
  if (dailyBudget === null) return next;
  const { perDay: _old, ...rest } = policy.budgetUsd ?? {};
  const budget = dailyBudget.trim() ? { ...rest, perDay: Number(dailyBudget) } : rest;
  if (Object.keys(budget).length) next.budgetUsd = budget;
  else delete next.budgetUsd;
  return next;
}

/** States an agent is in before it is first deployed. */
export const NOT_YET_DEPLOYED = ['DRAFT', 'PENDING_BUDGET', 'PENDING_DEPLOY'] as const;
export const awaitsDeploy = (agent: AgentRecord): boolean => (NOT_YET_DEPLOYED as readonly string[]).includes(agent.state);

/** Why the agent cannot be deployed yet, naming the connection to allow, or null when it can. */
export function deployProblem(agentName: string, savedRoutes: readonly string[]): string | null {
  if (savedRoutes.length > 0) return null;
  return `${agentName} has no connection allowed yet. Switch on the ${MODELS_LABEL} above so ${agentName} can use its AI model, then deploy.`;
}

/** GAP-450 (d3): what a person reads when the AI model connection is not allowed. */
export const noModelConnectionText = (agentName: string): string =>
  `${agentName} cannot think or reply without the ${MODELS_LABEL}. Tick Allow beside it and save.`;

/** GAP-450 (d4): whether a deploy is still under way, so its "being deployed" message stays; it goes once the state moves on. */
export const deployStillInProgress = (agent: Pick<AgentRecord, 'state'>): boolean =>
  (NOT_YET_DEPLOYED as readonly string[]).includes(agent.state) || agent.state === 'DEPLOYING';
