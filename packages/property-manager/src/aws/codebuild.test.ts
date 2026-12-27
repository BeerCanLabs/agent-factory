import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GetLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { buildSkillsImage, buildAgentImage, readAgentBuild, skillsEnv } from './codebuild.js';
import { AdmissionRefusedError, BuildStatusUnavailableError, type BuildProgress, type BuildSkill } from '../runtime.js';

/** Stand-in for the bucket between build stages. */
const handoff = { bucket: 'handoff', folder: () => 'agents/one', readUrl: async (k: string) => `https://read.example/${k}`, writeOnceUrl: async (k: string) => `https://write.example/${k}`, put: async () => undefined };

/** A registry without the tag until the build has run (L4: a published tag is never built again). */
const DIGEST = `sha256:${'d'.repeat(64)}`;
function newTag() {
  let asked = 0;
  return {
    send: async (): Promise<any> => {
      if (asked++ === 0) throw Object.assign(new Error('no such tag'), { name: 'ImageNotFoundException' });
      return { imageDetails: [{ imageDigest: DIGEST }] };
    },
  };
}

describe('aws/codebuild image builders (SK4, A14, TSK-276)', () => {
  const repoSkill: BuildSkill = {
    id: 'repo-skill',
    version: '1.0.0',
    repo: 'https://github.com/org/repo',
    path: 'skills/repo-skill',
    commit: 'a'.repeat(40),
  };

  const packagedSkill: BuildSkill = {
    id: 'pkg-skill',
    version: '2.0.0',
    repo: 'https://factory.internal/packages',
    path: '.',
    commit: '0'.repeat(40),
    packageHash: 'b'.repeat(64),
  };

  it('skillsEnv formats repo skills and packaged skills with packageHash', () => {
    const env = skillsEnv([repoSkill, packagedSkill]);
    assert.deepEqual(JSON.parse(env), [
      { id: 'pkg-skill', version: '2.0.0', packageHash: 'b'.repeat(64) },
      { id: 'repo-skill', version: '1.0.0', repo: 'https://github.com/org/repo', path: 'skills/repo-skill', commit: 'a'.repeat(40) },
    ]);
  });

  it('buildSkillsImage injects PACKAGE_STORE_URI from opts into CodeBuild environment', async () => {
    process.env.FACTORY_ECR_REPO_URI = '123456789012.dkr.ecr.us-east-1.amazonaws.com/agents';
    const sent: any[] = [];
    const client = {
      send: async (cmd: any) => {
        sent.push(cmd);
        if (cmd.constructor.name === 'StartBuildCommand') {
          return { build: { id: 'build:123' } };
        }
        if (cmd.constructor.name === 'BatchGetBuildsCommand') {
          return { builds: [{ id: 'build:123', buildStatus: 'SUCCEEDED' }] };
        }
        return {};
      },
    };

    const res = await buildSkillsImage(
      'agent-1',
      { image: 'base:tag', commit: 'c'.repeat(40) },
      [packagedSkill],
      {
        client,
        ecr: newTag(),
        pollMs: 1,
        packageStoreUri: 's3://factory-skill-packages-12345/packages',
      },
    );

    assert.equal(res, `123456789012.dkr.ecr.us-east-1.amazonaws.com/agents@${DIGEST}`);
    const startCmd = sent.find((c) => c.constructor.name === 'StartBuildCommand');
    assert.ok(startCmd);
    const envOverrides = startCmd.input.environmentVariablesOverride;
    const envMap = Object.fromEntries(envOverrides.map((e: any) => [e.name, e.value]));

    assert.equal(envMap.AGENT_ID, 'agent-1');
    assert.equal(envMap.BASE_IMAGE, 'base:tag');
    assert.equal(envMap.RUNTIME_COMMIT, 'c'.repeat(40));
    assert.equal(envMap.PACKAGE_STORE_URI, 's3://factory-skill-packages-12345/packages');
    assert.ok(envMap.SKILLS.includes('pkg-skill'));
  });

  it('buildSkillsImage injects PACKAGE_STORE_URI from process.env when omitted in opts', async () => {
    process.env.FACTORY_ECR_REPO_URI = '123456789012.dkr.ecr.us-east-1.amazonaws.com/agents';
    process.env.FACTORY_SKILL_PACKAGES_URI = 's3://env-skill-packages/packages';
    const sent: any[] = [];
    const client = {
      send: async (cmd: any) => {
        sent.push(cmd);
        if (cmd.constructor.name === 'StartBuildCommand') {
          return { build: { id: 'build:456' } };
        }
        if (cmd.constructor.name === 'BatchGetBuildsCommand') {
          return { builds: [{ id: 'build:456', buildStatus: 'SUCCEEDED' }] };
        }
        return {};
      },
    };

    try {
      await buildSkillsImage(
        'agent-2',
        { image: 'base:tag', commit: 'd'.repeat(40) },
        [packagedSkill],
        { client, ecr: newTag(), pollMs: 1 },
      );

      const startCmd = sent.find((c) => c.constructor.name === 'StartBuildCommand');
      assert.ok(startCmd);
      const envOverrides = startCmd.input.environmentVariablesOverride;
      const envMap = Object.fromEntries(envOverrides.map((e: any) => [e.name, e.value]));
      assert.equal(envMap.PACKAGE_STORE_URI, 's3://env-skill-packages/packages');
    } finally {
      delete process.env.FACTORY_SKILL_PACKAGES_URI;
    }
  });

  it('buildSkillsImage omits PACKAGE_STORE_URI when not set', async () => {
    process.env.FACTORY_ECR_REPO_URI = '123456789012.dkr.ecr.us-east-1.amazonaws.com/agents';
    delete process.env.FACTORY_SKILL_PACKAGES_URI;
    const sent: any[] = [];
    const client = {
      send: async (cmd: any) => {
        sent.push(cmd);
        if (cmd.constructor.name === 'StartBuildCommand') {
          return { build: { id: 'build:789' } };
        }
        if (cmd.constructor.name === 'BatchGetBuildsCommand') {
          return { builds: [{ id: 'build:789', buildStatus: 'SUCCEEDED' }] };
        }
        return {};
      },
    };

    await buildSkillsImage(
      'agent-3',
      { image: 'base:tag', commit: 'e'.repeat(40) },
      [repoSkill],
      { client, ecr: newTag(), pollMs: 1 },
    );

    const startCmd = sent.find((c) => c.constructor.name === 'StartBuildCommand');
    assert.ok(startCmd);
    const envOverrides = startCmd.input.environmentVariablesOverride;
    const envMap = Object.fromEntries(envOverrides.map((e: any) => [e.name, e.value]));
    assert.equal(envMap.PACKAGE_STORE_URI, undefined);
  });

  it('buildAgentImage and buildSkillsImage emit onBuild updates on start, poll, and terminal status (KPF F3)', async () => {
    process.env.FACTORY_ECR_REPO_URI = '123456789012.dkr.ecr.us-east-1.amazonaws.com/agents';
    const updates: BuildProgress[] = [];
    let polls = 0;
    const client = {
      send: async (cmd: any) => {
        if (cmd.constructor.name === 'StartBuildCommand') {
          return {
            build: {
              id: 'factory-agent-builder:1111-2222',
              buildStatus: 'IN_PROGRESS',
              currentPhase: 'SUBMITTED',
              startTime: new Date('2026-12-01T10:00:00.000Z'),
            },
          };
        }
        if (cmd.constructor.name === 'BatchGetBuildsCommand') {
          polls++;
          if (polls === 1) {
            return {
              builds: [{
                id: 'factory-agent-builder:1111-2222',
                buildStatus: 'IN_PROGRESS',
                currentPhase: 'BUILD',
                startTime: new Date('2026-12-01T10:00:00.000Z'),
              }],
            };
          }
          return {
            builds: [{
              id: 'factory-agent-builder:1111-2222',
              buildStatus: 'SUCCEEDED',
              currentPhase: 'COMPLETED',
              startTime: new Date('2026-12-01T10:00:00.000Z'),
              endTime: new Date('2026-12-01T10:02:00.000Z'),
            }],
          };
        }
        return {};
      },
    };

    await buildAgentImage('ada', { repo: 'https://github.com/org/ada', commit: 'a'.repeat(40) }, {
      client,
      ecr: newTag(),
      handoff,
      pollMs: 1,
      onBuild: (b) => updates.push(b),
    });

    assert.equal(updates[0].buildId, 'factory-agent-builder:1111-2222');
    assert.equal(updates[0].status, 'IN_PROGRESS');
    assert.equal(updates[0].phase, 'SUBMITTED');
    assert.equal(updates[1].phase, 'BUILD');
    assert.equal(updates[updates.length - 1].status, 'SUCCEEDED');
    assert.equal(updates[updates.length - 1].endedAt, '2026-12-01T10:02:00.000Z');

    // Failed build also reports terminal status and phase before throwing AdmissionRefusedError.
    const failUpdates: BuildProgress[] = [];
    const failClient = {
      send: async (cmd: any) => {
        if (cmd.constructor.name === 'StartBuildCommand') {
          return { build: { id: 'factory-skills-builder:3333-4444', buildStatus: 'IN_PROGRESS', startTime: new Date('2026-12-01T11:00:00.000Z') } };
        }
        return {
          builds: [{
            id: 'factory-skills-builder:3333-4444',
            buildStatus: 'FAILED',
            currentPhase: 'COMPLETED',
            startTime: new Date('2026-12-01T11:00:00.000Z'),
            endTime: new Date('2026-12-01T11:01:00.000Z'),
            phases: [{ phaseType: 'PRE_BUILD', phaseStatus: 'FAILED', contexts: [{ message: 'exit status 4' }] }],
          }],
        };
      },
    };
    await assert.rejects(
      () => buildSkillsImage('ada', { image: 'base:tag', commit: 'b'.repeat(40) }, [repoSkill], { ecr: newTag(), client: failClient, pollMs: 1, onBuild: (b) => failUpdates.push(b) }),
      (err: unknown) => err instanceof AdmissionRefusedError && err.reason === 'tests_failed',
    );
    assert.equal(failUpdates[failUpdates.length - 1].status, 'FAILED');
    assert.equal(failUpdates[failUpdates.length - 1].phase, 'PRE_BUILD');
    assert.equal(failUpdates[failUpdates.length - 1].endedAt, '2026-12-01T11:01:00.000Z');
  });

  it('readAgentBuild fetches live status and tails last N CloudWatch log lines oldest-first without leaking ARNs (KPF F3)', async () => {
    const sentLogs: GetLogEventsCommand[] = [];
    const codebuild = {
      send: async () => ({
        builds: [{
          id: 'factory-agent-builder:9999-aaaa',
          projectName: 'factory-agent-builder',
          buildStatus: 'FAILED',
          currentPhase: 'BUILD',
          startTime: new Date('2026-12-01T12:00:00.000Z'),
          endTime: new Date('2026-12-01T12:03:00.000Z'),
          phases: [{ phaseType: 'BUILD', phaseStatus: 'FAILED' }],
          logs: { groupName: '/aws/codebuild/factory-agent-builder', streamName: '9999-aaaa' },
        }],
      }),
    };
    const logs = {
      send: async (cmd: GetLogEventsCommand) => {
        sentLogs.push(cmd);
        return {
          events: [
            { timestamp: 1_700_000_003_000, message: 'line 3' },
            { timestamp: 1_700_000_001_000, message: 'line 1' },
            { timestamp: 1_700_000_002_000, message: 'line 2' },
          ],
        };
      },
    };

    const out = await readAgentBuild('ada', 'factory-agent-builder:9999-aaaa', { limit: 2, codebuild, logs });
    assert.equal(sentLogs[0].input.logGroupName, '/aws/codebuild/factory-agent-builder');
    assert.equal(sentLogs[0].input.logStreamName, '9999-aaaa');
    assert.equal(sentLogs[0].input.startFromHead, false);
    assert.equal(sentLogs[0].input.limit, 2);
    assert.equal(out.status, 'FAILED');
    assert.equal(out.phase, 'BUILD');
    assert.deepEqual(out.lines.map((l) => l.message), ['line 2', 'line 3']);

    // Missing log stream returns empty lines; AccessDenied does not leak ARNs.
    const missingLogs = {
      send: async () => { throw Object.assign(new Error('arn:aws:logs:us-east-1:123456789012:log-group:x'), { name: 'ResourceNotFoundException' }); },
    };
    const empty = await readAgentBuild('ada', 'factory-agent-builder:9999-aaaa', { codebuild, logs: missingLogs });
    assert.deepEqual(empty.lines, []);

    const deniedLogs = {
      send: async () => { throw Object.assign(new Error('User arn:aws:iam::123456789012:role/cp is not authorized'), { name: 'AccessDeniedException' }); },
    };
    await assert.rejects(
      () => readAgentBuild('ada', 'factory-agent-builder:9999-aaaa', { codebuild, logs: deniedLogs }),
      (caught: unknown) => caught instanceof BuildStatusUnavailableError && !/arn:|123456789012/.test(String(caught)),
    );
  });

  it('landing-zones/aws/iam.tf grants logs:GetLogEvents on builder project log groups only (KPF F3)', () => {
    const iam = readFileSync(fileURLToPath(new URL('../../../../landing-zones/aws/iam.tf', import.meta.url)), 'utf8');
    const start = iam.indexOf('Sid      = "ReadAgentBuildLogs"');
    assert.ok(start >= 0, 'ReadAgentBuildLogs statement missing in iam.tf');
    const block = iam.slice(start, iam.indexOf('\n      }', start));
    assert.match(block, /Action\s*=\s*\["logs:GetLogEvents"\]/);
    assert.match(block, /log-group:\/aws\/codebuild\/\$\{aws_codebuild_project\.factory_agent_builder\.name\}:\*/);
    assert.match(block, /log-group:\/aws\/codebuild\/\$\{aws_codebuild_project\.factory_skills_builder\.name\}:\*/);
    assert.doesNotMatch(block, /Resource\s*=\s*"\*"|\blogs:(Describe|Filter|StartQuery|PutLogEvents)/);
  });
});
