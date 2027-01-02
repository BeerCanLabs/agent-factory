/**
 * Dynamic scheduled actions: an agent (or an operator) asks the factory to wake an agent on a cron with a stored
 * prompt. The Timekeeper (`@beercanlabs/factory-timekeeper`, started in `index.ts`) stores and fires them; this module serves `/api/v1/schedules`.
 *
 * Scoping (DESIGN_AUTHORITY.md GAP-061, TSK-058; E7, S1): a run token acts only for its own agent. It creates, lists
 * and deletes that agent's schedules and nothing else; another agent's schedule is indistinguishable from a missing
 * one. Operators keep fleet access. Creates, updates, deletes, and run-now are ledgered (SCHEDULE_CREATED,
 * SCHEDULE_UPDATED, SCHEDULE_DELETED, SCHEDULE_RUN_NOW) with the actor and the agent, never the prompt text.
 * Run-now does not save the schedule, so the timer's next fire stays as the store already recorded it.
 */
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { Principal, Role } from '@beercanlabs/factory-auth';
import { authorize, authorizeIngress, PrincipalStoreUnavailableError, type AuthenticatedCaller } from '@beercanlabs/factory-bouncer';
import { payloadHash } from '@beercanlabs/factory-ledger';
import { DEFAULT_TIMEZONE, cronIssue, isTimeZone, scheduleSurfaceOf, type ScheduledAction, type ScheduleRequester, type ScheduleSurface } from '@beercanlabs/factory-timekeeper';
import { actorIsAdmin, agentKindOf, teamActor, effectiveGrantsForActor, json, readJson, requirePrivilege, type FactoryState } from './app.js';
import { preferredDmForActor } from './dm-surfaces.js';
import { createRun, isTerminal, SYSTEM, type Run } from '@beercanlabs/factory-property-manager';
import { verifyRun } from '@beercanlabs/factory-gatekeeper/run-token';
import { explicitOwnerOf, ownersOf } from './config-store.js';
import { scheduleView } from './run-view.js';
import { chooseTeam, mayActFor, teamFromRun, teamsServedBy, type TeamChoice } from './teams.js';

function tokenRolesFromEnv(tokenName: string): Role[] | undefined {
  if (tokenName === 'admin') return ['admin'];
  if (tokenName === 'operator') return ['operator'];
  return undefined;
}

// ---------------------------------------------------------------------------
// Callers
// ---------------------------------------------------------------------------

/** Who is calling the schedules API: a live run (acting for its own agent only) or a verified principal. */
export type ScheduleCaller =
  | { kind: 'run'; actor: string; agentId: string; runId: string }
  | { kind: 'principal'; actor: string; operator: boolean; required: Role; principal: Principal };

function bearer(req: http.IncomingMessage): string | undefined {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7).trim() : undefined;
}

/**
 * A live run token (the agent acts for itself) or a verified principal who can at least view. A run token whose run
 * has ended, or whose run belongs to another agent, is refused: it never falls back to a principal.
 */
export async function authenticateOperatorOrRun(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  state: FactoryState,
): Promise<ScheduleCaller | null> {
  const verdict = await verifyRun({ tokens: state.runTokens, token: bearer(req), runOf: (id) => state.runs.get(id), ended: (r) => isTerminal(r.state) });
  if (verdict.kind === 'refused') {
    json(res, 401, { error: 'invalid_run_token' });
    return null;
  }
  if (verdict.kind === 'ok') {
    const claims = verdict.claims;
    return { kind: 'run', actor: `run:${claims.agentId}:${claims.runId}`, agentId: claims.agentId, runId: claims.runId };
  }
  const principal = await requirePrivilege(req, res, state, 'schedules.read');
  if (!principal) return null;
  const write = authorize({ principal, privilege: 'schedules.write' });
  return { kind: 'principal', principal, actor: principal.actor, operator: write.allowed, required: write.allowed ? 'operator' : write.required };
}

/** GAP-521: a run sees its own agent's schedules whole; a person sees a prompt only when it is theirs to read. */
const shown = (state: FactoryState, caller: ScheduleCaller, s: ScheduledAction) => (caller.kind === 'run' ? s : scheduleView(state, caller.principal, s));

/** Creating or deleting on behalf of the fleet needs the operator role; a run acts for itself. */
function canWrite(caller: ScheduleCaller, res: http.ServerResponse): boolean {
  if (caller.kind === 'run' || caller.operator) return true;
  json(res, 403, { error: 'forbidden', required: caller.required });
  return false;
}

/** What a schedule's ledger rows commit to: its id, agent, cron and time zone. Never the prompt text (E3). */
export function scheduleLedgerHash(s: Pick<ScheduledAction, 'id' | 'agentId' | 'cron' | 'timezone'>, reason?: string): string {
  return payloadHash({ scheduleId: s.id, agentId: s.agentId, cron: s.cron, timezone: s.timezone ?? null, ...(reason ? { reason } : {}) });
}

function ledgerSchedule(state: FactoryState, caller: ScheduleCaller, action: 'SCHEDULE_CREATED' | 'SCHEDULE_DELETED' | 'SCHEDULE_UPDATED' | 'SCHEDULE_RUN_NOW', s: ScheduledAction) {
  // Actor and agent, plus a hash of the schedule's identity (the ledger's row fields are a fixed allowlist).
  state.ledger.append({
    timestamp: new Date().toISOString(),
    agentId: s.agentId,
    ...(caller.kind === 'run' ? { runId: caller.runId } : {}),
    type: 'action',
    action,
    actor: caller.actor,
    payloadSha256: scheduleLedgerHash(s),
  });
}

