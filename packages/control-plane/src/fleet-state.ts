/**
 * GAP-260: the fleet's one go/stop state, the resource a fleet's `SDLC_GLOBAL_STATE_URL` points at.
 *
 * `GET /api/v1/fleet/state` answers any live run of any agent (its run token; the state is not secret) or a person with
 * `agents.read`: `{status, coder_app_ready, reason, ops, effective, ...}`. `PUT` (and MCP `set_fleet_state`) is an
 * admin's alone (`fleet.state.set`); `status` is running, paused or deploy-freeze; a refused change is a 400, and an MCP
 * error (`isError`) over MCP. Until an admin sets it, it reads `paused`: the fleet's skills fail closed, and so does the
 * factory.
 *
 * GAP-268: a listed ops agent's run reports `ops` (`PUT /api/v1/fleet/state/ops`); its `deploying` 200 is the deploy lock
 * (`opsStep`). The lock is atomic only because the one control-plane process reads and writes it with no `await` in
 * between; a second control-plane writer would need a compare-and-set store.
 * Nothing here polls or schedules: a skill reads it when an event wakes it.
 *
 * #487: when the run holding an open deploy ends without closing it, the lock is released to `rolled-back`
 * (`releaseOpenDeploy`, from `onRunEnded` and once at start if the holder is already gone). No timer.
 *
 * #493: events that reach a fleet agent while the fleet is paused are spent, so an admin write that moves `status` out
 * of paused, or from deploy-freeze to running, wakes each fleet agent once (trigger `fleet-resumed`), and it catches up
 * by reading GitHub. The admin write is the trigger (and start-up finishes a cut-short fan-out): no timer.
 */
import type http from 'node:http';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { verifyRun } from '@beercanlabs/factory-gatekeeper/run-token';
import { createRun, isTerminal, type Run } from '@beercanlabs/factory-property-manager';
import { authorize } from '@beercanlabs/factory-bouncer';
import type { Principal } from '@beercanlabs/factory-auth';
import { bearerOf, identify, json, readJson, requirePrivilege, type FactoryState } from './app.js';

/** The admin's statuses. A stored value from before GAP-268 that is not one of these reads as paused. */
export const FLEET_STATUSES = ['running', 'paused', 'deploy-freeze'] as const;
export type FleetStatus = (typeof FLEET_STATUSES)[number];
/** The deploy states the ops leader reports (GAP-268). */
export const OPS_STATES = ['idle', 'deploying', 'prod-testing', 'rolled-back'] as const;
export type OpsState = (typeof OPS_STATES)[number];
/**
 * `runId`: the run holding the deploy (set by `deploying`, kept through `rolled-back`, cleared by `idle` and by an admin).
 * `deployId` (#482): the deploy's opaque id, given with `deploying`; with it a later run of the same agent can take the
 * lock over once the holding run has ended. Kept and cleared with `runId`.
 */
export type OpsRecord = { state: OpsState; by: string | null; at: string | null; reason: string | null; runId?: string | null; deployId?: string | null };
const NO_OPS: OpsRecord = { state: 'idle', by: null, at: null, reason: null, runId: null, deployId: null };
/**
 * #487: `by` after the holding run ends without closing the deploy. The agent and the open state stay in it so a
 * #482 takeover of that same deploy still applies. An intentional `rolled-back` (by is the agent) does not match.
 */
