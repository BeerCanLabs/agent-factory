/**
 * GAP-258: GitHub webhooks into an agent's own `/hooks/:agentId`, for the event-driven SDLC fleet (no timer, no poll).
 *
 * - The delivery's `X-GitHub-Event` and `X-GitHub-Delivery` go into the run input (`githubEvent`, `githubDelivery`), only
 *   for a delivery signed with `X-Hub-Signature-256`; the legacy `x-factory-secret` header never carries them.
 * - An agent's own GitHub App signs with the app's webhook secret, which the manifest flow stored
 *   (`GITHUB_APP_<AGENT>_WEBHOOK_SECRET`). It is tried first, so an agent with or without a cartridge webhook trigger
 *   gets its app's deliveries. An app delivery must carry `X-GitHub-Delivery` (400 otherwise).
 * - An agent that adopted the `sdlc-conductor` skill gets each GitHub event mapped to one conductor event (the
 *   agentic-sdlc `sdlc-on-event` names, docs/INTAKE.md "Event table"), only from its own app, and only when its app slug
 *   is stored (`GITHUB_APP_<AGENT>_SLUG`): without it the conductor cannot tell its own labels and comments, so nothing
 *   is mapped (fail closed). An event with no mapping starts no run. The conductor re-reads live state for every
 *   event, so the mapping only says which handler to wake, never what is true.
 * - #483: an agent that adopted the `sdlc-ops` skill gets a completed `workflow_run` from its own app (slug stored,
 *   as above) mapped to one `workflow-completed` event for `sdlc-ops-deploy`, so the ops leader dispatches a deploy,
 *   exits, and is woken by its completion (only `workflow_dispatch` runs). It re-reads that run from GitHub once before acting.
 * - Each delivery id starts at most one run per agent: a redelivery answers with the first run and starts nothing.
 *   GitHub signs the body, not the id, so an app delivery is also deduplicated on the body's sha256 (same window).
 * - #1278: a `check-completed` wakes the conductor once per repo + commit + check state. A later delivery of the same
 *   state, while that run is queued or running or after it has finished, starts nothing. A different conclusion, a
 *   suite whose check count changed, or a new commit-status context still wakes it. A repo absent from the agent's
 *   `SDLC_FLEET_CONFIG` starts nothing.
 */
import { StateFile } from '@beercanlabs/factory-ledger';
import { join } from 'node:path';

/** The skill whose agents receive mapped conductor events. */
export const CONDUCTOR_SKILL = 'sdlc-conductor';
export const PLAN_LABEL = 'sdlc:plan';
export const PLAN_BRANCH_PREFIX = 'sdlc/plan-';
const REVIEW_LABELS = new Set(['ready-to-merge', 'needs-split', 'review-error']);
const READY_LABEL = 'ready';
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA = /^[0-9a-f]{40}$/;
/** A GitHub delivery id (a GUID) or another sender's id: short, plain. */
export const DELIVERY_ID = /^[A-Za-z0-9-]{1,64}$/;
export const GITHUB_EVENT = /^[a-z_]{1,64}$/;

export type ConductorEvent = { type: string; [k: string]: unknown };

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const labelsOf = (v: unknown): string[] => (Array.isArray(v) ? v.map((l) => str(obj(l).name)).filter(Boolean) : []);

/**
 * The conductor event for one GitHub delivery, or a reason it maps to nothing. `self` is the agent's own app login
 * (`<slug>[bot]`), or every one of them when it has an app per owner: its own labels and comments never wake it again (they would only loop), but its merges and the
 * PRs it opens still do, because the next step hangs on them.
 */
