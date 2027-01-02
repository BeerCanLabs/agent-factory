// DESIGN_AUTHORITY.md §6.8 L4: a tag is written once, a rebuild returns the published image, compute runs a digest.
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { buildAgentImage, buildSkillsImage } from './codebuild.js';
import { agentTaskSize, registerAgentTaskDefinition } from './ecs.js';
import { ecrTagDigest, pinnedEcrImage } from './image-digest.js';

/** Stand-in for the bucket between build stages. */
const handoff = { bucket: 'handoff', folder: () => 'agents/one', readUrl: async (k: string) => `https://read.example/${k}`, writeOnceUrl: async (k: string) => `https://write.example/${k}`, put: async () => undefined };

const ECR = '123456789012.dkr.ecr.us-east-1.amazonaws.com/factory-dynamic-agents';
const RUNTIME = '123456789012.dkr.ecr.us-east-1.amazonaws.com/factory-agent-runtime';
const C = 'e'.repeat(40);
const digest = (c: string) => `sha256:${c.repeat(64)}`;
const named = (name: string) => Object.assign(new Error(name), { name });

/** A registry holding `tags`; a successful build publishes `publishes`. */
function cloud(tags: Record<string, string>, publishes?: Record<string, string>) {
  const calls: string[] = [];
  const ecr = {
    async send(cmd: any) {
      calls.push(`${cmd.constructor.name}:${cmd.input.repositoryName}:${cmd.input.imageIds[0].imageTag}`);
      const found = tags[cmd.input.imageIds[0].imageTag];
      if (!found) throw named('ImageNotFoundException');
      return { imageDetails: [{ imageDigest: found }] };
    },
  } as any;
  const client = {
    async send(cmd: any) {
      calls.push(cmd.constructor.name);
      if (cmd.constructor.name === 'StartBuildCommand') return { build: { id: 'b:1' } };
      Object.assign(tags, publishes);
      return { builds: [{ id: 'b:1', buildStatus: 'SUCCEEDED' }] };
    },
  } as any;
  return { ecr, client, calls };
}