const RELEASED_BY = /^system:run-ended:([A-Za-z0-9][A-Za-z0-9._-]{0,127}):(deploying|prod-testing)$/;
const RELEASE_OUTCOME = /^(?:DONE|FAILED|TIMED_OUT|CANCELLED|PRE_FLIGHT_MISSING_SECRET|missing)$/;
const DEPLOY_ID = /^[A-Za-z0-9._@#/-]{1,128}$/;
export type EffectiveState = 'running' | 'paused' | 'deploy-freeze' | 'deploying' | 'prod-testing';
export type FleetState = {
  status: FleetStatus;
  /** Agents whose live runs may report `ops` (admin-managed). */
  opsAgents?: string[];
  ops?: OpsRecord;
  coder_app_ready: boolean;
  reason: string | null;
  updatedBy?: string;
  updatedAt?: string;
  /** Other flags a fleet's operator keeps beside the status (e.g. `pin_merged`): scalars only. */
  [flag: string]: unknown;
};
type Out = { status: number; body: unknown };

const UNSET: FleetState = { status: 'paused', coder_app_ready: false, reason: 'The fleet state has not been set: treated as paused.' };
const FLAG = /^[a-z][a-z0-9_]{0,39}$/;
const RESERVED = new Set(['status', 'coder_app_ready', 'reason', 'updatedBy', 'updatedAt', 'source', 'opsAgents', 'ops', 'effective', 'force']);
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_OPS_AGENTS = 20;
const MAX_FLAGS = 20;
/** A reason is kept to this many code points after cleaning; longer raw text than MAX_REASON_INPUT is refused. */
const MAX_REASON = 500;
const MAX_REASON_INPUT = 8000;

/**
 * A stored admin status from before GAP-268 (deploying, prod-testing, rolled-back) or any other value that is not an
 * admin status loads as paused, so `status` and `effective` agree; the next admin write stores it.
 */
function normalized(raw: FleetState): FleetState {
  if ((FLEET_STATUSES as readonly string[]).includes(raw.status)) return raw;
  // Every part goes through the one reason cleaner: the file is outside the API's checks, and every run reads `reason`.
  const was = sanitizeReason(String(raw.status).slice(0, 40)) ?? '(blank)';
  const prior = typeof raw.reason === 'string' ? sanitizeReason(raw.reason) : null;
  const freeze = was === 'rolled-back' ? ' A rollback freeze was recorded.' : '';
  console.warn(`[control-plane] fleet state: stored status "${was}" is not running, paused or deploy-freeze; it reads as paused.${freeze}`);
  const reason = sanitizeReason(`The stored status "${was}" is no longer an admin status: treated as paused.${freeze}${prior ? ` (was: ${prior})` : ''}`);
  return { ...raw, status: 'paused', reason };
}

/**
 * The stored `ops` record is outside the API's checks. An unknown state, or a deploy open with no holding run (a lock
 * nobody can release but an admin), loads as `rolled-back`: effective `deploy-freeze` until an admin clears it. The
 * file is not rewritten on load. Mutates `fs`; returns what was wrong.
 */
function checkedOps(fs: FleetState): string | undefined {
  const o = fs.ops as unknown;
  if (o === undefined || o === null) return undefined;
  const rec = typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>) : {};
  const st = rec.state;
  const runId = typeof rec.runId === 'string' && rec.runId ? rec.runId : null;
  let issue: string | undefined;
  if (typeof st !== 'string' || !OPS_STATES.includes(st as OpsState)) issue = 'unknown-state';
  else if ((st === 'deploying' || st === 'prod-testing') && !runId) issue = 'no-run';
  if (!issue) return undefined;
  const shown = typeof st === 'string' ? st : st !== undefined ? JSON.stringify(st) : typeof o === 'object' ? 'missing' : String(o);
  const was = sanitizeReason(String(shown).slice(0, 40)) ?? '(blank)';
  const why = issue === 'no-run' ? `stored ops state "${was}" has no holding run` : `stored ops state "${was}" is not an ops state`;
  console.warn(`[control-plane] fleet state: ${why}; it reads as rolled-back (effective deploy-freeze) until an admin clears it`);
  fs.ops = { state: 'rolled-back', by: 'system:fleet-state-load', at: now(), reason: sanitizeReason(`The ${why}: treated as rolled-back.`), runId };
  return issue;
}

/** A stored `ops.at` is kept only when it parses as an ISO timestamp (#487). The file is not rewritten. */
function timestampOrNull(v: unknown): string | null {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(v)) return null;
  return Number.isFinite(Date.parse(v)) ? v : null;
}

/**
 * Text a run reads (the top-level reason, ops.reason and ops.by) goes through the one cleaner on load, in memory only:
 * the file is outside the API's checks. Not text, it reads as null. `ops.at` is a timestamp or null.
 */
function cleanText(fs: FleetState): void {
  const clean = (v: unknown): string | null => (typeof v === 'string' ? sanitizeReason(v) : null);
  fs.reason = clean(fs.reason);
  if (fs.ops && typeof fs.ops === 'object' && !Array.isArray(fs.ops)) {
    const d = fs.ops.deployId;
    fs.ops = {
      ...fs.ops,
      reason: clean(fs.ops.reason),
      by: clean(fs.ops.by),
      at: timestampOrNull(fs.ops.at),
      deployId: typeof d === 'string' && DEPLOY_ID.test(d) ? d : null,
    };
  }
}

/** Called once at start, after the ledger is open: an `ops` record repaired on load is audited. */
export function auditFleetStateLoad(state: FactoryState): void {
  const issue = state.fleetState?.opsIssue;
  if (!issue) return;
  state.ledger.append({ timestamp: now(), agentId: 'factory', type: 'action', action: 'FLEET_OPS_STATE_INVALID', actor: 'system:fleet-state-load', mcpName: `fleet-ops:invalid:${issue}->rolled-back` });
}

/** One small JSON document, written whole and renamed into place. In memory when no file is given. */
export class FleetStateStore {
  private current: FleetState | undefined;
  constructor(private readonly file?: string) {
    if (!file) return;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as FleetState;
      if (raw && typeof raw.status === 'string') this.current = normalized(raw);
    } catch {
      this.current = undefined;
    }
    if (this.current) cleanText(this.current);
    this.opsIssue = this.current ? checkedOps(this.current) : undefined;
  }

  /** Why the stored `ops` record was not trusted on load (audited once by `auditFleetStateLoad`). */
  opsIssue: string | undefined;

  get(): FleetState {
    return structuredClone(this.current ?? UNSET);
  }

  set(next: FleetState): FleetState {
    this.current = structuredClone(next);
    if (this.file) {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.current), 'utf8');
      renameSync(tmp, this.file);
    }
    return this.get();
  }
}

