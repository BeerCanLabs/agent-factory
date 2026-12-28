import { jobNameOf } from './gcp/cloudrun.js';
import { GoogleAuth } from 'google-auth-library';
import type { Runtime, TaskStatus } from './runtime.js';

export type CloudRunExecutionDesc = {
  name?: string;
  completionTime?: string;
  succeededCount?: number;
  failedCount?: number;
  cancelledCount?: number;
  conditions?: Array<{
    type?: string;
    state?: string;
    reason?: string;
    message?: string;
  }>;
};

export type CloudRunApi = {
  runJob(
    jobName: string,
    containerName: string,
    env: Array<{ name: string; value: string }>,
    /** Longest the execution may last, when it is not the job's own limit. */
    timeoutSeconds?: number,
  ): Promise<{ executionName: string }>;
  cancelExecution(executionName: string): Promise<void>;
  getExecution(executionName: string): Promise<CloudRunExecutionDesc | null>;
};

export function defaultCloudRunApi(opts: { projectId: string; region: string }): CloudRunApi {
  const auth = new GoogleAuth({
    scopes: ['https://www.googleapis.com/auth/cloud-platform'],
  });
  const parent = `projects/${opts.projectId}/locations/${opts.region}`;

  async function token(): Promise<string> {
    const client = await auth.getClient();
    const res = await client.getAccessToken();
    const t = typeof res === 'string' ? res : res?.token;
    if (!t) throw new Error('Unable to acquire GCP access token for Cloud Run Jobs API');
    return t;
  }

  return {
    async runJob(jobName, containerName, env, timeoutSeconds) {
      const t = await token();
      const fullJob = jobName.startsWith('projects/') ? jobName : `${parent}/jobs/${jobName}`;
      const res = await fetch(`https://run.googleapis.com/v2/${fullJob}:run`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${t}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          overrides: {
            ...(timeoutSeconds ? { timeout: `${timeoutSeconds}s` } : {}),
            containerOverrides: [
              {
                name: containerName,
                env,
              },
            ],
          },
        }),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Cloud Run runJob(${jobName}) failed (${res.status}): ${text.slice(0, 300)}`);
      }
      const data = (await res.json()) as {
        name?: string;
        metadata?: { name?: string };
        response?: { name?: string };
      };
      const executionName = data.metadata?.name || data.response?.name || data.name;
      if (!executionName) {
        throw new Error(`Cloud Run runJob(${jobName}) returned no execution name`);
      }
      return { executionName };
    },

    async cancelExecution(executionName) {
      const t = await token();
      const res = await fetch(`https://run.googleapis.com/v2/${executionName}:cancel`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${t}`,
          'content-type': 'application/json',
        },
        body: '{}',
      });
      if (res.status === 404 || res.status === 400 || res.status === 409) {
        return;
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Cloud Run cancelExecution(${executionName}) failed (${res.status}): ${text.slice(0, 300)}`);
      }
    },

    async getExecution(executionName) {
      const t = await token();
      const res = await fetch(`https://run.googleapis.com/v2/${executionName}`, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${t}`,
        },
      });
      if (res.status === 404) return null;
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Cloud Run getExecution(${executionName}) failed (${res.status}): ${text.slice(0, 300)}`);
      }
      return (await res.json()) as CloudRunExecutionDesc;
    },
  };
}

/** RT7: a waiting container may wait for as long as a run token lasts and then do a whole run. */
const READY_TIMEOUT_SECONDS = 12 * 3600;

/**
 * Agents on GCP run as Cloud Run Job executions started from zero.
 * Secret values are never passed in `runJob` overrides (they are bound from Secret Manager on the
 * Job template); overrides carry only non-secret run metadata and the short-lived run token.
 */
export function cloudRunRuntime(opts: {
  projectId: string;
  region: string;
  jobMap: Record<string, string>;
  workerContainer?: string;
  api?: CloudRunApi;
  /** How long a start refused for quota is tried again (default 60 s, 5 s apart). */
  startRetryWindowMs?: number;
  startRetryDelayMs?: number;
}): Runtime {
  const api = opts.api ?? defaultCloudRunApi({ projectId: opts.projectId, region: opts.region });
  const container = opts.workerContainer ?? 'worker';
  // execution name -> agent id: keyed by execution so concurrent executions of one agent (#759) stay independent.
  const running = new Map<string, string>();
  const runningFor = (id: string) => [...running].filter(([, a]) => a === id).map(([h]) => h);

  return {
    concurrentRuns: true,
    readyContainers: true,
    running: (id) => runningFor(id).length > 0,
    async start(agent, _secrets, ctx) {
      const deployed = Boolean(agent.deployedCommit);
      const mapped = deployed ? undefined : opts.jobMap[agent.id];
      const jobName =
        mapped ??
        (deployed || agent.provider === 'cloud' || agent.provider === 'gcp'
          ? jobNameOf(agent.computeId ?? agent.id)
          : undefined);
      if (!jobName) throw new Error(`no Cloud Run Job mapped for ${agent.id}`);

      const env = Object.entries(ctx.runEnv).map(([name, value]) => ({ name, value }));
      // RT6: only an answer that says nothing was started is tried again. Cloud Run takes no key that would stop a repeat of
      // a request whose answer was lost from starting a second execution.
      const until = Date.now() + (opts.startRetryWindowMs ?? 60_000);
      const delayMs = opts.startRetryDelayMs ?? 5_000;
      let executionName: string;
      for (;;) {
        try {
          ({ executionName } = await (ctx.ready ? api.runJob(jobName, container, env, READY_TIMEOUT_SECONDS) : api.runJob(jobName, container, env)));
          break;
        } catch (err) {
          const busy = /failed \(429\)/.test(err instanceof Error ? err.message : '');
          if (busy) ctx.noRoom?.();
          if (!busy || Date.now() + delayMs > until) throw err;
          if (ctx.abandoned?.()) throw new Error('RunTask abandoned: the run was cancelled or the agent paused while waiting to start');
          await new Promise((r) => setTimeout(r, delayMs));
          if (ctx.abandoned?.()) throw new Error('RunTask abandoned: the run was cancelled or the agent paused while waiting to start');
        }
      }
      if (!ctx.ready) running.set(executionName, agent.id);
      return { handle: executionName };
    },
    async stop(agent, handle) {
      // Without a handle: every execution this process started for the agent.
      if (!handle) {
        const all = runningFor(agent.id);
        for (const one of all) await this.stop(agent, one);
        return all.length ? 0 : null;
      }
      const executionName = handle;
      await api.cancelExecution(executionName);
      running.delete(executionName);
      return 0;
    },
    async status(handle): Promise<TaskStatus> {
      const exec = await api.getExecution(handle);
      if (!exec) return { state: 'unknown' };
      const completedCond = exec.conditions?.find((c) => c.type === 'Completed');
      const condTerminal =
        completedCond?.state === 'CONDITION_SUCCEEDED' || completedCond?.state === 'CONDITION_FAILED';
      if (!exec.completionTime && !condTerminal) {
        return { state: 'running' };
      }
      running.delete(handle);
      const succeeded =
        (exec.succeededCount ?? 0) > 0 &&
        (exec.failedCount ?? 0) === 0 &&
        (exec.cancelledCount ?? 0) === 0 &&
        completedCond?.state !== 'CONDITION_FAILED';
      return {
        state: 'stopped',
        exitCode: succeeded ? 0 : 1,
        reason: completedCond?.message || completedCond?.reason,
      };
    },
    async deliver() {
      /* conversation handoff is HTTP to a running task; mailbox is control plane */
    },
  };
}

export function parseJobMap(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const pair of raw.split(',')) {
    const [id, job] = pair.split(':').map((s) => s.trim());
    if (id && job) out[id] = job;
  }
  return out;
}
