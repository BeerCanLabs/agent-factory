import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { dockerRuntime, parseImageMap, type DockerApi } from './runtime-docker.js';
import type { AgentRecord } from '@beercanlabs/factory-registrar';

const agent: AgentRecord = { id: 'echo-agent', name: 'Echo', role: 'r', state: 'IDLE', provider: 'local', artifact: '', requires: [], triggers: [], memoryPrefix: 'echo-agent', dir: '/tmp' };

function fakeApi() {
  const calls: Array<{ method: string; path: string; body?: any }> = [];
  let running = true;
  const api: DockerApi = async (method, path, body) => {
    calls.push({ method, path, body });
    if (path.startsWith('/containers/create')) return { status: 201, body: { Id: 'c123' } };
    if (path.endsWith('/start')) return { status: 204, body: {} };
    if (path.endsWith('/json')) return { status: 200, body: { State: running ? { Running: true } : { Running: false, ExitCode: 4 } } };
    return { status: 204, body: {} };
  };
  return { api, calls, exit: () => (running = false) };
}

describe('dockerRuntime', () => {
  it('creates a hardened container on the internal network with only its own mind mounted', async () => {
    const { api, calls } = fakeApi();
    const made: string[] = [];
    const rt = dockerRuntime({ api, images: { 'echo-agent': 'factory-runtime:dev' }, network: 'factory-agents', mindVolume: 'factory-mind', ensureMindPath: (p) => made.push(p) });
    const { handle } = await rt.start(agent, { SECRET: 's' }, { runId: 'r1', runEnv: { FACTORY_RUN_ID: 'r1' } });
    assert.equal(handle, 'docker:c123');
    const create = calls[0].body;
    assert.equal(create.Image, 'factory-runtime:dev');
    assert.equal(create.HostConfig.NetworkMode, 'factory-agents');
    assert.equal(create.HostConfig.Privileged, false);
    assert.equal(create.HostConfig.ReadonlyRootfs, true);
    assert.deepEqual(create.HostConfig.CapDrop, ['ALL']);
    assert.equal(create.HostConfig.Init, true, 'BR1: an init process');
    assert.deepEqual(create.HostConfig.Mounts, [{ Type: 'volume', Source: 'factory-mind', Target: '/store/echo-agent', VolumeOptions: { Subpath: 'echo-agent' } }]);
    assert.ok(create.Env.includes('FACTORY_RUN_ID=r1'));
    assert.ok(create.Env.includes('MEMORY_STORE_DIR=/store'));
    assert.deepEqual(made, ['echo-agent']);
  });

  it('RT7 a waiting container is not the agent running, and stopping it leaves the agent’s run alone', async () => {
    const { api } = fakeApi();
    let n = 0;
    const rt = dockerRuntime({ api: async (m, p, b) => (p.startsWith('/containers/create') ? { status: 201, body: { Id: `c${++n}` } } : api(m, p, b)), images: { 'echo-agent': 'img' }, network: 'n' });
    const waiting = await rt.start(agent, {}, { runId: 'ready-1', runEnv: {}, ready: 'warm' });
    assert.equal(rt.running('echo-agent'), false);
    await rt.start(agent, {}, { runId: 'r1', runEnv: {} });
    await rt.stop(agent, waiting.handle);
    assert.equal(rt.running('echo-agent'), true);
  });

  it('RT9 a team’s job is given that team’s folder alone, and ending one container leaves the agent’s others', async () => {
    let n = 0;
    const calls: Array<{ method: string; path: string; body?: any }> = [];
    const api: DockerApi = async (method, path, body) => {
      calls.push({ method, path, body });
      return path.startsWith('/containers/create') ? { status: 201, body: { Id: `c${++n}` } } : { status: 204, body: {} };
    };
    const rt = dockerRuntime({ api, images: { 'echo-agent': 'img' }, network: 'n', mindVolume: 'factory-mind' });
    const one = await rt.start(agent, {}, { runId: 'r1', runEnv: {}, memoryPrefix: '.teams/echo-agent/east' });
    const two = await rt.start(agent, {}, { runId: 'r2', runEnv: {}, memoryPrefix: '.teams/echo-agent/west' });
    const mounts = calls.filter((c) => c.path.startsWith('/containers/create')).map((c) => c.body.HostConfig.Mounts);
    assert.deepEqual(mounts, ['east', 'west'].map((t) => [{ Type: 'volume', Source: 'factory-mind', Target: `/store/.teams/echo-agent/${t}`, VolumeOptions: { Subpath: `.teams/echo-agent/${t}` } }]));
    await rt.stop(agent, one.handle);
    assert.equal(rt.running(agent.id), true);
    assert.ok(!calls.some((c) => c.path.startsWith('/containers/c2/stop')));
    await rt.stop(agent, two.handle);
    assert.equal(rt.running(agent.id), false);
  });

  it('BR1 a stopped agent gets up to 120 seconds to save and end', async () => {
    const { api, calls } = fakeApi();
    const rt = dockerRuntime({ api, images: { 'echo-agent': 'img' }, network: 'n' });
    const { handle } = await rt.start(agent, {}, { runId: 'r9', runEnv: {} });
    await rt.stop(agent, handle);
    assert.ok(calls.some((c) => c.path === '/containers/c123/stop?t=120'), calls.map((c) => c.path).join());
  });

  it('reports exit codes, removes finished containers, and refuses unmapped agents', async () => {
    const { api, calls, exit } = fakeApi();
    const rt = dockerRuntime({ api, images: { 'echo-agent': 'img' }, network: 'n' });
    await rt.start(agent, {}, { runId: 'r2', runEnv: {} });
    assert.deepEqual(await rt.status!('docker:c123'), { state: 'running' });
    exit();
    const s = await rt.status!('docker:c123');
    assert.equal(s.state, 'stopped');
    if (s.state === 'stopped') assert.equal(s.exitCode, 4);
    assert.ok(calls.some((c) => c.method === 'DELETE' && c.path.startsWith('/containers/c123')));
    await assert.rejects(rt.start({ ...agent, id: 'other' }, {}, { runId: 'r3', runEnv: {} }), /no image mapped/);
  });

  it('runs the shared runtime image only for an agent created from a configuration (CF6, RT1)', async () => {
    const { api, calls } = fakeApi();
    const rt = dockerRuntime({ api, images: { 'echo-agent': 'own-image' }, sharedImage: 'shared-runtime:1', network: 'n' });
    await rt.start({ ...agent, id: 'nova', createdFrom: 'configuration' }, {}, { runId: 'r4', runEnv: {} });
    assert.equal(calls[0].body.Image, 'shared-runtime:1');
    await rt.start(agent, {}, { runId: 'r5', runEnv: {} });
    assert.equal(calls[2].body.Image, 'own-image', 'a mapped agent keeps its own image');
    await assert.rejects(rt.start({ ...agent, id: 'other' }, {}, { runId: 'r6', runEnv: {} }), /no image mapped/, 'an unmapped repository agent never gets the shared image');
  });

  it('parses agent=image maps', () => {
    assert.deepEqual(parseImageMap('echo-agent=factory-runtime:dev, llm-summarizer=registry/x:1'), { 'echo-agent': 'factory-runtime:dev', 'llm-summarizer': 'registry/x:1' });
  });
});