describe('L4 an agent image is published once and named by digest (AWS)', () => {
  beforeEach(() => {
    process.env.FACTORY_ECR_REPO_URI = ECR;
    process.env.FACTORY_MIND_BUCKET = 'mind';
    process.env.FACTORY_LOG_GROUP = '/logs';
  });

  it('L4 a build returns the digest the registry holds for its tag', async () => {
    const c = cloud({}, { 'ada-eeeeeeeeeeee': digest('1') });
    assert.equal(await buildAgentImage('ada', { repo: 'https://github.com/o/ada', commit: C }, { ...c, handoff, pollMs: 0 }), `${ECR}@${digest('1')}`);
  });

  it('L4 the same source and skills again return the published image without a build', async () => {
    const c = cloud({ 'ada-eeeeeeeeeeee': digest('2') });
    assert.equal(await buildAgentImage('ada', { repo: 'https://github.com/o/ada', commit: C }, { ...c, handoff, pollMs: 0 }), `${ECR}@${digest('2')}`);
    assert.ok(!c.calls.includes('StartBuildCommand'), c.calls.join());
    const skills = [{ id: 's', version: '1.0.0', repo: '', path: '.', commit: '0'.repeat(40), packageHash: 'b'.repeat(64) }];
    const first = cloud({}, {});
    first.client.send = async (cmd: any) => {
      if (cmd.constructor.name !== 'StartBuildCommand') return { builds: [{ buildStatus: 'SUCCEEDED' }] };
      const tag = cmd.input.environmentVariablesOverride.find((v: any) => v.name === 'IMAGE_TAG').value;
      first.ecr.send = async (q: any) => { assert.equal(q.input.imageIds[0].imageTag, tag); return { imageDetails: [{ imageDigest: digest('3') }] }; };
      return { build: { id: 'b:1' } };
    };
    const base = { image: `${RUNTIME}:abc1234`, commit: C };
    assert.equal(await buildSkillsImage('ada', base, skills, { ...first, pollMs: 0 }), `${ECR}@${digest('3')}`);
    // RT10: the same skills on the runtime with a workspace are another image, never found under the first one's tag.
    const asked: string[] = [];
    const other = cloud({}, {});
    other.ecr.send = async (q: any) => { asked.push(q.input.imageIds[0].imageTag); return { imageDetails: [{ imageDigest: digest('6') }] }; };
    await buildSkillsImage('ada', { ...base, workspace: true }, skills, { ...other, pollMs: 0 });
    assert.ok(asked.length && asked.every((t) => t.endsWith('-workspace')), String(asked));
  });

  it('L4 a build that published nothing, and a registry that cannot be read, are failures', async () => {
    const none = cloud({}, {});
    await assert.rejects(buildAgentImage('ada', { repo: 'https://github.com/o/ada', commit: C }, { ...none, handoff, pollMs: 0 }), (e: any) => e.reason === 'push_failed');
    const denied = cloud({});
    denied.ecr.send = async () => { throw named('AccessDeniedException'); };
    await assert.rejects(buildAgentImage('ada', { repo: 'https://github.com/o/ada', commit: C }, { ...denied, handoff, pollMs: 0 }), /AccessDenied/);
    assert.ok(!denied.calls.includes('StartBuildCommand'));
  });

  it('L4 a task definition names a digest: a tag is resolved, anything else is refused', async () => {
    const c = cloud({ abc1234: digest('4') });
    const sent: any[] = [];
    const ecs = { async send(cmd: any) { sent.push(cmd.input); return { taskDefinition: {} }; } } as any;
    const register = (image: string) => registerAgentTaskDefinition('ada', image, [], 'arn:aws:iam::123456789012:role/t', 'arn:aws:iam::123456789012:role/e', 'ada', {}, { client: ecs, ecr: c.ecr });
    await register(`${RUNTIME}:abc1234`);
    assert.equal(sent[0].containerDefinitions[0].image, `${RUNTIME}@${digest('4')}`);
    await register(`${ECR}@${digest('5')}`);
    assert.equal(sent[1].containerDefinitions[0].image, `${ECR}@${digest('5')}`);
    await assert.rejects(register(`${RUNTIME}:missing`), /not in the registry/);
    await assert.rejects(register('docker.io/library/node:22'), /digest/);
    assert.equal(sent.length, 2);
  });

  it('BR1 an agent task is confined: another user than root, a read-only root, no capabilities, an init process and a writable /tmp', async () => {
    let input: any;
    const ecs = { async send(cmd: any) { input = cmd.input; return { taskDefinition: {} }; } } as any;
    await registerAgentTaskDefinition('ada', `${ECR}@${digest('5')}`, [], 'arn:aws:iam::123456789012:role/t', 'arn:aws:iam::123456789012:role/e', 'ada', { MEMORY_DIR: '/elsewhere' }, { client: ecs });
    const c = input.containerDefinitions[0];
    assert.equal(c.user, '1000:1000');
    assert.equal(c.readonlyRootFilesystem, true);
    assert.equal(c.stopTimeout, 120);
    assert.deepEqual(c.linuxParameters, { capabilities: { drop: ['ALL'] }, initProcessEnabled: true, tmpfs: [{ containerPath: '/tmp', size: 256, mountOptions: ['rw', 'nosuid', 'nodev', 'mode=1777'] }] });
    assert.deepEqual(c.environment.filter((e: any) => e.name === 'MEMORY_DIR'), [{ name: 'MEMORY_DIR', value: '/tmp/mind' }], 'memory is in the one place an agent can write');
  });

  it('BR1 a larger /tmp for large notebooks raises the task’s memory with it, and an impossible size is refused', () => {
    assert.deepEqual(agentTaskSize({}), { tmpMiB: 256, memory: '512' });
    assert.deepEqual(agentTaskSize({ FACTORY_AGENT_TMP_MIB: '257' }), { tmpMiB: 257, memory: '1024' });
    assert.deepEqual(agentTaskSize({ FACTORY_AGENT_TMP_MIB: '1792' }), { tmpMiB: 1792, memory: '2048' });
    for (const bad of ['1793', '0', '1.5', 'lots']) assert.throws(() => agentTaskSize({ FACTORY_AGENT_TMP_MIB: bad }), /FACTORY_AGENT_TMP_MIB/, bad);
  });

  it('L4 looks the tag up in the registry account the image names', async () => {
    let input: any;
    const ecr = { async send(cmd: any) { input = cmd.input; return { imageDetails: [{ imageDigest: digest('6') }] }; } } as any;
    assert.equal(await ecrTagDigest(ECR, 't', { ecr }), digest('6'));
    assert.deepEqual(input, { registryId: '123456789012', repositoryName: 'factory-dynamic-agents', imageIds: [{ imageTag: 't' }] });
    assert.equal(await pinnedEcrImage(`${ECR}:t`, { ecr }), `${ECR}@${digest('6')}`);
  });
});
