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
 * The agent's own account name (Google Cloud allows 30 characters: lowercase letters, digits and hyphens). An id that
 * fits is used as it is; any other is hashed, never cut, under a prefix no fitting id can produce.
 */
function agentAccountId(agentId: string): string {
  const name = `factory-agent-${agentId}`;
  if (/^[a-z0-9-]{0,29}[a-z0-9]$/.test(name)) return name;
  return `factory-agentx-${createHash('sha256').update(agentId).digest('hex').slice(0, 15)}`;
}

/**
 * Provisions a dedicated GCP Service Account for a dynamically-deployed agent
 * and grants it:
 * - roles/storage.objectAdmin on the mind bucket (scoped to its own prefix)
 * - roles/secretmanager.secretAccessor on each non-gatekeeper-held container secret (S1)
 */
export async function provisionAgentServiceAccount(
  agentId: string,
  secrets: string[],
  opts: { client?: GcpIamRequestClient } = {},
): Promise<string> {
  const projectId = process.env.FACTORY_GCP_PROJECT;
  if (!projectId) throw new Error('FACTORY_GCP_PROJECT environment variable is not set');

  const mindBucket = (process.env.FACTORY_MIND_BUCKET ?? `factory-prod-mind-${projectId}`).replace(
    /^gcs:\/\/|^gs:\/\//,
    '',
  );
  const saAccountId = agentAccountId(agentId);
  // Agent accounts may live in a project of their own; buckets and secrets stay in the factory's.
  const identityProject = process.env.FACTORY_GCP_AGENT_IDENTITY_PROJECT || projectId;
  const saEmail = `${saAccountId}@${identityProject}.iam.gserviceaccount.com`;

  const client = opts.client ?? (await getAuthClient());

  try {
    await client.request({
      url: `https://iam.googleapis.com/v1/projects/${identityProject}/serviceAccounts`,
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
    if (httpStatus(err) !== 409) {
      throw err;
    }
  }

  await setStorageBucketIamBinding(client, mindBucket, saEmail, agentId);

  // S1: gatekeeper-held secrets are never injected into the container, so the agent SA is never granted them.
  const containerSecrets = agentContainerSecrets(secrets ?? []);
  for (const rawSecret of containerSecrets) {
    const secretId = resolveGcpSecretId(rawSecret);
    await grantSecretAccess(client, projectId, secretId, saEmail);
  }

  return saEmail;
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

async function setStorageBucketIamBinding(
  client: GcpIamRequestClient,
  bucket: string,
  saEmail: string,
  agentId: string,
): Promise<void> {
  const url = `https://storage.googleapis.com/storage/v1/b/${bucket}/iam`;
  const condTitle = `own-mind-prefix-${agentId}`;
  const own: Binding = {
    role: 'roles/storage.objectAdmin',
    members: [`serviceAccount:${saEmail}`],
    condition: {
      title: condTitle,
      description: `Agent ${agentId} can only access its own mind prefix`,
      expression: `resource.name.startsWith("projects/_/buckets/${bucket}/objects/${agentId}/")`,
    },
  };

  await updatePolicy(
    async () => (await client.request({ url: `${url}?optionsRequestedPolicyVersion=${POLICY_VERSION}`, method: 'GET' })).data ?? {},
    (bindings) => [...bindings.filter((b) => b.condition?.title !== condTitle), own],
    (policy) => client.request({ url, method: 'PUT', data: policy }),
  );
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
