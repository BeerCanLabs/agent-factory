/**
 * E5-S8 (#1167): the logic of the setup guide, kept apart from the screen so it can be tested without a component runner.
 *
 * Step 1 is "Set up a model". The steps after it stay locked until the last recorded probe of the default model (E5-S3, read
 * from `GET /api/v1/models/probe`, no live call) succeeded. A success older than seven days is shown as stale and does not
 * lock: the earlier proof still stands, the person is nudged to test again.
 */
import { FIRST_RUN_ORDER, firstRunNext, firstRunOptional, type FirstRunStepId } from '@beercanlabs/factory-contract/first-run-order';
import { ADMITTED_AGENT_ID } from '../api/client.js';
import { plainState } from '../copy/plain-state.js';
import type { ReadinessRead } from '../api/client.js';
// GAP-457: the one setup state reads Get started's rows and checks. get-started-model imports this file's helpers too;
// neither module uses the other at load time, only inside functions, so the cycle is safe.
import { factoryChecks, getStartedProgress, getStartedRows, setupDone, type FactoryCheck, type GetStartedRow } from './get-started-model.js';

export const STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export type GuideProbe = { model: string; at: string; ok: boolean; code: number };

export type ModelStepStatus = 'no_default' | 'not_probed' | 'failed' | 'passed' | 'stale';

export type ModelStepState = { status: ModelStepStatus; locked: boolean; message: string; probe?: GuideProbe };

export function modelStepState(input: { defaultModel: string | null; probe: GuideProbe | null; now?: Date }): ModelStepState {
  const { defaultModel, probe } = input;
  const now = (input.now ?? new Date()).getTime();
  if (!defaultModel) return { status: 'no_default', locked: true, message: 'No default model is set. Add a model and make it the default.' };
  if (!probe || probe.model !== defaultModel) {
    return { status: 'not_probed', locked: true, message: `The default model "${defaultModel}" has not had a test call yet. Run one.` };
  }
  if (!probe.ok) {
    return { status: 'failed', locked: true, probe, message: `The last test call of "${defaultModel}" failed (HTTP ${probe.code}). Check the model's provider connection on AI models and test again.` };
  }
  const at = Date.parse(probe.at);
  // A record whose time cannot be read proves nothing: fail closed.
  if (Number.isNaN(at)) {
    return { status: 'failed', locked: true, probe, message: `The last test call record of "${defaultModel}" is unreadable. Test again.` };
  }
  if (now - at > STALE_AFTER_MS) {
    return { status: 'stale', locked: false, probe, message: `The last successful test call of "${defaultModel}" is stale (more than 7 days old). Test again when you can.` };
  }
  return { status: 'passed', locked: false, probe, message: `The test call of "${defaultModel}" passed.` };
}

export type GuideStepId = FirstRunStepId;
export type GuideStep = { id: GuideStepId; title: string; locked: boolean; done: boolean; optional?: boolean; blocked?: boolean; blockedCause?: string };

export type GuideProgress = {
  /** The Factory Manager is admitted and deployed (SLEEPING or awake). */
  admitted?: boolean;
  /** E5-S1: set when the chat was found blocked by a cause outside the console and control plane. The text names it. */
  chatBlockedCause?: string | null;
  /** ORDER (#1256): which steps the factory reports done (GET /first-run/steps). Absent means not known: nothing is shown done. */
  done?: Partial<Record<GuideStepId, boolean>>;
};

/**
 * The guide's steps, in the one shared first-run order (add models, give the Manager a model, add the Agent Builder,
 * set up channels, link ids, hand off). Only step 1 is open while the model step is locked. Steps after the Manager's
 * need the Manager deployed. Linking is not gated on a channel: the channel step opens the Channels screen.
 * The hand-off is shown as blocked (the rest still works) when the chat cannot work.
 */
export function guideSteps(model: ModelStepState, progress: GuideProgress = {}): GuideStep[] {
  const afterAdmit = model.locked || !progress.admitted;
  const blockedCause = progress.chatBlockedCause || undefined;
  const done = progress.done ?? {};
  const lockedFor = (id: GuideStepId): boolean => {
    if (id === 'models') return false;
    if (id === 'manager-model') return model.locked;
    return afterAdmit;
  };
  // GAP-440: a step that is done is never also shown locked.
  return FIRST_RUN_ORDER.map((s) => ({
    id: s.id,
    title: s.title,
    locked: done[s.id] !== true && lockedFor(s.id),
    done: done[s.id] === true,
    ...(firstRunOptional(s.id) ? { optional: true } : {}),
    ...(s.id === 'hand-off' && blockedCause ? { blocked: true, blockedCause } : {}),
  }));
}

