import type http from 'node:http';
import { GLOBAL_POLICY_ID, applyModelsRemoval, modelsByWorkWithout, type AgentPolicy } from '@beercanlabs/factory-gatekeeper/policy';
import { authorize, type Approval, type ChangeRequest } from '@beercanlabs/factory-bouncer';
import type { Role } from '@beercanlabs/factory-auth';
import { StateFile } from '@beercanlabs/factory-ledger';
import { registryOf } from '@beercanlabs/factory-registrar';
import { defaultModelOf, effectiveGrantsForActor, json, readJson, requirePrivilege, syncModelCatalogFromStore, type FactoryState } from './app.js';
import { clearSkillBindingsForModel } from './skill-models.js';
import { recordConfig } from './config-store.js';
import { ModelCatalogError } from './models.js';

/**
 * Restricted models (§6.9 M6, GAP-460, TSK-555). A Factory Admin may mark a catalog entry restricted; an agent may then
 * use it only while it holds a model access approval for it: one per agent and model, with the use case its owner stated,
 * decided by a Factory Admin. The request itself waits in Approvals as a factory-held change (`type: 'model-access'`);
 * this store keeps what was approved, and the warnings an agent's owners get when the factory moved their agent off a
 * model that became restricted or whose access was revoked.
 */

export type ModelAccessGrant = {
  agentId: string;
  model: string;
  useCase: string;
  requestedBy: string;
  approvedBy: string;
  approvedAt: string;
  approvalId?: string;
};

/** Why the factory moved an agent off a model (M6(3)). */
export type ModelReplacedReason = 'restricted' | 'access-revoked';

/** The warning an agent's owners read on the agent's page until they next set its models (M6(3)). */
export type ModelReplacedNotice = {
  agentId: string;
  model: string;
  /** The factory default that took its place; absent when none could (M2 unapproval transitions applied). */
  replacedBy?: string;
  reason: ModelReplacedReason;
  at: string;
  by: string;
};

type Persisted = { version: 1; grants: ModelAccessGrant[]; notices: ModelReplacedNotice[] };

export class ModelAccessStore {
  private grants: ModelAccessGrant[] = [];
  private notices: ModelReplacedNotice[] = [];

  private readonly file?: StateFile<Partial<Persisted>>;

  /** R2: a damaged file with no previous copy means no agent has access to a restricted model. */
  constructor(filePath?: string) {
    if (!filePath) return;
    this.file = new StateFile<Partial<Persisted>>(filePath, {
      parse: (raw) => {
        if (!raw || typeof raw !== 'object' || !Array.isArray((raw as Partial<Persisted>).grants)) throw new Error('it has no list of grants');
        return raw as Partial<Persisted>;
      },
    });
    const raw = this.file.read();
    this.grants = raw?.grants ?? [];
    this.notices = Array.isArray(raw?.notices) ? raw.notices : [];
  }

  has(agentId: string, model: string): boolean {
    return this.grants.some((g) => g.agentId === agentId && g.model === model);
  }

  get(agentId: string, model: string): ModelAccessGrant | undefined {
    const g = this.grants.find((x) => x.agentId === agentId && x.model === model);
    return g ? { ...g } : undefined;
  }

  /** Every grant, or one agent's, or one model's. */
  list(filter: { agentId?: string; model?: string } = {}): ModelAccessGrant[] {
    return this.grants.filter((g) => (!filter.agentId || g.agentId === filter.agentId) && (!filter.model || g.model === filter.model)).map((g) => ({ ...g }));
  }

  /** Records an approval; a second approval for the same agent and model replaces the first. */
  grant(g: ModelAccessGrant): ModelAccessGrant {
    this.file?.assertWritable();
    this.grants = this.grants.filter((x) => !(x.agentId === g.agentId && x.model === g.model));
    this.grants.push({ ...g });
    this.save();
    return { ...g };
  }

