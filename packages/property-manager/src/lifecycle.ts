/**
 * The Property Manager's run lifecycle (DESIGN_AUTHORITY.md §6.15, L1 to L6): waking an agent (`createRun`), starting a queued
 * run, finishing it, parking and unparking it, the idle timeout, the turn mailbox, the kill switch, health checks and
 * the reconcile of runs whose tasks outlive the process. Moved out of the control plane's `app.ts` (TSK-183, GAP-132).
 *
 * `PropertyManagerState` is the part of the control plane's `FactoryState` this code reads and writes, so the package does not
 * import the control plane; `FactoryState` is assignable to it. The HTTP handlers that call these functions stay in
 * `control-plane`, where the Bouncer's privileges and the Gatekeeper's run-token rule meet a request.
 */
import { canonicalArchetype, SYSTEM_TEMPLATES, systemBaseUrlVariable } from '@beercanlabs/factory-contract';
import { gatekeeperEgressEnv, notebookEnv } from '@beercanlabs/factory-hydrate';
import { checkStanding, isZeroPrice, workOf, ZERO_BUDGET_LIMITS, type BudgetLimits, type SpendTracker } from '@beercanlabs/factory-budget';
import type { AuthenticatedCaller } from '@beercanlabs/factory-bouncer';
import type { FactoryMetrics } from '@beercanlabs/factory-inspector';
import { StateFileDamagedError, type LedgerStore } from '@beercanlabs/factory-ledger';
import { bindSecrets, type SecretProvider } from '@beercanlabs/factory-secrets-bind';
import { SYSTEM_SERVICE_IDS, isHouseStaffId, registryOf, type AgentRecord } from '@beercanlabs/factory-registrar';
import { checkCallbackUrl, deliverCallback, type CallbackPolicy } from './callbacks.js';
import { isTerminal, type Run, type RunState, type RunStore, type RunTokens } from './runs.js';
import type { Runtime } from './runtime.js';
import { isHeldSecret } from './aws/gatekeeper-held.js';
import type { MailboxStore, StoredMessage } from './mailbox-store.js';
import type { ReadyContainers } from './ready.js';
import { boxKey, laneOf, runsSideBySide } from './lanes.js';
import { memoryFolder } from './memory-access.js';
import { effectiveMindPrefix } from './mind-prefix.js';
import { noteStartStages, stageSeconds, startStages } from './start-timing.js';

export type Outcome<T> = { status: number; body: T | { error: string; [k: string]: unknown } };


/** What the lifecycle reads from the policy store: the budget it enforces and the routes it hands the run. */
export type PropertyManagerPolicies = {
  get(agentId: string): {
    budgetUsd?: BudgetLimits;
    routes?: string[];
    models?: string[];
    currentModel?: string | null;
    primaryModel?: string | null;
    secondaryModel?: string | null;
    /** M2 (GAP-552): the approved model chosen for a kind of work. */
    modelsByWork?: { schedule?: string; background?: string; helper?: string };
    /** GAP-255: an admin's non-secret deployment settings for the agent's runs. */
    env?: Record<string, string>;
    /** RT7: keep one container waiting for this agent. */
    alwaysWarm?: boolean;
    /** §6.20 AS6: the add-ons the agent is granted, by name. */
    addons?: Record<string, unknown>;
    /** RT9: the teams the agent serves. */
    teams?: string[];
    workspace?: object;
  };
  has(agentId: string): boolean;
  /** E1.4 (#295): drops a helper run's in-memory policy when the run ends. */
  forgetEphemeral?(agentId: string): void;
};

export type PropertyManagerCatalogEntry = {
  price?: { inputPerMTok: number; outputPerMTok: number; cacheReadPerMTok?: number; cacheWritePerMTok?: number };
  credentialMode?: 'api-key' | 'subscription';
  scope?: 'factory' | 'personal';
  ownerPrincipalId?: string;
  /** M6: served only to agents with an access approval. */
  restricted?: boolean;
};

/** The part of the control plane's `FactoryState` the run lifecycle uses. `FactoryState` is assignable to it. */
export type PropertyManagerState = {
  agents: Map<string, AgentRecord>;
  registryDir?: string;
  ledger: LedgerStore;
  runtime: Runtime;
  runs: RunStore;
  runTokens: RunTokens;
  callbacks: CallbackPolicy;
  policies: PropertyManagerPolicies;
  spend: SpendTracker;
  modelCatalog?: Record<string, PropertyManagerCatalogEntry>;
  modelStore?: { toEgressCatalog(): Record<string, PropertyManagerCatalogEntry> };
  /** Active canonical owner (`user:<id>`) of a `kind: 'personal'` agent, excluding `D15` `pending-revoked` (M5(1)). */
  activePersonalOwnerOf?: (agentId: string) => string | undefined;
  /** M6 (GAP-460): whether this agent may use this restricted catalog model. Absent: none may. */
  hasModelAccess?: (agentId: string, model: string) => boolean;
  providers: SecretProvider[];
  /** RT9: the teams that exist. */
  teams?: { has(teamId: string): boolean };
  secretValues: Set<string>;
  secretCache?: Map<string, { value: string; at: number }>;
  /**
   * GAP-269 (#503): one invalidation generation per secret name, shared with the control plane's `readSecretCached`.
   * A read caches its value only when this is unchanged since the read started. The control plane bumps it; this
   * package never imports the control plane.
   */
  secretGenerations?: Map<string, number>;
  /** Provider keys only the gatekeeper-egress holds (S1); pre-flight treats them as satisfied and never reads them. */
  gatekeeperEgressHeldSecrets?: Set<string>;
  /** E4: reserved prefix of runtime-added system secrets (`FACTORY_RUNTIME_SECRET_PREFIX`). A secret under it is held too. */
  runtimeSecretPrefix?: string;
  /**
   * E4-S4: the ids of the systems in the factory's catalog (approved, with a gatekeeper-egress route). When set, an agent's
   * `<SYSTEM>_BASE_URL` is emitted for those systems only: a built-in template alias for a system not in the catalog is
   * dropped, and a catalog system gets its own. Unset leaves the fixed alias list as it was.
   */
  systemCatalogIds?: () => ReadonlySet<string>;
  publicUrl?: string;
  gatekeeperEgressUrl?: string;
  gatekeeperIngressUrl?: string;
  gatekeeperIngressToken?: string;
  /** Max wall-clock per run before it is stopped as TIMED_OUT. 0 disables. */
  idleMs: number;
  idleTimers: Map<string, ReturnType<typeof setTimeout>>;
  heartbeatTimeoutMs?: number;
  maxRssMb?: number;
  crashLoopThreshold?: number;
  metrics?: FactoryMetrics;
  /** In-memory mailboxes for running tasks to receive follow-up messages while warm. Keyed by agent, or by agent and lane (`boxKey`). */
  mailboxes?: Map<string, MailboxQueue>;
  /** AM7: where accepted messages are kept until the agent confirms them. Unset: in memory only. */
  mailboxStore?: MailboxStore;
  /** #481: told once when a run first reaches a terminal state (after its teardown); must not throw or block. */
  onRunEnded?: (run: Run) => void;
  /** #481: told when the kill switch resumes an agent (an event, so owed work can go on without a timer). */
  onAgentResumed?: (agentId: string) => void;
  /** GAP-578: asked just before a waiting run would start: whether what it was for is done already, so it must not start. */
  notNeeded?: (run: Run) => boolean;
  /** The model a policy that names none grants (M2): configuration, no code default (GAP-181). */
  defaultModel?: string;
  /**
   * When this process began judging heartbeats (GAP-176). A heartbeat sent while no control plane could receive it
   * (a deploy stops one before starting the next) is not lost: each run gets a full timeout from this moment.
   */
  healthSince?: number;
  /** Activation smoke budget caps and tracking (§6.12, TSK-281). */
  smokeBudgetUsd?: { perRun?: number; perActivation?: number };
  smokeRunSpend?: Map<string, number>;
  smokeActivationSpend?: Map<string, number>;
  smokeHandler?: (opts: {
    run: Run;
    agent: AgentRecord;
    smokeType: 'hello-world' | 'skill';
    skillId?: string;
    skillVersion?: string;
    smokeSpec?: { action: string; input: Record<string, unknown>; dryRun?: boolean };
    routes?: string[];
  }) => Promise<{ ok: boolean; error?: string; result?: unknown; egressRoutes?: string[]; omitEgress?: boolean; costUsd?: number }>;
  configs?: { current(agentId: string): { agent?: { memory?: { archetype?: string } } } | undefined };
  /** RT7: the containers that wait for work. Absent: every run starts its own. */
  ready?: ReadyContainers;
};

export type MailboxMessage = StoredMessage;

export type MailboxQueue = {
  /** RT9: the agent, lane and team it belongs to, when the agent runs jobs side by side. */
  of?: Box & { teamId?: string };
  messages: MailboxMessage[];
  /** Runs waiting for a message; `null` tells one there is none yet. */
  waiters: Array<(msg: MailboxMessage | null) => void>;
  /** AM7: handed to a run that has not asked for its next message yet, so not known to be handled. */
  handed?: MailboxMessage[];
};

/** Whose mailbox and timer: an agent's, or one lane's of an agent that runs jobs side by side. */
export type Box = Pick<Run, 'agentId' | 'lane'>;

const archetypeMissingNoted = new WeakMap<object, Set<string>>();

/**
 * E4-S4: `<SYSTEM>_BASE_URL` only for systems in the catalog. A template system's fixed alias (`NOTION_BASE_URL`) is dropped
 * when the catalog has no such system, and every catalog system gets its variable, so an added system needs no code change.
 */
