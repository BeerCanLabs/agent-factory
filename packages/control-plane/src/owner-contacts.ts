/**
 * Owner contact details for a configuration agent's run: the content owner(s), their
 * principal aliases, and any Discord user ids linked to them. Served on
 * GET /api/v1/runs/:id/agent-config so the runtime can send a proactive Discord DM
 * (for example a family message relay) through gatekeeper-egress, without listing
 * every identity link.
 */
import {
  normalizeActorToPrincipal,
  PrincipalStoreUnavailableError,
  type IdentityLink,
  type PrincipalRecord,
  type PrincipalStore,
} from '@beercanlabs/factory-bouncer';
import { effectiveAgentKind } from '@beercanlabs/factory-registrar';
import type { FactoryState } from './app.js';
import { explicitOwnerOf, ownersOf } from './config-store.js';

/** Resolve a verified human/email actor to a canonical `PrincipalRecord` (#778). */
export function resolvePrincipalRecord(
  state: FactoryState,
  actor: string,
  opts: { requireHealthy?: boolean } = {},
): PrincipalRecord | undefined {
  if (!state.principals) return undefined;
  if (opts.requireHealthy !== false && 'healthy' in state.principals && !state.principals.healthy) {
    throw new PrincipalStoreUnavailableError();
  }
  const clean = actor.trim();
  if (
    !clean ||
    clean === 'system' ||
    clean === 'unlinked' ||
    clean.startsWith('oidc-unverified:') ||
    clean.startsWith('service:') ||
    clean.startsWith('agent:')
  ) {
    return undefined;
  }
  const direct = state.principals.get(clean);
  if (direct) return direct;
  const canonical = normalizeActorToPrincipal(clean, state.principals);
  const byCanonical = state.principals.get(canonical);
  if (byCanonical) return byCanonical;
  if (clean.includes('@')) {
    const email = clean.includes(':') ? clean.slice(clean.indexOf(':') + 1) : clean;
    const byEmail = state.principals.findByEmail(email);
    if (byEmail) return byEmail;
  }
  return undefined;
}

export type OwnerContact = {
  actor: string;
  name?: string;
  aliases: string[];
  discordUserIds: string[];
  preferredDm?: string;
};

const DISCORD_ID = /^\d{15,32}$/;

export function aliasesFor(actor: string, principals?: PrincipalStore): string[] {
  const out = new Set<string>([actor]);
  const rec = principals?.get(actor);
  if (rec) {
    out.add(rec.id);
    for (const email of rec.emails) out.add(`cloudflare:${email}`);
  }
  if (actor.startsWith('cloudflare:')) {
    const byEmail = principals?.findByEmail(actor.slice('cloudflare:'.length));
    if (byEmail) {
      out.add(byEmail.id);
      for (const email of byEmail.emails) out.add(`cloudflare:${email}`);
    }
  }
  return [...out];
}

function nameFor(
  actor: string,
  aliases: string[],
  links: IdentityLink[],
  principals?: PrincipalStore,
): string | undefined {
  const rec = principals?.get(actor) ?? (actor.startsWith('cloudflare:') ? principals?.findByEmail(actor.slice('cloudflare:'.length)) : undefined);
  if (rec?.displayName?.trim()) return rec.displayName.trim().slice(0, 60);
  const aliasSet = new Set(aliases);
  const named = links.find((l) => aliasSet.has(l.actor) && l.name?.trim());
  return named?.name?.trim().slice(0, 60);
}

/**
 * Verified legacy alias map per canonical `user:<id>` principal for non-destructive
 * runtime session adoption (GAP-307 / TSK-396). Strictly scoped to principals bound
 * to `agentId` (owners, active agent grants/groups, agent-scoped identity links) plus
 * the active run's verified caller/subject so unrelated fleet user emails are never
 * exposed to a run token, and guarded against cross-principal `user:<email>` collisions (AM2).
 */