const storeOf = (state: FactoryState): FleetStateStore => (state.fleetState ??= new FleetStateStore());
const now = () => new Date().toISOString();

/** GAP-268: the one cleaner for every reason. Every run reads it, and it may carry output a PR author shaped. */
export function sanitizeReason(raw: string): string | null {
  // A lone surrogate becomes U+FFFD (String.prototype.toWellFormed, Node 20+).
  const whole = typeof (raw as { toWellFormed?: () => string }).toWellFormed === 'function' ? (raw as unknown as { toWellFormed: () => string }).toWellFormed() : raw;
  const cleaned = whole
    .replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, '')
    .replace(/(?:\u001b\]|\u009d)[^\u0007\u001b\u009c]{0,512}(?:\u0007|\u001b\\|\u009c)?/g, '')
    .replace(/\u001b[ -/]*[0-~]?/g, '')
    .replace(/[\t\n\v\f\r\u0085\u2028\u2029]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    // Format characters (\p{Cf}: bidi, zero-width, tag characters, soft hyphen, ...) and variation selectors can carry
    // text a person cannot see but a model reads. U+200D also splits joined emoji, and U+FE0F plain-text emoji.
    .replace(/[\p{Cf}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}]/gu, '')
    .replace(/ {2,}/g, ' ')
    .trim();
  const points = Array.from(cleaned);
  const capped = points.length > MAX_REASON ? points.slice(0, MAX_REASON).join('').trimEnd() : cleaned;
  return capped || null;
}

/** undefined: not given; null: cleared (or nothing left after cleaning); a string: the cleaned text. */
function reasonIn(raw: unknown): string | null | undefined | { error: string } {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'string' || raw.length > MAX_REASON_INPUT) return { error: `reason must be text, at most ${MAX_REASON_INPUT} characters (kept to ${MAX_REASON})` };
  return sanitizeReason(raw);
}
const isErr = (v: unknown): v is { error: string } => typeof v === 'object' && v !== null && 'error' in v;

/** R0: an ops agent is a registered agent, not a helper (ephemeral) and not retired or purged. */
function opsAgentOk(state: FactoryState, id: string): boolean {
  const a = state.agents.get(id) as { ephemeral?: unknown; state?: string } | undefined;
  return !!a && !a.ephemeral && a.state !== 'RETIRED_PENDING_PURGE' && a.state !== 'PURGED';
}

const runLive = (state: FactoryState, runId: string | null | undefined): boolean => {
  const r = runId ? state.runs.get(runId) : undefined;
  return !!r && !isTerminal(r.state);
};

/**
 * An admin's change. `status` is required; `coder_app_ready` and flags not given keep their value; a flag set to null
 * is removed; `reason` not given is cleared when the status changes. An `ops` write (R7) clears the holding run, and
 * needs `force: true` while that run is live (409 `deploy_run_live`).
 */