export function conductorEventFor(event: string, payload: unknown, self?: string | readonly string[]): { event: ConductorEvent } | { ignored: string } {
  const p = obj(payload);
  const action = str(p.action);
  const repo = str(obj(p.repository).full_name);
  if (event === 'ping') return { ignored: 'ping' };
  if (!REPO.test(repo)) return { ignored: 'no repository' };
  const sender = str(obj(p.sender).login).toLowerCase();
  // Jury #522 G1: an agent with several apps (one per owner) is "self" as any of them.
  const selves = (typeof self === 'string' ? [self] : self ?? []).map((x) => x.toLowerCase()).filter(Boolean);
  const bySelf = Boolean(sender) && selves.includes(sender);
  const added = str(obj(p.label).name);

  if (event === 'issues') {
    const issue = obj(p.issue);
    const n = num(issue.number);
    if (!n || issue.pull_request) return { ignored: 'not an issue' };
    if (bySelf && (action === 'labeled' || action === 'unlabeled' || action === 'edited')) return { ignored: 'the agent\'s own change' };
    const isPlan = labelsOf(issue.labels).includes(PLAN_LABEL);
    if (isPlan && ['opened', 'edited', 'reopened'].includes(action)) return { event: { type: 'plan-submitted', repo, issue: n } };
    if (action === 'labeled' && added === PLAN_LABEL) return { event: { type: 'plan-submitted', repo, issue: n } };
    if (action === 'labeled' && added.startsWith('triage:')) return { event: { type: 'triage-result', repo, issue: n } };
    if (action === 'labeled' && added === READY_LABEL) return { event: { type: 'story-ready', repo } };
    if (action === 'opened' && !isPlan) return { event: { type: 'issue-opened', repo, issue: n } };
    return { ignored: `issues.${action || 'unknown'}` };
  }

  if (event === 'issue_comment') {
    if (action !== 'created') return { ignored: `issue_comment.${action || 'unknown'}` };
    if (bySelf) return { ignored: 'the agent\'s own comment' };
    const issue = obj(p.issue);
    const comment = obj(p.comment);
    const n = num(issue.number);
    const id = num(comment.id);
    const body = str(comment.body);
    if (!n || !id) return { ignored: 'no issue or comment' };
    if (/^\s*\/(approve|reject)\b/i.test(body)) return { event: { type: 'approval-signal', repo, number: n, comment_id: id } };
    if (issue.pull_request && body.includes('<!-- sdlc-review:')) return { event: { type: 'review-outcome', repo, pr: n } };
    if (!issue.pull_request && body.includes('<!-- sdlc-triage:')) return { event: { type: 'triage-result', repo, issue: n } };
    return { ignored: 'a comment with no fleet marker' };
  }

  if (event === 'pull_request') {
    const pr = obj(p.pull_request);
    const n = num(pr.number) ?? num(p.number);
    if (!n) return { ignored: 'no pull request' };
    if (['opened', 'synchronize', 'reopened', 'ready_for_review'].includes(action)) return { event: { type: 'pr-updated', repo, pr: n } };
    if (action === 'closed') {
      if (pr.merged === true) return { event: { type: str(obj(pr.head).ref).startsWith(PLAN_BRANCH_PREFIX) ? 'plan-merged' : 'pr-merged', repo, pr: n } };
      // A reviewer's close (third send-back) is a review outcome; the conductor reads the reviewer's own marker.
      return { event: { type: 'review-outcome', repo, pr: n } };
    }
    if (action === 'labeled' && !bySelf && REVIEW_LABELS.has(added)) return { event: { type: 'review-outcome', repo, pr: n } };
    return { ignored: `pull_request.${action || 'unknown'}` };
  }

  if (event === 'check_suite') {
    const sha = str(obj(p.check_suite).head_sha);
    if (action === 'completed' && SHA.test(sha)) return { event: { type: 'check-completed', repo, sha } };
    return { ignored: `check_suite.${action || 'unknown'}` };
  }

  if (event === 'status') {
    const sha = str(p.sha);
    if (['success', 'failure', 'error'].includes(str(p.state)) && SHA.test(sha)) return { event: { type: 'check-completed', repo, sha } };
    return { ignored: 'status pending' };
  }

  // check_run: its check suite completes too, and that one event is enough (one wake per CI result, not per job).
  return { ignored: `${event} is not mapped` };
}

/** #483: the skill whose agents receive `workflow_run` completions. */
export const OPS_SKILL = 'sdlc-ops';
const WORKFLOW_PATH = /^[A-Za-z0-9_.@/-]{1,255}$/;
const CONCLUSION = /^[a-z_]{1,32}$/;