  /** Removes an agent's access; returns what was removed. */
  revoke(agentId: string, model: string): ModelAccessGrant | undefined {
    const g = this.get(agentId, model);
    if (!g) return undefined;
    this.file?.assertWritable();
    this.grants = this.grants.filter((x) => !(x.agentId === agentId && x.model === model));
    this.save();
    return g;
  }

  /** The agent is gone: its approvals and warnings go with it, so an agent later given the same id inherits nothing. */
  purgeAgent(agentId: string): ModelAccessGrant[] {
    const gone = this.list({ agentId });
    if (!gone.length && !this.notices.some((n) => n.agentId === agentId)) return gone;
    this.file?.assertWritable();
    this.grants = this.grants.filter((g) => g.agentId !== agentId);
    this.notices = this.notices.filter((n) => n.agentId !== agentId);
    this.save();
    return gone;
  }

  notice(n: ModelReplacedNotice): void {
    this.file?.assertWritable();
    this.notices.push({ ...n });
    // The latest few per agent are enough for the warning; older ones go.
    const mine = this.notices.filter((x) => x.agentId === n.agentId);
    if (mine.length > 10) {
      const drop = new Set(mine.slice(0, mine.length - 10));
      this.notices = this.notices.filter((x) => !drop.has(x));
    }
    this.save();
  }

  noticesFor(agentId: string): ModelReplacedNotice[] {
    return this.notices.filter((n) => n.agentId === agentId).map((n) => ({ ...n }));
  }

  /** The owner has set the agent's models since: the warnings have done their job. */
  clearNotices(agentId: string): void {
    if (!this.notices.some((n) => n.agentId === agentId)) return;
    this.file?.assertWritable();
    this.notices = this.notices.filter((n) => n.agentId !== agentId);
    this.save();
  }

  private save(): void {
    this.file?.write({ version: 1, grants: this.grants, notices: this.notices });
  }
}

/** Every model a policy names in its approved list, its slots or its pin. */
export function policyModels(policy: Pick<AgentPolicy, 'models' | 'currentModel' | 'primaryModel' | 'secondaryModel' | 'modelsByWork'>): string[] {
  const out = new Set<string>();
  for (const m of policy.models ?? []) out.add(m);
  for (const m of [policy.currentModel, policy.primaryModel, policy.secondaryModel, ...Object.values(policy.modelsByWork ?? {})]) if (typeof m === 'string' && m) out.add(m);
  return [...out];
}

/**
 * M6(3): the factory moves an agent off `removed`. The default takes its place in every slot it held and joins the
 * approved models; a secondary equal to the primary is cleared. With no usable default the M2 unapproval transitions
 * apply. Returns the next policy and what replaced the model (undefined when the transitions applied).
 */
export function replaceWithDefault(policy: AgentPolicy, removed: string, defaultModel: string | undefined): { policy: AgentPolicy; replacedBy?: string } {
  if (!policyModels(policy).includes(removed)) return { policy: structuredClone(policy) };
  // A choice for a kind of work (M2, GAP-552) is cleared, not replaced: that work runs on the current model.
  const clearWork = (p: AgentPolicy) => {
    const kept = modelsByWorkWithout(p.modelsByWork, new Set([removed]));
    if (kept) p.modelsByWork = kept;
    else delete p.modelsByWork;
  };
  if (!policy.models) {
    // Slots with no approved list name the model (inconsistent data): clear them so nothing names it.
    const next: AgentPolicy = structuredClone(policy);
    for (const slot of ['currentModel', 'primaryModel', 'secondaryModel'] as const) if (next[slot] === removed) delete next[slot];
    clearWork(next);
    return { policy: next };
  }
  if (!defaultModel || defaultModel === removed) {
    const next = applyModelsRemoval(policy, [removed]);
    for (const slot of ['currentModel', 'primaryModel', 'secondaryModel'] as const) if (next[slot] === removed) delete next[slot];
    return { policy: next };
  }
  const next: AgentPolicy = structuredClone(policy);
  clearWork(next);
  const models = (next.models ?? []).filter((m) => m !== removed);
  if (!models.includes(defaultModel)) models.push(defaultModel);
  next.models = models;
  // Legacy policies with no slots default both to models[0] (M2): name them, so the default lands where the model was.
  const legacyFirst = policy.currentModel === undefined && policy.primaryModel === undefined ? policy.models[0] : undefined;
  const current = policy.currentModel === undefined ? legacyFirst : policy.currentModel;
  const primary = policy.primaryModel === undefined ? legacyFirst : policy.primaryModel;
  if (current === removed) next.currentModel = defaultModel;
  else if (current !== undefined) next.currentModel = current;
  if (primary === removed) next.primaryModel = defaultModel;
  else if (primary !== undefined) next.primaryModel = primary;
  if (next.secondaryModel === removed) next.secondaryModel = defaultModel;
  if (next.secondaryModel !== undefined && next.secondaryModel === next.primaryModel) delete next.secondaryModel;
  return { policy: next, replacedBy: defaultModel };
}

