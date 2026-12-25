// GAP-438 (d17 slice 2): what a person may do, read from the factory's whoami answer. One place every screen asks, so a
// menu item or button the person cannot use is hidden, or greyed out with a reason. Display only: the control plane still
// refuses every call the person may not make (§6.12 A2), so this never widens access. No React, so it is testable alone.
import { canManagePeople, canManageCatalogModels, canManageFactorySubscriptions, canReadAllSubscriptions, hasAnyAccess, holds, type Whoami } from './access-gate.js';
import type { ScreenId } from '../components/Sidebar.js';
import { canonicalPrincipal } from '../api/principal.js';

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

/** The fields the ownership helpers read from an agent record. */
type OwnedAgent = {
  id: string;
  name?: string;
  owners?: readonly string[];
  activeOwnerPrincipalId?: string | null;
  accountableLead?: string;
  houseStaff?: boolean;
  isBuiltin?: boolean;
  category?: string;
};

/** Part of the factory itself (gatekeeper-ingress, keymaster): an operator's System tab lists it. */
export const isBuiltinAgent = (agent: Pick<OwnedAgent, 'isBuiltin' | 'category'>): boolean => Boolean(agent.isBuiltin || agent.category === 'builtin');

/**
 * GAP-445: a factory helper (house staff: the Factory Manager, the Agent Builder and the rest). It works for the whole
 * factory, has no owner, and is listed under Factory helpers, never as anyone's agent.
 */
export const isFactoryHelper = (agent: Pick<OwnedAgent, 'houseStaff' | 'isBuiltin' | 'category'>): boolean => Boolean(agent.houseStaff) && !isBuiltinAgent(agent);

/** Who the factory says owns the agent: the personal agent's active owner, its stored owners, or a team agent's lead. */
export function agentOwners(agent: OwnedAgent): string[] {
  const all = [agent.activeOwnerPrincipalId, ...(agent.owners ?? []), agent.accountableLead].filter((x): x is string => typeof x === 'string' && x.trim() !== '');
  return [...new Set(all.map((x) => canonicalPrincipal(x)))];
}

/**
 * Whether this person owns the agent: they are its owner (active owner, owner list or team lead), or hold an owner grant
 * on it. Admins are not owners, and a factory helper has no owner.
 */
export function ownsAgent(w: Whoami | null | undefined, agent: OwnedAgent): boolean {
  if (isFactoryHelper(agent) || isBuiltinAgent(agent)) return false;
  const me = [w?.onBehalfOf, w?.principal, w?.actor].filter((x): x is string => typeof x === 'string' && x !== '').map((x) => canonicalPrincipal(x));
  if (me.length && agentOwners(agent).some((o) => me.includes(o))) return true;
  const grants = Array.isArray(w?.grants) ? (w!.grants as Array<{ role?: string; scope?: { kind?: string; id?: string } }>) : [];
  return grants.some((g) => g.scope?.kind === 'agent' && g.scope.id === agent.id && /owner|lead/.test(g.role ?? ''));
}

/** A person's name from their principal: `user:sam@example.com` reads "Sam", `user:ana.lopez` reads "Ana Lopez". */
export function personName(principal: string): string {
  const id = canonicalPrincipal(principal);
  const bare = id.includes(':') ? id.slice(id.indexOf(':') + 1) : id;
  const local = bare.includes('@') ? bare.slice(0, bare.indexOf('@')) : bare;
  const words = local.split(/[._\-\s]+/).filter(Boolean);
  return words.length ? words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ') : bare;
}

/**
 * GAP-445: the one owner label for an agent, on the Agents list and the agent page. "Your agent" only for its owner;
 * otherwise the real owner ("Owned by Sam"), "Factory helper" for house staff, "Built-in" for the factory's own parts.
 */
export function ownerLabel(w: Whoami | null | undefined, agent: OwnedAgent): { kind: 'builtin' | 'helper' | 'yours' | 'owned' | 'none'; text: string } {
  if (isBuiltinAgent(agent)) return { kind: 'builtin', text: 'Built-in' };
  if (isFactoryHelper(agent)) return { kind: 'helper', text: 'Factory helper' };
  if (ownsAgent(w, agent)) return { kind: 'yours', text: 'Your agent' };
  const names = [...new Set(agentOwners(agent).map(personName))];
  if (!names.length) return { kind: 'none', text: 'No owner yet' };
  const shown = names.length <= 2 ? names.join(' and ') : `${names[0]} and ${names.length - 1} others`;
  return { kind: 'owned', text: `Owned by ${shown}` };
}

