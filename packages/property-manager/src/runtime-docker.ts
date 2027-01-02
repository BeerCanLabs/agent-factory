import http from 'node:http';
import type { AgentRecord } from '@beercanlabs/factory-registrar';
import type { DeployProvider, Runtime, TaskStatus } from './runtime.js';
import { WORKSPACE_LAUNCH, workspaceSize, type WorkspaceSize } from './workspace-size.js';

export type DockerApi = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;

/** Docker Engine API (v1.45, Docker 26+ for volume subpaths) over a unix socket or tcp://host:port. */
export function dockerApi(host: string): DockerApi {
  const target = host.startsWith('unix://')
    ? { socketPath: host.slice('unix://'.length) }
    : (() => {
        const u = new URL(host.replace(/^tcp:/, 'http:'));
        return { hostname: u.hostname, port: Number(u.port || 2375) };
      })();
  return (method, path, body) =>
    new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const req = http.request(
        { ...target, method, path: `/v1.45${path}`, headers: { 'content-type': 'application/json', ...(data ? { 'content-length': String(data.length) } : {}) } },
        (res) => {
          let text = '';
          res.on('data', (c) => (text += c));
          res.on('end', () => {
            let parsed: unknown = text;
            try {
              parsed = text ? JSON.parse(text) : {};
            } catch {
              /* plain text error */
            }
            resolve({ status: res.statusCode ?? 0, body: parsed });
          });
        },
      );
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
}

export type DockerRuntimeOptions = {
  api: DockerApi;
  /** agentId -> image. Agents not listed cannot be started. */
  images: Record<string, string>;
  /** CF6: the pinned shared runtime image (RT1), run for every agent created from a configuration. Those agents have no entry above. */
  sharedImage?: string;
  /** The internal-only network agents join; its only exits are the control plane and the gatekeeper-egress. */
  network: string;
  /** Named volume holding every agent's mind; each run mounts only its own subpath. */
  mindVolume?: string;
  /** Create the agent's subpath inside the mind volume before mounting it (Docker requires it to exist). */
  ensureMindPath?: (prefix: string) => void;
  memoryMb?: number;
  /** RT10: the size of a run with a workspace. */
  workspaceSize?: WorkspaceSize;
  /** uid:gid agents run as; must own their mind subpath. */
  user?: string;
};

/**
 * Compose-host runtime: one container per run on an internal network, started and stopped through
 * the Docker API. Containers are hardened here (no privileges, read-only root, dropped capabilities)
 * because the API itself cannot be restricted by request body.
 */
