/**
 * SK4, S1, L4, RT1: the pool of ready containers (docs/design/ready-pool.md).
 *
 *   GET /api/v1/ready-pool                                  the setting, what waits, what it costs, what starts take
 *   PUT /api/v1/ready-pool                                  {enabled, size}, by a factory admin; off by default
 *   GET /api/v1/runs/:id/skills/:skillId/package            one approved package of the run's agent (run token)
 *   GET|PUT|DELETE /api/v1/runs/:id/memory-objects[/<key>]  the run's own memory, where memory is a folder (run token)
 *
 * A pool container belongs to nobody until a run is given to it (property-manager/src/ready.ts). This file says which runs may
 * have one and what each needs then: its agent's approved skills and its agent's memory, and no other's.
 */
import http from 'node:http';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { FACTORY_STORE_URI, VersionConflictError, openObjects, safeName, type SkillPin } from '@beercanlabs/factory-hydrate';
import { StateFile } from '@beercanlabs/factory-ledger';
import { READY_POOL_COMPUTE, effectiveMindPrefix, memoryFolder, type ReadyPool, type Run } from '@beercanlabs/factory-property-manager';
import type { AgentRecord } from '@beercanlabs/factory-registrar';
import { authenticateRun, json, readBufferBody, readJson, requirePrivilege, type FactoryState } from './app.js';
import { buildSkillsFor, isDeploying, sameSkills } from './apply.js';
import { readyMonthlyUsd, startSeconds } from './ready-containers.js';
import { skillPackageStore } from './skills.js';

export type ReadyPoolSetting = { enabled: boolean; size: number };
export const READY_POOL_MAX = 20;
const OFF: ReadyPoolSetting = { enabled: false, size: 2 };
/** Above the largest memory a container can hold in its own /tmp. */
const MEMORY_OBJECT_MAX = 256 * 1024 * 1024;

const isSetting = (v: unknown): v is ReadyPoolSetting => {
  const s = v as ReadyPoolSetting | null;
  return typeof s?.enabled === 'boolean' && Number.isInteger(s.size) && s.size >= 1 && s.size <= READY_POOL_MAX;
};

/** The one setting, kept in the data folder. A file that cannot be read turns the pool off. */
export class ReadyPoolSettings {
  private readonly file?: StateFile<ReadyPoolSetting>;
  private now = OFF;
  constructor(path?: string) {
    if (!path) return;
    this.file = new StateFile<ReadyPoolSetting>(path, {
      parse: (raw) => {
        if (!isSetting(raw)) throw new Error('not a ready pool setting');
        return raw;
      },
    });
    const stored = this.file.read();
    if (stored && !this.file.damaged) this.now = stored;
  }
  get(): ReadyPoolSetting {
    return this.now;
  }
  set(next: ReadyPoolSetting): void {
    this.file?.write(next);
    this.now = next;
  }
}

/** What the pool asks of the control plane. */
export function readyPool(state: FactoryState, env: NodeJS.ProcessEnv = process.env): ReadyPool {
  let made: string | undefined;
  return {
    settings: () => state.readyPool?.get() ?? OFF,
    image: () => (state.deployProvider?.provisionHelperCompute && memoryUri(state, env) ? state.sharedRuntime?.image : undefined),
    async prepare(image) {
      if (made === image) return;
      await state.deployProvider!.provisionHelperCompute!(READY_POOL_COMPUTE, image);
      made = image;
    },
    job: (agent, run, secrets) => poolJob(state, agent, run, secrets, env),
  };
}

/** Where a pool container finds memory: the bucket, or the control plane where memory is a folder. Undefined: neither can be limited to one agent. */
function memoryUri(state: FactoryState, env: NodeJS.ProcessEnv): string | undefined {
  const store = state.mind?.store;
  if (!store) return undefined;
  if (!store.uri) return store.root ? FACTORY_STORE_URI : undefined;
  return store.uri.startsWith('s3://') && !env.FACTORY_MEMORY_ACCESS_ROLE_ARN ? undefined : store.uri;
}