export function catalogBaseUrls(state: Pick<PropertyManagerState, 'systemCatalogIds' | 'gatekeeperEgressUrl'>, env: Record<string, string>): Record<string, string> {
  const ids = state.systemCatalogIds?.();
  const gw = state.gatekeeperEgressUrl?.replace(/\/$/, '');
  if (!ids || !gw || Object.keys(env).length === 0) return env;
  const out = { ...env };
  for (const t of SYSTEM_TEMPLATES) if (!ids.has(t.id)) delete out[t.baseUrlVariable];
  for (const id of ids) {
    const name = systemBaseUrlVariable(id);
    if (!(name in out)) out[name] = `${gw}/${id}`;
  }
  return out;
}

/** GAP-116: neither the configuration nor the cartridge names an archetype. The run still starts with memory sync as before; the ledger says so once per deploy (agent and pinned commit). */
function noteArchetypeMissing(state: PropertyManagerState, agent: AgentRecord): void {
  let seen = archetypeMissingNoted.get(state);
  if (!seen) archetypeMissingNoted.set(state, (seen = new Set()));
  const key = `${agent.id}@${agent.commit ?? ''}`;
  if (seen.has(key)) return;
  seen.add(key);
  state.ledger.append({
    timestamp: new Date().toISOString(),
    agentId: agent.id,
    type: 'action',
    action: 'MEMORY_ARCHETYPE_MISSING',
    actor: SYSTEM.runtime,
    ...(agent.commit ? { commit: agent.commit } : {}),
  });
}

/** RT3: the ids of messages already put in a mailbox, per agent, so a message the ingress sends again is taken once. */
const deliveredMessages = new WeakMap<PropertyManagerState, Map<string, Set<string>>>();
const DELIVERED_KEPT = 500;

/** The id a head gave a message, with the channel it is unique in. */
function messageKey(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const { messageId, channelId } = payload as { messageId?: unknown; channelId?: unknown };
  if (typeof messageId !== 'string' || !messageId) return undefined;
  return `${typeof channelId === 'string' ? channelId : ''}|${messageId}`;
}

/** True the second time a message arrives: in this mailbox, or as the message a run was started with. */
function alreadyAccepted(state: PropertyManagerState, agentId: string, payload: unknown): boolean {
  const key = messageKey(payload);
  if (!key) return false;
  let byAgent = deliveredMessages.get(state);
  if (!byAgent) deliveredMessages.set(state, (byAgent = new Map()));
  let seen = byAgent.get(agentId);
  if (!seen) byAgent.set(agentId, (seen = new Set()));
  if (seen.has(key) || state.runs.list({ agentId }).some((r) => messageKey(r.input) === key)) return true;
  seen.add(key);
  if (seen.size > DELIVERED_KEPT) seen.delete(seen.values().next().value as string);
  return false;
}

/** How many accepted ids are kept across a restart: the ones the ingress may still be sending again (RT3). */
const SEEN_STORED = 50;
/** A message whose run died is given to one more run, never to run after run. */
const MAX_TRIES = 2;

function keepMailbox(state: PropertyManagerState, box: Box): void {
  const store = state.mailboxStore;
  if (!store) return;
  const queue = state.mailboxes?.get(boxKey(box));
  const messages = [...(queue?.handed ?? []), ...(queue?.messages ?? [])];
  // The accepted ids are the agent's, whatever the lane, and are kept in its own file.
  const seen = box.lane ? [] : [...(deliveredMessages.get(state)?.get(box.agentId) ?? [])].slice(-SEEN_STORED);
  if (!messages.length && !seen.length) store.remove(boxKey(box));
  else {
    try {
      store.save({ agentId: box.agentId, ...(box.lane ? { lane: box.lane } : {}), ...(queue?.of?.teamId ? { teamId: queue.of.teamId } : {}), messages, seen });
    } catch (err) {
      // R2: a new message was refused before this (deliverToMailbox); reading and ending a run go on from memory.
      if (!(err instanceof StateFileDamagedError)) throw err;
    }
  }
}

function mailboxOf(state: PropertyManagerState, box: Box & { teamId?: string }): MailboxQueue {
  const boxes = (state.mailboxes ??= new Map());
  let queue = boxes.get(boxKey(box));
  if (!queue) boxes.set(boxKey(box), (queue = { messages: [], waiters: [], ...(box.lane ? { of: { agentId: box.agentId, lane: box.lane, ...(box.teamId ? { teamId: box.teamId } : {}) } } : {}) }));
  return queue;
}

/** The mailbox a run reads. */
export const mailboxOfRun = (state: PropertyManagerState, run: Pick<Run, 'agentId' | 'lane' | 'teamId'>): MailboxQueue => mailboxOf(state, run);

/** Marks a message as given to a run. It is kept until that run confirms it. */
function handTo(queue: MailboxQueue, msg: MailboxMessage, runId: string | undefined): void {
  msg.handedTo = runId ?? '';
  msg.tries = (msg.tries ?? 0) + 1;
  (queue.handed ??= []).push(msg);
}

/**
 * AM7: a run asks for its next message, which confirms the ones it was given before. Returns the next one waiting, if any;
 * a run that then waits is given a later one through its waiter.
 */
export function nextFromMailbox(state: PropertyManagerState, run: Pick<Run, 'agentId' | 'runId' | 'lane' | 'teamId'>): MailboxMessage | undefined {
  const queue = mailboxOf(state, run);
  const confirmed = queue.handed?.length ?? 0;
  queue.handed = [];
  const next = queue.messages.shift();
  if (next) handTo(queue, next, run.runId);
  if (confirmed || next) keepMailbox(state, run);
  return next;
}

/** AM7: a run has ended. What it was given and did not confirm was handled if it ended well; otherwise it waits for the next run. */
function settleHanded(state: PropertyManagerState, run: Run): void {
  const queue = state.mailboxes?.get(boxKey(run));
  if (!queue?.handed?.length) return;
  const back = run.state === 'DONE' ? [] : queue.handed.filter((m) => (m.tries ?? 0) < MAX_TRIES);
  queue.handed = [];
  queue.messages.unshift(...back.map(({ handedTo: _, ...m }) => m));
  keepMailbox(state, run);
}

/**
 * AM7: at start-up, before any request is served: the messages accepted before the restart are waiting again. A run that
 * is still alive reads them; an agent with none is woken for them.
 */
export async function restoreMailboxes(state: PropertyManagerState): Promise<void> {
  const boxes = state.mailboxStore?.load() ?? [];
  for (const box of boxes) {
    if (!state.agents.has(box.agentId)) {
      state.mailboxStore!.remove(boxKey(box));
      continue;
    }
    const queue = mailboxOf(state, box);
    for (const msg of box.messages) {
      const holder = msg.handedTo ? state.runs.get(msg.handedTo) : undefined;
      if (holder && !isTerminal(holder.state)) (queue.handed ??= []).push(msg);
      else if (msg.handedTo === undefined || (holder?.state !== 'DONE' && (msg.tries ?? 0) < MAX_TRIES)) queue.messages.push({ id: msg.id, timestamp: msg.timestamp, payload: msg.payload, ...(msg.job ? { job: true } : {}), ...(msg.tries ? { tries: msg.tries } : {}) });
    }
    let byAgent = deliveredMessages.get(state);
    if (!byAgent) deliveredMessages.set(state, (byAgent = new Map()));
    byAgent.set(box.agentId, new Set([...box.seen, ...(byAgent.get(box.agentId) ?? [])]));
    keepMailbox(state, box);
  }
  for (const box of boxes) {
    await recoverUnreadMailbox(state, box).catch((err) => console.error(`[property-manager] ${box.agentId}: could not wake for a kept message: ${err instanceof Error ? err.message : String(err)}`));
  }
}

/** `job`: the factory's own news, not a person's message. `to`: the run that takes the message, for an agent that runs jobs side by side. Otherwise the agent's one run does. */
export function deliverToMailbox(state: PropertyManagerState, agentId: string, payload: unknown, to?: Pick<Run, 'agentId' | 'lane' | 'teamId'>, opts: { job?: boolean } = {}) {
  if (alreadyAccepted(state, agentId, payload)) return;
  const box = to?.lane ? to : { agentId };
  // Both files are written: the lane's holds the message, the agent's own the accepted ids.
  state.mailboxStore?.assertWritable?.(agentId);
  if (box.lane) state.mailboxStore?.assertWritable?.(boxKey(box));
  const queue = mailboxOf(state, box);
  const msg: MailboxMessage = {
    id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: new Date().toISOString(),
    payload,
    ...(opts.job ? { job: true } : {}),
  };
  const run = activeRun(state, agentId, box.lane);
  const waiter = queue.waiters.shift();
  if (waiter && state.mailboxStore) handTo(queue, msg, run?.runId);
  else if (!waiter) queue.messages.push(msg);
  // Kept before anyone is told it was accepted, and before the agent can answer it.
  keepMailbox(state, box);
  if (box.lane) keepMailbox(state, { agentId });
  waiter?.(msg);
  if (run) {
    scheduleTimeout(state, run);
  }
}

/** Actors for actions the factory takes on its own (not on behalf of a caller). */
export const SYSTEM = {
  idle: 'factory:run-timeout',
  scheduler: 'factory:scheduler',
  runtime: 'factory:runtime',
  router: 'factory:event-router',
  reconciler: 'factory:reconciler',
  health: 'factory:health',
  policy: 'factory:policy',
  smoke: 'factory:smoke',
} as const;

