// GAP-438 (d17 slice 2): what a person may do, read from the factory's whoami answer. One place every screen asks, so a
// menu item or button the person cannot use is hidden, or greyed out with a reason. Display only: the control plane still
// refuses every call the person may not make (§6.12 A2), so this never widens access. No React, so it is testable alone.
import { canManagePeople, canManageCatalogModels, canManageFactorySubscriptions, canReadAllSubscriptions, hasAnyAccess, holds, type Whoami } from './access-gate.js';
import type { ScreenId } from '../components/Sidebar.js';

/** An admin of the whole factory. */
export const isAdmin = (w: Whoami | null | undefined): boolean => Boolean(w?.roles?.includes('admin'));

/** Holds `privilege` on this agent: fleet-wide, or on that one agent (an owner or member holds it there). */
export function holdsOn(w: Whoami | null | undefined, privilege: string, agentId: string): boolean {
  return holds(w, privilege) || Boolean(w?.privileges?.agents?.[agentId]?.includes(privilege));
}

/** Runs the fleet: may wake every agent (an operator or an admin). A viewer who owns one agent does not. */
export const runsFleet = (w: Whoami | null | undefined): boolean => holds(w, 'agents.wake');

/** May add an agent (agents.create: an operator or an admin). Slice 1's Add an agent button reads this. */
export const mayCreateAgents = (w: Whoami | null | undefined): boolean => holds(w, 'agents.create');

/** May chat with this agent. */
export const canChatWith = (w: Whoami | null | undefined, agentId: string): boolean => holdsOn(w, 'agents.converse', agentId);

/** The agents this person may chat with, in the order given. */
export function chatAgents<A extends { id: string }>(w: Whoami | null | undefined, agents: ReadonlyArray<A>): A[] {
  return agents.filter((a) => canChatWith(w, a.id));
}

/**
 * The agent "Talk to an agent" opens: the current one when the person may chat with it, otherwise the first agent they
 * may chat with, otherwise the current one (the chat then says why Send is off).
 */
export function agentToTalkTo(w: Whoami | null | undefined, agents: ReadonlyArray<{ id: string }>, current?: string): string | undefined {
  if (current && agents.some((a) => a.id === current) && canChatWith(w, current)) return current;
  return chatAgents(w, agents)[0]?.id ?? (current && agents.some((a) => a.id === current) ? current : agents[0]?.id);
}

/** Whether this person owns the agent: they are on its owner list, or hold an owner grant on it. Admins are not owners. */
export function ownsAgent(w: Whoami | null | undefined, agent: { id: string; owners?: readonly string[] }): boolean {
  const me = [w?.onBehalfOf, w?.principal, w?.actor].filter((x): x is string => typeof x === 'string').map((x) => x.toLowerCase());
  if (me.length && (agent.owners ?? []).some((o) => me.includes(String(o).toLowerCase()))) return true;
  const grants = Array.isArray(w?.grants) ? (w!.grants as Array<{ role?: string; scope?: { kind?: string; id?: string } }>) : [];
  return grants.some((g) => g.scope?.kind === 'agent' && g.scope.id === agent.id && /owner|lead/.test(g.role ?? ''));
}

/**
 * Who sees each menu item. A screen is listed when the person can use it; the rest are hidden, not shown and refused.
 * Agents, Talk to an agent, Approvals, Costs and Your profile are everyone's. The screens that run the factory are for
 * people who run it (an operator or an admin) or hold the privilege the screen changes. A person's own API keys, sessions
 * and AI plan open from Your profile, so hiding Security and AI subscriptions takes nothing away from them.
 */
export function menuAllows(w: Whoami | null | undefined, id: ScreenId): boolean {
  // Everyone's screens. The console shows nothing at all until whoami says the person has access (App's Gate).
  if (id === 'fleet' || id === 'workbench' || id === 'approvals' || id === 'finops' || id === 'profile') return true;
  // An admin can use every screen; an operator runs the fleet. The role and the privilege say the same thing.
  if (isAdmin(w)) return true;
  if (!hasAnyAccess(w) && !w?.roles?.length) return false;
  const runs = runsFleet(w) || Boolean(w?.roles?.includes('operator'));
  switch (id) {
    case 'get-started':
    case 'studio':
    case 'channels':
      return false;
    case 'people':
      return canManagePeople(w);
    case 'models':
      return canManageCatalogModels(w) || runs;
    case 'subscriptions':
      return canReadAllSubscriptions(w) || canManageFactorySubscriptions(w) || (runs && holds(w, 'subscriptions.own'));
    case 'systems':
      return holds(w, 'systems.decide') || runs;
    case 'skills':
      return holds(w, 'skills.decide') || runs;
    case 'credentials':
      return holds(w, 'credentials.platform.read') || runs;
    case 'security':
    case 'triage':
    case 'ledger':
      return runs;
    default:
      return false;
  }
}

