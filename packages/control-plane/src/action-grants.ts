/**
 * E11 (GAP-070): which actions an agent may take at each connected system.
 *
 * An action counts when a policy owner approved it in the agent's policy, the agent's own definition or a skill it has
 * adopted still declares it (E8), and the policy allows the system. All three are read again for every run context, so
 * the gatekeeper-egress applies a change without a redeploy.
 */
import type http from 'node:http';
import { actionKey, addonOfRoute, grantedActionsSchema, type ActionGrant, type ActionGrants, type GrantedAction } from '@beercanlabs/factory-contract';
import { authorize, type SkillActionHoldRule } from '@beercanlabs/factory-bouncer';
import type { Principal } from '@beercanlabs/factory-auth';
import type { Run } from '@beercanlabs/factory-property-manager';
import type { AgentPolicy } from '@beercanlabs/factory-gatekeeper/policy';
import { isHouseStaffId, SYSTEM_SERVICE_IDS } from '@beercanlabs/factory-registrar';
import { effectiveGrantsForActor, json, readJson, requirePrivilege, type FactoryState } from './app.js';
import { changeReason, recordConfig } from './config-store.js';
import { effectiveAgentSkillActionHolds } from './skills.js';
import type { PolicyChanges } from './policy-undo.js';
import { budgetHolder } from './subagents.js';

/** What the factory's own runtime sends for every agent that answers people on Discord. */
const CHANNEL_ACTIONS: SkillActionHoldRule[] = [
  { actionId: 'post-message', route: 'discord', method: 'POST', path: '/channels/{channelId}/messages', hold: false },
  { actionId: 'open-direct-message', route: 'discord', method: 'POST', path: '/users/@me/channels', hold: false },
];

/** The model API and add-ons are granted by their own rules (E5, AS6). */
const hasOwnRule = (route: string) => route === 'models' || addonOfRoute(route) !== undefined;

/** Every action the agent declares, in its own definition or through a skill it has adopted. A declaration grants nothing. */
export function declaredActions(state: FactoryState, agentId: string): SkillActionHoldRule[] {
  const agent = state.agents.get(agentId);
  // An agent made from a configuration declares through its skills; what a repository once declared no longer describes it.
  const own = agent && agent.createdFrom !== 'configuration' ? (agent.egress?.actions ?? []) : [];
  return [
    ...own.map((a) => ({ actionId: a.id, route: a.route, method: a.method, path: a.path, hold: a.hold })),
    ...effectiveAgentSkillActionHolds(state, agentId),
    ...CHANNEL_ACTIONS,
  ].filter((a) => !hasOwnRule(a.route));
}

/** The same, by system and action. When two declare one action, either's hold holds it (E9). */
function declaredBySystem(state: FactoryState, agentId: string): Map<string, Map<string, SkillActionHoldRule>> {
  const out = new Map<string, Map<string, SkillActionHoldRule>>();
  for (const a of declaredActions(state, agentId)) {
    const of = out.get(a.route) ?? new Map<string, SkillActionHoldRule>();
    const had = of.get(actionKey(a));
    of.set(actionKey(a), had ? { ...had, hold: had.hold || a.hold } : a);
    out.set(a.route, of);
  }
  return out;
}

/** Only a policy of the agent's own grants anything, never the factory-wide fallback (E7). */
function stored(state: FactoryState, agentId: string): ActionGrants {
  return (state.policies.has(agentId) ? state.policies.get(agentId).actionGrants : undefined) ?? {};
}
const grantOf = (grants: ActionGrants, system: string): ActionGrant | undefined => (Object.hasOwn(grants, system) ? grants[system] : undefined);

/** The actions in force for an agent at the systems in `routes`. */
export function actionGrants(state: FactoryState, agentId: string, routes: readonly string[] = []): SkillActionHoldRule[] {
  const grants = stored(state, agentId);
  const declared = declaredBySystem(state, agentId);
  return routes.flatMap((route) =>
    (grantOf(grants, route)?.actions ?? []).flatMap((g) => {
      const d = declared.get(route)?.get(actionKey(g));
      return d ? [{ ...d, hold: d.hold || g.hold === true }] : [];
    }),
  );
}

