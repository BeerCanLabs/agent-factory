import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AgentRecord } from '@beercanlabs/factory-registrar';
import { ECS_OVERRIDES_LIMIT, ECS_OVERRIDES_MAX, ecsEnvEntryBytes, serializeEcsOverrides } from '@beercanlabs/factory-contract';
import { gatekeeperEgressEnv } from '@beercanlabs/factory-hydrate';
import type { Runtime, TaskStatus } from './runtime.js';

const execFileAsync = promisify(execFile);

export type EcsCli = (args: string[]) => Promise<string>;

export function defaultEcsCli(region?: string): EcsCli {
  const resolvedRegion = region || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1';
  return async (args) => {
    const { stdout } = await execFileAsync('aws', [...args, '--region', resolvedRegion, '--output', 'json'], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    return stdout;
  };
}

/**
 * A role created moments before its first RunTask is not yet assumable everywhere: IAM is eventually consistent, and
 * ECS answers with a ClientException ("ECS was unable to assume the role ... verify that the role being passed has the
 * proper trust relationship") even though the trust policy is right. Only that error is retried.
 */
export function isRoleNotYetAssumable(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /ECS was unable to assume the role/i.test(msg);
}

/** ECS RunTask refuses `overrides` longer than this (`InvalidParameterException`: 8192 bytes) and this runtime holds to `ECS_OVERRIDES_MAX` (7168). */
export { ECS_OVERRIDES_LIMIT, ECS_OVERRIDES_MAX };

/**
 * The fixed egress aliases the agent's shim (`packages/hydrate/src/shim.ts`) rebuilds in the container from
 * FACTORY_GATEKEEPER_EGRESS_URL and FACTORY_RUN_TOKEN alone: the proxy URLs, SDK keys and base-URL aliases. The
 * route-derived `<ROUTE>_BASE_URL` names (E10) are not in this set; only the control plane knows the agent's routes.
 */
const SHIM_EGRESS_KEYS: ReadonlySet<string> = new Set(
  Object.keys(gatekeeperEgressEnv({ FACTORY_GATEKEEPER_EGRESS_URL: 'http://egress.invalid', FACTORY_RUN_TOKEN: 'x' })),
);

/**
 * agent-factory #678: the run environment as RunTask overrides, within ECS's limit. Seven copies of the run token (the
 * proxy URLs and SDK keys) plus a large policy env (Flow's SDLC_FLEET_CONFIG once agent-factory joined the fleet) went
 * over 8192 bytes, so every start failed and the factory crash-loop paused the agent. When over the limit, the aliases
 * the shim rebuilds in the container are left out (same values, so nothing changes inside); still over is a clear error
 * that names the largest variables, never their values.
 */
export function ecsOverrides(workerName: string, runEnv: Record<string, string>, opts: { shim?: boolean } = { shim: true }): string {
  const full = serializeEcsOverrides(workerName, runEnv);
  if (full.bytes <= ECS_OVERRIDES_MAX) return full.json;
  // Only a task definition the factory registered runs a factory runtime image (runtimes/*: the shim is its entrypoint);
  // a landing-zone mapped task may not, so it keeps every variable.
  const rebuildable = opts.shim !== false && Boolean(runEnv.FACTORY_GATEKEEPER_EGRESS_URL && runEnv.FACTORY_RUN_TOKEN);
  const trimmed = rebuildable ? Object.fromEntries(Object.entries(runEnv).filter(([k]) => !SHIM_EGRESS_KEYS.has(k))) : runEnv;
  const out = serializeEcsOverrides(workerName, trimmed);
  if (out.bytes <= ECS_OVERRIDES_MAX) return out.json;
  const largest = Object.entries(trimmed)
    .map(([k, v]) => ({ k, rawBytes: Buffer.byteLength(v, 'utf8'), entryBytes: ecsEnvEntryBytes(k, v) }))
    .sort((a, b) => b.entryBytes - a.entryBytes || b.rawBytes - a.rawBytes || a.k.localeCompare(b.k))
    .slice(0, 3)
    .map(({ k, rawBytes }) => `${k} (${rawBytes} bytes)`)
    .join(', ');
  throw new Error(`RunTask overrides are ${out.bytes} bytes, over the ${ECS_OVERRIDES_MAX}-byte budget for ECS's ${ECS_OVERRIDES_LIMIT}-byte limit; largest: ${largest}`);
}

/** DescribeTasks accepts at most 100 task ARNs per call. */
export const DESCRIBE_TASKS_MAX = 100;

export const ASSUME_ROLE_RETRY_WINDOW_MS = 90_000;
export const ASSUME_ROLE_RETRY_DELAY_MS = 5_000;

/**
 * Agents run as ECS tasks started from zero. Secret values are never passed in RunTask overrides
 * (those are visible to DescribeTasks and CloudTrail): the task definition's `secrets` block injects
 * them from Secrets Manager. Overrides carry only run metadata and the short-lived run token.
 */
export function ecsRuntime(opts: {
  cluster: string;
  taskMap: Record<string, string>;
  subnets: string[];
  securityGroups: string[];
  assignPublicIp?: boolean;
  /** Refuse to start agents in subnets whose route table reaches an IGW or NAT (default: on with the real AWS CLI). */
  subnetGuard?: boolean;
  workerContainer?: string;
  cli?: EcsCli;
  /** How long RunTask is retried while a just-created task role propagates (default 90s). */
  assumeRoleRetryWindowMs?: number;
  assumeRoleRetryDelayMs?: number;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Runtime {
  const cli = opts.cli ?? defaultEcsCli(process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1');
  const container = opts.workerContainer ?? 'worker';
  const windowMs = opts.assumeRoleRetryWindowMs ?? ASSUME_ROLE_RETRY_WINDOW_MS;
  const delayMs = opts.assumeRoleRetryDelayMs ?? ASSUME_ROLE_RETRY_DELAY_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const running = new Map<string, string>();
  let subnetsChecked: Promise<void> | undefined;
  const guardSubnets = () =>
    (subnetsChecked ??= checkNoEgressSubnets(cli, opts.subnets).catch((err) => {
      subnetsChecked = undefined;
      throw err;
    }));

  type DescribedTask = { taskArn?: string; lastStatus?: string; stoppedReason?: string; containers?: Array<{ name?: string; exitCode?: number }> };
  const statusOf = (task: DescribedTask | undefined, handle: string): TaskStatus => {
    if (!task) return { state: 'unknown' };
    if (task.lastStatus !== 'STOPPED') return { state: 'running' };
    for (const [id, arn] of running) if (arn === handle) running.delete(id);
    const worker = task.containers?.find((c) => c.name === container || c.name === 'agent-container');
    return { state: 'stopped', exitCode: worker?.exitCode ?? null, reason: task.stoppedReason };
  };
  return {
    running: (id) => running.has(id),
    async start(agent, _secrets, ctx) {
      if (opts.subnetGuard ?? !opts.cli) await guardSubnets();
      // An agent deployed through admission (§6.8 L4) runs the task definition the deploy registered for its
      // admitted commit, never a statically mapped one.
      const deployed = Boolean(agent.deployedCommit);
      const mapped = deployed ? undefined : opts.taskMap[agent.id];
      const family = mapped ?? (agent.computeId ? `agent-${agent.computeId}` : deployed || agent.provider === 'cloud' ? `agent-${agent.id}` : undefined);
      if (!family) throw new Error(`no ECS task definition mapped for ${agent.id}`);
      // The container name follows where the task definition came from: landing-zone mapped tasks use the
      // configured worker container; task definitions the factory registers (aws/ecs.ts) use 'agent-container'.
      const workerName = mapped ? container : 'agent-container';
      const net = JSON.stringify({
        awsvpcConfiguration: {
          subnets: opts.subnets,
          securityGroups: opts.securityGroups,
          // Private network: agents never get a public IP unless a deployment explicitly opts in.
          assignPublicIp: opts.assignPublicIp === true ? 'ENABLED' : 'DISABLED',
        },
      });
      const overrides = ecsOverrides(workerName, ctx.runEnv, { shim: !mapped });
      const runTaskArgs = [
        'ecs',
        'run-task',
        '--cluster',
        opts.cluster,
        '--task-definition',
        family,
        '--launch-type',
        'FARGATE',
        '--network-configuration',
        net,
        '--overrides',
        overrides,
        '--started-by',
        `factory:${ctx.runId}`.slice(0, 36),
      ];
      const deadline = now() + windowMs;
      let attempts = 0;
      let out: string;
      for (;;) {
        attempts += 1;
        try {
          out = await cli(runTaskArgs);
          break;
        } catch (err) {
          if (!isRoleNotYetAssumable(err)) throw err;
          if (ctx.abandoned?.()) throw new Error('RunTask abandoned: the run was cancelled or the agent paused while waiting for its task role');
          if (now() + delayMs > deadline) {
            // Only ECS's own answer: the command line carries the run token and egress environment.
            const full = err instanceof Error ? err.message : String(err);
            const detail = full.startsWith('Command failed:') ? full.slice(full.indexOf('\n') + 1).trim() : full;
            throw new Error(
              `RunTask failed: ECS could not assume the task role after ${attempts} attempts over ${Math.round(windowMs / 1000)}s ` +
                `(IAM propagation of a new role did not finish, or the role's trust policy is wrong): ${detail}`,
            );
          }
          await sleep(delayMs);
          if (ctx.abandoned?.()) throw new Error('RunTask abandoned: the run was cancelled or the agent paused while waiting for its task role');
        }
      }
      const parsed = JSON.parse(out || '{}') as { tasks?: Array<{ taskArn?: string }>; failures?: Array<{ reason?: string }> };
      const arn = parsed.tasks?.[0]?.taskArn;
      if (!arn) throw new Error(`RunTask failed: ${parsed.failures?.map((f) => f.reason).join(', ') || 'no task returned'}`);
      running.set(agent.id, arn);
      return { handle: arn };
    },
    async stop(agent, handle) {
      const arn = handle ?? running.get(agent.id);
      if (!arn) return null;
      try {
        await cli(['ecs', 'stop-task', '--cluster', opts.cluster, '--task', arn, '--reason', 'factory scale-to-zero']);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes('task was not found') && !msg.includes('referenced task was not found')) {
          throw err;
        }
      }
      running.delete(agent.id);
      return 0;
    },
    async status(handle): Promise<TaskStatus> {
      const out = await cli(['ecs', 'describe-tasks', '--cluster', opts.cluster, '--tasks', handle]);
      const parsed = JSON.parse(out || '{}') as { tasks?: DescribedTask[] };
      return statusOf(parsed.tasks?.[0], handle);
    },
    async statuses(handles): Promise<Map<string, TaskStatus>> {
      // agent-factory: one AWS CLI process costs the 0.5 vCPU control plane a large slice of a second, and the
      // reconciler polls every active run every 15 s. One describe per run pegged the CPU at ~30 concurrent agent
      // tasks (Nov 29); DescribeTasks takes up to 100 tasks, so ask for them together.
      const result = new Map<string, TaskStatus>();
      const unique = [...new Set(handles)];
      for (let i = 0; i < unique.length; i += DESCRIBE_TASKS_MAX) {
        const chunk = unique.slice(i, i + DESCRIBE_TASKS_MAX);
        let parsed: { tasks?: DescribedTask[]; failures?: Array<{ arn?: string; reason?: string }> };
        try {
          parsed = JSON.parse((await cli(['ecs', 'describe-tasks', '--cluster', opts.cluster, '--tasks', ...chunk])) || '{}');
        } catch (err) {
          // A chunk that fails (timeout, throttling) leaves only its own handles unanswered; the rest keep their answers.
          // Every chunk failing is a failed batch.
          if (i + DESCRIBE_TASKS_MAX >= unique.length && result.size === 0) throw err;
          continue;
        }
        const matches = (h: string, arn?: string) => !!arn && (arn === h || arn.endsWith(`/${h}`));
        for (const h of chunk) {
          const task = parsed.tasks?.find((t) => matches(h, t.taskArn));
          if (task) {
            result.set(h, statusOf(task, h));
            continue;
          }
          const failure = parsed.failures?.find((f) => matches(h, f.arn));
          // MISSING is ECS saying the task is gone; any other failure says nothing, so the handle is left unanswered.
          if (failure?.reason === 'MISSING' || (!failure && !parsed.failures?.length)) result.set(h, { state: 'unknown' });
        }
      }
      return result;
    },
    async deliver() {
      /* conversation handoff is HTTP to a running task; mailbox is control plane */
    },
  };
}

export function parseTaskMap(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const pair of raw.split(',')) {
    const [id, family] = pair.split(':').map((s) => s.trim());
    if (id && family) out[id] = family;
  }
  return out;
}


/**
 * Private network: agent subnets must have no internet route. Refuses (throws) when any subnet's route table (its
 * explicit association, else the VPC main table) has a route to an internet gateway or NAT gateway.
 */
/**
 * Private network: the control plane passes FACTORY_ECS_ASSIGN_PUBLIC_IP through this, so only the exact string
 * "true" asks for a public IP; unset, "false" or anything else yields the boolean false (DISABLED).
 */
export function assignPublicIpFromEnv(value: string | undefined): boolean {
  return value === 'true';
}

export async function checkNoEgressSubnets(cli: EcsCli, subnets: string[]): Promise<void> {
  if (!subnets.length) throw new Error('no agent subnets configured');
  type Rt = { Associations?: Array<{ SubnetId?: string; Main?: boolean }>; Routes?: Array<{ GatewayId?: string; NatGatewayId?: string; DestinationCidrBlock?: string }>; VpcId?: string };
  const explicit = JSON.parse(await cli(['ec2', 'describe-route-tables', '--filters', `Name=association.subnet-id,Values=${subnets.join(',')}`])) as { RouteTables?: Rt[] };
  const tables = explicit.RouteTables ?? [];
  const covered = new Set(tables.flatMap((t) => (t.Associations ?? []).map((a) => a.SubnetId).filter(Boolean)));
  if (subnets.some((s) => !covered.has(s))) {
    const vpc = tables[0]?.VpcId;
    const main = JSON.parse(await cli(['ec2', 'describe-route-tables', '--filters', 'Name=association.main,Values=true', ...(vpc ? [`Name=vpc-id,Values=${vpc}`] : [])])) as { RouteTables?: Rt[] };
    tables.push(...(main.RouteTables ?? []));
  }
  const bad = tables.flatMap((t) => (t.Routes ?? []).filter((r) => r.GatewayId?.startsWith('igw-') || r.NatGatewayId));
  if (bad.length) throw new Error(`refusing to start agents: agent subnets route to ${bad.map((r) => r.GatewayId ?? r.NatGatewayId).join(', ')} (agents must be on no-egress subnets)`);
}