/** What a disabled button would have done, in the words of its reason line. */
export type AgentAction = 'wake' | 'sleep' | 'reset' | 'pause' | 'resume' | 'chat' | 'deploy' | 'update' | 'budget' | 'retire' | 'delete' | 'models' | 'quarantine';

const ACTION_PRIVILEGE: Record<AgentAction, string> = {
  wake: 'agents.wake',
  sleep: 'runs.cancel',
  reset: 'agents.reset',
  pause: 'agents.pause',
  resume: 'agents.resume',
  chat: 'agents.converse',
  deploy: 'registry.deploy',
  update: 'agents.update.install',
  budget: 'registry.budget.set',
  retire: 'registry.retire',
  delete: 'registry.purge',
  models: 'agents.models.set',
  quarantine: 'agents.isolate',
};

const ACTION_VERB: Record<AgentAction, string> = {
  wake: 'wake',
  sleep: 'put to sleep',
  reset: 'reset',
  pause: 'pause',
  resume: 'resume',
  chat: 'chat with',
  deploy: 'turn on',
  update: 'update',
  budget: 'set a budget for',
  retire: 'retire',
  delete: 'delete',
  models: 'change the models of',
  quarantine: 'cut off',
};

/** Who may take each action: the fleet roles that hold it, and whether an agent's owner or member can be given it. */
const WHO: Record<AgentAction, 'operator-owner' | 'operator-member' | 'operator' | 'admin-owner' | 'admin'> = {
  wake: 'operator-owner',
  pause: 'operator-owner',
  resume: 'operator-owner',
  chat: 'operator-member',
  sleep: 'operator',
  reset: 'operator',
  quarantine: 'operator',
  update: 'admin-owner',
  models: 'admin-owner',
  deploy: 'admin',
  budget: 'admin',
  retire: 'admin',
  delete: 'admin',
};

type ReasonAgent = { name: string; isBuiltin?: boolean; category?: string; houseStaff?: unknown };

function whoMay(action: AgentAction, agent: ReasonAgent): string {
  // House staff have no owner or members: only the fleet roles run them.
  const houseStaff = Boolean(agent.isBuiltin || agent.category === 'builtin' || agent.houseStaff);
  switch (WHO[action]) {
    case 'operator-owner':
      return houseStaff ? 'an admin or an operator' : `an admin, an operator or ${agent.name}'s owner`;
    case 'operator-member':
      return houseStaff ? 'an admin or an operator' : `an admin, an operator or someone given access to ${agent.name}`;
    case 'operator':
      return 'an admin or an operator';
    case 'admin-owner':
      return houseStaff ? 'an admin' : `an admin or ${agent.name}'s owner`;
    default:
      return 'an admin';
  }
}

/** Whether this person may take this action on this agent. */
export function mayOnAgent(w: Whoami | null | undefined, action: AgentAction, agentId: string): boolean {
  return holdsOn(w, ACTION_PRIVILEGE[action], agentId);
}

const orList = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}`);

/** The one-line reason shown beside a button the person may not use, e.g. "Only an admin or an operator can wake Factory Manager." */
export function cannotReason(action: AgentAction, agent: ReasonAgent): string {
  return cannotReasons([action], agent);
}

/** One line for every action the person may not take on this agent, grouped by who may: "Only an admin or an operator can wake or reset Ada." */
export function cannotReasons(actions: ReadonlyArray<AgentAction>, agent: ReasonAgent): string {
  const groups = new Map<string, string[]>();
  for (const a of actions) {
    const who = whoMay(a, agent);
    const verbs = groups.get(who) ?? [];
    if (!verbs.includes(ACTION_VERB[a])) verbs.push(ACTION_VERB[a]);
    groups.set(who, verbs);
  }
  return [...groups].map(([who, verbs]) => `Only ${who} can ${orList(verbs)} ${agent.name}.`).join(' ');
}
