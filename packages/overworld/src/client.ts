/**
 * Overworld control-plane client (#621, GAP-301 / TSK-382). Reads `GET /api/v1/topology` and `GET /api/v1/agents`
 * (`placement` on each agent record) using the caller's session or injected fetcher; holds no credentials or rules.
 */
import type { Placement, Topology } from '@beercanlabs/factory-contract';
import { BUILDINGS } from './layout.js';

export type OverworldAgentRecord = {
  id: string; name?: string; role?: string; state?: string; error?: string;
  currentSpendUsd?: number; spendLimitUsd?: number | null; placement: Placement;
};
export type OverworldApprovalRecord = {
  approvalId: string; agentId: string; route?: string; tool?: string;
  state: 'pending' | 'approved' | 'rejected' | 'consumed'; kind?: 'held' | 'change' | 'decision';
  hold?: { requestKey: string; kind: string; title: string; summary: string; requiresCap?: boolean };
};
export type OverworldSnapshot = { topology: Topology; agents: readonly OverworldAgentRecord[]; approvals?: readonly OverworldApprovalRecord[] };
export type OverworldClient = {
  fetchTopology(signal?: AbortSignal): Promise<Topology>;
  fetchAgents(signal?: AbortSignal): Promise<readonly OverworldAgentRecord[]>;
  fetchApprovals?(signal?: AbortSignal): Promise<readonly OverworldApprovalRecord[]>;
  wakeAgent?(agentId: string, payload?: Record<string, unknown>, signal?: AbortSignal): Promise<{ runId?: string }>;
  decideHold?(approvalId: string, decision: 'approve' | 'reject', notes?: string, capUsd?: number, signal?: AbortSignal): Promise<unknown>;
};
export type OverworldClientOptions = { baseUrl?: string; fetch?: typeof globalThis.fetch; credentials?: RequestCredentials; headers?: Record<string, string> };

export class OverworldHttpError extends Error {
  constructor(message: string, readonly status: number, readonly body: Record<string, unknown> | null = null) {
    super(message);
    this.name = 'OverworldHttpError';
  }
}
export const isAuthFailure = (err: unknown): boolean => err instanceof OverworldHttpError && (err.status === 401 || err.status === 403);

const VALID_BUILDINGS = new Set<string>(BUILDINGS.map((b) => b.id));
const VALID_PRESENCES = new Set<string>(['bunk', 'roaming', 'stationary']);

