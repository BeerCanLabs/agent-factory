/**
 * GCP IAM provisioning for dynamic Factory agents.
 * Equivalent to packages/property-manager/src/aws/iam.ts.
 */

import { createHash } from 'node:crypto';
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

/**
 * The account name of an agent or an add-on (Google Cloud allows 30 characters: lowercase letters, digits and hyphens). An id that
 * fits is used as it is; any other is hashed, never cut, under a prefix no fitting id can produce.
 */
function accountIdOf(kind: 'agent' | 'addon', id: string): string {
  const name = `factory-${kind}-${id}`;
  if (/^[a-z0-9-]{0,29}[a-z0-9]$/.test(name)) return name;
  return `factory-${kind}x-${createHash('sha256').update(id).digest('hex').slice(0, 15)}`;
}

/** Where an identity and the memory are. These accounts may live in a project of their own; the rest is the factory's. */
function placeOf(kind: 'agent' | 'addon', id: string) {
  const projectId = process.env.FACTORY_GCP_PROJECT;
  if (!projectId) throw new Error('FACTORY_GCP_PROJECT environment variable is not set');
  const accountId = accountIdOf(kind, id);
  const identityProject = process.env.FACTORY_GCP_AGENT_IDENTITY_PROJECT || projectId;
  return {
    projectId,
    accountId,
    accounts: `https://iam.googleapis.com/v1/projects/${identityProject}/serviceAccounts`,
    saEmail: `${accountId}@${identityProject}.iam.gserviceaccount.com`,
    mindBucket: (process.env.FACTORY_MIND_BUCKET ?? `factory-prod-mind-${projectId}`).replace(/^gcs:\/\/|^gs:\/\//, ''),
  };
}

/**
 * Provisions a dedicated GCP Service Account for a dynamically-deployed agent
 * and grants it:
 * - roles/storage.objectAdmin on its own folder of the mind bucket (unless `memory: false`, for helper compute)
 * - roles/secretmanager.secretAccessor on each non-gatekeeper-held container secret (S1)
 */
export async function provisionAgentServiceAccount(
  agentId: string,
  secrets: string[],
  opts: { client?: GcpIamRequestClient; memory?: boolean; memoryPrefix?: string } = {},
): Promise<string> {
  const { projectId, accountId, accounts, saEmail, mindBucket } = placeOf('agent', agentId);
  const client = opts.client ?? (await getAuthClient());

  await createAccount(client, accounts, accountId, `Factory Agent: ${agentId}`);
  if (opts.memory !== false) await grantFolder(client, mindBucket, opts.memoryPrefix ?? agentId, saEmail);

  // S1: gatekeeper-held secrets are never injected into the container, so the agent SA is never granted them.
  const containerSecrets = agentContainerSecrets(secrets ?? []);
  for (const rawSecret of containerSecrets) {
    const secretId = resolveGcpSecretId(rawSecret);
    await grantSecretAccess(client, projectId, secretId, saEmail);
  }

  return saEmail;
}

/** Removes an agent's grants on the mind bucket and deletes its service account. What is already gone is ignored. */
export async function deleteAgentServiceAccount(
  agentId: string,
  opts: { client?: GcpIamRequestClient; memoryPrefix?: string } = {},
): Promise<string[]> {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(agentId)) throw new Error(`Invalid agent ID for Service Account deletion: ${agentId}`);
  const { accounts, saEmail, mindBucket } = placeOf('agent', agentId);
  const client = opts.client ?? (await getAuthClient());
  // The bucket's own policy held the grant before agents had folders.
  await dropGrants(client, saEmail, [folderUrl(mindBucket, opts.memoryPrefix ?? agentId), bucketUrl(mindBucket)]);
  return deleteAccount(client, accounts, saEmail);
}

/** §6.20 AS4: an add-on's own account. It may use `addons/<name>/` in the add-on bucket and holds no other grant. */
export async function provisionAddonServiceAccount(name: string, bucket: string, opts: { client?: GcpIamRequestClient } = {}): Promise<string> {
  const { accountId, accounts, saEmail } = placeOf('addon', name);
  const client = opts.client ?? (await getAuthClient());
  await createAccount(client, accounts, accountId, `Factory add-on: ${name}`);
  await grantFolder(client, bucket, `addons/${name}`, saEmail);
  return saEmail;
}

export async function deleteAddonServiceAccount(name: string, bucket: string, opts: { client?: GcpIamRequestClient } = {}): Promise<void> {
  const { accounts, saEmail } = placeOf('addon', name);
  const client = opts.client ?? (await getAuthClient());
  await dropGrants(client, saEmail, [folderUrl(bucket, `addons/${name}`)]);
  await deleteAccount(client, accounts, saEmail);
}

async function createAccount(client: GcpIamRequestClient, accounts: string, accountId: string, displayName: string): Promise<void> {
  try {
    await client.request({ url: accounts, method: 'POST', data: { accountId, serviceAccount: { displayName, description: 'Created by the factory control plane' } } });
  } catch (err: unknown) {
    if (httpStatus(err) !== 409) throw err;
  }
}

