import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Principal, Role } from '@beercanlabs/factory-auth';
import { authorize } from './authorize.js';
import { normalizeBuzzPubkey } from './buzz-id.js';
import type { EffectiveGrant } from './grants.js';
import {
  EMAIL_BODY,
  SERVICE_BODY,
  SLUG_BODY,
  TOKEN_BODY,
  isValidUserPrincipalId,
  normalizeEmail,
  type PrincipalStore,
} from './principals.js';
import { ROLE_PRIVILEGES, type Privilege } from './privileges.js';

export const PRINCIPAL_ACTOR = new RegExp(
  `^(?:(?:user|oidc):(?:${SLUG_BODY}|${EMAIL_BODY})|cloudflare:${EMAIL_BODY}|(?:service|cloudflare-service):${SERVICE_BODY}|token:${TOKEN_BODY}|agent:${SLUG_BODY})$`,
);

/** A principal actor as stored (trimmed, lower-case), or undefined when it is not one. */
export function parseActor(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const actor = value.trim().toLowerCase();
  return actor.length <= 320 && PRINCIPAL_ACTOR.test(actor) ? actor : undefined;
}

export type PrincipalNameMatch = { id: string; displayName: string };

export type PrincipalNameResolution =
  | { ok: true; match: PrincipalNameMatch }
  | {
      ok: false;
      status: 400 | 404 | 409;
      error: 'principal_name_required' | 'principal_not_found' | 'ambiguous_principal';
      message: string;
      matches?: PrincipalNameMatch[];
    };

const PRINCIPAL_NAME_MAX = 256;
const PRINCIPAL_NAME_CONTROLS = /[\u0000-\u001F\u007F]/;

/**
 * Which factory person a friendly name names (issue #439). Exact display name, case-insensitive, after trimming.
 * A name that names more than one person matches none: the caller must not guess.
 */
export function matchPrincipalsByDisplayName(
  records: readonly { id: string; displayName: string }[],
  raw: unknown,
): PrincipalNameResolution {
  if (typeof raw !== 'string') {
    return { ok: false, status: 400, error: 'principal_name_required', message: "principalName must be the person's friendly name" };
  }
  const name = raw.trim();
  if (!name || name.length > PRINCIPAL_NAME_MAX || PRINCIPAL_NAME_CONTROLS.test(name)) {
    return { ok: false, status: 400, error: 'principal_name_required', message: 'principalName must be 1 to 256 characters' };
  }
  const needle = name.toLowerCase();
  const matches = records
    .filter((r) => typeof r.id === 'string' && typeof r.displayName === 'string' && r.displayName.trim().toLowerCase() === needle)
    .map((r) => ({ id: r.id, displayName: r.displayName }))
    .sort((a, b) => a.id.localeCompare(b.id));
  if (matches.length === 0) {
    return { ok: false, status: 404, error: 'principal_not_found', message: `no factory person is named ${JSON.stringify(name)}` };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      status: 409,
      error: 'ambiguous_principal',
      message: `more than one factory person is named ${JSON.stringify(name)}`,
      matches,
    };
  }
  return { ok: true, match: matches[0] };
}

/**
 * Maps legacy `cloudflare:<email>` / `oidc:<email>` (and bare group emails) to the matching `PrincipalRecord.id`
 * in `store` (or deterministic `user:<lowercased-email>` when no store record exists yet), and normalizes
 * `user:<id>`, `service:<name>`, `cloudflare-service:<cn>`, `token:<name>`, and `agent:<id>` to lowercase (D2, S1).
 */
