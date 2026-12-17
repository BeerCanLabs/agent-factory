import http from 'node:http';
import { createHash } from 'node:crypto';
import { GrantStoreError } from '@beercanlabs/factory-bouncer';
import { json, readJson, requirePrivilege, type FactoryState } from './app.js';
import { IDP_KINDS, type IdpKind } from './idp-config.js';

/**
 * E2-S3 (#1122): an identity-provider group maps to a fleet role. The mapping is per sign-in provider and reads only the
 * `groups` claim. At each sign-in the person's mapped roles are made to match their groups: a role the mapping implies
 * is granted, and a role this mapping granted earlier that no group implies any more is revoked. Roles an admin granted
 * by hand are never touched: a mapped grant has an id of the form `gm-<provider>-<role>-<hash>`, and only grants with
 * that id are ever revoked here. A mapping can grant `admin`, so only a caller holding `grants.manage` (admin) sets one.
 *
 *   GET /api/v1/setup/idp/group-mappings                list every mapping (grants.manage)
 *   PUT /api/v1/setup/idp/group-mappings/:provider      `{ mappings: [{ group, role }] }` replaces that provider's mappings (grants.manage, ledgered)
 */

/** The fleet roles a group may be mapped to: the human roles that exist today, without the single-holder budget-owner. */
export const MAPPABLE_ROLES = ['admin', 'operator', 'viewer'] as const;
export type MappableRole = (typeof MAPPABLE_ROLES)[number];

export type GroupMapping = { group: string; role: MappableRole };

const MAX_MAPPINGS_PER_PROVIDER = 200;
const MAX_GROUP_LENGTH = 256;
const MAX_CLAIM_GROUPS = 500;
const GROUP_VALUE = /^[^\s\u0000-\u001f][^\u0000-\u001f]*$/;
const ONE = /^\/api\/v1\/setup\/idp\/group-mappings\/([^/]+)$/;

/** Group names compare without case or surrounding space (directory object ids differ in case between tools). */
const norm = (g: string) => g.trim().toLowerCase();