export function setFleetState(state: FactoryState, body: Record<string, unknown>, principal: Principal): Out {
  const prior = storeOf(state).get();
  if (typeof body.status !== 'string' || !FLEET_STATUSES.includes(body.status as FleetStatus)) {
    return { status: 400, body: { error: `status must be one of ${FLEET_STATUSES.join(', ')}` } };
  }
  if (body.coder_app_ready !== undefined && typeof body.coder_app_ready !== 'boolean') return { status: 400, body: { error: 'coder_app_ready must be true or false' } };
  const r = reasonIn(body.reason);
  if (isErr(r)) return { status: 400, body: r };
  const opsAgents = parseOpsAgents(state, body.opsAgents, prior.opsAgents);
  if (isErr(opsAgents)) return { status: 400, body: opsAgents };
  const ops = parseAdminOps(body.ops, prior.ops, principal.actor);
  if (isErr(ops)) return { status: 400, body: ops };
  const flags: Record<string, unknown> = Object.fromEntries(Object.entries(prior).filter(([k]) => !RESERVED.has(k)));
  for (const [k, v] of Object.entries(body)) {
    if (RESERVED.has(k)) continue;
    if (!FLAG.test(k)) return { status: 400, body: { error: `flag ${JSON.stringify(k.slice(0, 40))} is not a lowercase name` } };
    if (v === null) delete flags[k];
    else if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.length <= 200)) flags[k] = v;
    else return { status: 400, body: { error: `flag ${k} must be true, false, a number or short text` } };
  }
  if (Object.keys(flags).length > MAX_FLAGS) return { status: 400, body: { error: `at most ${MAX_FLAGS} flags` } };
  const forced = body.ops !== undefined && runLive(state, prior.ops?.runId);
  if (forced && body.force !== true) {
    return { status: 409, body: { error: 'deploy_run_live', runId: prior.ops?.runId, message: 'A live run holds the deploy: send force: true to clear it' } };
  }
  const status = body.status as FleetStatus;
  const reason = r !== undefined ? r : status === prior.status ? prior.reason : null;
  const next = storeOf(state).set({
    ...flags,
    ...(opsAgents.length ? { opsAgents } : {}),
    ...(ops ? { ops } : {}),
    status,
    coder_app_ready: typeof body.coder_app_ready === 'boolean' ? body.coder_app_ready : prior.coder_app_ready,
    reason,
    updatedBy: principal.actor,
    updatedAt: new Date().toISOString(),
  });
  state.ledger.append({
    timestamp: new Date().toISOString(),
    agentId: 'factory',
    type: 'action',
    action: 'FLEET_STATE_SET',
    actor: principal.actor,
    mcpName: `fleet-state:${prior.status}->${status}${next.coder_app_ready ? ':coder-ready' : ''}`,
  });
  const audit = (action: string, mcpName: string) => state.ledger.append({ timestamp: now(), agentId: 'factory', type: 'action', action, actor: principal.actor, mcpName });
  if (JSON.stringify(prior.opsAgents ?? []) !== JSON.stringify(opsAgents)) audit('FLEET_OPS_AGENTS_SET', `fleet-ops-agents:${opsAgents.join(',') || '-'}`);
  if (body.ops !== undefined) audit('FLEET_OPS_STATE_SET', `fleet-ops:${prior.ops?.state ?? 'idle'}->${ops?.state ?? 'idle'}:admin${forced ? ':forced' : ''}`);
  // #493: decided in this same synchronous write, so one transition is one set of wakes (a second write is running->running).
  // Any move out of paused wakes (deploy-freeze lets review and intake act), and so does deploy-freeze -> running (the ops
  // leader may deploy again).
  if ((prior.status === 'paused' && status !== 'paused') || (prior.status === 'deploy-freeze' && status === 'running')) {
    const transition = randomUUID();
    const ids = fleetAgentIds(state, next.opsAgents);
    audit('FLEET_RESUMED', `fleet-resumed:${transition}:${prior.status}:${ids.join(',') || '-'}`);
    void wakeFleet(state, ids, transition, prior.status).catch((err) => console.warn('[control-plane] fleet-resumed wakes failed:', err));
  }
  return { status: 200, body: viewOf(state, next, 'admin') };
}

/** #493: the skills that make an agent a fleet agent (the conductor, the reviewer, the ops leader). */
export const FLEET_SKILLS = ['sdlc-conductor', 'sdlc-reviewer', 'sdlc-ops'] as const;
export const FLEET_RESUMED = 'fleet-resumed';

/** #493: the registered agents (not helpers, not retired or purged) that adopted a fleet skill, plus `opsAgents`. */
export function fleetAgentIds(state: FactoryState, opsAgents: string[] | undefined): string[] {
  const out = new Set<string>();
  for (const a of state.agents.values()) {
    if (!opsAgentOk(state, a.id)) continue;
    const skills = new Set([...(a.skillIds ?? []), ...(state.configs?.current(a.id)?.skills ?? []).map((sk) => sk.id)]);
    if (FLEET_SKILLS.some((sk) => skills.has(sk))) out.add(a.id);
  }
  for (const id of opsAgents ?? []) if (opsAgentOk(state, id)) out.add(id);
  return [...out].sort();
}

/**
 * #495: `createRun` returns 2xx with the run already `FAILED` when `runtime.start` throws. That run never reached
 * `WORKING` (no `startedAt`). It is not a wake.
 */
const failedAtStart = (run: Run): boolean => run.state === 'FAILED' && run.startedAt === undefined;

/** One wake through `createRun` (kill switch, budget and policy apply) and one ledger row; never retried. */
async function wakeOne(state: FactoryState, agentId: string, transition: string, from: string, woke: 'woken' | 'recovered'): Promise<void> {
  let runId: string | undefined;
  let refused: string | undefined;
  let failed = false;
  try {
    const out = await createRun(state, agentId, {
      actor: 'factory:fleet-resumed',
      trigger: FLEET_RESUMED,
      input: { event: { type: FLEET_RESUMED, transition, from } },
    });
    if (out.status < 300) {
      const run = out.body as Run;
      runId = run.runId;
      // #495: a start that throws is final (`failed_to_start`), never `woken`. Nothing event-driven retries it.
      failed = failedAtStart(run);
    } else refused = String((out.body as { error?: unknown } | undefined)?.error ?? `status_${out.status}`);
  } catch (err) {
    refused = err instanceof Error ? err.name || 'error' : 'error';
  }
  const outcome = runId ? (failed ? `failed_to_start:${runId}` : woke) : `refused:${refused}`;
  wakeRow(state, agentId, transition, outcome, runId);
}

