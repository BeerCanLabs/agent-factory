/**
 * Inspect image build status and logs for an agent deploy (KPF F3, #604; DESIGN_AUTHORITY.md §6.8 L3/L4, §6.3.2 S1).
 *
 *   GET /api/v1/registry/agents/:id/builds            last 10 recorded builds, newest first
 *   GET /api/v1/registry/agents/:id/builds/:buildId   current status from provider + last 200 (cap 1000) redacted log lines
 */
import http from 'node:http';
import type { AgentBuildRecord } from '@beercanlabs/factory-registrar';
import { json, redactRunLog, requirePrivilege, runLogLimit, type FactoryState } from './app.js';

const LIST_BUILDS = /^\/api\/v1\/registry\/agents\/([^/]+)\/builds$/;
const GET_BUILD = /^\/api\/v1\/registry\/agents\/([^/]+)\/builds\/([^/]+)$/;

const SECRET_LOG_PATTERNS: RegExp[] = [
  /\bfk_[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bBasic [A-Za-z0-9+/=]{16,}\b/g,
];

/** Replaces bound secrets, run tokens, and common token shapes with `[REDACTED]`. */
export function redactBuildLog(message: string, secrets: Iterable<string>): string {
  let out = redactRunLog(message, secrets);
  for (const re of SECRET_LOG_PATTERNS) {
    out = out.replace(re, '[REDACTED]');
  }
  return out;
}

/** Sorts recorded agent builds newest-first while preserving insertion order for equal timestamps. */
export function sortBuildsNewestFirst(builds: readonly AgentBuildRecord[]): AgentBuildRecord[] {
  return builds
    .map((b, index) => ({ b, index }))
    .sort((x, y) => (x.b.startedAt > y.b.startedAt ? -1 : x.b.startedAt < y.b.startedAt ? 1 : x.index - y.index))
    .map(({ b }) => b);
}

/** Handles `GET /api/v1/registry/agents/:id/builds` and `GET /api/v1/registry/agents/:id/builds/:buildId`. */
export async function handleAgentBuilds(
  state: FactoryState,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  path: string,
): Promise<boolean> {
  if (req.method !== 'GET') return false;

  const listMatch = path.match(LIST_BUILDS);
  if (listMatch) {
    if (!(await requirePrivilege(req, res, state, 'agents.read'))) return true;
    const agentId = decodeURIComponent(listMatch[1]);
    const agent = state.agents.get(agentId);
    if (!agent) {
      json(res, 404, { error: 'not_found' });
      return true;
    }
    json(res, 200, { agentId, builds: sortBuildsNewestFirst(agent.builds ?? []) });
    return true;
  }

  const getMatch = path.match(GET_BUILD);
  if (!getMatch) return false;
  if (!(await requirePrivilege(req, res, state, 'agents.read'))) return true;
  const agentId = decodeURIComponent(getMatch[1]);
  const buildId = decodeURIComponent(getMatch[2]);
  const agent = state.agents.get(agentId);
  if (!agent) {
    json(res, 404, { error: 'not_found' });
    return true;
  }
  const recorded = (agent.builds ?? []).find((b) => b.buildId === buildId);
  if (!recorded) {
    json(res, 404, { error: 'build_not_found' });
    return true;
  }
  const reader = state.deployProvider?.readBuild;
  if (!reader) {
    json(res, 501, { error: 'builds_unsupported' });
    return true;
  }

  const url = new URL(req.url ?? '/', 'http://factory.local');
  const limit = runLogLimit(url.searchParams.get('limit'));
  try {
    const detail = await reader.call(state.deployProvider!, agentId, buildId, { limit });
    const indexed = (detail.lines ?? []).map((line, index) => ({
      index,
      ts: typeof line.ts === 'string' ? line.ts : '',
      message: redactBuildLog(typeof line.message === 'string' ? line.message : '', state.secretValues ?? []),
    }));
    indexed.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.index - b.index));
    const lines = indexed.slice(-limit).map(({ ts, message }) => ({ ts, message }));
    const status = detail.status && detail.status !== 'UNKNOWN' ? detail.status : recorded.status;
    const phase = detail.phase ?? recorded.phase;
    const startedAt = detail.startedAt ?? recorded.startedAt;
    const endedAt = detail.endedAt ?? recorded.endedAt;
    json(res, 200, {
      buildId: recorded.buildId,
      commit: recorded.commit,
      startedAt,
      ...(endedAt ? { endedAt } : {}),
      status,
      ...(phase ? { phase } : {}),
      lines,
    });
  } catch {
    // Do not copy the provider error: it can name ARNs.
    json(res, 502, { error: 'builds_unavailable' });
  }
  return true;
}
