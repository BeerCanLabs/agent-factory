/**
 * #962: confirmation for delegated factory operations.
 *
 * An agent whose own policy delegates an operation set (`agents.build`, `skills.build`) acts for the verified person it
 * is talking to, with that person's privileges. Reads and ordinary changes run at once. A risky operation (the
 * admin-edited risk classification, `riskyOpsFor`) never runs on the agent's word alone: the first call records a
 * pending action and answers 202 `confirmation_required` with a card the chat UI renders (summary, op, expiry). The person confirms or declines it with their own session on
 * `POST /api/v1/agents/:id/pending-actions/:actionId` ({decision}); an agent cannot (the route is console/CLI only and
 * the decider must be the person the action was drafted for). The agent then repeats the identical call with
 * `confirmationId`, and the operation runs once, still checked against the person's privileges at that moment.
 * Operations that loosen access keep routing to Approvals inside the operation itself (skill adoption requests on
 * publish, system proposals). Every step is ledgered as the agent on behalf of the person:
 * DELEGATED_ACTION_RUN (an ordinary change), _PENDING, _CONFIRMED, _DECLINED, _EXECUTED, _REFUSED.
 *
 * The legacy built-in `agent-builder` / `skill-builder` ids, holding a set only by their id, keep their current flow.
 * Pending actions live in memory for PENDING_TTL_MS; a restart drops them and the agent asks again.
 */
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { payloadHash } from '@beercanlabs/factory-ledger';
import type { Principal } from '@beercanlabs/factory-auth';
import { DEFAULT_RISKY_OPS, GLOBAL_POLICY_ID, type DelegatedOpSet } from '@beercanlabs/factory-gatekeeper/policy';
import type { Run } from '@beercanlabs/factory-property-manager';
import { json, type FactoryState } from './app.js';
import { CONTROL_PLANE_ROUTES } from './route-registry.js';

export const PENDING_TTL_MS = 30 * 60 * 1000;
export const MAX_PENDING_PER_ACTOR = 20;

/**
 * The risk classification in force for an agent: the admin-edited global `riskyOps` (DEFAULT_RISKY_OPS until an admin
 * sets one), plus anything the agent's own policy adds. An agent's policy can only add, never remove.
 */
export function riskyOpsFor(state: FactoryState, agentId: string): Set<string> {
  const global = state.policies.has(GLOBAL_POLICY_ID) ? state.policies.get(GLOBAL_POLICY_ID).riskyOps : undefined;
  const own = state.policies.has(agentId) ? state.policies.get(agentId).riskyOps : undefined;
  return new Set([...(Array.isArray(global) ? global : DEFAULT_RISKY_OPS), ...(Array.isArray(own) ? own : [])]);
}

export type PendingActionState = 'pending' | 'confirmed' | 'declined' | 'executed' | 'expired';

export interface PendingAction {
  id: string;
  agentId: string;
  runId: string;
  actor: string;
  set: DelegatedOpSet;
  op: string;
  summary: string;
  bodySha256: string;
  state: PendingActionState;
  createdAt: string;
  expiresAt: string;
  decidedAt?: string;
}

const stores = new WeakMap<FactoryState, Map<string, PendingAction>>();

function storeOf(state: FactoryState): Map<string, PendingAction> {
  let s = stores.get(state);
  if (!s) {
    s = new Map();
    stores.set(state, s);
  }
  const now = Date.now();
  for (const [id, a] of s) {
    if ((a.state === 'pending' || a.state === 'confirmed') && Date.parse(a.expiresAt) <= now) a.state = 'expired';
    if (a.state !== 'pending' && a.state !== 'confirmed' && Date.parse(a.expiresAt) + PENDING_TTL_MS <= now) s.delete(id);
  }
  return s;
}

/** The public card for a pending action: what the chat UI shows. Never the request body. */
export function actionCard(a: PendingAction): Record<string, unknown> {
  return {
    id: a.id,
    agentId: a.agentId,
    op: a.op,
    set: a.set,
    summary: a.summary,
    state: a.state,
    createdAt: a.createdAt,
    expiresAt: a.expiresAt,
    ...(a.decidedAt ? { decidedAt: a.decidedAt } : {}),
  };
}

function bodyHash(body: Record<string, unknown>): string {
  const { confirmationId: _c, ...rest } = body;
  return payloadHash(rest);
}