/** The factory's own agents keep their own rules. */
export function hasActionGrants(state: FactoryState, agentId: string): boolean {
  const agent = state.agents.get(agentId);
  return !isHouseStaffId(agentId) && !(agent?.isBuiltin || agent?.category === 'builtin' || SYSTEM_SERVICE_IDS.has(agentId));
}

/**
 * What the gatekeeper-egress is told for one run: every action it may take at `routes`, or undefined for the factory's
 * own agents. A helper has no grant of its own and gets no more than its parent's. The smoke test of an approved skill
 * may take the actions that skill declares.
 */
export function actionGrantsForRun(state: FactoryState, run: Run, routes: readonly string[] | undefined): SkillActionHoldRule[] | undefined {
  const { agentId } = budgetHolder(run);
  if (!hasActionGrants(state, agentId)) return undefined;
  const granted = actionGrants(state, agentId, routes);
  if (run.trigger !== 'smoke') return granted;
  const smoked = (run.input as { smokeRoutes?: unknown } | undefined)?.smokeRoutes;
  const smokeRoutes = Array.isArray(smoked) ? smoked : [];
  return [...granted, ...declaredActions(state, agentId).filter((a) => a.skillId && smokeRoutes.includes(a.route))];
}

/** The name of the credential the gatekeeper-egress adds for a system, never its value (S1). */
function credentialOf(state: FactoryState, system: string): string | undefined {
  const route = state.systems?.activeRoutes().find((r) => r.id === system);
  return route?.credential?.secret ?? route?.connection;
}

function newGrant(state: FactoryState, system: string, actions: GrantedAction[], actor: string): ActionGrant {
  const credential = credentialOf(state, system);
  return { actions, ...(credential ? { credential } : {}), approvedBy: actor, approvedAt: new Date().toISOString() };
}

const plain = (a: { method: string; path: string }): GrantedAction => ({ method: a.method, path: a.path });

function withGrants(policy: AgentPolicy, grants: ActionGrants): AgentPolicy {
  const { actionGrants: _old, ...rest } = policy;
  return Object.keys(grants).length ? { ...rest, actionGrants: grants } : rest;
}

/** Drops the grants for systems the policy no longer allows, so allowing one again asks again. */
export function pruneActionGrants(policy: AgentPolicy): AgentPolicy {
  return withGrants(policy, Object.fromEntries(Object.entries(policy.actionGrants ?? {}).filter(([system]) => policy.routes.includes(system))));
}

/**
 * The policy to store when a policy owner sets one: allowing a system approves the actions declared there now. What was
 * approved before stays as it was, and an action declared later waits for its own approval.
 */
export function approveNewSystems(state: FactoryState, agentId: string, next: AgentPolicy, actor: string): AgentPolicy {
  const had = state.policies.has(agentId) ? state.policies.get(agentId).routes ?? [] : [];
  const grants = stored(state, agentId);
  const declared = declaredBySystem(state, agentId);
  const out: ActionGrants = {};
  for (const system of next.routes) {
    const kept = had.includes(system) ? grantOf(grants, system) : undefined;
    const asked = [...(declared.get(system)?.values() ?? [])];
    if (kept) out[system] = kept;
    else if (!had.includes(system) && asked.length && hasActionGrants(state, agentId)) out[system] = newGrant(state, system, asked.map(plain), actor);
  }
  return withGrants(next, out);
}

/**
 * Approves the actions one skill declares at the systems the agent may already use, when the person adopting it may set
 * policy: that adoption is the approval. From anyone else the actions wait for a policy owner.
 */