// ---------------------------------------------------------------------------
// Whose authority a schedule carries (E12, GAP-131)
// ---------------------------------------------------------------------------

/**
 * Who a run is for, as the factory itself recorded it. Never what a request says: a run that creates a schedule is
 * read from the run's own record, so an agent cannot name its requester. `undefined` means the factory cannot tell the requester of a run that is not scheduled; the E12 enforcement
 * (`accessForRequester`) reads that as no requesting person, and a scheduled run's `undefined` as unknown (restricted).
 */
export function requesterOfRun(state: FactoryState, run: Run): ScheduleRequester | undefined {
  // The cartridge's own declared cron is the agent's own work.
  if (run.trigger === 'cron') return { kind: 'system' };
  // A scheduled run passes on its schedule's requester, so authority cannot grow through a chain of schedules. A
  // schedule that is gone, or malformed, leaves no one to pass on.
  if (run.trigger === 'schedule') {
    const id = (run.input as { scheduleId?: unknown } | undefined)?.scheduleId;
    const s = typeof id === 'string' ? state.schedules?.get(id) : undefined;
    if (!s) return undefined;
    const isLegacy = s.createdVia === undefined && s.requestedBy === undefined;
    return isLegacy ? { kind: 'system' } : readRequester(s.requestedBy);
  }
  if (run.requestedBy) return { kind: 'identity', provider: run.requestedBy.provider, id: run.requestedBy.id };
  // Started by an authenticated principal (a console or API wake).
  if (isPrincipalActor(run.actor)) return { kind: 'principal', actor: run.actor };
  // Speak-as (#537, GAP-279): the run is started as the shared device (`agent:<id>`), and the enrolled
  // speaker is the factory-stamped caller. That person is who the run is for, so a later turn from the
  // same speaker matches. A caller that is not a principal, and any other non-principal actor, stay unknown.
  const speaker = run.caller?.actor;
  if (run.actor.startsWith('agent:') && speaker && isPrincipalActor(speaker)) {
    return { kind: 'principal', actor: speaker };
  }
  return undefined;
}

/** Principal actor kinds the factory records (user:, service:, cloudflare:, token:, oidc:, test). */
function isPrincipalActor(actor: string | undefined): boolean {
  return Boolean(
    actor &&
      (actor.startsWith('user:') ||
        actor.startsWith('service:') ||
        actor.startsWith('cloudflare:') ||
        actor.startsWith('token:') ||
        actor.startsWith('oidc:') ||
        actor === 'test' ||
        actor.startsWith('test:')),
  );
}

/** A stored requester that is well formed, or `undefined`. Stored data is read as untrusted: a bad one is never `system`. */
function readRequester(v: unknown): ScheduleRequester | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const r = v as Record<string, unknown>;
  const text = (x: unknown): x is string => typeof x === 'string' && x.length > 0 && x.length <= 256;
  if (r.kind === 'system') return { kind: 'system' };
  if (r.kind === 'principal' && text(r.actor)) return { kind: 'principal', actor: r.actor };
  if (r.kind === 'identity' && text(r.provider) && text(r.id)) return { kind: 'identity', provider: r.provider, id: r.id };
  return undefined;
}

/** True if two ScheduleRequesters name the same identity or principal. */
export function requestersEqual(a?: ScheduleRequester, b?: ScheduleRequester): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'system') return true;
  if (a.kind === 'principal' && b.kind === 'principal') return a.actor.toLowerCase() === b.actor.toLowerCase();
  if (a.kind === 'identity' && b.kind === 'identity') return a.provider.toLowerCase() === b.provider.toLowerCase() && a.id === b.id;
  return false;
}

function isAgentScheduleManager(state: FactoryState, agentId: string, actor: string, roles?: readonly Role[]): boolean {
  if (state.grants) {
    if (!state.grants.healthy) return false;
    // An API token's role comes with the token, not from a grant.
    if (roles?.includes('admin')) return true;
    const grantRes = effectiveGrantsForActor(state, actor);
    if (!grantRes.ok || !grantRes.grants) return false;
    if (actorIsAdmin(state, actor)) return true;
    const kind = agentKindOf(state, agentId) ?? 'personal';
    const lowerAgentId = agentId.toLowerCase();
    return grantRes.grants.some(
      (eg) =>
        !eg.readOnly &&
        eg.source === 'direct' &&
        eg.grant.scope.kind === 'agent' &&
        eg.grant.scope.id.toLowerCase() === lowerAgentId &&
        ((kind === 'personal' && eg.grant.role === 'content-owner') ||
          (kind === 'team' && eg.grant.role === 'accountable-lead')),
    );
  }
  const owners = ownersOf(state, agentId);
  if (owners.some((o) => o.toLowerCase() === actor.toLowerCase())) return true;
  const tokenName = actor.startsWith('token:') ? actor.slice('token:'.length) : undefined;
  const tokenRoles = tokenName ? tokenRolesFromEnv(tokenName) : undefined;
  return Boolean(tokenRoles?.includes('admin'));
}