const wakeRow = (state: FactoryState, agentId: string, transition: string, outcome: string, runId?: string) =>
  state.ledger.append({
    timestamp: now(),
    agentId,
    type: 'action',
    action: 'FLEET_RESUMED_WAKE',
    actor: 'factory:fleet-resumed',
    ...(runId ? { runId } : {}),
    mcpName: `fleet-resumed:${transition}:${outcome}`,
  });

async function wakeFleet(state: FactoryState, ids: string[], transition: string, from: string): Promise<void> {
  for (const agentId of ids) await wakeOne(state, agentId, transition, from, 'woken');
}

/**
 * #493 (jury B2): at start, finish a fan-out a previous control plane did not (it awaits one task start per agent). Only
 * the latest `FLEET_RESUMED` transition counts, and nothing when the fleet now reads paused. A listed agent with neither a
 * `FLEET_RESUMED_WAKE` row for it nor a run of it is woken (`recovered`); one with a run but no row (a crash between the
 * two) gets its row (`recorded`, or `failed_to_start` when that run never started) and no second run. One row per agent,
 * never retried, no timer.
 */
const recovering = new WeakSet<FactoryState>();
export async function resumeFleetWakes(state: FactoryState): Promise<void> {
  if (recovering.has(state)) return;
  recovering.add(state);
  if (storeOf(state).get().status === 'paused') return;
  const all = state.ledger.query();
  const head = all.filter((e) => e.action === 'FLEET_RESUMED').at(-1);
  const m = /^fleet-resumed:([0-9a-f-]{36}):([a-z-]+):(.+)$/.exec(String(head?.mcpName ?? ''));
  if (!m) return;
  const [, transition, from, list] = m;
  const ids = list === '-' ? [] : list.split(',');
  const rowed = new Set(all.filter((e) => e.action === 'FLEET_RESUMED_WAKE' && e.mcpName?.startsWith(`fleet-resumed:${transition}:`)).map((e) => e.agentId));
  for (const agentId of ids) {
    if (rowed.has(agentId)) continue;
    const run = state.runs
      .list({ agentId })
      .find((r) => r.trigger === FLEET_RESUMED && (r.input as { event?: { transition?: unknown } } | undefined)?.event?.transition === transition);
    if (run) wakeRow(state, agentId, transition, failedAtStart(run) ? `failed_to_start:${run.runId}` : 'recorded', run.runId);
    else await wakeOne(state, agentId, transition, from, 'recovered');
  }
}

/** `opsAgents` from an admin: not given keeps it, null or [] clears it; otherwise registered agents (R0), sorted. */
function parseOpsAgents(state: FactoryState, raw: unknown, prior: string[] | undefined): string[] | { error: string; agent?: string } {
  if (raw === undefined) return prior ?? [];
  if (raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_OPS_AGENTS || !raw.every((a) => typeof a === 'string' && AGENT_ID.test(a))) {
    return { error: `opsAgents must be a list of at most ${MAX_OPS_AGENTS} agent ids` };
  }
  const unknown = (raw as string[]).find((a) => !opsAgentOk(state, a));
  if (unknown) return { error: 'unknown_agent', agent: unknown };
  return [...new Set(raw as string[])].sort();
}

/** `ops` from an admin: not given keeps it; null is idle; `{state, reason?}` sets any ops state. The holding run is cleared. */
function parseAdminOps(raw: unknown, prior: OpsRecord | undefined, actor: string): OpsRecord | undefined | { error: string } {
  if (raw === undefined) return prior;
  if (raw === null) return { state: 'idle', by: actor, at: now(), reason: null, runId: null, deployId: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'ops must be null or {state, reason?}' };
  const o = raw as Record<string, unknown>;
  const bad = opsBodyError(o);
  if (bad) return { error: bad };
  const r = reasonIn(o.reason);
  if (isErr(r)) return r;
  return { state: o.state as OpsState, by: actor, at: now(), reason: r ?? null, runId: null, deployId: null };
}

/** An admin's `ops` takes `state` and `reason`; a run's also `deployId` and `takeover: true` (#482). */
function opsBodyError(o: Record<string, unknown>, run = false): string | undefined {
  if (typeof o.state !== 'string' || !OPS_STATES.includes(o.state as OpsState)) return `state must be one of ${OPS_STATES.join(', ')}`;
  const fields = run ? ['state', 'reason', 'deployId', 'takeover'] : ['state', 'reason'];
  const extra = Object.keys(o).find((k) => !fields.includes(k));
  if (extra) return `unknown field ${JSON.stringify(extra.slice(0, 40))}`;
  if (o.deployId !== undefined && (typeof o.deployId !== 'string' || !DEPLOY_ID.test(o.deployId))) return 'deployId must be 1 to 128 characters of A-Z a-z 0-9 . _ @ # / -';
  if (o.takeover !== undefined && o.takeover !== true) return 'takeover must be true when given';
  return undefined;
}

