import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ecsAddonHost, type EcsAddonApi } from './addon-host-ecs.js';

function fakeAws() {
  const calls: string[] = [];
  const accessPoints = new Map<string, { id: string; arn: string; path: string }>();
  const registries = new Map<string, { id: string; arn: string }>();
  const services = new Map<string, { status: string; taskDefinition: string; running: number; desired: number; port: number; input: any }>();
  const taskDefs: any[] = [];
  let n = 0;
  const api: EcsAddonApi = {
    async findAccessPoint(_fs, name) {
      calls.push(`findAccessPoint ${name}`);
      const ap = accessPoints.get(name);
      return ap && { id: ap.id, arn: ap.arn };
    },
    async createAccessPoint(i) {
      calls.push(`createAccessPoint ${i.name} ${i.path}`);
      const ap = { id: `fsap-${++n}`, arn: `arn:ap/${n}`, path: i.path };
      accessPoints.set(i.name, ap);
      return { id: ap.id, arn: ap.arn };
    },
    async deleteAccessPoint(id) {
      calls.push(`deleteAccessPoint ${id}`);
      for (const [k, v] of accessPoints) if (v.id === id) accessPoints.delete(k);
    },
    async findRegistry(_ns, svc) {
      return registries.get(svc);
    },
    async createRegistry(_ns, svc) {
      calls.push(`createRegistry ${svc}`);
      const r = { id: `srv-${++n}`, arn: `arn:srv/${n}` };
      registries.set(svc, r);
      return r;
    },
    async deleteRegistry(id) {
      calls.push(`deleteRegistry ${id}`);
      for (const [k, v] of registries) if (v.id === id) registries.delete(k);
    },
    async registerTaskDefinition(input) {
      taskDefs.push(input);
      return { arn: `arn:td/${taskDefs.length}` };
    },
    async describeService(_c, svc) {
      const s = services.get(svc);
      return s && { status: s.status, taskDefinition: s.taskDefinition, running: s.running, desired: s.desired, port: s.port };
    },
    async createService(input: any) {
      calls.push(`createService ${input.serviceName}`);
      services.set(input.serviceName, { status: 'ACTIVE', taskDefinition: input.taskDefinition, running: 1, desired: 1, port: taskDefs.at(-1).containerDefinitions[0].portMappings[0].containerPort, input });
    },
    async updateService(input: any) {
      calls.push(`updateService ${input.service} ${input.taskDefinition ?? ''} ${input.desiredCount}`);
      const s = services.get(input.service)!;
      if (input.taskDefinition) s.taskDefinition = input.taskDefinition;
      s.desired = input.desiredCount;
    },
    async deleteService(_c, svc) {
      calls.push(`deleteService ${svc}`);
      services.get(svc)!.status = 'INACTIVE';
    },
  };
  return { api, calls, accessPoints, registries, services, taskDefs };
}

const opts = (api: EcsAddonApi) => ({
  api,
  cluster: 'factory',
  subnets: ['subnet-a'],
  securityGroups: ['sg-addons'],
  fileSystemId: 'fs-1',
  namespaceId: 'ns-1',
  namespaceName: 'factory.internal',
  executionRoleArn: 'arn:exec',
  taskRoleArn: 'arn:addon-task',
  logGroup: '/factory',
  region: 'us-east-1',
  family: 'factory-prod',
  now: () => 1_000_000,
});
const image = `123.dkr.ecr.us-east-1.amazonaws.com/portal@sha256:${'a'.repeat(64)}`;
const spec = { name: 'fleet', image, port: 8080, env: { ADDON_BASE_PATH: '/fleet', FACTORY_URL: 'http://control-plane.factory.internal:8088' } };

