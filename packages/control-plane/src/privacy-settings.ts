/**
 * Per-agent privacy-settings record, 30-day HITL loosening workflow, immediate tightening, and ledger audit (#784, GAP-374).
 *
 *   POST /api/v1/runs/:id/privacy-requests    owner-verified run asks to loosen (`unprotect` / `share`, 30-day approval)
 *                                             or immediately tighten (`protect` / `revoke`, ledgered `tightening: true`)
 *   GET  /api/v1/runs/:id/privacy-settings    owner-verified run lists applied settings + non-expired pending requests
 *
 * Stored in the control-plane data directory (`privacy-settings.json`), never inside agent notebooks (§6.6 AM2, E9, S1, E3).
 */
import http from 'node:http';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { payloadHash } from '@beercanlabs/factory-ledger';
import {
  PRIVACY_DATA_CATEGORIES,
  explicitOwnerMatches,
  type Approval,
  type ChangeRequest,
  type PrivacyDataCategory,
} from '@beercanlabs/factory-bouncer';
import { effectiveAgentKind } from '@beercanlabs/factory-registrar';
import { canonicalArchetype } from '@beercanlabs/factory-contract';
import { SYSTEM, type Run } from '@beercanlabs/factory-property-manager';
import {
  agentKindOf,
  authenticateRun,
  effectiveGrantsForActor,
  json,
  readJson,
  type FactoryState,
} from './app.js';
import { configOf, explicitOwnerOf, ownersOf } from './config-store.js';
import { effectiveRoles } from './agent-settings.js';
import { requesterOfRun } from './schedules.js';

export const PRIVACY_REQUEST_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PENDING_PRIVACY_PER_AGENT = 20;
const SOURCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/+=-]{0,199}$/;
const VAGUE_SOURCES = new Set(['all', 'everything', 'anything', 'everywhere', 'none']);
const ROLE_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const DATA_CATEGORY_SET = new Set<string>(PRIVACY_DATA_CATEGORIES);

export type PrivilegedShareGrant = {
  role: string;
  categories: PrivacyDataCategory[];
};

export type AgentPrivacySettings = {
  unprotectedSources: string[];
  privilegedSharing: PrivilegedShareGrant[];
};

export function emptyPrivacySettings(): AgentPrivacySettings {
  return { unprotectedSources: [], privilegedSharing: [] };
}

function normalizeCategories(raw: unknown): PrivacyDataCategory[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const set = new Set<PrivacyDataCategory>();
  for (const item of raw) {
    if (typeof item !== 'string' || !DATA_CATEGORY_SET.has(item)) return undefined;
    set.add(item as PrivacyDataCategory);
  }
  return [...set].sort();
}

function cloneSettings(s: AgentPrivacySettings | undefined): AgentPrivacySettings {
  if (!s) return emptyPrivacySettings();
  return {
    unprotectedSources: [...s.unprotectedSources],
    privilegedSharing: s.privilegedSharing.map((g) => ({ role: g.role, categories: [...g.categories] })),
  };
}

let tmpSeq = 0;

export class PrivacySettingsStore {
  private readonly filePath?: string;
  private readonly byAgent = new Map<string, AgentPrivacySettings>();

  constructor(filePath?: string) {
    this.filePath = filePath;
    if (this.filePath && existsSync(this.filePath)) {
      this.load();
    }
  }

  private load(): void {
    const raw = readFileSync(this.filePath!, 'utf8');
    const parsed = JSON.parse(raw) as { agents?: Record<string, unknown> };
    const entries = parsed?.agents && typeof parsed.agents === 'object' ? Object.entries(parsed.agents) : [];
    for (const [agentId, val] of entries) {
      if (!val || typeof val !== 'object') continue;
      const obj = val as Record<string, unknown>;
      const unprotectedSources = Array.isArray(obj.unprotectedSources)
        ? [...new Set(obj.unprotectedSources.filter((x): x is string => typeof x === 'string' && SOURCE_PATTERN.test(x)))].sort()
        : [];
      const privilegedSharing: PrivilegedShareGrant[] = [];
      if (Array.isArray(obj.privilegedSharing)) {
        for (const row of obj.privilegedSharing) {
          if (!row || typeof row !== 'object') continue;
          const r = row as Record<string, unknown>;
          const role = typeof r.role === 'string' && ROLE_NAME.test(r.role) ? r.role : '';
          const categories = normalizeCategories(r.categories);
          if (role && categories?.length) {
            privilegedSharing.push({ role, categories });
          }
        }
      }
      if (unprotectedSources.length || privilegedSharing.length) {
        this.byAgent.set(agentId, { unprotectedSources, privilegedSharing });
      }
    }
  }