export function normalizeActorToPrincipal(actor: string, store?: PrincipalStore): string {
  if (typeof actor !== 'string') throw new Error(`invalid actor: ${JSON.stringify(actor)}`);
  const trimmed = actor.trim().toLowerCase();
  if (!trimmed || trimmed.length > 320 || /\s/.test(trimmed)) {
    throw new Error(`invalid actor: ${JSON.stringify(actor)}`);
  }
  const colon = trimmed.indexOf(':');
  if (colon === -1) {
    const email = normalizeEmail(trimmed);
    return store?.findByEmail(email)?.id ?? `user:${email}`;
  }
  if (!PRINCIPAL_ACTOR.test(trimmed)) {
    throw new Error(`invalid actor: ${JSON.stringify(actor)}`);
  }
  const prefix = trimmed.slice(0, colon);
  const rest = trimmed.slice(colon + 1);
  if (prefix === 'cloudflare') {
    const found = store?.findByEmail(rest) ?? store?.get(`user:${rest}`);
    return found ? found.id : `user:${rest}`;
  }
  if (prefix === 'oidc') {
    if (rest.includes('@')) {
      const found = store?.findByEmail(rest) ?? store?.get(`user:${rest}`);
      return found ? found.id : `user:${rest}`;
    }
    return store?.get(`user:${rest}`)?.id ?? `user:${rest}`;
  }
  if (prefix === 'user') {
    const found = store?.get(trimmed) ?? (rest.includes('@') ? store?.findByEmail(rest) : undefined);
    return found ? found.id : trimmed;
  }
  if (prefix === 'service' || prefix === 'cloudflare-service') {
    return `service:${rest}`;
  }
  if (prefix === 'agent') {
    return `agent:${rest}`;
  }
  return trimmed;
}

export const normalizeLegacyActor = normalizeActorToPrincipal;

export function normalizeOwnersToPrincipals(owners: readonly string[], store?: PrincipalStore): string[] {
  return [...new Set(owners.map((o) => normalizeActorToPrincipal(o, store)))].sort();
}

export function normalizeGroupMembersToPrincipals(members: readonly string[], store?: PrincipalStore): string[] {
  return [...new Set(members.map((m) => normalizeActorToPrincipal(m, store)))].sort();
}

export function normalizeIdentityLink(link: IdentityLink, store?: PrincipalStore): IdentityLink {
  let linkedBy = link.linkedBy;
  try {
    linkedBy = normalizeActorToPrincipal(link.linkedBy, store);
  } catch {
    // Preserve non-actor provenance labels (e.g. 'system') unchanged.
  }
  return {
    ...structuredClone(link),
    ...(link.agentRoles ? { agentRoles: sanitizeAgentRoles(link.agentRoles) } : {}),
    actor: normalizeActorToPrincipal(link.actor, store),
    linkedBy,
  };
}

// GAP-259: `github` names a person by their GitHub login (who decided a hold, for a fleet that checks GitHub approvers). No
// surface signs anyone in as a GitHub identity: the link only answers "which login is this person".
// GAP-304: `buzz` names a Nostr participant by pubkey (canonical 64-hex, see buzz-id.ts); hosted or self-held, same shape.
export const PROVIDERS = ['discord', 'slack', 'teams', 'webui', 'cli', 'github', 'buzz'] as const;
export type IdentityProvider = (typeof PROVIDERS)[number];

export function isProvider(p: string): p is IdentityProvider {
  return (PROVIDERS as readonly string[]).includes(p);
}

export type IdentityLink = {
  provider: IdentityProvider;
  id: string;
  actor: string;
  name?: string;
  roles?: Role[];
  agentRoles?: Record<string, string[]>;
  linkedBy: string;
  linkedAt: string;
  /** E6-S3: set on a link the factory made itself (the web console link at sign-in). It is viewed, never edited. */
  built_in?: boolean;
};

/** The id as stored: a Buzz pubkey is canonical hex whatever form it arrived in; every other provider's id is as given. */
export const canonicalExternalId = (provider: string, id: string): string =>
  provider === 'buzz' ? (normalizeBuzzPubkey(id) ?? id) : id;
const key = (provider: string, id: string) => `${provider}:${canonicalExternalId(provider, id)}`;
const file = (l: Pick<IdentityLink, 'provider' | 'id'>) => `${l.provider}__${canonicalExternalId(l.provider, l.id)}`;