/**
 * ORDER: what is done and what is left, for the summary at the top of the guide. Optional channel steps do not block finishing.
 * #1332: when house staff need attention (ERROR or quarantined), the summary says so instead of claiming setup is done.
 */
export function guideSummary(
  steps: ReadonlyArray<Pick<GuideStep, 'id' | 'title' | 'done' | 'optional'>>,
  attention: ReadonlyArray<StaffAttention> = [],
  staffHealthUnknown = false,
): { doneCount: number; total: number; next: string | null; text: string; attention: boolean } {
  const required = steps.filter((s) => !s.optional);
  const doneCount = required.filter((s) => s.done).length;
  const nextId = firstRunNext(Object.fromEntries(steps.map((s) => [s.id, s.done])) as Partial<Record<FirstRunStepId, boolean>>);
  const next = nextId ? (steps.find((s) => s.id === nextId)?.title ?? null) : null;
  const progress = next
    ? `Step ${Math.min(doneCount + 1, required.length)} of ${required.length}. Next: ${next}.`
    : `${doneCount} of ${required.length} required steps complete.`;
  const note = staffHealthNote(attention, staffHealthUnknown);
  if (note) return { doneCount, total: required.length, next, attention: true, text: `${STAFF_NOTE_LEAD[note.kind]} ${note.text} ${next ? progress : `${doneCount} of ${required.length} required steps were completed.`}` };
  return { doneCount, total: required.length, next, attention: false, text: progress };
}

/** The required step the guide should elevate: the first unlocked required step that is not done. */
export function guideActiveStepId(steps: ReadonlyArray<Pick<GuideStep, 'id' | 'done' | 'locked' | 'optional'>>): GuideStepId | null {
  const open = steps.find((s) => !s.optional && !s.done && !s.locked);
  return open?.id ?? null;
}

/**
 * GAP-449: Get started's fixed required steps (SETUP_REQUIRED_IDS in get-started-model): a model, the Factory Manager,
 * the first agent added and deployed. The Agent Builder and the channel steps are optional throughout.
 */
const SETUP_REQUIRED: readonly string[] = ['models', 'manager-model', 'hand-off', 'deploy-agent'];

/** True when every required setup step is done. `setupDone` in get-started-model sets the fleet-based ones. */
export function requiredSetupComplete(done?: Partial<Record<string, boolean>> | null): boolean {
  if (!done) return false;
  return SETUP_REQUIRED.every((id) => done[id] === true);
}

// ---- One setup state (GAP-457, #1417) ----

/**
 * GAP-457 (#1417): the one answer to "is my factory set up?". Get started's progress line, the Factory Manager's
 * greeting and the docked tour all read it, so they never disagree (round 4: the greeting said "Your factory is set up"
 * while Get started said "Still to fix: Sign-in provider configured and tested"). It is built from the same reads:
 * the factory's first-run steps with the fleet, and the factory's readiness checks.
 */
export type SetupState = {
  /** Every required step is done (the same test as `requiredSetupComplete`). */
  stepsComplete: boolean;
  /** Every required step is done and no factory check fails. */
  allSet: boolean;
  doneCount: number;
  total: number;
  /** The required steps not done, by their Get started titles. */
  stepsLeft: string[];
  /** The failing factory checks, each with its plain reason and its button. */
  fixes: FactoryCheck[];
  /** Get started's progress line ("4 of 4 required steps done. Still to fix: ..."). */
  text: string;
};

export function setupState(i: {
  done?: Partial<Record<string, boolean>> | null;
  staff?: ReadonlyArray<StaffPresence>;
  readiness?: ReadinessRead | null;
  /** The guide's own read of the model test, when the screen has one (fresher than a readiness read taken before it). */
  modelTest?: ModelStepStatus;
  /** Get started's rows, when the screen built them with its model details; otherwise built here from `done`. */
  rows?: ReadonlyArray<GetStartedRow>;
}): SetupState {
  const staff = i.staff ?? [];
  const merged = setupDone(i.done, staff);
  const rows = i.rows ?? getStartedRows(i.done ?? undefined, staff);
  const { checks } = factoryChecks(i.readiness, { modelStepDone: merged?.models === true, modelTest: i.modelTest });
  const progress = getStartedProgress(rows, checks);
  const required = rows.filter((r) => !r.optional && !r.check);
  return {
    stepsComplete: required.every((r) => r.done),
    allSet: progress.allSet,
    doneCount: progress.doneCount,
    total: progress.total,
    stepsLeft: required.filter((r) => !r.done).map((r) => r.title),
    fixes: checks.filter((c) => !c.ok),
    text: progress.text,
  };
}