  private save(): void {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const agents: Record<string, AgentPrivacySettings> = Object.create(null);
    for (const [id, val] of [...this.byAgent.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (val.unprotectedSources.length || val.privilegedSharing.length) {
        agents[id] = val;
      }
    }
    const tmp = `${this.filePath}.${process.pid}.${++tmpSeq}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, agents }, null, 2));
    renameSync(tmp, this.filePath);
  }

  get(agentId: string): AgentPrivacySettings {
    return cloneSettings(this.byAgent.get(agentId));
  }

  purgeAgent(agentId: string): void {
    if (this.byAgent.delete(agentId)) this.save();
  }

  unprotectSource(agentId: string, source: string): boolean {
    const cur = this.get(agentId);
    if (cur.unprotectedSources.includes(source)) return false;
    cur.unprotectedSources = [...cur.unprotectedSources, source].sort();
    this.byAgent.set(agentId, cur);
    this.save();
    return true;
  }

  protectSource(agentId: string, source: string): boolean {
    const cur = this.get(agentId);
    const next = cur.unprotectedSources.filter((s) => s !== source);
    if (next.length === cur.unprotectedSources.length) return false;
    cur.unprotectedSources = next;
    if (cur.unprotectedSources.length || cur.privilegedSharing.length) this.byAgent.set(agentId, cur);
    else this.byAgent.delete(agentId);
    this.save();
    return true;
  }

  shareRole(agentId: string, role: string, categories: readonly PrivacyDataCategory[]): boolean {
    const cur = this.get(agentId);
    const existing = cur.privilegedSharing.find((g) => g.role.toLowerCase() === role.toLowerCase());
    if (existing) {
      const merged = [...new Set([...existing.categories, ...categories])].sort();
      if (merged.length === existing.categories.length) return false;
      existing.categories = merged;
    } else {
      cur.privilegedSharing.push({ role, categories: [...new Set(categories)].sort() });
      cur.privilegedSharing.sort((a, b) => a.role.localeCompare(b.role));
    }
    this.byAgent.set(agentId, cur);
    this.save();
    return true;
  }

  revokeRole(agentId: string, role: string, categories?: readonly PrivacyDataCategory[]): boolean {
    const cur = this.get(agentId);
    const idx = cur.privilegedSharing.findIndex((g) => g.role.toLowerCase() === role.toLowerCase());
    if (idx === -1) return false;
    if (!categories || categories.length === 0) {
      cur.privilegedSharing.splice(idx, 1);
    } else {
      const drop = new Set(categories);
      const kept = cur.privilegedSharing[idx]!.categories.filter((c) => !drop.has(c));
      if (kept.length === cur.privilegedSharing[idx]!.categories.length) return false;
      if (kept.length === 0) cur.privilegedSharing.splice(idx, 1);
      else cur.privilegedSharing[idx]!.categories = kept;
    }
    if (cur.unprotectedSources.length || cur.privilegedSharing.length) this.byAgent.set(agentId, cur);
    else this.byAgent.delete(agentId);
    this.save();
    return true;
  }
}

export function privacyStoreOf(state: FactoryState): PrivacySettingsStore {
  if (!state.privacySettings) state.privacySettings = new PrivacySettingsStore();
  return state.privacySettings;
}

export function isPrivacyChange(c: ChangeRequest | undefined): c is Extract<ChangeRequest, { type: 'privacy-unprotect' | 'privacy-share' }> {
  return Boolean(c && (c.type === 'privacy-unprotect' || c.type === 'privacy-share'));
}

function isActorAgentOwner(state: FactoryState, agentId: string, actor: string): boolean {
  const agent = state.agents.get(agentId);
  if (!agent || agentId.startsWith('__')) return false;
  if (explicitOwnerMatches(actor, explicitOwnerOf(state, agentId), state.principals)) return true;
  const grantRes = effectiveGrantsForActor(state, actor);
  if (!grantRes.ok) return false;
  const agentKind = effectiveAgentKind(agent);
  if (grantRes.grants !== undefined) {
    return (
      agentKind === 'personal' &&
      grantRes.grants.some(
        (eg) =>
          !eg.readOnly &&
          eg.source === 'direct' &&
          eg.grant.role === 'content-owner' &&
          eg.grant.scope.kind === 'agent' &&
          eg.grant.scope.id.toLowerCase() === agentId.toLowerCase(),
      )
    );
  }
  return agentKind !== 'team' && ownersOf(state, agentId).some((o) => o.toLowerCase() === actor.toLowerCase());
}

/**
 * #784 AC2/AC8: verified owner of `run.agentId` for interactive runs only.
 * Non-owners, unlinked users, system/scheduled/cron/smoke/helper/tainted runs return undefined.
 */
function verifiedOwnerRequester(state: FactoryState, run: Run): string | undefined {
  if (run.agentId.startsWith('__')) return undefined;
  if (run.trigger === 'schedule' || run.trigger === 'cron' || run.trigger === 'smoke') return undefined;
  if (run.parentRunId) return undefined;
  if (state.nonManagerSharedRuns?.has(run.runId)) return undefined;

  let actor: string | undefined;
  if (run.caller?.actor) {
    actor = run.caller.actor;
  } else {
    const who = requesterOfRun(state, run);
    if (!who || who.kind === 'system') return undefined;
    if (who.kind === 'principal') actor = who.actor;
    else if (who.kind === 'identity') actor = state.identityLinks?.resolve(who.provider, who.id);
  }
  if (!actor) return undefined;
  return isActorAgentOwner(state, run.agentId, actor) ? actor : undefined;
}

type ParsedPrivacyAction =
  | {
      ok: true;
      mode: 'loosen';
      change: Extract<ChangeRequest, { type: 'privacy-unprotect' | 'privacy-share' }>;
    }
  | {
      ok: true;
      mode: 'tighten';
      tighten:
        | { action: 'protect'; source: string }
        | { action: 'revoke'; role: string; categories?: PrivacyDataCategory[] };
    }
  | { ok: false; status: number; body: Record<string, unknown> };

function checkSource(raw: unknown): { ok: true; source: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: 'invalid_source' };
  const source = raw.trim();
  if (!SOURCE_PATTERN.test(source) || VAGUE_SOURCES.has(source.toLowerCase())) {
    return { ok: false, error: 'invalid_source' };
  }
  return { ok: true, source };
}

function checkRoleName(
  state: FactoryState,
  agentId: string,
  raw: unknown,
  requireDeclared: boolean,
): { ok: true; role: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: 'invalid_role' };
  const trimmed = raw.trim();
  if (!ROLE_NAME.test(trimmed) || trimmed.toLowerCase() === 'owner') {
    return { ok: false, error: 'invalid_role' };
  }
  const agent = state.agents.get(agentId);
  const declared = agent ? effectiveRoles(state, agent) : [];
  const matched = declared.find((r) => r.name.toLowerCase() === trimmed.toLowerCase());
  if (matched) return { ok: true, role: matched.name };
  if (requireDeclared) return { ok: false, error: 'unknown_agent_role' };
  const existing = privacyStoreOf(state)
    .get(agentId)
    .privilegedSharing.find((g) => g.role.toLowerCase() === trimmed.toLowerCase());
  return { ok: true, role: existing ? existing.role : trimmed };
}

function isPersonalAssistantAgent(state: FactoryState, agentId: string): boolean {
  const agent = state.agents.get(agentId);
  if (!agent) return false;
  if (effectiveAgentKind(agent) === 'team') return false;
  const arch = configOf(state, agentId)?.agent?.memory?.archetype;
  if (arch !== undefined && canonicalArchetype(arch) !== 'personal-assistant') return false;
  return true;
}

function parsePrivacyRequest(state: FactoryState, agentId: string, body: Record<string, unknown>): ParsedPrivacyAction {
  const action = typeof body.action === 'string' ? body.action.trim() : '';
  if (action === 'unprotect' || action === 'protect') {
    const s = checkSource(body.source);
    if (!s.ok) return { ok: false, status: 400, body: { error: s.error, message: 'name the specific skill or account source' } };
    if (action === 'unprotect') return { ok: true, mode: 'loosen', change: { type: 'privacy-unprotect', source: s.source } };
    return { ok: true, mode: 'tighten', tighten: { action: 'protect', source: s.source } };
  }
  if (action === 'share' || action === 'revoke') {
    const r = checkRoleName(state, agentId, body.role, action === 'share');
    if (!r.ok) {
      return {
        ok: false,
        status: 400,
        body: {
          error: r.error,
          message: r.error === 'unknown_agent_role' ? 'role is not defined on this agent' : 'name a valid non-Owner role',
        },
      };
    }
    if (action === 'share') {
      const cats = normalizeCategories(body.categories);
      if (!cats || cats.length === 0) {
        return {
          ok: false,
          status: 400,
          body: { error: 'invalid_category', valid: [...PRIVACY_DATA_CATEGORIES] },
        };
      }
      return { ok: true, mode: 'loosen', change: { type: 'privacy-share', role: r.role, categories: cats } };
    }
    if (body.categories !== undefined) {
      const cats = normalizeCategories(body.categories);
      if (!cats || cats.length === 0) {
        return {
          ok: false,
          status: 400,
          body: { error: 'invalid_category', valid: [...PRIVACY_DATA_CATEGORIES] },
        };
      }
      return { ok: true, mode: 'tighten', tighten: { action: 'revoke', role: r.role, categories: cats } };
    }
    return { ok: true, mode: 'tighten', tighten: { action: 'revoke', role: r.role } };
  }
  return { ok: false, status: 400, body: { error: 'invalid_privacy_action', valid: ['unprotect', 'protect', 'share', 'revoke'] } };
}

function changePayloadHash(change: ChangeRequest): string {
  return payloadHash(change);
}

/** #784 AC6: expire any overdue pending `change` approvals and record `PRIVACY_CHANGE_EXPIRED` once per privacy change. */
export function sweepExpiredPrivacyChanges(state: FactoryState, nowMs = Date.now()): void {
  const expired = state.approvals.expirePendingChanges(nowMs);
  for (const a of expired) {
    if (!isPrivacyChange(a.change)) continue;
    state.ledger.append({
      timestamp: new Date(nowMs).toISOString(),
      agentId: a.agentId,
      runId: a.runId,
      type: 'action',
      action: 'PRIVACY_CHANGE_EXPIRED',
      actor: SYSTEM.policy,
      approvalId: a.approvalId,
      payloadSha256: changePayloadHash(a.change),
    });
  }
}

/** #784 AC5: apply an approved `privacy-unprotect` or `privacy-share` change and record `PRIVACY_CHANGE_APPLIED`. */
export function applyApprovedPrivacyChange(state: FactoryState, a: Approval, approvedBy: string): { status: number; body: Record<string, unknown> } {
  if (!isPrivacyChange(a.change)) return { status: 400, body: { error: 'unknown_change' } };
  const store = privacyStoreOf(state);
  let changed = false;
  if (a.change.type === 'privacy-unprotect') {
    changed = store.unprotectSource(a.agentId, a.change.source);
  } else {
    changed = store.shareRole(a.agentId, a.change.role, a.change.categories);
  }
  state.ledger.append({
    timestamp: new Date().toISOString(),
    agentId: a.agentId,
    runId: a.runId,
    type: 'action',
    action: 'PRIVACY_CHANGE_APPLIED',
    actor: approvedBy,
    approvalId: a.approvalId,
    payloadSha256: changePayloadHash(a.change),
  });
  return { status: 200, body: { agentId: a.agentId, changed, settings: store.get(a.agentId) } };
}

/** #784 AC6: record `PRIVACY_CHANGE_REJECTED` when a pending privacy change is rejected. */
export function ledgerPrivacyRejection(state: FactoryState, a: Approval, rejectedBy: string): void {
  if (!isPrivacyChange(a.change)) return;
  state.ledger.append({
    timestamp: new Date().toISOString(),
    agentId: a.agentId,
    runId: a.runId,
    type: 'action',
    action: 'PRIVACY_CHANGE_REJECTED',
    actor: rejectedBy,
    approvalId: a.approvalId,
    payloadSha256: changePayloadHash(a.change),
  });
}

/** #784 AC2 & AC7: `POST /api/v1/runs/:id/privacy-requests` (run token, verified owner only). */
export async function handlePrivacyRequest(
  state: FactoryState,
  run: Run,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  sweepExpiredPrivacyChanges(state);
  const owner = verifiedOwnerRequester(state, run);
  if (!owner) {
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: run.agentId,
      runId: run.runId,
      type: 'action',
      action: 'PRIVACY_REQUEST_REFUSED_REQUESTER_NOT_OWNER',
      actor: `run:${run.agentId}`,
    });
    json(res, 403, { error: 'requester_not_owner', message: 'privacy settings can be changed only while an owner of this agent is asking' });
    return;
  }
  if (!isPersonalAssistantAgent(state, run.agentId)) {
    json(res, 400, { error: 'not_personal_assistant', message: 'privacy settings apply only to personal-assistant agents' });
    return;
  }

  let body: Record<string, unknown>;
  try {
    body = (await readJson(req)) as Record<string, unknown>;
  } catch {
    json(res, 400, { error: 'invalid_json' });
    return;
  }
  const parsed = parsePrivacyRequest(state, run.agentId, body);
  if (!parsed.ok) {
    json(res, parsed.status, parsed.body);
    return;
  }

  if (parsed.mode === 'tighten') {
    const store = privacyStoreOf(state);
    let changed = false;
    if (parsed.tighten.action === 'protect') {
      changed = store.protectSource(run.agentId, parsed.tighten.source);
    } else {
      changed = store.revokeRole(run.agentId, parsed.tighten.role, parsed.tighten.categories);
    }
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: run.agentId,
      runId: run.runId,
      type: 'action',
      action: 'PRIVACY_CHANGE_APPLIED',
      actor: owner,
      tightening: true,
      payloadSha256: payloadHash(parsed.tighten),
    });
    json(res, 200, {
      ok: true,
      applied: true,
      tightening: true,
      changed,
      settings: store.get(run.agentId),
    });
    return;
  }

  const made = state.approvals.requestChange({
    runId: run.runId,
    agentId: run.agentId,
    change: parsed.change,
    ttlMs: PRIVACY_REQUEST_TTL_MS,
    maxPending: MAX_PENDING_PRIVACY_PER_AGENT,
  });
  if ('limited' in made) {
    json(res, 429, { error: 'too_many_pending_requests' });
    return;
  }
  const { approval, created } = made;
  if (created) {
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: run.agentId,
      runId: run.runId,
      type: 'action',
      action: 'PRIVACY_CHANGE_REQUESTED',
      actor: `run:${run.agentId}`,
      approvalId: approval.approvalId,
      payloadSha256: changePayloadHash(parsed.change),
    });
  }
  json(res, created ? 202 : 200, {
    approvalId: approval.approvalId,
    state: approval.state,
    expiresAt: approval.expiresAt,
  });
}

/** #784 AC8: `GET /api/v1/runs/:id/privacy-settings` (run token, verified owner only). */
export async function handlePrivacySettingsRead(
  state: FactoryState,
  run: Run,
  res: http.ServerResponse,
): Promise<void> {
  sweepExpiredPrivacyChanges(state);
  const owner = verifiedOwnerRequester(state, run);
  if (!owner) {
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: run.agentId,
      runId: run.runId,
      type: 'action',
      action: 'PRIVACY_SETTINGS_READ_REFUSED_REQUESTER_NOT_OWNER',
      actor: `run:${run.agentId}`,
    });
    json(res, 403, { error: 'requester_not_owner', message: 'only an owner of this agent may inspect privacy settings' });
    return;
  }
  if (!isPersonalAssistantAgent(state, run.agentId)) {
    json(res, 400, { error: 'not_personal_assistant', message: 'privacy settings apply only to personal-assistant agents' });
    return;
  }
  const applied = privacyStoreOf(state).get(run.agentId);
  const pending = state.approvals
    .pendingChanges(run.agentId)
    .filter((a) => isPrivacyChange(a.change))
    .map((a) => ({
      approvalId: a.approvalId,
      change: a.change!,
      requestedAt: a.requestedAt,
      expiresAt: a.expiresAt,
    }));
  json(res, 200, {
    agentId: run.agentId,
    unprotectedSources: applied.unprotectedSources,
    privilegedSharing: applied.privilegedSharing,
    pending,
  });
}

export async function handlePrivacyRoutes(
  state: FactoryState,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  path: string,
): Promise<boolean> {
  const postReq = path.match(/^\/api\/v1\/runs\/([^/]+)\/privacy-requests$/);
  if (postReq && req.method === 'POST') {
    const run = await authenticateRun(req, res, state, postReq[1]);
    if (!run) return true;
    await handlePrivacyRequest(state, run, req, res);
    return true;
  }
  const getSet = path.match(/^\/api\/v1\/runs\/([^/]+)\/privacy-settings$/);
  if (getSet && req.method === 'GET') {
    const run = await authenticateRun(req, res, state, getSet[1]);
    if (!run) return true;
    await handlePrivacySettingsRead(state, run, res);
    return true;
  }
  return false;
}
