import { CodeBuildClient, StartBuildCommand, BatchGetBuildsCommand, type Build } from '@aws-sdk/client-codebuild';
import { CloudWatchLogsClient, GetLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import {
  AdmissionRefusedError,
  BuildStatusUnavailableError,
  imageTagFor,
  type AdmissionRefusal,
  type BuildDetail,
  type BuildProgress,
  type BuildSkill,
  type SourceRef,
} from '../runtime.js';
import { ecrTagDigest, type EcrSend } from './image-digest.js';

const TERMINAL_FAILURES = new Set(['FAILED', 'FAULT', 'TIMED_OUT', 'STOPPED']);

/**
 * Exit codes the `factory-agent-builder` buildspec (landing-zones/aws/codebuild.tf) uses to say why it refused
 * a commit. Keep the two in step.
 */
const EXIT_REASONS: Record<number, AdmissionRefusal> = {
  3: 'no_tests',
  4: 'tests_failed',
  5: 'source_unavailable',
  6: 'hardcoded_secret',
  7: 'archetype_required',
};

const PHASE_REASONS: Record<string, AdmissionRefusal> = {
  INSTALL: 'source_unavailable',
  PRE_BUILD: 'tests_failed',
  BUILD: 'build_failed',
  POST_BUILD: 'push_failed',
};

/** Maps a failed CodeBuild build to the admission refusal reason and the failed phase. */
export function admissionFailure(build: Build): AdmissionRefusedError {
  const failed = build.phases?.find((p) => p.phaseStatus && p.phaseStatus !== 'SUCCEEDED' && p.phaseType !== 'COMPLETED');
  const phase = failed?.phaseType;
  const message = failed?.contexts?.map((c) => c.message).filter(Boolean).join('; ') || '';
  const exit = Number(message.match(/exit status (\d+)/)?.[1]);
  const reason: AdmissionRefusal = EXIT_REASONS[exit] ?? (phase ? PHASE_REASONS[phase] : undefined) ?? 'build_failed';
  const detail = message ? `: ${message}` : '';
  return new AdmissionRefusedError(reason, `CodeBuild ${build.buildStatus} in ${phase ?? 'unknown phase'}${detail}`, phase);
}

/** CodeBuild limits an environment variable's value; a build with this many skills is refused rather than truncated. */
export const MAX_SKILLS_ENV_CHARS = 3500;

/**
 * The `SKILLS` value the buildspec reads (SK4): the pins to fetch, as JSON. Only what the build needs: never a manifest
 * body, a requirement or a credential.
 */
export function skillsEnv(skills: readonly BuildSkill[]): string {
  return JSON.stringify(
    [...skills]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((s) => ({
        id: s.id,
        version: s.version,
        ...(s.packageHash
          ? { packageHash: s.packageHash }
          : { repo: s.repo, path: s.path, commit: s.commit }),
      })),
  );
}

/**
 * L4: a tag is written once. When the registry already has it, that image is the build of this source and these skills,
 * so no build runs. The digest always comes from the registry, never from the build.
 */
async function publishedOnce(repositoryUri: string, tag: string, ecr: EcrSend | undefined, build: () => Promise<void>): Promise<string> {
  const existing = await ecrTagDigest(repositoryUri, tag, { ecr });
  if (existing) return `${repositoryUri}@${existing}`;
  await build();
  const digest = await ecrTagDigest(repositoryUri, tag, { ecr });
  if (!digest) throw new AdmissionRefusedError('push_failed', `the build ended but ${tag} is not in the registry`);
  return `${repositoryUri}@${digest}`;
}

/**
 * Admission build for one pinned commit: the buildspec clones the repo, checks out GIT_COMMIT, refuses a repo
 * without tests, runs them, builds, and pushes `<ecr>:<agentId>-<commit[:12]>`. Polls until the build
 * ends, and returns the image by digest (L4).
 *
 * With `opts.skills` (SK4) the buildspec also fetches each adopted skill at its pinned commit, checks it, and adds one
 * layer holding the skills and their manifest on top of the agent's own image; the tag then carries a hash of the pins
 * (`imageTagFor`). The agent's Dockerfile is not read for them.
 */
export async function buildAgentImage(
  agentId: string,
  source: SourceRef,
  opts: { client?: Pick<CodeBuildClient, 'send'>; ecr?: EcrSend; pollMs?: number; projectName?: string; skills?: readonly BuildSkill[]; onBuild?: (build: BuildProgress) => void } = {},
): Promise<string> {
  const ecrRepoUri = process.env.FACTORY_ECR_REPO_URI;
  if (!ecrRepoUri) throw new Error('FACTORY_ECR_REPO_URI environment variable is required');
  const client = opts.client ?? new CodeBuildClient({ region: process.env.AWS_REGION || 'us-east-1' });
  const skills = opts.skills ?? [];
  const tag = imageTagFor(agentId, source.commit, skills);
  const skillsValue = skills.length ? skillsEnv(skills) : '';
  if (skillsValue.length > MAX_SKILLS_ENV_CHARS) {
    throw new AdmissionRefusedError('build_failed', `${skills.length} skills do not fit the build's environment (${skillsValue.length} > ${MAX_SKILLS_ENV_CHARS} characters)`);
  }
  // Only set when there are skills: the project defines no SKILLS of its own, and an empty override may be refused.
  const env = { AGENT_ID: agentId, REPO_URL: source.repo, GIT_COMMIT: source.commit, IMAGE_TAG: tag, ...(skillsValue ? { SKILLS: skillsValue } : {}) };

  return publishedOnce(ecrRepoUri, tag, opts.ecr, () =>
    runBuild(client, opts.projectName ?? process.env.FACTORY_AGENT_BUILDER_PROJECT ?? 'factory-agent-builder', env, opts.pollMs, opts.onBuild));
}

function buildPhaseOf(build: Build): string | undefined {
  const failed = build.phases?.find(
    (p) => p.phaseStatus && p.phaseStatus !== 'SUCCEEDED' && p.phaseStatus !== 'IN_PROGRESS' && p.phaseType !== 'COMPLETED',
  );
  return failed?.phaseType ?? build.currentPhase;
}

function toIso(date: Date | undefined): string | undefined {
  return date ? new Date(date).toISOString() : undefined;
}

/** Starts one CodeBuild build with these variables and polls until it ends: returns on success, throws the admission failure otherwise. */
async function runBuild(
  client: Pick<CodeBuildClient, 'send'>,
  projectName: string,
  env: Record<string, string>,
  pollMs = 5000,
  onBuild?: (build: BuildProgress) => void,
): Promise<void> {
  const startRes = await client.send(
    new StartBuildCommand({
      projectName,
      environmentVariablesOverride: Object.entries(env).map(([name, value]) => ({ name, value, type: 'PLAINTEXT' })),
    }),
  );
  const buildId = startRes.build?.id;
  if (!buildId) throw new Error('Failed to start CodeBuild: build ID not returned');

  const startedAt = toIso(startRes.build?.startTime) ?? new Date().toISOString();
  let lastStatus = startRes.build?.buildStatus ?? 'IN_PROGRESS';
  let lastPhase = startRes.build?.currentPhase;
  onBuild?.({ buildId, startedAt, status: lastStatus, ...(lastPhase ? { phase: lastPhase } : {}) });

  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    const batchRes = await client.send(new BatchGetBuildsCommand({ ids: [buildId] }));
    const build = batchRes.builds?.[0];
    if (!build) throw new Error(`Build ${buildId} not found in CodeBuild`);
    const status = build.buildStatus ?? 'IN_PROGRESS';
    const phase = buildPhaseOf(build);
    const terminal = status === 'SUCCEEDED' || TERMINAL_FAILURES.has(status);
    const endedAt = terminal ? (toIso(build.endTime) ?? new Date().toISOString()) : undefined;
    if (status !== lastStatus || phase !== lastPhase || endedAt) {
      lastStatus = status;
      lastPhase = phase;
      onBuild?.({
        buildId,
        startedAt: toIso(build.startTime) ?? startedAt,
        ...(endedAt ? { endedAt } : {}),
        status,
        ...(phase ? { phase } : {}),
      });
    }
    if (build.buildStatus === 'SUCCEEDED') return;
    if (build.buildStatus && TERMINAL_FAILURES.has(build.buildStatus)) throw admissionFailure(build);
  }
}