/** Whether the caller has authority to modify or delete this schedule. */
export function canModifySchedule(
  state: FactoryState,
  caller: ScheduleCaller,
  existing: ScheduledAction,
): boolean {
  if (state.grants && !state.grants.healthy) return false;
  if (caller.kind === 'run') {
    if (existing.agentId !== caller.agentId) return false;
    if (!existing.requestedBy) return true;
    const run = state.runs.get(caller.runId);
    if (!run || run.agentId !== existing.agentId) return false;
    const runReq = requesterOfRun(state, run);
    if (!runReq) return false;
    const runHumanActor =
      runReq.kind === 'principal'
        ? runReq.actor
        : runReq.kind === 'identity'
          ? state.identityLinks?.resolve(runReq.provider, runReq.id)
          : undefined;
    if (runHumanActor && isAgentScheduleManager(state, existing.agentId, runHumanActor)) return true;
    return requestersEqual(existing.requestedBy, runReq);
  }
  if (!existing.requestedBy) return true;
  if (isAgentScheduleManager(state, existing.agentId, caller.actor, caller.principal.roles)) return true;
  if (existing.requestedBy.kind === 'principal' && existing.requestedBy.actor.toLowerCase() === caller.actor.toLowerCase()) {
    return true;
  }
  if (existing.requestedBy.kind === 'identity') {
    const linkedActor = state.identityLinks?.resolve(existing.requestedBy.provider, existing.requestedBy.id);
    if (linkedActor && linkedActor.toLowerCase() === caller.actor.toLowerCase()) {
      return true;
    }
  }
  return false;
}

export const SCHEDULER_BADGE = (scheduleName?: string): AuthenticatedCaller => ({
  actor: SYSTEM.scheduler,
  name: 'Scheduler',
  role: 'system',
  roles: [],
  isOwner: false,
  source: 'schedule',
  ...(scheduleName ? { scheduleName } : {}),
});

/**
 * What to start a schedule's run with: a verified badge carrying the requester's CURRENT authority, never more, by the
 * rule a person's own message meets (`agents.wake` on that agent). `system` is the agent's own authority. A requester
 * who no longer holds a role, or whose record is malformed, has the fire skipped and ledgered, and `undefined` is
 * returned. A schedule saved before this was recorded has no requester and is `system`.
 */
export function scheduleRunOptions(
  state: FactoryState,
  sched: ScheduledAction,
): { caller: AuthenticatedCaller; requestedBy?: { provider: string; id: string } } | undefined {
  const isLegacy = sched.createdVia === undefined && sched.requestedBy === undefined;
  const requester = isLegacy ? ({ kind: 'system' } as const) : readRequester(sched.requestedBy);
  const skip = (why: string) => {
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: sched.agentId,
      type: 'action',
      action: 'SCHEDULE_SKIPPED_UNAUTHORIZED',
      actor: SYSTEM.scheduler,
      payloadSha256: scheduleLedgerHash(sched, why),
    });
    console.warn(`[scheduler] Skipping "${sched.name}" (${sched.id}): ${why}`);
    return undefined;
  };
  if (!requester) return skip('its requester is not readable');
  if (requester.kind === 'system') return { caller: SCHEDULER_BADGE(sched.name) };
  if (state.grants && !state.grants.healthy) return skip('grant store is unhealthy');

  const owners = ownersOf(state, sched.agentId);
  const agentKind = agentKindOf(state, sched.agentId);

  if (requester.kind === 'identity') {
    const link = state.identityLinks?.resolveLink(requester.provider, requester.id);
    const linkGrants = link ? effectiveGrantsForActor(state, link.actor) : undefined;
    if (linkGrants && !linkGrants.ok) return skip('grant store is unhealthy');
    const auth = authorizeIngress({
      requestedBy: { provider: requester.provider, id: requester.id },
      agentId: sched.agentId,
      agentKind,
      privilege: 'agents.wake',
      owners,
      ...(explicitOwnerOf(state, sched.agentId) ? { explicitOwner: explicitOwnerOf(state, sched.agentId) } : {}),
      ...(linkGrants?.grants !== undefined ? { grants: linkGrants.grants } : {}),
      link,
      isIngressCaller: true,
    });
    if (auth.allowed && auth.caller) {
      return {
        caller: { ...auth.caller, source: 'schedule', scheduleName: sched.name },
        requestedBy: { provider: requester.provider, id: requester.id },
      };
    }
    return skip('its requester no longer holds a role on this agent');
  }

  // requester.kind === 'principal'
  const principalGrants = effectiveGrantsForActor(state, requester.actor);
  if (!principalGrants.ok) return skip('grant store is unhealthy');
  // 1. Evaluate bare principal candidate first.
  const tokenName = requester.actor.startsWith('token:') ? requester.actor.slice('token:'.length) : undefined;
  const tokenRoles = tokenName ? tokenRolesFromEnv(tokenName) : undefined;
  const bareCandidate = {
    requestedBy: { provider: 'principal', id: requester.actor },
    link: { actor: requester.actor, ...(tokenRoles ? { roles: tokenRoles } : {}) },
  };
  const bareAuth = authorizeIngress({
    requestedBy: bareCandidate.requestedBy,
    agentId: sched.agentId,
    agentKind,
    privilege: 'agents.wake',
    owners,
    ...(explicitOwnerOf(state, sched.agentId) ? { explicitOwner: explicitOwnerOf(state, sched.agentId) } : {}),
    ...(principalGrants.grants !== undefined ? { grants: principalGrants.grants } : {}),
    link: bareCandidate.link,
    isIngressCaller: true,
  });
  if (bareAuth.allowed && bareAuth.caller) {
    return {
      caller: { ...bareAuth.caller, source: 'schedule', scheduleName: sched.name },
    };
  }

  // 2. If bare principal is not allowed, check identity links in deterministic (provider:id) order.
  const matchingLinks = (state.identityLinks?.list() ?? [])
    .filter((l) => l.actor.toLowerCase() === requester.actor.toLowerCase())
    .sort((a, b) => `${a.provider}:${a.id}`.localeCompare(`${b.provider}:${b.id}`));

  for (const link of matchingLinks) {
    const reqBy = { provider: link.provider, id: link.id };
    const auth = authorizeIngress({
      requestedBy: reqBy,
      agentId: sched.agentId,
      agentKind,
      privilege: 'agents.wake',
      owners,
      ...(explicitOwnerOf(state, sched.agentId) ? { explicitOwner: explicitOwnerOf(state, sched.agentId) } : {}),
      ...(principalGrants.grants !== undefined ? { grants: principalGrants.grants } : {}),
      link,
      isIngressCaller: true,
    });
    if (auth.allowed && auth.caller) {
      return {
        caller: { ...auth.caller, source: 'schedule', scheduleName: sched.name },
        requestedBy: reqBy,
      };
    }
  }

  return skip('its requester no longer holds a role on this agent');
}

