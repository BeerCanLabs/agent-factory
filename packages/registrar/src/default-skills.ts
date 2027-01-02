/**
 * Default skills catalog (DESIGN_AUTHORITY.md §6.14 SK3, §6.18 CF6, GAP-216).
 * Persisted in `skill-defaults.json` on the control plane's backed-up volume (R1).
 */
import { StateFile } from '@beercanlabs/factory-ledger';
import { SEMVER, SKILL_ID } from '@beercanlabs/factory-contract';
import type { RegistryWarn } from './registry.js';

export type DefaultSkillEntry = {
  id: string;
  version: string;
};

export type DefaultSkillsState = {
  skills: DefaultSkillEntry[];
  updatedAt?: string;
  updatedBy?: string;
};

function isValidEntry(entry: unknown): entry is DefaultSkillEntry {
  if (!entry || typeof entry !== 'object') return false;
  const e = entry as { id?: unknown; version?: unknown };
  return (
    typeof e.id === 'string' &&
    SKILL_ID.test(e.id) &&
    typeof e.version === 'string' &&
    SEMVER.test(e.version)
  );
}

export class DefaultSkillsStore {
  private readonly file?: StateFile<DefaultSkillsState>;
  private skills: DefaultSkillEntry[] = [];
  private updatedAt?: string;
  private updatedBy?: string;

  constructor(
    filePath?: string,
    private readonly warn: RegistryWarn = (message, err) => console.warn(`[registrar] ${message}`, err),
  ) {
    if (!filePath) return;
    this.file = new StateFile<DefaultSkillsState>(filePath, {
      report: (m) => this.warn(m, undefined),
      parse: (raw) => {
        if (!Array.isArray((raw as { skills?: unknown } | null)?.skills)) throw new Error('it has no list of skills');
        return raw as DefaultSkillsState;
      },
    });
    const stored = this.file.read();
    if (!stored) return;
    const seen = new Set<string>();
    for (const item of stored.skills as unknown[]) {
      if (!isValidEntry(item)) this.warn(`skipping invalid default skill item in ${filePath}`, item);
      else if (!seen.has(item.id)) {
        seen.add(item.id);
        this.skills.push({ id: item.id, version: item.version });
      }
    }
    if (typeof stored.updatedAt === 'string') this.updatedAt = stored.updatedAt;
    if (typeof stored.updatedBy === 'string') this.updatedBy = stored.updatedBy;
  }

  get(): DefaultSkillsState {
    return {
      skills: this.skills.map((s) => ({ id: s.id, version: s.version })),
      ...(this.updatedAt ? { updatedAt: this.updatedAt } : {}),
      ...(this.updatedBy ? { updatedBy: this.updatedBy } : {}),
    };
  }

  set(skills: readonly DefaultSkillEntry[], actor: string, now = new Date().toISOString()): DefaultSkillsState {
    const seen = new Set<string>();
    const deduplicated: DefaultSkillEntry[] = [];
    for (const item of skills) {
      if (!isValidEntry(item)) {
        throw new Error(`invalid default skill entry ${JSON.stringify(item)}`);
      }
      if (!seen.has(item.id)) {
        seen.add(item.id);
        deduplicated.push({ id: item.id, version: item.version });
      }
    }

    const newState: DefaultSkillsState = {
      skills: deduplicated,
      updatedAt: now,
      updatedBy: actor,
    };

    this.file?.write(newState);

    this.skills = deduplicated;
    this.updatedAt = now;
    this.updatedBy = actor;

    return this.get();
  }

  removeSkill(id: string, actor: string, version?: string): boolean {
    const idx = this.skills.findIndex(
      (s) => s.id === id && (version === undefined || s.version === version),
    );
    if (idx === -1) return false;

    const remaining = this.skills.filter(
      (s) => !(s.id === id && (version === undefined || s.version === version)),
    );
    const now = new Date().toISOString();
    const newState: DefaultSkillsState = {
      skills: remaining,
      updatedAt: now,
      updatedBy: actor,
    };

    this.file?.write(newState);

    this.skills = remaining;
    this.updatedAt = now;
    this.updatedBy = actor;

    return true;
  }
}