async function deleteAccount(client: GcpIamRequestClient, accounts: string, saEmail: string): Promise<string[]> {
  try {
    await client.request({ url: `${accounts}/${saEmail}`, method: 'DELETE' });
    return [saEmail];
  } catch (err: unknown) {
    if (httpStatus(err) === 404) return [];
    throw err;
  }
}

/** Takes one account out of these storage policies and leaves everyone else in them. */
async function dropGrants(client: GcpIamRequestClient, saEmail: string, urls: string[]): Promise<void> {
  const member = `serviceAccount:${saEmail}`;
  for (const url of urls) {
    try {
      await updateStoragePolicy(client, url, (bindings) => {
        if (!bindings.some((b) => b.members?.includes(member))) return null;
        return bindings.map((b) => ({ ...b, members: (b.members ?? []).filter((m) => m !== member) })).filter((b) => b.members.length);
      });
    } catch (err: unknown) {
      if (httpStatus(err) !== 404) throw err;
    }
  }
}

type Binding = { role: string; members?: string[]; condition?: { title?: string; description?: string; expression?: string } };
type Policy = { version?: number; etag?: string; bindings?: Binding[] };

/** Google Cloud refuses to read, or write back, a policy that has conditions at any lower version. */
const POLICY_VERSION = 3;
const POLICY_ATTEMPTS = 6;

const httpStatus = (err: unknown): number | undefined => {
  const e = err as { response?: { status?: number }; code?: number };
  return e.response?.status ?? e.code;
};

/**
 * Changes one access policy without losing anyone else's part of it: the write carries the etag that was read, and a
 * policy that changed in between is read again. `change` returns the new bindings, or null when there is nothing to do.
 */
async function updatePolicy(
  read: () => Promise<Policy>,
  change: (bindings: Binding[]) => Binding[] | null,
  write: (policy: Policy) => Promise<unknown>,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const policy = await read();
    const bindings = change(policy.bindings ?? []);
    if (!bindings) return;
    try {
      await write({ ...policy, version: POLICY_VERSION, bindings });
      return;
    } catch (err) {
      const status = httpStatus(err);
      if ((status !== 409 && status !== 412) || attempt === POLICY_ATTEMPTS) throw err;
      await new Promise((r) => setTimeout(r, Math.random() * 100 * attempt));
    }
  }
}

const bucketUrl = (bucket: string) => `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}`;
const folderName = (prefix: string) => `${prefix.replace(/^\/+|\/+$/g, '')}/`;
const folderUrl = (bucket: string, prefix: string) => `${bucketUrl(bucket)}/managedFolders/${encodeURIComponent(folderName(prefix))}`;

const updateStoragePolicy = (client: GcpIamRequestClient, url: string, change: (bindings: Binding[]) => Binding[] | null) =>
  updatePolicy(
    async () => (await client.request({ url: `${url}/iam?optionsRequestedPolicyVersion=${POLICY_VERSION}`, method: 'GET' })).data ?? {},
    change,
    (policy) => client.request({ url: `${url}/iam`, method: 'PUT', data: policy }),
  );

/**
 * Gives an account one folder and nothing else in the bucket. It is a managed folder because a condition on the bucket's
 * policy cannot allow listing one prefix, and an agent lists its memory when it wakes.
 */
async function grantFolder(client: GcpIamRequestClient, bucket: string, prefix: string, saEmail: string): Promise<void> {
  if (folderName(prefix) === '/') throw new Error('an account needs a folder of its own');
  try {
    await client.request({ url: `${bucketUrl(bucket)}/managedFolders`, method: 'POST', data: { name: folderName(prefix) } });
  } catch (err: unknown) {
    if (httpStatus(err) !== 409) throw err;
  }
  const role = 'roles/storage.objectAdmin';
  const member = `serviceAccount:${saEmail}`;
  await updateStoragePolicy(client, folderUrl(bucket, prefix), (bindings) => {
    const own = bindings.filter((b) => b.role === role && !b.condition).flatMap((b) => b.members ?? []);
    if (own.includes(member)) return null;
    return [...bindings.filter((b) => b.role !== role || b.condition), { role, members: [...own, member] }];
  });
}

async function grantSecretAccess(
  client: GcpIamRequestClient,
  projectId: string,
  secretName: string,
  saEmail: string,
): Promise<void> {
  const url = `https://secretmanager.googleapis.com/v1/projects/${projectId}/secrets/${secretName}`;
  const role = 'roles/secretmanager.secretAccessor';
  const member = `serviceAccount:${saEmail}`;
  // A conditional binding is someone else's narrower grant: the agent never joins it.
  const isPlainAccessor = (b: Binding) => b.role === role && !b.condition;

  let unreadable = false;
  await updatePolicy(
    async () => {
      try {
        return (await client.request({ url: `${url}:getIamPolicy?options.requestedPolicyVersion=${POLICY_VERSION}`, method: 'GET' })).data ?? {};
      } catch {
        unreadable = true;
        return {};
      }
    },
    (bindings) => {
      const members = bindings.filter(isPlainAccessor).flatMap((b) => b.members ?? []);
      if (unreadable || members.includes(member)) return null;
      return [...bindings.filter((b) => !isPlainAccessor(b)), { role, members: [...members, member] }];
    },
    (policy) => client.request({ url: `${url}:setIamPolicy`, method: 'POST', data: { policy } }),
  );
}
