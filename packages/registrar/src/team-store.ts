/**
 * The factory's teams (DESIGN_AUTHORITY.md §6.18 RT9), one file per team, each write atomic, all read at start.
 *
 * A team's id names its memory folder. A deleted team's id is therefore never given to another team: its file stays,
 * marked deleted, and so does its memory. A file that cannot be read keeps its id taken, and the team can do nothing.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isTeamId, teamFields, type Team, type TeamInput } from '@beercanlabs/factory-contract';

type StoredTeam = Team & { deletedAt?: string };

export class TeamStoreError extends Error {
  constructor(readonly code: 'invalid_team' | 'team_exists' | 'team_id_used' | 'team_not_found' | 'channel_taken', message: string) {
    super(message);
    this.name = 'TeamStoreError';
  }
}

export class TeamStore {
  private readonly teams = new Map<string, StoredTeam>();

  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const raw = JSON.parse(readFileSync(join(dir, name), 'utf8')) as StoredTeam;
        if (!isTeamId(raw.id) || `${raw.id}.json` !== name) throw new Error('not a team');
        this.teams.set(raw.id, { ...raw, ...teamFields({ name: raw.name, members: raw.members, channels: raw.channels }) });
      } catch (err) {
        console.error(`[teams] ${name} could not be read and is left as it is: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private live(id: string): StoredTeam | undefined {
    const t = this.teams.get(id);
    return t && !t.deletedAt ? t : undefined;
  }

  get(id: string): Team | undefined {
    const t = this.live(id);
    return t ? structuredClone(t) : undefined;
  }

  has(id: string): boolean {
    return this.live(id) !== undefined;
  }

  list(): Team[] {
    return [...this.teams.values()].filter((t) => !t.deletedAt).map((t) => structuredClone(t)).sort((a, b) => a.id.localeCompare(b.id));
  }

  /** The one team this chat channel is for. */
  ofChannel(channel: string): string | undefined {
    for (const t of this.teams.values()) if (!t.deletedAt && t.channels.includes(channel)) return t.id;
    return undefined;
  }

  create(input: TeamInput & { id?: unknown }): Team {
    if (!isTeamId(input.id)) throw new TeamStoreError('invalid_team', 'id must be lowercase letters, digits and hyphens, at most 63 characters');
    const id = input.id;
    if (this.has(id)) throw new TeamStoreError('team_exists', `there is already a team ${id}`);
    if (this.teams.has(id) || existsSync(this.path(id))) throw new TeamStoreError('team_id_used', `${id} was the id of an earlier team, whose memory is kept; choose another id`);
    const now = new Date().toISOString();
    return this.save({ id, ...this.checked(id, input), createdAt: now, updatedAt: now });
  }

  update(id: string, input: TeamInput): Team {
    const cur = this.live(id);
    if (!cur) throw new TeamStoreError('team_not_found', `there is no team ${id}`);
    return this.save({ ...cur, ...this.checked(id, input, cur), updatedAt: new Date().toISOString() });
  }

  delete(id: string): boolean {
    const cur = this.live(id);
    if (!cur) return false;
    this.save({ ...cur, members: [], channels: [], deletedAt: new Date().toISOString() });
    return true;
  }

  private checked(id: string, input: TeamInput, cur?: Team): Pick<Team, 'name' | 'members' | 'channels'> {
    let fields: Pick<Team, 'name' | 'members' | 'channels'>;
    try {
      fields = teamFields(input, cur);
    } catch (err) {
      throw new TeamStoreError('invalid_team', err instanceof Error ? err.message : String(err));
    }
    for (const c of fields.channels) {
      const other = this.ofChannel(c);
      if (other && other !== id) throw new TeamStoreError('channel_taken', `${c} already belongs to team ${other}`);
    }
    return fields;
  }

  private path(id: string): string {
    return join(this.dir, `${id}.json`);
  }

  private save(team: StoredTeam): Team {
    const tmp = `${this.path(team.id)}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(team, null, 2));
    renameSync(tmp, this.path(team.id));
    this.teams.set(team.id, team);
    return structuredClone(team);
  }
}