export function sameAgentRoles(
  a: Record<string, string[]> | undefined,
  b: Record<string, string[]> | undefined,
): boolean {
  if (!a && !b) return true;
  const aKeys = Object.keys(a || {}).sort();
  const bKeys = Object.keys(b || {}).sort();
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i++) {
    const k = aKeys[i];
    if (k !== bKeys[i]) return false;
    const aVals = Array.isArray(a?.[k]) ? [...a[k]].sort() : [];
    const bVals = Array.isArray(b?.[k]) ? [...b[k]].sort() : [];
    if (aVals.length !== bVals.length) return false;
    for (let j = 0; j < aVals.length; j++) {
      if (aVals[j] !== bVals[j]) return false;
    }
  }
  return true;
}

/**
 * Sanitizes an agentRoles dictionary:
 * - Drops prototype/inherited keys ('__proto__', 'constructor', 'prototype')
 * - Strips reserved 'Owner' role (case-insensitive), derived strictly from agent ownership
 * - Deduplicates role arrays
 * - Returns a null-prototype Record or undefined if empty
 */
export function sanitizeAgentRoles(
  input: Record<string, string[]> | undefined,
): Record<string, string[]> | undefined {
  if (!input) return undefined;
  const result: Record<string, string[]> = Object.create(null);
  for (const [k, v] of Object.entries(input)) {
    if (
      k !== '__proto__' &&
      k !== 'constructor' &&
      k !== 'prototype' &&
      Object.prototype.hasOwnProperty.call(input, k) &&
      Array.isArray(v)
    ) {
      const roles = v.filter((r) => typeof r === 'string' && r.toLowerCase() !== 'owner');
      if (roles.length > 0) {
        result[k] = [...new Set(roles)];
      }
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Links on disk, one file each, written the way the approval store writes.
 * Owned by the Bouncer (GAP-090). In memory when there is no directory.
 */
export class IdentityLinkStore {
  private readonly items = new Map<string, IdentityLink>();

  constructor(private readonly dir?: string) {
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const l = JSON.parse(readFileSync(join(dir, name), 'utf8')) as IdentityLink;
        if (l.agentRoles) {
          l.agentRoles = sanitizeAgentRoles(l.agentRoles);
        }
        this.items.set(key(l.provider, l.id), l);
      } catch (err) {
        // A truncated or hand-edited file must not stop the factory. Skipping it grants nothing (fail closed).
        console.error(`[bouncer] identity link file ${name} skipped: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /** The principal actor linked to this external identity, if any. */
  resolve(provider: string, id: string): string | undefined {
    return this.items.get(key(provider, id))?.actor;
  }

  /** The full identity link for this external identity, if any. */
  resolveLink(provider: string, id: string): IdentityLink | undefined {
    return this.items.get(key(provider, id));
  }

  list(): IdentityLink[] {
    return [...this.items.values()].sort((a, b) => key(a.provider, a.id).localeCompare(key(b.provider, b.id)));
  }

  /** Links, or replaces the link of, an external identity. `created: false` and no write when it is already so. */
  link(
    provider: IdentityProvider,
    id: string,
    actor: string,
    by: string,
    extra?: { name?: string; roles?: Role[]; agentRoles?: Record<string, string[]>; builtIn?: boolean },
  ): { link: IdentityLink; changed: boolean } {
    const current = this.items.get(key(provider, id));
    const sameRoles =
      (!current?.roles && !extra?.roles) ||
      (current?.roles?.length === extra?.roles?.length &&
        current?.roles?.every((r, i) => r === extra?.roles?.[i]));

    // Bug 1: Preserve agentRoles only when actor is unchanged.
    // If actor changed and extra.agentRoles is omitted, agentRoles reset to undefined.
    const rawNextAgentRoles =
      extra?.agentRoles !== undefined
        ? extra.agentRoles
        : (current?.actor === actor ? current?.agentRoles : undefined);

    // Bug 3: Sanitize before change detection to avoid spurious duplicate changes
    const nextAgentRoles = sanitizeAgentRoles(rawNextAgentRoles);

    if (
      current?.actor === actor &&
      current?.name === extra?.name &&
      Boolean(current?.built_in) === Boolean(extra?.builtIn) &&
      sameRoles &&
      sameAgentRoles(current?.agentRoles, nextAgentRoles)
    ) {
      return { link: { ...current }, changed: false };
    }

    const link: IdentityLink = {
      provider,
      id: canonicalExternalId(provider, id),
      actor,
      ...(extra?.name ? { name: extra.name } : {}),
      ...(extra?.roles ? { roles: [...extra.roles] } : {}),
      ...(nextAgentRoles ? { agentRoles: nextAgentRoles } : {}),
      linkedBy: by,
      linkedAt: new Date().toISOString(),
      ...(extra?.builtIn ? { built_in: true } : {}),
    };
    // Write first: a link grants access, so a failed write must not leave one live in memory.
    this.save(link);
    this.items.set(key(provider, id), link);
    return { link: { ...link }, changed: true };
  }

  unlink(provider: string, id: string): IdentityLink | undefined {
    const current = this.items.get(key(provider, id));
    if (!current) return undefined;
    this.items.delete(key(provider, id));
    if (this.dir) rmSync(join(this.dir, `${file(current)}.json`), { force: true });
    return { ...current };
  }

  private save(l: IdentityLink) {
    if (!this.dir) return;
    const path = join(this.dir, `${file(l)}.json`);
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(l));
    renameSync(tmp, path);
  }
}

export type ExternalIdentity = {
  provider: string;
  id: string;
};

export type AuthenticatedCaller = {
  actor: string;
  name?: string;
  role: Role | 'agent-owner' | 'agent-member' | 'system';
  roles: readonly Role[];
  agentRoles?: readonly string[];
  isOwner?: boolean;
  provider?: string;
  id?: string;
  /** E12, GAP-131: set on a scheduled run, with the schedule's name; absent on a person's message. */
  source?: 'schedule';
  scheduleName?: string;
  /** Set when the factory verified a speak-as grant and stamped this person as the speaker. */
  verified?: boolean;
  /** Transport, e.g. 'voice' or 'text'. */
  channel?: string;
  /** Transport client only, e.g. 'agent:rosie'. Not the speaker. */
  via?: string;
  /** How the client identified the speaker, e.g. 'voice-asserted'. */
  assurance?: string;
  /** 'call' = live conversation; 'errand' = one-shot task for the via client to relay. */
  mode?: 'call' | 'errand';
  /** From a speak-as grant member, when set: 'owner', 'family', or 'child'. */
  relationship?: 'owner' | 'family' | 'child';
};

/**
 * The role name a team agent's other members hold in the caller block the skill and the shared runtime see.
 * Spelled like the other cartridge roles (`Owner`, `Family`). It is not assigned as `Owner`, and it is not `Family`.
 */
export const TEAM_MEMBER_AGENT_ROLE = 'TeamMember';

export type IngressPrivilege = 'agents.wake' | 'agents.converse';

export type IngressAuthorizeRequest = {
  requestedBy?: ExternalIdentity;
  agentId: string;
  agentKind?: 'personal' | 'team';
  privilege?: IngressPrivilege;
  owners?: readonly string[];
  /**
   * The one admin-set owner of a team agent (config-store `owners` of length 1). Distinct from the legacy `owners`
   * list, which stays suppressed on a team agent. Absent on a personal agent.
   */
  explicitOwner?: string;
  /**
   * When set, `cloudflare:` / `oidc:` emails and `user:` ids for the same person match as the explicit owner.
   * The stored owner string is not rewritten onto the caller.
   */
  principals?: PrincipalStore;
  grants?: readonly EffectiveGrant[];
  link?: {
    actor: string;
    name?: string;
    roles?: readonly Role[];
    agentRoles?: Record<string, string[]>;
  };
  adminEmails?: readonly string[];
  isIngressCaller?: boolean;
};

export type IngressAuthorizeResult =
  | { allowed: true; caller?: AuthenticatedCaller }
  | { allowed: false; error: 'unauthorized_caller'; reason: string; required?: Role };

function sameActor(a: string, b: string): boolean {
  return a.toLowerCase() === b.trim().toLowerCase();
}

/** True when `actor` is the team agent's single admin-set owner, including a legacy email alias of that principal. */
export function explicitOwnerMatches(actor: string, explicitOwner?: string, store?: PrincipalStore): boolean {
  if (typeof explicitOwner !== 'string' || explicitOwner.trim() === '') return false;
  try {
    return normalizeActorToPrincipal(actor, store) === normalizeActorToPrincipal(explicitOwner, store);
  } catch {
    return sameActor(actor, explicitOwner);
  }
}

/**
 * Roles the skill and the shared runtime see. On a team agent, `Family` is not a team role (it belongs to personal
 * agents). The explicit owner is `Owner` and not also `TeamMember`. Another member or the accountable lead is
 * `TeamMember`. The legacy owners list does not appear here.
 */
export function callerAgentRoles(args: {
  team: boolean;
  isOwner: boolean;
  base: readonly string[];
  agentGrants: readonly { readOnly: boolean; grant: { role: string } }[];
}): string[] {
  let roles = [...args.base];
  if (args.team) roles = roles.filter((r) => r.toLowerCase() !== 'family');
  const member =
    args.team &&
    !args.isOwner &&
    args.agentGrants.some((eg) => !eg.readOnly && (eg.grant.role === 'member' || eg.grant.role === 'accountable-lead'));
  const named = roles.some((r) => r.toLowerCase() === TEAM_MEMBER_AGENT_ROLE.toLowerCase());
  if (args.team && (member || named)) {
    roles = roles.filter((r) => r.toLowerCase() !== TEAM_MEMBER_AGENT_ROLE.toLowerCase());
    if (!args.isOwner) roles.push(TEAM_MEMBER_AGENT_ROLE);
  }
  if (args.isOwner) roles = ['Owner', ...roles.filter((r) => r.toLowerCase() !== 'owner')];
  return [...new Set(roles)];
}

export type LinkAgentMembershipResult = {
  actor: string;
  isOwner: boolean;
  agentRoles: string[];
  hasAgentMemberGrant: boolean;
};

const stripSubrolePrefix = (r: string): string =>
  r.toLowerCase().startsWith('subrole:') ? r.slice('subrole:'.length) : r;

/** Extract per-agent role labels stored directly on an IdentityLink record (never `Owner`). */
export function linkRolesForAgent(
  linkAgentRoles: Record<string, string[]> | undefined,
  agentId: string,
): string[] {
  return linkAgentRoles &&
    Object.prototype.hasOwnProperty.call(linkAgentRoles, agentId) &&
    Array.isArray(linkAgentRoles[agentId])
    ? linkAgentRoles[agentId]
        .filter((r): r is string => typeof r === 'string' && r.trim() !== '' && r.trim().toLowerCase() !== 'owner')
        .map((r) => r.trim())
    : [];
}

/**
 * #786: resolve a linked person's canonical actor, ownership, and verified `agentRoles` on a single agent.
 * Shared by `authorizeIngress` and control-plane `turnAudience` so speaker and room-roster roles stay identical.
 */
export function resolveLinkAgentMembership(args: {
  actor: string;
  agentId: string;
  agentKind?: 'personal' | 'team';
  owners?: readonly string[];
  explicitOwner?: string;
  principals?: PrincipalStore;
  grants?: readonly EffectiveGrant[];
  linkAgentRoles?: Record<string, string[]>;
}): LinkAgentMembershipResult {
  const { actor, agentId, owners = [], explicitOwner, principals, grants, linkAgentRoles: rawLinkRoles } = args;
  const isExplicitOwner = explicitOwnerMatches(actor, explicitOwner, principals);
  const memberRoles = linkRolesForAgent(rawLinkRoles, agentId);
  const agentGrants = (grants ?? []).filter(
    (eg) => eg.grant.scope.kind === 'agent' && eg.grant.scope.id.toLowerCase() === agentId.toLowerCase(),
  );
  const effectiveKind =
    args.agentKind ?? (agentGrants.some((eg) => eg.grant.role === 'accountable-lead') ? 'team' : 'personal');
  const hasActiveGrantOwner =
    effectiveKind === 'personal' &&
    agentGrants.some((eg) => !eg.readOnly && eg.source === 'direct' && eg.grant.role === 'content-owner');
  const suppressLegacyOwner = effectiveKind === 'team' || grants !== undefined;
  const isOwner =
    isExplicitOwner ||
    hasActiveGrantOwner ||
    (!suppressLegacyOwner && owners.some((o) => o.toLowerCase() === actor.toLowerCase()));
  const grantRoleLabels = agentGrants
    .filter(
      (eg) =>
        !eg.readOnly &&
        eg.grant.role !== 'content-owner' &&
        eg.grant.role !== 'accountable-lead' &&
        eg.grant.role !== 'member' &&
        eg.grant.role !== 'agent-member' &&
        eg.grant.role !== 'owner',
    )
    .map((eg) => stripSubrolePrefix(eg.grant.role))
    .filter((r) => r.trim() !== '' && r.trim().toLowerCase() !== 'owner');
  const mergedMemberRoles = [...new Set([...memberRoles, ...grantRoleLabels])];
  const agentRoles = callerAgentRoles({
    team: effectiveKind === 'team',
    isOwner,
    base: mergedMemberRoles,
    agentGrants,
  });
  const hasAgentMemberGrant =
    mergedMemberRoles.length > 0 || agentGrants.some((eg) => !eg.readOnly && eg.grant.role !== 'content-owner');
  let canonicalActor = actor;
  if (actor.startsWith('cloudflare:') || actor.startsWith('oidc:')) {
    const directUserSubjects = new Set(
      (grants ?? [])
        .filter((eg) => eg.source === 'direct' && isValidUserPrincipalId(eg.grant.subject))
        .map((eg) => eg.grant.subject.toLowerCase()),
    );
    if (directUserSubjects.size === 1) {
      canonicalActor = directUserSubjects.values().next().value as string;
    }
  }
  return { actor: canonicalActor, isOwner, agentRoles, hasAgentMemberGrant };
}

/**
 * Perimeter ingress authorization (GAP-090, A1, A2).
 * When an interaction originates from an external surface (Discord, Slack, Teams, WebUI, CLI),
 * the Bouncer verifies that the external identity is mapped to a primary actor and possesses
 * authorization to wake or converse with the agent. Unmapped or unauthorized callers are refused
 * before any compute is provisioned.
 */
export function authorizeIngress(req: IngressAuthorizeRequest): IngressAuthorizeResult {
  const privilege: Privilege = req.privilege ?? 'agents.wake';

  // An external ingress caller (e.g. gatekeeper-ingress) must provide a resolvable requestedBy
  if (req.isIngressCaller && !req.requestedBy) {
    return {
      allowed: false,
      error: 'unauthorized_caller',
      reason: 'missing requestedBy for external ingress caller',
      required: 'operator',
    };
  }

  // Internal calls (cron, schedule, mcp, queue) without external requestedBy are allowed
  if (!req.requestedBy) {
    return { allowed: true };
  }

  const { requestedBy, agentId, owners = [], link } = req;
  if (!link) {
    return {
      allowed: false,
      error: 'unauthorized_caller',
      reason: `unmapped external identity: ${requestedBy.provider}:${requestedBy.id}`,
      required: 'operator',
    };
  }

  const actor = link.actor;
  const isExplicitOwner = explicitOwnerMatches(actor, req.explicitOwner, req.principals);
  const isCloudflare = actor.startsWith('cloudflare:');
  const email = isCloudflare ? actor.slice('cloudflare:'.length).trim().toLowerCase() : '';
  const isEmailAdmin = Boolean(email && req.adminEmails?.some((e) => e.trim().toLowerCase() === email));

  // Resolve roles:
  // 1. Explicit link roles if set
  // 2. Admin if the caller passed this email in adminEmails (S11: the control plane no longer does)
  // 3. Clean slate mapping: zero grandfathering for un-roled legacy links.
  //    External callers without explicit roles have no roles assigned and must be granted roles by an admin.
  const resolvedRoles: readonly Role[] =
    link.roles && link.roles.length > 0
      ? link.roles
      : isEmailAdmin
        ? (['admin', 'operator', 'approver', 'viewer', 'ingest'] as const)
        : [];

  const principal: Principal = { actor, roles: [...resolvedRoles] };

  // E12: the roles this person holds on this agent, from their link. A person who holds one may reach this agent (and no
  // other): that is the derived role `agent-member`. `Owner` is never assigned; it comes from ownership below.
  const linkAgentRoles = linkRolesForAgent(link.agentRoles, agentId);

  const auth = authorize({
    principal,
    privilege,
    resource: {
      agentId,
      agentKind: req.agentKind,
      owners,
      // Pass the caller's own actor when they are the owner under a different alias, so authorize's
      // string compare sees one principal. A different person still sees the real owner and does not match.
      ...(req.explicitOwner ? { explicitOwner: isExplicitOwner ? actor : req.explicitOwner } : {}),
      memberRoles: linkAgentRoles,
      grants: req.grants,
    },
  });

  if (!auth.allowed) {
    return {
      allowed: false,
      error: 'unauthorized_caller',
      reason: `principal '${actor}' does not hold ${privilege} on agent '${agentId}'`,
      required: auth.required,
    };
  }

  const membership = resolveLinkAgentMembership({
    actor,
    agentId,
    agentKind: req.agentKind,
    owners,
    explicitOwner: req.explicitOwner,
    principals: req.principals,
    grants: req.grants,
    linkAgentRoles: link.agentRoles,
  });

  const grantFleetRoles = (req.grants ?? [])
    .filter((eg) => !eg.readOnly && eg.grant.scope.kind === 'fleet' && eg.grant.role in ROLE_PRIVILEGES)
    .map((eg) => eg.grant.role as Role);
  const allFleetRoles = [...new Set([...resolvedRoles, ...grantFleetRoles])];

  // Determine the primary role that actually satisfied the privilege
  let satisfyingRole: Role | 'agent-owner' | 'agent-member';
  if (allFleetRoles.includes('admin')) {
    satisfyingRole = 'admin';
  } else if (membership.isOwner) {
    satisfyingRole = 'agent-owner';
  } else {
    // Find the granted role that holds the required privilege (e.g. ['viewer', 'operator'] -> 'operator')
    // A person admitted only by an agent role or agent grant satisfied the privilege as an agent-member.
    satisfyingRole =
      allFleetRoles.find((r) => ROLE_PRIVILEGES[r]?.includes(privilege)) ??
      (membership.hasAgentMemberGrant ? 'agent-member' : (allFleetRoles[0] ?? 'operator'));
  }

  // Report faithfully: link's explicitly granted roles, or admin if derived from email, or empty array if un-roled
  const baseFaithfulRoles: readonly Role[] = link.roles
    ? [...link.roles]
    : isEmailAdmin
      ? (['admin'] as const)
      : [];
  const faithfulRoles: Role[] =
    req.grants !== undefined
      ? [...new Set([...baseFaithfulRoles, ...grantFleetRoles])]
      : [...baseFaithfulRoles];

  return {
    allowed: true,
    caller: {
      actor: membership.actor,
      name: link.name,
      role: satisfyingRole,
      roles: faithfulRoles,
      agentRoles: membership.agentRoles,
      isOwner: membership.isOwner,
      provider: requestedBy.provider,
      id: requestedBy.id,
    },
  };
}

/**
 * AM2: the caller a signed-in person is when they converse directly (the console, the API), not through an ingress:
 * their own principal, with the role that let them in. The control plane asks for it rather than reading roles itself.
 */
export function directCaller(
  principal: Principal,
  owners: readonly string[],
  privilege: Privilege,
  opts?: { agentId?: string; agentKind?: 'personal' | 'team'; grants?: readonly EffectiveGrant[]; explicitOwner?: string; principals?: PrincipalStore },
): AuthenticatedCaller {
  const agentGrants =
    opts?.grants && opts.agentId
      ? opts.grants.filter(
          (eg) => eg.grant.scope.kind === 'agent' && eg.grant.scope.id.toLowerCase() === opts.agentId!.toLowerCase(),
        )
      : [];
  const effectiveKind =
    opts?.agentKind ?? (agentGrants.some((eg) => eg.grant.role === 'accountable-lead') ? 'team' : 'personal');
  const hasActiveGrantOwner =
    effectiveKind === 'personal' &&
    agentGrants.some((eg) => !eg.readOnly && eg.source === 'direct' && eg.grant.role === 'content-owner');
  const suppressLegacyOwner = effectiveKind === 'team' || opts?.grants !== undefined;
  const isOwner =
    explicitOwnerMatches(principal.actor, opts?.explicitOwner, opts?.principals) ||
    hasActiveGrantOwner ||
    (!suppressLegacyOwner && owners.some((o) => o.toLowerCase() === principal.actor.toLowerCase()));
  const grantFleetRoles = (opts?.grants ?? [])
    .filter((eg) => !eg.readOnly && eg.grant.scope.kind === 'fleet' && eg.grant.role in ROLE_PRIVILEGES)
    .map((eg) => eg.grant.role as Role);
  const allRoles = [...new Set([...principal.roles, ...grantFleetRoles])];
  const hasAgentMemberGrant = agentGrants.some((eg) => !eg.readOnly && eg.grant.role !== 'content-owner');
  const stripSubrolePrefix = (r: string): string =>
    r.toLowerCase().startsWith('subrole:') ? r.slice('subrole:'.length) : r;
  const grantRoleLabels = agentGrants
    .filter(
      (eg) =>
        !eg.readOnly &&
        eg.grant.role !== 'content-owner' &&
        eg.grant.role !== 'accountable-lead' &&
        eg.grant.role !== 'member' &&
        eg.grant.role !== 'agent-member' &&
        eg.grant.role !== 'owner',
    )
    .map((eg) => stripSubrolePrefix(eg.grant.role))
    .filter((r) => r.trim() !== '' && r.trim().toLowerCase() !== 'owner');
  const effectiveAgentRoles =
    opts?.grants !== undefined
      ? callerAgentRoles({
          team: effectiveKind === 'team',
          isOwner,
          base: [...new Set(grantRoleLabels)],
          agentGrants,
        })
      : isOwner && opts?.explicitOwner
        ? ['Owner']
        : undefined;
  const role: AuthenticatedCaller['role'] = allRoles.includes('admin')
    ? 'admin'
    : isOwner
      ? 'agent-owner'
      : (allRoles.find((r) => ROLE_PRIVILEGES[r]?.includes(privilege)) ??
        (hasAgentMemberGrant ? 'agent-member' : (allRoles[0] ?? 'operator')));
  // A service token (token:<name> or service:<name>) is an API client, not a person at the console.
  const provider = principal.actor.startsWith('token:') || principal.actor.startsWith('service:') ? 'api' : 'console';
  const lowerActor = principal.actor.trim().toLowerCase();
  const isUnverifiedOidcEmail =
    lowerActor.startsWith('oidc:') &&
    lowerActor.slice('oidc:'.length).includes('@') &&
    principal.emailVerified !== true;
  const callerActor = isUnverifiedOidcEmail
    ? `oidc-unverified:${lowerActor.slice('oidc:'.length)}`
    : principal.actor;
  return {
    actor: callerActor,
    role,
    roles: opts?.grants !== undefined ? allRoles : [...principal.roles],
    ...(effectiveAgentRoles !== undefined ? { agentRoles: effectiveAgentRoles } : {}),
    isOwner,
    provider,
    id: callerActor,
  };
}
