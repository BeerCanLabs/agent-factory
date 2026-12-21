/**
 * E7-S10 (#1221): first-run actions for an agent delegated `factory.setup`.
 *
 * POST /api/v1/runs/:id/setup-action { op: <route operationId>, params?: {path/query values}, body?: {...}, confirmationId? }.
 * The agent acts for the verified person it is talking to, with that person's privileges. A risky action (the admin-edited
 * `riskyOps`, `riskyOpsFor`) answers 202 `confirmation_required` with a card first and runs only after the person confirms;
 * an ordinary action runs at once. The read `get_first_run_steps` is offered so a run can see which first-run steps are done.
 * Admitting the Manager and the Agent Builder (admit_factory_manager, admit_agent_builder) is offered; the story's role/grant variants beyond assign_agent_role and create_grant are deferred. A person without the role gets the route's own 403, passed back unchanged.
 */
import type http from 'node:http';
import { authorize } from '@beercanlabs/factory-bouncer';
import { payloadHash } from '@beercanlabs/factory-ledger';
import type { Principal } from '@beercanlabs/factory-auth';
import type { Run } from '@beercanlabs/factory-property-manager';
import { effectiveGrantsForActor, json, readJson, type FactoryState } from './app.js';
import { delegatedOpsOf } from './agent-creation.js';
import { resolveHumanCaller } from './agent-builder.js';
import { confirmationGate } from './delegated-actions.js';
import { createInProcessRequest, dispatchInProcess, redactBody } from './mcp.js';
import { CONTROL_PLANE_ROUTES } from './route-registry.js';

/** The operations this route will run: the first-run path, by route operationId. Nothing else is reachable through it. */
export const SETUP_ACTION_OPS: readonly string[] = [
  'get_first_run_steps',
  'admit_catalog_model',
  'set_default_model',
  'probe_model',
  'set_spend_budgets',
  'allocate_agent_budget',
  'allocate_submission_budget',
  'set_registry_agent_budget',
  'assign_agent_role',
  'create_principal',
  'create_grant',
  'set_idp_config',
  'set_idp_group_mappings',
  'admit_factory_manager',
  'admit_agent_builder',
];

/**
 * GAP-409 / GAP-416: after house staff is set up, Chuck guides budgets, budget approvers, and roles.
 * He reads the current values first. Reads are never risky. Writes reuse the Manager's existing setup actions.
 * Models, sign-in, and house-staff admission stay with the Manager.
 */
export const FINLEY_SETUP_OPS: readonly string[] = [
  'get_spend_budgets',
  'list_grants',
  'list_principals',
  'list_agents',
  'get_agent_policy',
  'get_agent_roles',
  'get_agent_role_assignments',
  'set_spend_budgets',
  'allocate_agent_budget',
  'allocate_submission_budget',
  'set_registry_agent_budget',
  'assign_agent_role',
  'create_principal',
  'create_grant',
];

/** The setup-action operations this house-staff (or other delegated) agent may run. */
export function setupActionOpsFor(agentId: string): readonly string[] {
  return agentId.toLowerCase() === 'finley' ? FINLEY_SETUP_OPS : SETUP_ACTION_OPS;
}

/** The names of the people holding a fleet admin grant, read server-side so a person with no role can be told who to ask. */
export function adminNamesOf(state: FactoryState): string[] {
  try {
    const names = new Set<string>();
    for (const g of state.grants?.list({ scopeKind: 'fleet' }) ?? []) {
      if (g.role !== 'admin' || g.state === 'pending-revoked') continue;
      const person = g.subject.startsWith('user:') ? state.principals?.get(g.subject) : undefined;
      names.add(person?.displayName || g.subject.replace(/^user:/, ''));
    }
    return [...names].sort();
  } catch {
    return [];
  }
}

/** True when the person holds any role: a principal role, a fleet-wide privilege, or any effective grant. */
function holdsAnyRole(state: FactoryState, caller: Principal): boolean {
  if (authorize({ principal: caller, privilege: 'grants.manage' as never }).allowed) return true;
  if (Array.isArray((caller as { roles?: unknown }).roles) && (caller as { roles: unknown[] }).roles.length > 0) return true;
  const g = effectiveGrantsForActor(state, caller.actor);
  return g.ok && Array.isArray(g.grants) && g.grants.length > 0;
}