/** The environment a pool container needs for this run, or undefined when the run must have a container of its own. */
export function poolJob(state: FactoryState, agent: AgentRecord, run: Run, secrets: Record<string, string>, env: NodeJS.ProcessEnv = process.env): Record<string, string> | undefined {
  const pin = state.sharedRuntime;
  const uri = memoryUri(state, env);
  // An agent with code of its own is not on the shared runtime (always warm is for it), and one that is behind keeps its version (RT1).
  if (!pin?.image || !uri || agent.createdFrom !== 'configuration' || agent.ephemeral) return undefined;
  if (agent.deployedRuntime?.image !== pin.image || agent.deployedRuntime.commit !== pin.commit || isDeploying(state, agent.id)) return undefined;
  // S1: a secret that is bound to the agent's own container is not sent to another.
  if (Object.keys(secrets).length > 0) return undefined;
  const built = buildSkillsFor(state, agent.id);
  if (!built.ok || !sameSkills(agent.deployedSkills ?? [], built.skills)) return undefined;
  const pins: SkillPin[] = [];
  for (const { id, version, packageHash } of built.skills) {
    if (!packageHash) return undefined; // built from a repository: there is no package to fetch and check
    pins.push({ id, version, packageHash });
  }
  return {
    AGENT_ID: agent.id,
    MEMORY_PREFIX: memoryFolder(effectiveMindPrefix(agent), run.teamId),
    MEMORY_STORE_URI: uri,
    FACTORY_MEMORY_ACCESS: 'run',
    ...(pins.length ? { FACTORY_SKILL_PACKAGES: JSON.stringify(pins) } : {}),
  };
}

function view(state: FactoryState) {
  const runs = state.runs.list().filter((r) => r.startedFrom !== 'warm' && state.agents.get(r.agentId)?.createdFrom === 'configuration');
  const perContainer = readyMonthlyUsd();
  const setting = state.readyPool?.get() ?? OFF;
  return {
    ...setting,
    maxSize: READY_POOL_MAX,
    ...(state.ready?.poolStatus() ?? { supported: false, waiting: 0, starting: 0 }),
    estMonthlyUsdPerContainer: perContainer,
    estMonthlyUsd: perContainer * setting.size,
    secondsToFirstModelCall: startSeconds(runs),
  };
}

async function putSetting(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, actor: string): Promise<void> {
  const body = (await readJson(req)) as Record<string, unknown> | null;
  const before = state.readyPool?.get() ?? OFF;
  const next = { ...before, ...(body && typeof body === 'object' ? body : {}) };
  if (!body || !Object.keys(body).length || Object.keys(body).some((k) => k !== 'enabled' && k !== 'size') || !isSetting(next)) {
    return json(res, 400, { error: 'invalid_ready_pool', message: `Send enabled (true or false), size (a whole number from 1 to ${READY_POOL_MAX}), or both.` });
  }
  if (!state.readyPool || (next.enabled && state.ready?.poolStatus().supported !== true)) {
    return json(res, 501, { error: 'ready_pool_not_supported', message: 'This factory cannot keep containers ready: it needs the shared runtime and a memory store that can be limited to one agent.' });
  }
  if (next.enabled !== before.enabled || next.size !== before.size) {
    try {
      state.readyPool.set({ enabled: next.enabled, size: next.size });
    } catch (err) {
      console.error(`[control-plane] ready pool setting: ${err instanceof Error ? err.message : String(err)}`);
      return json(res, 503, { error: 'ready_pool_not_saved' });
    }
    state.ledger.append({ timestamp: new Date().toISOString(), agentId: 'factory', type: 'action', action: next.enabled ? `READY_POOL_ON:${next.size}` : 'READY_POOL_OFF', actor });
    void state.ready?.tick();
  }
  json(res, 200, view(state));
}

/** SK4: only a skill in the configuration of the run's own agent, and only as approved. The container checks the bytes again. */
async function sendSkill(state: FactoryState, res: http.ServerResponse, run: Run, id: string): Promise<void> {
  const built = buildSkillsFor(state, run.agentId);
  const hash = built.ok ? built.skills.find((s) => s.id === id)?.packageHash : undefined;
  if (!hash) return json(res, 404, { error: 'skill_not_in_configuration' });
  try {
    const store = skillPackageStore(state);
    if (await store.isQuarantined(hash)) return json(res, 409, { error: 'skill_unavailable' });
    const body = await store.get(hash);
    if (!body) return json(res, 404, { error: 'skill_unavailable' });
    res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
    res.end(body);
  } catch (err) {
    console.error(`[control-plane] skill package ${id} for run ${run.runId}: ${err instanceof Error ? err.message : String(err)}`);
    json(res, 409, { error: 'skill_unavailable' });
  }
}