function ledger(state: FactoryState, action: string, a: PendingAction, actor: string): void {
  state.ledger.append({
    timestamp: new Date().toISOString(),
    agentId: a.agentId,
    type: 'action',
    action,
    actor,
    onBehalfOf: a.actor,
    requestId: a.runId,
    payloadSha256: payloadHash({ pendingActionId: a.id, set: a.set, op: a.op, bodySha256: a.bodySha256 }),
  });
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/** A one-line, factual description of what the operation will do, for the confirmation card. */
export function summarize(op: string, body: Record<string, unknown>): string {
  const spec = body.spec && typeof body.spec === 'object' ? (body.spec as Record<string, unknown>) : {};
  if (op === 'publish') {
    const skills = Array.isArray(spec.skills) ? spec.skills.length : 0;
    return `Create agent "${str(spec.id) || '?'}"${str(spec.name) ? ` (${str(spec.name)})` : ''}${skills ? ` and request ${skills} skill adoption(s)` : ''}`;
  }
  if (op === 'register_package') {
    const files = body.files && typeof body.files === 'object' ? (body.files as Record<string, unknown>) : {};
    const yaml = typeof files['skill.yaml'] === 'string' ? (files['skill.yaml'] as string) : '';
    const field = (k: string) => yaml.match(new RegExp(`^${k}:\\s*["']?([^"'\\n]+)`, 'm'))?.[1]?.trim();
    const id = field('id');
    const what = id ? ` ${id}${field('version') ? `@${field('version')}` : ''}${field('description') ? ` (${field('description')!.slice(0, 120)})` : ''}` : '';
    return `Register skill package${what} for your own use`;
  }
  if (op === 'attach_skill') return `Attach skill ${str(body.skillId) || '?'}@${str(body.version) || '?'} to agent ${str(body.agentId) || '?'}`;
  if (op === 'propose_system') return `Propose external system ${str(body.domain) || str(body.url) || str(body.name) || '?'} for admin approval`;
  const route = (CONTROL_PLANE_ROUTES as readonly { operationId?: string; summary?: string }[]).find((r) => r.operationId === op);
  const base = route?.summary ? `${route.summary} (${op})` : `Run ${op}`;
  // A first-run call carries its params and body: the card states the amounts, subjects, roles and providers it will use.
  if (body.op === op) {
    const details = [...describeFields(body.params), ...describeFields(body.body)];
    if (details.length) return `${base}: ${details.join(', ')}`.slice(0, 600);
  }
  return base;
}

const SENSITIVE_KEY = /secret|token|password|credential|api[-_]?key|private/i;

/** One array element: scalars as-is, objects as their scalar values joined with ':' (a group-role mapping reads `group:role`); credential-like fields are hidden. */
function describeElement(x: unknown): string {
  if (x && typeof x === 'object' && !Array.isArray(x)) {
    return Object.entries(x as Record<string, unknown>)
      .filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v))
      .map(([k, v]) => (SENSITIVE_KEY.test(k) ? '(hidden)' : String(v).slice(0, 40)))
      .join(':');
  }
  if (x === null || typeof x === 'object' || x === undefined) return '';
  return String(x).slice(0, 40);
}

/** `key=value` pairs for the scalar fields (one level of nesting) of a first-run call; credential-like fields are never shown. */
function describeFields(v: unknown, prefix = '', depth = 0): string[] {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return [];
  const out: string[] = [];
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    const name = `${prefix}${k}`;
    if (SENSITIVE_KEY.test(k)) out.push(`${name}=(hidden)`);
    else if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') out.push(`${name}=${String(val).slice(0, 80)}`);
    else if (Array.isArray(val)) out.push(`${name}=[${val.map((x) => describeElement(x)).filter(Boolean).join(' ')}]`);
    else if (depth < 1) out.push(...describeFields(val, `${name}.`, depth + 1));
  }
  return out;
}

const LEGACY_IDS: Record<DelegatedOpSet, string | undefined> = { 'agents.build': 'agent-builder', 'skills.build': 'skill-builder', 'factory.setup': undefined };

/** True when the agent holds the set through its own policy (not only as the legacy built-in id). */
function policyGranted(state: FactoryState, agentId: string, set: DelegatedOpSet): boolean {
  const list = state.policies.has(agentId) ? state.policies.get(agentId).delegatedOps : undefined;
  return Array.isArray(list) && list.includes(set);
}

/**
 * The confirmation gate, called by a delegated-operation route after the caller is resolved and before a mutation runs.
 * Returns true when the operation may run now; otherwise it has answered the request.
 */