export function validateGroupMappings(raw: unknown): { ok: true; mappings: GroupMapping[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: 'mappings must be a list of { group, role }' };
  if (raw.length > MAX_MAPPINGS_PER_PROVIDER) return { ok: false, error: `at most ${MAX_MAPPINGS_PER_PROVIDER} mappings per provider` };
  const seen = new Set<string>();
  const out: GroupMapping[] = [];
  for (const m of raw as Record<string, unknown>[]) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) return { ok: false, error: 'each mapping must be an object' };
    for (const k of Object.keys(m)) if (k !== 'group' && k !== 'role') return { ok: false, error: `unknown field '${k}'` };
    if (typeof m.group !== 'string' || !m.group.trim() || m.group.length > MAX_GROUP_LENGTH || !GROUP_VALUE.test(m.group)) {
      return { ok: false, error: `group must be a non-empty name of at most ${MAX_GROUP_LENGTH} characters` };
    }
    if (typeof m.role !== 'string' || !(MAPPABLE_ROLES as readonly string[]).includes(m.role)) {
      return { ok: false, error: `role must be one of ${MAPPABLE_ROLES.join(', ')}` };
    }
    const key = `${norm(m.group)}\u0000${m.role}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ group: m.group.trim(), role: m.role as MappableRole });
  }
  return { ok: true, mappings: out };
}

/** The groups a sign-in claims: a list of strings, bounded. Anything else (absent, a string, an object) is no groups. */
export function groupsFromClaim(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const g of raw.slice(0, MAX_CLAIM_GROUPS)) if (typeof g === 'string' && g.trim() && g.length <= MAX_GROUP_LENGTH) out.push(g);
  return out;
}

/** The roles a person's groups imply under one provider's mappings. */
export function evaluateGroupMappings(mappings: readonly GroupMapping[], groups: readonly string[]): MappableRole[] {
  const have = new Set(groups.map(norm));
  const roles = new Set<MappableRole>();
  for (const m of mappings) if (have.has(norm(m.group))) roles.add(m.role);
  return MAPPABLE_ROLES.filter((r) => roles.has(r));
}

/** Roles a mapping used to grant that no longer exist as mapping targets. */
const RETIRED_MAPPED_ROLES = ['approver'] as const;

const mappedGrantId = (provider: string, role: MappableRole | (typeof RETIRED_MAPPED_ROLES)[number], email: string) =>
  `gm-${provider}-${role}-${createHash('sha256').update(email.toLowerCase()).digest('hex').slice(0, 24)}`;

/**
 * Makes one person's mapped fleet roles match their groups for this sign-in. Never fails the sign-in: a store problem
 * is ledgered and the person simply keeps the roles they held. Returns the roles granted and revoked.
 */
export async function applyGroupRoles(
  state: FactoryState,
  input: { provider: string; email: string; groups: readonly string[] },
): Promise<{ granted: MappableRole[]; revoked: MappableRole[] }> {
  const result = { granted: [] as MappableRole[], revoked: [] as MappableRole[] };
  const grants = state.grants;
  if (!grants || !state.idpConfig) return result;
  const by = `idp-group-mapping:${input.provider}`;
  const email = input.email.trim().toLowerCase();
  const note = (action: string, role: MappableRole, extra: Record<string, unknown> = {}) =>
    state.ledger.append({ timestamp: new Date().toISOString(), agentId: 'control-plane', type: 'action', action, actor: by, subject: `${input.provider}:${email}`, scope: { kind: 'fleet' }, role, ...extra });
  try {
    const desired = new Set(evaluateGroupMappings(state.idpConfig.groupMappings(input.provider), input.groups));
    const principal = state.principals?.findByEmail(email);
    const held = principal ? grants.list({ subject: principal.id, scopeKind: 'fleet' }) : [];
    // X1203: `approver` is no longer mappable, so a grant an old mapping minted is never kept by any group: revoke it here.
    for (const legacy of RETIRED_MAPPED_ROLES) {
      const stale = held.find((g) => g.id === mappedGrantId(input.provider, legacy, email) && g.state === 'active');
      if (!stale) continue;
      try {
        await grants.revoke(stale.id, { by });
        note('GROUP_MAPPING_ROLE_REVOKED', legacy as unknown as MappableRole, { reason: 'role_retired' });
      } catch (err) {
        if (!(err instanceof GrantStoreError)) throw err;
        note('GROUP_MAPPING_REVOKE_REFUSED', legacy as unknown as MappableRole, { reason: err.code });
      }
    }
    for (const role of MAPPABLE_ROLES) {
      const id = mappedGrantId(input.provider, role, email);
      const mine = held.find((g) => g.id === id);
      if (desired.has(role) && !mine) {
        // A role an admin already granted by hand is left as it is: the mapping adds nothing, so removing it later removes nothing.
        if (held.some((g) => g.role === role && g.state === 'active')) continue;
        await grants.grant({ id, subject: email, scope: { kind: 'fleet' }, role, by, granterIsAdmin: true });
        result.granted.push(role);
        note('GROUP_MAPPING_ROLE_GRANTED', role);
      } else if (!desired.has(role) && mine) {
        try {
          await grants.revoke(id, { by });
          result.revoked.push(role);
          note('GROUP_MAPPING_ROLE_REVOKED', role);
        } catch (err) {
          if (!(err instanceof GrantStoreError)) throw err;
          note('GROUP_MAPPING_REVOKE_REFUSED', role, { reason: err.code });
        }
      }
    }
  } catch (err) {
    state.ledger.append({ timestamp: new Date().toISOString(), agentId: 'control-plane', type: 'action', action: 'GROUP_MAPPING_APPLY_FAILED', actor: by, subject: `${input.provider}:${email}`, reason: err instanceof Error ? err.name : 'error' });
  }
  return result;
}

/** GET and PUT /api/v1/setup/idp/group-mappings[/:provider]. Both need `grants.manage`; a refused caller is ledgered (AUTHZ_DENIED). */
export async function handleGroupMappingRoutes(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  if (path === '/api/v1/setup/idp/group-mappings' && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'grants.manage'))) return true;
    return json(res, 200, { claim: 'groups', roles: [...MAPPABLE_ROLES], mappings: state.idpConfig?.listGroupMappings() ?? [] }), true;
  }
  const one = path.match(ONE);
  if (one && req.method === 'PUT') {
    const principal = await requirePrivilege(req, res, state, 'grants.manage');
    if (!principal) return true;
    if (!state.idpConfig) return json(res, 503, { error: 'idp_config_unavailable' }), true;
    const provider = decodeURIComponent(one[1]);
    if (!(IDP_KINDS as readonly string[]).includes(provider) || !state.idpConfig.get().providers.some((p) => p.id === provider)) {
      return json(res, 404, { error: 'unknown_provider', message: 'set the sign-in provider up first' }), true;
    }
    const v = validateGroupMappings(((await readJson(req)) as { mappings?: unknown } | undefined)?.mappings);
    if (!v.ok) return json(res, 400, { error: 'invalid_group_mappings', message: v.error }), true;
    const before = state.idpConfig.groupMappings(provider);
    await state.idpConfig.setGroupMappings(provider as IdpKind, v.mappings, principal.actor);
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: 'control-plane',
      type: 'action',
      action: `IDP_GROUP_MAPPINGS_SET:${provider}`,
      actor: principal.actor,
      subject: `idp:${provider}`,
      before,
      after: v.mappings,
    });
    return json(res, 200, { provider, mappings: v.mappings }), true;
  }
  return false;
}