/** True when any part of the path under `root` is a link: nothing an agent wrote may lead to another folder. */
async function leavesFolder(root: string, path: string): Promise<boolean> {
  let at = root;
  for (const part of path.split('/')) {
    at = join(at, part);
    const s = await lstat(at).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return undefined;
      throw err;
    });
    if (!s) return false;
    if (s.isSymbolicLink()) return true;
  }
  return false;
}

/** RT9: which folder is decided by the run, never by the request. */
async function memoryObjects(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, run: Run, encoded: string | undefined): Promise<void> {
  const agent = state.agents.get(run.agentId);
  if (!agent || agent.ephemeral || run.trigger === 'smoke') return json(res, 403, { error: 'run_has_no_memory' });
  const root = state.mind?.store.uri ? undefined : state.mind?.store.root;
  if (!root) return json(res, 404, { error: 'not_found' }); // memory is in a bucket, which has its own limited access
  const folder = memoryFolder(effectiveMindPrefix(agent), run.teamId);
  const store = openObjects({ root }, folder);
  res.setHeader('Cache-Control', 'no-store');
  if (encoded === undefined) {
    if (await leavesFolder(root, folder)) return json(res, 403, { error: 'forbidden' });
    const objects = await store.list(new URL(req.url ?? '/', 'http://factory.local').searchParams.get('prefix') ?? '');
    return json(res, 200, { objects: Object.fromEntries(objects) });
  }
  let key = '';
  try {
    key = decodeURIComponent(encoded);
  } catch {
    // An empty key is refused below.
  }
  if (!safeName(key)) return json(res, 400, { error: 'invalid_key' });
  if (await leavesFolder(root, `${folder}/${key}`)) return json(res, 403, { error: 'forbidden' });
  try {
    if (req.method === 'GET') {
      const { body, version } = await store.get(key);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length, 'x-object-version': version });
      return void res.end(body);
    }
    if (req.method === 'DELETE') {
      await store.delete(key);
      return void res.writeHead(204).end();
    }
    const body = await readBufferBody(req, MEMORY_OBJECT_MAX);
    const match = req.headers['if-match'];
    const ifVersion = req.headers['if-none-match'] === '*' ? null : match;
    json(res, 200, await store.put(key, body, ifVersion === undefined ? {} : { ifVersion }));
  } catch (err) {
    if (err instanceof VersionConflictError) return json(res, 412, { error: 'version_conflict' });
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'EISDIR') return json(res, 404, { error: 'not_found' });
    throw err;
  }
}

/** Every route of this file. */
export async function handleReadyPool(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  if (path === '/api/v1/ready-pool' && (req.method === 'GET' || req.method === 'PUT')) {
    const who = await requirePrivilege(req, res, state, req.method === 'GET' ? 'agents.read' : 'runtime.set');
    if (!who) return true;
    if (req.method === 'GET') json(res, 200, view(state));
    else await putSetting(state, req, res, who.actor);
    return true;
  }
  const skill = path.match(/^\/api\/v1\/runs\/([^/]+)\/skills\/([^/]+)\/package$/);
  if (skill && req.method === 'GET') {
    const run = await authenticateRun(req, res, state, skill[1]!);
    if (run) await sendSkill(state, res, run, skill[2]!);
    return true;
  }
  const list = path.match(/^\/api\/v1\/runs\/([^/]+)\/memory-objects$/);
  if (list && req.method === 'GET') {
    const run = await authenticateRun(req, res, state, list[1]!);
    if (run) await memoryObjects(state, req, res, run, undefined);
    return true;
  }
  const one = path.match(/^\/api\/v1\/runs\/([^/]+)\/memory-objects\/([^/]+)$/);
  if (one && (req.method === 'GET' || req.method === 'PUT' || req.method === 'DELETE')) {
    const run = await authenticateRun(req, res, state, one[1]!);
    if (run) await memoryObjects(state, req, res, run, one[2]);
    return true;
  }
  return false;
}
