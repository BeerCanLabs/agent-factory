import { ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { AWS_SDK_TIMEOUT_MS, sendWithSdkTimeout } from "./sdk-timeout.js";
import {
  IAMClient,
  CreateRoleCommand,
  DeleteRoleCommand,
  DeleteRolePolicyCommand,
  DetachRolePolicyCommand,
  GetRoleCommand,
  GetRolePolicyCommand,
  ListAttachedRolePoliciesCommand,
  ListRolePoliciesCommand,
  ListRolesCommand,
  PutRolePermissionsBoundaryCommand,
  PutRolePolicyCommand,
} from "@aws-sdk/client-iam";
import { DescribeTaskDefinitionCommand, ECSClient } from "@aws-sdk/client-ecs";
import { agentContainerSecrets } from "./gatekeeper-held.js";
import { checkMindPrefix, MindPrefixRefusedError } from "../mind-prefix.js";
import { IdentityStatusUnavailableError, type AgentIdentityStatus } from "../runtime.js";

export { checkMindPrefix };

/** The task role's mind policy. Scoped to the agent's own prefix in the factory's one mind bucket (§6.6, E6). */
export const MIND_POLICY = "MindPersistenceAccess";
const TASK_ROLE_PREFIX = "AgentTaskRole-";
/** E5, M1 (GAP-263): model calls go through the gatekeeper-egress. Direct Bedrock grants, revoked on deploy and at start. */
export const DIRECT_MODEL_INLINE_POLICIES = ["BedrockConverseAccess"];
export const DIRECT_MODEL_MANAGED_POLICIES = ["AgentBedrockModelInvocation", "AmazonBedrockFullAccess", "AmazonBedrockLimitedAccess"];

/**
 * agent-factory #561: the permissions boundary every agent role carries (landing zone FACTORY_AGENT_ROLE_BOUNDARY_ARN).
 * The control plane may create, write or pass an agent role only while it carries this boundary, so no inline policy
 * written here can grant more than the boundary allows. Unset (compose, tests, an older landing zone): no boundary.
 */
export function agentRoleBoundaryArn(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = (env.FACTORY_AGENT_ROLE_BOUNDARY_ARN ?? "").trim();
  if (!raw) return undefined;
  if (!/^arn:aws[a-z-]*:iam::[0-9]{12}:policy\/[A-Za-z0-9+=,.@_\/-]+$/.test(raw)) {
    throw new Error(`FACTORY_AGENT_ROLE_BOUNDARY_ARN is not an IAM policy ARN: ${JSON.stringify(raw)}`);
  }
  return raw;
}

/** Puts the boundary on an existing role that lacks it, before any policy is written to it. */
async function ensureBoundary(client: Pick<IAMClient, "send">, roleName: string, current: string | undefined, boundary: string | undefined): Promise<void> {
  if (!boundary || current === boundary) return;
  await client.send(new PutRolePermissionsBoundaryCommand({ RoleName: roleName, PermissionsBoundary: boundary }));
}

const isNoSuchEntity = (err: any) =>
  err?.name === "NoSuchEntityException" || err?.name === "NoSuchEntity" || err?.Code === "NoSuchEntity";

/** The mind bucket's name: from FACTORY_MIND_BUCKET (bare name or s3:// URI). Never a wildcard. */
export function mindBucketName(env: NodeJS.ProcessEnv = process.env): string {
  const raw = (env.FACTORY_MIND_BUCKET ?? "").replace(/^s3:\/\//, "").replace(/\/.*$/, "");
  if (!raw || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(raw)) {
    throw new Error("FACTORY_MIND_BUCKET must name the mind bucket to scope an agent task role to its own prefix");
  }
  return raw;
}

/** Objects under `<bucket>/<prefix>/`; listing `<prefix>/` only (the bare prefix would also list `<prefix>-backups/`). */
export function mindPolicyDocument(bucket: string, prefix: string): string {
  checkMindPrefix(prefix);
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Sid: "OwnMindObjects",
        Effect: "Allow",
        Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"],
        Resource: [`arn:aws:s3:::${bucket}/${prefix}/*`],
      },
      {
        Sid: "ListOwnMindOnly",
        Effect: "Allow",
        Action: ["s3:ListBucket"],
        Resource: [`arn:aws:s3:::${bucket}`],
        Condition: { StringLike: { "s3:prefix": [`${prefix}/`, `${prefix}/*`] } },
      },
    ],
  });
}

