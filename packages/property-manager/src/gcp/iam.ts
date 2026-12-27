/**
 * GCP IAM provisioning for dynamic Factory agents.
 * Equivalent to packages/property-manager/src/aws/iam.ts.
 */

import { GoogleAuth } from 'google-auth-library';
import { agentContainerSecrets } from '../aws/gatekeeper-held.js';
import { resolveGcpSecretId } from './cloudrun.js';

const auth = new GoogleAuth({
  scopes: [
    'https://www.googleapis.com/auth/cloud-platform',
    'https://www.googleapis.com/auth/iam',
  ],
});

export type GcpIamRequestClient = {
  request(opts: { url: string; method: string; data?: unknown }): Promise<{ data?: any }>;
};

async function getAuthClient(): Promise<GcpIamRequestClient> {
  return (await auth.getClient()) as unknown as GcpIamRequestClient;
}

export function gcpAgentServiceAccountId(agentId: string): string {
  return `factory-agent-${agentId}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .slice(0, 30)
    .replace(/-+$/, '');
}

/**
 * Provisions a dedicated GCP Service Account for a dynamically-deployed agent
 * and grants it:
 * - roles/storage.objectAdmin on the mind bucket (scoped to its own prefix, unless `memory: false` for helper compute)
 * - roles/secretmanager.secretAccessor on each non-gatekeeper-held container secret (S1)
 */
export async function provisionAgentServiceAccount(
  agentId: string,
  secrets: string[],
  opts: { client?: GcpIamRequestClient; memory?: boolean; memoryPrefix?: string } = {},
): Promise<string> {
  const projectId = process.env.FACTORY_GCP_PROJECT;
  if (!projectId) throw new Error('FACTORY_GCP_PROJECT environment variable is not set');

  const mindBucket = (process.env.FACTORY_MIND_BUCKET ?? `factory-prod-mind-${projectId}`).replace(
    /^gcs:\/\/|^gs:\/\//,
    '',
  );
  const saAccountId = gcpAgentServiceAccountId(agentId);
  const saEmail = `${saAccountId}@${projectId}.iam.gserviceaccount.com`;

  const client = opts.client ?? (await getAuthClient());

  try {
    await client.request({
      url: `https://iam.googleapis.com/v1/projects/${projectId}/serviceAccounts`,
      method: 'POST',
      data: {
        accountId: saAccountId,
        serviceAccount: {
          displayName: `Factory Agent: ${agentId}`,
          description: `Dynamically provisioned SA for agent ${agentId}`,
        },
      },
    });
  } catch (err: unknown) {
    const status = (err as { response?: { status?: number }; code?: number }).response?.status ?? (err as { code?: number }).code;
    if (status !== 409) {
      throw err;
    }
  }

  if (opts.memory !== false) {
    await setStorageBucketIamBinding(client, mindBucket, saEmail, opts.memoryPrefix ?? agentId);
  }

  // S1: gatekeeper-held secrets are never injected into the container, so the agent SA is never granted them.
  const containerSecrets = agentContainerSecrets(secrets ?? []);
  for (const rawSecret of containerSecrets) {
    const secretId = resolveGcpSecretId(rawSecret);
    await grantSecretAccess(client, projectId, secretId, saEmail);
  }

  return saEmail;
}

/**
 * Removes an agent's mind-bucket IAM binding and deletes its dedicated Service Account. Ignores 404.
 */
