import { useAuth } from './CloudflareAuth.js';

const RANK = ['viewer', 'operator', 'approver', 'admin'] as const;

/** The person's real role: the highest they hold, never the view-as selection. */
export function realRoleOf(roles: readonly string[]): (typeof RANK)[number] | null {
  let best = -1;
  for (const r of roles) best = Math.max(best, RANK.indexOf(r as (typeof RANK)[number]));
  return best < 0 ? null : RANK[best];
}

export function usePermissions() {
  const { hasRole, user } = useAuth();

  return {
    realRole: realRoleOf(user.roles),
    canWake: hasRole('operator'),
    canSleep: hasRole('operator'),
    canPause: hasRole('operator'),
    canResume: hasRole('operator'),
    canReset: hasRole('operator'),
    canDispatchPrompt: hasRole('operator'),
    canSwitchModel: hasRole('operator'),
    canApproveTool: hasRole('approver'),
    canDeploy: hasRole('admin'),
    canSetBudget: hasRole('admin'),
    canSetPolicy: hasRole('admin'),
    canSetOwners: hasRole('admin'),
    canQuarantine: hasRole('admin'),
    canRetire: hasRole('admin'),
    canPurge: hasRole('admin'),
    canApproveModel: hasRole('admin'),
    canManageCredentials: hasRole('admin'),
    canDecideSkills: hasRole('admin'),
    // SK3, SK6: an adoption adds access, so an admin decides it; retiring a skill reaches every agent that runs it.
    canDecideAdoptions: hasRole('admin'),
    canRetireSkills: hasRole('admin'),
    canManageIdentities: hasRole('admin'),
    canCheckUpdates: hasRole('operator'),
    canInstallUpdates: hasRole('admin'),
  };
}