/** #483: the ops leader's event for one delivery: only a completed workflow run, with every field checked. */
export function opsEventFor(event: string, payload: unknown): { event: ConductorEvent } | { ignored: string } {
  const p = obj(payload);
  const action = str(p.action);
  if (event === 'ping') return { ignored: 'ping' };
  if (event !== 'workflow_run') return { ignored: `${event} is not mapped for the ops agent` };
  if (action !== 'completed') return { ignored: `workflow_run.${action || 'unknown'}` };
  const repo = str(obj(p.repository).full_name);
  const w = obj(p.workflow_run);
  const runId = num(w.id);
  const sha = str(w.head_sha);
  if (!REPO.test(repo)) return { ignored: 'no repository' };
  if (!runId) return { ignored: 'no workflow run id' };
  if (!SHA.test(sha)) return { ignored: 'no head sha' };
  const workflowId = num(w.workflow_id);
  const path = str(w.path);
  const trigger = str(w.event);
  const conclusion = str(w.conclusion);
  const attempt = w.run_attempt === undefined ? 1 : num(w.run_attempt);
  if (!workflowId || !WORKFLOW_PATH.test(path) || !GITHUB_EVENT.test(trigger) || !CONCLUSION.test(conclusion) || !attempt) return { ignored: 'workflow run fields are missing or malformed' };
  // Jury #485 B1: only the ops leader's own dispatched runs (deploy, rollback) wake it; push CI, pull requests,
  // schedules and Dependabot runs would each start a model run the skill then discards.
  if (trigger !== 'workflow_dispatch') return { ignored: `workflow_run from ${trigger}, not workflow_dispatch` };
  return {
    event: { type: 'workflow-completed', repo, run_id: runId, workflow_id: workflowId, workflow_path: path, head_sha: sha, event: trigger, conclusion, run_attempt: attempt },
  };
}

/** The run input for a mapped event: the event itself and the instruction the conductor's runtime turn follows. */
export function conductorInput(ev: ConductorEvent, githubEvent: string, githubDelivery: string | undefined, tool = 'sdlc-on-event'): Record<string, unknown> {
  const args = { event: ev };
  return {
    ...args,
    githubEvent,
    ...(githubDelivery ? { githubDelivery } : {}),
    message: `GitHub sent a ${githubEvent} webhook${githubDelivery ? ` (delivery ${githubDelivery})` : ''}.\nCall ${tool} with exactly these arguments, then report its outcome.\n${JSON.stringify(args)}`,
  };
}

/**
 * check-completed coalescing (Dale, 2026-12-07; extended 2026-12-18, #1278). Every check_suite completion and commit
 * status of a commit maps to `check-completed {repo, sha}`. The conductor re-reads live checks when it runs, so a second
 * wake for the same check state only repeats a paid run. #917 merged duplicates into a QUEUED run; once that run had
 * started or finished, the next delivery of the same commit started another. In December 2026 that was about half of
 * Flow's spend: 3,793 repeat wakes, including commit ae514b53 woken 179 times by repeated sync suites that all finished
 * `success` with one check run.
 *
 * The state is taken from the delivery, not from a GitHub read. A check suite is `app + conclusion + run count` (or the
 * named check conclusions when the payload carries `check_runs`). A commit status is `context + state`. The log keeps
 * only the latest state for each check-suite app on a commit, and only the latest state for each status context, so a
 * return to an earlier conclusion (pass, then fail, then pass) wakes Flow. A repeat of that latest state does not,
 * while the run is queued or running or after it has finished. A check suite and a status context do not share a slot.
 * Two different workflows that share an app, a conclusion and a run count are one state: GitHub's check_suite payload
 * does not name the workflow. The conductor's hourly fleet sweep still routes a pull request that was waiting on checks.
 */
export function checkCompletedKey(input: unknown): string | undefined {
  const ev = input && typeof input === 'object' ? (input as { event?: unknown }).event : undefined;
  if (!ev || typeof ev !== 'object') return undefined;
  const e = ev as { type?: unknown; repo?: unknown; sha?: unknown };
  if (e.type !== 'check-completed' || typeof e.repo !== 'string' || typeof e.sha !== 'string') return undefined;
  return `${e.repo.toLowerCase()}@${e.sha.toLowerCase()}`;
}

const CHECK_STATE = /^[a-z0-9_.:/=+-]{1,260}$/;
const STATE_PART = /[^a-z0-9_.:/=+-]+/g;

function checkClip(v: unknown, max: number, fallback: string): string {
  const raw = str(v).toLowerCase().replace(STATE_PART, '-').replace(/^-+|-+$/g, '');
  const cut = raw.slice(0, max);
  return cut || fallback;
}

