/**
 * RT7: the control plane's side of containers that wait for work.
 *
 *   POST /api/v1/ready-containers/:id/claim   a waiting container asks for its run, with the secret it was started with
 *
 * The switch itself is `alwaysWarm` in PUT /api/v1/agents/:id/settings.
 */
import http from 'node:http';
import { hourlyUsd } from '@beercanlabs/factory-budget';
import type { Run } from '@beercanlabs/factory-property-manager';
import { json, readJson, type FactoryState } from './app.js';

const HOURS_PER_MONTH = 730;
/** Google Cloud Run jobs, tier 1 regions, US dollars. */
const CLOUD_RUN_VCPU_SECOND = 0.000018;
const CLOUD_RUN_GIB_SECOND = 0.000002;

/** What one container that is always there costs in a month on this factory's runtime. An estimate from list prices. */
export function readyMonthlyUsd(env: NodeJS.ProcessEnv = process.env): number {
  const usd =
    env.FACTORY_RUNTIME === 'ecs'
      ? hourlyUsd(0.25, 0.5, false) * HOURS_PER_MONTH
      : env.FACTORY_RUNTIME === 'cloudrun'
        ? (CLOUD_RUN_VCPU_SECOND + 0.5 * CLOUD_RUN_GIB_SECOND) * 3600 * HOURS_PER_MONTH
        : 0; // the factory's own computer
  return Math.round(usd);
}

const MEASURED_RUNS = 20;
const median = (all: number[]): number | undefined => (all.length ? Number([...all].sort((a, b) => a - b)[Math.floor((all.length - 1) / 2)]!.toFixed(1)) : undefined);

/** RT4: seconds from asking for a container to the first model call, over an agent's latest runs. */
export function startSeconds(runs: readonly Pick<Run, 'createdAt' | 'stages' | 'startedFrom'>[]): { cold?: number; ready?: number } {
  const took = (ready: boolean) =>
    median(
      runs
        .filter((r) => Boolean(r.startedFrom) === ready && r.stages?.launchRequested && r.stages.firstModelCall)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, MEASURED_RUNS)
        .map((r) => (Date.parse(r.stages!.firstModelCall!) - Date.parse(r.stages!.launchRequested!)) / 1000),
    );
  const cold = took(false);
  const ready = took(true);
  return { ...(cold !== undefined ? { cold } : {}), ...(ready !== undefined ? { ready } : {}) };
}

/** What the settings page shows beside the always-warm switch. */
export function warmView(state: FactoryState, agentId: string) {
  return {
    supported: state.ready?.supported === true,
    estMonthlyUsd: readyMonthlyUsd(),
    ...(state.ready?.status(agentId) ?? { waiting: false }),
    secondsToFirstModelCall: startSeconds(state.runs.list({ agentId })),
  };
}

/** The container's secret is its only identity, and opens nothing but its own claim. */
async function answerReadyContainer(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, id: string): Promise<void> {
  const secret = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
  if (!secret || !state.ready) return json(res, 401, { error: 'unauthorized' });
  const body = (await readJson(req)) as { confirm?: unknown } | null;
  const gone = new AbortController();
  res.once('close', () => gone.abort());
  const answer = await state.ready.ask(id, secret, body?.confirm === true, gone.signal);
  if (gone.signal.aborted) return;
  res.setHeader('Cache-Control', 'no-store');
  if (answer.status === 200) return json(res, 200, answer.body);
  if (answer.status === 204) return void res.writeHead(204).end();
  json(res, answer.status, { error: answer.status === 410 ? 'run_not_waiting' : 'unauthorized' });
}

export async function handleReadyContainers(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  const claim = path.match(/^\/api\/v1\/ready-containers\/([^/]+)\/claim$/);
  if (claim && req.method === 'POST') {
    await answerReadyContainer(state, req, res, claim[1]);
    return true;
  }
  return false;
}