/** liveMindPrefix: MEMORY_PREFIX of the ACTIVE `agent-<id>` task definition. prefixHasObjects: key names only. */
export type MindProbe = {
  liveMindPrefix(agentId: string): Promise<{ found: boolean; prefix?: string }>;
  prefixHasObjects(bucket: string, prefix: string): Promise<boolean>;
};

let defaultProbeEcs: ECSClient | undefined;
let defaultProbeS3: S3Client | undefined;

export const awsMindProbe = (
  ecs?: Pick<ECSClient, 'send'>,
  s3?: Pick<S3Client, 'send'>,
  timeoutMs = AWS_SDK_TIMEOUT_MS,
): MindProbe => ({
  async liveMindPrefix(agentId) {
    const ecsClient = ecs ?? (defaultProbeEcs ??= new ECSClient({}));
    try {
      const r = await sendWithSdkTimeout(
        'DescribeTaskDefinition',
        (abortSignal) => ecsClient.send(new DescribeTaskDefinitionCommand({ taskDefinition: `agent-${agentId}` }), { abortSignal }),
        timeoutMs,
      );
      const env = (r.taskDefinition?.containerDefinitions ?? []).flatMap((c) => c.environment ?? []);
      const prefix = env.find((e) => e.name === "MEMORY_PREFIX")?.value;
      return { found: true, ...(prefix ? { prefix } : {}) };
    } catch (err: any) {
      if (err?.name === "ClientException" && /unable to describe task definition/i.test(String(err?.message))) return { found: false };
      throw err;
    }
  },
  async prefixHasObjects(bucket, prefix) {
    // #726: one SDK call (was an `aws s3api list-objects-v2 --max-keys 1` subprocess).
    const s3Client = s3 ?? (defaultProbeS3 ??= new S3Client({}));
    const page = await sendWithSdkTimeout(
      'ListObjectsV2',
      (abortSignal) => s3Client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: `${checkMindPrefix(prefix)}/`, MaxKeys: 1 }), { abortSignal }),
      timeoutMs,
    );
    return (page.KeyCount ?? 0) > 0;
  },
});

/** GAP-263: a prefix is the agent's if its live task definition uses it; otherwise it must hold no data. */
export async function assertMindPrefixOwned(agentId: string, bucket: string, prefix: string, probe: MindProbe): Promise<void> {
  checkMindPrefix(prefix);
  const live = await probe.liveMindPrefix(agentId);
  if (live.found && live.prefix === prefix) return;
  if (await probe.prefixHasObjects(bucket, prefix)) {
    throw new MindPrefixRefusedError(
      `mind prefix ${JSON.stringify(prefix)} already holds data that ${agentId} does not own (its task definition uses ${live.prefix ? JSON.stringify(live.prefix) : "no prefix"}); refusing to grant it`,
    );
  }
}

/** Absent grants are fine; any other failure throws. */
async function revokeDirectModelAccess(client: IAMClient, roleName: string): Promise<string[]> {
  const removed: string[] = [];
  for (const name of DIRECT_MODEL_INLINE_POLICIES) {
    try {
      await client.send(new DeleteRolePolicyCommand({ RoleName: roleName, PolicyName: name }));
      removed.push(name);
    } catch (err: any) {
      if (!isNoSuchEntity(err)) throw err;
    }
  }
  let marker: string | undefined;
  do {
    const page = await client.send(new ListAttachedRolePoliciesCommand({ RoleName: roleName, Marker: marker }));
    for (const p of page.AttachedPolicies ?? []) {
      if (!p.PolicyName || !p.PolicyArn || !DIRECT_MODEL_MANAGED_POLICIES.includes(p.PolicyName)) continue;
      try {
        await client.send(new DetachRolePolicyCommand({ RoleName: roleName, PolicyArn: p.PolicyArn }));
        removed.push(p.PolicyName);
      } catch (err: any) {
        if (!isNoSuchEntity(err)) throw err;
      }
    }
    marker = page.IsTruncated ? page.Marker : undefined;
  } while (marker);
  return removed;
}


