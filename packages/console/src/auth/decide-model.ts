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

/** Agent id to the name a person knows it by; an id with no name shows as itself. */
export type AgentNames = Readonly<Record<string, string>>;

/** The person's role in a few words, and what it lets them do (GAP-438: one line, said the same everywhere). */
export interface RoleLine {
  /** "Admin", "Operator", "Owner of Ada", "Can chat with Ada", "Viewer". */
  title: string;
  /** "can chat with Ada and approve what Ada asks for". */
  detail: string;
}

const agentsWith = (w: Whoami, privilege: string): string[] =>
  Object.entries(w.privileges?.agents ?? {}).filter(([, p]) => p.includes(privilege)).map(([id]) => id).sort();

/**
 * GAP-438 (d17 #1378): the one plain role line. The header shows it, the side panel and the welcome say the same thing.
 * A fleet viewer who owns one agent is the owner of that agent, never "an agent owner for the whole factory".
 */
export function roleLine(w: Whoami | null | undefined, names: AgentNames = {}): RoleLine | null {
  if (!w) return null;
  const named = (ids: string[]) => list(ids.map((id) => names[id] || id));
  if (isFleetAdmin(w)) return { title: 'Admin', detail: 'can change everything, and decide any approval except one that names another person' };
  const owned = decidableAgents(w);
  const approves = owned.length ? `approve what ${named(owned)} ${owned.length === 1 ? 'asks' : 'ask'} for` : 'approve holds that name you';
  if (w.roles?.includes('operator')) return { title: 'Operator', detail: `can run every agent and ${approves}` };
  const chats = agentsWith(w, 'agents.converse');
  if (owned.length) {
    const chatsOwned = owned.filter((id) => chats.includes(id));
    const does = chatsOwned.length ? `chat with ${named(chatsOwned)}` : `run ${named(owned)}`;
    return { title: `Owner of ${named(owned)}`, detail: `can ${does} and ${approves}` };
  }
  if (chats.length) return { title: `Can chat with ${named(chats)}`, detail: 'and approve holds that name you' };
  if (w.roles?.includes('viewer')) return { title: 'Viewer', detail: 'can look at agents, costs and approvals, and approve holds that name you' };
  return { title: 'No role', detail: 'can approve only holds that name you' };
}

/** The read-only line in the header, in plain words: what this person can run, chat with and approve. */
export function decideSummary(w: Whoami | null | undefined, names: AgentNames = {}): string {
  const line = roleLine(w, names);
  if (!line) return '';
  return line.title.startsWith('Can chat with') ? `${line.title} ${line.detail}` : `${line.title}: ${line.detail}`;
}

export type ApprovalForDecide = { kind?: string; agentId: string; hold?: { approvers?: string[] } };

/** Whether this person can decide this approval: an admin, the agent's owner, or a person named on a decision hold. */
export function canDecideApproval(w: Whoami | null | undefined, a: ApprovalForDecide & { change?: { type?: string } }): boolean {
  // M6: access to a model kept for approved agents is given by whoever manages the factory's models, never the owner.
  if (a.kind === 'change' && a.change?.type === 'model-access') return Boolean(w?.roles?.includes('admin') || w?.privileges?.fleet?.includes('models.manage'));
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
export function whoCanDecide(a: ApprovalForDecide & { hold?: { approvers?: string[] }; change?: { type?: string } }): string {
  if (a.kind === 'change' && a.change?.type === 'model-access') return 'Only an admin can decide this.';
  if (a.kind === 'change') return `Only an admin or an owner of ${a.agentId} can decide this.`;
  if (a.kind === 'decision') {
    const named = (a.hold?.approvers ?? []).filter((x) => typeof x === 'string' && x.trim());
    return named.length ? `Only the people named on this hold can decide it: ${named.join(', ')}. You need exactly one linked GitHub login, and it cannot be a bot.` : 'No one is named on this hold.';
  }
  return `Only an admin or an owner of ${a.agentId} can decide this.`;
}
