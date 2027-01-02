/**
 * §6.20 AS6 (GAP-540): which add-ons an agent may call, and the factory's signed word for who is calling.
 *
 * An action counts when an admin granted it in the agent's policy, the agent's own definition or an adopted skill
 * declares it (E8), and the add-on is installed. All three are read again for every call.
 */
import type http from 'node:http';
import { addonActionKey, addonOfRoute, addonRoute, type AddonAction, type AddonGrants } from '@beercanlabs/factory-contract';
import { addonAssertionIssuer, mintAddonAssertion } from '@beercanlabs/factory-auth';
import { isTerminal, type Run } from '@beercanlabs/factory-property-manager';
import type { AgentPolicy } from '@beercanlabs/factory-gatekeeper/policy';
import { json, readJson, requirePrivilege, type FactoryState } from './app.js';
import { addonsOf, reprobeAddon } from './addons.js';
import { ensureAsKeys } from './as-discovery.js';
import { recordConfig } from './config-store.js';
import { effectiveAgentSkillActionHolds } from './skills.js';
import { budgetHolder } from './subagents.js';

/** What the gatekeeper-egress is told about one add-on a run may call. */
export type RunAddon = { name: string; port: number; running: boolean; actions: AddonAction[] };

/** Every add-on action the agent declares, by add-on and action; true when a declaration asks for a person's approval. */
function declaredActions(state: FactoryState, agentId: string): Map<string, Map<string, boolean>> {
  const out = new Map<string, Map<string, boolean>>();
  const add = (name: string, a: { method: string; path: string; hold?: boolean }) => {
    const of = out.get(name) ?? new Map<string, boolean>();
    const key = addonActionKey(a);
    of.set(key, Boolean(a.hold) || of.get(key) === true);
    out.set(name, of);
  };
  const agent = state.agents.get(agentId);
  // An agent made from a configuration declares through its skills; what a repository once declared no longer describes it.
  if (agent && agent.createdFrom !== 'configuration') {
    for (const [name, d] of Object.entries(agent.egress?.addons ?? {})) for (const a of d.actions) add(name, a);
  }
  for (const a of effectiveAgentSkillActionHolds(state, agentId)) {
    const name = addonOfRoute(a.route);
    if (name) add(name, a);
  }
  return out;
}

/** The actions in force for an agent. Only a policy of its own grants any, never the factory-wide fallback (E7). */
export function addonGrants(state: FactoryState, agentId: string): AddonGrants {
  const granted = state.policies.has(agentId) ? state.policies.get(agentId).addons : undefined;
  if (!granted) return {};
  const declared = declaredActions(state, agentId);
  const out: AddonGrants = {};
  for (const [name, g] of Object.entries(granted)) {
    const of = declared.get(name);
    if (!of || !addonsOf(state).has(name)) continue;
    // E9: an approval either side asks for is asked for.
    const actions = g.actions.filter((a) => of.has(addonActionKey(a))).map((a) => ({ ...a, hold: a.hold || of.get(addonActionKey(a)) === true }));
    if (actions.length) out[name] = { actions };
  }
  return out;
}

/** The same, for one run. A helper run and a skill's smoke run reach no add-on, whatever their agent is granted. */
export function addonsForRun(state: FactoryState, run: Run): RunAddon[] {
  if (run.trigger === 'smoke' || budgetHolder(run).parent || state.agents.get(run.agentId)?.ephemeral) return [];
  return Object.entries(addonGrants(state, run.agentId)).map(([name, g]) => {
    const record = addonsOf(state).get(name)!;
    // The recorded state is as old as the last look; one that was down is looked at again, without holding this call.
    if (record.state === 'failed') reprobeAddon(state, name);
    return { name, port: record.port, running: record.state !== 'failed', actions: g.actions };
  });
}

/**
 * Why a policy's add-on grants cannot be stored, or undefined. Only what is new is judged, so an unrelated change still
 * saves after a skill that declared an action is gone (the grant is already without effect).
 */
