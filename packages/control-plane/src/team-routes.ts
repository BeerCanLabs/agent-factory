/**
 * Teams (DESIGN_AUTHORITY.md §6.18 RT9): factory records an admin keeps.
 *
 *   GET    /api/v1/teams        List teams, each with the agents that serve it, and how close the factory is to its limits
 *   POST   /api/v1/teams        Create a team { id, name, members, channels }
 *   GET    /api/v1/teams/:id    One team
 *   PUT    /api/v1/teams/:id    Change its name, members or channels (a list given replaces the one kept)
 *   DELETE /api/v1/teams/:id    Delete it. Refused while an agent serves it. Its memory is kept and its id is not used again.
 *
 * All need `groups.manage` (an admin) and every change is ledgered.
 */
import type http from 'node:http';
import { payloadHash } from '@beercanlabs/factory-ledger';
import { TeamStoreError } from '@beercanlabs/factory-registrar';
import type { Team } from '@beercanlabs/factory-contract';
import { capacityOf } from './capacity.js';
import { json, readJson, requirePrivilege, type FactoryState } from './app.js';
import { noteMembers } from './addon-setup.js';

const TEAM_ITEM = /^\/api\/v1\/teams\/([a-z0-9][a-z0-9-]{0,62})$/;
const STATUS: Record<TeamStoreError['code'], number> = { invalid_team: 400, team_exists: 409, team_id_used: 409, team_not_found: 404, channel_taken: 409 };

export function agentsServing(state: FactoryState, teamId: string): string[] {
  return [...state.agents.keys()].filter((id) => state.policies.has(id) && (state.policies.get(id).teams ?? []).includes(teamId)).sort();
}

/** The same for every team at once, for a list: each policy is read one time. */
export function agentsByTeam(state: FactoryState): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const id of [...state.agents.keys()].sort()) {
    if (!state.policies.has(id)) continue;
    for (const team of new Set(state.policies.get(id).teams ?? [])) {
      const have = out.get(team);
      if (have) have.push(id);
      else out.set(team, [id]);
    }
  }
  return out;
}

export async function handleTeamRoutes(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  if (path === '/api/v1/teams') {
    if (req.method === 'GET' || req.method === 'POST') return handleTeam(state, req, res);
    return false;
  }
  const item = path.match(TEAM_ITEM);
  if (!item) return false;
  if (req.method === 'GET' || req.method === 'PUT' || req.method === 'DELETE') return handleTeam(state, req, res, item[1]);
  return false;
}

async function handleTeam(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, id?: string): Promise<true> {
  const { method } = req;
  const principal = await requirePrivilege(req, res, state, 'groups.manage');
  if (!principal) return true;
  const store = state.teams;
  if (!store) return json(res, 503, { error: 'teams_unavailable' }), true;
  const shown = (team: Team) => ({ ...team, agents: agentsServing(state, team.id) });
  const row = (action: string, team: { id: string }) =>
    state.ledger.append({ timestamp: new Date().toISOString(), agentId: 'factory', type: 'action', action, actor: principal.actor, teamId: team.id, payloadSha256: payloadHash(team) });

  if (method === 'GET' && !id) {
    const serving = agentsByTeam(state);
    return json(res, 200, { teams: store.list().map((t) => ({ ...t, agents: serving.get(t.id) ?? [] })), capacity: capacityOf(state) }), true;
  }
  if (method === 'GET' && id) {
    const team = store.get(id);
    return json(res, team ? 200 : 404, team ? { team: shown(team) } : { error: 'team_not_found' }), true;
  }
  if (method === 'DELETE' && id) {
    if (!store.has(id)) return json(res, 404, { error: 'team_not_found' }), true;
    const agents = agentsServing(state, id);
    if (agents.length) return json(res, 409, { error: 'team_in_use', message: 'take the team off these agents first', agents }), true;
    store.delete(id);
    row('TEAM_DELETED', { id });
    return json(res, 200, { deleted: true, id }), true;
  }
  const body = await readJson(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'invalid_json', message: 'body must be a JSON object' }), true;
  try {
    const team = id ? store.update(id, body) : store.create(body);
    noteMembers(state, team);
    row(id ? 'TEAM_UPDATED' : 'TEAM_CREATED', team);
    json(res, id ? 200 : 201, { team: shown(team) });
  } catch (err) {
    if (!(err instanceof TeamStoreError)) throw err;
    json(res, STATUS[err.code], { error: err.code, message: err.message });
  }
  return true;
}