// ---- House-staff health (#1332) ----

/** The house staff the guide sets up, by agent id. */
export const HOUSE_STAFF: ReadonlyArray<{ id: string; name: string }> = [
  { id: ADMITTED_AGENT_ID, name: 'Factory Manager' },
  { id: 'agent-builder', name: 'Agent Builder' },
  { id: 'skill-builder', name: 'Skill Builder' },
  { id: 'finley', name: 'Chuck Finley' },
];

export type StaffAttention = { id: string; name: string; /** ERROR, or "quarantined" when the crash-loop watchdog stopped it. */ state: string };

/**
 * House-staff agents in ERROR or quarantined by the crash-loop watchdog, in the guide's order. A pause or isolation an
 * operator chose is not a fault, so it does not raise attention. A bare id (no state) claims nothing.
 */
export function staffAttention(agents: ReadonlyArray<StaffPresence>): StaffAttention[] {
  const out: StaffAttention[] = [];
  for (const staff of HOUSE_STAFF) {
    const row = agents.find((a) => typeof a !== 'string' && a.id === staff.id);
    if (!row || typeof row === 'string') continue;
    if (row.state === 'ERROR') out.push({ ...staff, state: 'ERROR' });
    else if ((row.state === 'PAUSED' || row.state === 'ISOLATED') && row.pausedBy === 'watchdog') out.push({ ...staff, state: 'quarantined' });
  }
  return out;
}

/**
 * #1332: what the guide, the tour and the greeting say about house-staff health. `unknown` when the fleet could not be
 * read: the screens must not fall back to "all is well" on a failed read. Null when every house-staff row is healthy.
 */
export type StaffHealthNote = { kind: 'attention' | 'unknown'; text: string };

export const STAFF_HEALTH_UNKNOWN_TEXT = 'The fleet could not be loaded, so house-staff health was not checked. Open Triage, or reload the page, to check.';

/** The lead of the guide's and the tour's summary line for each kind of note. */
export const STAFF_NOTE_LEAD: Record<StaffHealthNote['kind'], string> = { attention: 'Setup needs attention.', unknown: 'Staff health unknown.' };

export function staffHealthNote(attention: ReadonlyArray<StaffAttention>, unknown = false): StaffHealthNote | null {
  if (unknown) return { kind: 'unknown', text: STAFF_HEALTH_UNKNOWN_TEXT };
  const text = staffAttentionText(attention);
  return text ? { kind: 'attention', text } : null;
}

/** One plain sentence naming the house staff that need attention and where to look, or null when none do. */
export function staffAttentionText(attention: ReadonlyArray<StaffAttention>): string | null {
  if (attention.length === 0) return null;
  const names = attention.map((a) => `${a.name} (${a.state === 'quarantined' ? 'stopped for crashing' : plainState(a.state).toLowerCase()})`);
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `${list} ${attention.length === 1 ? 'is' : 'are'} not healthy. Open Triage to see why.`;
}

// ---- Admit and deploy (E5-S10, #1169) ----

const DEPLOYED_STATES = new Set(['SLEEPING', 'RUNNING', 'WORKING', 'IDLE']);
export function isDeployedState(state: string | undefined): boolean {
  return state !== undefined && DEPLOYED_STATES.has(state);
}

/** What the deploy of the shared runtime may take: a few minutes. The console polls this often and gives up after the cap. */
export const DEPLOY_POLL_MS = 3000;
export const DEPLOY_GIVE_UP_MS = 10 * 60 * 1000;

/** The shape of a failed call as the console's client throws it (ApiError), kept structural so this file stays pure. */
export type CallError = { message?: string; status?: number; body?: Record<string, any> | null };

export type Failure = { message: string; next: string };

const ADMIT_CAUSE_NEXT: Record<string, string> = {
  no_default_model: 'Go back to step 1, add a model and make it the default.',
  model_not_probed: 'Go back to step 1 and run a test call of the default model.',
  model_probe_failed: 'Go back to step 1, check the model\'s provider connection and run the test call again.',
};

