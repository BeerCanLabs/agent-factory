/**
 * Which team a job is for (DESIGN_AUTHORITY.md §6.18 RT9). Decided here, before the run exists, from the caller the factory
 * identified and the admin's records; never from what a message, an agent's input or an agent says.
 *
 * - A team named in the request (`teamId`, beside `input`) is used only if the agent serves it and the caller may act for it.
 *   One exception: a webhook an admin allowed to name a team, by its signed body (AS7, `hookTeam` in addon-setup.ts).
 * - A chat channel an admin gave to a team means that team, under the same check.
 * - Otherwise the caller's team, when exactly one of the agent's teams is theirs. With several the caller must say which.
 *   A team an add-on added (AS7) does not count here: anyone who signs in to the add-on may name its members, and nobody's
 *   work moves to another memory because someone else put them in a team.
 * - A person acts for the teams that list them or one of their groups. A service or an agent only for a team that lists it by name.
 */
import { normalizeActorToPrincipal } from '@beercanlabs/factory-bouncer';
import type { Run } from '@beercanlabs/factory-property-manager';
import type { FactoryState } from './app.js';

export type TeamChoice = { ok: true; teamId?: string } | { ok: false; status: number; body: Record<string, unknown> };

const refuse = (status: number, error: string, message: string, extra: Record<string, unknown> = {}): TeamChoice => ({ ok: false, status, body: { error, message, ...extra } });
const NOT_ALLOWED = () => refuse(403, 'team_not_allowed', 'you may not act for that team');

/** The teams an admin says this agent serves. The fallback policy never counts. */
export function teamsServedBy(state: FactoryState, agentId: string): string[] {
  if (!state.policies.has(agentId)) return [];
  return (state.policies.get(agentId).teams ?? []).filter((id) => state.teams?.has(id));
}

/** True when an admin's record lets this caller act for the team. */
export function mayActFor(state: FactoryState, actor: string, teamId: string): boolean {
  const team = state.teams?.get(teamId);
  return team !== undefined && isAmong(state, actor, team.members);
}

/** True when this list names the caller, or a group a person is in. */
export function isAmong(state: FactoryState, actor: string, list: readonly string[]): boolean {
  let who: string;
  try {
    who = normalizeActorToPrincipal(actor, state.principals).toLowerCase();
  } catch {
    return false;
  }
  if (state.principals && !state.principals.healthy) return false;
  const members = new Set(list.map((m) => m.toLowerCase()));
  if (members.has(who)) return true;
  if (!who.startsWith('user:')) return false;
  const groups = state.groups ? [...state.groups.listUserGroups(actor), ...state.groups.listUserGroups(who)] : [];
  return groups.some((g) => members.has(`group:${g.id}`));
}

export type TeamQuestion = {
  agentId: string;
  /** What the request named, as it came. */
  requested?: unknown;
  /** Who the factory says is asking. Absent: nobody it can place, who may act for no team. */
  actor?: string;
  /** The chat channel the message came from, as the ingress reported it: `discord:<id>` or `buzz:<room>`. */
  channel?: string;
};

export function chooseTeam(state: FactoryState, q: TeamQuestion): TeamChoice {
  const served = teamsServedBy(state, q.agentId);
  const may = (teamId: string) => q.actor !== undefined && mayActFor(state, q.actor, teamId);
  if (q.requested !== undefined && q.requested !== null) {
    if (typeof q.requested !== 'string' || !may(q.requested)) return NOT_ALLOWED();
    if (!served.includes(q.requested)) return refuse(403, 'agent_does_not_serve_team', `${q.agentId} does not work for that team`);
    return { ok: true, teamId: q.requested };
  }
  if (served.length === 0) return { ok: true };
  const mapped = q.channel ? state.teams?.ofChannel(q.channel) : undefined;
  if (mapped) {
    if (!may(mapped)) return NOT_ALLOWED();
    if (!served.includes(mapped)) return refuse(403, 'agent_does_not_serve_team', `${q.agentId} does not work for this channel's team`);
    return { ok: true, teamId: mapped };
  }
  const mine = served.filter((id) => !state.teams?.get(id)?.addedBy && may(id));
  if (mine.length > 1) {
    return refuse(409, 'team_required', 'you belong to more than one team this agent works for; say which one this is for', {
      teams: mine.map((id) => ({ id, name: state.teams?.get(id)?.name ?? id })),
    });
  }
  return { ok: true, ...(mine[0] ? { teamId: mine[0] } : {}) };
}

/**
 * The team of work one run starts: another agent's wake, a helper, a schedule. A run that is for a team starts work for
 * that team and no other, and only with an agent that serves it, so nothing of one team's reaches another's memory.
 */
export function teamFromRun(state: FactoryState, run: Pick<Run, 'agentId' | 'teamId'>, targetAgentId: string, requested?: unknown): TeamChoice {
  if (!run.teamId) return chooseTeam(state, { agentId: targetAgentId, requested, actor: `agent:${run.agentId}` });
  if (requested !== undefined && requested !== null && requested !== run.teamId) return NOT_ALLOWED();
  if (!teamsServedBy(state, targetAgentId).includes(run.teamId)) return refuse(403, 'agent_does_not_serve_team', `${targetAgentId} does not work for that team`);
  return { ok: true, teamId: run.teamId };
}

/**
 * The input of work one run starts for its own team, with the run's `project_id` (or that of the turn it is in) when it names none. A `team-member` agent keeps
 * its memory by project, so without it a hand-off would open another notebook. Nothing goes to another team, or to none.
 */
export function inProjectOf(from: Pick<Run, 'teamId' | 'input'> | undefined, teamId: string | undefined, input: unknown, turn?: unknown): unknown {
  const started = from?.input && typeof from.input === 'object' ? (from.input as { project_id?: unknown }).project_id : undefined;
  const project = typeof turn === 'string' && turn.trim() ? turn : started;
  if (!teamId || from?.teamId !== teamId || typeof project !== 'string' || !project.trim()) return input;
  if (input === undefined || input === null) return { project_id: project };
  if (typeof input !== 'object' || Array.isArray(input) || (input as { project_id?: unknown }).project_id) return input;
  return { ...input, project_id: project };
}

/** The channel a message from the ingress came from, as teams name it. */
export function teamChannelOf(replyTo: { channel?: string; channelId?: string } | undefined): string | undefined {
  return replyTo?.channel && replyTo.channelId ? `${replyTo.channel}:${replyTo.channelId}` : undefined;
}

/** One ledger row for a refused team choice. It names the caller and the agent; never what was asked for. */
export function recordTeamRefusal(state: FactoryState, agentId: string, actor: string, choice: { body: Record<string, unknown> }): void {
  state.ledger.append({ timestamp: new Date().toISOString(), agentId, type: 'action', action: 'TEAM_REFUSED', actor, reason: String(choice.body.error) });
}