async function notifyGatekeeperIngress(state: PropertyManagerState, agentId: string, presence: 'offline' | 'starting' | 'available', trigger?: string) {
  if (trigger === 'smoke') return;
  if (!state.gatekeeperIngressUrl) return;
  try {
    const res = await fetch(`${state.gatekeeperIngressUrl.replace(/\/$/, '')}/api/v1/presence`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(state.gatekeeperIngressToken ? { Authorization: `Bearer ${state.gatekeeperIngressToken}` } : {}),
      },
      body: JSON.stringify({ agentId, presence }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) console.error(`[control-plane] gatekeeper-ingress presence ${res.status}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[control-plane] gatekeeper-ingress unreachable: ${message}`);
  }
}

function record(state: PropertyManagerState, run: Pick<Run, 'agentId' | 'runId' | 'teamId'> & { trigger?: string }, action: string, actor: string) {
  state.ledger.append({
    timestamp: new Date().toISOString(),
    agentId: run.agentId,
    runId: run.runId,
    ...(run.trigger ? { trigger: run.trigger } : {}),
    ...(run.teamId ? { teamId: run.teamId } : {}),
    type: 'action',
    action,
    actor,
  });
}

/** Per-state count of runs currently tearing down in `finishRun` before the next queued run transitions to `STARTING` (#345). */
/* Keyed as the mailboxes are, so a lane's teardown holds back only that lane. */
const finishingCounts = new WeakMap<PropertyManagerState, Map<string, number>>();

function markFinishing(state: PropertyManagerState, box: Box, delta: 1 | -1): void {
  const agentId = boxKey(box);
  let map = finishingCounts.get(state);
  if (!map) {
    map = new Map();
    finishingCounts.set(state, map);
  }
  const next = (map.get(agentId) ?? 0) + delta;
  if (next <= 0) map.delete(agentId);
  else map.set(agentId, next);
}

function isFinishing(state: PropertyManagerState, box: Box): boolean {
  return (finishingCounts.get(state)?.get(boxKey(box)) ?? 0) > 0;
}

/** A live run of the agent; with a lane, that lane's. An agent that serves teams may have many: see `liveRuns`. */
export function activeRun(state: PropertyManagerState, agentId: string, lane?: string): Run | undefined {
  return liveRuns(state, agentId).find((r) => lane === undefined || r.lane === lane);
}

export function liveRuns(state: PropertyManagerState, agentId: string): Run[] {
  return state.runs.list({ agentId, active: true }).filter((r) => r.state !== 'QUEUED');
}

/** RT9: a run waits for the run its lane has, or, for an agent that runs one job at a time, for any. */
function mustWait(state: PropertyManagerState, box: Box): boolean {
  return Boolean(activeRun(state, box.agentId, box.lane)) || isFinishing(state, box);
}

/**
 * GAP-578: ends a waiting run that is no longer needed, without compute. Undefined when it is needed, and when that cannot
 * be told: a run too many is better than one lost. `CANCELLED`, because it did no work and nothing failed; `result.skipped`
 * says it was the factory's choice, and whoever decided it writes the ledger row. Nothing here waits, so no step gets between.
 */
