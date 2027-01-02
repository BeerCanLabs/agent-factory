import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { gatekeeperEgressEnv, openMind, type Mind, type MindStore } from '@beercanlabs/factory-hydrate';
import type { StartStages } from './start-timing.js';
import { canonicalJson, type AgentRecord } from '@beercanlabs/factory-registrar';

/** `runEnv` is non-secret run metadata (FACTORY_RUN_ID, FACTORY_URL, ...) plus the short-lived run token. */
export type RunContext = {
  runId: string;
  runEnv: Record<string, string>;
  /** RT9: the one memory folder this run may use, when it is not the agent's own. */
  memoryPrefix?: string;
  /** RT9: other runs of this agent may be live, so this run's files are kept apart from theirs. */
  sideBySide?: boolean;
  /** RT10: this run has a workspace: its image is the workspace image, and it gets a workspace's size. */
  workspace?: boolean;
  /** True once the run no longer wants its compute (cancelled, reset, or the agent paused or isolated). A runtime that waits
   * between attempts checks it so a long start cannot outlive the decision to stop. */
  abandoned?: () => boolean;
  /** RT7, SK4: a container that waits for work, not a run. It is stopped by its handle and never counts as the agent running. */
  ready?: 'warm' | 'pool';
  /** Called when the cloud account had no room for the task: a runtime that tries again says so the first time (RT9). */
  noRoom?: () => void;
};

/** `stages` (RT4): when the cloud says the image was pulled and the container started. */
export type TaskStatus =
  | { state: 'running'; stages?: StartStages }
  | { state: 'stopped'; exitCode: number | null; reason?: string; stages?: StartStages }
  | { state: 'unknown' };

export type Runtime = {
  /** Start compute for one run. `secrets` are the bound values of the cartridge's declared names. */
  start(agent: AgentRecord, secrets: Record<string, string>, ctx: RunContext): Promise<{ handle?: string }>;
  stop(agent: AgentRecord, handle?: string): Promise<number | null>;
  running(id: string): boolean;
  /** True when an activation check may start beside a busy agent's own run instead of waiting for it (#759). Every
   * runtime keeps runs apart (RT9); local and Docker hosts have less room, so there the check waits its turn. */
  concurrentRuns?: boolean;
  /** RT7: `start` with `ctx.ready` gives a container that waits for its work. Unset: this runtime cannot. */
  readyContainers?: boolean;
  deliver(agent: AgentRecord, payload: unknown): Promise<void>;
  /** Present when tasks outlive the control plane, so runs can be reconciled after a restart. */
  status?(handle: string): Promise<TaskStatus>;
  /** Optional batch form of `status`: one lookup for many handles. A handle missing from the result had no answer (try
   * again next pass); it is not "task lost". The ECS runtime asks DescribeTasks for up to 100 tasks per call, so the
   * reconciler spawns one AWS CLI process per pass instead of one per active run. */
  statuses?(handles: string[]): Promise<Map<string, TaskStatus>>;
};

