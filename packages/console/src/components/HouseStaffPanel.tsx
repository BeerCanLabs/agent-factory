import type { AgentRecord } from '../api/types.js';
import { agentDisplayName } from '../copy/plain-state.js';

/**
 * GAP-441: what each fixed permission of a factory helper lets it do, in plain words. The factory reports permission
 * ids (agents.read, spend.read); a person reads these. Two ids can share one phrase; it is listed once.
 */
const PLAIN_PRIVILEGE: Record<string, string> = {
  'agents.read': 'see the agents',
  'agents.create': 'create agents',
  'agents.converse': 'chat with agents',
  'agents.models.read': 'see which models each agent uses',
  'agents.settings.read': "see agents' settings",
  'agents.settings.set': "change agents' settings",
  'agents.roles.read': 'see who can use each agent',
  'agents.memory.read': "read agents' notes",
  'agents.memory.append': "add to agents' notes",
  'runs.read': 'see what agents are doing',
  'spend.read': 'see what agents spend',
  'spend.budget.set': "set agents' budgets",
  'registry.budget.set': "set agents' budgets",
  'policy.budget.read': "see agents' budgets",
  'policy.read': "see agents' rules",
  'metrics.read': "see the factory's usage numbers",
  'models.read': 'see the AI models',
  'config.read': "see the factory's settings",
  'registry.register': 'add agents',
  'registry.deploy': 'deploy agents',
  'skills.read': 'see skills',
  'skills.register': 'add skills',
  'skills.version.add': 'add new versions of skills',
  'skills.checks.run': 'run checks on skills',
  'content.submit': 'send its work for review',
  'mcp.use': "use the factory's tools",
};

/** The plain list of what a factory helper may do. A permission the console does not know is counted, never shown raw. */
export function plainPrivileges(privileges: readonly string[]): string[] {
  const known = [...new Set(privileges.flatMap((p) => (PLAIN_PRIVILEGE[p] ? [PLAIN_PRIVILEGE[p]] : [])))];
  const unknown = privileges.filter((p) => !PLAIN_PRIVILEGE[p]).length;
  return unknown > 0 ? [...known, unknown === 1 ? 'one other factory permission' : `${unknown} other factory permissions`] : known;
}

/** X1207 (#1207): a factory helper's fixed permissions, and why no role, group or skill changes them. No budget applies. */
export function HouseStaffPanel({ agent }: { agent: Pick<AgentRecord, 'id' | 'name' | 'houseStaff' | 'houseStaffPrivileges'> }) {
  if (!agent.houseStaff) return null;
  const may = plainPrivileges(agent.houseStaffPrivileges ?? []);
  return (
    <section data-house-staff={agent.id} className="rounded border border-slate-200 dark:border-slate-800 p-3 text-xs space-y-1">
      <h3 className="font-semibold">{agentDisplayName(agent)}: factory helper, fixed permissions, no budget</h3>
      <p>Factory helpers do only their own job. What they may do is fixed: no role, group, skill or setting adds to it. No budget applies to them.</p>
      {may.length > 0 && (
        <>
          <p>{agent.name} may:</p>
          <ul className="list-disc pl-5">
            {may.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