export function dockerRuntime(opts: DockerRuntimeOptions): Runtime {
  // container id -> agent id: an agent may have several runs, and each container is one run's.
  const running = new Map<string, string>();
  const runningFor = (id: string) => [...running].filter(([, a]) => a === id).map(([c]) => c);
  const api = opts.api;

  async function remove(id: string) {
    await api('DELETE', `/containers/${id}?force=true`).catch(() => undefined);
  }

  return {
    readyContainers: true,
    running: (id) => runningFor(id).length > 0,
    async start(agent, secrets, ctx) {
      const image = opts.images[agent.id] ?? (agent.createdFrom === 'configuration' ? (agent.artifact || opts.sharedImage) : undefined);
      if (!image) throw new Error(`no image mapped for ${agent.id} (FACTORY_DOCKER_IMAGES)`);
      // RT9: a team's run is given that team's folder, and nothing else of the store is mounted.
      const prefix = ctx.memoryPrefix ?? agent.memoryPrefix ?? agent.id;
      // SK4: a pool container has no agent yet, so no part of the memory volume is in it.
      const mindVolume = ctx.ready === 'pool' ? undefined : opts.mindVolume;
      if (mindVolume) opts.ensureMindPath?.(prefix);
      const env = {
        ...secrets,
        ...ctx.runEnv,
        AGENT_ID: agent.id,
        MEMORY_DIR: '/tmp/mind',
        MEMORY_PREFIX: prefix,
        ...(mindVolume ? { MEMORY_STORE_DIR: '/store' } : {}),
      };
      const workspace = ctx.workspace ? (opts.workspaceSize ?? workspaceSize()) : undefined;
      const containerSpec = {
        Image: image,
        Env: Object.entries(env).map(([k, v]) => `${k}=${v}`),
        Labels: { 'factory.run': ctx.runId, 'factory.agent': agent.id },
        User: workspace ? WORKSPACE_LAUNCH.user : (opts.user ?? '1000:1000'),
        ...(workspace ? { Entrypoint: [...WORKSPACE_LAUNCH.entrypoint], Cmd: [...WORKSPACE_LAUNCH.command] } : {}),
        HostConfig: {
          NetworkMode: opts.network,
          Privileged: false,
          ReadonlyRootfs: true,
          CapDrop: ['ALL'],
          Init: true,
          // RT10: a workspace's first program starts the agent and the repository's code as two different users.
          ...(workspace ? { CapAdd: ['SETUID', 'SETGID'] } : {}),
          SecurityOpt: ['no-new-privileges:true'],
          // `exec`: what a build makes there is run by its tests.
          Tmpfs: { '/tmp': workspace ? `rw,exec,size=${workspace.tmpMiB}m` : 'rw,size=256m' },
          Memory: (workspace?.memoryMiB ?? opts.memoryMb ?? 512) * 1024 * 1024,
          ...(workspace ? { NanoCpus: (workspace.cpuUnits / 1024) * 1e9 } : {}),
          PidsLimit: workspace ? 1024 : 256,
          Mounts: mindVolume
            ? [{ Type: 'volume', Source: mindVolume, Target: `/store/${prefix}`, VolumeOptions: { Subpath: prefix } }]
            : [],
        },
      };
      let create = await api('POST', `/containers/create?name=factory-run-${ctx.runId}`, containerSpec);
      if (create.status === 404 && /@sha256:[0-9a-f]{64}$/i.test(image)) {
        create = await api('POST', `/containers/create?name=factory-run-${ctx.runId}`, {
          ...containerSpec,
          Image: `sha256:${image.split('@sha256:')[1]}`,
        });
      }
      if (create.status !== 201) throw new Error(`container create ${create.status}: ${JSON.stringify(create.body)}`);
      const id = String(create.body.Id);
      const start = await api('POST', `/containers/${id}/start`);
      if (start.status !== 204 && start.status !== 304) {
        await remove(id);
        throw new Error(`container start ${start.status}: ${JSON.stringify(start.body)}`);
      }
      if (!ctx.ready) running.set(id, agent.id);
      return { handle: `docker:${id}` };
    },
    async stop(agent, handle) {
      const ids = handle?.startsWith('docker:') ? [handle.slice(7)] : runningFor(agent.id);
      if (!ids.length) return null;
      await Promise.all(
        ids.map(async (id) => {
          await api('POST', `/containers/${id}/stop?t=120`).catch(() => undefined);
          await remove(id);
          running.delete(id);
        }),
      );
      return 0;
    },
    async status(handle): Promise<TaskStatus> {
      const id = handle.startsWith('docker:') ? handle.slice(7) : handle;
      const res = await api('GET', `/containers/${id}/json`);
      if (res.status === 404) return { state: 'stopped', exitCode: null, reason: 'container gone' };
      if (res.status !== 200) return { state: 'unknown' };
      const st = res.body.State as { Running?: boolean; ExitCode?: number; OOMKilled?: boolean };
      if (st.Running) return { state: 'running' };
      running.delete(id);
      await remove(id);
      return { state: 'stopped', exitCode: st.ExitCode ?? null, reason: st.OOMKilled ? 'OOMKilled' : undefined };
    },
    async deliver() {},
  };
}

export function parseImageMap(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of (raw ?? '').split(',')) {
    const i = pair.indexOf('=');
    if (i > 0) out[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
  return out;
}

export function dockerDeployProvider(images: Record<string, string>): DeployProvider {
  return {
    async buildImage(agentId) {
      return images[agentId] || `factory-agent-${agentId}:dev`;
    },
    async buildSkillsImage(_agentId, base) {
      return base.image;
    },
    async provisionIdentity(agentId) {
      return { identity: `docker:${agentId}` };
    },
    async registerCompute(agentId, imageUri) {
      images[agentId] = imageUri;
    },
    async provisionHelperCompute(computeId, imageUri) {
      images[computeId] = imageUri;
    },
  };
}

