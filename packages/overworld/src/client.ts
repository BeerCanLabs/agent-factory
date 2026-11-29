/**
 * Overworld control-plane client (#621, GAP-301 / TSK-382). Reads `GET /api/v1/topology` and `GET /api/v1/agents`
 * (`placement` on each agent record) using the caller's session or injected fetcher; holds no credentials or rules.
 */
import type { Placement, Topology } from '@beercanlabs/factory-contract';

export type OverworldAgentRecord = {
  id: string;
  name?: string;
  placement: Placement;
};

export type OverworldSnapshot = {
  topology: Topology;
  agents: readonly OverworldAgentRecord[];
};

export type OverworldClient = {
  fetchTopology(): Promise<Topology>;
  fetchAgents(): Promise<readonly OverworldAgentRecord[]>;
};

export type OverworldClientOptions = {
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  credentials?: RequestCredentials;
  headers?: Record<string, string>;
};

async function fetchJson(
  fetchImpl: typeof globalThis.fetch,
  url: string,
  options: { credentials: RequestCredentials; headers?: Record<string, string> },
): Promise<unknown> {
  const res = await fetchImpl(url, {
    method: 'GET',
    credentials: options.credentials,
    headers: { accept: 'application/json', ...options.headers },
  });
  if (!res.ok) throw new Error(`Overworld request ${url} failed with status ${res.status}`);
  return res.json();
}

function isPlacement(value: unknown): value is Placement {
  if (!value || typeof value !== 'object') return false;
  const p = value as Record<string, unknown>;
  return typeof p.state === 'string' && typeof p.building === 'string' && typeof p.presence === 'string';
}

export function createOverworldClient(options: OverworldClientOptions = {}): OverworldClient {
  const base = (options.baseUrl ?? '').replace(/\/+$/, '');
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('fetch is not available');
  const reqOpts = { credentials: options.credentials ?? 'include', headers: options.headers };

  return {
    async fetchTopology(): Promise<Topology> {
      const data = await fetchJson(fetchImpl, `${base}/api/v1/topology`, reqOpts);
      if (!data || typeof data !== 'object' || !Array.isArray((data as Topology).buildings) || !Array.isArray((data as Topology).stations)) {
        throw new Error('Malformed topology payload from /api/v1/topology');
      }
      return data as Topology;
    },
    async fetchAgents(): Promise<readonly OverworldAgentRecord[]> {
      const data = await fetchJson(fetchImpl, `${base}/api/v1/agents`, reqOpts);
      if (!Array.isArray(data)) throw new Error('Malformed agents payload from /api/v1/agents');
      return data
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'))
        .map((item) => {
          if (!isPlacement(item.placement)) {
            throw new Error(`Agent ${String(item.id)} is missing placement from control plane`);
          }
          return {
            id: String(item.id),
            ...(typeof item.name === 'string' ? { name: item.name } : {}),
            placement: item.placement,
          };
        });
    },
  };
}

export async function loadOverworldSnapshot(client: OverworldClient): Promise<OverworldSnapshot> {
  const [topology, agents] = await Promise.all([client.fetchTopology(), client.fetchAgents()]);
  return { topology, agents };
}