async function setMindAccess(client: IAMClient, roleName: string, memory: { bucket: string; prefix: string } | false): Promise<void> {
  if (memory === false) {
    try {
      await client.send(new DeleteRolePolicyCommand({ RoleName: roleName, PolicyName: MIND_POLICY }));
    } catch (err: any) {
      if (!isNoSuchEntity(err)) throw err;
    }
    return;
  }
  await client.send(
    new PutRolePolicyCommand({ RoleName: roleName, PolicyName: MIND_POLICY, PolicyDocument: mindPolicyDocument(memory.bucket, memory.prefix) }),
  );
}

/** The role's current permissions boundary, or `null` when the role does not exist. */
async function roleBoundary(client: IAMClient, role: string): Promise<{ boundary?: string } | null> {
  try {
    const r = await client.send(new GetRoleCommand({ RoleName: role }));
    return { boundary: r.Role?.PermissionsBoundary?.PermissionsBoundaryArn };
  } catch (err: any) {
    if (isNoSuchEntity(err)) return null;
    throw err;
  }
}

export type ReconcileOutcome = "updated" | "no-role" | "mismatch" | "not-narrowed";

/**
 * GAP-263 migration of one registered agent's existing role. Always revokes direct model access. Narrows the mind grant
 * only when the live task definition uses the same prefix; otherwise leaves it (`mismatch`). Never creates a role.
 */
export async function reconcileAgentTaskRole(
  agentId: string,
  opts: { memoryPrefix?: string; narrow?: boolean; probe?: MindProbe } = {},
): Promise<{ role: string; outcome: ReconcileOutcome; revoked: string[]; detail?: string }> {
  const client = new IAMClient({});
  const role = `AgentTaskRole-${agentId}`;
  const existing = await roleBoundary(client, role);
  if (!existing) return { role, outcome: "no-role", revoked: [] };
  const prefix = opts.memoryPrefix ?? agentId;
  let outcome: ReconcileOutcome = "not-narrowed";
  let detail: string | undefined;
  if (opts.narrow !== false) {
    checkMindPrefix(prefix);
    const live = await (opts.probe ?? awsMindProbe()).liveMindPrefix(agentId);
    if (live.found && live.prefix === prefix) {
      await ensureBoundary(client, role, existing.boundary, agentRoleBoundaryArn());
      await setMindAccess(client, role, { bucket: mindBucketName(), prefix });
      outcome = "updated";
    } else {
      outcome = "mismatch";
      detail = live.found
        ? `record prefix ${JSON.stringify(prefix)} but task definition agent-${agentId} uses ${live.prefix ? JSON.stringify(live.prefix) : "no MEMORY_PREFIX"}; mind grant left unchanged`
        : `no ACTIVE task definition agent-${agentId}; mind grant left unchanged`;
    }
  }
  const revoked = await revokeDirectModelAccess(client, role);
  return { role, outcome, revoked, ...(detail ? { detail } : {}) };
}