export function approveSkillActions(state: FactoryState, agentId: string, skillId: string, principal: Principal, changes?: PolicyChanges): void {
  if (!state.policies.has(agentId) || !hasActionGrants(state, agentId)) return;
  const { actor } = principal;
  const held = effectiveGrantsForActor(state, principal.onBehalfOf ?? actor);
  if (!authorize({ principal, privilege: 'policy.set', ...(held.ok && held.grants ? { resource: { grants: held.grants } } : {}) }).allowed) return;
  const policy = state.policies.get(agentId);
  const grants = { ...(policy.actionGrants ?? {}) };
  let changed = false;
  for (const system of policy.routes ?? []) {
    const have = grantOf(grants, system)?.actions ?? [];
    const keys = new Set(have.map(actionKey));
    const added = declaredActions(state, agentId).filter((a) => a.skillId === skillId && a.route === system && !keys.has(actionKey(a)) && keys.add(actionKey(a)));
    if (!added.length) continue;
    grants[system] = newGrant(state, system, [...have, ...added.map(plain)], actor);
    changed = true;
  }
  if (changed) store(state, agentId, withGrants(policy, grants), actor, undefined, changes);
}

function store(state: FactoryState, agentId: string, policy: AgentPolicy, actor: string, system?: string, changes?: PolicyChanges): void {
  (changes ?? state.policies).set(agentId, policy);
  state.ledger.append({ timestamp: new Date().toISOString(), agentId, type: 'action', action: 'ACTION_GRANTS_UPDATED', actor, ...(system ? { route: system } : {}) });
}

/** What a policy owner reviews: every declared action by system, with whether it is approved and whether it waits for a person. */
export function actionGrantsView(state: FactoryState, agentId: string): Record<string, unknown> {
  const routes = state.policies.has(agentId) ? state.policies.get(agentId).routes ?? [] : [];
  const grants = stored(state, agentId);
  const declared = declaredBySystem(state, agentId);
  const kindOf = new Map((state.systems?.activeRoutes() ?? []).map((r) => [r.id, r.kind]));
  const judged = (id: string) => !hasOwnRule(id) && (kindOf.get(id) ?? 'http') === 'http';
  const ids = [...new Set([...routes, ...declared.keys()])].filter((id) => judged(id) && (id !== 'discord' || routes.includes(id) || state.agents.get(agentId)?.egress?.routes.includes(id)));
  return {
    agentId,
    /** False for the factory's own agents, whose rules are the factory's. */
    applies: hasActionGrants(state, agentId),
    systems: ids.sort().map((system) => {
      const grant = grantOf(grants, system);
      const approved = new Map((grant?.actions ?? []).map((a) => [actionKey(a), a]));
      const credential = credentialOf(state, system);
      return {
        system,
        allowed: routes.includes(system),
        ...(credential ? { credential } : {}),
        ...(grant ? { approvedBy: grant.approvedBy, approvedAt: grant.approvedAt } : {}),
        actions: [...(declared.get(system)?.values() ?? [])].map((d) => ({
          id: d.actionId,
          ...(d.skillId ? { skillId: d.skillId } : {}),
          method: d.method,
          path: d.path,
          approved: routes.includes(system) && approved.has(actionKey(d)),
          hold: d.hold || approved.get(actionKey(d))?.hold === true,
          declaredHold: d.hold,
        })),
      };
    }),
  };
}

/**
 * `GET /api/v1/agents/:id/action-grants`: what is declared and what is approved.
 * `PUT` with `{ system, actions: [{ method, path, hold? }] }`: the approved actions at one system, whole. Leaving one out
 * takes it away; `hold: true` asks for a person's approval each time. Nothing undeclared can be approved, and a hold the
 * author declared cannot be taken off (E8, E9).
 */
export async function handleActionGrants(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  const match = path.match(/^\/api\/v1\/agents\/([^/]+)\/action-grants$/);
  if (match && (req.method === 'GET' || req.method === 'PUT')) {
    const principal = await requirePrivilege(req, res, state, req.method === 'GET' ? 'policy.read' : 'policy.set');
    if (!principal) return true;
    const agentId = match[1]!;
    if (!state.agents.has(agentId)) json(res, 404, { error: 'not_found' });
    else if (req.method === 'GET') json(res, 200, actionGrantsView(state, agentId));
    else await setActionGrants(state, req, res, agentId, principal.actor);
    return true;
  }
  return false;
}

