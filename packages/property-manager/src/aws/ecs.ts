import {
  ECSClient,
  RegisterTaskDefinitionCommand,
  ListTaskDefinitionsCommand,
  DeregisterTaskDefinitionCommand,
} from "@aws-sdk/client-ecs";
import { CloudWatchLogsClient, GetLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";
import { SecretsManagerClient, DescribeSecretCommand } from "@aws-sdk/client-secrets-manager";
import { RunLogsUnavailableError, type RunLogPage } from "../runtime.js";
import { agentContainerSecrets } from "./gatekeeper-held.js";
import { WORKSPACE_LAUNCH, workspaceSize } from "../workspace-size.js";
import { pinnedEcrImage, type EcrSend } from "./image-digest.js";

/** Container name in the agent task definition. The awslogs stream is `agent-<agentId>/<this>/<taskId>`. */
export const AGENT_CONTAINER_NAME = "agent-container";

/**
 * An agent's `/tmp`, where its memory directory is, is held in memory (BR1), so the task needs room for both. FACTORY_AGENT_TMP_MIB
 * raises it for a factory whose agents keep large notebooks; the task's memory follows, leaving the agent itself 256 MiB or more.
 */
export function agentTaskSize(env: NodeJS.ProcessEnv = process.env): { tmpMiB: number; memory: string } {
  const raw = env.FACTORY_AGENT_TMP_MIB?.trim();
  const tmpMiB = raw ? Number(raw) : 256;
  const memory = [512, 1024, 2048].find((m) => m >= tmpMiB + 256); // what Fargate allows with 256 CPU units
  if (!Number.isInteger(tmpMiB) || tmpMiB < 64 || !memory) throw new Error(`FACTORY_AGENT_TMP_MIB must be a whole number from 64 to 1792, not ${raw}`);
  return { tmpMiB, memory: String(memory) };
}

/** The user agents run as, as in the Docker runtime. */
const AGENT_USER = "1000:1000";
// Fargate cannot add a capability, so a workspace's container drops every default one but SETUID and SETGID (RT10, BR1).
const WORKSPACE_DROPS = ["AUDIT_WRITE", "CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "KILL", "MKNOD", "NET_BIND_SERVICE", "NET_RAW", "SETFCAP", "SETPCAP", "SYS_CHROOT"];

const ecsClient = new ECSClient({});
const smClient = new SecretsManagerClient({});

export async function resolveSecretArn(secretNameOrArn: string, fallbackArn?: string): Promise<string> {
  if (secretNameOrArn.startsWith("arn:aws:")) {
    return secretNameOrArn;
  }
  const prefix = process.env.FACTORY_SECRETS_AWS_PREFIX || "factory/prod/";
  const secretId = secretNameOrArn.startsWith(prefix) ? secretNameOrArn : `${prefix}${secretNameOrArn}`;
  try {
    const res = await smClient.send(new DescribeSecretCommand({ SecretId: secretId }));
    if (res.ARN) return res.ARN;
  } catch {
    try {
      const res = await smClient.send(new DescribeSecretCommand({ SecretId: secretNameOrArn }));
      if (res.ARN) return res.ARN;
    } catch {}
  }
  const region = process.env.AWS_REGION || "us-east-1";
  const parsedAccount = fallbackArn?.startsWith("arn:aws:") ? fallbackArn.split(":")[4] : undefined;
  const accountId = process.env.AWS_ACCOUNT_ID || process.env.BCL_AWS_ACCOUNT_ID || parsedAccount;
  if (!accountId) throw new Error('AWS_ACCOUNT_ID environment variable is required');
  return `arn:aws:secretsmanager:${region}:${accountId}:secret:${prefix}${secretNameOrArn}`;
}

/**
 * The container's non-secret environment: where the mind lives, and what the Landlord names at launch (SK4: where the
 * skills manifest is). `launchEnv` may not replace the mind settings.
 */
export function agentEnvironment(mindBucket: string, memoryPrefix: string, launchEnv: Record<string, string> = {}): Array<{ name: string; value: string }> {
  const fixed = [
    { name: "FACTORY_MIND_BUCKET", value: mindBucket },
    { name: "MEMORY_STORE_URI", value: `s3://${mindBucket}` },
    { name: "MEMORY_PREFIX", value: memoryPrefix },
    { name: "MEMORY_DIR", value: "/tmp/mind" },
  ];
  const taken = new Set(fixed.map((e) => e.name));
  return [...fixed, ...Object.entries(launchEnv).filter(([name]) => !taken.has(name)).map(([name, value]) => ({ name, value }))];
}

/**
 * Registers an ECS Fargate Task Definition for a Factory agent.
 * 
 * @param agentId - The unique identifier for the agent
 * @param imageUri - The container image, by digest or by a tag in ECR (resolved to its digest)
 * @param secrets - Array of AWS Secrets Manager secret names or ARNs (gatekeeper-held ones are dropped, S1)
 * @param taskRoleArn - ARN for the task role
 * @param execRoleArn - ARN for the task execution role
 */
export async function registerAgentTaskDefinition(
  agentId: string,
  imageUri: string,
  secrets: string[],
  taskRoleArn: string,
  execRoleArn: string,
  memoryPrefix: string = agentId,
  launchEnv: Record<string, string> = {},
  deps: { client?: Pick<ECSClient, 'send'>; ecr?: EcrSend; workspace?: boolean } = {},
) {
  // Landing-zone settings (never hard-coded here): where minds live and where logs go.
  const mindBucket = process.env.FACTORY_MIND_BUCKET;
  const logGroup = process.env.FACTORY_LOG_GROUP;
  if (!mindBucket || !logGroup) throw new Error('FACTORY_MIND_BUCKET and FACTORY_LOG_GROUP must be set to register agent compute');
  const room = deps.workspace ? workspaceSize() : undefined; // RT10
  const size = room ? { tmpMiB: room.tmpMiB, memory: String(room.memoryMiB) } : agentTaskSize();
  // L4: the task definition names the image by digest, so what a wake runs is what was registered.
  const image = await pinnedEcrImage(imageUri, { ecr: deps.ecr });
  // S1: gatekeeper-held secrets (e.g. NOTION_API_KEY) are injected at egress by the gatekeeper-egress, never into the container.
  const resolvedSecrets = await Promise.all(
    agentContainerSecrets(secrets).map(async (secretNameOrArn, i) => {
      const arn = await resolveSecretArn(secretNameOrArn, taskRoleArn);
      const namePart = secretNameOrArn.startsWith("arn:aws:")
        ? (secretNameOrArn.split(':').pop() || `SECRET_${i}`)
        : secretNameOrArn;
      const envName = namePart.replace(/^.*[\/:]/, '').replace(/[^a-zA-Z0-9_]/g, '_').toUpperCase();
      
      return {
        name: envName,
        valueFrom: arn,
      };
    })
  );

  const command = new RegisterTaskDefinitionCommand({
    family: `agent-${agentId}`,
    networkMode: "awsvpc",
    requiresCompatibilities: ["FARGATE"],
    cpu: room ? String(room.cpuUnits) : "256", // default minimal cpu
    memory: size.memory,
    taskRoleArn,
    executionRoleArn: execRoleArn,
    containerDefinitions: [
      {
        name: AGENT_CONTAINER_NAME,
        image,
        essential: true,
        secrets: resolvedSecrets,
        // BR1: the same confinement the Docker runtime applies. The image already names a user other than root (L3); this
        // one is fixed, so the task does not depend on it. The agent writes only to /tmp, where its memory directory is.
        user: room ? WORKSPACE_LAUNCH.user : AGENT_USER,
        ...(room ? { entryPoint: [...WORKSPACE_LAUNCH.entrypoint], command: [...WORKSPACE_LAUNCH.command] } : {}),
        readonlyRootFilesystem: true,
        linuxParameters: {
          capabilities: { drop: room ? WORKSPACE_DROPS : ["ALL"] },
          initProcessEnabled: true,
          tmpfs: [{ containerPath: "/tmp", size: size.tmpMiB, mountOptions: ["rw", "nosuid", "nodev", "mode=1777"] }],
        },
        stopTimeout: 120, // the most Fargate allows
        // The shim (packages/hydrate) pulls the mind into MEMORY_DIR before the worker starts and pushes it after.
        environment: agentEnvironment(mindBucket, memoryPrefix, launchEnv),
        logConfiguration: {
          logDriver: "awslogs",
          options: {
            "awslogs-group": logGroup,
            "awslogs-region": process.env.AWS_REGION || "us-east-1",
            "awslogs-stream-prefix": `agent-${agentId}`,
          },
        },
      },
    ],
  });

  const response = await (deps.client ?? ecsClient).send(command);
  return response.taskDefinition;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * TSK-341 (GAP-250): Lists all active task definition revisions for exact family `agent-${agentId}`
 * and deregisters them. Uses exact regex matching on returned ARNs so purging `ada` NEVER deregisters `agent-ada-helper:1`!
 */
export async function deregisterAgentTaskDefinitions(
  agentId: string,
  opts?: { client?: Pick<ECSClient, 'send'> }
): Promise<string[]> {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(agentId)) {
    throw new Error(`Invalid agent ID for task definition deregistration: ${agentId}`);
  }
  const client = opts?.client ?? new ECSClient({});
  const family = `agent-${agentId}`;
  const familyRe = new RegExp(`[/:]${escapeRegExp(family)}:\\d+$`);
  const deregistered: string[] = [];

  let nextToken: string | undefined;
  do {
    const listRes: any = await client.send(
      new ListTaskDefinitionsCommand({
        familyPrefix: family,
        status: "ACTIVE",
        nextToken,
      })
    );

    const arns = (listRes.taskDefinitionArns ?? []).filter((arn: string) => familyRe.test(arn));

    for (const arn of arns) {
      try {
        await client.send(new DeregisterTaskDefinitionCommand({ taskDefinition: arn }));
        deregistered.push(arn);
      } catch (err: any) {
        if (err?.name !== "ClientException" && err?.name !== "InvalidParameterException") {
          throw err;
        }
      }
    }

    nextToken = listRes.nextToken;
  } while (nextToken);

  return deregistered;
}

type LogsSend = { send(command: GetLogEventsCommand): Promise<{ events?: Array<{ timestamp?: number; message?: string }>; nextForwardToken?: string }> };

/** Last path segment of an ECS task ARN (`.../task/<cluster>/<id>` or a bare task id). */
export function taskIdFromHandle(taskHandle: string): string {
  const id = taskHandle.split("/").filter(Boolean).pop() ?? "";
  if (!id || id.includes(":") || id.includes("..")) throw new RunLogsUnavailableError();
  return id;
}

/** CloudWatch stream the awslogs driver opens for one agent task: `agent-<agentId>/<container>/<taskId>`. */
export function agentLogStreamName(agentId: string, taskHandle: string, containerName = AGENT_CONTAINER_NAME): string {
  if (!agentId || agentId.includes("/") || agentId.includes("..") || containerName.includes("/")) throw new RunLogsUnavailableError();
  return `agent-${agentId}/${containerName}/${taskIdFromHandle(taskHandle)}`;
}

function awsErrorName(err: unknown): string {
  return err && typeof err === "object" && "name" in err ? String((err as { name: unknown }).name) : "";
}

/** GAP-320: one page, oldest first. CloudWatch failures throw RunLogsUnavailableError (no ARN). A missing stream is empty. */
export async function readAgentRunLogs(
  agentId: string,
  taskHandle: string,
  opts: { cursor?: string; limit: number },
  deps?: { client?: LogsSend; logGroup?: string },
): Promise<RunLogPage> {
  const logGroup = deps?.logGroup ?? process.env.FACTORY_LOG_GROUP;
  if (!logGroup) throw new RunLogsUnavailableError();
  const logStreamName = agentLogStreamName(agentId, taskHandle);
  const client = deps?.client ?? new CloudWatchLogsClient({});
  let out: { events?: Array<{ timestamp?: number; message?: string }>; nextForwardToken?: string };
  try {
    out = await client.send(new GetLogEventsCommand({
      logGroupName: logGroup,
      logStreamName,
      limit: opts.limit,
      startFromHead: true,
      ...(opts.cursor ? { nextToken: opts.cursor } : {}),
    }));
  } catch (err) {
    if (awsErrorName(err) === "ResourceNotFoundException") return { lines: [] };
    throw new RunLogsUnavailableError();
  }
  const lines = (out.events ?? [])
    .map((event, index) => ({
      index,
      ts: new Date(event.timestamp ?? 0).toISOString(),
      message: typeof event.message === "string" ? event.message : "",
    }))
    .sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.index - b.index))
    .map(({ ts, message }) => ({ ts, message }));
  const next = typeof out.nextForwardToken === "string" ? out.nextForwardToken : undefined;
  const nextCursor = next && next !== opts.cursor && lines.length >= opts.limit ? next : undefined;
  return { lines, ...(nextCursor ? { nextCursor } : {}) };
}