function endIfNotNeeded(state: PropertyManagerState, run: Run): Run | undefined {
  try {
    if (!state.notNeeded?.(run)) return undefined;
  } catch (err) {
    console.error(`[property-manager] whether run ${run.runId} is still needed: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
  const done = state.runs.update(run.runId, { state: 'CANCELLED', result: { skipped: 'not_needed' } });
  state.metrics?.runs.add(1, { agent: done.agentId, state: 'CANCELLED', trigger: done.trigger });
  ended(state, done);
  return done;
}

/** Starts what waited and no longer has to, oldest first: one run per lane, or one in all for an agent without lanes. */
export async function startQueued(state: PropertyManagerState, agentId: string): Promise<void> {
  const agent = state.agents.get(agentId);
  if (!agent || agent.ephemeral || agent.state === 'PAUSED' || agent.state === 'ISOLATED') return;
  const starts: Promise<unknown>[] = [];
  for (const next of state.runs.list({ agentId, active: true })) {
    if (next.state !== 'QUEUED' || mustWait(state, next)) continue;
    // startRun marks the run STARTING before it waits for anything, so the next in this lane sees it.
    starts.push(
      startRun(state, next).catch((err) => {
        console.error(`[property-manager] failed to start queued run ${next.runId}: ${err instanceof Error ? err.message : String(err)}`);
      }),
    );
  }
  await Promise.all(starts);
}

const SECRET_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * The part of factory state that holds the shared secret-invalidation generation (GAP-269, #503). `secretValues` is
 * required so this is not a weak type: the control plane's `FactoryState` stays in `app.ts` and is still assignable.
 */
export type SecretGenerationState = {
  secretValues: Set<string>;
  secretGenerations?: Map<string, number>;
};

/** The invalidation generation for `name` (0 when nothing has invalidated it). */
export function secretGeneration(state: SecretGenerationState, name: string): number {
  return state.secretGenerations?.get(name) ?? 0;
}

/** Bumps `name`'s generation so a read that started before this call does not write its value back to the cache. */
export function bumpSecretGeneration(state: SecretGenerationState, name: string): void {
  const gens = (state.secretGenerations ??= new Map());
  gens.set(name, (gens.get(name) ?? 0) + 1);
}

export async function bindAgentSecrets(state: PropertyManagerState, names: string[]): Promise<{ ok: true; env: Record<string, string> } | { ok: false; missing: string[] }> {
  const cache = (state.secretCache ??= new Map());
  const now = Date.now();
  const env: Record<string, string> = {};
  const uncached: string[] = [];
  const held = state.gatekeeperEgressHeldSecrets ?? new Set<string>();
  for (const name of names.filter((n) => !isHeldSecret(n, held, state.runtimeSecretPrefix))) {
    const hit = cache.get(name);
    if (hit && now - hit.at < SECRET_CACHE_TTL_MS) env[name] = hit.value;
    else uncached.push(name);
  }
  if (uncached.length) {
    // Captured before the provider read. An invalidation during the read bumps the generation and this write is skipped.
    const generations = new Map(uncached.map((name) => [name, secretGeneration(state, name)]));
    const bound = await bindSecrets(uncached, state.providers);
    if (!bound.ok) return bound;
    for (const [name, value] of Object.entries(bound.env)) {
      // The caller still gets the value it read. A value read before an invalidation is not cached.
      if (secretGeneration(state, name) === generations.get(name)) cache.set(name, { value, at: now });
      env[name] = value;
    }
  }
  for (const value of Object.values(env)) if (value.length >= 4) state.secretValues.add(value);
  return { ok: true, env };
}

/** RT6: a container that has not said it is ready yet gets at least this long: a cold start is not idle time. */
export const START_ALLOWANCE_MS = 5 * 60_000;

export function scheduleTimeout(state: PropertyManagerState, run: Run) {
  if (run.trigger === 'smoke') return;
  if (!state.idleTimers) return;
  const prev = state.idleTimers.get(boxKey(run));
  if (prev) clearTimeout(prev);
  const agent = state.agents.get(run.agentId);
  const declaredWarmDownMs = (agent?.warmDownSeconds && agent.warmDownSeconds > 0)
    ? agent.warmDownSeconds * 1000
    : undefined;
  let timeoutMs: number;
  if (declaredWarmDownMs !== undefined) {
    const graceMs = Math.min(15_000, Math.floor(declaredWarmDownMs * 0.1));
    const started = run.startedAt ? Date.parse(run.startedAt) : Date.now();
    if (state.idleMs > 0 && state.idleMs < declaredWarmDownMs) {
      // Operator wall-clock cap strictly overrides a longer agent warm-down window
      const capMs = Math.max(0, state.idleMs - (Date.now() - started));
      timeoutMs = Math.min(declaredWarmDownMs, capMs);
    } else if (state.idleMs > declaredWarmDownMs) {
      // Wall-clock cap allows the idle window plus grace, but bounds total run duration
      const capMs = Math.max(0, (state.idleMs + graceMs) - (Date.now() - started));
      timeoutMs = Math.max(0, Math.min(declaredWarmDownMs + graceMs, capMs));
    } else {
      // Default idleMs matches or is unset: grant full warm-down window plus grace
      timeoutMs = declaredWarmDownMs + graceMs;
    }
    if (!run.readyAt && timeoutMs < START_ALLOWANCE_MS) {
      const left = state.idleMs > 0 ? state.idleMs - (Date.now() - started) : Infinity;
      timeoutMs = Math.max(timeoutMs, Math.min(START_ALLOWANCE_MS, left));
    }
  } else {
    const idleWindowMs = state.idleMs > 0 ? state.idleMs : 3_600_000;
    const started = run.startedAt ? Date.parse(run.startedAt) : Date.now();
    const capMs = state.idleMs > 0 ? state.idleMs - (Date.now() - started) : Infinity;
    timeoutMs = Math.max(0, Math.min(idleWindowMs, capMs));
  }
  const t = setTimeout(() => {
    const cur = state.runs.get(run.runId);
    if (cur && !isTerminal(cur.state)) void finishRun(state, run.runId, 'TIMED_OUT', { actor: SYSTEM.idle });
  }, timeoutMs);
  t.unref?.();
  state.idleTimers.set(boxKey(run), t);
}

/** Park a live run. The task keeps running; the gatekeeper-egress refuses its egress until unblocked. */
export function blockRun(state: PropertyManagerState, runId: string, to: 'BLOCKED_BUDGET_EXCEEDED' | 'BLOCKED_FOR_HUMAN' | 'BLOCKED_UNHEALTHY', actor: string) {
  const run = state.runs.get(runId);
  if (!run || isTerminal(run.state) || run.state === to) return run;
  const timer = state.idleTimers.get(boxKey(run));
  if (timer) clearTimeout(timer);
  const next = state.runs.update(runId, { state: to });
  record(state, next, to, actor);
  return next;
}

export function unblockRun(state: PropertyManagerState, runId: string, from: RunState, actor: string) {
  const run = state.runs.get(runId);
  if (!run || run.state !== from) return run;
  const next = state.runs.update(runId, { state: 'WORKING' });
  record(state, next, 'RUN_UNBLOCKED', actor);
  scheduleTimeout(state, next);
  return next;
}

export type CreateRunOptions = {
  actor: string;
  trigger: string;
  input?: unknown;
  callbackUrl?: string;
  model?: string;
  requestedBy?: { provider: string; id: string };
  caller?: AuthenticatedCaller;
  /**
   * When false, `caller` is recorded on the run for `GET /runs/:id/input` and is not copied into the stored input.
   * A forged `input.caller` is still removed. Defaults to copying the caller into the input.
   */
  embedCallerInInput?: boolean;
  /** What the factory itself says this input is (`conversation-request`, `approval`, `smoke`); the only way it gets onto an input. */
  factoryKind?: 'conversation-request' | 'approval' | 'smoke';
  /** The caller has already set `turnId` and `replyTo` itself (a conversation turn). Otherwise a sender's are removed: they are the factory's. */
  factoryTurn?: boolean;
  /**
   * E1.5 (#296): the live run that is starting this one as a helper. Server code only (E1.4); never copied from a request
   * body. The parent agent is read from that run's record, so a caller cannot name it.
   */
  parentRunId?: string;
  /** RT9: the team this run is for. Server code only, after it has checked that the caller may act for the team. */
  teamId?: string;
  /** RT9: the conversation this turn belongs to (`conversationOf`), so an agent that runs jobs side by side answers it in order. */
  conversation?: string;
  /** RT9: the lane of the run this one follows (a decision on its question, a helper it started). */
  lane?: string;
  /** RT1 (GAP-575): whether this is a job or a chat turn with a person. Server code only; without it the trigger says so. */
  job?: boolean;
  /** RT3 (GAP-545): kept on the run, so a wake sent again with the same key finds it. */
  wakeKey?: { id: string; requestSha256: string };
};

/** Whether the agent may spend now, before any run exists (so perRun does not apply). Undefined: it carries no budget of its own. */
export function agentStanding(state: PropertyManagerState, agent: AgentRecord, model?: string, work?: ReturnType<typeof workOf>): ReturnType<typeof checkStanding> | undefined {
  // Built-ins, house staff and smoke runs stay exempt from agent budget.
  // X1207: house staff carry no per-agent budget. An unallocated personal house-staff agent is not a $0 ceiling.
  if (agent.isBuiltin || agent.category === 'builtin' || SYSTEM_SERVICE_IDS.has(agent.id) || isHouseStaffId(agent.id)) return undefined;
  const policy = state.policies.get(agent.id);
  const budget = policy.budgetUsd;
  // M5(8) / D25: unallocated `kind: 'personal'` agents evaluate to an explicit $0 USD ceiling ({ perDay: 0, perMonth: 0 }),
  // never `undefined` (unlimited). When the active/selected entry is $0-priced, standing succeeds even at { perDay: 0, perMonth: 0 }.
  const effectiveLimits = budget
    ? { perDay: budget.perDay, perMonth: budget.perMonth }
    : agent.kind === 'personal'
      ? ZERO_BUDGET_LIMITS
      : undefined;
  const catalog = state.modelStore?.toEgressCatalog() ?? state.modelCatalog;
  const hasExplicitModels = state.policies.has(agent.id) && policy.models !== undefined;
  const candidateModel =
    model ??
    (work === 'schedule' ? policy.modelsByWork?.schedule : undefined) ??
    (policy.currentModel !== undefined
      ? (policy.currentModel ?? undefined)
      : hasExplicitModels
        ? (policy.primaryModel !== undefined ? (policy.primaryModel ?? undefined) : policy.models?.[0])
        : state.defaultModel);
  const candidateAllowed =
    candidateModel !== undefined && (!hasExplicitModels || Boolean(policy.models?.includes(candidateModel)));
  const candidateEntry = candidateAllowed && catalog ? catalog[candidateModel] : undefined;
  const candidateOwnerOk =
    !candidateEntry ||
    !(candidateEntry.credentialMode === 'subscription' && candidateEntry.scope === 'personal') ||
    (agent.kind === 'personal' &&
      Boolean(candidateEntry.ownerPrincipalId) &&
      state.activePersonalOwnerOf?.(agent.id) === candidateEntry.ownerPrincipalId);
  const selectedModelIsZeroPrice = Boolean(candidateEntry && candidateOwnerOk && isZeroPrice(candidateEntry.price));
  return checkStanding({
    limits: effectiveLimits,
    spend: state.spend.get(agent.id, undefined),
    selectedModelIsZeroPrice,
  });
}

/** RT9: this agent serves this team, by its own policy, and the team exists. A helper's team is its parent's. */
function servesTeam(state: PropertyManagerState, agentId: string, teamId: string): boolean {
  return state.policies.has(agentId) && (state.policies.get(agentId).teams ?? []).includes(teamId) && state.teams?.has(teamId) === true;
}

/** The single entry point for waking an agent: manual, webhook, cron, event route, gatekeeper-ingress. */
export async function createRun(state: PropertyManagerState, agentId: string, opts: CreateRunOptions): Promise<Outcome<Run>> {
  const agent = state.agents.get(agentId);
  if (!agent) return { status: 404, body: { error: 'not_found' } };
  if (agent.state === 'PAUSED' || agent.state === 'ISOLATED') {
    return { status: 409, body: { error: `agent_${agent.state.toLowerCase()}` } };
  }
  if (opts.teamId !== undefined && !servesTeam(state, agentId, opts.teamId)) return { status: 403, body: { error: 'agent_does_not_serve_team' } };
  if (opts.callbackUrl) {
    const bad = checkCallbackUrl(opts.callbackUrl, state.callbacks);
    if (bad) return { status: 400, body: { error: bad } };
  }
  if (opts.model) {
    const catalog = state.modelStore?.toEgressCatalog() ?? state.modelCatalog;
    const pinnedEntry = catalog?.[opts.model];
    // M6(2): a run pinned to a restricted model needs the agent's access approval.
    if (pinnedEntry?.restricted && !state.hasModelAccess?.(agentId, opts.model)) {
      return {
        status: 403,
        body: { error: 'model_restricted', model: opts.model, message: `${opts.model} is only for agents an admin has approved.` },
      };
    }
    if (pinnedEntry?.credentialMode === 'subscription' && pinnedEntry.scope === 'personal') {
      if (agent.kind !== 'personal') {
        return {
          status: 403,
          body: { error: 'personal_model_team_forbidden', message: `personal subscription model '${opts.model}' cannot be pinned on a team agent` },
        };
      }
      const activeOwner = state.activePersonalOwnerOf?.(agentId);
      if (!pinnedEntry.ownerPrincipalId || activeOwner !== pinnedEntry.ownerPrincipalId) {
        return {
          status: 403,
          body: { error: 'personal_model_owner_mismatch', message: `personal subscription model '${opts.model}' belongs to another principal` },
        };
      }
    }
  }

  const isSmoke = opts.trigger === 'smoke';
  let parent: { parentRunId: string; parentAgentId: string } | undefined;
  if (opts.parentRunId !== undefined) {
    const p = state.runs.get(opts.parentRunId);
    if (!p) return { status: 400, body: { error: 'parent_run_not_found' } };
    parent = { parentRunId: p.runId, parentAgentId: p.agentId };
  }

  // Sanitize input: never mutate caller's object, and never allow a forged caller
  let sanitizedInput: unknown = opts.input;
  if (opts.input && typeof opts.input === 'object' && !Array.isArray(opts.input)) {
    const copy = { ...(opts.input as Record<string, unknown>) };
    delete copy.caller;
    // `factoryKind` is the factory's alone: whatever a sender wrote there is removed, so an agent can trust it (RT1).
    delete copy.factoryKind;
    // `turnId` and `replyTo` choose where an agent answers; a webhook, queue message or operator body must not set them.
    if (!opts.factoryTurn) {
      delete copy.turnId;
      delete copy.replyTo;
    }
    if (isSmoke) {
      copy.factoryKind = 'smoke';
    } else if (opts.factoryKind) {
      copy.factoryKind = opts.factoryKind;
    }
    const embedCaller = opts.caller && !isSmoke && opts.embedCallerInInput !== false;
    if (embedCaller && opts.caller) {
      const c = opts.caller;
      if (c.verified && c.via && (c.mode === 'call' || c.mode === 'errand')) {
        copy.caller = {
          actor: c.actor,
          verified: true,
          channel: c.channel,
          via: c.via,
          assurance: c.assurance,
          mode: c.mode,
          ...(c.isOwner === true ? { isOwner: true } : {}),
          ...(c.agentRoles?.length ? { agentRoles: [...c.agentRoles] } : {}),
          ...(c.roles?.length ? { roles: [...c.roles] } : {}),
        };
      } else {
        copy.caller = { ...opts.caller };
      }
    }
    sanitizedInput = copy;
  } else if (opts.caller && opts.embedCallerInInput !== false && opts.input === undefined && !isSmoke) {
    sanitizedInput = { caller: { ...opts.caller } };
  } else if (opts.caller && opts.embedCallerInInput !== false && typeof opts.input === 'string' && !isSmoke) {
    sanitizedInput = { text: opts.input, caller: { ...opts.caller } };
  } else if (isSmoke && (opts.input === undefined || typeof opts.input !== 'object')) {
    sanitizedInput = { factoryKind: 'smoke' };
  }

  // Deduplicate incoming runs with identical messageId
  if (sanitizedInput && typeof sanitizedInput === 'object') {
    const msgId = (sanitizedInput as Record<string, any>).messageId;
    if (msgId) {
      const existing = state.runs.list({ agentId }).find((r) => {
        const rInput = r.input as Record<string, any> | undefined;
        return rInput && rInput.messageId === msgId && r.teamId === opts.teamId;
      });
      if (existing) {
        return { status: 200, body: existing };
      }
    }
  }

  const standing = isSmoke ? undefined : agentStanding(state, agent, opts.model, workOf({ trigger: opts.trigger, parentRunId: opts.parentRunId }));
  if (standing && !standing.inGoodStanding) {
    // A queue message is left for SQS to redeliver, so a refusal row on every visibility timeout would flood the ledger.
    if (opts.trigger !== 'queue') {
      state.ledger.append({
        timestamp: new Date().toISOString(),
        agentId,
        type: 'action',
        action: 'WAKE_REFUSED_BUDGET_EXCEEDED',
        actor: SYSTEM.policy,
      });
    }
    return { status: 402, body: { error: 'budget_exceeded', window: standing.window } };
  }

  // S1 backstop, every runtime: pre-flight required secrets (412) and learn their values so they are redacted
  // from results and ledger rows. Cloud runtimes ignore the values; their platform injects its own.
  const bound = await bindAgentSecrets(state, agent.ungated ?? agent.requires);
  if (!bound.ok) {
    const run = state.runs.create({
      agentId,
      state: 'PRE_FLIGHT_MISSING_SECRET',
      actor: opts.actor,
      trigger: opts.trigger,
      callbackUrl: opts.callbackUrl,
      ...(opts.requestedBy && !isSmoke ? { requestedBy: opts.requestedBy } : {}),
      ...(opts.caller && !isSmoke ? { caller: opts.caller } : {}),
      missing: bound.missing,
      ...(opts.teamId ? { teamId: opts.teamId } : {}),
      ...parent,
    });
    record(state, run, 'PRE_FLIGHT_MISSING_SECRET', opts.actor);
    void fireCallback(state, run);
    return { status: 412, body: { error: 'unbound_secrets', missing: bound.missing, runId: run.runId } };
  }

  const lane = runsSideBySide(state.policies, agentId) ? (opts.lane ?? laneOf(opts.teamId, opts.conversation)) : undefined;
  const box: Box = { agentId, ...(lane ? { lane } : {}) };
  const hasQueued = state.runs.list({ agentId, active: true }).some((r) => r.state === 'QUEUED' && (!lane || r.lane === lane));
  // #759: an activation check is not ordinary queued work. On a runtime where every task is its own compute it starts
  // at once beside a busy agent's own run, instead of waiting behind that agent's queue until its 120 s timeout.
  const smokeBesideBusy = isSmoke && state.runtime.concurrentRuns === true;
  const busy = !smokeBesideBusy && (mustWait(state, box) || hasQueued);
  const run = state.runs.create({
    agentId,
    state: 'QUEUED',
    actor: opts.actor,
    trigger: opts.trigger,
    input: sanitizedInput,
    callbackUrl: opts.callbackUrl,
    ...(opts.requestedBy && !isSmoke ? { requestedBy: opts.requestedBy } : {}),
    ...(opts.caller && !isSmoke ? { caller: opts.caller } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.teamId ? { teamId: opts.teamId } : {}),
    ...(lane ? { lane } : {}),
    ...(opts.wakeKey ? { wakeKey: opts.wakeKey } : {}),
    ...(!isSmoke && (opts.job ?? opts.trigger !== 'conversation') ? { job: true } : {}),
    ...parent,
  });
  record(state, run, 'RUN_QUEUED', opts.actor);
  if (busy) {
    const queue = state.mailboxes?.get(boxKey(box));
    if (queue && queue.waiters.length > 0 && queue.messages.length === 0) {
      while (queue.waiters.length > 0) {
        const w = queue.waiters.shift();
        w?.({ id: 'done', timestamp: new Date().toISOString(), payload: null });
      }
    }
    return { status: 202, body: run };
  }
  return { status: 202, body: await startRun(state, run, bound.env) };
}

/** RT10: whether this agent's runs have a workspace: its own policy gives one, and its image was built with one. */
export function hasWorkspace(state: PropertyManagerState, agent: AgentRecord): boolean {
  return Boolean(agent.deployedWorkspace && !agent.ephemeral && state.policies.has(agent.id) && state.policies.get(agent.id).workspace);
}

/** Runs whose runtime.start is in flight in this process. The reconciler must not call them lost: a start can wait
 * about 90s for a new agent's task role, and only a run with no start in flight (a restart) is truly lost. */
const startsInFlight = new Set<string>();

async function startRun(state: PropertyManagerState, run: Run, secrets?: Record<string, string>): Promise<Run> {
  const agent = state.agents.get(run.agentId)!;
  const skipped = endIfNotNeeded(state, run);
  if (skipped) return skipped;
  // #345: transition to STARTING synchronously before any async secret binding so activeRun() immediately blocks concurrent wakes.
  let cur = state.runs.update(run.runId, { state: 'STARTING' });
  startsInFlight.add(run.runId);

  let env = secrets;
  if (!env) {
    let bound: Awaited<ReturnType<typeof bindAgentSecrets>>;
    try {
      bound = await bindAgentSecrets(state, agent.ungated ?? agent.requires);
    } catch (err) {
      startsInFlight.delete(run.runId);
      const message = err instanceof Error ? err.message : String(err);
      return finishRun(state, run.runId, 'FAILED', { actor: SYSTEM.runtime, error: `start failed: ${message}` });
    }
    if (!bound.ok) {
      startsInFlight.delete(run.runId);
      const failed = state.runs.update(run.runId, { state: 'PRE_FLIGHT_MISSING_SECRET', missing: bound.missing });
      record(state, failed, 'PRE_FLIGHT_MISSING_SECRET', SYSTEM.runtime);
      ended(state, failed);
      void fireCallback(state, failed);
      await startQueued(state, agent.id);
      if (run.trigger !== 'smoke' && !activeRun(state, agent.id)) {
        if (agent.state === 'WORKING') {
          agent.state = 'SLEEPING';
          registryOf(state).update(agent);
        }
        await notifyGatekeeperIngress(state, agent.id, 'offline', run.trigger);
      }
      return failed;
    }
    env = bound.env;
  }
  for (const value of Object.values(env)) if (value.length >= 4) state.secretValues.add(value);

  // E7 deny-by-default: starting a run never changes the agent's policy; only admin actions do.
  // P1: a started task is not a ready agent. Presence shows starting now and available only on markRunReady.
  // In flight from here: the notification and the token mint can take seconds, and the reconciler must not reap the run.
  let runToken = '';
  let runEnv: Record<string, string>;
  let memoryPrefix: string | undefined;
  try {
    // RT9: it may have waited in the queue since the check.
    if (run.teamId && !servesTeam(state, agent.id, run.teamId)) throw new Error('the agent no longer works for this team');
    await notifyGatekeeperIngress(state, agent.id, 'starting', run.trigger);
    runToken = state.runTokens?.mint ? await state.runTokens.mint(run) : '';
    // CL6: a later log read redacts this token. It is not stored on the run record.
    if (runToken.length >= 8) state.secretValues.add(runToken);
    // M2: a run is pinned only if a caller requested it (run.model). If unpinned, inject policy's primary model
    // (or factory default) as FACTORY_MODEL into the container environment without mutating run.model, so Gatekeeper
    // Egress leaves pinnedModel unset and honors multi-model policy allowlists.
    const effectiveModel =
      run.model ||
      // A policy that lists models gets its first; an explicit empty list grants none, so nothing is injected (M2).
      (state.policies.has(agent.id) && state.policies.get(agent.id).models
        ? state.policies.get(agent.id).models?.[0]
        : state.defaultModel);
    // GAP-116 / AM1: the configured archetype, else the one the admitted cartridge declares, always canonical, so the shim's
    // `purpose-built` check cannot be missed by an alias (`ephemeral`) or an agent with no factory memory setting.
    const archetype = canonicalArchetype(state.configs?.current(agent.id)?.agent?.memory?.archetype) ?? canonicalArchetype(agent.memoryArchetype);
    if (!archetype && !agent.ephemeral) noteArchetypeMissing(state, agent);
    // E1.4: a helper is provisioned with memory: false (no mind-bucket IAM). The shim skips mind pull/push when
    // FACTORY_MEMORY=false, so a sync AccessDenied cannot fail the worker.
    // AM3 (GAP-463): an activation check may run beside the agent's own run, so it has no access to the mind store.
    const memoryDisabled = Boolean(agent.ephemeral) || run.trigger === 'smoke';
    memoryPrefix = run.teamId && !memoryDisabled ? memoryFolder(effectiveMindPrefix(agent), run.teamId) : undefined;
    // GAP-255: an admin's non-secret deployment settings for this agent, first, so nothing the factory sets is replaced,
    // and never under the name of a secret bound for this run (every runtime lays runEnv over the secrets).
    const policyEnv = Object.fromEntries(
      Object.entries(state.policies.has(agent.id) ? (state.policies.get(agent.id).env ?? {}) : {}).filter(([name]) => !Object.hasOwn(env, name)),
    );
    runEnv = {
      ...policyEnv,
      FACTORY_RUN_ID: run.runId,
      FACTORY_RUN_TOKEN: runToken,
      ...(state.publicUrl ? { FACTORY_URL: state.publicUrl } : {}),
      ...(effectiveModel ? { FACTORY_MODEL: effectiveModel } : {}),
      ...(archetype ? { FACTORY_MEMORY_ARCHETYPE: archetype } : {}),
      ...(memoryDisabled ? { FACTORY_MEMORY: 'false' } : {}),
      // RT9: only this team's folder, opened with access limited to it.
      ...(run.teamId ? { FACTORY_TEAM_ID: run.teamId } : {}),
      ...(memoryPrefix ? { MEMORY_PREFIX: memoryPrefix, FACTORY_MEMORY_ACCESS: 'run' } : {}),
      // AM3: the factory-wide notebook rotation policy and where closed volumes go.
      ...notebookEnv(),
      ...(state.gatekeeperEgressUrl ? { FACTORY_GATEKEEPER_EGRESS_URL: state.gatekeeperEgressUrl } : {}),
      ...catalogBaseUrls(state, gatekeeperEgressEnv({
        FACTORY_GATEKEEPER_EGRESS_URL: state.gatekeeperEgressUrl,
        FACTORY_RUN_TOKEN: runToken,
        FACTORY_EGRESS_ROUTES: (state.policies.has(agent.id) ? state.policies.get(agent.id).routes ?? [] : []).join(','),
        // §6.20 AS6: a skill's smoke run reaches no add-on.
        FACTORY_EGRESS_ADDONS: state.policies.has(agent.id) && run.trigger !== 'smoke' ? Object.keys(state.policies.get(agent.id).addons ?? {}).join(',') : '',
      })),
    };
  } catch (err) {
    // Nothing is starting yet (the env build can throw too), so clear startsInFlight and fail the run cleanly (#345).
    startsInFlight.delete(run.runId);
    const rawMessage = err instanceof Error ? err.message : String(err);
    const message = runToken ? rawMessage.split(runToken).join('[redacted]') : rawMessage;
    return finishRun(state, run.runId, 'FAILED', { actor: SYSTEM.runtime, error: `start failed: ${message}` });
  }
  try {
    // A start can wait (a new agent's task role propagating), so a reset, cancel, pause or isolate that lands meanwhile
    // must win: the runtime stops retrying and a task that still came up is stopped, never recorded as WORKING.
    const abandoned = () => {
      const now = state.runs.get(run.runId);
      return !now || now.state !== 'STARTING' || agent.state === 'PAUSED' || agent.state === 'ISOLATED';
    };
    let toldNoRoom = false;
    const noRoom = () => {
      if (!toldNoRoom) record(state, run, 'START_FOUND_NO_ROOM', SYSTEM.runtime);
      toldNoRoom = true;
    };
    noteStartStages(state, run.runId, { launchRequested: new Date().toISOString() });
    // RT7, SK4: a container that is already waiting for this agent, or a new one. A waiting one has no workspace (RT10).
    const workspace = hasWorkspace(state, agent);
    const ready = workspace ? undefined : await state.ready?.take(agent, run, runEnv, env);
    const { handle } = ready ?? (await state.runtime.start(agent, env, { runId: run.runId, runEnv, abandoned, noRoom, ...(memoryPrefix ? { memoryPrefix } : {}), ...(run.lane ? { sideBySide: true } : {}), ...(workspace ? { workspace: true } : {}) }));
    if (abandoned()) {
      await state.runtime.stop(agent, handle).catch((e) => console.warn(`could not stop the abandoned task of run ${run.runId}: ${e instanceof Error ? e.message : e}`));
      const now = state.runs.get(run.runId);
      if (now && !isTerminal(now.state)) {
        return finishRun(state, run.runId, 'CANCELLED', {
          actor: SYSTEM.runtime,
          error: 'start abandoned: the agent was paused or isolated while the run was starting',
        });
      }
      return now ?? run;
    }
    cur = state.runs.update(run.runId, { state: 'WORKING', taskHandle: handle, startedAt: new Date().toISOString(), ...(ready ? { startedFrom: ready.from } : {}) });
    noteStartStages(state, run.runId, { launchAccepted: cur.startedAt });
  } catch (err) {
    // The run token is never recorded: a CLI failure message can carry the whole command line.
    const message = (err instanceof Error ? err.message : String(err)).split(runToken).join('[redacted]');
    const now = state.runs.get(run.runId);
    if (now && !isTerminal(now.state) && message.startsWith('RunTask abandoned')) {
      return finishRun(state, run.runId, 'CANCELLED', { actor: SYSTEM.runtime, error: message });
    }
    return finishRun(state, run.runId, 'FAILED', { actor: SYSTEM.runtime, error: `start failed: ${message}` });
  } finally {
    // After the abandon handling too, so the reconciler cannot reap the run while its task is being stopped.
    startsInFlight.delete(run.runId);
  }
  if (run.trigger !== 'smoke') {
    agent.state = 'WORKING';
    scheduleTimeout(state, cur);
  }
  record(state, cur, 'RUN_STARTED', run.actor);
  return cur;
}

/**
 * P1 readiness: the run's first input fetch, heartbeat or mailbox poll is the earliest signal from inside the
 * container that the agent process is running and can take a turn (a conversational worker fetches input on boot
 * or polls its mailbox for follow-ups; the shim heartbeats after spawning). Only then does presence go available.
 */
export async function markRunReady(state: PropertyManagerState, runId: string) {
  // Synchronous up to the notification, so the run is marked ready before the caller answers; the notification
  // itself never delays the run's heartbeat or mailbox reply.
  const run = state.runs.get(runId);
  if (!run || run.readyAt || run.state !== 'WORKING') return;
  const ready = state.runs.update(runId, { readyAt: new Date().toISOString() });
  record(state, ready, 'RUN_READY', `run:${run.agentId}`);
  scheduleTimeout(state, ready); // RT6: the idle window starts now, not when the task was asked for
  await notifyGatekeeperIngress(state, run.agentId, 'available', run.trigger);
}

function ended(state: PropertyManagerState, run: Run): void {
  try {
    state.onRunEnded?.(run);
  } catch (err) {
    console.error(`[property-manager] run-ended hook for ${run.runId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function finishRun(
  state: PropertyManagerState,
  runId: string,
  terminal: Extract<RunState, 'DONE' | 'FAILED' | 'TIMED_OUT' | 'CANCELLED'>,
  extra: { actor: string; exitCode?: number | null; result?: unknown; error?: string },
): Promise<Run> {
  const cur = state.runs.get(runId);
  if (!cur) throw new Error(`unknown run ${runId}`);
  if (isTerminal(cur.state)) {
    if (cur.state === 'TIMED_OUT' && (terminal === 'DONE' || terminal === 'FAILED')) {
      const done = state.runs.update(runId, {
        state: terminal,
        ...(extra.exitCode !== undefined ? { exitCode: extra.exitCode } : {}),
        ...(extra.result !== undefined ? { result: extra.result } : {}),
        ...(extra.error !== undefined ? { error: extra.error } : {}),
      });
      record(state, done, `RUN_${terminal}`, extra.actor);
      const agent = state.agents.get(cur.agentId);
      if (terminal === 'FAILED' && agent && !activeRun(state, cur.agentId)) {
        if (agent.state !== 'PAUSED' && agent.state !== 'ISOLATED') {
          agent.state = 'ERROR';
          registryOf(state).update(agent);
        }
      }
      void fireCallback(state, done);
      return done;
    }
    return cur;
  }
  const agent = state.agents.get(cur.agentId);
  markFinishing(state, cur, 1);
  let done: Run;
  try {
    done = state.runs.update(runId, {
      state: terminal,
      ...(extra.exitCode !== undefined ? { exitCode: extra.exitCode } : {}),
      ...(extra.result !== undefined ? { result: extra.result } : {}),
      ...(extra.error !== undefined ? { error: extra.error } : {}),
    });
    record(state, done, `RUN_${terminal}`, extra.actor);
    state.metrics?.runs.add(1, { agent: done.agentId, state: terminal, trigger: done.trigger });
    const stages = startStages(state, done);
    if (done.startedAt && Object.keys(stages).length > 3) {
      console.log(JSON.stringify({ event: 'run_start_timing', runId, agentId: done.agentId, stages, seconds: Object.fromEntries(stageSeconds(stages).map((x) => [x.stage, x.seconds])) }));
    }
    if (done.startedAt) {
      state.metrics?.runSeconds.record((Date.parse(done.updatedAt) - Date.parse(done.startedAt)) / 1000, { agent: done.agentId, state: terminal });
    }

    // #759: an activation check that ends beside the agent's own run must not touch that run's idle timer or mailbox.
    // Nor must a run that only waited in the queue behind it.
    const besideOwnRun =
      (cur.trigger === 'smoke' || cur.state === 'QUEUED') &&
      state.runs.list({ agentId: done.agentId, active: true }).some((r) => r.runId !== runId && r.trigger !== 'smoke' && r.lane === cur.lane && (cur.trigger === 'smoke' || r.state !== 'QUEUED'));
    if (state.idleTimers && !besideOwnRun) {
      const timer = state.idleTimers.get(boxKey(done));
      if (timer) clearTimeout(timer);
      state.idleTimers.delete(boxKey(done));
    }

    const queue = besideOwnRun ? undefined : state.mailboxes?.get(boxKey(done));
    if (!besideOwnRun) settleHanded(state, done);
    if (queue) {
      while (queue.waiters.length > 0) {
        const w = queue.waiters.shift();
        w?.({ id: 'done', timestamp: new Date().toISOString(), payload: null });
      }
      // Unread mailbox turns stay until a later run reads them or finishRun hands them to a new run.
      // Emptying here dropped a conversation request, saved-conversation open, or tool result that
      // was accepted onto a live run that then finished without polling (GAP-410). A queued warm
      // conversational run still keeps the mailbox for its own follow-ups (#345).
    }

    const hasOtherRunning = state.runs.list({ agentId: done.agentId, active: true }).some((r) => r.runId !== runId && r.state !== 'QUEUED');
    if (agent && (done.taskHandle || (!hasOtherRunning && state.runtime.running(agent.id)))) {
      try {
        await state.runtime.stop(agent, done.taskHandle);
      } catch (err) {
        console.error(`[control-plane] stop ${agent.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // E1.4 (#295): a helper run is torn down when it ends: its in-memory agent record and policy go with it.
    if (agent?.ephemeral) {
      state.agents.delete(agent.id);
      state.policies.forgetEphemeral?.(agent.id);
    }
    ended(state, done);

    if (cur.trigger !== 'smoke') {
      if (terminal === 'FAILED' && done.agentId !== 'med-doc' && state.agents.has('med-doc')) {
        state.ledger.append({
          timestamp: new Date().toISOString(),
          agentId: done.agentId,
          runId,
          ...(done.trigger ? { trigger: done.trigger } : {}),
          type: 'crash',
          actor: SYSTEM.runtime,
        });
        await createRun(state, 'med-doc', { actor: SYSTEM.router, trigger: 'event:crash', input: { agentId: done.agentId, runId } });
      }

      if (terminal === 'FAILED') await breakCrashLoop(state, done.agentId);

      // GAP-578: before the next line counts what waits, so an agent with nothing left to do goes to sleep.
      for (const waiting of state.runs.list({ agentId: done.agentId, active: true })) if (waiting.state === 'QUEUED') endIfNotNeeded(state, waiting);

      // #345: skip SLEEPING/offline transitions when a queued non-smoke run is immediately taking over, so Discord
      // activeTurns for a queued interactive wake are never wiped mid-handoff.
      const willStartNext = Boolean(
        agent &&
        !agent.ephemeral &&
        agent.state !== 'PAUSED' &&
        agent.state !== 'ISOLATED' &&
        // RT9: nor while the agent has other jobs under way.
        state.runs.list({ agentId: done.agentId, active: true }).some((r) => r.trigger !== 'smoke' && (r.state === 'QUEUED' || r.lane !== undefined)),
      );
      if (agent && !agent.ephemeral && !willStartNext) {
        if (agent.state === 'WORKING') {
          agent.state = (terminal === 'DONE' || terminal === 'TIMED_OUT') ? 'SLEEPING' : 'ERROR';
          registryOf(state).update(agent);
        }
        await notifyGatekeeperIngress(state, agent.id, 'offline', cur.trigger);
      }

      void fireCallback(state, done);
    } else {
      if (agent && !agent.ephemeral) {
        await notifyGatekeeperIngress(state, agent.id, 'offline', cur.trigger);
      }
      void fireCallback(state, done);
    }
  } finally {
    markFinishing(state, cur, -1);
  }

  await startQueued(state, done.agentId);
  // GAP-410: a turn accepted onto the run that just ended must be processed by a new run when nobody is left to read the mailbox.
  await recoverUnreadMailbox(state, done);
  // A lane that is over leaves nothing behind.
  const box = done.lane ? state.mailboxes?.get(boxKey(done)) : undefined;
  if (box && !box.messages.length && !box.handed?.length && !box.waiters.length && !state.runs.list({ agentId: done.agentId, active: true }).some((r) => r.lane === done.lane)) {
    state.mailboxes!.delete(boxKey(done));
  }
  return done;
}

function leftoverCaller(payload: unknown): AuthenticatedCaller | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const caller = (payload as { caller?: unknown }).caller;
  if (!caller || typeof caller !== 'object' || Array.isArray(caller)) return undefined;
  const actor = (caller as { actor?: unknown }).actor;
  if (typeof actor !== 'string' || !actor) return undefined;
  return caller as AuthenticatedCaller;
}

function leftoverFactoryKind(payload: unknown): 'conversation-request' | 'approval' | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const kind = (payload as { factoryKind?: unknown }).factoryKind;
  return kind === 'conversation-request' || kind === 'approval' ? kind : undefined;
}

/** Starts a new conversation run for mailbox turns left behind when a run ends without reading them. */
async function recoverUnreadMailbox(state: PropertyManagerState, box: Box): Promise<void> {
  const { agentId } = box;
  const agent = state.agents.get(agentId);
  if (!agent || agent.ephemeral || agent.state === 'PAUSED' || agent.state === 'ISOLATED') return;
  if (activeRun(state, agentId, box.lane)) return;
  const queue = state.mailboxes?.get(boxKey(box));
  if (!queue || queue.messages.length === 0) return;
  const next = queue.messages[0];
  const payload = next?.payload;
  if (payload == null) {
    queue.messages.shift();
    keepMailbox(state, box);
    await recoverUnreadMailbox(state, box);
    return;
  }
  const caller = leftoverCaller(payload);
  const factoryKind = leftoverFactoryKind(payload);
  const out = await createRun(state, agentId, {
    actor: caller?.actor ?? SYSTEM.runtime,
    trigger: 'conversation',
    input: payload,
    factoryTurn: true,
    job: next.job === true,
    ...(factoryKind ? { factoryKind } : {}),
    ...(caller ? { caller } : {}),
    ...(box.lane ? { lane: box.lane } : {}),
    ...(queue.of?.teamId ? { teamId: queue.of.teamId } : {}),
  });
  if (out.status < 300) {
    // By identity: the run may already have read on.
    const at = queue.messages.indexOf(next);
    if (at >= 0) queue.messages.splice(at, 1);
    keepMailbox(state, box);
  }
}

async function fireCallback(state: PropertyManagerState, run: Run) {
  if (!run.callbackUrl) return;
  const outcome = await deliverCallback(
    run.callbackUrl,
    {
      runId: run.runId,
      agentId: run.agentId,
      state: run.state,
      result: run.result,
      error: run.error,
      missing: run.missing,
      exitCode: run.exitCode,
      finishedAt: run.updatedAt,
    },
    state.callbacks,
  );
  record(state, run, outcome.ok ? 'RUN_CALLBACK_DELIVERED' : 'RUN_CALLBACK_FAILED', 'factory:callbacks');
  if (!outcome.ok) console.error(`[control-plane] callback for ${run.runId}: ${outcome.error ?? outcome.status}`);
}

/** Ends every run an agent has, however many there are. The waiting ones first, so none starts as another ends. */
export async function cancelRuns(state: PropertyManagerState, agentId: string, actor: string, error: string): Promise<void> {
  const runs = state.runs.list({ agentId, active: true });
  for (const run of runs.filter((r) => r.state === 'QUEUED')) await finishRun(state, run.runId, 'CANCELLED', { actor, error });
  await Promise.all(runs.filter((r) => r.state !== 'QUEUED').map((run) => finishRun(state, run.runId, 'CANCELLED', { actor, error })));
}

/**
 * Recovery for an agent that is stuck: ends every run it still has (a stopped container, a result that never arrived,
 * a run left blocked), stops the task, tells the ingress it is offline, and puts the agent back to SLEEPING. It does
 * not touch the budget, the policy or the agent's memory, and the next wake is still checked like any other. A paused,
 * isolated, deploying or retired agent is refused: those have their own controls.
 */
export async function resetAgent(state: PropertyManagerState, id: string, actor: string): Promise<Outcome<AgentRecord>> {
  const agent = state.agents.get(id);
  if (!agent) return { status: 404, body: { error: 'not_found' } };
  if (agent.state !== 'WORKING' && agent.state !== 'SLEEPING' && agent.state !== 'ERROR') {
    return { status: 409, body: { error: `agent_${String(agent.state).toLowerCase()}` } as any };
  }
  await cancelRuns(state, id, actor, `reset by ${actor}`);
  agent.state = 'SLEEPING';
  await notifyGatekeeperIngress(state, id, 'offline');
  state.ledger.append({ timestamp: new Date().toISOString(), agentId: id, type: 'action', action: 'AGENT_RESET', actor });
  registryOf(state).update(agent);
  return { status: 200, body: agent };
}

export async function applyKillSwitch(
  state: PropertyManagerState,
  id: string,
  command: 'PAUSE' | 'ISOLATE' | 'RESUME',
  actor: string,
): Promise<Outcome<AgentRecord>> {
  const agent = state.agents.get(id);
  if (!agent) return { status: 404, body: { error: 'not_found' } };
  const isBuiltin = Boolean(agent.isBuiltin || agent.category === 'builtin' || SYSTEM_SERVICE_IDS.has(agent.id));
  if (isBuiltin && (command === 'PAUSE' || command === 'ISOLATE')) {
    return {
      status: 400,
      body: {
        error: 'builtin_agents_exempt_from_killswitch',
        message: 'Built-in system agents are critical infrastructure and cannot be paused or isolated.',
      } as any,
    };
  }
  // #490: RESUME only lifts a pause or an isolation. From any other state it would skip the deploy and smoke gate (a new
  // agent) or revive a retired or purged one, so it is refused and nothing changes (no ledger row, no hook).
  if (command === 'RESUME' && agent.state !== 'PAUSED' && agent.state !== 'ISOLATED') {
    return {
      status: 409,
      body: {
        error: 'agent_not_paused',
        state: agent.state,
        message:
          `RESUME applies only to a PAUSED or ISOLATED agent; ${id} is ${agent.state}.` +
          (agent.state === 'ERROR' || isBuiltin ? ` To clear ERROR or restart a built-in agent, use reset (POST /api/v1/agents/${id}/reset).` : ''),
      } as any,
    };
  }
  if (command === 'PAUSE') agent.state = 'PAUSED';
  else if (command === 'ISOLATE') agent.state = 'ISOLATED';
  else agent.state = activeRun(state, id) ? 'WORKING' : 'SLEEPING';
  state.ledger.append({ timestamp: new Date().toISOString(), agentId: id, type: 'action', action: command, actor });
  registryOf(state).update(agent);
  // RT7: a paused or isolated agent keeps no container waiting; a resumed one has it again.
  void state.ready?.tick();
  if (command === 'RESUME') await startQueued(state, id);
  if (command === 'RESUME') {
    try {
      state.onAgentResumed?.(id);
    } catch (err) {
      console.error(`[property-manager] resume hook for ${id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { status: 200, body: agent };
}

/** Pause an agent whose recent runs keep failing, so the queue stops feeding it. */
async function breakCrashLoop(state: PropertyManagerState, agentId: string) {
  const threshold = state.crashLoopThreshold ?? 0;
  const agent = state.agents.get(agentId);
  const isBuiltin = Boolean(agent?.isBuiltin || agent?.category === 'builtin' || SYSTEM_SERVICE_IDS.has(agentId));
  if (isBuiltin || threshold <= 0 || !agent || agent.state === 'PAUSED' || agent.state === 'ISOLATED') return;
  const since = Date.now() - 10 * 60_000;
  const recent = state.runs
    .list({ agentId })
    .filter((r) => isTerminal(r.state) && Date.parse(r.updatedAt) >= since)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  let streak = 0;
  for (const r of recent) {
    if (r.state !== 'FAILED') break;
    streak++;
  }
  if (streak < threshold) return;
  await applyKillSwitch(state, agentId, 'PAUSE', SYSTEM.health);
  state.ledger.append({ timestamp: new Date().toISOString(), agentId, type: 'action', action: 'CRASH_LOOP_PAUSED', actor: SYSTEM.health });
  state.metrics?.health.add(1, { agent: agentId, kind: 'crash_loop' });
}

/** Halt compute for a run that went silent or over its memory ceiling; park it for a human. */
export async function haltUnhealthy(state: PropertyManagerState, runId: string, reason: string) {
  const run = state.runs.get(runId);
  if (!run || isTerminal(run.state) || run.state === 'BLOCKED_UNHEALTHY') return;
  const agent = state.agents.get(run.agentId);
  if (agent) {
    try {
      await state.runtime.stop(agent, run.taskHandle);
    } catch (err) {
      console.error(`[control-plane] halt ${run.agentId}: ${err instanceof Error ? err.message : String(err)}`);
    }
    // RT9: one job in trouble says nothing about the others.
    if (!liveRuns(state, agent.id).some((r) => r.runId !== runId)) agent.state = 'ERROR';
  }
  blockRun(state, runId, 'BLOCKED_UNHEALTHY', SYSTEM.health);
  state.runs.update(runId, { error: reason });
  const crash = state.ledger.append({ timestamp: new Date().toISOString(), agentId: run.agentId, runId, type: 'crash', action: reason, actor: SYSTEM.health });
  state.metrics?.health.add(1, { agent: run.agentId, kind: 'unhealthy' });
  await routeEvents(state, crash);
}

/** Runs opt in to liveness by sending their first heartbeat; silent runs are governed by the run timeout. */
export async function checkHealth(state: PropertyManagerState, now = Date.now()) {
  for (const run of state.runs.list({ active: true })) {
    if (run.state !== 'WORKING' || !run.lastHeartbeatAt) continue;
    const heardAt = Math.max(Date.parse(run.lastHeartbeatAt), state.healthSince ?? 0);
    if (state.heartbeatTimeoutMs && now - heardAt > state.heartbeatTimeoutMs) {
      await haltUnhealthy(state, run.runId, 'HEARTBEAT_LOST');
    } else if (state.maxRssMb && (run.rssMb ?? 0) > state.maxRssMb) {
      await haltUnhealthy(state, run.runId, 'MEMORY_CEILING');
    }
  }
}

export async function routeEvents(state: PropertyManagerState, event: { type: string; agentId: string; runId?: string }) {
  if (event.type === 'crash' && event.agentId !== 'med-doc' && state.agents.has('med-doc')) {
    await createRun(state, 'med-doc', { actor: SYSTEM.router, trigger: 'event:crash', input: { agentId: event.agentId, runId: event.runId } });
  }
  if (event.type === 'budget.alert' && event.agentId !== 'finops-officer' && state.agents.has('finops-officer')) {
    await createRun(state, 'finops-officer', { actor: SYSTEM.router, trigger: 'event:budget.alert', input: { agentId: event.agentId } });
  }
}

const RECONCILE_STATUS_CONCURRENCY = 6;

/** A pass still running when the next 15 s tick fires is not started again: on a CPU-starved control plane the AWS CLI
 * calls outlast the interval, and overlapping passes doubled the load they were waiting on. */
const reconciling = new WeakSet<PropertyManagerState>();

/** Poll runtimes whose tasks outlive this process; finish runs whose tasks stopped. */
export async function reconcileRuns(state: PropertyManagerState): Promise<void> {
  if (reconciling.has(state)) return;
  reconciling.add(state);
  try {
    await reconcilePass(state);
  } finally {
    reconciling.delete(state);
  }
}

async function reconcilePass(state: PropertyManagerState): Promise<void> {
  // Status calls are independent of one another (each is a describe on a different task), so ask for them together, a few
  // at a time, rather than one after the other: on the AWS CLI each costs seconds, and start-up waits on the sum.
  type TaskNow = Awaited<ReturnType<NonNullable<typeof state.runtime.status>>>;
  type Polled = { s: TaskNow } | { err: unknown };
  const polled = new Map<string, Promise<Polled>>();
  let inFlight = 0;
  const waiting: Array<() => void> = [];
  const limited = async (call: () => Promise<TaskNow>): Promise<Polled> => {
    while (inFlight >= RECONCILE_STATUS_CONCURRENCY) await new Promise<void>((resolve) => waiting.push(resolve));
    inFlight++;
    try {
      return { s: await call() };
    } catch (err) {
      return { err };
    } finally {
      inFlight--;
      waiting.shift()?.();
    }
  };
  const toPoll = state.runs.list({ active: true }).filter((r) => r.state !== 'QUEUED' && !startsInFlight.has(r.runId) && state.runtime.status && r.taskHandle);
  if (state.runtime.statuses && toPoll.length) {
    // One batched describe for every active run (the ECS runtime asks for up to 100 tasks per AWS CLI call).
    const batch: Promise<Map<string, TaskNow> | { err: unknown }> = state.runtime
      .statuses(toPoll.map((r) => r.taskHandle!))
      .catch((err: unknown) => ({ err }));
    for (const r of toPoll) {
      polled.set(
        r.runId,
        batch.then((got): Polled => {
          if (!(got instanceof Map)) return got;
          const s = got.get(r.taskHandle!);
          return s ? { s } : { err: new Error('no status in the batched describe') };
        }),
      );
    }
  } else {
    for (const r of toPoll) polled.set(r.runId, limited(() => state.runtime.status!(r.taskHandle!)));
  }
  for (const run of state.runs.list({ active: true })) {
    if (run.state === 'QUEUED' || startsInFlight.has(run.runId)) continue;
    if (!state.runtime.status || !run.taskHandle) {
      if (!state.runtime.running(run.agentId)) {
        await finishRun(state, run.runId, 'FAILED', { actor: SYSTEM.reconciler, error: 'task lost: control plane restarted' });
      }
      continue;
    }
    // #336: a status call that fails (AWS throttling, "Rate exceeded") says nothing about the task: try again next
    // pass. Only a describe that answers without the task counts toward "task lost".
    let s: Awaited<ReturnType<NonNullable<typeof state.runtime.status>>>;
    try {
      const got = await (polled.get(run.runId) ?? limited(() => state.runtime.status!(run.taskHandle!)));
      if ('err' in got) throw got.err;
      s = got.s;
    } catch (err) {
      console.warn(`[reconciler] status for run ${run.runId} failed; retrying next pass:`, err instanceof Error ? err.message.slice(0, 200) : err);
      continue;
    }
    // A container that was waiting was pulled and started before the run was asked for: not part of this run's start (RT4).
    if (s.state !== 'unknown' && !run.startedFrom) noteStartStages(state, run.runId, s.stages);
    if (s.state === 'stopped') {
      await finishRun(state, run.runId, s.exitCode === 0 ? 'DONE' : 'FAILED', {
        actor: SYSTEM.reconciler,
        exitCode: s.exitCode,
        ...(s.exitCode === 0 ? {} : { error: s.reason ?? `exit ${s.exitCode}` }),
      });
    } else if (s.state === 'running') {
      const agent = state.agents.get(run.agentId);
      if (agent && agent.state === 'SLEEPING') agent.state = 'WORKING';
      if (!state.idleTimers.has(boxKey(run))) {
        scheduleTimeout(state, run);
      }
    } else if (s.state === 'unknown') {
      const ageMs = Date.now() - new Date(run.startedAt || run.createdAt).getTime();
      if (ageMs > 60_000) {
        await finishRun(state, run.runId, 'FAILED', {
          actor: SYSTEM.reconciler,
          error: 'task lost: task not found in runtime',
        });
      }
    }
  }
  // GAP-176: agent state is not persisted on every run change, so a WORKING agent can outlive its run (a halt, a
  // restart). Put it back to sleep so presence and wakes follow the runs, not a stale state.
  for (const agent of state.agents.values()) {
    if (agent.state !== 'WORKING' || activeRun(state, agent.id)) continue;
    agent.state = 'SLEEPING';
    registryOf(state).update(agent);
    await notifyGatekeeperIngress(state, agent.id, 'offline');
  }
}
