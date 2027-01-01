import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { StateFile } from '@beercanlabs/factory-ledger';
import type { AgentRecord } from './catalog.js';

/** Where a failed write is reported; a failed write never fails the request that caused it. */
export type RegistryWarn = (message: string, err: unknown) => void;

/** The runtime version the factory pins new agents to (RT1): its repository and commit, and the image that runs it. */
export type SharedRuntimePin = {
  repo: string;
  commit: string;
  image: string;
  updatedAt?: string;
  updatedBy?: string;
};

/** R2: replace a record whole, keeping its previous copy; a record that cannot be read is left as it is and this throws. */
function write(path: string, value: unknown): void {
  const file = new StateFile<unknown>(path);
  file.read();
  file.write(value);
}

export function saveSharedRuntime(registryDir: string | undefined, pin: SharedRuntimePin): void {
  if (!registryDir) return;
  try {
    write(join(registryDir, '_runtime.json'), pin);
  } catch (err) {
    console.warn(`[registrar] failed to persist shared runtime:`, err);
  }
}

export function loadSharedRuntime(registryDir: string | undefined, env: NodeJS.ProcessEnv = process.env): SharedRuntimePin | undefined {
  if (registryDir) {
    const parsed = new StateFile<SharedRuntimePin>(join(registryDir, '_runtime.json')).read();
    if (parsed && typeof parsed === 'object' && typeof parsed.repo === 'string' && typeof parsed.commit === 'string' && typeof parsed.image === 'string') {
      return parsed;
    }
  }
  const image = env.FACTORY_RUNTIME_IMAGE || env.FACTORY_AGENT_RUNTIME_IMAGE;
  const commit = env.FACTORY_RUNTIME_COMMIT;
  if (image && commit) {
    return {
      repo: env.FACTORY_RUNTIME_REPO || 'https://github.com/BeerCanLabs/agent-factory',
      commit,
      image,
    };
  }
  return undefined;
}

/**
 * RT1 (GAP-574): a rollout of the shared runtime, kept beside the pin it is for, so that a restart goes on with the
 * agents that remain. `remaining` loses an agent only once nothing is left to do for it; `retry` are those of them whose
 * deploy failed and that are tried once more at the end.
 */
export type RuntimeRollout = {
  repo: string;
  commit: string;
  image: string;
  /** Who set the pin; the changes of a resumed rollout are still theirs. */
  actor: string;
  startedAt: string;
  remaining: string[];
  retry: string[];
  /** How many agents it started with. */
  total: number;
  done: boolean;
};

const rolloutFile = (registryDir: string) => new StateFile<RuntimeRollout>(join(registryDir, '_rollout.json'));

export function saveRuntimeRollout(registryDir: string | undefined, rollout: RuntimeRollout): void {
  if (!registryDir) return;
  try {
    rolloutFile(registryDir).write(rollout);
  } catch (err) {
    console.warn(`[registrar] failed to persist the runtime rollout:`, err);
  }
}

/** The last rollout. One that cannot be read is set aside and reported: an older copy could name agents already done. */
export function loadRuntimeRollout(registryDir: string | undefined): RuntimeRollout | undefined {
  if (!registryDir) return undefined;
  const file = rolloutFile(registryDir);
  const r = file.read();
  if (r === undefined && file.damaged === undefined) return undefined;
  const text = (v: unknown) => typeof v === 'string';
  if (
    file.damaged === undefined && r && [r.repo, r.commit, r.image, r.actor, r.startedAt].every(text) &&
    [r.remaining, r.retry].every((ids) => Array.isArray(ids) && ids.every(text)) && typeof r.total === 'number' && typeof r.done === 'boolean'
  ) return r;
  console.error(`[registrar] the stored runtime rollout cannot be read${file.damaged ? ` (${file.damaged})` : ''}; it is not resumed. GET /api/v1/runtime shows which agents are not on the pinned runtime`);
  try {
    file.remove();
  } catch (err) {
    console.warn(`[registrar] the runtime rollout that cannot be read was not set aside:`, err);
  }
  return undefined;
}

/**
 * The agent registry's records on disk: one `<dir>/<agentId>.json` per registered agent, written as
 * `JSON.stringify(agent, null, 2)` so a record survives a restart (and, being a registry record, wins over the static
 * catalog; `loadDynamicRegistry` reads them back). With no directory every method does nothing. A failed write is
 * handed to `warn` and does not throw. A record is replaced whole and its previous copy kept; one that cannot be read is
 * left as it is and not written over (R2). A helper run's record (`ephemeral`, E1.4) lives in memory only and is never
 * written.
 */
export class AgentRegistry {
  constructor(
    private readonly dir: string | undefined,
    private readonly warn: RegistryWarn = (message, err) => console.warn(`[registrar] ${message}`, err),
  ) {}

  /** Creates or replaces the agent's record, creating the directory when needed. */
  save(agent: AgentRecord): void {
    if (!this.dir || agent.ephemeral) return;
    try {
      write(join(this.dir, `${agent.id}.json`), agent);
    } catch (err) {
      this.warn(`failed to persist dynamic agent ${agent.id}:`, err);
    }
  }

  /** Rewrites the record of an agent that already has one (a state change); a built-in or static agent has none, so nothing is written. */
  update(agent: AgentRecord): void {
    if (!this.dir || agent.ephemeral) return;
    try {
      const filePath = join(this.dir, `${agent.id}.json`);
      if (existsSync(filePath) || existsSync(`${filePath}.prev`)) write(filePath, agent);
    } catch (err) {
      this.warn(`failed to persist dynamic agent state ${agent.id}:`, err);
    }
  }

  /** Deletes the agent's record when it has one. */
  remove(agentId: string): void {
    if (!this.dir) return;
    try {
      const filePath = join(this.dir, `${agentId}.json`);
      if (!existsSync(filePath) && !existsSync(`${filePath}.prev`)) return;
      const file = new StateFile(filePath);
      file.read();
      file.remove();
    } catch (err) {
      this.warn(`failed to delete dynamic agent file ${agentId}:`, err);
    }
  }
}

/** The agent registry's records on disk (`registryDir`); with none configured nothing is written. */
export function registryOf(state: { registryDir?: string }): AgentRegistry {
  return new AgentRegistry(state.registryDir, (message, err) => console.warn(`[control-plane] ${message}`, err));
}