/** GAP-268: the one state the fleet acts on. The admin's status first, then what the ops leader reports. */
export function effectiveOf(fs: Pick<FleetState, 'status' | 'ops'>): EffectiveState {
  if (fs.status === 'deploy-freeze') return 'deploy-freeze';
  if (fs.status !== 'running') return 'paused';
  const ops = fs.ops?.state;
  if (ops === 'rolled-back') return 'deploy-freeze';
  if (ops === 'deploying' || ops === 'prod-testing') return ops;
  return 'running';
}

/** A read. Only admins see the holding run (and whether it is live); runs do not see `opsAgents`. */
function viewOf(state: FactoryState, fs: FleetState, who: 'admin' | 'reader' | 'run') {
  const { runId, ...ops } = { ...NO_OPS, ...fs.ops };
  const out: Record<string, unknown> = { ...fs, ops: who === 'admin' ? { ...ops, runId: runId ?? null, runLive: runLive(state, runId) } : ops, effective: effectiveOf(fs) };
  if (who === 'run') delete out.opsAgents;
  return out;
}

type Step = { ok: true; ops?: OpsRecord; kept?: true; takenFrom?: string } | { ok: false; error: string };
/** A run's write: `deployId` and `takeover` (#482); `holderLive` is whether the holding run is still live. */
export type OpsWrite = { deployId?: string; takeover?: boolean; holderLive?: boolean };

/** GAP-268 R1 to R6 (DESIGN_AUTHORITY.md), against the stored record. A deploy is open in deploying and prod-testing, held by `ops.runId`. */
export function opsStep(prior: FleetState, t: OpsState, runId: string, agentId: string, reason: string | null | undefined, w: OpsWrite = {}): Step {
  const o = { ...NO_OPS, ...prior.ops };
  const mine = !!o.runId && o.runId === runId;
  const fail = (error: string): Step => ({ ok: false, error });
  if (w.takeover && !mine) {
    // #482: the same agent's later run, on the same deploy, once the holder has ended. Then the step runs as the holder.
    // #487: an automatic release is already `rolled-back`, and that same deploy can still be taken over. An intentional
    // rolled-back (the agent chose it) cannot.
    const released = o.state === 'rolled-back' ? RELEASED_BY.exec(o.by ?? '') : null;
    if (o.state === 'rolled-back' && !released) return fail('rolled_back_requires_admin');
    const open = released ? { ...o, state: released[2] as OpsState, by: released[1] } : o;
    if (open.state !== 'deploying' && open.state !== 'prod-testing') return fail('invalid_transition');
    if (open.by !== agentId) return fail('not_the_deploying_run');
    if (!open.deployId || open.deployId !== w.deployId) return fail('deploy_id_mismatch');
    if (w.holderLive) return fail('deploy_in_progress');
    // R6 (jury #484 B1): a paused or frozen fleet is not deployed further by a new run; it may only close or roll back.
    if (prior.status !== 'running' && t !== 'idle' && t !== 'rolled-back') return fail('fleet_not_running');
    const step = opsStep({ ...prior, ops: { ...open, runId } }, t, runId, agentId, reason);
    if (!step.ok) return step;
    // Into the same state: the record is the new holder's (its reason, or none), not the ended run's.
    return { ok: true, takenFrom: open.runId ?? '', ops: step.ops ?? { ...open, runId, by: agentId, reason: reason ?? null, at: now() } };
  }
  // Jury #484 B2: the holder may name the deploy once while it has none; naming another one is refused, never dropped.
  if (mine && w.deployId !== undefined && o.deployId && o.deployId !== w.deployId) return fail('deploy_id_mismatch');
  const named = mine && w.deployId !== undefined && !o.deployId && o.state !== 'rolled-back' ? w.deployId : undefined;
  const keep = { deployId: t === 'deploying' && o.state === 'idle' ? (w.deployId ?? null) : (o.deployId ?? named ?? null) };
  const rec = (st: OpsState, holder: string | null): OpsRecord => ({ state: st, by: agentId, at: now(), reason: reason ?? null, runId: holder, deployId: holder ? keep.deployId : null });
  if (o.state === 'rolled-back') return t === 'rolled-back' && mine ? { ok: true, kept: true } : fail('rolled_back_requires_admin');
  if (t === 'idle' && o.state === 'idle') return { ok: true };
  if (t === o.state && mine) {
    if (named) return { ok: true, ops: { ...o, deployId: named, ...(reason !== undefined ? { reason } : {}), at: now() } };
    return reason === undefined || reason === o.reason ? { ok: true } : { ok: true, ops: { ...o, reason, at: now() } };
  }
  if (t === 'deploying') {
    if (prior.status !== 'running') return fail('fleet_not_running');
    if (o.state === 'idle') return { ok: true, ops: rec('deploying', runId) };
    return fail(mine ? 'invalid_transition' : 'deploy_in_progress');
  }
  if (o.state === 'idle') return fail('invalid_transition');
  if (!mine) return fail('not_the_deploying_run');
  if (t === 'prod-testing') return { ok: true, ops: rec('prod-testing', runId) };
  return { ok: true, ops: rec(t, t === 'idle' ? null : runId) };
}

