import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { gatekeeperEgressEnv, pullMind, pushMind, type MindStore } from '@beercanlabs/factory-hydrate';
import { canonicalJson, type AgentRecord } from '@beercanlabs/factory-registrar';

/** `runEnv` is non-secret run metadata (FACTORY_RUN_ID, FACTORY_URL, ...) plus the short-lived run token. */
export type RunContext = {
  runId: string;
  runEnv: Record<string, string>;
  /** True once the run no longer wants its compute (cancelled, reset, or the agent paused or isolated). A runtime that waits
   * between attempts checks it so a long start cannot outlive the decision to stop. */
  abandoned?: () => boolean;
};

export type TaskStatus =
  | { state: 'running' }
  | { state: 'stopped'; exitCode: number | null; reason?: string }
  | { state: 'unknown' };

export type Runtime = {
  /** Start compute for one run. `secrets` are the bound values of the cartridge's declared names. */
  start(agent: AgentRecord, secrets: Record<string, string>, ctx: RunContext): Promise<{ handle?: string }>;
  stop(agent: AgentRecord, handle?: string): Promise<number | null>;
  running(id: string): boolean;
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
  const procs = new Map<string, ChildProcess>();

  return {
    running(id) {
      return procs.has(id);
    },
    async start(agent, secrets, ctx) {
      if (procs.has(agent.id)) return {};
      const dest = join(opts.ephemeralRoot, agent.id);
      mkdirSync(dest, { recursive: true });
      if (agent.memoryPrefix) pullMind(opts.store, agent.memoryPrefix, dest);
      const spec = opts.workerCommand?.(agent);
      if (!spec) return {};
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
      procs.set(agent.id, child);
      child.on('exit', (code) => {
        procs.delete(agent.id);
        if (agent.memoryPrefix) pushMind(opts.store, agent.memoryPrefix, dest);
        opts.onExit?.(agent, code, ctx);
      });
      return { handle: `pid:${child.pid}` };
    },
    async deliver(agent, payload) {
      const dest = join(opts.ephemeralRoot, agent.id);
      mkdirSync(dest, { recursive: true });
      appendFileSync(join(dest, 'inbox.jsonl'), `${JSON.stringify(payload)}\n`);
    },
    async stop(agent) {
      const dest = join(opts.ephemeralRoot, agent.id);
      const child = procs.get(agent.id);
      if (!child) {
        if (agent.memoryPrefix) pushMind(opts.store, agent.memoryPrefix, dest);
        return null;
      }
      procs.delete(agent.id);
      child.kill('SIGTERM');
      return 0;
    },
  };
}

export type NoopStart = { agentId: string; secrets: Record<string, string>; runEnv: Record<string, string> };

export function noopRuntime(): Runtime & { started: NoopStart[] } {
  const ids = new Set<string>();
  const started: NoopStart[] = [];
  return {
    started,
    running: (id) => ids.has(id),
    async start(agent, secrets, ctx) {
      ids.add(agent.id);
      started.push({ agentId: agent.id, secrets, runEnv: ctx.runEnv });
      return { handle: `noop:${ctx.runId}` };
    },
    async stop(agent) {
      ids.delete(agent.id);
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

/**
 * The cloud log read failed (denied, or it could not be completed). The message is a fixed code: a provider error
 * often names an ARN, and that text must not leave this process (GAP-320).
 */
export class RunLogsUnavailableError extends Error {
  constructor() {
    super('logs_unavailable');
    this.name = 'RunLogsUnavailableError';
  }
}

/**
 * Provider-specific infrastructure provisioning for the /deploy lifecycle.
 * The kernel dispatches through this interface; implementations live in
 * provider-specific deploy repos (submind-aws, submind-gcp) or in
 * landing-zone reference code.
 */
export type DeployProvider = {
  /**
   * Admission build (L3): check out exactly `source.commit`, refuse a repository without tests, run the agent's
   * own tests, build the image, and push it tagged `imageTagFor(agentId, commit, skills)`, never a mutable tag (L4).
   * `skills` are the agent's adopted skills (SK4): each is fetched at its pinned commit, checked, and placed in the image
   * with a manifest; the agent's own Dockerfile is never changed. A provider that cannot do this must refuse, not ignore them.
   * Returns the image URI. Throws AdmissionRefusedError with the reason when the commit is refused.
   */
  buildImage(agentId: string, source: SourceRef, skills?: BuildSkill[]): Promise<string>;
  /**
   * The image of an agent created from a configuration that adopted skills (CF6, SK4): the pinned shared runtime image
   * (`base`: its image and the commit it was built from) with the skills and their manifest layered on top, tagged
   * `imageTagFor(agentId, base.commit, skills)`. There is no agent source to check out or test. Optional: a provider
   * without it cannot run such an agent, and the factory refuses to deploy one rather than deploy it without its skills.
   * Throws AdmissionRefusedError with the reason when a skill is refused. Returns the image URI.
   */
  buildSkillsImage?(agentId: string, base: { image: string; commit: string }, skills: BuildSkill[]): Promise<string>;
  /** Provision IAM / roles / service accounts for the agent. GAP-263: it reaches only `memoryPrefix`, which it must own. */
  provisionIdentity(agentId: string, secrets: string[], opts?: { memoryPrefix?: string }): Promise<{ identity: string; executionIdentity?: string }>;
  /** GAP-263 start-up migration (identity-migration.ts). Optional: a provider without these has nothing to migrate. */
  reconcileIdentity?(
    agentId: string,
    opts: { memoryPrefix?: string; narrow?: boolean },
  ): Promise<{ outcome: 'updated' | 'no-role' | 'mismatch' | 'not-narrowed'; revoked: string[]; detail?: string }>;
  listIdentities?(): Promise<string[]>;
  retireIdentity?(agentId: string): Promise<{ revoked: string[] }>;
  /** Register the agent's compute definition (ECS task def, Cloud Run job, etc.). */
  /** `memoryPrefix`: the agent's mind prefix; the runtime must hand it to the shim (MEMORY_STORE_URI + MEMORY_PREFIX). */
  /** `launchEnv`: non-secret environment the Landlord names at launch (SK4: where the skills manifest is). */
  registerCompute(agentId: string, imageUri: string, secrets: string[], identity: string, executionIdentity?: string, memoryPrefix?: string, launchEnv?: Record<string, string>): Promise<void>;
  /**
   * E1.4 (#295): the shared compute for one helper definition: no secrets and no mind-bucket access. Helper runs start on
   * it (AgentRecord.computeId). A provider without it cannot run helpers, and spawning is refused.
   */
  provisionHelperCompute?(computeId: string, imageUri: string): Promise<void>;
  /** TSK-341 (GAP-250): teardown cloud resources (IAM roles, ECS task definitions, ECR image tags) on agent purge. */
  purgeCompute?(agentId: string): Promise<PurgeComputeResult>;
  /**
   * Read one run's container logs (GAP-320, #587). Optional: a provider without it cannot serve logs, and the control
   * plane answers 501 `logs_unsupported`. `taskHandle` is the handle `Runtime.start` stored on the run. Lines are
   * oldest first. Throws {@link RunLogsUnavailableError} when the cloud read is denied or cannot be completed.
   */
  readRunLogs?(agentId: string, taskHandle: string, opts: { cursor?: string; limit: number }): Promise<RunLogPage>;
};