function namedCheckState(suite: Obj): string | undefined {
  if (!Array.isArray(suite.check_runs) || suite.check_runs.length === 0) return undefined;
  const parts: string[] = [];
  for (const run of suite.check_runs) {
    const o = obj(run);
    const name = checkClip(o.name, 60, '');
    if (!name) return undefined;
    parts.push(`${name}=${checkClip(o.conclusion, 32, 'none')}`);
  }
  parts.sort();
  const joined = parts.join('+');
  return joined.length <= 120 ? joined : undefined;
}

/**
 * The check state of one GitHub delivery, or undefined when the delivery is not a check result.
 * Stable for repeated sync suites of an unchanged commit; changes when the conclusion or the set of finished checks does.
 */
export function checkStateOf(event: string, payload: unknown): string | undefined {
  const p = obj(payload);
  if (event === 'check_suite') {
    const suite = obj(p.check_suite);
    if (!SHA.test(str(suite.head_sha))) return undefined;
    const app = obj(suite.app);
    const slug = checkClip(app.slug, 64, '');
    const appId = typeof app.id === 'number' && Number.isInteger(app.id) && app.id > 0 ? `id${app.id}` : '';
    const who = slug || appId || 'unknown';
    const conclusion = checkClip(suite.conclusion, 32, 'none');
    const named = namedCheckState(suite);
    const n = suite.latest_check_runs_count;
    const count = typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < 10000 ? String(n) : 'na';
    return storedCheckState(named ? `suite:${who}:${conclusion}:${named}` : `suite:${who}:${conclusion}:n${count}`);
  }
  if (event === 'status') {
    const state = str(p.state).toLowerCase();
    if (!['success', 'failure', 'error'].includes(state)) return undefined;
    if (!SHA.test(str(p.sha))) return undefined;
    return storedCheckState(`status:${checkClip(p.context, 80, 'none')}:${state}`);
  }
  return undefined;
}

function storedCheckState(state: string): string | undefined {
  return CHECK_STATE.test(state) ? state : undefined;
}

/** `checkState` stamped on the run input, beside `event`, so the conductor event itself stays `{type, repo, sha}`. */
export function checkStateFromInput(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const s = (input as { checkState?: unknown }).checkState;
  return typeof s === 'string' && CHECK_STATE.test(s) ? s : undefined;
}

/** `${repo}@${sha}|${state}`, or undefined when it cannot be stored. A missing key fails open (the delivery still wakes). */
export function checkStateStorageKey(input: unknown): string | undefined {
  const base = checkCompletedKey(input);
  const state = checkStateFromInput(input);
  if (!base || !state) return undefined;
  const key = `${base}|${state}`;
  return STATE_KEY.test(key) ? key : undefined;
}

export function queuedCheckCompletedRun(
  runs: ReadonlyArray<{ runId: string; state: string; input?: unknown }>,
  input: unknown,
): string | undefined {
  const key = checkCompletedKey(input);
  if (!key) return undefined;
  const state = checkStateFromInput(input);
  const hit = runs.find((r) => {
    if (r.state !== 'QUEUED' || checkCompletedKey(r.input) !== key) return false;
    const recorded = checkStateFromInput(r.input);
    // A queued run has not read the checks yet. The same state joins it. A legacy queued run recorded no state and
    // still absorbs the commit, which is what #917 did. A different recorded state does not: that change wakes Flow.
    if (!recorded) return true;
    return recorded === state;
  });
  return hit?.runId;
}

/**
 * #1278: `false` when `SDLC_FLEET_CONFIG` lists repos and this one is not among them (drop before a run).
 * `undefined` when the agent has no usable fleet config, so a conductor without one is unchanged.
 */
export function fleetConfigAllowsRepo(env: Record<string, string> | undefined, repo: string): boolean | undefined {
  const raw = env?.SDLC_FLEET_CONFIG;
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const repos = obj(parsed).repos;
  if (!repos || typeof repos !== 'object' || Array.isArray(repos)) return undefined;
  const names = new Set(Object.keys(repos).map((k) => k.toLowerCase()));
  return names.has(repo.toLowerCase());
}

type SeenState = { state: string; runId?: string; at: number };
const STATE_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const STATE_KEEP_MAX = 8000;
/** A claim with no run yet: createRun is in flight. Older than this, the process died between claim and create. */
export const CHECK_STATE_CLAIM_MS = 2 * 60 * 1000;
const COMMIT_KEY = /^[a-z0-9][a-z0-9_.+/-]{0,120}@[0-9a-f]{40}$/;
const SUITE_CHANNEL = /^suite:[a-z0-9][a-z0-9_+-]{0,64}$/;
const STATUS_CHANNEL = /^status:[a-z0-9_.:/=+-]{1,80}$/;
/** Full delivery key (`repo@sha|state`), including the historical on-disk shape from the first #1278 deploy. */
const STATE_KEY = /^[a-z0-9][a-z0-9_.+/-]{0,120}@[0-9a-f]{40}\|[a-z0-9_.:/=+-]{1,260}$/;