/** The groups the Agents list and the agent picker use. Each agent is in exactly one, so the counts add up. */
export type AgentGroup = 'mine' | 'helpers' | 'others' | 'builtin';

export function agentGroup(w: Whoami | null | undefined, agent: OwnedAgent): AgentGroup {
  if (isBuiltinAgent(agent)) return 'builtin';
  if (isFactoryHelper(agent)) return 'helpers';
  return ownsAgent(w, agent) ? 'mine' : 'others';
}

/**
 * GAP-445: sees how the factory itself runs (an admin or an operator): the System tab, test fixtures, the agent program
 * and saved-login chips, the activity-log check and the setup tour. A member who owns an agent does not.
 */
export const runsFactory = (w: Whoami | null | undefined): boolean => isAdmin(w) || runsFleet(w) || Boolean(w?.roles?.includes('operator'));

/**
 * What a screen passes for "runs the factory": whoami says so, or the signed-in fleet role is operator or above. A screen
 * rendered with no whoami at all (on its own, in a test) shows as before: the console renders no screen until whoami
 * has answered (App's Gate), so a real member always has one.
 */
export const showsFactoryInternals = (w: Whoami | null | undefined, operatorRole = false): boolean => !w || runsFactory(w) || operatorRole;

/** GAP-445: may read the first-run steps (`policy.budget.read`, an admin's). The console asks only when this holds. */
export const readsFirstRunSteps = (w: Whoami | null | undefined): boolean => isAdmin(w) || holds(w, 'policy.budget.read');

/** GAP-445: may read the missing-logins counts (`credentials.outstanding.read`, an admin's). */
export const readsOutstandingLogins = (w: Whoami | null | undefined): boolean => isAdmin(w) || holds(w, 'credentials.outstanding.read');

/** The agent page's tabs, by id (the Chat tab's id is `terminal`). */
export type AgentTabId = 'terminal' | 'status' | 'models' | 'skills' | 'policy' | 'owners' | 'retire';

/**
 * GAP-445 (d6): the agent page tabs this person sees. People who run the factory see every tab. Anyone else sees Chat,
 * Status and Owners, plus Rules or Retire only where they hold that change on this agent, and Models or Skills only
 * where they hold that change fleet-wide (the approved d17 map: an owner's page is Chat and what they may use). `runs`
 * lets a screen pass its signed-in fleet role as well, for a console whose whoami carries no privileges yet.
 */
export function agentTabsFor(w: Whoami | null | undefined, agentId: string, runs: boolean = runsFactory(w)): AgentTabId[] {
  if (runs) return ['terminal', 'status', 'models', 'skills', 'policy', 'owners', 'retire'];
  const tabs: AgentTabId[] = ['terminal', 'status'];
  // An owner picks which of the factory's models their agent may use and switches between them (Dale, 2026-12-24).
  if (holdsOn(w, 'agents.models.set', agentId)) tabs.push('models');
  if (holds(w, 'skills.decide')) tabs.push('skills');
  if (holdsOn(w, 'policy.set', agentId)) tabs.push('policy');
  tabs.push('owners');
  if (holdsOn(w, 'registry.retire', agentId)) tabs.push('retire');
  return tabs;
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
  wake: 'start',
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
      return houseStaff ? 'an admin or someone who runs every agent' : `an admin, someone who runs every agent, or ${agent.name}'s owner`;
    case 'operator-member':
      return houseStaff ? 'an admin or someone who runs every agent' : `an admin, someone who runs every agent, or someone given access to ${agent.name}`;
    case 'operator':
      return 'an admin or someone who runs every agent';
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

/** The one-line reason shown beside a button the person may not use, e.g. "Only an admin or someone who runs every agent can start Factory Manager." */
export function cannotReason(action: AgentAction, agent: ReasonAgent): string {
  return cannotReasons([action], agent);
}

/** One line for every action the person may not take on this agent, grouped by who may: "Only an admin or someone who runs every agent can start or reset Ada." */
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