type ScheduleReplyTarget =
  | { channel: 'discord' | 'buzz'; channelId: string; threadId?: string }
  | { channel: string; dm: true };

/**
 * Resolve where a firing schedule delivers its reply (#776 explicit surface, #779 requester's preferred DM).
 * Returns undefined when no delivery target is available, recording SCHEDULE_DELIVERY_UNAVAILABLE for `preferred`.
 */
function resolveScheduleReplyTarget(
  state: FactoryState,
  sched: ScheduledAction,
  who: { caller: AuthenticatedCaller },
): ScheduleReplyTarget | undefined {
  const surface = scheduleSurfaceOf(sched);
  if (surface.channel === 'discord') {
    return surface.channelId && DISCORD_SNOWFLAKE.test(surface.channelId)
      ? { channel: 'discord', channelId: surface.channelId, ...(surface.threadId ? { threadId: surface.threadId } : {}) }
      : undefined;
  }
  if (surface.channel === 'buzz') {
    return surface.channelId && BUZZ_ROOM_ID.test(surface.channelId)
      ? { channel: 'buzz', channelId: surface.channelId, ...(surface.threadId ? { threadId: surface.threadId } : {}) }
      : undefined;
  }

  // surface.channel === 'preferred' (explicitly preferred, or legacy/unset surface)
  const recordUnavailable = (reason: string): undefined => {
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: sched.agentId,
      type: 'action',
      action: 'SCHEDULE_DELIVERY_UNAVAILABLE',
      actor: SYSTEM.scheduler,
      payloadSha256: scheduleLedgerHash(sched, reason),
    });
    return undefined;
  };

  const actor = who.caller.actor;
  if (!actor || actor === SYSTEM.scheduler || who.caller.role === 'system') {
    return recordUnavailable('no_requester_person');
  }
  try {
    const pref = preferredDmForActor(state, actor, sched.agentId);
    if (pref.stored) {
      return pref.storedReachable ? { channel: pref.stored.surface, dm: true } : recordUnavailable('preferred_surface_unreachable');
    }
    return pref.default !== 'none' ? { channel: pref.default, dm: true } : recordUnavailable('no_dm_target');
  } catch (err) {
    if (err instanceof PrincipalStoreUnavailableError) {
      return recordUnavailable('principal_store_unavailable');
    }
    throw err;
  }
}

/** RT9: who a schedule's requester is, when a team is checked. */
const requesterActor = (state: FactoryState, r: ScheduleRequester | undefined): string | undefined =>
  r?.kind === 'principal' ? r.actor : r?.kind === 'identity' ? state.identityLinks?.resolve(r.provider, r.id) : undefined;

/** RT9: a run sees and changes only the schedules of its own team. */
const runMayTouch = (state: FactoryState, caller: Extract<ScheduleCaller, { kind: 'run' }>, s: ScheduledAction): boolean =>
  s.agentId === caller.agentId && s.teamId === state.runs.get(caller.runId)?.teamId;

/**
 * RT9: the team a new or changed schedule is for. A run's schedule is for the run's team. A person's needs both the
 * person who saves it and the person it will run for to be allowed; left out, it is their one team, or none.
 */
function scheduleTeam(state: FactoryState, caller: ScheduleCaller, agentId: string, requested: unknown, requester: ScheduleRequester | undefined): TeamChoice {
  if (caller.kind === 'run') {
    const run = state.runs.get(caller.runId);
    return run ? teamFromRun(state, run, agentId, requested) : { ok: false, status: 403, body: { error: 'team_not_allowed' } };
  }
  const saver = teamActor(caller.principal);
  const chosen = chooseTeam(state, { agentId, requested, actor: requester?.kind === 'system' || !requester ? saver : requesterActor(state, requester) });
  if (chosen.ok && chosen.teamId && !(saver && mayActFor(state, saver, chosen.teamId))) {
    return requested === undefined ? { ok: true } : { ok: false, status: 403, body: { error: 'team_not_allowed', message: 'you may not act for that team' } };
  }
  return chosen;
}

