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
  type RuntimeBase,
} from '../runtime.js';
import { ecrTagDigest, type EcrSend } from './image-digest.js';
import { s3Handoff, type BuildHandoff } from './handoff.js';

const TERMINAL_FAILURES = new Set(['FAILED', 'FAULT', 'TIMED_OUT', 'STOPPED']);

/** Exit codes the build stages (landing-zones/aws/codebuild.tf) use to say why they refused a commit. Keep the two in step. */
const EXIT_REASONS: Record<number, AdmissionRefusal> = {
  3: 'no_tests',
  4: 'tests_failed',
  5: 'source_unavailable',
  6: 'hardcoded_secret',
  7: 'archetype_required',
  8: 'build_failed',
  9: 'build_failed',
  10: 'push_failed',
};

/** What to tell an owner, for the codes whose reason alone would not say what to do. */
export const EXIT_MESSAGES: Record<number, string> = {
  8: 'the image runs as root; end the Dockerfile with a USER line that names another user (BR1)',
};

/** What a failure with no reason of its own means, by stage (§6.8 L3) and the phase it happened in. */
export type BuildStage = 'fetch' | 'test' | 'publish' | 'skills';
const PHASE_REASONS: Record<BuildStage, Record<string, AdmissionRefusal>> = {
  fetch: { INSTALL: 'source_unavailable', PRE_BUILD: 'source_unavailable', BUILD: 'source_unavailable' },
  test: { INSTALL: 'source_unavailable', PRE_BUILD: 'build_failed', BUILD: 'tests_failed' },
  publish: { POST_BUILD: 'push_failed' },
  skills: { INSTALL: 'source_unavailable', PRE_BUILD: 'build_failed', POST_BUILD: 'push_failed' },
};

/** Maps a failed CodeBuild build to the admission refusal reason and the failed phase. */
export function admissionFailure(build: Build, stage: BuildStage = 'test'): AdmissionRefusedError {
  const failed = build.phases?.find((p) => p.phaseStatus && p.phaseStatus !== 'SUCCEEDED' && p.phaseType !== 'COMPLETED');
  const phase = failed?.phaseType;
  const message = failed?.contexts?.map((c) => c.message).filter(Boolean).join('; ') || '';
  const exit = Number(message.match(/exit status (\d+)/)?.[1]);
  const reason: AdmissionRefusal = EXIT_REASONS[exit] ?? (phase ? PHASE_REASONS[stage][phase] : undefined) ?? 'build_failed';
  const detail = EXIT_MESSAGES[exit] ? `: ${EXIT_MESSAGES[exit]}` : message ? `: ${message}` : '';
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

/** The projects of the three admission stages. */
const stageProject = {
  fetch: () => process.env.FACTORY_AGENT_FETCHER_PROJECT ?? 'factory-agent-fetcher',
  test: () => process.env.FACTORY_AGENT_BUILDER_PROJECT ?? 'factory-agent-builder',
  publish: () => process.env.FACTORY_AGENT_PUBLISHER_PROJECT ?? 'factory-agent-publisher',
};

/**
 * Admission of one pinned commit (§6.8 L3), as three builds that run in turn and stop at the first refusal:
 *
 * 1. fetch: clones the repo at GIT_COMMIT, reads it (credentials, archetype, tests present) and stores it. With
 *    `opts.skills` (SK4) it also fetches each adopted skill at its approved package. It may hold the source token, and
 *    runs none of what it fetched.
 * 2. test: builds the image and runs the agent's tests. This is the only stage that runs submitted code, so it is given a
 *    link to its own source and one that stores its image once, and nothing else.
 * 3. publish: adds the skills and the labels to the stored image without running it, and pushes
 *    `<ecr>:<agentId>-<commit[:12]>`, plus a hash of the pins with skills (`imageTagFor`).
 *
 * Returns the image by digest (L4).
 */
export async function buildAgentImage(
  agentId: string,
  source: SourceRef,
  opts: { client?: Pick<CodeBuildClient, 'send'>; ecr?: EcrSend; handoff?: BuildHandoff; pollMs?: number; skills?: readonly BuildSkill[]; onBuild?: (build: BuildProgress) => void } = {},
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
  return publishedOnce(ecrRepoUri, tag, opts.ecr, async () => {
    const handoff = opts.handoff ?? s3Handoff();
    const folder = handoff.folder('agents');
    // Only set when there are skills: the projects define no SKILLS of their own, and an empty override may be refused.
    const env = { AGENT_ID: agentId, REPO_URL: source.repo, GIT_COMMIT: source.commit, IMAGE_TAG: tag, HANDOFF: folder, ...(skillsValue ? { SKILLS: skillsValue } : {}) };
    const run = (stage: 'fetch' | 'test' | 'publish', vars: Record<string, string>) => runBuild(client, stageProject[stage](), stage, vars, opts.pollMs, opts.onBuild);
    await run('fetch', env);
    await run('test', {
      AGENT_ID: agentId,
      SOURCE_URL: await handoff.readUrl(`${folder}/source.tar.gz`),
      IMAGE_UPLOAD_URL: await handoff.writeOnceUrl(`${folder}/image.tar.gz`),
    });
    await run('publish', env);
  });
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
  stage: BuildStage,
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
    if (build.buildStatus && TERMINAL_FAILURES.has(build.buildStatus)) throw admissionFailure(build, stage);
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
  base: RuntimeBase,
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
  const tag = `${imageTagFor(agentId, base.commit, skills)}${base.workspace ? '-workspace' : ''}`;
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
    runBuild(client, opts.projectName ?? process.env.FACTORY_SKILLS_BUILDER_PROJECT ?? 'factory-skills-builder', 'skills', env, opts.pollMs, opts.onBuild));
}

type LogsSend = { send(command: GetLogEventsCommand): Promise<{ events?: Array<{ timestamp?: number; message?: string }> }> };

function awsErrorName(err: unknown): string {
  return err && typeof err === 'object' && 'name' in err ? String((err as { name: unknown }).name) : '';
}

function defaultLogGroupForBuild(build: Build, buildId: string): string | undefined {
  const proj = build.projectName ?? (buildId.includes(':') ? buildId.split(':')[0] : undefined);
  const allowed = new Set([
    ...Object.values(stageProject).map((name) => name()),
    process.env.FACTORY_SKILLS_BUILDER_PROJECT ?? 'factory-skills-builder',
    'factory-agent-fetcher',
    'factory-agent-builder',
    'factory-agent-publisher',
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