export function principalAliasesFor(
  state: FactoryState,
  agentId?: string,
  run?: { caller?: { actor?: string; role?: string }; input?: unknown },
): Record<string, string[]> {
  const principals = state.principals;
  if (!principals || typeof principals.list !== 'function') return {};
  if ('healthy' in principals && principals.healthy === false) return {};
  let records;
  try {
    records = principals.list();
  } catch {
    return {};
  }
  const byId = new Map<string, { id: string; emails?: readonly string[] }>();
  const byEmail = new Map<string, string>();
  for (const rec of records) {
    if (!rec || typeof rec.id !== 'string' || !rec.id.startsWith('user:')) continue;
    const lowerId = rec.id.toLowerCase();
    byId.set(lowerId, rec);
    for (const rawEmail of rec.emails ?? []) {
      const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
      if (email && email.includes('@') && !byEmail.has(email)) {
        byEmail.set(email, rec.id);
      }
    }
  }
  if (byId.size === 0) return {};

  const resolveCanonicalUserId = (rawActor: unknown): string | undefined => {
    if (typeof rawActor !== 'string') return undefined;
    const clean = rawActor.trim().toLowerCase();
    if (!clean || clean.startsWith('oidc-unverified:')) return undefined;
    const direct = byId.get(clean);
    if (direct) return direct.id;
    const colon = clean.indexOf(':');
    if (colon === -1) return byEmail.get(clean);
    const prefix = clean.slice(0, colon);
    const rest = clean.slice(colon + 1);
    if ((prefix === 'cloudflare' || prefix === 'oidc' || prefix === 'user') && rest.includes('@')) {
      return byEmail.get(rest);
    }
    return undefined;
  };

  const allowedCanonicalIds = new Set<string>();
  const addActor = (actor: unknown) => {
    const id = resolveCanonicalUserId(actor);
    if (id) allowedCanonicalIds.add(id);
  };

  if (agentId) {
    try {
      for (const o of ownersOf(state, agentId)) addActor(o);
    } catch {
      /* partial mock state without agents map */
    }
    for (const o of state.configs?.current(agentId)?.owners ?? []) addActor(o);
    if (state.grants && (!('healthy' in state.grants) || state.grants.healthy !== false) && typeof state.grants.list === 'function') {
      try {
        for (const g of state.grants.list({ scopeKind: 'agent', scopeId: agentId })) {
          if (!g || g.state !== 'active') continue;
          if (g.subject.startsWith('user:')) {
            addActor(g.subject);
          } else if (g.subject.startsWith('group:')) {
            const grp = (state as { groups?: { get?: (id: string) => { members?: readonly string[] } | undefined } }).groups?.get?.(g.subject);
            for (const m of grp?.members ?? []) addActor(m);
          }
        }
      } catch {
        /* unhealthy or unavailable grant store yields no extra aliases */
      }
    }
    const lowerAgentId = agentId.toLowerCase();
    for (const link of state.identityLinks?.list() ?? []) {
      if (!link?.agentRoles || typeof link.agentRoles !== 'object') continue;
      for (const [k, roles] of Object.entries(link.agentRoles)) {
        if (k.toLowerCase() === lowerAgentId && Array.isArray(roles) && roles.length > 0) {
          addActor(link.actor);
        }
      }
    }
  }

  addActor(run?.caller?.actor);
  if (
    run?.caller?.role === 'admin' &&
    run?.input &&
    typeof run.input === 'object' &&
    (run.input as { kind?: unknown }).kind === 'conversation-request'
  ) {
    const reqObj = (run.input as { request?: { subject?: unknown } }).request;
    addActor(reqObj?.subject);
  }

  const out: Record<string, string[]> = {};
  for (const canonicalId of allowedCanonicalIds) {
    const rec = byId.get(canonicalId.toLowerCase());
    if (!rec) continue;
    const aliases = new Set<string>();
    for (const rawEmail of rec.emails ?? []) {
      const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
      if (!email || !email.includes('@')) continue;
      aliases.add(`cloudflare:${email}`);
      aliases.add(`oidc:${email}`);
      const emailUser = `user:${email}`;
      if (emailUser.toLowerCase() !== rec.id.toLowerCase() && !byId.has(emailUser.toLowerCase())) {
        aliases.add(emailUser);
      }
    }
    if (aliases.size > 0) {
      out[rec.id] = [...aliases].sort();
    }
  }
  return out;
}

/** The agent's owners, each with Discord user ids from identity links that belong to that person. */
export function ownerContactsFor(state: FactoryState, agentId: string): OwnerContact[] {
  const record = state.agents.get(agentId);
  let owners: string[];
  if (record && effectiveAgentKind(record) === 'team') {
    // A longer legacy owners list stays suppressed. Only the one explicit owner is a contact.
    const owner = explicitOwnerOf(state, agentId);
    owners = owner ? [owner] : [];
  } else {
    owners = ownersOf(state, agentId);
    // Grants are authoritative when a content-owner exists, but some personal agents only
    // record the owner on the configuration (Donna: cloudflare:dale.sackrider@gmail.com).
    if (!owners.length) {
      const fromConfig = state.configs?.current(agentId)?.owners ?? [];
      owners = fromConfig.filter((o): o is string => typeof o === 'string' && o.trim().length > 0).map((o) => o.trim());
    }
  }
  if (!owners.length) return [];
  const links = state.identityLinks?.list() ?? [];
  const contacts: OwnerContact[] = [];
  for (const actor of owners) {
    const aliases = aliasesFor(actor, state.principals);
    const aliasSet = new Set(aliases);
    const discordUserIds = [
      ...new Set(
        links
          .filter((l) => l.provider === 'discord' && aliasSet.has(l.actor) && DISCORD_ID.test(l.id))
          .map((l) => l.id),
      ),
    ];
    const name = nameFor(actor, aliases, links, state.principals);
    const rec = resolvePrincipalRecord(state, actor, { requireHealthy: false });
    const preferredDm = rec?.preferredDm?.surface ?? state.preferredDmOf?.(actor);
    contacts.push({ actor, ...(name ? { name } : {}), aliases, discordUserIds, ...(preferredDm ? { preferredDm } : {}) });
  }
  return contacts;
}
