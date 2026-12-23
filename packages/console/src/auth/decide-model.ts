// X1203: what a signed-in person can decide, and why. No fleet-wide approver role: approving comes from being an admin,
// owning the agent, or being named on a decision hold. Pure, so it is testable without React.
import type { Whoami } from './access-gate.js';

type GrantLike = { role?: string; source?: string; scope?: { kind?: string; id?: string } };

const grantsOf = (w: Whoami | null | undefined): GrantLike[] => (Array.isArray(w?.grants) ? (w!.grants as GrantLike[]) : []);

export function isFleetAdmin(w: Whoami | null | undefined): boolean {
  return Boolean(w?.roles?.includes('admin') || w?.privileges?.fleet?.includes('approvals.decide'));
}

/** Agents this person can decide approvals for (they own them, or hold approvals.decide there). */
export function decidableAgents(w: Whoami | null | undefined): string[] {
  return Object.entries(w?.privileges?.agents ?? {})
    .filter(([, p]) => p.includes('approvals.decide'))
    .map(([id]) => id)
    .sort();
}

/** Where the person's fleet role came from: a direct grant, an identity-provider group, or their email domain. */
export function roleSource(w: Whoami | null | undefined): string {
  const fleet = grantsOf(w).filter((g) => g.scope?.kind === 'fleet');
  if (fleet.some((g) => g.source === 'group')) return 'identity-provider group';
  if (fleet.some((g) => g.source === 'domain')) return 'email domain grant';
  return 'direct grant';
}

const list = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/** The read-only line in the header, in plain words (GAP-436): what this person can run and approve. */
export function decideSummary(w: Whoami | null | undefined): string {
  if (!w) return '';
  if (isFleetAdmin(w)) return 'Admin: can approve anything except a hold that names other people';
  const owned = decidableAgents(w);
  const operatesAgents = Object.entries(w.privileges?.agents ?? {}).filter(([, p]) => p.includes('agents.wake')).map(([id]) => id).sort();
  const isOperator = Boolean(w.roles?.includes('operator'));
  const head = isOperator ? 'Operator' : operatesAgents.length ? 'Agent owner' : w.roles?.includes('viewer') ? 'Viewer' : 'No role';
  const runs = isOperator ? 'can run agents' : operatesAgents.length ? `can run ${list(operatesAgents)}` : '';
  const decides = owned.length ? `approves for ${list(owned)}` : 'approves only holds that name you';
  return `${head}: ${[runs, decides].filter(Boolean).join(', ')}`;
}

export type ApprovalForDecide = { kind?: string; agentId: string; hold?: { approvers?: string[] } };

/** Whether this person can decide this approval: an admin, the agent's owner, or a person named on a decision hold. */
export function canDecideApproval(w: Whoami | null | undefined, a: ApprovalForDecide): boolean {
  if (isFleetAdmin(w) && a.kind !== 'decision') return true;
  if (a.kind === 'decision') {
    const me = w?.githubLogin?.toLowerCase();
    // Mirrors the server (holdDecider): a [bot] login never decides, and only a person with exactly one linked login has a githubLogin here.
    return Boolean(me && !me.endsWith('[bot]') && (a.hold?.approvers ?? []).some((x) => typeof x === 'string' && x.toLowerCase() === me));
  }
  // The server gates a change approval on agents.roles.assign (mayApproveChange), every other agent approval on approvals.decide.
  const need = a.kind === 'change' ? 'agents.roles.assign' : 'approvals.decide';
  return Boolean(w?.privileges?.agents?.[a.agentId]?.includes(need));
}

/** The line shown when the decide control is off: who can decide this approval. */
export function whoCanDecide(a: ApprovalForDecide & { hold?: { approvers?: string[] } }): string {
  if (a.kind === 'change') return `Only an admin or an owner of ${a.agentId} can decide this.`;
  if (a.kind === 'decision') {
    const named = (a.hold?.approvers ?? []).filter((x) => typeof x === 'string' && x.trim());
    return named.length ? `Only the people named on this hold can decide it: ${named.join(', ')}. You need exactly one linked GitHub login, and it cannot be a bot.` : 'No one is named on this hold.';
  }
  return `Only an admin or an owner of ${a.agentId} can decide this.`;
}