export function confirmationGate(
  state: FactoryState,
  run: Run,
  set: DelegatedOpSet,
  op: string,
  body: Record<string, unknown>,
  caller: Principal,
  res: http.ServerResponse,
): boolean {
  if (!policyGranted(state, run.agentId, set)) {
    // The legacy built-in builder holding the set only by its id keeps its flow; no other agent reaches here without a
    // grant (the route checks delegatedOpsOf first), and if one did it is refused rather than let through.
    if (LEGACY_IDS[set] === run.agentId) return true;
    json(res, 403, { error: 'forbidden', message: `this agent is not delegated ${set}` });
    return false;
  }
  const riskySet = riskyOpsFor(state, run.agentId);
  // The first-run set is classified by the route's bare operationId (as the admin-edited list names it) or `factory.setup:<op>`.
  if (!riskySet.has(`${set}:${op}`) && !(set === 'factory.setup' && riskySet.has(op))) {
    // An ordinary change runs at once; it is still ledgered as the agent on behalf of the person.
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: run.agentId,
      type: 'action',
      action: 'DELEGATED_ACTION_RUN',
      actor: `agent:${run.agentId}`,
      onBehalfOf: caller.actor,
      requestId: run.runId,
      payloadSha256: payloadHash({ set, op, bodySha256: bodyHash(body) }),
    });
    return true;
  }
  const store = storeOf(state);
  const confirmationId = str(body.confirmationId);
  const hash = bodyHash(body);
  if (confirmationId) {
    const a = store.get(confirmationId);
    const refuse = (error: string, message: string, status = 409) => {
      if (a) ledger(state, 'DELEGATED_ACTION_REFUSED', a, `agent:${run.agentId}`);
      json(res, status, { ok: false, error, message, ...(a ? { pendingAction: actionCard(a) } : {}) });
      return false;
    };
    if (!a || a.agentId !== run.agentId || a.actor !== caller.actor) return refuse('confirmation_not_found', 'no such pending action for this agent and person', 404);
    if (a.set !== set || a.op !== op || a.bodySha256 !== hash) return refuse('confirmation_mismatch', 'the call differs from what the person confirmed; ask again');
    if (a.state === 'pending') return refuse('confirmation_pending', 'the person has not confirmed this yet');
    if (a.state !== 'confirmed') return refuse(`confirmation_${a.state}`, `the pending action is ${a.state}`);
    a.state = 'executed';
    ledger(state, 'DELEGATED_ACTION_EXECUTED', a, `agent:${run.agentId}`);
    return true;
  }
  const mine = [...store.values()].filter((a) => a.actor === caller.actor && a.state === 'pending');
  if (mine.length >= MAX_PENDING_PER_ACTOR) {
    json(res, 429, { ok: false, error: 'too_many_pending_actions', message: `at most ${MAX_PENDING_PER_ACTOR} pending actions per person` });
    return false;
  }
  const now = Date.now();
  const a: PendingAction = {
    id: `pa_${randomUUID()}`,
    agentId: run.agentId,
    runId: run.runId,
    actor: caller.actor,
    set,
    op,
    summary: summarize(op, body),
    bodySha256: hash,
    state: 'pending',
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + PENDING_TTL_MS).toISOString(),
  };
  store.set(a.id, a);
  ledger(state, 'DELEGATED_ACTION_PENDING', a, `agent:${run.agentId}`);
  json(res, 202, {
    ok: false,
    error: 'confirmation_required',
    message: 'Show the person this action and ask them to confirm it. After they confirm, repeat the identical call with confirmationId.',
    confirmationId: a.id,
    pendingAction: actionCard(a),
  });
  return false;
}

/** The person's pending actions with one agent, newest first (GET /api/v1/agents/:id/pending-actions). */
export function listPendingActions(state: FactoryState, agentId: string, actor: string): Record<string, unknown>[] {
  return [...storeOf(state).values()]
    .filter((a) => a.agentId === agentId && a.actor === actor)
    .sort((x, y) => y.createdAt.localeCompare(x.createdAt))
    .map(actionCard);
}

/** The person decides their own pending action (POST /api/v1/agents/:id/pending-actions/:actionId {decision}). */
export function decidePendingAction(
  state: FactoryState,
  agentId: string,
  actionId: string,
  decision: unknown,
  principal: Principal,
): { status: number; body: Record<string, unknown> } {
  if (decision !== 'confirm' && decision !== 'decline') return { status: 400, body: { error: 'decision must be "confirm" or "decline"' } };
  const a = storeOf(state).get(actionId);
  if (!a || a.agentId !== agentId || a.actor !== principal.actor) return { status: 404, body: { error: 'not_found' } };
  if (a.state !== 'pending') return { status: 409, body: { error: `action_${a.state}`, pendingAction: actionCard(a) } };
  a.state = decision === 'confirm' ? 'confirmed' : 'declined';
  a.decidedAt = new Date().toISOString();
  ledger(state, decision === 'confirm' ? 'DELEGATED_ACTION_CONFIRMED' : 'DELEGATED_ACTION_DECLINED', a, principal.actor);
  return { status: 200, body: { ok: true, pendingAction: actionCard(a) } };
}
