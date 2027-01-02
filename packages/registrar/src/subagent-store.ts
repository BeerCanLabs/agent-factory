/**
 * E1.1 (#292): helper (subagent) records on disk, `<registryDir>/subagents/<id>.json`, beside the agent records, so a
 * helper survives a restart. A record that no longer validates is skipped on load, never trusted; a damaged one reads
 * as its previous copy and is not written over (R2). With no directory
 * nothing is read or written.
 */
import { join } from 'node:path';
import { StateDir } from '@beercanlabs/factory-ledger';
import { validateSubagent, type SubagentDefinition } from '@beercanlabs/factory-contract';

/** #332: `approvedModels` is the helper's model grant, set by an admin apart from the definition; missing means none. */
export type SubagentRecord = SubagentDefinition & { kind: 'subagent'; registeredBy: string; registeredAt: string; approvedModels?: string[] };

export class SubagentStore {
  private readonly dir: StateDir<Record<string, unknown>> | undefined;
  constructor(registryDir: string | undefined, private readonly warn: (message: string, err?: unknown) => void = (m, e) => console.warn(`[registrar] ${m}`, e ?? '')) {
    this.dir = registryDir
      ? new StateDir(join(registryDir, 'subagents'), {
          parse: (raw) => {
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not a helper record');
            return raw as Record<string, unknown>;
          },
          report: (m) => this.warn(m),
        })
      : undefined;
  }

  load(): Map<string, SubagentRecord> {
    const map = new Map<string, SubagentRecord>();
    for (const [name, { kind: _kind, registeredBy, registeredAt, approvedModels, ...definition }] of this.dir?.load() ?? []) {
      const v = validateSubagent(definition);
      if (v.ok && typeof registeredBy === 'string' && typeof registeredAt === 'string') {
        const granted = Array.isArray(approvedModels) ? approvedModels.filter((m): m is string => typeof m === 'string' && m.length > 0) : [];
        map.set(v.value.id, { ...v.value, kind: 'subagent', registeredBy, registeredAt, approvedModels: granted });
      }
      else this.warn(`skipped invalid helper record ${name}`);
    }
    return map;
  }

  /** Writes the record; throws when it cannot, so the caller can refuse the registration. */
  save(record: SubagentRecord): void {
    this.dir?.write(record.id, record);
  }
}