/**
 * The slot a delivery updates. Check suites for one app share a slot on a commit (conclusion and check count are the
 * state, not the slot). Each commit-status context has its own slot, so a suite and a status, or two contexts, do not
 * replace each other.
 */
function checkStateChannel(state: string): string | undefined {
  if (state.startsWith('suite:')) {
    const who = state.split(':')[1] ?? '';
    const channel = `suite:${who}`;
    return SUITE_CHANNEL.test(channel) ? channel : undefined;
  }
  const status = /^(status:.+):(success|failure|error)$/.exec(state);
  return status && STATUS_CHANNEL.test(status[1]) ? status[1] : undefined;
}

function splitCheckKey(key: string): { slot: string; state: string } | undefined {
  const bar = key.indexOf('|');
  if (bar < 0) return undefined;
  const base = key.slice(0, bar);
  const state = key.slice(bar + 1);
  if (!COMMIT_KEY.test(base) || !CHECK_STATE.test(state)) return undefined;
  const channel = checkStateChannel(state);
  if (!channel) return undefined;
  return { slot: `${base}|${channel}`, state };
}

/** One agent's log on disk. A delivery that cannot be written down is refused, so the sender can send it again (R2). */
const logFile = (dir: string, agentId: string) =>
  new StateFile<Record<string, unknown>>(join(dir, `${agentId}.json`), {
    sync: false,
    parse: (raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not a delivery log');
      return raw as Record<string, unknown>;
    },
  });

/**
 * Latest check state already woken, per agent. One slot per check-suite app on a commit, and one per status context.
 * A delivery is skipped only when it matches that slot's latest state. On disk beside the registry when there is one
 * (a restart must not wake Flow again for a state that is still the latest), else in memory. Claimed before the run
 * is created and released if that fails, so a refused wake (budget, pause) can be delivered again, and two copies of
 * the same state at once start one run. A newer state replaces the slot; releasing the older claim does not delete it.
 */
export class CheckStateLog {
  private readonly agents = new Map<string, Map<string, SeenState>>();
  private readonly files = new Map<string, StateFile<Record<string, unknown>>>();
  constructor(private readonly dir?: string) {}

  private load(agentId: string): Map<string, SeenState> {
    let m = this.agents.get(agentId);
    if (m) return m;
    m = new Map();
    if (this.dir) {
      const file = logFile(this.dir, agentId);
      this.files.set(agentId, file);
      const saved = (file.read() ?? {}) as Record<string, { state?: unknown; runId?: unknown; at?: unknown }>;
      const put = (slot: string, row: SeenState) => {
        const existing = m.get(slot);
        if (!existing || existing.at <= row.at) m.set(slot, row);
      };
      for (const [k, v] of Object.entries(saved)) {
        if (typeof v?.at !== 'number') continue;
        const runId = typeof v.runId === 'string' ? v.runId : undefined;
        const recorded = typeof v.state === 'string' ? splitCheckKey(`${k.slice(0, k.indexOf('|'))}|${v.state}`) : undefined;
        if (recorded && recorded.slot === k) {
          put(k, { state: recorded.state, at: v.at, ...(runId ? { runId } : {}) });
          continue;
        }
        // First deploy stored one row per historical state (`repo@sha|full state`). Keep the newest per slot.
        const old = STATE_KEY.test(k) ? splitCheckKey(k) : undefined;
        if (old) put(old.slot, { state: old.state, at: v.at, ...(runId ? { runId } : {}) });
      }
    }
    this.agents.set(agentId, m);
    return m;
  }

  private save(agentId: string, m: Map<string, SeenState>) {
    const cutoff = Date.now() - STATE_KEEP_MS;
    for (const [k, v] of m) if (v.at < cutoff) m.delete(k);
    while (m.size > STATE_KEEP_MAX) m.delete(m.keys().next().value as string);
    this.files.get(agentId)?.write(Object.fromEntries(m));
  }