/** Why admission was refused, in plain words, with the next step. */
export function admitFailure(e: CallError): Failure {
  const cause = typeof e.body?.cause === 'string' ? e.body.cause : undefined;
  const message = (typeof e.body?.message === 'string' && e.body.message) || e.message || 'Turning it on failed.';
  if (e.status === 409 && e.body?.error === 'model_route_not_ready') {
    return { message, next: (cause && ADMIT_CAUSE_NEXT[cause]) || 'Go back to step 1 and make the model test pass.' };
  }
  if (e.status === 403) return { message, next: 'Ask an admin to turn it on: this needs the right to add agents.' };
  return { message, next: 'Press Try again. If it keeps failing, the control plane log and the ledger show why.' };
}

const DEPLOY_NEXT: Record<string, string> = {
  deploy_failed: 'The control plane could not finish the deploy. If the text names a cloud service or a network error, check that the control plane can reach it, fix that, then press Try again.',
  smoke_failed: 'The new agent did not answer its first check. Look at its runtime log, fix the cause, then press Try again.',
  shared_runtime_not_configured: 'This factory has no standard agent program set up. An operator must set it before any agent can deploy.',
  deploy_provider_not_configured: 'No deploy target is set up for this factory. An operator must set it before any agent can deploy.',
  policy_required: 'The agent has no policy yet. Set its policy in the Agent Workbench, then press Try again.',
};

/** A deploy the control plane answered with an error: its real text and a plain next step. */
export function deployFailure(e: CallError): Failure {
  const code = typeof e.body?.error === 'string' ? e.body.error : undefined;
  const text = (typeof e.body?.message === 'string' && e.body.message) || e.message || 'The deploy failed.';
  const message = code && !text.includes(code) ? `${text} (${code})` : text;
  return { message, next: (code && DEPLOY_NEXT[code]) || 'Fix the cause named above, then press Try again.' };
}

/** A control plane answer (JSON with an error code) is a real result; a dropped connection or a proxy error page is not. */
export function isDefinitiveError(e: CallError): boolean {
  return typeof e.body?.error === 'string';
}

export type AdmitDeployApi = {
  admit(): Promise<{ agentId: string; state: string }>;
  deploy(agentId: string): Promise<unknown>;
  getState(agentId: string): Promise<string>;
};

export type AdmitDeployProgress =
  | { phase: 'admitting' }
  | { phase: 'deploying'; agentId: string; state?: string; elapsedMs: number };

export type AdmitDeployOutcome = { kind: 'done'; agentId: string } | ({ kind: 'failed'; agentId?: string } & Failure);

export type AdmitDeployOptions = {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pollMs?: number;
  giveUpMs?: number;
};

/**
 * One action: admit, then deploy, then wait until the agent is SLEEPING. The deploy call is not waited for (it can take
 * minutes, longer than a browser or proxy will hold a request): its answer is watched, but the agent's own state is
 * what is polled. A real error from the control plane stops the wait at once and is shown as it came. A dropped
 * connection does not: the poll decides. The wait always ends, with a result or with a plain "still not ready".
 */
export async function admitAndDeploy(api: AdmitDeployApi, report: (p: AdmitDeployProgress) => void, opts: AdmitDeployOptions = {}): Promise<AdmitDeployOutcome> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const pollMs = opts.pollMs ?? DEPLOY_POLL_MS;
  const giveUpMs = opts.giveUpMs ?? DEPLOY_GIVE_UP_MS;

  report({ phase: 'admitting' });
  let admitted: { agentId: string; state: string };
  try {
    admitted = await api.admit();
  } catch (e) {
    return { kind: 'failed', ...admitFailure(e as CallError) };
  }
  const { agentId } = admitted;
  if (isDeployedState(admitted.state)) return { kind: 'done', agentId };

  const started = now();
  report({ phase: 'deploying', agentId, state: admitted.state, elapsedMs: 0 });
  type Settled = { ok: true } | { ok: false; error: CallError };
  const box: { settled?: Settled } = {};
  // An agent already DEPLOYING (an earlier press) is only watched; otherwise the deploy is started and not awaited.
  if (admitted.state !== 'DEPLOYING') {
    api.deploy(agentId).then(
      () => { box.settled = { ok: true }; },
      (error: CallError) => { box.settled = { ok: false, error }; },
    );
  }
  let idlePolls = 0;
  for (;;) {
    await sleep(pollMs);
    const settled = box.settled;
    const elapsedMs = now() - started;
    if (settled && !settled.ok && isDefinitiveError(settled.error)) {
      return { kind: 'failed', agentId, ...deployFailure(settled.error) };
    }
    let state: string | undefined;
    try {
      state = await api.getState(agentId);
    } catch {
      state = undefined; // a failed read is not an answer; try again until the cap
    }
    report({ phase: 'deploying', agentId, state, elapsedMs });
    if (isDeployedState(state)) return { kind: 'done', agentId };
    if (state === 'ERROR') {
      return { kind: 'failed', agentId, message: 'The agent is in an error state after the deploy.', next: 'Open the agent in the Agent Workbench to see its runtime log, fix the cause, then press Try again.' };
    }
    if (state === 'PENDING_DEPLOY' && settled) {
      // The deploy call ended and the agent is back where it began: it did not deploy.
      idlePolls += 1;
      if (idlePolls >= 2) {
        const why = settled.ok ? 'The deploy call ended but the agent is not running.' : 'The connection to the control plane dropped during the deploy and the agent is back to waiting for a deploy.';
        return { kind: 'failed', agentId, message: why, next: 'Press Try again. If it fails again, the control plane log and the ledger show why.' };
      }
    } else {
      idlePolls = 0;
    }
    if (elapsedMs >= giveUpMs) {
      return {
        kind: 'failed',
        agentId,
        message: `The agent is still not ready after ${Math.round(giveUpMs / 60000)} minutes (last state: ${state ?? 'unknown'}).`,
        next: 'The deploy may still be running. Reload this page in a few minutes; if the agent is still not SLEEPING, check the control plane log and press Try again.',
      };
    }
  }
}