/**
 * The image of an agent created from a configuration that has adopted skills (CF6, SK4, TSK-272): the pinned shared
 * runtime image (`base`, built from `base.commit`) plus one layer holding the skills and their manifest, built by the
 * `factory-skills-builder` project (landing-zones/aws/codebuild.tf). There is no agent source to clone or test. The tag
 * is `<agentId>-<runtime commit[:12]>-<skills hash[:12]>` (`imageTagFor`), so a new runtime or other skills is another
 * image, and the same pins are the same bytes; the build refuses a base that is not in the runtime's registry.
 */
export async function buildSkillsImage(
  agentId: string,
  base: { image: string; commit: string },
  skills: readonly BuildSkill[],
  opts: { client?: Pick<CodeBuildClient, 'send'>; ecr?: EcrSend; pollMs?: number; projectName?: string; packageStoreUri?: string; onBuild?: (build: BuildProgress) => void } = {},
): Promise<string> {
  const ecrRepoUri = process.env.FACTORY_ECR_REPO_URI;
  if (!ecrRepoUri) throw new Error('FACTORY_ECR_REPO_URI environment variable is required');
  if (skills.length === 0) throw new Error('buildSkillsImage needs at least one skill; an agent without skills runs the runtime image itself');
  const skillsValue = skillsEnv(skills);
  if (skillsValue.length > MAX_SKILLS_ENV_CHARS) {
    throw new AdmissionRefusedError('build_failed', `${skills.length} skills do not fit the build's environment (${skillsValue.length} > ${MAX_SKILLS_ENV_CHARS} characters)`);
  }
  const client = opts.client ?? new CodeBuildClient({ region: process.env.AWS_REGION || 'us-east-1' });
  const tag = imageTagFor(agentId, base.commit, skills);
  const packageStoreUri = opts.packageStoreUri ?? process.env.FACTORY_SKILL_PACKAGES_URI;
  const env: Record<string, string> = {
    AGENT_ID: agentId,
    BASE_IMAGE: base.image,
    RUNTIME_COMMIT: base.commit,
    IMAGE_TAG: tag,
    SKILLS: skillsValue,
    ...(packageStoreUri ? { PACKAGE_STORE_URI: packageStoreUri } : {}),
  };
  return publishedOnce(ecrRepoUri, tag, opts.ecr, () =>
    runBuild(client, opts.projectName ?? process.env.FACTORY_SKILLS_BUILDER_PROJECT ?? 'factory-skills-builder', env, opts.pollMs, opts.onBuild));
}