export async function deleteAgentServiceAccount(
  agentId: string,
  opts: { client?: GcpIamRequestClient; memoryPrefix?: string } = {},
): Promise<string[]> {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(agentId)) {
    throw new Error(`Invalid agent ID for Service Account deletion: ${agentId}`);
  }
  const projectId = process.env.FACTORY_GCP_PROJECT;
  if (!projectId) throw new Error('FACTORY_GCP_PROJECT environment variable is not set');
  const mindBucket = (process.env.FACTORY_MIND_BUCKET ?? `factory-prod-mind-${projectId}`).replace(
    /^gcs:\/\/|^gs:\/\//,
    '',
  );
  const saAccountId = gcpAgentServiceAccountId(agentId);
  const saEmail = `${saAccountId}@${projectId}.iam.gserviceaccount.com`;
  const client = opts.client ?? (await getAuthClient());
  const member = `serviceAccount:${saEmail}`;
  const cleanPrefix = (opts.memoryPrefix ?? agentId).replace(/^\/+|\/+$/g, '');
  const folderName = `${cleanPrefix}/`;
  const encodedBucket = encodeURIComponent(mindBucket);
  const encodedFolder = encodeURIComponent(folderName);

  // Remove Managed Folder binding (ignoring 404 if absent).
  try {
    const mfUrl = `https://storage.googleapis.com/storage/v1/b/${encodedBucket}/managedFolders/${encodedFolder}/iam`;
    const { data: currentPolicy } = await client.request({ url: mfUrl, method: 'GET' });
    const bindings = (currentPolicy?.bindings ?? []) as Array<{ role: string; members?: string[]; condition?: { title?: string } }>;
    const filtered = bindings
      .map((b) => ({ ...b, members: (b.members ?? []).filter((m) => m !== member) }))
      .filter((b) => b.members.length > 0);
    if (JSON.stringify(filtered) !== JSON.stringify(bindings)) {
      await client.request({
        url: mfUrl,
        method: 'PUT',
        data: { ...currentPolicy, version: 3, bindings: filtered },
      });
    }
  } catch (err: unknown) {
    const status = (err as { response?: { status?: number }; code?: number }).response?.status ?? (err as { code?: number }).code;
    if (status !== 404) throw err;
  }

  // Also clean up any legacy bucket-level conditional binding if present.
  try {
    const bUrl = `https://storage.googleapis.com/storage/v1/b/${encodedBucket}/iam`;
    const { data: currentPolicy } = await client.request({ url: bUrl, method: 'GET' });
    const bindings = (currentPolicy?.bindings ?? []) as Array<{ role: string; members?: string[]; condition?: { title?: string } }>;
    const filtered = bindings
      .map((b) => ({ ...b, members: (b.members ?? []).filter((m) => m !== member) }))
      .filter((b) => b.members.length > 0);
    if (JSON.stringify(filtered) !== JSON.stringify(bindings)) {
      await client.request({
        url: bUrl,
        method: 'PUT',
        data: { ...currentPolicy, version: 3, bindings: filtered },
      });
    }
  } catch (err: unknown) {
    const status = (err as { response?: { status?: number }; code?: number }).response?.status ?? (err as { code?: number }).code;
    if (status !== 404) throw err;
  }

  try {
    await client.request({
      url: `https://iam.googleapis.com/v1/projects/${projectId}/serviceAccounts/${saEmail}`,
      method: 'DELETE',
    });
    return [saEmail];
  } catch (err: unknown) {
    const status = (err as { response?: { status?: number }; code?: number }).response?.status ?? (err as { code?: number }).code;
    if (status === 404) return [];
    throw err;
  }
}

async function setStorageBucketIamBinding(
  client: GcpIamRequestClient,
  bucket: string,
  saEmail: string,
  prefix: string,
): Promise<void> {
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, '');
  const folderName = `${cleanPrefix}/`;
  const encodedBucket = encodeURIComponent(bucket);
  const encodedFolder = encodeURIComponent(folderName);

  // GCS Managed Folders allow prefix-scoped storage.objects.list (bucket-level resource.name conditions deny list).
  try {
    await client.request({
      url: `https://storage.googleapis.com/storage/v1/b/${encodedBucket}/managedFolders`,
      method: 'POST',
      data: { name: folderName },
    });
  } catch (err: unknown) {
    const status = (err as { response?: { status?: number }; code?: number }).response?.status ?? (err as { code?: number }).code;
    if (status !== 409) throw err;
  }

  const iamUrl = `https://storage.googleapis.com/storage/v1/b/${encodedBucket}/managedFolders/${encodedFolder}/iam`;
  const { data: currentPolicy } = await client.request({
    url: iamUrl,
    method: 'GET',
  });

  const member = `serviceAccount:${saEmail}`;
  const bindings = (currentPolicy?.bindings ?? []) as Array<{ role: string; members?: string[]; condition?: { title?: string } }>;
  const existingAdmin = bindings.find((b) => b.role === 'roles/storage.objectAdmin' && !b.condition);
  if (existingAdmin?.members?.includes(member)) {
    return;
  }

  const otherBindings = bindings.filter((b) => !(b.role === 'roles/storage.objectAdmin' && !b.condition));
  const updatedPolicy = {
    ...currentPolicy,
    version: 3,
    bindings: [
      ...otherBindings,
      {
        role: 'roles/storage.objectAdmin',
        members: [...(existingAdmin?.members ?? []), member],
      },
    ],
  };

  await client.request({
    url: iamUrl,
    method: 'PUT',
    data: updatedPolicy,
  });
}

async function grantSecretAccess(
  client: GcpIamRequestClient,
  projectId: string,
  secretName: string,
  saEmail: string,
): Promise<void> {
  const secretResource = `projects/${projectId}/secrets/${secretName}`;

  let currentPolicy: { version?: number; bindings?: Array<{ role: string; members: string[] }> } = {
    bindings: [],
  };
  try {
    const { data } = await client.request({
      url: `https://secretmanager.googleapis.com/v1/${secretResource}:getIamPolicy`,
      method: 'GET',
    });
    if (data) currentPolicy = data;
  } catch {
    return;
  }

  const existingBinding = currentPolicy.bindings?.find(
    (b) => b.role === 'roles/secretmanager.secretAccessor',
  );
  const member = `serviceAccount:${saEmail}`;
  if (existingBinding?.members?.includes(member)) {
    return;
  }

  const updatedPolicy = {
    version: 1,
    bindings: [
      ...(currentPolicy.bindings ?? []).filter((b) => b.role !== 'roles/secretmanager.secretAccessor'),
      {
        role: 'roles/secretmanager.secretAccessor',
        members: [...(existingBinding?.members ?? []), member],
      },
    ],
  };

  await client.request({
    url: `https://secretmanager.googleapis.com/v1/${secretResource}:setIamPolicy`,
    method: 'POST',
    data: { policy: updatedPolicy },
  });
}
