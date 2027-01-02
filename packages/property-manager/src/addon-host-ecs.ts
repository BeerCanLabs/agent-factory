/**
 * §6.20 (TSK-516): the AWS add-on host. Each add-on is one ECS service (one Fargate task) in the agent subnets, in the
 * add-on security group (reachable only from the console and the control plane), registered in the factory's Cloud Map
 * namespace as `factory-addon-<name>`, with an EFS access point of its own mounted at ADDON_DATA_DIR. The landing zone
 * makes the cluster, subnets, security group, file system, namespace and roles once (AS2: every landing zone provides
 * the place where add-ons run); this host makes, changes and removes only what belongs to one add-on.
 */
import type { AddonHost, AddonHostSpec } from './addon-host.js';

export const ADDON_ECS_DATA_MOUNT = '/data';
export const ADDON_ECS_CONTAINER = 'addon';
const TAG = 'factory.addon';

/** The calls the host makes. `awsAddonApi()` binds them to the AWS SDK; tests pass a fake. */
export type EcsAddonApi = {
  findAccessPoint(fileSystemId: string, name: string): Promise<{ id: string; arn: string } | undefined>;
  createAccessPoint(input: { fileSystemId: string; name: string; path: string; uid: number; gid: number }): Promise<{ id: string; arn: string }>;
  deleteAccessPoint(id: string): Promise<void>;
  findRegistry(namespaceId: string, serviceName: string): Promise<{ id: string; arn: string } | undefined>;
  createRegistry(namespaceId: string, serviceName: string): Promise<{ id: string; arn: string }>;
  deleteRegistry(id: string): Promise<void>;
  registerTaskDefinition(input: Record<string, unknown>): Promise<{ arn: string }>;
  /** The service, with the container port of its task definition. */
  describeService(cluster: string, service: string): Promise<{ status: string; taskDefinition?: string; running: number; desired: number; port?: number } | undefined>;
  createService(input: Record<string, unknown>): Promise<void>;
  updateService(input: Record<string, unknown>): Promise<void>;
  deleteService(cluster: string, service: string): Promise<void>;
};

export type EcsAddonHostOptions = {
  api: EcsAddonApi;
  cluster: string;
  subnets: string[];
  securityGroups: string[];
  fileSystemId: string;
  /** Cloud Map private DNS namespace: its id (to register in) and its name (for the address, e.g. `factory.internal`). */
  namespaceId: string;
  namespaceName: string;
  executionRoleArn: string;
  taskRoleArn: string;
  logGroup: string;
  region: string;
  /** Task definition family prefix, e.g. `factory-prod`. */
  family: string;
  cpu?: number;
  memoryMb?: number;
  uid?: number;
  now?: () => number;
};

export function ecsAddonServiceName(name: string): string {
  return `factory-addon-${name}`;
}

/** The task definition for one add-on: hardened, its own data, no secrets (AS4), awslogs under `addon-<name>`. */
export function ecsAddonTaskDefinition(opts: EcsAddonHostOptions, spec: AddonHostSpec, accessPointId: string): Record<string, unknown> {
  const env: Record<string, string> = { ...spec.env, ADDON_DATA_DIR: ADDON_ECS_DATA_MOUNT, PORT: String(spec.port) };
  const uid = opts.uid ?? 1000;
  return {
    family: `${opts.family}-addon-${spec.name}`,
    networkMode: 'awsvpc',
    requiresCompatibilities: ['FARGATE'],
    cpu: String(opts.cpu ?? 256),
    memory: String(opts.memoryMb ?? 512),
    executionRoleArn: opts.executionRoleArn,
    taskRoleArn: opts.taskRoleArn,
    volumes: [
      {
        name: 'data',
        efsVolumeConfiguration: {
          fileSystemId: opts.fileSystemId,
          transitEncryption: 'ENABLED',
          authorizationConfig: { accessPointId, iam: 'ENABLED' },
        },
      },
      // Fargate has no tmpfs: a task-local scratch volume gives a read-only root somewhere to write.
      { name: 'tmp' },
    ],
    containerDefinitions: [
      {
        name: ADDON_ECS_CONTAINER,
        image: spec.image,
        essential: true,
        user: `${uid}:${uid}`,
        readonlyRootFilesystem: true,
        privileged: false,
        linuxParameters: { capabilities: { drop: ['ALL'] }, initProcessEnabled: true },
        portMappings: [{ containerPort: spec.port, protocol: 'tcp' }],
        environment: Object.keys(env)
          .sort()
          .map((name) => ({ name, value: env[name] })),
        mountPoints: [
          { sourceVolume: 'data', containerPath: ADDON_ECS_DATA_MOUNT, readOnly: false },
          { sourceVolume: 'tmp', containerPath: '/tmp', readOnly: false },
        ],
        logConfiguration: {
          logDriver: 'awslogs',
          options: { 'awslogs-group': opts.logGroup, 'awslogs-region': opts.region, 'awslogs-stream-prefix': `addon-${spec.name}` },
        },
      },
    ],
    tags: [{ key: TAG, value: spec.name }],
  };
}