type LogsSend = { send(command: GetLogEventsCommand): Promise<{ events?: Array<{ timestamp?: number; message?: string }> }> };

function awsErrorName(err: unknown): string {
  return err && typeof err === 'object' && 'name' in err ? String((err as { name: unknown }).name) : '';
}

function defaultLogGroupForBuild(build: Build, buildId: string): string | undefined {
  const proj = build.projectName ?? (buildId.includes(':') ? buildId.split(':')[0] : undefined);
  const allowed = new Set([
    process.env.FACTORY_AGENT_BUILDER_PROJECT ?? 'factory-agent-builder',
    process.env.FACTORY_SKILLS_BUILDER_PROJECT ?? 'factory-skills-builder',
    'factory-agent-builder',
    'factory-skills-builder',
  ]);
  return proj && allowed.has(proj) ? `/aws/codebuild/${proj}` : undefined;
}

/**
 * KPF F3 (#604): reads current status from CodeBuild and tails the last `limit` (default 200, max 1000) CloudWatch
 * log lines oldest-first. CloudWatch or CodeBuild errors throw `BuildStatusUnavailableError` (no ARNs exposed).
 */
export async function readAgentBuild(
  _agentId: string,
  buildId: string,
  opts: { limit?: number; codebuild?: Pick<CodeBuildClient, 'send'>; logs?: LogsSend } = {},
): Promise<BuildDetail> {
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? 200)), 1000);
  const region = process.env.AWS_REGION || 'us-east-1';
  const codebuild = opts.codebuild ?? new CodeBuildClient({ region });
  let build: Build | undefined;
  try {
    const batchRes = await codebuild.send(new BatchGetBuildsCommand({ ids: [buildId] }));
    build = batchRes.builds?.[0];
  } catch {
    throw new BuildStatusUnavailableError();
  }
  if (!build) {
    return { buildId, status: 'UNKNOWN', lines: [] };
  }
  const status = build.buildStatus ?? 'UNKNOWN';
  const phase = buildPhaseOf(build);
  const startedAt = toIso(build.startTime);
  const endedAt = toIso(build.endTime);

  const logGroupName = build.logs?.groupName ?? build.logs?.cloudWatchLogs?.groupName ?? defaultLogGroupForBuild(build, buildId);
  const logStreamName =
    build.logs?.streamName ??
    build.logs?.cloudWatchLogs?.streamName ??
    (buildId.includes(':') ? buildId.split(':').slice(1).join(':') : undefined);

  if (!logGroupName || !logStreamName) {
    return {
      buildId,
      status,
      ...(phase ? { phase } : {}),
      ...(startedAt ? { startedAt } : {}),
      ...(endedAt ? { endedAt } : {}),
      lines: [],
    };
  }

  const logsClient = opts.logs ?? new CloudWatchLogsClient({ region });
  let out: { events?: Array<{ timestamp?: number; message?: string }> };
  try {
    out = await logsClient.send(new GetLogEventsCommand({
      logGroupName,
      logStreamName,
      limit,
      startFromHead: false,
    }));
  } catch (err) {
    if (awsErrorName(err) === 'ResourceNotFoundException') {
      return {
        buildId,
        status,
        ...(phase ? { phase } : {}),
        ...(startedAt ? { startedAt } : {}),
        ...(endedAt ? { endedAt } : {}),
        lines: [],
      };
    }
    throw new BuildStatusUnavailableError();
  }

  const lines = (out.events ?? [])
    .map((event, index) => ({
      index,
      ts: new Date(event.timestamp ?? 0).toISOString(),
      message: typeof event.message === 'string' ? event.message : '',
    }))
    .sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.index - b.index))
    .slice(-limit)
    .map(({ ts, message }) => ({ ts, message }));

  return {
    buildId,
    status,
    ...(phase ? { phase } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(endedAt ? { endedAt } : {}),
    lines,
  };
}
