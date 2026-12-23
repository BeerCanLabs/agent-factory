import type { AgentRecord } from '../api/types.js';
import { agentDisplayName } from '../copy/plain-state.js';

/** X1207 (#1207): a house-staff agent's fixed privilege set, and why no role, group or skill changes it. No budget applies. */
export function HouseStaffPanel({ agent }: { agent: Pick<AgentRecord, 'id' | 'name' | 'houseStaff' | 'houseStaffPrivileges' | 'houseStaffNote'> }) {
  if (!agent.houseStaff) return null;
  return (
    <section data-house-staff={agent.id} className="rounded border border-slate-200 dark:border-slate-800 p-3 text-xs space-y-1">
      <h3 className="font-semibold">{agentDisplayName(agent)}: house staff, fixed permissions, no budget</h3>
      <p>{agent.houseStaffNote ?? 'House staff do only their own job. No budget applies.'}</p>
      <p>
        {(agent.houseStaffPrivileges ?? []).map((p) => (
          <code key={p} className="mr-1">{p}</code>
        ))}
      </p>
    </section>
  );
}