// ---- the factory side: routes, checks and the moves off a model (M6) ------------------------------------------------

/** Up to this many open access requests per agent; an identical one is returned, not counted. */
const MAX_PENDING_ACCESS_REQUESTS = 10;
/** A request waits this long in Approvals before it lapses (the owner may ask again). */
export const MODEL_ACCESS_REQUEST_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_USE_CASE = 2000;

export function modelAccessOf(state: FactoryState): ModelAccessStore {
  state.modelAccess ??= new ModelAccessStore();
  return state.modelAccess;
}

export function isRestricted(state: FactoryState, model: string): boolean {
  return Boolean(state.modelStore?.getOffered(model)?.restricted ?? state.modelCatalog?.[model]?.restricted);
}

/** The restricted models this agent may use: what the gatekeeper-egress is told with each run (M6(4)). */
export function restrictedAccessFor(state: FactoryState, agentId: string): string[] {
  return modelAccessOf(state).list({ agentId }).map((g) => g.model).filter((m) => isRestricted(state, m));
}

/** M6(2): the first restricted model in `names` this agent has no access to, or undefined. */
export function restrictedWithoutAccess(state: FactoryState, agentId: string, names: Iterable<unknown>): string | undefined {
  const store = modelAccessOf(state);
  for (const n of names) {
    if (typeof n === 'string' && n && isRestricted(state, n) && !store.has(agentId, n)) return n;
  }
  return undefined;
}

export function restrictedRefusal(model: string): { status: 403; body: Record<string, unknown> } {
  return {
    status: 403,
    body: {
      error: 'model_restricted',
      model,
      message: `${model} is only for agents an admin has approved. Ask for access on the agent's Models tab first.`,
    },
  };
}

/** Whether this principal holds `models.manage` (a Factory Admin): who decides and revokes model access. */
export function canManageModels(state: FactoryState, principal: { actor: string; roles?: readonly string[] }): boolean {
  const grantRes = effectiveGrantsForActor(state, principal.actor);
  if (!grantRes.ok) return false;
  return authorize({
    principal: { actor: principal.actor, roles: (principal.roles ?? []) as Role[] },
    privilege: 'models.manage',
    ...(grantRes.grants !== undefined ? { resource: { grants: grantRes.grants } } : {}),
  }).allowed;
}

export function isModelAccessChange(a: Approval | undefined): boolean {
  return a?.kind === 'change' && a.change?.type === 'model-access';
}

/**
 * M6(3): move one agent off `model` (it became restricted, or its access was revoked): the default takes its place, or
 * the M2 transitions apply; one `POLICY_UPDATED`, a configuration version, `MODEL_REPLACED` and the owners' warning.
 */