// ---- Handoff (E5-S10) ----

export const HANDOFF_LIMIT = 'Open Chat with the Agent Builder when you are ready to build your first agent.';

export type BuilderOffer = { id: 'agent-builder' | 'skill-builder'; name: string; purpose: string; admitted: boolean; /** #1332: the fleet state when it needs attention (ERROR, PAUSED, ISOLATED). */ attentionState?: string };

/** A fleet row the guide uses to tell whether house staff can start. An id alone is not enough: PENDING_DEPLOY cannot wake. */
export type StaffPresence = string | { id: string; state?: string; /** #1332: who stopped a PAUSED or ISOLATED agent. */ pausedBy?: 'watchdog' | 'operator' | 'recovery'; /** GAP-440: one of the factory's own test fixtures, never a built agent. */ fixture?: boolean };

/** True when this house-staff agent is deployed and can be woken. Admit alone leaves PENDING_DEPLOY. */
export function staffCanStart(agents: ReadonlyArray<StaffPresence>, id: string): boolean {
  for (const a of agents) {
    if (typeof a === 'string') {
      if (a === id) return true;
      continue;
    }
    if (a.id === id) return isDeployedState(a.state);
  }
  return false;
}

/** The two builders, with whether each is deployed and can start (staff are never installed silently). */
export function builderOffers(agents: ReadonlyArray<StaffPresence>): BuilderOffer[] {
  const attention = staffAttention(agents);
  const state = (id: string) => {
    const hit = attention.find((a) => a.id === id);
    return hit ? { attentionState: hit.state } : {};
  };
  return [
    { id: 'agent-builder', name: 'Agent Builder', purpose: 'Interviews you, then drafts, tests and publishes a new agent.', admitted: staffCanStart(agents, 'agent-builder'), ...state('agent-builder') },
    { id: 'skill-builder', name: 'Skill Builder', purpose: 'Turns a described task into a skill an agent can adopt.', admitted: staffCanStart(agents, 'skill-builder'), ...state('skill-builder') },
  ];
}

export const HANDOFF_MESSAGE = 'I want to build an agent. Please hand me to the Agent Builder.';
export const FIRST_QUESTION = 'What can you help me do in this factory?';
/** GAP-409: after house staff is set up, the Manager hands budgets, budget approvers, and roles to Chuck. */
export const CHUCK_HANDOFF_MESSAGE = 'Please hand me to Chuck Finley for budgets, budget approvers, and roles.';

export type LandingInput = { isAdmin: boolean; fleetLoaded: boolean; agentCount: number; explicitView: boolean };

/** A fresh install: the first admin signed in and the factory has no agents yet (test fixtures are not counted by the caller). */
export function isFreshInstall(i: LandingInput): boolean {
  return i.isAdmin && i.fleetLoaded && i.agentCount === 0;
}

/** The first screen: the guide on a fresh install, unless the person followed a deep link. */
export function firstScreen(i: LandingInput): 'guide' | 'fleet' {
  return !i.explicitView && isFreshInstall(i) ? 'guide' : 'fleet';
}
