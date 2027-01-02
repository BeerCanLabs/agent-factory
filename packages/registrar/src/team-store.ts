/**
 * The factory's teams (DESIGN_AUTHORITY.md §6.18 RT9), one file per team, all read at start.
 *
 * A team's id names its memory folder. A deleted team's id is therefore never given to another team: its file stays,
 * marked deleted, and so does its memory. A file that cannot be read keeps its id taken; its previous copy is used, and
 * with none the team can do nothing (R2).
 */
import { mkdirSync } from 'node:fs';
import { isTeamId, teamFields, type Team, type TeamInput } from '@beercanlabs/factory-contract';
import { StateDir } from '@beercanlabs/factory-ledger';

type StoredTeam = Team & { deletedAt?: string };

export class TeamStoreError extends Error {
  constructor(readonly code: 'invalid_team' | 'team_exists' | 'team_id_used' | 'team_not_found' | 'channel_taken', message: string) {
    super(message);
    this.name = 'TeamStoreError';
  }
}

export class TeamStore {
  private readonly teams: Map<string, StoredTeam>;
  private readonly files: StateDir<StoredTeam>;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    this.files = new StateDir<StoredTeam>(dir, {
      parse: (value, name) => {
        const raw = value as StoredTeam | null;
        if (!raw || !isTeamId(raw.id) || raw.id !== name) throw new Error('not a team');
        return { ...raw, ...teamFields({ name: raw.name, members: raw.members, channels: raw.channels }) };
      },
    });
    this.teams = this.files.load();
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

  /** True when the id was ever a team's: one now, a deleted one, or one whose file cannot be read. */
  isUsed(id: string): boolean {
    return this.teams.has(id) || this.files.isDamaged(id);
  }

  /** `addedBy` is the factory's own mark (AS7), never part of what a caller sends. */
  create(input: TeamInput & { id?: unknown }, addedBy?: string): Team {
    if (!isTeamId(input.id)) throw new TeamStoreError('invalid_team', 'id must be lowercase letters, digits and hyphens, at most 63 characters');
    const id = input.id;
    if (this.has(id)) throw new TeamStoreError('team_exists', `there is already a team ${id}`);
    if (this.isUsed(id)) throw new TeamStoreError('team_id_used', `${id} was the id of an earlier team, whose memory is kept; choose another id`);
    const now = new Date().toISOString();
    return this.save({ id, ...this.checked(id, input), ...(addedBy ? { addedBy } : {}), createdAt: now, updatedAt: now });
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

  private save(team: StoredTeam): Team {
    this.files.write(team.id, team);
    this.teams.set(team.id, team);
    return structuredClone(team);
  }
}