async function requestJson(
  fetchImpl: typeof globalThis.fetch,
  url: string,
  opts: { method?: 'GET' | 'POST'; body?: unknown; credentials: RequestCredentials; headers?: Record<string, string>; signal?: AbortSignal },
): Promise<unknown> {
  const headers: Record<string, string> = { accept: 'application/json', ...opts.headers };
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetchImpl(url, {
    method: opts.method ?? 'GET', credentials: opts.credentials, headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  if (!res.ok) {
    let body: Record<string, unknown> | null = null;
    try { const p = await res.json(); if (p && typeof p === 'object' && !Array.isArray(p)) body = p as Record<string, unknown>; } catch { /* ignore */ }
    const detail = typeof body?.message === 'string' ? body.message : typeof body?.error === 'string' ? body.error : '';
    throw new OverworldHttpError(`Overworld request ${url} failed with status ${res.status}${detail ? `: ${detail}` : ''}`, res.status, body);
  }
  return res.json();
}
const fetchJson = (f: typeof globalThis.fetch, url: string, opts: { credentials: RequestCredentials; headers?: Record<string, string>; signal?: AbortSignal }) =>
  requestJson(f, url, opts);

function isPlacement(value: unknown): value is Placement {
  if (!value || typeof value !== 'object') return false;
  const p = value as Record<string, unknown>;
  return typeof p.state === 'string' && typeof p.building === 'string' && VALID_BUILDINGS.has(p.building) && typeof p.presence === 'string' && VALID_PRESENCES.has(p.presence);
}

export function createOverworldClient(options: OverworldClientOptions = {}): OverworldClient {
  const base = (options.baseUrl ?? '').replace(/\/+$/, '');
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('fetch is not available');
  const reqOpts = { credentials: options.credentials ?? 'include', headers: options.headers };

  return {
    async fetchTopology(signal?: AbortSignal): Promise<Topology> {
      const data = await fetchJson(fetchImpl, `${base}/api/v1/topology`, { ...reqOpts, signal });
      const t = data as Partial<Topology> | null;
      if (
        !t ||
        typeof t !== 'object' ||
        !Array.isArray(t.buildings) ||
        !t.buildings.every((b) => b && typeof b.id === 'string' && typeof b.label === 'string') ||
        !Array.isArray(t.stations)
      ) {
        throw new Error('Malformed topology payload from /api/v1/topology');
      }
      return data as Topology;
    },
    async fetchAgents(signal?: AbortSignal): Promise<readonly OverworldAgentRecord[]> {
      const data = await requestJson(fetchImpl, `${base}/api/v1/agents`, { ...reqOpts, signal });
      if (!Array.isArray(data)) throw new Error('Malformed agents payload from /api/v1/agents');
      return data
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'))
        .map((item) => {
          if (!isPlacement(item.placement)) throw new Error(`Agent ${String(item.id)} has missing or invalid placement`);
          return {
            id: String(item.id),
            ...(typeof item.name === 'string' ? { name: item.name } : {}),
            ...(typeof item.role === 'string' ? { role: item.role } : {}),
            ...(typeof item.state === 'string' ? { state: item.state } : {}),
            ...(typeof item.error === 'string' ? { error: item.error } : {}),
            ...(typeof item.currentSpendUsd === 'number' ? { currentSpendUsd: item.currentSpendUsd } : {}),
            ...(typeof item.spendLimitUsd === 'number' || item.spendLimitUsd === null ? { spendLimitUsd: item.spendLimitUsd } : {}),
            placement: item.placement,
          };
        });
    },
    async fetchApprovals(signal?: AbortSignal): Promise<readonly OverworldApprovalRecord[]> {
      const data = await requestJson(fetchImpl, `${base}/api/v1/approvals?state=pending`, { ...reqOpts, signal });
      const list = Array.isArray(data) ? data : (data as { approvals?: unknown[] } | null)?.approvals;
      if (!Array.isArray(list)) throw new Error('Malformed approvals payload from /api/v1/approvals');
      return list.filter((x): x is OverworldApprovalRecord => Boolean(x && typeof x === 'object' && typeof (x as { approvalId?: unknown }).approvalId === 'string' && typeof (x as { agentId?: unknown }).agentId === 'string'));
    },
    wakeAgent(agentId: string, payload: Record<string, unknown> = {}, signal?: AbortSignal) {
      return requestJson(fetchImpl, `${base}/api/v1/agents/${encodeURIComponent(agentId)}/wake`, { ...reqOpts, method: 'POST', body: { input: payload }, signal }) as Promise<{ runId?: string }>;
    },
    decideHold(approvalId: string, decision: 'approve' | 'reject', notes?: string, capUsd?: number, signal?: AbortSignal) {
      const body: Record<string, unknown> = { decision, ...(notes ? { notes } : {}) };
      if (decision === 'approve' && typeof capUsd === 'number' && Number.isFinite(capUsd) && capUsd >= 0 && capUsd <= 1e9) body.capUsd = capUsd;
      return requestJson(fetchImpl, `${base}/api/v1/approvals/${encodeURIComponent(approvalId)}`, { ...reqOpts, method: 'POST', body, signal });
    },
  };
}

export async function loadOverworldSnapshot(client: OverworldClient, signal?: AbortSignal): Promise<OverworldSnapshot> {
  const [topology, agents] = await Promise.all([client.fetchTopology(signal), client.fetchAgents(signal)]);
  return { topology, agents };
}