/**
 * Fires a dynamic scheduled action by resolving the requester's authority and creating a run.
 * When the schedule has an explicit channel/room or a resolved preferred DM target (#779), passes turnId and replyTo
 * along with factoryTurn: true so the shared runtime delivers the reply there and records the turn under that surface.
 */
export async function fireScheduledAction(state: FactoryState, sched: ScheduledAction) {
  // Chuck's weekly rate job is deterministic factory work. It does not wake him and does not call a model.
  if (sched.id === 'finley-weekly-model-rates') {
    const { refreshEnabledModelRates } = await import('./finley-rates.js');
    const { syncModelCatalogFromStore } = await import('./app.js');
    const result = refreshEnabledModelRates(state);
    if (result.updated.length) syncModelCatalogFromStore(state);
    return undefined;
  }
  const who = scheduleRunOptions(state, sched);
  if (!who) return undefined;
  if (sched.teamId) {
    const legacySystem = sched.requestedBy === undefined || sched.requestedBy.kind === 'system';
    const actor = legacySystem ? undefined : requesterActor(state, sched.requestedBy);
    if (!teamsServedBy(state, sched.agentId).includes(sched.teamId) || (!legacySystem && !(actor && mayActFor(state, actor, sched.teamId)))) {
      state.ledger.append({
        timestamp: new Date().toISOString(),
        agentId: sched.agentId,
        type: 'action',
        action: 'SCHEDULE_SKIPPED_UNAUTHORIZED',
        actor: SYSTEM.scheduler,
        teamId: sched.teamId,
        reason: 'team_not_allowed',
        payloadSha256: scheduleLedgerHash(sched, 'team_not_allowed'),
      });
      return undefined;
    }
  }
  const surface = scheduleSurfaceOf(sched);
  const replyTo = resolveScheduleReplyTarget(state, sched, who);
  const hasReplyTarget = replyTo !== undefined;
  const input: Record<string, unknown> = {
    content: sched.prompt,
    message: sched.prompt,
    ...(surface.channelId ? { channelId: surface.channelId } : {}),
    scheduleId: sched.id,
    scheduleName: sched.name,
    source: 'schedule',
    ...(replyTo ? { turnId: randomUUID(), replyTo } : {}),
  };
  console.log(`[scheduler] Firing dynamic schedule "${sched.name}" (${sched.id}) for agent ${sched.agentId}`);
  return await createRun(state, sched.agentId, {
    actor: SYSTEM.scheduler,
    trigger: 'schedule',
    ...who,
    ...(hasReplyTarget ? { factoryTurn: true } : {}),
    ...(sched.teamId ? { teamId: sched.teamId } : {}),
    input,
  });
}

