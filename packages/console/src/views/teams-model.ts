import type { AgentRecord, Team, TeamCapacity } from '../api/types.js';

/** One row of who is at work for whom: each agent that serves teams, by team, with a row for each team even when idle. */
export type TeamWork = { agentId: string; agent: string; teamId: string; team: string; running: number; waiting: number };

export function teamWork(teams: Team[], agents: AgentRecord[]): TeamWork[] {
  const names = new Map(teams.map((t) => [t.id, t.name]));
  return agents.flatMap((a) =>
    (a.teams ?? []).map((teamId) => {
      const jobs = a.jobs?.find((j) => j.teamId === teamId);
      return { agentId: a.id, agent: a.name || a.id, teamId, team: names.get(teamId) ?? teamId, running: jobs?.running ?? 0, waiting: jobs?.waiting ?? 0 };
    }),
  );
}

/** One entry a line, or separated by commas. */
export const listOf = (text: string): string[] => [...new Set(text.split(/[\n,]/).map((x) => x.trim()).filter(Boolean))];

/** A short name for a new team, from what the admin called it. */
export const teamIdFrom = (name: string): string =>
  name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63).replace(/-+$/, '');

export function capacityLine(c: TeamCapacity): string {
  const jobs = `${c.running} ${c.running === 1 ? 'job' : 'jobs'} running, ${c.waiting} waiting`;
  return c.accountLimit ? `${jobs}. Your cloud account can run ${c.accountLimit} at once.` : `${jobs}.`;
}