async function setActionGrants(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, agentId: string, actor: string): Promise<void> {
  const body = (await readJson(req)) as { system?: unknown; actions?: unknown } | undefined;
  const system = body?.system;
  const parsed = grantedActionsSchema.safeParse(body?.actions);
  if (typeof system !== 'string' || !parsed.success) {
    return json(res, 400, { error: 'invalid_action_grants', message: `send { system, actions: [{ method, path, hold? }] }${parsed.success ? '' : `: ${parsed.error.issues[0]?.message}`}` });
  }
  if (!hasActionGrants(state, agentId)) return json(res, 409, { error: 'factory_agent', message: `${agentId} is the factory's own, so its actions are not set here` });
  // Nothing is awaited from here to the write.
  if (!state.policies.has(agentId) || !(state.policies.get(agentId).routes ?? []).includes(system) || hasOwnRule(system)) {
    return json(res, 409, { error: 'system_not_allowed', system, message: `${agentId}'s policy does not allow ${system}. Allow it first; that approves the actions declared there` });
  }
  const declared = declaredBySystem(state, agentId).get(system);
  for (const a of parsed.data) {
    const d = declared?.get(actionKey(a));
    if (!d) return json(res, 422, { error: 'action_not_declared', system, method: a.method, path: a.path, message: `neither ${agentId}'s definition nor a skill it has adopted declares ${a.method} ${a.path} on ${system} (E8)` });
    if (d.hold && a.hold === false) return json(res, 422, { error: 'hold_declared', system, method: a.method, path: a.path, message: `the author declared that ${a.method} ${a.path} waits for a person; that can only be changed in a new version (E9)` });
  }
  const policy = state.policies.get(agentId);
  const { [system]: _old, ...others } = policy.actionGrants ?? {};
  // The declared hold always counts, so only one the admin adds is kept.
  const actions = parsed.data.map((a) => ({ ...plain(a), ...(a.hold && !declared!.get(actionKey(a))!.hold ? { hold: true } : {}) }));
  store(state, agentId, withGrants(policy, { ...others, [system]: newGrant(state, system, actions, actor) }), actor, system);
  await recordConfig(state, agentId, { actor: actor, reason: changeReason(req, `actions on ${system} approved`) });
  json(res, 200, actionGrantsView(state, agentId));
}

/** A reserved policy id, so it is never an agent's and never pruned. */
const UPGRADED = '__action-grants__';
/** The actor on what the upgrade approved. */
const UPGRADE = 'migration:action-grants';

/**
 * Once, on the first start with action grants: an agent that already works keeps what was approved. A system its policy
 * allows and an action its approved definition or skills declare there were both approved, so together they are its
 * first grant. Anything it does that nothing declares is refused from now on and shows in the undeclared actions report.
 */
export function grantExistingAgentsOnce(state: FactoryState): string[] {
  if (state.policies.has(UPGRADED)) return [];
  const granted: string[] = [];
  for (const agentId of state.agents.keys()) {
    if (!state.policies.has(agentId) || !hasActionGrants(state, agentId) || state.policies.get(agentId).actionGrants) continue;
    const policy = state.policies.get(agentId);
    const declared = declaredBySystem(state, agentId);
    const grants: ActionGrants = {};
    for (const system of policy.routes ?? []) {
      const asked = [...(declared.get(system)?.values() ?? [])];
      if (asked.length) grants[system] = newGrant(state, system, asked.map(plain), UPGRADE);
    }
    if (!Object.keys(grants).length) continue;
    store(state, agentId, withGrants(policy, grants), UPGRADE);
    granted.push(agentId);
  }
  state.policies.set(UPGRADED, { routes: [] });
  return granted;
}
