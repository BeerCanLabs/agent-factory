/**
 * Teams (DESIGN_AUTHORITY.md §6.18 RT9): who a job may be done for. A team is a factory record; an agent lists the teams it
 * serves in its policy, and a job for a team reads and writes only that team's memory.
 */
const TEAM_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** A person, a service, an agent, a named token or an add-on, or a factory group of people. */
const TEAM_MEMBER = /^(user|service|agent|token|addon|group):[A-Za-z0-9][A-Za-z0-9._:@+-]{0,199}$/;
/** A chat channel, named by the head that serves it. */
const TEAM_CHANNEL = /^(discord:\d{1,32}|buzz:[\w.'-]{1,128})$/;
const MAX_MEMBERS = 500;
const MAX_CHANNELS = 100;
export const MAX_AGENT_TEAMS = 500;

export type Team = {
  id: string;
  name: string;
  /** `user:<id>`, `service:<id>`, `agent:<id>` or `group:<id>`. */
  members: string[];
  /** `discord:<channel id>` or `buzz:<room id>`: a message there is for this team. A channel belongs to one team. */
  channels: string[];
  /**
   * `addon:<name>` when an add-on added the team (AS7). People who are no admins chose its members, so the factory never
   * picks it for a job by itself. It stays when the add-on is removed.
   */
  addedBy?: string;
  createdAt: string;
  updatedAt: string;
};
export type TeamInput = { name?: unknown; members?: unknown; channels?: unknown };

export const isTeamId = (id: unknown): id is string => typeof id === 'string' && TEAM_ID.test(id);

function list(value: unknown, what: string, shape: RegExp, max: number, example: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) throw new Error(`${what} must be a list of at most ${max}`);
  for (const v of value) if (typeof v !== 'string' || !shape.test(v)) throw new Error(`${what}: ${JSON.stringify(String(v).slice(0, 80))} is not valid; use ${example}`);
  return [...new Set(value as string[])].sort();
}

/** The checked fields of a team, or an error that says which one is wrong. A field left out keeps what `current` has. */
export function teamFields(input: TeamInput, current?: Pick<Team, 'name' | 'members' | 'channels'>): Pick<Team, 'name' | 'members' | 'channels'> {
  for (const k of Object.keys(input)) if (!['id', 'name', 'members', 'channels'].includes(k)) throw new Error(`unknown team field ${k}`);
  const name = input.name === undefined ? current?.name : typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 100) throw new Error('name must be text of at most 100 characters');
  return {
    name,
    members: input.members === undefined ? (current?.members ?? []) : list(input.members, 'members', TEAM_MEMBER, MAX_MEMBERS, 'user:<id>, service:<id>, agent:<id> or group:<id>'),
    channels: input.channels === undefined ? (current?.channels ?? []) : list(input.channels, 'channels', TEAM_CHANNEL, MAX_CHANNELS, 'discord:<channel id> or buzz:<room id>'),
  };
}

/** The `teams` setting of an agent's policy: the teams it serves. */
export function agentTeamsIssue(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length > MAX_AGENT_TEAMS || !value.every(isTeamId)) return 'teams must be an array of team ids';
  return undefined;
}