export function ecsAddonHost(opts: EcsAddonHostOptions): AddonHost {
  const api = opts.api;
  const now = opts.now ?? (() => Date.now());
  const addressOf = (name: string, port: number) => `http://${ecsAddonServiceName(name)}.${opts.namespaceName}:${port}`;

  async function accessPoint(name: string) {
    const found = await api.findAccessPoint(opts.fileSystemId, name);
    if (found) return found;
    // A new directory for every new access point: after a purge, a reinstall never sees the old files.
    const uid = opts.uid ?? 1000;
    return api.createAccessPoint({ fileSystemId: opts.fileSystemId, name, path: `/addons/${name}-${now().toString(36)}`, uid, gid: uid });
  }

  async function registry(name: string) {
    const service = ecsAddonServiceName(name);
    return (await api.findRegistry(opts.namespaceId, service)) ?? api.createRegistry(opts.namespaceId, service);
  }

  async function removeService(name: string) {
    const service = ecsAddonServiceName(name);
    const current = await api.describeService(opts.cluster, service);
    if (current && current.status !== 'INACTIVE') {
      await api.updateService({ cluster: opts.cluster, service, desiredCount: 0 });
      await api.deleteService(opts.cluster, service);
    }
    const reg = await api.findRegistry(opts.namespaceId, service);
    // Cloud Map refuses while the stopping task is still registered; the next install finds and reuses it.
    if (reg) await api.deleteRegistry(reg.id).catch(() => undefined);
  }

  return {
    kind: 'ecs',
    async ensure(spec) {
      const service = ecsAddonServiceName(spec.name);
      const ap = await accessPoint(spec.name);
      const reg = await registry(spec.name);
      const td = await api.registerTaskDefinition(ecsAddonTaskDefinition(opts, spec, ap.id));
      const current = await api.describeService(opts.cluster, service);
      if (!current || current.status === 'INACTIVE') {
        await api.createService({
          cluster: opts.cluster,
          serviceName: service,
          taskDefinition: td.arn,
          desiredCount: 1,
          launchType: 'FARGATE',
          networkConfiguration: { awsvpcConfiguration: { subnets: opts.subnets, securityGroups: opts.securityGroups, assignPublicIp: 'DISABLED' } },
          serviceRegistries: [{ registryArn: reg.arn }],
          deploymentConfiguration: { minimumHealthyPercent: 0, maximumPercent: 100 },
          enableExecuteCommand: false,
          propagateTags: 'SERVICE',
          tags: [{ key: TAG, value: spec.name }],
        });
      } else if (current.taskDefinition !== td.arn || current.desired !== 1) {
        // One task at a time: the data volume is not written by two versions at once.
        await api.updateService({ cluster: opts.cluster, service, taskDefinition: td.arn, desiredCount: 1, deploymentConfiguration: { minimumHealthyPercent: 0, maximumPercent: 100 } });
      }
      return { address: addressOf(spec.name, spec.port) };
    },
    async remove(name) {
      await removeService(name);
    },
    async purge(name) {
      await removeService(name);
      const ap = await api.findAccessPoint(opts.fileSystemId, name);
      if (ap) await api.deleteAccessPoint(ap.id);
    },
    async status(name) {
      const current = await api.describeService(opts.cluster, ecsAddonServiceName(name));
      if (!current || current.status === 'INACTIVE') return { running: false, detail: 'no service' };
      if (current.running < 1) return { running: false, detail: current.desired > 0 ? 'task starting' : 'stopped' };
      return { running: true, address: addressOf(name, current.port ?? 8080) };
    },
  };
}