async function moveAgentOff(state: FactoryState, agentId: string, model: string, reason: ModelReplacedReason, actor: string): Promise<boolean> {
  if (agentId === GLOBAL_POLICY_ID) return false;
  const policy = state.policies.get(agentId);
  const agent = state.agents.get(agentId);
  const recordNames = agent?.model === model || (Array.isArray(agent?.approvedModels) && agent.approvedModels.includes(model));
  if (!policyModels(policy).includes(model) && !recordNames) return false;
  const def = defaultModelOf(state);
  const usableDefault = def && !restrictedWithoutAccess(state, agentId, [def]) ? def : undefined;
  const { policy: next, replacedBy } = replaceWithDefault(policy, model, usableDefault);
  state.policies.set(agentId, next);
  // The agent's own record names a model too (smoke runs and direct messages read it): it follows the policy.
  if (agent && recordNames) {
    if (Array.isArray(agent.approvedModels)) agent.approvedModels = agent.approvedModels.filter((m) => m !== model);
    if (agent.model === model) agent.model = replacedBy ?? next.currentModel ?? next.primaryModel ?? '';
    registryOf(state).save(agent);
  }
  const at = new Date().toISOString();
  state.ledger.append({ timestamp: at, agentId, type: 'action', action: 'POLICY_UPDATED', actor });
  await recordConfig(state, agentId, { actor, reason: reason === 'restricted' ? `model ${model} restricted` : `model ${model} access revoked` });
  state.ledger.append({ timestamp: at, agentId, type: 'action', action: 'MODEL_REPLACED', actor, model, ...(replacedBy ? { replacedBy } : {}), reason });
  modelAccessOf(state).notice({ agentId, model, ...(replacedBy ? { replacedBy } : {}), reason, at, by: actor });
  return true;
}

/** `PUT /api/v1/models/:name/restricted` `{ restricted: boolean }` (models.manage). */
export async function setModelRestricted(state: FactoryState, model: string, restricted: unknown, actor: string): Promise<{ status: number; body: Record<string, unknown> }> {
  if (typeof restricted !== 'boolean') return { status: 400, body: { error: 'invalid_request', message: 'restricted must be true or false' } };
  if (!state.modelStore) return { status: 500, body: { error: 'model_store_not_configured' } };
  const entry = state.modelStore.getOffered(model);
  if (!entry) return { status: 404, body: { error: 'not_found' } };
  if (restricted && entry.credentialMode === 'subscription' && entry.scope === 'personal') {
    return { status: 409, body: { error: 'personal_model_not_restrictable', message: 'A model on a person\'s own plan is already only theirs.' } };
  }
  let changed: boolean;
  try {
    changed = state.modelStore.setRestricted(model, restricted, actor);
  } catch (err) {
    if (err instanceof ModelCatalogError) return { status: err.status, body: { error: err.code, message: err.message } };
    throw err;
  }
  syncModelCatalogFromStore(state);
  const moved: string[] = [];
  if (changed) {
    state.ledger.append({ timestamp: new Date().toISOString(), type: 'action', action: restricted ? 'MODEL_RESTRICTED' : 'MODEL_UNRESTRICTED', actor, model });
    if (restricted) {
      // A skill's binding is factory-wide, not one agent's: it is cleared, and the agent's own model serves the skill.
      clearSkillBindingsForModel(state, model, actor);
      const access = modelAccessOf(state);
      for (const agentId of new Set([...state.policies.ids(), ...state.agents.keys()])) {
        if (access.has(agentId, model)) continue;
        if (await moveAgentOff(state, agentId, model, 'restricted', actor)) moved.push(agentId);
      }
    }
  }
  return { status: 200, body: { model, restricted, changed, movedAgents: moved, ...(moved.length ? { replacedBy: defaultModelOf(state) ?? null } : {}) } };
}

