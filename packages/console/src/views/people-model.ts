// #436: People & Access grants, grouped per person by role and scope, with friendly names (no React here, so it is testable).
import type { GrantView, PrincipalView } from '../api/client.js';

export const FLEET_ROLES = ['viewer', 'operator', 'admin', 'budget-owner'] as const;
export const AGENT_ROLES = ['member', 'accountable-lead', 'content-owner', 'agent-member'] as const;

export interface PersonAccess {
  subject: string;
  name: string;
  fleet: { role: string; grantId: string }[];
  /** Per-agent roles grouped by role: one row per role with the agents it covers. */
  agents: { role: string; items: { id: string; name: string; grantId: string }[] }[];
  other: { role: string; scope: string; grantId: string }[];
  /** The person's real role for display (and the header): their highest fleet role, else the agent roles, else `No role`. */
  roleLabel: string;
  /** True when the person holds no active grant at all, their own or through their email domain: a person who signed in and is waiting for a role (E2-S5). */
  noRole: boolean;
  /** #1196: set when the person is retired (hidden unless Show retired is on). */
  retired?: { at: string; by: string };
}

export const NO_ROLE_LABEL = 'No role';
/** Highest first: the label shown for someone who holds several fleet roles. */
const FLEET_PRECEDENCE = ['admin', 'operator', 'approver', 'budget-owner', 'viewer'];

/** The one label that says what a person can do: `No role` when they hold nothing. */
export function roleLabelOf(p: Pick<PersonAccess, 'fleet' | 'agents' | 'other'>): string {
  const fleet = [...p.fleet.map((f) => f.role)].sort((a, b) => (FLEET_PRECEDENCE.indexOf(a) + 1 || 99) - (FLEET_PRECEDENCE.indexOf(b) + 1 || 99));
  if (fleet.length) return fleet[0];
  const others = [...p.agents.map((r) => r.role), ...p.other.map((o) => o.role)].sort();
  return others[0] ?? NO_ROLE_LABEL;
}

const active = (g: GrantView) => !g.state || g.state === 'active';