type Route = { operationId?: string; method: string; pattern: string; privilege?: string | readonly string[] };

export async function handleSetupAction(state: FactoryState, run: Run, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (!delegatedOpsOf(state, run.agentId).includes('factory.setup')) {
    json(res, 403, { error: 'forbidden', message: 'route is restricted to agents delegated factory.setup' });
    return;
  }
  const caller = resolveHumanCaller(state, run);
  if (!caller) {
    json(res, 403, { error: 'caller_required', message: 'first-run actions need a verified human caller' });
    return;
  }
  const input = ((await readJson(req)) ?? {}) as Record<string, unknown>;
  const op = typeof input.op === 'string' ? input.op.trim() : '';
  const allowed = setupActionOpsFor(run.agentId);
  const route = allowed.includes(op) ? (CONTROL_PLANE_ROUTES as readonly Route[]).find((r) => r.operationId === op) : undefined;
  if (!route) {
    json(res, 400, { error: 'unknown_op', message: `op must be one of: ${allowed.join(', ')}` });
    return;
  }
  // The person's own privileges decide, before any card is drawn: no role, no card, just the refusal to relay.
  // A route may declare several privileges (any one admits the person); a single one is the common case.
  const needed = route.privilege === undefined ? [] : Array.isArray(route.privilege) ? [...route.privilege] : [route.privilege as string];
  const refuse = (reason: string): void =>
    json(res, 403, { error: 'forbidden', reason, admins: adminNamesOf(state), message: 'the person has no role for this; do not retry. Tell them the people in admins are who to ask.' });
  if (needed.length > 0 && !needed.some((privilege) => authorize({ principal: caller, privilege: privilege as never }).allowed)) {
    refuse(`${needed.join(' or ')} required`);
    return;
  }
  // create_grant has no route privilege (its handler scopes by what the person holds), so a person holding no role at all is refused here.
  if (op === 'create_grant' && !holdsAnyRole(state, caller)) {
    refuse('a role is required');
    return;
  }
  const params = input.params && typeof input.params === 'object' ? (input.params as Record<string, unknown>) : {};
  const body = input.body && typeof input.body === 'object' && !Array.isArray(input.body) ? (input.body as Record<string, unknown>) : undefined;
  let url = route.pattern;
  for (const m of route.pattern.match(/:[a-zA-Z0-9_]+/g) ?? []) {
    const v = params[m.slice(1)];
    if (typeof v !== 'string' || !v || /[/\\]|\.\./.test(v)) {
      json(res, 400, { error: 'missing_path_parameter', message: `params.${m.slice(1)} is required` });
      return;
    }
    url = url.replace(m, encodeURIComponent(v));
  }
  // The gate hashes the whole call, so the confirmed call must repeat op, params and body identically.
  const gateBody: Record<string, unknown> = { op, params, ...(body ? { body } : {}), ...(typeof input.confirmationId === 'string' ? { confirmationId: input.confirmationId } : {}) };
  if (!confirmationGate(state, run, 'factory.setup', op, gateBody, caller, res)) return;

  // Any params that are not path values go on the query string (scalars only).
  const pathNames = new Set((route.pattern.match(/:[a-zA-Z0-9_]+/g) ?? []).map((m) => m.slice(1)));
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (pathNames.has(k)) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') query.append(k, String(v));
  }
  if ([...query].length) url += `?${query.toString()}`;
  const inReq = createInProcessRequest({ method: route.method, url, body: body ? JSON.stringify(body) : route.method === 'GET' ? undefined : '{}' });
  const out = await dispatchInProcess(state, inReq, caller, 'setup-action');
  state.ledger.append({
    timestamp: new Date().toISOString(),
    agentId: run.agentId,
    type: 'action',
    action: 'SETUP_ACTION_RUN',
    actor: `agent:${run.agentId}`,
    onBehalfOf: caller.actor,
    requestId: run.runId,
    payloadSha256: payloadHash({ op, status: out.statusCode }),
  });
  let parsed: unknown = out.body;
  try { parsed = JSON.parse(out.body); } catch { /* keep the text */ }
  // Same redaction as the MCP path: credential material from a first-run op never reaches the model or the run logs.
  json(res, out.statusCode, redactBody(parsed, state.secretValues) as Record<string, unknown>);
}