export function addonGrantProblem(state: FactoryState, agentId: string, next: AgentPolicy): { error: string; addon: string; message: string; method?: string; path?: string } | undefined {
  const current = state.policies.has(agentId) ? (state.policies.get(agentId).addons ?? {}) : {};
  let declared: ReturnType<typeof declaredActions> | undefined;
  for (const [name, g] of Object.entries(next.addons ?? {})) {
    const had = new Set((Object.hasOwn(current, name) ? current[name]!.actions : []).map(addonActionKey));
    for (const a of g.actions) {
      if (had.has(addonActionKey(a))) continue;
      if (!addonsOf(state).has(name)) return { error: 'addon_not_installed', addon: name, message: `no add-on "${name}" is installed` };
      declared ??= declaredActions(state, agentId);
      if (!declared.get(name)?.has(addonActionKey(a))) {
        return { error: 'addon_action_not_declared', addon: name, method: a.method, path: a.path, message: `neither ${agentId}'s definition nor a skill it has adopted declares ${a.method} ${a.path} on ${addonRoute(name)} (E8)` };
      }
    }
  }
  return undefined;
}

/**
 * Takes every grant for this add-on out of every agent's policy, so another product under the same name starts with
 * none. The policies change before anything is awaited.
 */
export async function removeAddonGrants(state: FactoryState, name: string, actor: string): Promise<string[]> {
  const changed: string[] = [];
  for (const id of state.policies.ids()) {
    const policy = state.policies.get(id);
    if (!policy.addons || !Object.hasOwn(policy.addons, name)) continue;
    const { [name]: _gone, ...left } = policy.addons;
    const { addons: _all, ...rest } = policy;
    state.policies.set(id, Object.keys(left).length ? { ...rest, addons: left } : rest);
    state.ledger.append({ timestamp: new Date().toISOString(), agentId: id, type: 'action', action: 'POLICY_UPDATED', actor });
    changed.push(id);
  }
  for (const id of changed) if (state.agents.has(id)) await recordConfig(state, id, { actor, reason: `add-on ${name} removed` });
  return changed;
}

/** `POST /api/v1/gatekeeper-egress/addons/assertion`: gatekeeper-egress only. Every condition is checked here again. */
export async function handleAddonAssertion(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  if (!(path === '/api/v1/gatekeeper-egress/addons/assertion' && req.method === 'POST')) return false;
  if (!(await requirePrivilege(req, res, state, 'egress.addons.assertion'))) return true;
  res.setHeader('Cache-Control', 'no-store');
  const b = (await readJson(req)) as Record<string, unknown> | undefined;
  const { runId, agentId, addon } = b ?? {};
  if (typeof runId !== 'string' || typeof agentId !== 'string' || typeof addon !== 'string') return json(res, 400, { error: 'invalid_request', message: 'runId, agentId and addon are required' }), true;
  const keys = await ensureAsKeys(state);
  // Nothing is awaited between these checks and the signature's inputs.
  const run = state.runs.get(runId);
  const agent = run ? state.agents.get(run.agentId) : undefined;
  if (!run || !agent || run.agentId !== agentId || isTerminal(run.state)) return json(res, 403, { error: 'run_not_live' }), true;
  if (agent.state === 'ISOLATED') return json(res, 403, { error: 'isolated' }), true;
  if (agent.state === 'PAUSED') return json(res, 503, { error: 'paused' }), true;
  if (run.state === 'BLOCKED_UNHEALTHY') return json(res, 503, { error: 'unhealthy' }), true;
  const granted = addonsForRun(state, run).find((a) => a.name === addon);
  if (!granted) return json(res, 403, { error: 'addon_not_granted' }), true;
  if (!granted.running) return json(res, 503, { error: 'addon_unavailable' }), true;
  const { assertion, jti } = await mintAddonAssertion(keys, { agentId, runId, addon, issuer: addonAssertionIssuer(state.consoleBaseUrl) });
  json(res, 200, { assertion, jti });
  return true;
}
