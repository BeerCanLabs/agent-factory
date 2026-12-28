/**
 * Which part of the memory store one container may use, and the short-lived access that is limited to it (§6.18 RT9, §6.6).
 *
 * An agent's own storage grant covers its whole folder. That is too wide for a container that works for one team, and there
 * is no grant at all on a container that is not one agent's yet. Both ask the control plane for access to one folder:
 *   - AWS: `sts:AssumeRole` on FACTORY_MEMORY_ACCESS_ROLE_ARN with a session policy that names the one folder;
 *   - Google Cloud: the control plane's own token, downscoped to the one folder (a Credential Access Boundary);
 *   - a folder store (Docker Compose, local): the runtime mounts that folder and no other, so there is no credential.
 *
 * Team folders are `.teams/<agent's folder>/<team>/`. An agent's folder never starts with a dot (`checkMindPrefix`), so no
 * grant that names an agent's folder reaches a team's, on any cloud and for any agent.
 */
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { GoogleAuth } from 'google-auth-library';
import type { StorageAccess } from '@beercanlabs/factory-hydrate';
import { AWS_SDK_TIMEOUT_MS, sendWithSdkTimeout } from './aws/sdk-timeout.js';
import { checkMindPrefix, MindPrefixRefusedError } from './mind-prefix.js';

const TEAM_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const isTeamId = (id: unknown): id is string => typeof id === 'string' && TEAM_ID.test(id);

/** The folder one job may use: the agent's own, or one team's. */
export function memoryFolder(agentPrefix: string, teamId?: string): string {
  const own = checkMindPrefix(agentPrefix);
  if (teamId === undefined) return own;
  if (!isTeamId(teamId)) throw new MindPrefixRefusedError(`invalid team id ${JSON.stringify(teamId)}`);
  return `.teams/${own}/${teamId}`;
}

/** `prefix`: the folder. `access`: what opens it, absent where the runtime mounts the folder. */
export type MemoryAccess = { prefix: string; uri?: string; access?: StorageAccess };

/** The store needs a credential limited to one folder and this deployment cannot make one. Nothing wider is handed out. */
export class MemoryAccessUnavailableError extends Error {
  name = 'MemoryAccessUnavailableError';
}

export type MemoryAccessOptions = {
  /** The agent's folder when it is not its id. */
  memoryPrefix?: string;
  env?: NodeJS.ProcessEnv;
  sts?: Pick<STSClient, 'send'>;
  /** Google Cloud: the control plane's own token and when it ends. */
  sourceToken?: () => Promise<{ token: string; expiresAt?: number }>;
  fetch?: typeof fetch;
};

/** Objects in `<bucket>/<folder>/` and the listing of that folder, nothing else. */
export function folderPolicyDocument(bucket: string, folder: string): string {
  return JSON.stringify({
    Version: '2012-10-17',
    Statement: [
      { Effect: 'Allow', Action: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject', 's3:AbortMultipartUpload'], Resource: [`arn:aws:s3:::${bucket}/${folder}/*`] },
      { Effect: 'Allow', Action: ['s3:ListBucket'], Resource: [`arn:aws:s3:::${bucket}`], Condition: { StringLike: { 's3:prefix': [`${folder}/`, `${folder}/*`] } } },
    ],
  });
}

/** Google Cloud's form of the same limit. */
export function folderAccessBoundary(bucket: string, folder: string): unknown {
  return {
    accessBoundary: {
      accessBoundaryRules: [
        {
          availableResource: `//storage.googleapis.com/projects/_/buckets/${bucket}`,
          availablePermissions: ['inRole:roles/storage.objectAdmin'],
          availabilityCondition: {
            expression: `resource.name.startsWith('projects/_/buckets/${bucket}/objects/${folder}/') || api.getAttribute('storage.googleapis.com/objectListPrefix', '').startsWith('${folder}/')`,
          },
        },
      ],
    },
  };
}

function storeUri(env: NodeJS.ProcessEnv): { kind: 's3' | 'gcs'; bucket: string; uri: string } | undefined {
  const raw = env.MEMORY_STORE_URI || (env.FACTORY_MIND_BUCKET ? (env.FACTORY_MIND_BUCKET.includes('://') ? env.FACTORY_MIND_BUCKET : `s3://${env.FACTORY_MIND_BUCKET}`) : '');
  if (!raw) return undefined;
  const m = /^(s3|gs|gcs):\/\/([a-z0-9][a-z0-9._-]{1,220}[a-z0-9])\/?$/.exec(raw);
  if (!m) throw new MemoryAccessUnavailableError('the memory store is not a bucket access can be limited in');
  return { kind: m[1] === 's3' ? 's3' : 'gcs', bucket: m[2]!, uri: raw };
}

let defaultSts: STSClient | undefined;
let defaultAuth: GoogleAuth | undefined;

async function controlPlaneToken(): Promise<{ token: string; expiresAt?: number }> {
  defaultAuth ??= new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
  const client = await defaultAuth.getClient();
  const token = (await client.getAccessToken()).token;
  if (!token) throw new Error('no access token for the control plane');
  return { token, ...(client.credentials.expiry_date ? { expiresAt: client.credentials.expiry_date } : {}) };
}

/** Access to one agent's memory, or with `teamId` to that team's part of it and nothing else. */
export async function scopedMemoryAccess(agentId: string, teamId?: string, opts: MemoryAccessOptions = {}): Promise<MemoryAccess> {
  const env = opts.env ?? process.env;
  const prefix = memoryFolder(opts.memoryPrefix ?? agentId, teamId);
  const store = storeUri(env);
  if (!store) return { prefix };
  if (store.kind === 's3') {
    const role = env.FACTORY_MEMORY_ACCESS_ROLE_ARN;
    if (!role) throw new MemoryAccessUnavailableError('FACTORY_MEMORY_ACCESS_ROLE_ARN is not set');
    const sts = opts.sts ?? (defaultSts ??= new STSClient({}));
    const command = new AssumeRoleCommand({
      RoleArn: role,
      RoleSessionName: `memory-${agentId.replace(/[^\w+=,.@-]/g, '-')}`.slice(0, 64),
      Policy: folderPolicyDocument(store.bucket, prefix),
      DurationSeconds: 3600,
    });
    const { Credentials: c } = await sendWithSdkTimeout('AssumeRole', (abortSignal) => sts.send(command, { abortSignal }), AWS_SDK_TIMEOUT_MS);
    if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) throw new Error('AssumeRole returned no credentials');
    return {
      prefix,
      uri: store.uri,
      access: { kind: 'aws', accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken, expiresAt: (c.Expiration ?? new Date(Date.now() + 3_600_000)).toISOString() },
    };
  }
  const source = await (opts.sourceToken ?? controlPlaneToken)();
  const res = await (opts.fetch ?? fetch)('https://sts.googleapis.com/v1/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      subject_token: source.token,
      options: JSON.stringify(folderAccessBoundary(store.bucket, prefix)),
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`token exchange failed: ${res.status}`);
  const got = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!got.access_token || got.access_token === source.token) throw new Error('token exchange returned no limited token');
  const until = got.expires_in ? Date.now() + got.expires_in * 1000 : (source.expiresAt ?? Date.now() + 10 * 60_000);
  return { prefix, uri: store.uri, access: { kind: 'gcp', token: got.access_token, expiresAt: new Date(until).toISOString() } };
}