function canonicalPolicy(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalPolicy).join(",")}]`;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonicalPolicy(obj[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function parseIamPolicyDocument(raw: string | undefined): unknown {
  if (!raw) return undefined;
  try {
    const trimmed = raw.trim();
    const decoded = trimmed.startsWith("{") ? trimmed : decodeURIComponent(trimmed);
    return JSON.parse(decoded);
  } catch {
    return undefined;
  }
}

async function listAllInlinePolicies(client: Pick<IAMClient, "send">, roleName: string): Promise<string[]> {
  const names: string[] = [];
  let marker: string | undefined;
  do {
    const page = await client.send(new ListRolePoliciesCommand({ RoleName: roleName, Marker: marker }));
    names.push(...(page.PolicyNames ?? []));
    marker = page.IsTruncated ? page.Marker : undefined;
  } while (marker);
  return names;
}

async function listAllAttachedPolicies(client: Pick<IAMClient, "send">, roleName: string): Promise<string[]> {
  const names: string[] = [];
  let marker: string | undefined;
  do {
    const page = await client.send(new ListAttachedRolePoliciesCommand({ RoleName: roleName, Marker: marker }));
    for (const p of page.AttachedPolicies ?? []) {
      if (p.PolicyName) names.push(p.PolicyName);
    }
    marker = page.IsTruncated ? page.Marker : undefined;
  } while (marker);
  return names;
}

/**
 * KPF F6 (#607): inspects `AgentTaskRole-<agentId>` (existence, permissions boundary, canonical inline
 * `MindPersistenceAccess` match, direct model grants, and unexpected policies). Throws `IdentityStatusUnavailableError`
 * on IAM or config errors so AWS ARNs never leave this boundary.
 */
export async function readAgentTaskRole(
  agentId: string,
  opts: { memoryPrefix?: string; memory?: boolean; client?: Pick<IAMClient, "send"> } = {},
): Promise<AgentIdentityStatus> {
  const client = opts.client ?? new IAMClient({});
  const roleName = `${TASK_ROLE_PREFIX}${agentId}`;
  let expectedBoundary: string | undefined;
  try {
    expectedBoundary = agentRoleBoundaryArn();
  } catch {
    throw new IdentityStatusUnavailableError();
  }

  let roleArn = roleName;
  let actualBoundary: string | undefined;
  try {
    const res = await client.send(new GetRoleCommand({ RoleName: roleName }));
    roleArn = res.Role?.Arn || roleName;
    actualBoundary = res.Role?.PermissionsBoundary?.PermissionsBoundaryArn;
  } catch (err: any) {
    if (isNoSuchEntity(err)) {
      return { identity: roleName, exists: false, boundaryAttached: false, expectedPolicyMatches: false };
    }
    throw new IdentityStatusUnavailableError();
  }

  const boundaryAttached = expectedBoundary ? actualBoundary === expectedBoundary : Boolean(actualBoundary);

  let inlineNames: string[];
  let attachedNames: string[];
  try {
    inlineNames = await listAllInlinePolicies(client, roleName);
    attachedNames = await listAllAttachedPolicies(client, roleName);
  } catch (err: any) {
    if (isNoSuchEntity(err)) {
      return { identity: roleName, exists: false, boundaryAttached: false, expectedPolicyMatches: false };
    }
    throw new IdentityStatusUnavailableError();
  }

  const directModelPolicies = [
    ...inlineNames.filter((n) => DIRECT_MODEL_INLINE_POLICIES.includes(n)),
    ...attachedNames.filter((n) => DIRECT_MODEL_MANAGED_POLICIES.includes(n)),
  ];
  const unexpectedInline = inlineNames.filter(
    (n) => !DIRECT_MODEL_INLINE_POLICIES.includes(n) && (opts.memory === false || n !== MIND_POLICY),
  );
  const unexpectedAttached = attachedNames.filter((n) => !DIRECT_MODEL_MANAGED_POLICIES.includes(n));
  const unexpectedPolicies = [...unexpectedInline, ...unexpectedAttached];

  const driftDetails: string[] = [];
  if (!boundaryAttached) {
    driftDetails.push(expectedBoundary && actualBoundary ? "permissions boundary mismatch" : "missing permissions boundary");
  }
  if (directModelPolicies.length > 0) {
    driftDetails.push(`direct model policies: ${directModelPolicies.join(", ")}`);
  }
  if (unexpectedPolicies.length > 0) {
    driftDetails.push(`unexpected policies: ${unexpectedPolicies.join(", ")}`);
  }

  let mindMatches = false;
  if (opts.memory === false) {
    mindMatches = !inlineNames.includes(MIND_POLICY);
    if (!mindMatches) driftDetails.push(`unexpected ${MIND_POLICY} policy on helper role`);
  } else {
    let expectedDoc: unknown;
    try {
      const prefix = checkMindPrefix(opts.memoryPrefix ?? agentId);
      expectedDoc = JSON.parse(mindPolicyDocument(mindBucketName(), prefix));
    } catch (err) {
      if (err instanceof MindPrefixRefusedError) {
        expectedDoc = null;
        driftDetails.push("invalid mind prefix");
      } else {
        throw new IdentityStatusUnavailableError();
      }
    }

    if (expectedDoc !== null) {
      if (!inlineNames.includes(MIND_POLICY)) {
        driftDetails.push(`missing ${MIND_POLICY} policy`);
      } else {
        try {
          const policyRes = await client.send(new GetRolePolicyCommand({ RoleName: roleName, PolicyName: MIND_POLICY }));
          const actualDoc = parseIamPolicyDocument(policyRes.PolicyDocument);
          mindMatches = actualDoc !== undefined && canonicalPolicy(actualDoc) === canonicalPolicy(expectedDoc);
          if (!mindMatches) driftDetails.push(`${MIND_POLICY} policy drifted`);
        } catch (err: any) {
          if (isNoSuchEntity(err)) {
            driftDetails.push(`missing ${MIND_POLICY} policy`);
          } else {
            throw new IdentityStatusUnavailableError();
          }
        }
      }
    }
  }

  const expectedPolicyMatches = directModelPolicies.length === 0 && unexpectedPolicies.length === 0 && mindMatches;
  return {
    identity: roleArn,
    exists: true,
    boundaryAttached,
    expectedPolicyMatches,
    ...(directModelPolicies.length > 0 ? { directModelPolicies } : {}),
    ...(driftDetails.length > 0 ? { detail: driftDetails.join("; ") } : {}),
  };
}

export async function listAgentTaskRoleIds(): Promise<string[]> {
  const client = new IAMClient({});
  const ids: string[] = [];
  let marker: string | undefined;
  do {
    const page = await client.send(new ListRolesCommand({ Marker: marker }));
    for (const r of page.Roles ?? []) if (r.RoleName?.startsWith(TASK_ROLE_PREFIX)) ids.push(r.RoleName.slice(TASK_ROLE_PREFIX.length));
    marker = page.IsTruncated ? page.Marker : undefined;
  } while (marker);
  return ids;
}

/** GAP-263: a role whose agent has no record (the factory does not delete roles) keeps no grants. No prefix is guessed. */
export async function retireAgentTaskRole(agentId: string): Promise<{ role: string; revoked: string[] }> {
  const client = new IAMClient({});
  const role = `AgentTaskRole-${agentId}`;
  await setMindAccess(client, role, false);
  const revoked = await revokeDirectModelAccess(client, role);
  return { role, revoked };
}

export async function provisionAgentRoles(
  agentId: string,
  secrets: string[],
  /** E1.4 (#295): `memory: false` (a helper's role) gets no mind access. GAP-263: else only its own prefix. */
  opts: { memory?: boolean; memoryPrefix?: string; probe?: MindProbe } = {},
): Promise<{ taskRoleArn: string; executionRoleArn: string }> {
  const client = new IAMClient({});
  const boundary = agentRoleBoundaryArn();
  // GAP-263: checked before anything is written.
  const mind = opts.memory === false ? false : { bucket: mindBucketName(), prefix: checkMindPrefix(opts.memoryPrefix ?? agentId) };
  if (mind) await assertMindPrefixOwned(agentId, mind.bucket, mind.prefix, opts.probe ?? awsMindProbe());

  const assumeRolePolicyDocument = JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Principal: {
          Service: "ecs-tasks.amazonaws.com",
        },
        Action: "sts:AssumeRole",
      },
    ],
  });

  const taskRoleName = `AgentTaskRole-${agentId}`;
  const executionRoleName = `AgentExecutionRole-${agentId}`;

  // 1. Create Task Role
  let taskRoleArn = "";
  try {
    const createTaskRoleResponse = await client.send(
      new CreateRoleCommand({
        RoleName: taskRoleName,
        AssumeRolePolicyDocument: assumeRolePolicyDocument,
        Description: `Task Role for Agent ${agentId}`,
        ...(boundary ? { PermissionsBoundary: boundary } : {}),
      })
    );
    taskRoleArn = createTaskRoleResponse.Role?.Arn as string;
  } catch (err: any) {
    if (err.name === "EntityAlreadyExistsException" || err.name === "EntityAlreadyExists" || err.Code === "EntityAlreadyExists") {
      const getRoleRes = await client.send(new GetRoleCommand({ RoleName: taskRoleName }));
      taskRoleArn = getRoleRes.Role?.Arn as string;
      await ensureBoundary(client, taskRoleName, getRoleRes.Role?.PermissionsBoundary?.PermissionsBoundaryArn, boundary);
    } else {
      throw err;
    }
  }

  // 1b. Own mind prefix only (GAP-263). A failure throws rather than leave a wider grant.
  await setMindAccess(client, taskRoleName, mind);

  // 1c. No direct model access (E5, M1, GAP-263).
  await revokeDirectModelAccess(client, taskRoleName);

  // 2. Create Execution Role
  let executionRoleArn = "";
  // A role created just now has no inline policies, so there is no SecretsAccess to revoke below.
  let executionRoleCreated = false;
  try {
    const createExecutionRoleResponse = await client.send(
      new CreateRoleCommand({
        RoleName: executionRoleName,
        AssumeRolePolicyDocument: assumeRolePolicyDocument,
        Description: `Execution Role for Agent ${agentId}`,
        ...(boundary ? { PermissionsBoundary: boundary } : {}),
      })
    );
    executionRoleArn = createExecutionRoleResponse.Role?.Arn as string;
    executionRoleCreated = true;
  } catch (err: any) {
    if (err.name === "EntityAlreadyExistsException" || err.name === "EntityAlreadyExists" || err.Code === "EntityAlreadyExists") {
      const getRoleRes = await client.send(new GetRoleCommand({ RoleName: executionRoleName }));
      executionRoleArn = getRoleRes.Role?.Arn as string;
      await ensureBoundary(client, executionRoleName, getRoleRes.Role?.PermissionsBoundary?.PermissionsBoundaryArn, boundary);
    } else {
      throw err;
    }
  }

  // 3. Attach ECR permissions to Execution Role
  const ecrPolicyDocument = JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Action: [
          "ecr:GetAuthorizationToken",
          "ecr:BatchCheckLayerAvailability",
          "ecr:GetDownloadUrlForLayer",
          "ecr:BatchGetImage",
          "logs:CreateLogStream",
          "logs:PutLogEvents",
        ],
        Resource: "*",
      },
    ],
  });

  await client.send(
    new PutRolePolicyCommand({
      RoleName: executionRoleName,
      PolicyName: "ECRAccess",
      PolicyDocument: ecrPolicyDocument,
    })
  );

  // 4. Attach Secrets Manager permissions to Execution Role if there are secrets. Gatekeeper-held secrets are
  // never injected into the container (S1), so the agent's execution role is never granted them.
  secrets = agentContainerSecrets(secrets ?? []);
  if (secrets.length > 0) {
    const secretsPolicyDocument = JSON.stringify({
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Action: ["secretsmanager:GetSecretValue"],
          Resource: secrets.map(s => {
            if (s.startsWith("arn:aws:")) return s;
            return `arn:aws:secretsmanager:*:*:secret:factory/*/${s}*`;
          }),
        },
      ],
    });

    await client.send(
      new PutRolePolicyCommand({
        RoleName: executionRoleName,
        PolicyName: "SecretsAccess",
        PolicyDocument: secretsPolicyDocument,
      })
    );
  } else if (!executionRoleCreated) {
    // A redeploy that no longer injects any secret (e.g. its last one became gatekeeper-held) revokes the old grant.
    try {
      await client.send(new DeleteRolePolicyCommand({ RoleName: executionRoleName, PolicyName: "SecretsAccess" }));
    } catch (err: any) {
      if (err.name !== "NoSuchEntityException" && err.name !== "NoSuchEntity" && err.Code !== "NoSuchEntity") throw err;
    }
  }

  return {
    taskRoleArn,
    executionRoleArn,
  };
}

/**
 * TSK-341 (GAP-250): Tears down BOTH AgentTaskRole-${agentId} and AgentExecutionRole-${agentId}:
 * detaches all attached managed policies, deletes all inline policies, and deletes the role.
 * Safe agent slug validation guarantees no wildcards or empty strings are accepted.
 * Handled idempotently at every step (returning role names that existed and were deleted).
 */