/** CF4-style factory-held change, applied when a Factory Admin approves it (M6(1)). */
export function applyApprovedModelAccess(state: FactoryState, a: Approval, approvedBy: string): { status: number; body: Record<string, unknown> } {
  const c = a.change;
  if (!c || c.type !== 'model-access') return { status: 400, body: { error: 'unknown_change' } };
  if (!state.agents.get(a.agentId)) return { status: 404, body: { error: 'not_found' } };
  if (!state.modelStore?.getOffered(c.model) && !state.modelCatalog?.[c.model]) return { status: 404, body: { error: 'model_not_offered', model: c.model } };
  const g = modelAccessOf(state).grant({
    agentId: a.agentId,
    model: c.model,
    useCase: c.useCase,
    requestedBy: c.requestedBy,
    approvedBy,
    approvedAt: new Date().toISOString(),
    approvalId: a.approvalId,
  });
  state.ledger.append({ timestamp: g.approvedAt, agentId: a.agentId, type: 'action', action: 'MODEL_ACCESS_APPROVED', actor: approvedBy, model: c.model, approvalId: a.approvalId, ...(a.notes ? { notes: a.notes } : {}) });
  return { status: 200, body: { agentId: a.agentId, model: c.model, approved: true } };
}

export function ledgerModelAccessDenied(state: FactoryState, a: Approval, by: string): void {
  if (a.change?.type !== 'model-access') return;
  state.ledger.append({ timestamp: new Date().toISOString(), agentId: a.agentId, type: 'action', action: 'MODEL_ACCESS_DENIED', actor: by, model: a.change.model, approvalId: a.approvalId, ...(a.notes ? { notes: a.notes } : {}) });
}

/** The agent's model access: approvals, open requests and the owners' warnings. */
function accessView(state: FactoryState, agentId: string): Record<string, unknown> {
  const now = Date.now();
  const pending = state.approvals
    .list({ state: 'pending', kind: 'change' })
    .filter((a) => a.agentId === agentId && a.change?.type === 'model-access' && (!a.expiresAt || Date.parse(a.expiresAt) > now))
    .map((a) => ({ approvalId: a.approvalId, model: (a.change as { model: string }).model, useCase: (a.change as { useCase: string }).useCase, requestedAt: a.requestedAt, expiresAt: a.expiresAt }));
  const restricted = state.modelStore ? state.modelStore.listOffered().filter((m) => m.restricted).map((m) => m.name) : [];
  return {
    agentId,
    restrictedModels: restricted,
    access: modelAccessOf(state).list({ agentId }),
    pending,
    notices: modelAccessOf(state).noticesFor(agentId),
  };
}

/**
 * M6 routes:
 *   GET    /api/v1/model-access                        every approval (models.manage)
 *   PUT    /api/v1/models/:name/restricted             mark or unmark (models.manage)
 *   GET    /api/v1/agents/:id/model-access             the agent's access, requests and warnings (agents.models.read)
 *   POST   /api/v1/agents/:id/model-access             ask, with a use case (agents.models.set)
 *   DELETE /api/v1/agents/:id/model-access/:model      revoke (models.manage)
 */
