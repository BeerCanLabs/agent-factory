/**
 * E11: what agents tried at connected systems that nobody declared or approved, so a missing declaration is quick to
 * find and fix. Built from the rows the gatekeeper-egress writes; those hold only the shape of a path, never an id, a
 * name or a query.
 */
import type http from 'node:http';
import { json, requirePrivilege, type FactoryState } from './app.js';

/** What each ledger action means here: was the request refused, or only recorded and still sent. */
const OUTCOMES: Record<string, 'refused' | 'recorded'> = {
  EGRESS_DENIED_ACTION_NOT_DECLARED: 'refused',
  EGRESS_DENIED_ACTION_NOT_GRANTED: 'refused',
  EGRESS_UNDECLARED_ACTION: 'recorded',
};
const ACTIONS = Object.keys(OUTCOMES);
const DAY_MS = 86_400_000;
const DEFAULT_DAYS = 7;
/** The ledger keeps at least a week at hand (`replay`), so a longer report could miss rows without saying so. */
const MAX_DAYS = 7;

export type UndeclaredAction = {
  agentId: string;
  system: string;
  /** Absent on a row that kept none. */
  method?: string;
  path?: string;
  count: number;
  lastSeen: string;
  outcome: 'refused' | 'recorded';
  /** The agent declares it, and no policy owner has approved it (or it was asked for by the system's own address). */
  needsApproval?: true;
};

/** One line per agent, system, action and outcome; the most recent first. */
export function undeclaredActions(state: FactoryState, opts: { agentId?: string; days?: number; now?: number } = {}): UndeclaredAction[] {
  const from = new Date((opts.now ?? Date.now()) - (opts.days ?? DEFAULT_DAYS) * DAY_MS).toISOString();
  const groups = new Map<string, UndeclaredAction>();
  for (const row of state.ledger.replay({ from, actions: ACTIONS })) {
    if (row.timestamp < from || (opts.agentId && row.agentId !== opts.agentId)) continue;
    const outcome = OUTCOMES[row.action ?? ''];
    if (!outcome) continue;
    const system = row.route ?? 'unknown';
    const key = JSON.stringify([row.agentId, system, row.method, row.pathShape, row.action]);
    const group = groups.get(key);
    if (group) {
      group.count++;
      if (row.timestamp > group.lastSeen) group.lastSeen = row.timestamp;
    } else {
      groups.set(key, { agentId: row.agentId, system, ...(row.method ? { method: row.method } : {}), ...(row.pathShape ? { path: row.pathShape } : {}), count: 1, lastSeen: row.timestamp, outcome, ...(row.action === 'EGRESS_DENIED_ACTION_NOT_GRANTED' ? { needsApproval: true as const } : {}) });
    }
  }
  return [...groups.values()].sort((a, b) => (a.lastSeen < b.lastSeen ? 1 : a.lastSeen > b.lastSeen ? -1 : b.count - a.count));
}

/** `GET /api/v1/egress/undeclared-actions[?agent=<id>&days=<1-7>]`: for the person who can approve what is missing. */
export async function handleUndeclaredActions(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  if (!(path === '/api/v1/egress/undeclared-actions' && req.method === 'GET')) return false;
  if (!(await requirePrivilege(req, res, state, 'policy.set'))) return true;
  const query = new URL(req.url ?? '/', 'http://factory.local').searchParams;
  const days = query.has('days') ? Number(query.get('days')) : DEFAULT_DAYS;
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) return json(res, 400, { error: 'invalid_days', message: `days is a whole number from 1 to ${MAX_DAYS}` }), true;
  const agentId = query.get('agent') || undefined;
  json(res, 200, { days, actions: undeclaredActions(state, { days, ...(agentId ? { agentId } : {}) }) });
  return true;
}