export async function deleteAgentRoles(
  agentId: string,
  opts?: { client?: Pick<IAMClient, 'send'> }
): Promise<string[]> {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(agentId)) {
    throw new Error(`Invalid agent ID for role deletion: ${agentId}`);
  }
  const client = opts?.client ?? new IAMClient({});
  const deletedRoles: string[] = [];

  const roles = [
    `AgentTaskRole-${agentId}`,
    `AgentExecutionRole-${agentId}`,
  ];

  for (const roleName of roles) {
    let exists = false;
    try {
      await client.send(new GetRoleCommand({ RoleName: roleName }));
      exists = true;
    } catch (err: any) {
      if (!isNoSuchEntity(err)) throw err;
      continue;
    }

    // 1. List and detach all attached managed policies (with pagination)
    let isTruncated = true;
    let marker: string | undefined;
    while (isTruncated) {
      let attached: any;
      try {
        attached = await client.send(
          new ListAttachedRolePoliciesCommand({ RoleName: roleName, Marker: marker })
        );
      } catch (err: any) {
        if (isNoSuchEntity(err)) { exists = false; break; }
        throw err;
      }
      for (const policy of attached.AttachedPolicies ?? []) {
        if (policy.PolicyArn) {
          try {
            await client.send(
              new DetachRolePolicyCommand({ RoleName: roleName, PolicyArn: policy.PolicyArn })
            );
          } catch (err: any) {
            if (!isNoSuchEntity(err)) throw err;
          }
        }
      }
      isTruncated = Boolean(attached.IsTruncated && attached.Marker);
      marker = attached.Marker;
    }

    if (!exists) continue;

    // 2. List and delete all inline policies (with pagination)
    isTruncated = true;
    marker = undefined;
    while (isTruncated) {
      let inline: any;
      try {
        inline = await client.send(
          new ListRolePoliciesCommand({ RoleName: roleName, Marker: marker })
        );
      } catch (err: any) {
        if (isNoSuchEntity(err)) { exists = false; break; }
        throw err;
      }
      for (const policyName of inline.PolicyNames ?? []) {
        try {
          await client.send(
            new DeleteRolePolicyCommand({ RoleName: roleName, PolicyName: policyName })
          );
        } catch (err: any) {
          if (!isNoSuchEntity(err)) throw err;
        }
      }
      isTruncated = Boolean(inline.IsTruncated && inline.Marker);
      marker = inline.Marker;
    }

    if (!exists) continue;

    // 3. Delete the role
    try {
      await client.send(new DeleteRoleCommand({ RoleName: roleName }));
      deletedRoles.push(roleName);
    } catch (err: any) {
      if (!isNoSuchEntity(err)) throw err;
    }
  }

  return deletedRoles;
}
