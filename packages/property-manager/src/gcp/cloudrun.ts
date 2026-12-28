import { createHash } from 'node:crypto';
/**
 * GCP Cloud Run Jobs orchestration for dynamic agent registration.
 * Equivalent to packages/property-manager/src/aws/ecs.ts.
 */

import { JobsClient, protos } from '@google-cloud/run';
import { GoogleAuth } from 'google-auth-library';
import { toGcpSecretId } from '@beercanlabs/factory-secrets-bind';
import { RunLogsUnavailableError, type RunLogLine, type RunLogPage } from '../runtime.js';
import { parseJobMap } from '../runtime-cloudrun.js';
import { agentContainerSecrets, secretName } from '../aws/gatekeeper-held.js';
import { workspaceSize } from '../workspace-size.js';
import { pinnedArImage, type GcpRegistryClient } from './image-digest.js';

type Job = protos.google.cloud.run.v2.IJob;
type EnvVar = protos.google.cloud.run.v2.IEnvVar;

export function resolveGcpSecretId(secretNameOrResource: string, env: NodeJS.ProcessEnv = process.env): string {
  if (secretNameOrResource.startsWith('projects/')) {
    const parts = secretNameOrResource.split('/');
    const idx = parts.indexOf('secrets');
    return idx >= 0 && parts[idx + 1] ? parts[idx + 1] : secretNameOrResource;
  }
  const prefix = env.FACTORY_SECRETS_GCP_PREFIX ?? '';
  return toGcpSecretId(prefix, secretNameOrResource);
}

/**
 * The container's non-secret environment on GCP: where the mind lives (`gcs://<mindBucket>`),
 * plus launch settings named by the Landlord (SK4: where the skills manifest is).
 * `launchEnv` may not replace the fixed mind settings.
 */
export function agentEnvironment(
  mindBucket: string,
  memoryPrefix: string,
  launchEnv: Record<string, string> = {},
): Array<{ name: string; value: string }> {
  const storeUri = mindBucket.startsWith('gcs://') || mindBucket.startsWith('gs://') ? mindBucket : `gcs://${mindBucket}`;
  const bucketName = mindBucket.replace(/^gcs:\/\/|^gs:\/\//, '');
  const fixed = [
    { name: 'FACTORY_MIND_BUCKET', value: bucketName },
    { name: 'MEMORY_STORE_URI', value: storeUri },
    { name: 'MEMORY_PREFIX', value: memoryPrefix },
    { name: 'MEMORY_DIR', value: '/tmp/mind' },
  ];
  const taken = new Set(fixed.map((e) => e.name));
  return [
    ...fixed,
    ...Object.entries(launchEnv)
      .filter(([name]) => !taken.has(name))
      .map(([name, value]) => ({ name, value })),
  ];
}

/**
 * The Cloud Run job of an agent, or of a helper's compute. Google Cloud allows 63 characters: lowercase letters, digits and
 * hyphens. An id that fits is used as it is; any other is hashed, never cut, under a prefix no fitting id can produce.
 */
export function jobNameOf(id: string): string {
  const name = `factory-agent-${id}`;
  return /^[a-z0-9-]{1,62}[a-z0-9]$/.test(name) ? name : `factory-agentx-${createHash('sha256').update(id).digest('hex').slice(0, 32)}`;
}

/**
 * Creates or updates a Cloud Run Job for a dynamically-built Factory agent.
 * Equivalent to ECS RegisterTaskDefinition.
 */
export async function registerAgentJob(
  agentId: string,
  imageUri: string,
  secrets: string[],
  serviceAccountEmail: string,
  memoryPrefix: string = agentId,
  launchEnv: Record<string, string> = {},
  opts: { client?: Pick<JobsClient, 'createJob' | 'updateJob'>; registry?: GcpRegistryClient; workspace?: boolean } = {},
): Promise<string> {
  const projectId = process.env.FACTORY_GCP_PROJECT;
  if (!projectId) throw new Error('FACTORY_GCP_PROJECT environment variable is not set');

  const region = process.env.FACTORY_GCP_REGION;
  if (!region) throw new Error('FACTORY_GCP_REGION environment variable is not set');

  // L4: the job names the image by digest.
  const image = await pinnedArImage(imageUri, { client: opts.registry });
  const client = opts.client ?? new JobsClient();
  const parent = `projects/${projectId}/locations/${region}`;
  const jobName = jobNameOf(agentId);
  const mindBucket =
    process.env.FACTORY_MIND_BUCKET ?? process.env.MEMORY_STORE_URI ?? `factory-prod-mind-${projectId}`;

  const baseEnv: EnvVar[] = [
    { name: 'AGENT_ID', value: agentId },
    ...agentEnvironment(mindBucket, memoryPrefix, launchEnv),
  ];

  // S1: gatekeeper-held secrets are injected at egress by gatekeeper-egress, never into the container.
  const secretEnv: EnvVar[] = agentContainerSecrets(secrets ?? []).map((rawSecret) => {
    const bare = secretName(rawSecret);
    return {
      name: bare.replace(/[^a-zA-Z0-9_]/g, '_').toUpperCase(),
      valueSource: {
        secretKeyRef: {
          secret: resolveGcpSecretId(rawSecret),
          version: 'latest',
        },
      },
    };
  });

  const vpcNetwork = process.env.FACTORY_GCP_VPC_NETWORK;
  const agentsSubnet = process.env.FACTORY_GCP_AGENTS_SUBNET;

  const room = opts.workspace ? workspaceSize() : undefined; // RT10

  const job: Job = {
    labels: {
      'factory-component': 'agent',
      'factory-agent-id': agentId,
    },
    template: {
      template: {
        serviceAccount: serviceAccountEmail,
        maxRetries: 0,
        timeout: { seconds: 3600 },
        ...(vpcNetwork && agentsSubnet
          ? {
              vpcAccess: {
                networkInterfaces: [
                  {
                    network: vpcNetwork,
                    subnetwork: agentsSubnet,
                    tags: ['factory-agent'], // the landing zone's agent firewall rules target this tag
                  },
                ],
                egress: 'ALL_TRAFFIC' as const,
              },
            }
          : {}),
        containers: [
          {
            image,
            name: 'worker',
            resources: {
              limits: {
                cpu: room ? String(room.cpuUnits / 1024) : '1000m',
                memory: room ? `${room.memoryMiB}Mi` : '512Mi',
              },
            },
            env: [...baseEnv, ...secretEnv],
          },
        ],
      },
    },
  };

  try {
    const [operation] = await client.createJob({ parent, jobId: jobName, job });
    await operation.promise();
  } catch (err: unknown) {
    const code = (err as { code?: number }).code;
    if (code === 6) {
      const fullName = `${parent}/jobs/${jobName}`;
      const [operation] = await client.updateJob({ job: { name: fullName, ...job } });
      await operation.promise();
    } else {
      throw err;
    }
  }

  return jobName;
}

/**
 * Deletes the Cloud Run Job for a purged agent. Ignores 404 (NOT_FOUND / gRPC code 5).
 */
export async function deleteAgentJob(
  agentId: string,
  opts: { client?: Pick<JobsClient, 'deleteJob'> } = {},
): Promise<string[]> {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(agentId)) {
    throw new Error(`Invalid agent ID for Cloud Run Job deletion: ${agentId}`);
  }
  const projectId = process.env.FACTORY_GCP_PROJECT;
  const region = process.env.FACTORY_GCP_REGION;
  if (!projectId || !region) throw new Error('FACTORY_GCP_PROJECT and FACTORY_GCP_REGION must be set');

  const client = opts.client ?? new JobsClient();
  const fullName = `projects/${projectId}/locations/${region}/jobs/${jobNameOf(agentId)}`;
  try {
    const [op] = await client.deleteJob({ name: fullName });
    await op.promise();
    return [fullName];
  } catch (err: unknown) {
    const code = (err as { code?: number }).code;
    if (code === 5 || code === 404) return [];
    throw err;
  }
}

