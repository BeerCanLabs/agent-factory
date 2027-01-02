/**
 * §6.20 AS7 (GAP-571): the one approval that lets an add-on set up products. An admin says which agents it may do this
 * for, which CI workflow files each may start, what the team ids begin with and how many new teams in a day are normal.
 */
import { isWorkflowFile } from './ci-jobs.js';
import { MAX_AGENT_TEAMS } from './teams.js';

export type AddonSetupAgent = {
  /** The agent's full id. */
  agent: string;
  /** True: the add-on may add its teams to the ones this agent serves. */
  serveTeams: boolean;
  /** The CI workflow files this agent may be allowed to start, always on a repository's default branch. */
  workflows: string[];
  /**
   * True: whoever holds this agent's webhook secret may start it for any team this add-on made, by a signed call that names
   * the team. Only for an agent whose secret the add-on alone holds. Left out: false.
   */
  hookTeams?: true;
  /**
   * True: a team's repositories are approved for this agent's workspace (RT10), on jobs for that team. The agent has to have a
   * workspace of its own; this gives none. Left out: false.
   */
  workspace?: true;
};
export type AddonSetupApproval = {
  teamPrefix: string;
  /** A circuit breaker: more new teams than this within 24 hours, and the add-on makes none until an admin switches it back on. */
  newTeamsPerDay: number;
  agents: AddonSetupAgent[];
};

/** Ends in `-`, so a prefix never runs into the name of another team. */
const TEAM_PREFIX = /^[a-z0-9][a-z0-9-]{0,30}-$/;
const AGENT_ID = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const MAX_AGENTS = 50;
const MAX_WORKFLOWS = 20;
export const DEFAULT_NEW_TEAMS_PER_DAY = 20;

/** The checked approval, or a sentence that says what is wrong with it. */
export function addonSetupApproval(raw: unknown): { ok: true; value: AddonSetupApproval } | { ok: false; message: string } {
  const no = (message: string) => ({ ok: false as const, message });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return no('the approval must be an object with teamPrefix and agents, and newTeamsPerDay if wanted');
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) if (!['teamPrefix', 'newTeamsPerDay', 'agents'].includes(k)) return no(`unknown field ${k.slice(0, 40)}`);
  if (typeof r.teamPrefix !== 'string' || !TEAM_PREFIX.test(r.teamPrefix)) return no('teamPrefix must be 2 to 32 lowercase letters, digits and hyphens, and end in a hyphen, such as fleet-');
  const perDay = r.newTeamsPerDay === undefined ? DEFAULT_NEW_TEAMS_PER_DAY : r.newTeamsPerDay;
  if (!Number.isInteger(perDay) || (perDay as number) < 1 || (perDay as number) > MAX_AGENT_TEAMS) return no(`newTeamsPerDay must be a whole number from 1 to ${MAX_AGENT_TEAMS}, or left out for ${DEFAULT_NEW_TEAMS_PER_DAY}`);
  if (!Array.isArray(r.agents) || !r.agents.length || r.agents.length > MAX_AGENTS) return no(`agents must list 1 to ${MAX_AGENTS} agents`);
  const agents: AddonSetupAgent[] = [];
  for (const a of r.agents as unknown[]) {
    if (!a || typeof a !== 'object' || Array.isArray(a) || Object.keys(a).some((k) => !['agent', 'serveTeams', 'workflows', 'hookTeams', 'workspace'].includes(k))) return no('each agent must be { agent, serveTeams, workflows }, and hookTeams and workspace if wanted');
    const { agent, serveTeams, workflows, hookTeams, workspace } = a as Record<string, unknown>;
    if (typeof agent !== 'string' || !AGENT_ID.test(agent)) return no('agent must be the full id of one agent; there is no wildcard');
    if (agents.some((x) => x.agent === agent)) return no(`${agent} is listed twice`);
    if (typeof serveTeams !== 'boolean') return no(`${agent}: serveTeams must be true or false`);
    if (!Array.isArray(workflows) || workflows.length > MAX_WORKFLOWS || !workflows.every(isWorkflowFile)) return no(`${agent}: workflows must list at most ${MAX_WORKFLOWS} workflow file names, such as test.yml`);
    if (new Set(workflows).size !== workflows.length) return no(`${agent}: a workflow is listed twice`);
    if (hookTeams !== undefined && typeof hookTeams !== 'boolean') return no(`${agent}: hookTeams must be true or false, or left out`);
    if (workspace !== undefined && typeof workspace !== 'boolean') return no(`${agent}: workspace must be true or false, or left out`);
    if ((hookTeams || workspace) && !serveTeams) return no(`${agent}: hookTeams and workspace need serveTeams`);
    if (!serveTeams && !workflows.length) return no(`${agent}: approve serveTeams, a workflow, or both`);
    agents.push({ agent, serveTeams, workflows: [...(workflows as string[])], ...(hookTeams ? { hookTeams: true as const } : {}), ...(workspace ? { workspace: true as const } : {}) });
  }
  return { ok: true, value: { teamPrefix: r.teamPrefix, newTeamsPerDay: perDay as number, agents } };
}