export async function handleModelAccessRoutes(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  if (path === '/api/v1/model-access' && req.method === 'GET') {
    const principal = await requirePrivilege(req, res, state, 'models.manage');
    if (!principal) return true;
    json(res, 200, { access: modelAccessOf(state).list() });
    return true;
  }
  const restrictMatch = path.match(/^\/api\/v1\/models\/([^/]+)\/restricted$/);
  if (restrictMatch && req.method === 'PUT') {
    const principal = await requirePrivilege(req, res, state, 'models.manage');
    if (!principal) return true;
    const body = await readJson(req);
    const out = await setModelRestricted(state, decodeURIComponent(restrictMatch[1]), body.restricted, principal.actor);
    json(res, out.status, out.body);
    return true;
  }
  const revokeMatch = path.match(/^\/api\/v1\/agents\/([^/]+)\/model-access\/([^/]+)$/);
  if (revokeMatch && req.method === 'DELETE') {
    const principal = await requirePrivilege(req, res, state, 'models.manage');
    if (!principal) return true;
    const agentId = revokeMatch[1];
    const model = decodeURIComponent(revokeMatch[2]);
    const g = modelAccessOf(state).revoke(agentId, model);
    if (!g) {
      json(res, 404, { error: 'not_found' });
      return true;
    }
    state.ledger.append({ timestamp: new Date().toISOString(), agentId, type: 'action', action: 'MODEL_ACCESS_REVOKED', actor: principal.actor, model });
    const moved = isRestricted(state, model) ? await moveAgentOff(state, agentId, model, 'access-revoked', principal.actor) : false;
    json(res, 200, { agentId, model, revoked: true, moved });
    return true;
  }
  const agentMatch = path.match(/^\/api\/v1\/agents\/([^/]+)\/model-access$/);
  if (agentMatch && (req.method === 'GET' || req.method === 'POST')) {
    const agentId = agentMatch[1];
    const principal = await requirePrivilege(req, res, state, req.method === 'GET' ? 'agents.models.read' : 'agents.models.set', { agentId });
    if (!principal) return true;
    if (!state.agents.get(agentId)) {
      json(res, 404, { error: 'not_found' });
      return true;
    }
    if (req.method === 'GET') {
      json(res, 200, accessView(state, agentId));
      return true;
    }
    // An agent never asks for itself (M6(1)): a run token reaches no route here, and an agent principal is refused.
    if (principal.actor.startsWith('agent:')) {
      json(res, 403, { error: 'forbidden', message: 'Only a person asks for model access.' });
      return true;
    }
    const body = await readJson(req);
    const model = typeof body.model === 'string' ? body.model.trim() : '';
    const useCase = typeof body.useCase === 'string' ? body.useCase.trim() : '';
    if (!model) {
      json(res, 400, { error: 'invalid_request', message: 'model is required' });
      return true;
    }
    if (!useCase || useCase.length > MAX_USE_CASE) {
      json(res, 400, { error: 'use_case_required', message: `Say what the agent will use ${model} for (at most ${MAX_USE_CASE} characters).` });
      return true;
    }
    if (!isRestricted(state, model)) {
      json(res, 409, { error: 'model_not_restricted', model, message: `${model} needs no approval: choose it on the Models tab.` });
      return true;
    }
    if (modelAccessOf(state).has(agentId, model)) {
      json(res, 409, { error: 'already_approved', model });
      return true;
    }
    // One open request per agent and model: asking again returns it, whatever words were used.
    const open = state.approvals
      .list({ state: 'pending', kind: 'change' })
      .find((a) => a.agentId === agentId && a.change?.type === 'model-access' && a.change.model === model && (!a.expiresAt || Date.parse(a.expiresAt) > Date.now()));
    if (open) {
      json(res, 200, { approvalId: open.approvalId, state: open.state, model, useCase: (open.change as { useCase: string }).useCase, expiresAt: open.expiresAt });
      return true;
    }
    const change: ChangeRequest = { type: 'model-access', model, useCase, requestedBy: principal.onBehalfOf ?? principal.actor };
    // An identical open request (same model, same words, same person) is returned as is.
    const out = state.approvals.requestChange({ runId: '', agentId, change, ttlMs: MODEL_ACCESS_REQUEST_TTL_MS, maxPending: MAX_PENDING_ACCESS_REQUESTS });
    if ('limited' in out) {
      json(res, 429, { error: 'too_many_requests', message: 'This agent already has many requests waiting.' });
      return true;
    }
    if (out.created) {
      state.ledger.append({ timestamp: out.approval.requestedAt, agentId, type: 'action', action: 'MODEL_ACCESS_REQUESTED', actor: principal.actor, model, useCase, approvalId: out.approval.approvalId });
    }
    json(res, out.created ? 201 : 200, { approvalId: out.approval.approvalId, state: out.approval.state, model, useCase, expiresAt: out.approval.expiresAt });
    return true;
  }
  return false;
}