/** GAP-268: the ops leader's report (R0 re-checked). Synchronous from the read to the write: this is the deploy lock. */
export function setFleetOpsState(state: FactoryState, body: Record<string, unknown>, run: { runId: string; agentId: string; actor?: string }): Out {
  const prior = storeOf(state).get();
  const audit = (action: string, mcpName: string) =>
    state.ledger.append({ timestamp: now(), agentId: run.agentId, runId: run.runId, type: 'action', action, actor: run.actor ?? `agent:${run.agentId}`, mcpName });
  const deny = (status: number, error: string, message?: string): Out => (audit('FLEET_OPS_STATE_DENIED', `fleet-ops:${error}`), { status, body: { error, ...(message ? { message } : {}) } });
  if (!(prior.opsAgents ?? []).includes(run.agentId) || !opsAgentOk(state, run.agentId)) {
    return deny(403, 'not_an_ops_agent', 'This agent is not a current agent in the fleet state opsAgents list');
  }
  if ('status' in body || (typeof body.state === 'string' && (FLEET_STATUSES as readonly string[]).includes(body.state))) {
    return deny(403, 'admin_state', 'Only an admin sets the fleet status (running, paused, deploy-freeze)');
  }
  const bad = opsBodyError(body, true);
  const r = reasonIn(body.reason);
  if (bad || isErr(r)) {
    audit('FLEET_OPS_STATE_DENIED', 'fleet-ops:bad_request');
    return { status: 400, body: { error: bad ?? (r as { error: string }).error } };
  }
  const t = body.state as OpsState;
  const w: OpsWrite = { deployId: body.deployId as string | undefined, takeover: body.takeover === true, holderLive: runLive(state, prior.ops?.runId) };
  const step = opsStep(prior, t, run.runId, run.agentId, r, w);
  const was = prior.ops?.state ?? 'idle';
  if (!step.ok) return deny(409, step.error);
  let next = prior;
  if (step.kept) audit('FLEET_OPS_STATE_RETRY', 'fleet-ops:rolled-back:reason-kept');
  else if (step.ops) {
    next = storeOf(state).set({ ...prior, ops: step.ops });
    if (step.takenFrom !== undefined) audit('FLEET_OPS_LOCK_TAKEOVER', `fleet-ops-takeover:${step.takenFrom || '-'}->${run.runId}:${w.deployId}:${t}`);
    audit('FLEET_OPS_STATE_SET', `fleet-ops:${was}->${t}${step.takenFrom !== undefined ? ':takeover' : ''}`);
  }
  const view = viewOf(state, next, 'run');
  return { status: 200, body: { ...view, ops: { ...(view.ops as OpsRecord), runId: next.ops?.runId ?? null } } };
}

/** R0: retiring or purging an agent takes it off `opsAgents` (audited); reinstating it does not put it back. */
export function dropOpsAgent(state: FactoryState, agentId: string, actor: string, why: 'retired' | 'purged'): void {
  const prior = storeOf(state).get();
  if (!(prior.opsAgents ?? []).includes(agentId)) return;
  const { opsAgents: _old, ...rest } = prior;
  const left = (prior.opsAgents ?? []).filter((a) => a !== agentId);
  storeOf(state).set({ ...rest, ...(left.length ? { opsAgents: left } : {}) });
  state.ledger.append({ timestamp: now(), agentId: 'factory', type: 'action', action: 'FLEET_OPS_AGENTS_SET', actor, mcpName: `fleet-ops-agents:-${agentId}:${why}` });
}

const isAdmin = (p: Principal): boolean => authorize({ principal: p, privilege: 'fleet.state.set' }).allowed;