export function groupGrants(principals: PrincipalView[], grants: GrantView[], agentNames: Record<string, string> = {}): PersonAccess[] {
  const byId = new Map(principals.map((p) => [p.id, p]));
  const names = new Map(principals.map((p) => [p.id, p.displayName || p.id]));
  const by = new Map<string, PersonAccess>();
  const get = (subject: string) => {
    let p = by.get(subject);
    if (!p) by.set(subject, (p = { subject, name: names.get(subject) ?? subject, fleet: [], agents: [], other: [], roleLabel: NO_ROLE_LABEL, noRole: true }));
    return p;
  };
  // E2-S5: everyone the factory knows is listed, so a person who signed in and holds nothing shows as `No role`.
  for (const p of principals) get(p.id);
  for (const g of grants.filter(active)) {
    const p = get(g.subject);
    if (g.scope.kind === 'fleet') p.fleet.push({ role: g.role, grantId: g.id });
    else if (g.scope.kind === 'agent' && g.scope.id) {
      let row = p.agents.find((r) => r.role === g.role);
      if (!row) p.agents.push((row = { role: g.role, items: [] }));
      row.items.push({ id: g.scope.id, name: agentNames[g.scope.id] ?? g.scope.id, grantId: g.id });
    } else p.other.push({ role: g.role, scope: `${g.scope.kind}:${g.scope.id ?? ''}`, grantId: g.id });
  }
  // A domain grant (`domain:<domain>`) gives a role to everyone whose email is on that domain; the server counts it (holdsAnyRole).
  const domainRoles = new Map<string, string[]>();
  for (const g of grants.filter(active)) if (g.subject.startsWith('domain:')) domainRoles.set(g.subject.slice(7).toLowerCase(), [...(domainRoles.get(g.subject.slice(7).toLowerCase()) ?? []), g.role]);
  const viaDomain = new Map<string, string[]>();
  for (const pr of principals) {
    const roles = (pr.emails ?? []).flatMap((e) => domainRoles.get(e.toLowerCase().split('@')[1] ?? '') ?? []);
    if (roles.length) viaDomain.set(pr.id, roles);
  }
  for (const p of by.values()) {
    p.roleLabel = roleLabelOf(p);
    const pr = byId.get(p.subject);
    if (pr?.retiredAt) p.retired = { at: pr.retiredAt, by: pr.retiredBy ?? 'unknown' };
    // A retired person cannot sign in, so a domain grant gives them no role.
    const domain = pr?.retiredAt ? undefined : viaDomain.get(p.subject);
    p.noRole = p.fleet.length + p.agents.length + p.other.length === 0 && !domain;
    if (domain && p.roleLabel === NO_ROLE_LABEL) p.roleLabel = `${[...domain].sort()[0]} (domain)`;
    p.fleet.sort((a, b) => a.role.localeCompare(b.role));
    p.agents.sort((a, b) => a.role.localeCompare(b.role));
    for (const r of p.agents) r.items.sort((a, b) => a.name.localeCompare(b.name));
  }
  return [...by.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Case-insensitive search over the person's name and id, roles, and agent names/ids. */
export function filterAccess(rows: PersonAccess[], q: string): PersonAccess[] {
  const t = q.trim().toLowerCase();
  if (!t) return rows;
  return rows.filter((p) =>
    [p.name, p.roleLabel, p.subject, ...p.fleet.map((f) => f.role), ...p.agents.flatMap((r) => [r.role, ...r.items.flatMap((i) => [i.id, i.name])]), ...p.other.flatMap((o) => [o.role, o.scope])]
      .some((s) => s.toLowerCase().includes(t)),
  );
}

/** The grants one Grant action creates: one fleet grant, or one per selected agent. */
export function grantsToCreate(subject: string, role: string, scope: 'fleet' | 'agents', agentIds: string[]): { subject: string; role: string; scope: GrantView['scope'] }[] {
  if (!subject || !role) return [];
  if (scope === 'fleet') return (FLEET_ROLES as readonly string[]).includes(role) ? [{ subject, role, scope: { kind: 'fleet' } }] : [];
  if (!(AGENT_ROLES as readonly string[]).includes(role)) return [];
  return [...new Set(agentIds)].map((id) => ({ subject, role, scope: { kind: 'agent', id } }));
}

/** #1196: the people to list. Retired people are hidden unless `showRetired`. */
export function visiblePrincipals<T extends { retiredAt?: string }>(principals: T[], showRetired: boolean): T[] {
  return showRetired ? principals : principals.filter((p) => !p.retiredAt);
}

/** #1196: the person picker never offers a retired person, whatever the toggle says. */
export function pickerPrincipals<T extends { retiredAt?: string }>(principals: T[]): T[] {
  return principals.filter((p) => !p.retiredAt);
}

/** #1196: Access-by-person rows, hiding retired people unless `showRetired`. */
export function visibleAccess(rows: PersonAccess[], showRetired: boolean): PersonAccess[] {
  return showRetired ? rows : rows.filter((r) => !r.retired);
}

/** #1196: what the confirm card says before an admin retires someone. */
export function retireConfirmCopy(name: string, id: string): string {
  return `Retire ${name} (${id})? This revokes all of their access: every grant, group membership, sign-in session and API key. They are hidden from the list, cannot sign in, and their email can be reused. The retirement is recorded in the ledger. You can restore them later, but their old access does not come back.`;
}

/** #1196: plain words for a failed retire or restore. The last-admin refusal and an email taken since are explained, not shown as a code. */
export function retireErrorMessage(err: unknown): string {
  const e = err as { message?: string; status?: number; body?: { error?: string; message?: string } | null };
  const code = e?.body?.error;
  const detail = e?.body?.message;
  if (code === 'last_admin') return `${detail ?? 'This person is the last active admin.'} Nobody can be retired if it would leave the factory with no admin.`;
  if (code === 'already_retired') return 'This person is already retired.';
  if (code === 'not_retired') return 'This person is not retired.';
  if (code === 'duplicate_email' || e?.status === 409) return detail ?? 'That email now belongs to someone else, so this person cannot be restored.';
  return detail ?? (err instanceof Error ? err.message : String(err));
}

/** #1196: after a retire, a grant form still pointing at that person is cleared so a later submit cannot target them. */
export function clearRetiredSubject<T extends { subject: string }>(form: T, retiredId: string): T {
  return form.subject === retiredId ? { ...form, subject: '' } : form;
}

/** #1196: an admin who retires their own account has their session ended by the server, so the next load would fail with a sign-in error. */
export function retiredSelf(me: string | undefined, retiredId: string): boolean {
  return !!me && me === retiredId;
}

export function retiredSelfMessage(): string {
  return 'You retired your own account, so your session has ended. Sign in again if you still have access.';
}