export type CloudLoggingFetch = typeof fetch;

/**
 * Reads container log lines for one Cloud Run Job execution via Cloud Logging v2 REST API.
 * Throws `RunLogsUnavailableError` on provider failure so internal paths/details never leak.
 */
export async function readAgentRunLogs(
  agentId: string,
  executionHandle: string,
  opts: { cursor?: string; limit: number; fetch?: CloudLoggingFetch; getAccessToken?: () => Promise<string> },
): Promise<RunLogPage> {
  const projectId = process.env.FACTORY_GCP_PROJECT;
  if (!projectId) throw new RunLogsUnavailableError();
  const limit = Math.min(Math.max(1, Math.floor(opts.limit || 200)), 1000);
  const execShort = executionHandle.split('/').pop() || executionHandle;
  if (!/^[A-Za-z0-9-]+$/.test(execShort) || !/^[A-Za-z0-9-]+$/.test(agentId)) throw new RunLogsUnavailableError();
  const jobName = parseJobMap(process.env.FACTORY_CLOUDRUN_JOBS)[agentId] || jobNameOf(agentId);
  const filter = `resource.type="cloud_run_job" AND resource.labels.job_name="${jobName}" AND labels."run.googleapis.com/execution_name"="${execShort}"`;
  const fetchFn = opts.fetch ?? fetch;
  try {
    const token = opts.getAccessToken
      ? await opts.getAccessToken()
      : await (async () => {
          const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/logging.read'] });
          const c = await auth.getClient();
          const t = await c.getAccessToken();
          const v = typeof t === 'string' ? t : t?.token;
          if (!v) throw new Error('no token');
          return v;
        })();
    const res = await fetchFn('https://logging.googleapis.com/v2/entries:list', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        resourceNames: [`projects/${projectId}`],
        filter,
        orderBy: 'timestamp asc',
        pageSize: limit,
        ...(opts.cursor ? { pageToken: opts.cursor } : {}),
      }),
    });
    if (!res.ok) throw new Error(`logging ${res.status}`);
    const data = (await res.json()) as {
      entries?: Array<{ timestamp?: string; receiveTimestamp?: string; textPayload?: string; jsonPayload?: unknown }>;
      nextPageToken?: string;
    };
    const lines: RunLogLine[] = (data.entries ?? []).map((e) => ({
      ts: e.timestamp ?? e.receiveTimestamp ?? new Date().toISOString(),
      message: typeof e.textPayload === 'string' ? e.textPayload : e.jsonPayload ? JSON.stringify(e.jsonPayload) : '',
    }));
    return { lines, ...(data.nextPageToken ? { nextCursor: data.nextPageToken } : {}) };
  } catch {
    throw new RunLogsUnavailableError();
  }
}
