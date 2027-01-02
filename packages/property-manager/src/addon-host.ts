/**
 * §6.20 AS1, AS2 (GAP-423, TSK-514): the add-on host. The Property Manager owns compute, so it runs add-on services:
 * one long-running container per add-on, next to the agent runtimes. Each landing zone has its own host (Docker on
 * compose; ECS and Cloud Run follow in TSK-516 and TSK-517).
 */
export type AddonHostSpec = {
  name: string;
  image: string;
  port: number;
  /** Settings plus the variables the factory sets (ADDON_BASE_PATH, FACTORY_URL, ...). No secret is ever here (AS4). */
  env: Record<string, string>;
};

export type AddonHostStatus = { running: boolean; address?: string; detail?: string };

export type AddonHost = {
  kind: string;
  /** Starts the add-on, or replaces it when its image, port or env changed. Returns its internal address. */
  ensure(spec: AddonHostSpec): Promise<{ address: string }>;
  /** Stops and removes the add-on's container. Its data stays (it is removed only by `purge`). */
  remove(name: string): Promise<void>;
  /** Deletes the add-on's stored data. */
  purge(name: string): Promise<void>;
  status(name: string): Promise<AddonHostStatus>;
  /** What a factory caller must send with a request to an add-on's address. Absent when the network alone decides who may call. */
  callHeaders?(url: string): Promise<Record<string, string>>;
};

/** For tests and for factories with no add-on host: records what was asked and reports a given address. */
export function memoryAddonHost(addressOf: (name: string, port: number) => string = (n, p) => `http://addon-${n}:${p}`): AddonHost & {
  specs: Map<string, AddonHostSpec>;
  purged: string[];
} {
  const specs = new Map<string, AddonHostSpec>();
  const purged: string[] = [];
  return {
    kind: 'memory',
    specs,
    purged,
    async ensure(spec) {
      specs.set(spec.name, { ...spec, env: { ...spec.env } });
      return { address: addressOf(spec.name, spec.port) };
    },
    async remove(name) {
      specs.delete(name);
    },
    async purge(name) {
      purged.push(name);
    },
    async status(name) {
      const s = specs.get(name);
      return s ? { running: true, address: addressOf(name, s.port) } : { running: false };
    },
  };
}