export function memoryRuntime(opts: {
  store: MindStore;
  ephemeralRoot: string;
  workerCommand?: (agent: AgentRecord) => { cmd: string; args: string[] } | undefined;
  onExit?: (agent: AgentRecord, code: number | null, ctx: RunContext) => void;
}): Runtime {
  /** run id -> what this process keeps for it. */
  type Local = { agentId: string; child?: ChildProcess; mind?: Mind; folder: string; handle?: string; /** A side-by-side run's own directory, removed when it ends. */ dir?: string };
  const runs = new Map<string, Local>();
  const of = (agentId: string) => [...runs].filter(([, r]) => r.agentId === agentId);
  /** Saves under way, by memory folder: the next run that reads a folder does so after them. */
  const saving = new Map<string, Promise<void>>();
  // AM3: only a notebook this process read completely is written back.
  const pushBack = async (runId: string): Promise<void> => {
    const run = runs.get(runId);
    runs.delete(runId);
    if (!run) return;
    if (!run.mind) {
      if (run.dir) rmSync(run.dir, { recursive: true, force: true });
      return saving.get(run.folder);
    }
    const save = run.mind.save().then(
      (outcome) => {
        if (outcome === 'conflict') console.error(`[property-manager] ${run.agentId}: another run saved this memory first; both copies are kept (AM6)`);
      },
      (err) => console.error(`[property-manager] ${run.agentId}: memory was not saved: ${err instanceof Error ? err.message : String(err)}`),
    );
    const before = saving.get(run.folder);
    const both = before ? Promise.all([before, save]).then(() => undefined) : save;
    saving.set(run.folder, both);
    await save;
    if (run.dir) rmSync(run.dir, { recursive: true, force: true });
    if (saving.get(run.folder) === both) saving.delete(run.folder);
  };
  const dirOf = (agentId: string, ctx: Pick<RunContext, 'runId' | 'memoryPrefix' | 'sideBySide'>) =>
    ctx.memoryPrefix || ctx.sideBySide ? join(opts.ephemeralRoot, '.runs', ctx.runId) : join(opts.ephemeralRoot, agentId);

  return {
    running(id) {
      return of(id).some(([, r]) => r.child);
    },
    async start(agent, secrets, ctx) {
      if (!ctx.sideBySide && of(agent.id).some(([, r]) => r.child)) return {};
      const dest = dirOf(agent.id, ctx);
      const folder = ctx.memoryPrefix ?? agent.memoryPrefix ?? '';
      mkdirSync(dest, { recursive: true });
      await saving.get(folder);
      if (!ctx.sideBySide) for (const [id] of of(agent.id)) runs.delete(id);
      const local: Local = { agentId: agent.id, folder, ...(ctx.memoryPrefix || ctx.sideBySide ? { dir: dest } : {}) };
      if (folder && ctx.runEnv.FACTORY_MEMORY !== 'false') {
        try {
          local.mind = await openMind(opts.store, folder, dest, { runId: ctx.runId });
        } catch (err) {
          if (local.dir) rmSync(local.dir, { recursive: true, force: true });
          throw new Error(`mind_unavailable: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      runs.set(ctx.runId, local);
      const spec = opts.workerCommand?.(agent);
      if (!spec) return ctx.sideBySide ? { handle: (local.handle = `local:${ctx.runId}`) } : {};
      const child = spawn(spec.cmd, spec.args, {
        cwd: agent.dir,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: process.env.HOME ?? '',
          ...secrets,
          ...ctx.runEnv,
          ...gatekeeperEgressEnv(ctx.runEnv),
          MEMORY_DIR: dest,
          AGENT_ID: agent.id,
        },
        stdio: 'inherit',
      });
      local.child = child;
      local.handle = `pid:${child.pid}`;
      child.on('exit', (code) => {
        local.child = undefined;
        void pushBack(ctx.runId).then(() => {
          opts.onExit?.(agent, code, ctx);
        });
      });
      return { handle: local.handle };
    },
    async deliver(agent, payload) {
      const dest = join(opts.ephemeralRoot, agent.id);
      mkdirSync(dest, { recursive: true });
      appendFileSync(join(dest, 'inbox.jsonl'), `${JSON.stringify(payload)}\n`);
    },
    async stop(agent, handle) {
      const mine = of(agent.id).filter(([, r]) => !handle || r.handle === handle || (!r.handle && !r.child));
      let stopped: number | null = null;
      for (const [id, r] of mine) {
        if (!r.child) {
          await pushBack(id);
          continue;
        }
        const child = r.child;
        r.child = undefined; // no longer running, as far as anyone asking is concerned; its exit still saves
        child.kill('SIGTERM');
        stopped = 0;
      }
      return stopped;
    },
  };
}

export type NoopStart = { agentId: string; secrets: Record<string, string>; runEnv: Record<string, string> };

export function noopRuntime(): Runtime & { started: NoopStart[] } {
  const live = new Map<string, string>();
  const started: NoopStart[] = [];
  return {
    started,
    running: (id) => [...live.values()].includes(id),
    async start(agent, secrets, ctx) {
      live.set(`noop:${ctx.runId}`, agent.id);
      started.push({ agentId: agent.id, secrets, runEnv: ctx.runEnv });
      return { handle: `noop:${ctx.runId}` };
    },
    async stop(agent, handle) {
      for (const [h, id] of live) if (id === agent.id && (!handle || h === handle)) live.delete(h);
      return 0;
    },
    async deliver() {},
  };
}

/** A pinned agent source: a git repository at one exact commit (L3/L4). Never a branch or "latest". */
export type SourceRef = { repo: string; commit: string };

/** A skill to build into an agent's image (SK4): an approved version at its pinned commit or package hash (A14). */
export type BuildSkill = {
  id: string;
  version: string;
  repo?: string;
  path?: string;
  commit?: string;
  packageHash?: string;
};

/** Where the image holds the adopted skills and the manifest that lists them (SK4); named in the agent's launch environment. */
export const SKILLS_DIR = '/opt/factory/skills';
export const SKILLS_MANIFEST_PATH = '/opt/factory/skills.json';
export const SKILLS_MANIFEST_ENV = 'FACTORY_SKILLS_MANIFEST';

/** Hash of the skill pins an image contains: order-independent, and not of the configuration (a policy change rebuilds nothing). */
export function skillsHash(skills: ReadonlyArray<Pick<BuildSkill, 'id' | 'version'> & Partial<Pick<BuildSkill, 'commit' | 'packageHash'>>>): string {
  const pins = skills
    .map((s) => ({
      id: s.id,
      version: s.version,
      ...(s.packageHash ? { packageHash: s.packageHash } : {}),
      ...(s.commit !== undefined && !s.packageHash ? { commit: s.commit } : {}),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return createHash('sha256').update(canonicalJson(pins)).digest('hex');
}

/**
 * The immutable image tag for one admitted build (L4): `<agentId>-<commit[:12]>` for an agent with no skills, exactly as
 * before skills existed, and `<agentId>-<commit[:12]>-<skillsHash[:12]>` for one that has them (SK4), so the same source
 * with different skills is a different image and a policy or owner change is not.
 */
export function imageTagFor(
  agentId: string,
  commit: string,
  skills: ReadonlyArray<Pick<BuildSkill, 'id' | 'version'> & Partial<Pick<BuildSkill, 'commit' | 'packageHash'>>> = [],
): string {
  const base = `${agentId}-${commit.slice(0, 12)}`;
  return skills.length ? `${base}-${skillsHash(skills).slice(0, 12)}` : base;
}

/**
 * Why an admission build refused a commit. `no_tests`: the repository has no tests for its language.
 * `tests_failed`: the agent's own tests (or their dependency install) failed. `source_unavailable`: the
 * repository or commit could not be fetched. `build_failed` / `push_failed`: the image did not build or push.
 * `not_supported`: this provider cannot run tests inside its build yet, so it admits nothing.
 */
export type AdmissionRefusal = 'no_tests' | 'tests_failed' | 'source_unavailable' | 'hardcoded_secret' | 'archetype_required' | 'build_failed' | 'push_failed' | 'not_supported';

export class AdmissionRefusedError extends Error {
  constructor(
    readonly reason: AdmissionRefusal,
    message: string,
    readonly phase?: string,
  ) {
    super(message);
    this.name = 'AdmissionRefusedError';
  }
}

export type PurgeComputeResult = {
  deletedRoles: string[];
  deregisteredTaskDefinitions: string[];
  deletedImageTags: string[];
};

/** One container log line. `ts` is ISO-8601. `message` is the line as the provider returned it, before redaction. */
export type RunLogLine = { ts: string; message: string };

/** A page of container logs, oldest first. `nextCursor` is set only when another page remains. */
export type RunLogPage = { lines: RunLogLine[]; nextCursor?: string };

/** GAP-320: cloud log read failed. The message is a fixed code so an ARN never leaves this process. */
export class RunLogsUnavailableError extends Error {
  constructor() {
    super('logs_unavailable');
    this.name = 'RunLogsUnavailableError';
  }
}

/** KPF F3 (#604): build status/progress update emitted while an image build runs. */
export type BuildProgress = {
  buildId: string;
  startedAt: string;
  endedAt?: string;
  status: string;
  phase?: string;
};

export type BuildOptions = {
  onBuild?: (build: BuildProgress) => void;
};

/** KPF F3 (#604): live image build status and tail log lines (before secret redaction). */
export type BuildDetail = {
  buildId: string;
  status: string;
  phase?: string;
  startedAt?: string;
  endedAt?: string;
  lines: RunLogLine[];
};

/** KPF F3 (#604): cloud build status or log read failed. Fixed code so an ARN never leaves this process. */
export class BuildStatusUnavailableError extends Error {
  constructor() {
    super('builds_unavailable');
    this.name = 'BuildStatusUnavailableError';
  }
}

/** KPF F6 (#607): provider-neutral status of an agent's cloud IAM identity. */
export type AgentIdentityStatus = {
  identity: string;
  exists: boolean;
  boundaryAttached: boolean;
  expectedPolicyMatches: boolean;
  directModelPolicies?: string[];
  detail?: string;
};

/** KPF F6 (#607): cloud identity inspection failed. Fixed code so an ARN never leaves this process. */
export class IdentityStatusUnavailableError extends Error {
  constructor() {
    super('identity_unavailable');
    this.name = 'IdentityStatusUnavailableError';
  }
}

/** The runtime image skills are layered on. `workspace` (RT10): it is the one with a workspace, built from the same commit, so its tag differs. */
export type RuntimeBase = { image: string; commit: string; workspace?: boolean };

/** What the Landlord says about the compute it registers. */
export type ComputeOptions = { workspace?: boolean };

/**
 * Provider-specific infrastructure provisioning for the /deploy lifecycle.
 * The kernel dispatches through this interface; implementations live in
 * provider-specific deploy repos (submind-aws, submind-gcp) or in
 * landing-zone reference code.
 */
export type DeployProvider = {
  /** How many agents a runtime rollout may deploy at once here (#336); one when not given. */
  rolloutsAtOnce?: number;
  /**
   * Admission build (L3): check out exactly `source.commit`, refuse a repository without tests, run the agent's
   * own tests, build the image, and push it tagged `imageTagFor(agentId, commit, skills)`, never a mutable tag (L4).
   * `skills` are the agent's adopted skills (SK4): each is fetched at its pinned commit, checked, and placed in the image
   * with a manifest; the agent's own Dockerfile is never changed. A provider that cannot do this must refuse, not ignore them.
   * Returns the image URI. Throws AdmissionRefusedError with the reason when the commit is refused.
   */
  buildImage(agentId: string, source: SourceRef, skills?: BuildSkill[], opts?: BuildOptions): Promise<string>;
  /**
   * The image of an agent created from a configuration that adopted skills (CF6, SK4): the pinned shared runtime image
   * (`base`: its image and the commit it was built from) with the skills and their manifest layered on top, tagged
   * `imageTagFor(agentId, base.commit, skills)`. There is no agent source to check out or test. Optional: a provider
   * without it cannot run such an agent, and the factory refuses to deploy one rather than deploy it without its skills.
   * Throws AdmissionRefusedError with the reason when a skill is refused. Returns the image URI.
   */
  buildSkillsImage?(agentId: string, base: RuntimeBase, skills: BuildSkill[], opts?: BuildOptions): Promise<string>;
  /** Provision IAM / roles / service accounts for the agent. GAP-263: it reaches only `memoryPrefix`, which it must own. */
  provisionIdentity(agentId: string, secrets: string[], opts?: { memoryPrefix?: string }): Promise<{ identity: string; executionIdentity?: string }>;
  /** KPF F6 (#607): optional cloud identity inspection. Absent means 501. Throws IdentityStatusUnavailableError on provider failure. */
  readIdentity?(agentId: string, opts?: { memoryPrefix?: string }): Promise<AgentIdentityStatus>;
  /** GAP-263 start-up migration (identity-migration.ts). Optional: a provider without these has nothing to migrate. */
  reconcileIdentity?(
    agentId: string,
    opts: { memoryPrefix?: string; narrow?: boolean },
  ): Promise<{ outcome: 'updated' | 'no-role' | 'mismatch' | 'not-narrowed'; revoked: string[]; detail?: string }>;
  listIdentities?(): Promise<string[]>;
  retireIdentity?(agentId: string): Promise<{ revoked: string[] }>;
  /** `opts.workspace` (RT10): the image has a workspace, so the compute gets a workspace's size. */
  /** Register the agent's compute definition (ECS task def, Cloud Run job, etc.). */
  /** `memoryPrefix`: the agent's mind prefix; the runtime must hand it to the shim (MEMORY_STORE_URI + MEMORY_PREFIX). */
  /** `launchEnv`: non-secret environment the Landlord names at launch (SK4: where the skills manifest is). */
  registerCompute(agentId: string, imageUri: string, secrets: string[], identity: string, executionIdentity?: string, memoryPrefix?: string, launchEnv?: Record<string, string>, opts?: ComputeOptions): Promise<void>;
  /**
   * E1.4 (#295): the shared compute for one helper definition: no secrets and no mind-bucket access. Helper runs start on
   * it (AgentRecord.computeId). A provider without it cannot run helpers, and spawning is refused.
   */
  provisionHelperCompute?(computeId: string, imageUri: string): Promise<void>;
  /** TSK-341 (GAP-250): teardown cloud resources (IAM roles, ECS task definitions, ECR image tags) on agent purge. */
  purgeCompute?(agentId: string): Promise<PurgeComputeResult>;
  /** GAP-320: optional log read. Absent means 501. Throws RunLogsUnavailableError on a denied read. Lines are oldest first. */
  readRunLogs?(agentId: string, taskHandle: string, opts: { cursor?: string; limit: number }): Promise<RunLogPage>;
  /** KPF F3 (#604): optional image build status & tail log read. Absent means 501. Throws BuildStatusUnavailableError on provider failure. */
  readBuild?(agentId: string, buildId: string, opts?: { limit?: number }): Promise<BuildDetail>;
};