const DISCORD_SNOWFLAKE = /^\d{1,32}$/;
/** A Buzz room (NIP-29 group) id, the same shape the Buzz routes accept. */
const BUZZ_ROOM_ID = /^[\w.'-]{1,128}$/;

/**
 * Reads a `surface` request field (#776). Returns the surface, or a field name for a 400. Discord needs a snowflake
 * channel id, Buzz a room id, `preferred` neither; `threadId` is optional and checked against the same shape.
 */
export function readSurface(raw: unknown): ScheduleSurface | { invalid: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { invalid: 'surface' };
  const o = raw as Record<string, unknown>;
  const { channel, channelId, threadId } = o;
  if (channel !== 'discord' && channel !== 'buzz' && channel !== 'preferred') return { invalid: 'surface.channel' };
  if (threadId !== undefined && threadId !== null && (typeof threadId !== 'string' || !(channel === 'discord' ? DISCORD_SNOWFLAKE : BUZZ_ROOM_ID).test(threadId))) {
    return { invalid: 'surface.threadId' };
  }
  const thread = typeof threadId === 'string' ? { threadId } : {};
  if (channel === 'preferred') {
    return channelId === undefined || channelId === null ? { channel } : { invalid: 'surface.channelId' };
  }
  const ok = typeof channelId === 'string' && (channel === 'discord' ? DISCORD_SNOWFLAKE : BUZZ_ROOM_ID).test(channelId);
  return ok ? { channel, channelId, ...thread } : { invalid: 'surface.channelId' };
}

/** The legacy `channelId` mirror: only a Discord surface has one. */
function discordChannelOf(surface: ScheduleSurface): string | undefined {
  return surface.channel === 'discord' ? surface.channelId : undefined;
}

const optionalString = (v: unknown): v is string | undefined | null => v === undefined || v === null || typeof v === 'string';
const SCHEDULE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

function refusalOf(body: unknown): string | undefined {
  if (!body || typeof body !== 'object' || !('error' in body)) return undefined;
  const error = (body as { error: unknown }).error;
  return typeof error === 'string' ? error : undefined;
}

function budgetWindowOf(body: unknown): string {
  if (!body || typeof body !== 'object' || !('window' in body)) return 'budget_exceeded';
  const window = (body as { window: unknown }).window;
  return typeof window === 'string' && window ? window : 'budget_exceeded';
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

/**
 * `GET /api/v1/schedules`, `POST /api/v1/schedules`, `PATCH /api/v1/schedules/:id`, `DELETE /api/v1/schedules/:id`,
 * `POST /api/v1/schedules/:id/run`. Returns false for other paths.
 *
 * - A run lists only its own agent's schedules, whatever filter it sends (`agent=` or the legacy `agentId=`).
 * - A run creates only for its own agent: an `agentId` naming another agent is 403. It never chooses the id.
 * - A run updates and deletes only its own agent's schedules: another agent's id gets the same 404 as a missing one.
 * - An operator keeps fleet access: the `agent` filter, any `agentId` in the body, any id to update or delete. A viewer lists.
 *
 * Responses keep the shapes the agents already read: `{ schedules }`, `{ ok, schedule }`, `{ ok, deleted }`.
 */
export async function handleSchedules(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  const runNow = path.match(/^\/api\/v1\/schedules\/([^/]+)\/run$/);
  if (runNow) {
    if (req.method !== 'POST') return false;
    const caller = await authenticateOperatorOrRun(req, res, state);
    if (!caller) return true;
    if (!canWrite(caller, res)) return true;
    const id = decodeURIComponent(runNow[1]);
    const existing = state.schedules?.get(id);
    if (caller.kind === 'run' && (!existing || !runMayTouch(state, caller, existing))) {
      json(res, 404, { error: 'not_found' });
      return true;
    }
    if (!existing) {
      json(res, 404, { error: 'not_found' });
      return true;
    }
    if (!canModifySchedule(state, caller, existing)) {
      if (caller.kind === 'run') json(res, 404, { error: 'not_found' });
      else json(res, 403, { error: 'forbidden', reason: 'cannot modify a schedule created by another requester' });
      return true;
    }
    // GAP-260: an unset fleet reads paused. Run-now does not save the schedule, so the timer's next fire is unchanged.
    const fleetStatus = state.fleetState?.get().status ?? 'paused';
    if (fleetStatus === 'paused') {
      json(res, 409, { error: 'fleet_paused', reason: 'fleet_paused' });
      return true;
    }
    const fired = await fireScheduledAction(state, existing);
    if (!fired) {
      json(res, 409, { error: 'schedule_skipped_unauthorized', reason: 'schedule_skipped_unauthorized' });
      return true;
    }
    const refused = refusalOf(fired.body);
    if (fired.status === 402 && refused === 'budget_exceeded') {
      const window = budgetWindowOf(fired.body);
      json(res, 409, { error: 'budget_exceeded', reason: window, window });
      return true;
    }
    if (fired.status === 409) {
      const reason = refused ?? 'conflict';
      json(res, 409, { error: reason, reason });
      return true;
    }
    const runId = fired.body && typeof fired.body === 'object' && 'runId' in fired.body ? fired.body.runId : undefined;
    if (fired.status === 202 && typeof runId === 'string') {
      ledgerSchedule(state, caller, 'SCHEDULE_RUN_NOW', existing);
      json(res, 202, { runId });
      return true;
    }
    json(res, fired.status, fired.body);
    return true;
  }

  const one = path.match(/^\/api\/v1\/schedules\/([^/]+)$/);
  if (path !== '/api/v1/schedules' && !one) return false;
  if (path === '/api/v1/schedules' && req.method !== 'GET' && req.method !== 'POST') return false;
  if (one && req.method !== 'DELETE' && req.method !== 'PATCH' && req.method !== 'PUT' && req.method !== 'POST') return false;

  const caller = await authenticateOperatorOrRun(req, res, state);
  if (!caller) return true;
  const store = state.schedules;

  if (req.method === 'GET') {
    const url = new URL(req.url ?? '/', 'http://factory.local');
    const agentId = caller.kind === 'run' ? caller.agentId : url.searchParams.get('agent') || undefined;
    const listed = (store?.list(agentId ? { agentId } : undefined) ?? []).filter((x) => caller.kind !== 'run' || runMayTouch(state, caller, x));
    json(res, 200, { schedules: listed.map((x) => shown(state, caller, { ...x, surface: scheduleSurfaceOf(x) })) });
    return true;
  }

  if (path === '/api/v1/schedules' && req.method === 'POST') {
    if (!canWrite(caller, res)) return true;
    const body = await readJson(req);
    if (!optionalString(body.agentId)) {
      json(res, 400, { error: 'invalid_agent' });
      return true;
    }
    let agentId: string | undefined;
    if (caller.kind === 'run') {
      if (body.agentId && body.agentId !== caller.agentId) {
        json(res, 403, { error: 'forbidden', reason: 'a run schedules only for its own agent' });
        return true;
      }
      agentId = caller.agentId;
    } else {
      agentId = body.agentId || undefined;
    }
    if (!agentId || !state.agents.has(agentId)) {
      json(res, 400, { error: 'invalid_or_missing_agent' });
      return true;
    }
    if (typeof body.cron !== 'string' || !body.cron.trim()) {
      json(res, 400, { error: 'missing_cron' });
      return true;
    }
    const cronProblem = cronIssue(body.cron);
    if (cronProblem) {
      json(res, 400, { error: 'invalid_cron', reason: cronProblem });
      return true;
    }
    if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
      json(res, 400, { error: 'missing_prompt' });
      return true;
    }
    for (const k of ['name', 'timezone', 'channelId', 'channel_id', 'id'] as const) {
      if (!optionalString(body[k])) {
        json(res, 400, { error: 'invalid_field', field: k });
        return true;
      }
    }
    const timezone = (body.timezone as string | undefined) || DEFAULT_TIMEZONE;
    if (!isTimeZone(timezone)) {
      json(res, 400, { error: 'invalid_timezone', timezone });
      return true;
    }
    let explicitSurface: ScheduleSurface | undefined;
    if (body.surface !== undefined && body.surface !== null) {
      const read = readSurface(body.surface);
      if ('invalid' in read) {
        json(res, 400, { error: 'invalid_field', field: read.invalid });
        return true;
      }
      explicitSurface = read;
    }
    // Only an operator may choose the id: a run must never be able to overwrite another agent's schedule by id.
    let id = `sched-${randomUUID()}`;
    const existing = caller.kind === 'principal' && body.id ? store?.get(body.id as string) : undefined;
    if (caller.kind === 'principal' && body.id) {
      if (!SCHEDULE_ID.test(body.id as string)) {
        json(res, 400, { error: 'invalid_field', field: 'id' });
        return true;
      }
      id = body.id as string;
      if (existing) {
        if (existing.agentId !== agentId || !canModifySchedule(state, caller, existing)) {
          json(res, 403, { error: 'forbidden', reason: 'cannot modify a schedule created by another requester' });
          return true;
        }
      }
    }
    // E12, GAP-131: whose authority this schedule's runs will carry. An operator may specify requestedBy; a run's is decided by the factory.
    let requestedBy: ScheduleRequester | undefined;
    if (caller.kind === 'run') {
      const run = state.runs.get(caller.runId);
      requestedBy = run ? requesterOfRun(state, run) : undefined;
      if (!requestedBy) {
        json(res, 403, { error: 'forbidden', reason: 'the factory cannot tell whose authority this schedule would carry' });
        return true;
      }
    } else {
      if (body.requestedBy !== undefined) {
        requestedBy = readRequester(body.requestedBy);
        if (!requestedBy) {
          json(res, 400, { error: 'invalid_field', field: 'requestedBy' });
          return true;
        }
      } else {
        requestedBy = existing ? existing.requestedBy : { kind: 'principal', actor: caller.actor };
      }
    }
    // An explicit surface wins; a bare legacy channelId reads as Discord; neither means the requester's preferred DM.
    const legacyChannel = (body.channelId as string | undefined) || (body.channel_id as string | undefined) || undefined;
    const surface: ScheduleSurface = explicitSurface ?? (legacyChannel ? { channel: 'discord', channelId: legacyChannel } : { channel: 'preferred' });
    const channelId = discordChannelOf(surface);
    const team = scheduleTeam(state, caller, agentId, body.teamId ?? existing?.teamId, requestedBy);
    if (!team.ok) {
      json(res, team.status, team.body);
      return true;
    }
    const schedule: ScheduledAction = {
      id,
      agentId,
      name: (body.name as string | undefined) || `Scheduled action for ${agentId}`,
      cron: body.cron.trim().split(/\s+/).join(' '),
      timezone,
      ...(channelId ? { channelId } : {}),
      surface,
      prompt: body.prompt,
      enabled: body.enabled !== false,
      createdAt: existing ? existing.createdAt : new Date().toISOString(),
      createdVia: existing ? existing.createdVia : (caller.kind === 'run' ? 'agent' : 'api'),
      requestedBy,
      ...(team.teamId ? { teamId: team.teamId } : {}),
    };
    if (!store) {
      json(res, 503, { error: 'schedules_unavailable' });
      return true;
    }
    store.save(schedule);
    ledgerSchedule(state, caller, 'SCHEDULE_CREATED', schedule);
    json(res, 200, { ok: true, schedule: shown(state, caller, schedule) });
    return true;
  }

  // PATCH / PUT / POST /api/v1/schedules/:id
  if (one && (req.method === 'PATCH' || req.method === 'PUT' || req.method === 'POST')) {
    if (!canWrite(caller, res)) return true;
    const id = decodeURIComponent(one[1]);
    const existing = store?.get(id);
    if (caller.kind === 'run' && (!existing || !runMayTouch(state, caller, existing))) {
      // Another agent's schedule looks exactly like a missing one: a run never learns which ids exist.
      json(res, 404, { error: 'not_found' });
      return true;
    }
    if (!existing) {
      json(res, 404, { error: 'not_found' });
      return true;
    }
    if (!canModifySchedule(state, caller, existing)) {
      if (caller.kind === 'run') {
        json(res, 404, { error: 'not_found' });
      } else {
        json(res, 403, { error: 'forbidden', reason: 'cannot modify a schedule created by another requester' });
      }
      return true;
    }
    const body = await readJson(req);
    if (caller.kind === 'run' && body.agentId && body.agentId !== caller.agentId) {
      json(res, 403, { error: 'forbidden', reason: 'a run schedules only for its own agent' });
      return true;
    }
    if (caller.kind === 'principal' && body.agentId && body.agentId !== existing.agentId) {
      json(res, 400, { error: 'cannot_change_agent' });
      return true;
    }
    if (body.id !== undefined && body.id !== id) {
      json(res, 400, { error: 'invalid_field', field: 'id' });
      return true;
    }
    if (body.cron !== undefined) {
      if (typeof body.cron !== 'string' || !body.cron.trim()) {
        json(res, 400, { error: body.cron === '' ? 'missing_cron' : 'invalid_cron' });
        return true;
      }
      const cronProblem = cronIssue(body.cron);
      if (cronProblem) {
        json(res, 400, { error: 'invalid_cron', reason: cronProblem });
        return true;
      }
    }
    if (body.prompt !== undefined) {
      if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
        json(res, 400, { error: 'missing_prompt' });
        return true;
      }
    }
    if (body.name !== undefined) {
      if (typeof body.name !== 'string') {
        json(res, 400, { error: 'invalid_field', field: 'name' });
        return true;
      }
    }
    if (body.timezone !== undefined) {
      if (typeof body.timezone !== 'string') {
        json(res, 400, { error: 'invalid_field', field: 'timezone' });
        return true;
      }
      if (!isTimeZone(body.timezone)) {
        json(res, 400, { error: 'invalid_timezone', timezone: body.timezone });
        return true;
      }
    }
    const rawChannel = body.channelId !== undefined ? body.channelId : body.channel_id;
    if (rawChannel !== undefined && !optionalString(rawChannel)) {
      json(res, 400, { error: 'invalid_field', field: 'channelId' });
      return true;
    }
    let patchSurface: ScheduleSurface | undefined;
    if (body.surface !== undefined) {
      const read = readSurface(body.surface);
      if ('invalid' in read) {
        json(res, 400, { error: 'invalid_field', field: read.invalid });
        return true;
      }
      patchSurface = read;
    }
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
      json(res, 400, { error: 'invalid_field', field: 'enabled' });
      return true;
    }
    if (caller.kind === 'principal' && body.requestedBy !== undefined) {
      const parsedReq = readRequester(body.requestedBy);
      if (!parsedReq) {
        json(res, 400, { error: 'invalid_field', field: 'requestedBy' });
        return true;
      }
    }
    if (!store) {
      json(res, 503, { error: 'schedules_unavailable' });
      return true;
    }
    // An explicit surface wins over the legacy channelId; clearing the legacy channelId reads as `preferred`.
    const surface: ScheduleSurface =
      patchSurface ??
      (rawChannel !== undefined
        ? rawChannel
          ? { channel: 'discord', channelId: rawChannel as string }
          : { channel: 'preferred' }
        : scheduleSurfaceOf(existing));
    const channelId = discordChannelOf(surface);
    const updated: ScheduledAction = {
      ...existing,
      name: body.name !== undefined ? (body.name as string) : existing.name,
      cron: body.cron !== undefined ? (body.cron as string).trim().split(/\s+/).join(' ') : existing.cron,
      timezone: body.timezone !== undefined ? (body.timezone as string) : existing.timezone,
      prompt: body.prompt !== undefined ? (body.prompt as string) : existing.prompt,
      enabled: body.enabled !== undefined ? (body.enabled as boolean) : existing.enabled,
      requestedBy: caller.kind === 'principal' && body.requestedBy !== undefined ? readRequester(body.requestedBy) : existing.requestedBy,
      surface,
      ...(channelId ? { channelId } : {}),
    };
    if (!channelId) {
      delete updated.channelId;
    }
    if (!updated.requestedBy) {
      delete updated.requestedBy;
    }
    // A change of team or of whose authority it carries is checked again; `null` takes the team off.
    if (caller.kind === 'principal' && body.teamId === null) delete updated.teamId;
    else if (body.teamId !== undefined || (updated.teamId && caller.kind === 'principal' && body.requestedBy !== undefined)) {
      const team = scheduleTeam(state, caller, existing.agentId, body.teamId ?? existing.teamId, updated.requestedBy);
      if (!team.ok) {
        json(res, team.status, team.body);
        return true;
      }
      if (team.teamId) updated.teamId = team.teamId;
      else delete updated.teamId;
    }
    store.save(updated);
    ledgerSchedule(state, caller, 'SCHEDULE_UPDATED', updated);
    json(res, 200, { ok: true, schedule: shown(state, caller, updated) });
    return true;
  }

  // DELETE
  if (!canWrite(caller, res)) return true;
  const id = decodeURIComponent(one![1]);
  const existing = store?.get(id);
  if (caller.kind === 'run' && (!existing || !runMayTouch(state, caller, existing))) {
    // Another agent's schedule looks exactly like a missing one: a run never learns which ids exist.
    json(res, 404, { error: 'not_found' });
    return true;
  }
  if (existing && !canModifySchedule(state, caller, existing)) {
    if (caller.kind === 'run') {
      json(res, 404, { error: 'not_found' });
    } else {
      json(res, 403, { error: 'forbidden', reason: 'cannot delete a schedule created by another requester' });
    }
    return true;
  }
  const deleted = existing ? Boolean(store?.delete(id)) : false;
  if (deleted && existing) ledgerSchedule(state, caller, 'SCHEDULE_DELETED', existing);
  json(res, 200, { ok: true, deleted });
  return true;
}