describe('§6.20 AS1, AS4 add-on host (AWS ECS): its own hardened service, data and name, in the add-on security group', () => {
  it('ensure makes an access point, a Cloud Map name, a hardened task definition and one service', async () => {
    const f = fakeAws();
    const host = ecsAddonHost(opts(f.api));
    assert.deepEqual(await host.ensure(spec), { address: 'http://factory-addon-fleet.factory.internal:8080' });
    assert.equal(f.accessPoints.get('fleet')?.path, `/addons/fleet-${(1_000_000).toString(36)}`);
    const td = f.taskDefs[0];
    assert.equal(td.family, 'factory-prod-addon-fleet');
    assert.equal(td.taskRoleArn, 'arn:addon-task');
    const c = td.containerDefinitions[0];
    assert.equal(c.image, image);
    assert.equal(c.readonlyRootFilesystem, true);
    assert.equal(c.privileged, false);
    assert.deepEqual(c.linuxParameters.capabilities, { drop: ['ALL'] });
    assert.equal(c.user, '1000:1000');
    assert.equal(c.secrets, undefined, 'no secrets in an add-on task (AS4)');
    assert.deepEqual(
      Object.fromEntries(c.environment.map((e: any) => [e.name, e.value])),
      { ...spec.env, ADDON_DATA_DIR: '/data', PORT: '8080' },
    );
    assert.deepEqual(td.volumes[0].efsVolumeConfiguration.authorizationConfig, { accessPointId: 'fsap-1', iam: 'ENABLED' });
    const svc = f.services.get('factory-addon-fleet')!.input;
    assert.deepEqual(svc.networkConfiguration.awsvpcConfiguration, { subnets: ['subnet-a'], securityGroups: ['sg-addons'], assignPublicIp: 'DISABLED' });
    assert.equal(svc.desiredCount, 1);
    assert.deepEqual(svc.serviceRegistries, [{ registryArn: f.registries.get('factory-addon-fleet')!.arn }]);
    assert.deepEqual(await host.status('fleet'), { running: true, address: 'http://factory-addon-fleet.factory.internal:8080' });
  });

  it('an upgrade reuses the access point and name and moves the service to the new task definition', async () => {
    const f = fakeAws();
    const host = ecsAddonHost(opts(f.api));
    await host.ensure(spec);
    await host.ensure({ ...spec, image: image.replace(/a{64}$/, 'b'.repeat(64)) });
    assert.equal(f.calls.filter((c) => c.startsWith('createAccessPoint')).length, 1);
    assert.equal(f.calls.filter((c) => c.startsWith('createRegistry')).length, 1);
    assert.equal(f.calls.filter((c) => c.startsWith('createService')).length, 1);
    assert.ok(f.calls.includes('updateService factory-addon-fleet arn:td/2 1'));
    assert.equal(f.taskDefs[1].volumes[0].efsVolumeConfiguration.authorizationConfig.accessPointId, 'fsap-1', 'same data');
  });

  it('remove keeps the data; purge deletes the access point; a reinstall gets a fresh directory', async () => {
    const f = fakeAws();
    let t = 1_000_000;
    const host = ecsAddonHost({ ...opts(f.api), now: () => t });
    await host.ensure(spec);
    await host.remove('fleet');
    assert.equal((await host.status('fleet')).running, false);
    assert.ok(f.accessPoints.has('fleet'));
    await host.ensure(spec);
    assert.equal(f.calls.filter((c) => c.startsWith('createAccessPoint')).length, 1, 'remove kept the data');
    await host.purge('fleet');
    assert.ok(!f.accessPoints.has('fleet'));
    t = 2_000_000;
    await host.ensure(spec);
    assert.equal(f.accessPoints.get('fleet')?.path, `/addons/fleet-${(2_000_000).toString(36)}`);
  });

  it('a service with no running task is not running yet', async () => {
    const f = fakeAws();
    const host = ecsAddonHost(opts(f.api));
    await host.ensure(spec);
    f.services.get('factory-addon-fleet')!.running = 0;
    assert.deepEqual(await host.status('fleet'), { running: false, detail: 'task starting' });
    assert.deepEqual(await host.status('other'), { running: false, detail: 'no service' });
  });
});
