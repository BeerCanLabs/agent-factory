import { CodeBuildClient, StartBuildCommand, BatchGetBuildsCommand, type Build } from '@aws-sdk/client-codebuild';
import { s3Handoff, type BuildHandoff } from '@beercanlabs/factory-property-manager/aws/handoff';
import { cleanFailure, manifestB64, parseSkillCheckResult, skillCheckEnv, stagedSkillChecker, type SkillChecker, type SkillCheckOutcome } from '@beercanlabs/factory-registrar';

const TERMINAL_FAILURES = new Set(['FAILED', 'FAULT', 'TIMED_OUT', 'STOPPED']);

/**
 * SK1 skill checks (TSK-054, TSK-641) on CodeBuild (landing-zones/aws/codebuild.tf), in two builds. `factory-skill-checker`
 * fetches the skill and reads it with `SKILL_CHECK_SCRIPT`; it may hold the source token and runs none of the skill.
 * `factory-skill-tester` runs its tests and dry run with `SKILL_TEST_SCRIPT` and holds no credential. The control plane
 * polls both (BatchGetBuilds) in the background; no API request polls.
 */
export function codeBuildSkillChecker(
  opts: { client?: Pick<CodeBuildClient, 'send'>; handoff?: BuildHandoff; pollMs?: number; projectName?: string; testProjectName?: string } = {},
): SkillChecker {
  const client = opts.client ?? new CodeBuildClient({ region: process.env.AWS_REGION || 'us-east-1' });
  const projects = {
    read: opts.projectName ?? process.env.FACTORY_SKILL_CHECKER_PROJECT ?? 'factory-skill-checker',
    test: opts.testProjectName ?? process.env.FACTORY_SKILL_TESTER_PROJECT ?? 'factory-skill-tester',
  };
  const startBuild = async (projectName: string, env: Record<string, string>) => {
    const res = await client.send(
      new StartBuildCommand({ projectName, environmentVariablesOverride: Object.entries(env).map(([name, value]) => ({ name, value, type: 'PLAINTEXT' })) }),
    );
    if (!res.build?.id) throw new Error('CodeBuild did not return a build id');
    return res.build.id;
  };
  return stagedSkillChecker({
    name: 'codebuild',
    supportsPackages: true,
    handoff: () => opts.handoff ?? s3Handoff(),
    startRead: (req, folder) =>
      startBuild(projects.read, {
        ...skillCheckEnv(req),
        HANDOFF: folder,
        ...(process.env.FACTORY_SKILL_PACKAGES_URI ? { PACKAGE_STORE_URI: process.env.FACTORY_SKILL_PACKAGES_URI } : {}),
      }),
    startTest: (manifest, sourceUrl) => startBuild(projects.test, { SOURCE_URL: sourceUrl, SKILL_MANIFEST_B64: manifestB64(manifest) }),
    async outcome(stage, buildId) {
      let errors = 0;
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, opts.pollMs ?? 10_000));
        let res;
        try {
          res = await client.send(new BatchGetBuildsCommand({ ids: [buildId] }));
          errors = 0;
        } catch (err) {
          if (++errors >= 30) throw err;
          continue;
        }
        const build = res.builds?.[0];
        if (!build) return { passed: false, failures: [`checks: build ${buildId} not found in CodeBuild; re-run the checks`] };
        if (build.buildStatus === 'SUCCEEDED' || (build.buildStatus && TERMINAL_FAILURES.has(build.buildStatus))) {
          return skillCheckOutcome(build, stage === 'read' ? 'SKILL_CHECK_RESULT' : 'SKILL_TEST_RESULT');
        }
      }
    },
  });
}

/** A finished skill-check build: its exported result, or why the run ended without one. */
export function skillCheckOutcome(build: Build, variable = 'SKILL_CHECK_RESULT'): SkillCheckOutcome {
  const exported = build.exportedEnvironmentVariables?.find((v) => v.name === variable)?.value;
  if (build.buildStatus === 'SUCCEEDED' && exported) return parseSkillCheckResult(exported);
  const failed = build.phases?.find((p) => p.phaseStatus && p.phaseStatus !== 'SUCCEEDED' && p.phaseType !== 'COMPLETED');
  const message = failed?.contexts?.map((c) => c.message).filter(Boolean).join('; ') || '';
  const detail = message ? `: ${message}` : '';
  return { passed: false, failures: [cleanFailure(`checks: the check run ended ${build.buildStatus ?? 'UNKNOWN'} in ${failed?.phaseType ?? 'an unknown phase'} without a result${detail}`)] };
}