  /**
   * Claims `key` (`repo@sha|state`). Undefined when this caller owns the slot; otherwise the latest claim when this
   * delivery is the same state. `now` is the clock (tests advance a crashed claim).
   */
  claim(agentId: string, key: string, now = Date.now()): SeenState | undefined {
    const parts = splitCheckKey(key);
    if (!parts) throw new Error('check state key is not storable');
    const m = this.load(agentId);
    const prior = m.get(parts.slot);
    if (prior && prior.state === parts.state && (prior.runId || now - prior.at < CHECK_STATE_CLAIM_MS)) return prior;
    this.files.get(agentId)?.assertWritable();
    m.set(parts.slot, { state: parts.state, at: now });
    this.save(agentId, m);
    return undefined;
  }

  done(agentId: string, key: string, runId: string | undefined, now = Date.now()) {
    const parts = splitCheckKey(key);
    if (!parts) return;
    const m = this.load(agentId);
    const cur = m.get(parts.slot);
    if (!cur || cur.state !== parts.state) return;
    m.set(parts.slot, { state: parts.state, at: now, ...(runId ? { runId } : {}) });
    this.save(agentId, m);
  }

  release(agentId: string, key: string) {
    const parts = splitCheckKey(key);
    if (!parts) return;
    const m = this.load(agentId);
    const cur = m.get(parts.slot);
    if (!cur || cur.state !== parts.state) return;
    if (m.delete(parts.slot)) this.save(agentId, m);
  }
}

type Seen = { runId?: string; at: number; /** How long it counts as handled; absent means KEEP_MS. */ keepMs?: number };
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * A1 (GAP-526): how long the same signed body counts as the same delivery when it arrived without a delivery id. Such a
 * sender may really send one body twice (a timer, an alert that repeats), so the window is short.
 */
export const UNNAMED_DELIVERY_KEEP_MS = 10 * 60 * 1000;
const KEEP_MAX = 5000;

/**
 * Delivery ids already handled, per agent. On disk beside the registry when there is one (a restart must not run a
 * redelivered event twice), else in memory. A delivery is claimed before its run is created and released if that fails,
 * so two copies arriving at once start one run, and a failed one can be redelivered.
 */
export class DeliveryLog {
  private readonly agents = new Map<string, Map<string, Seen>>();
  private readonly files = new Map<string, StateFile<Record<string, unknown>>>();
  constructor(
    private readonly dir?: string,
    private readonly now: () => number = Date.now,
  ) {}

  private load(agentId: string): Map<string, Seen> {
    let m = this.agents.get(agentId);
    if (m) return m;
    m = new Map();
    if (this.dir) {
      const file = logFile(this.dir, agentId);
      this.files.set(agentId, file);
      for (const [k, v] of Object.entries((file.read() ?? {}) as Record<string, Seen>)) if (DELIVERY_ID.test(k) && typeof v?.at === 'number') m.set(k, v);
    }
    this.agents.set(agentId, m);
    return m;
  }

  private save(agentId: string, m: Map<string, Seen>) {
    for (const [k, v] of m) if (this.passed(v)) m.delete(k);
    while (m.size > KEEP_MAX) m.delete(m.keys().next().value as string);
    this.files.get(agentId)?.write(Object.fromEntries(m));
  }

  private passed(v: Seen): boolean {
    return v.at + (v.keepMs ?? KEEP_MS) <= this.now();
  }

  /** Claims the delivery for `keepMs`; undefined when it was new, else what the first one did. */
  claim(agentId: string, delivery: string, keepMs?: number): Seen | undefined {
    const m = this.load(agentId);
    const prior = m.get(delivery);
    if (prior && !this.passed(prior)) return prior;
    this.files.get(agentId)?.assertWritable();
    m.delete(delivery);
    m.set(delivery, { at: this.now(), ...(keepMs !== undefined ? { keepMs } : {}) });
    this.save(agentId, m);
    return undefined;
  }

  done(agentId: string, delivery: string, runId: string | undefined) {
    const m = this.load(agentId);
    const keepMs = m.get(delivery)?.keepMs;
    m.set(delivery, { at: this.now(), ...(runId ? { runId } : {}), ...(keepMs !== undefined ? { keepMs } : {}) });
    this.save(agentId, m);
  }

  release(agentId: string, delivery: string) {
    const m = this.load(agentId);
    if (m.delete(delivery)) this.save(agentId, m);
  }
}
