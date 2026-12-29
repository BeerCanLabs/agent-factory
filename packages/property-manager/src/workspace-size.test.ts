import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { registerAgentTaskDefinition } from './aws/ecs.js';
import { registerAgentJob } from './gcp/cloudrun.js';
import { dockerRuntime } from './runtime-docker.js';
import { WORKSPACE_LAUNCH, workspaceSize } from './workspace-size.js';

describe('RT10 the container of an agent with a workspace', () => {
  it('has a size both clouds accept, and refuses one they do not', () => {
    assert.deepEqual(workspaceSize({}), { cpuUnits: 1024, memoryMiB: 4096, tmpMiB: 2048 });
    assert.deepEqual(workspaceSize({ FACTORY_WORKSPACE_CPU: '4096', FACTORY_WORKSPACE_MEMORY_MIB: '16384' }), { cpuUnits: 4096, memoryMiB: 16384, tmpMiB: 8192 });
    for (const bad of [{ FACTORY_WORKSPACE_CPU: '512' }, { FACTORY_WORKSPACE_CPU: 'two' }, { FACTORY_WORKSPACE_MEMORY_MIB: '8192' }, { FACTORY_WORKSPACE_MEMORY_MIB: '3000' }]) assert.throws(() => workspaceSize(bad), /FACTORY_WORKSPACE_/);
  });

  it('BR1 on Docker its first program may change user and nothing more, and only for a run with a workspace', async () => {
    const made: any[] = [];
    const rt = dockerRuntime({ api: async (_m, path, body) => { if (path.startsWith('/containers/create')) made.push(body); return path.startsWith('/containers/create') ? { status: 201, body: { Id: 'c' } } : { status: 204, body: {} }; }, images: { coder: 'img' }, network: 'n', workspaceSize: workspaceSize({}) });
    const agent = { id: 'coder' } as never;
    await rt.start(agent, {}, { runId: 'r1', runEnv: {}, workspace: true });
    await rt.start(agent, {}, { runId: 'r2', runEnv: {} });
    const [ws, plain] = made.map((m) => m.HostConfig);
    for (const h of [ws, plain]) assert.deepEqual([h.NetworkMode, h.Privileged, h.ReadonlyRootfs, h.CapDrop, h.Init], ['n', false, true, ['ALL'], true]);
    assert.deepEqual([made[0].User, made[0].Entrypoint, made[0].Cmd, ws.CapAdd], [WORKSPACE_LAUNCH.user, WORKSPACE_LAUNCH.entrypoint, WORKSPACE_LAUNCH.command, ['SETUID', 'SETGID']]);
    assert.deepEqual([made[1].User, made[1].Entrypoint, made[1].Cmd, plain.CapAdd], ['1000:1000', undefined, undefined, undefined]);
    assert.deepEqual([ws.SecurityOpt, ws.Tmpfs['/tmp'], ws.Memory, ws.NanoCpus], [['no-new-privileges:true'], 'rw,exec,size=2048m', 4096 * 1024 * 1024, 1e9]);
    assert.deepEqual([plain.SecurityOpt, plain.Tmpfs['/tmp'], plain.Memory, plain.NanoCpus], [['no-new-privileges:true'], 'rw,size=256m', 512 * 1024 * 1024, undefined]);
  });

  it('is registered with that size on AWS and on Google Cloud', async () => {
    const saved = { ...process.env };
    Object.assign(process.env, { FACTORY_MIND_BUCKET: 'mind', FACTORY_LOG_GROUP: 'logs', AWS_REGION: 'us-east-1', FACTORY_GCP_PROJECT: 'acme-proj', FACTORY_GCP_REGION: 'us-central1' });
    try {
      let task: any;
      await registerAgentTaskDefinition('coder', `123456789012.dkr.ecr.us-east-1.amazonaws.com/factory-agent-runtime@sha256:${'a'.repeat(64)}`, [], 'arn:aws:iam::123456789012:role/t', 'arn:aws:iam::123456789012:role/e', 'coder', {}, { client: { async send(c: any) { task = c.input; return { taskDefinition: {} }; } } as never, workspace: true });
      assert.deepEqual([task.cpu, task.memory, task.containerDefinitions[0].linuxParameters.tmpfs[0].size], ['1024', '4096', 2048]);
      const c = task.containerDefinitions[0];
      assert.deepEqual([c.user, c.entryPoint, c.command], [WORKSPACE_LAUNCH.user, WORKSPACE_LAUNCH.entrypoint, WORKSPACE_LAUNCH.command]);
      // Docker's default capabilities, all but the two that change user and group.
      assert.deepEqual([...c.linuxParameters.capabilities.drop, 'SETUID', 'SETGID'].sort(), ['AUDIT_WRITE', 'CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'KILL', 'MKNOD', 'NET_BIND_SERVICE', 'NET_RAW', 'SETFCAP', 'SETGID', 'SETPCAP', 'SETUID', 'SYS_CHROOT']);
      let job: any;
      await registerAgentJob('coder', `us-central1-docker.pkg.dev/acme-proj/r/factory-agent-runtime@sha256:${'d'.repeat(64)}`, [], 'sa@acme', 'coder', {}, { workspace: true, client: { async createJob(r: any) { job = r.job; return [{ promise: async () => undefined }] as never; }, async updateJob() { throw new Error('unexpected'); } } as never });
      assert.deepEqual(job.template.template.containers[0].resources.limits, { cpu: '1', memory: '4096Mi' });
    } finally {
      process.env = saved;
    }
  });
});