/** Handles `GET`/`PUT /api/v1/fleet/state` and `PUT /api/v1/fleet/state/ops`; false for any other path. */
export async function handleFleetState(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  if (path === '/api/v1/fleet/state' && req.method === 'GET') {
    const verdict = await verifyRun({ tokens: state.runTokens, token: bearerOf(req), runOf: (id) => state.runs.get(id), ended: (r) => isTerminal(r.state) });
    if (verdict.kind === 'refused') return json(res, 401, { error: 'invalid_run_token' }), true;
    if (verdict.kind === 'ok') return json(res, 200, viewOf(state, storeOf(state).get(), 'run')), true;
    const reader = await requirePrivilege(req, res, state, 'agents.read');
    if (!reader) return true;
    return json(res, 200, viewOf(state, storeOf(state).get(), isAdmin(reader) ? 'admin' : 'reader')), true;
  }
  if (path === '/api/v1/fleet/state' && req.method === 'PUT') {
    const principal = await requirePrivilege(req, res, state, 'fleet.state.set');
    if (!principal) return true;
    let body: Record<string, unknown>;
    try {
      body = await readJson(req);
    } catch {
      return json(res, 400, { error: 'invalid_json' }), true;
    }
    const out = setFleetState(state, body, principal);
    return json(res, out.status, out.body), true;
  }
  if (path === '/api/v1/fleet/state/ops' && req.method === 'PUT') {
    const verdict = await verifyRun({ tokens: state.runTokens, token: bearerOf(req), runOf: (id) => state.runs.get(id), ended: (r) => isTerminal(r.state) });
    if (verdict.kind === 'refused') return json(res, 401, { error: 'invalid_run_token' }), true;
    if (verdict.kind !== 'ok') {
      // A person (any role, admin included) is refused: an admin changes the fleet state through PUT /api/v1/fleet/state.
      const who = await identify(req, state);
      return who.ok ? json(res, 403, { error: 'run_token_required', message: 'Only an ops agent run reports ops state; admins use PUT /api/v1/fleet/state' }) : json(res, 401, { error: 'unauthorized' }), true;
    }
    let body: Record<string, unknown>;
    try {
      body = await readJson(req);
    } catch {
      return json(res, 400, { error: 'invalid_json' }), true;
    }
    // The run id is the token's, never the body's.
    const out = setFleetOpsState(state, body && typeof body === 'object' && !Array.isArray(body) ? body : {}, verdict.run);
    return json(res, out.status, out.body), true;
  }
  return false;
}

/** MCP: read the state (any reader; the holding run's id to an admin only). */
export function fleetStateOf(state: FactoryState, principal?: Principal) {
  return viewOf(state, storeOf(state).get(), principal && isAdmin(principal) ? 'admin' : 'reader');
}

/** Run MCP: whether this agent is a current ops agent (lists `set_fleet_ops_state`). */
export const isOpsAgent = (state: FactoryState, agentId: string): boolean => (storeOf(state).get().opsAgents ?? []).includes(agentId) && opsAgentOk(state, agentId);

/**
 * #487: the run that holds `deploying` or `prod-testing` ended without closing it. The lock becomes `rolled-back`
 * (effective deploy-freeze) and is ledgered. `deployId` stays, and `by` names the agent and the open state so a #482
 * takeover of that same deploy still applies. A run that already closed the deploy (idle, or its own rolled-back) is left alone.
 */
export function releaseOpenDeploy(state: FactoryState, runId: string, outcome: string): boolean {
  const prior = storeOf(state).get();
  const ops = prior.ops ? { ...NO_OPS, ...prior.ops } : undefined;
  if (!ops || (ops.state !== 'deploying' && ops.state !== 'prod-testing') || ops.runId !== runId) return false;
  const agentId = ops.by && AGENT_ID.test(ops.by) ? ops.by : 'unknown';
  const label = RELEASE_OUTCOME.test(outcome) ? outcome : 'ended';
  const next: OpsRecord = {
    state: 'rolled-back',
    by: `system:run-ended:${agentId}:${ops.state}`,
    at: now(),
    reason: sanitizeReason(`The run holding the deploy ended (${label}) without closing it: treated as rolled-back.`),
    runId,
    deployId: ops.deployId ?? null,
  };
  storeOf(state).set({ ...prior, ops: next });
  state.ledger.append({
    timestamp: now(),
    agentId: 'factory',
    type: 'action',
    action: 'FLEET_OPS_LOCK_RELEASED',
    actor: 'system:run-ended',
    runId,
    mcpName: `fleet-ops-release:${ops.state}->rolled-back:${label}`,
  });
  console.warn(`[control-plane] fleet state: run ${runId} ended (${label}) while ${ops.state}; the deploy lock is released to rolled-back`);
  return true;
}

/** #487: the holder is already missing or terminal (this process did not see it end). Once, at start. No timer. */
export function releaseStaleDeployLock(state: FactoryState): boolean {
  const ops = storeOf(state).get().ops;
  if (!ops?.runId || (ops.state !== 'deploying' && ops.state !== 'prod-testing')) return false;
  const holder = state.runs.get(ops.runId);
  if (holder && !isTerminal(holder.state)) return false;
  return releaseOpenDeploy(state, ops.runId, holder ? holder.state : 'missing');
}

/** Wires the release to the end of every run, and finishes a lock whose holder was already gone at start. */
const deployLockWired = new WeakSet<FactoryState>();
export function wireDeployLockRelease(state: FactoryState): void {
  if (deployLockWired.has(state)) return;
  deployLockWired.add(state);
  const prior = state.onRunEnded;
  state.onRunEnded = (run) => {
    prior?.(run);
    try {
      releaseOpenDeploy(state, run.runId, run.state);
    } catch (err) {
      console.warn(`[control-plane] deploy-lock release for ${run.runId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  try {
    releaseStaleDeployLock(state);
  } catch (err) {
    console.warn(`[control-plane] could not release a stale deploy lock: ${err instanceof Error ? err.message : String(err)}`);
  }
}
