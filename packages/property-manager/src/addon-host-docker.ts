/**
 * §6.20 (TSK-514): the compose add-on host. Each add-on is one container on the internal agent network (no internet:
 * its only exits are the control plane and the gatekeeper-egress, E6), hardened like an agent container, with a named
 * volume of its own mounted at ADDON_DATA_DIR so its data survives restarts and upgrades.
 */
import { createHash } from 'node:crypto';
import type { DockerApi } from './runtime-docker.js';
import type { AddonHost, AddonHostSpec } from './addon-host.js';

export const ADDON_DATA_MOUNT = '/data';

export type DockerAddonHostOptions = {
  api: DockerApi;
  /** The internal network add-ons join (the agent network). */
  network: string;
  memoryMb?: number;
  user?: string;
};

export function addonContainerName(name: string): string {
  return `factory-addon-${name}`;
}

export function addonVolumeName(name: string): string {
  return `factory-addon-${name}-data`;
}

/** A fingerprint of everything that, when changed, needs a new container. Holds no setting values in clear. */
export function addonSpecHash(spec: AddonHostSpec): string {
  const env = Object.keys(spec.env).sort().map((k) => `${k}=${spec.env[k]}`);
  return createHash('sha256').update(JSON.stringify([spec.image, spec.port, env])).digest('hex').slice(0, 16);
}

export function dockerAddonHost(opts: DockerAddonHostOptions): AddonHost {
  const api = opts.api;
  const addressOf = (name: string, port: number) => `http://${addonContainerName(name)}:${port}`;

  async function inspect(name: string): Promise<{ id: string; running: boolean; hash?: string; port?: number } | undefined> {
    const res = await api('GET', `/containers/${addonContainerName(name)}/json`);
    if (res.status === 404) return undefined;
    if (res.status !== 200) throw new Error(`container inspect ${res.status}`);
    const labels = (res.body.Config?.Labels ?? {}) as Record<string, string>;
    return { id: String(res.body.Id), running: Boolean(res.body.State?.Running), hash: labels['factory.addon.spec'], port: Number(labels['factory.addon.port']) || undefined };
  }

  async function removeContainer(name: string) {
    await api('DELETE', `/containers/${addonContainerName(name)}?force=true`).catch(() => undefined);
  }

  return {
    kind: 'docker',
    async ensure(spec) {
      const hash = addonSpecHash(spec);
      const current = await inspect(spec.name);
      if (current?.running && current.hash === hash) return { address: addressOf(spec.name, spec.port) };
      if (current) await removeContainer(spec.name);
      const volume = addonVolumeName(spec.name);
      const vol = await api('POST', '/volumes/create', { Name: volume, Labels: { 'factory.addon': spec.name } });
      if (vol.status !== 201 && vol.status !== 200) throw new Error(`volume create ${vol.status}`);
      const env = { ...spec.env, ADDON_DATA_DIR: ADDON_DATA_MOUNT, PORT: String(spec.port) };
      const body = {
        Image: spec.image,
        Env: Object.entries(env).map(([k, v]) => `${k}=${v}`),
        Labels: { 'factory.addon': spec.name, 'factory.addon.spec': hash, 'factory.addon.port': String(spec.port) },
        User: opts.user ?? '1000:1000',
        ExposedPorts: { [`${spec.port}/tcp`]: {} },
        HostConfig: {
          NetworkMode: opts.network,
          Privileged: false,
          ReadonlyRootfs: true,
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges:true'],
          Tmpfs: { '/tmp': 'rw,size=128m' },
          Memory: (opts.memoryMb ?? 512) * 1024 * 1024,
          PidsLimit: 256,
          RestartPolicy: { Name: 'unless-stopped' },
          Mounts: [{ Type: 'volume', Source: volume, Target: ADDON_DATA_MOUNT }],
        },
        NetworkingConfig: { EndpointsConfig: { [opts.network]: { Aliases: [addonContainerName(spec.name)] } } },
      };
      let create = await api('POST', `/containers/create?name=${addonContainerName(spec.name)}`, body);
      if (create.status === 404 && /@sha256:[0-9a-f]{64}$/i.test(spec.image)) {
        create = await api('POST', `/containers/create?name=${addonContainerName(spec.name)}`, { ...body, Image: `sha256:${spec.image.split('@sha256:')[1]}` });
      }
      if (create.status !== 201) throw new Error(`container create ${create.status}: ${JSON.stringify(create.body)}`);
      const start = await api('POST', `/containers/${String(create.body.Id)}/start`);
      if (start.status !== 204 && start.status !== 304) {
        await removeContainer(spec.name);
        throw new Error(`container start ${start.status}`);
      }
      return { address: addressOf(spec.name, spec.port) };
    },
    async remove(name) {
      await removeContainer(name);
    },
    async purge(name) {
      await removeContainer(name);
      await api('DELETE', `/volumes/${addonVolumeName(name)}`).catch(() => undefined);
    },
    async status(name) {
      const c = await inspect(name);
      if (!c) return { running: false, detail: 'no container' };
      return c.running ? { running: true, address: addressOf(name, c.port ?? 8080) } : { running: false, detail: 'container stopped' };
    },
  };
}
