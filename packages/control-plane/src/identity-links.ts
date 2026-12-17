// GAP-088, DESIGN_AUTHORITY.md "Bouncer flow": which person a Discord user is. The Gatekeeper's ingress reports the
// author Discord verified; an admin links that id to a principal actor (the identity the person signs in as), and the
// control plane resolves it when it decides who may approve what an agent did in that person's name. This is
// authentication data: it holds no authority by itself, and the Bouncer still decides what the person may do.
//
//   GET    /api/v1/identity-links                    every link (admin)
//   PUT    /api/v1/identity-links/:provider/:id      `{ actor }` or `{ principalName }`: link, or replace the link (admin; ledgered)
//   DELETE /api/v1/identity-links/:provider/:id      unlink (admin; ledgered)
//
// E6-S3: sign-in links the person's `webui` identity to their own principal (`built_in: true`). A built-in link is listed
// and viewed, and PUT or DELETE on it is refused (403 built_in_link). Operator note: nobody types this link. It is
// made at every sign-in, so it cannot drift; to remove a person's console chat identity, remove the person.
//
// `actor` is the legacy IdP string (`cloudflare:`, `oidc:`, `token:`, `user:`) and is stored as given.
// `principalName` is the factory person's friendly name (#439). The stored actor is that principal's id.
import type http from 'node:http';
import type { Role } from '@beercanlabs/factory-auth';
import { ROLES } from '@beercanlabs/factory-auth';
import { payloadHash } from '@beercanlabs/factory-ledger';
import {
  IdentityLinkStore,
  PRINCIPAL_ACTOR,
  PROVIDERS,
  isProvider,
  looksLikeNsec,
  matchPrincipalsByDisplayName,
  normalizeActorToPrincipal,
  normalizeBuzzPubkey,
  parseActor,
  type IdentityLink,
  type IdentityProvider,
} from '@beercanlabs/factory-bouncer';
import { requirePrivilege, json, readJson, unverifiedOidcEmailPrincipal, type FactoryState } from './app.js';
import { effectiveRoles } from './agent-settings.js';
import { configuredChannels } from './channel-state.js';
import { channelForLink, channelRemovedFor, channelStore } from './channels.js';
import { proveChannel, type ChannelProofRequest } from './identity-proof.js';

export {
  IdentityLinkStore,
  PRINCIPAL_ACTOR,
  PROVIDERS,
  isProvider,
  matchPrincipalsByDisplayName,
  parseActor,
  type IdentityLink,
  type IdentityProvider,
};

const ACTOR_HINT = 'actor must be a principal actor such as cloudflare:alice@example.com, oidc:... or token:...';

/** The actor a link stores: the legacy string, or the principal id a friendly name resolved to. */
export function actorForIdentityLink(
  state: FactoryState,
  body: Record<string, unknown>,
): { ok: true; actor: string } | { ok: false; status: number; body: Record<string, unknown> } {
  const named = body.principalName !== undefined && body.principalName !== null;
  if (!named) {
    const actor = parseActor(body.actor);
    if (!actor) {
      // A body that still sends `actor` keeps the original error. Only a body that omits it mentions principalName.
      const error = body.actor !== undefined && body.actor !== null
        ? ACTOR_HINT
        : `${ACTOR_HINT}, or principalName must be the person's friendly name`;
      return { ok: false, status: 400, body: { error } };
    }
    return { ok: true, actor };
  }
  const store = state.principals;
  if (!store) return { ok: false, status: 503, body: { error: 'principal_store_unavailable' } };
  let records: { id: string; displayName: string }[];
  try {
    records = store.list();
  } catch {
    return { ok: false, status: 503, body: { error: 'principal_store_unavailable' } };
  }
  const matched = matchPrincipalsByDisplayName(records, body.principalName);
  if (!matched.ok) {
    return {
      ok: false,
      status: matched.status,
      body: {
        error: matched.error,
        message: matched.message,
        ...(matched.matches ? { matches: matched.matches } : {}),
      },
    };
  }
  if (body.actor !== undefined && body.actor !== null) {
    const parsed = parseActor(body.actor);
    if (!parsed) return { ok: false, status: 400, body: { error: ACTOR_HINT } };
    let normalized: string;
    try {
      normalized = normalizeActorToPrincipal(parsed, store);
    } catch {
      return { ok: false, status: 400, body: { error: ACTOR_HINT } };
    }
    if (normalized !== matched.match.id) {
      return {
        ok: false,
        status: 400,
        body: {
          error: 'actor_name_mismatch',
          message: 'actor does not name the same person as principalName',
          principalId: matched.match.id,
        },
      };
    }
  }
  return { ok: true, actor: matched.match.id };
}

const EXTERNAL_ID = /^[A-Za-z0-9._-]{1,128}$/;
const AGENT_ID_REGEX = /^[a-z0-9][a-z0-9-_]{0,63}$/i;
const ROLE_NAME_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

const ONE = /^\/api\/v1\/identity-links\/([^/]+)\/([^/]+)$/;

/** Handles the identity link routes. Returns false for any other path or method. */
export async function handleIdentityLinks(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  const one = path.match(ONE);
  if (path === '/api/v1/identity-links' && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'identity.links.read'))) return true;
    if (!state.identityLinks) return json(res, 503, { error: 'identity_links_unavailable' }), true;
    // CH-API: a link whose channel was removed stays recorded and is shown as such.
    json(res, 200, { links: state.identityLinks.list().map((l) => (channelRemovedFor(state, l.provider, l.id) ? { ...l, channel: 'channel removed' } : l)) });
    return true;
  }
  if (!one || (req.method !== 'PUT' && req.method !== 'DELETE')) return false;
  const principal = await requirePrivilege(req, res, state, 'identity.links.set');
  if (!principal) return true;
  const store = state.identityLinks;
  if (!store) return json(res, 503, { error: 'identity_links_unavailable' }), true;
  const [provider, rawId] = [decodeURIComponent(one[1]), decodeURIComponent(one[2])];
  // E6-S3: a link the factory made itself (built in) is viewed, never edited or unlinked (PUT and DELETE both 403). Checked before the id rules, so it
  // is refused whatever the id looks like. The person's own sign-in is what keeps it right.
  if ((req.method === 'PUT' || req.method === 'DELETE') && store.resolveLink(provider, rawId)?.built_in) {
    return json(res, 403, { error: 'built_in_link', message: 'this link is built in: it is made at sign-in and cannot be edited or unlinked' }), true;
  }
  let id = rawId;
  if (provider === 'buzz') {
    // S1: a private key is never an identity id, and is never echoed back. An npub or hex pubkey is stored as canonical hex.
    if (looksLikeNsec(rawId)) return json(res, 400, { error: 'invalid_buzz_pubkey', message: 'register the npub only; never send an nsec' }), true;
    const hex = normalizeBuzzPubkey(rawId);
    if (!hex) return json(res, 400, { error: 'invalid_buzz_pubkey', message: 'id must be an npub1... (NIP-19) or a 64-character hex pubkey' }), true;
    id = hex;
  }
  if (!isProvider(provider) || !EXTERNAL_ID.test(id)) {
    return json(res, 400, { error: 'unknown_identity', message: `provider must be one of ${PROVIDERS.join(', ')} and id letters, digits, dot, dash or underscore` }), true;
  }
  const ledger = (
    action: 'IDENTITY_LINKED' | 'IDENTITY_UNLINKED',
    actor: string,
    details?: { name?: string; roles?: Role[]; agentRoles?: Record<string, string[]> },
  ) =>
    // Never the external id itself: only a hash of the provider, id, person, name and roles.
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: 'factory',
      type: 'action',
      action,
      actor: principal.actor,
      payloadSha256: payloadHash({
        provider,
        id,
        actor,
        ...(details?.name ? { name: details.name } : {}),
        ...(details?.roles ? { roles: details.roles } : {}),
        ...(details?.agentRoles ? { agentRoles: details.agentRoles } : {}),
      }),
    });
  if (req.method === 'DELETE') {
    const removed = store.unlink(provider, id);
    if (!removed) return json(res, 404, { error: 'not_found' }), true;
    state.channels?.forgetLink(provider, id);
    ledger('IDENTITY_UNLINKED', removed.actor, { name: removed.name, roles: removed.roles, agentRoles: removed.agentRoles });
    json(res, 200, { ok: true });
    return true;
  }
  const body = await readJson(req);
  // CH-API: a slack or discord id can be linked only through a channel the admin has set up.
  // The gate applies to a new link only: editing a link that exists never needs a channel, and cannot re-attribute it.
  const existing = store.resolveLink(provider, id);
  const via = existing ? ({} as ReturnType<typeof channelForLink>) : channelForLink(state, provider, body.channel);
  if (via.status) return json(res, via.status, via.body), true;
  const resolved = actorForIdentityLink(state, body);
  if (!resolved.ok) return json(res, resolved.status, resolved.body), true;
  const actor = resolved.actor;
  let name: string | undefined;
  if (body.name !== undefined && body.name !== null) {
    if (typeof body.name !== 'string' || body.name.length > 128) {
      return json(res, 400, { error: 'name must be a string of at most 128 characters' }), true;
    }
    name = body.name.trim() || undefined;
  }
  let roles: Role[] | undefined;
  if (body.roles !== undefined && body.roles !== null) {
    if (!Array.isArray(body.roles) || !body.roles.every((r: unknown) => typeof r === 'string' && (ROLES as readonly string[]).includes(r))) {
      return json(res, 400, { error: `roles must be an array of valid roles: ${ROLES.join(', ')}` }), true;
    }
    roles = [...new Set(body.roles as Role[])];
    // X1203: the fleet-wide `approver` role is gone. A link that already holds it keeps it (so an unrelated edit is not
    // refused), but it cannot be given to anyone.
    if (roles.includes('approver')) {
      const held = store.resolveLink(provider, id);
      if (!(held && held.actor === actor && held.roles?.includes('approver'))) {
        return json(res, 400, { error: 'role_removed', message: "the 'approver' role no longer exists; name approvers on the hold" }), true;
      }
    }
    // Escalation check: caller cannot grant roles above their own unless admin
    if (!principal.roles?.includes('admin')) {
      for (const r of roles) {
        if (!principal.roles?.includes(r)) {
          return json(res, 403, { error: 'privilege_escalation', message: `cannot grant role '${r}' above caller roles` }), true;
        }
      }
    }
  }
  let agentRoles: Record<string, string[]> | undefined;
  if (body.agentRoles !== undefined && body.agentRoles !== null) {
    if (typeof body.agentRoles !== 'object' || Array.isArray(body.agentRoles)) {
      return json(res, 400, { error: 'agentRoles must be a map of agentId to array of role strings' }), true;
    }
    // Escalation check: caller cannot grant agent roles unless admin
    if (!principal.roles?.includes('admin')) {
      return json(res, 403, { error: 'privilege_escalation', message: 'cannot grant agentRoles: caller must be admin' }), true;
    }
    const entries = Object.entries(body.agentRoles);
    if (entries.length > 50) {
      return json(res, 400, { error: 'agentRoles exceeds maximum limit of 50 agents' }), true;
    }
    if (Object.prototype.hasOwnProperty.call(body.agentRoles, '__proto__')) {
      return json(res, 400, { error: "invalid agentId '__proto__': prototype properties forbidden" }), true;
    }
    const map: Record<string, string[]> = Object.create(null);
    for (const [agentId, rolesList] of entries) {
      if (
        typeof agentId !== 'string' ||
        !AGENT_ID_REGEX.test(agentId) ||
        agentId === '__proto__' ||
        agentId === 'constructor' ||
        agentId === 'prototype'
      ) {
        return json(res, 400, { error: `invalid agentId '${agentId}': must be a valid slug (letters, digits, dash, underscore)` }), true;
      }
      if (!Array.isArray(rolesList) || rolesList.length > 20) {
        return json(res, 400, { error: `agentRoles for '${agentId}' must be an array of at most 20 role strings` }), true;
      }
      const cleanedRoles: string[] = [];
      for (const r of rolesList) {
        if (typeof r !== 'string' || !ROLE_NAME_REGEX.test(r)) {
          return json(res, 400, { error: `invalid role name in '${agentId}': must be 1-64 alphanumeric characters, dash or underscore` }), true;
        }
        if (r.toLowerCase() === 'owner') {
          return json(res, 400, { error: 'invalid_agent_roles', message: `role 'Owner' in '${agentId}' is reserved and derived strictly from agent ownership` }), true;
        }
        cleanedRoles.push(r);
      }
      map[agentId] = [...new Set(cleanedRoles)];
    }
    // E12: a role is assignable only if the agent's admitted cartridge declares it (never `Owner`: that comes from
    // ownership). A role this link already holds is never refused on a later edit, so a role the cartridge has since
    // dropped cannot block an unrelated change; only adding an undeclared one is refused. An empty list removes, always.
    const current = store.resolveLink(provider, id);
    const kept: Record<string, string[]> = current && current.actor === actor && current.agentRoles ? current.agentRoles : {};
    for (const [agentId, list] of Object.entries(map)) {
      if (list.length === 0) continue;
      const already = Object.prototype.hasOwnProperty.call(kept, agentId) ? kept[agentId] : [];
      // Nothing new for this agent (every role is already held): an agent since unregistered cannot block the edit.
      if (list.every((r) => already.includes(r))) continue;
      const agent = state.agents.get(agentId);
      if (!agent) {
        return json(res, 400, { error: 'unknown_agent', agentId, message: `agent '${agentId}' is not registered, so it has no roles to give` }), true;
      }
      const assignable = effectiveRoles(state, agent).map((r) => r.name).filter((n) => n.toLowerCase() !== 'owner');
      const refused = list.filter((r) => !assignable.includes(r) && !already.includes(r));
      if (refused.length) {
        return json(res, 400, {
          error: 'unknown_agent_role',
          agentId,
          roles: refused,
          assignable,
          message: `agent '${agentId}' does not declare ${refused.map((r) => `'${r}'`).join(', ')}; it declares ${assignable.length ? assignable.map((r) => `'${r}'`).join(', ') : 'no roles that can be given'}`,
        }), true;
      }
    }
    agentRoles = map;
  }
  // One Buzz key, one principal: a key already linked to someone else is a conflict, not a silent re-point. Unlink first.
  if (provider === 'buzz') {
    const held = store.resolve(provider, id);
    if (held && held !== actor) return json(res, 409, { error: 'buzz_identity_conflict', message: 'this pubkey is already linked to another principal; unlink it first' }), true;
  }
  const { link, changed } = store.link(provider, id, actor, principal.actor, { name, roles, agentRoles });
  if (via.channel) channelStore(state).recordLink(provider, id, via.channel);
  if (changed) ledger('IDENTITY_LINKED', actor, { name: link.name, roles: link.roles, agentRoles: link.agentRoles });
  json(res, 200, link);
  return true;
}

/**
 * E6-S1: the gate every self-service link goes through. A channel without a proof flow, or a proof for someone else's
 * principal, is refused and ledgered (IDENTITY_LINK_REFUSED, a hash only: never the external id). POST /api/v1/me/identities (E6-S2) calls it.
 */
export function proveSelfServiceChannel(
  state: FactoryState,
  req: ChannelProofRequest & { externalId: string },
): { ok: true } | { ok: false; status: number; body: Record<string, unknown> } {
  const result = proveChannel(req);
  if (result.ok) return { ok: true };
  // Every refusal is ledgered. If the ledger cannot be written the refusal still stands (fail closed).
  try {
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: 'factory',
      type: 'action',
      action: 'IDENTITY_LINK_REFUSED',
      actor: req.session?.actor ?? req.subject,
      payloadSha256: payloadHash({ provider: req.channel, id: req.externalId, actor: req.subject, reason: result.error }),
    });
  } catch {
    // The 403 below is the answer either way.
  }
  return { ok: false, status: result.status, body: { error: result.error, message: result.message } };
}

// E6-S2: self-service routes. A signed-in person lists and unlinks only the links that resolve to them.
//
//   GET    /api/v1/me/identities                    the caller's own links
//   POST   /api/v1/me/identities                    `{ provider, id }`: refused for every channel until a proof flow exists (E6-S1)
//   DELETE /api/v1/me/identities/:provider/:id      unlink one of the caller's own links
//
// Ownership is decided on every request from the stored link, never from anything the caller sends. A link that
// belongs to someone else answers 404, exactly like one that does not exist, so the route does not say which ids are
// in use. Every refusal is ledgered with a hash only, never the external id.
const MY_ONE = /^\/api\/v1\/me\/identities\/([^/]+)\/([^/]+)$/;
const SELF_ID = /^[^\s/]{1,320}$/;

export function personOf(state: FactoryState, actor: string): string {
  try {
    return normalizeActorToPrincipal(actor, state.principals);
  } catch {
    return actor.trim().toLowerCase();
  }
}

/** True when the link resolves to the same person as `actor`. Both sides go through the same normalisation. */
export function linkBelongsTo(state: FactoryState, link: Pick<IdentityLink, 'actor'>, actor: string): boolean {
  return personOf(state, link.actor) === personOf(state, actor);
}

function ledgerSelf(state: FactoryState, action: string, caller: string, detail: Record<string, unknown>): void {
  state.ledger.append({
    timestamp: new Date().toISOString(),
    agentId: 'factory',
    type: 'action',
    action,
    actor: caller,
    payloadSha256: payloadHash({ actor: caller, ...detail }),
  });
}

export async function handleMyIdentities(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  const one = path.match(MY_ONE);
  const collection = path === '/api/v1/me/identities';
  if (!collection && !one) return false;
  if (collection && req.method !== 'GET' && req.method !== 'POST') return false;
  if (one && req.method !== 'DELETE') return false;
  const principal = await requirePrivilege(req, res, state, 'identity.self');
  if (!principal) return true;
  const store = state.identityLinks;
  if (!store) return json(res, 503, { error: 'identity_links_unavailable' }), true;
  const caller = principal.actor;
  // #527: an `oidc:<email>` actor whose email the IdP did not attest must not be joined to the person who owns that
  // email. Fail closed before any ownership check or store read, for list, add and unlink alike.
  if (unverifiedOidcEmailPrincipal(principal)) {
    try {
      ledgerSelf(state, 'IDENTITY_SELF_REFUSED', caller, { method: req.method, reason: 'unverified_email' });
    } catch {
      // The 403 is the answer either way.
    }
    return json(res, 403, { error: 'email_unverified', message: 'your identity provider has not verified this email, so it cannot be matched to a person' }), true;
  }

  if (collection && req.method === 'GET') {
    const links = store.list().filter((l) => linkBelongsTo(state, l, caller));
    json(res, 200, { channels: configuredChannels(state), identities: links.map((l) => ({ provider: l.provider, id: l.id, ...(l.name ? { name: l.name } : {}), ...(l.built_in ? { built_in: true } : {}), linkedAt: l.linkedAt })) });
    return true;
  }

  if (collection) {
    const body = await readJson(req);
    const provider = typeof body.provider === 'string' ? body.provider : '';
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    if (!isProvider(provider) || !SELF_ID.test(id)) {
      return json(res, 400, { error: 'unknown_identity', message: `provider must be one of ${PROVIDERS.join(', ')} and id a non-empty value without spaces` }), true;
    }
    // The caller's own principal is the only person a link may name. The proof registry decides whether the channel can be proved.
    const subject = personOf(state, caller);
    const proof = proveSelfServiceChannel(state, { channel: provider, subject, externalId: id, session: { actor: caller } });
    // E6-S3 owns the webui link at sign-in. Until a proof flow exists, this route links nothing for any channel and
    // every refusal reads channel_proof_unavailable, whatever the proof registry said (it has already ledgered a refusal).
    if (proof.ok) {
      try {
        ledgerSelf(state, 'IDENTITY_LINK_REFUSED', caller, { provider, id, reason: 'channel_proof_unavailable' });
      } catch {
        // Nothing is linked either way: the 403 below is the answer.
      }
    }
    return json(res, 403, { error: 'channel_proof_unavailable', message: `there is no way yet to prove you own a ${provider} identity; ask an admin to link it` }), true;
  }

  let provider = '';
  let id = '';
  try {
    provider = decodeURIComponent(one![1]);
    id = decodeURIComponent(one![2]);
  } catch {
    // An undecodable id matches no link: it answers 404 and is ledgered like any other miss.
  }
  const held = isProvider(provider) ? store.resolveLink(provider, id) : undefined;
  if (!held || !linkBelongsTo(state, held, caller)) {
    ledgerSelf(state, 'IDENTITY_UNLINK_DENIED', caller, { provider, id, reason: 'not_found' });
    return json(res, 404, { error: 'not_found' }), true;
  }
  // E6-S3: the sign-in link is built in, so a person cannot unlink it either (it would be remade at the next sign-in).
  if (held.built_in) {
    return json(res, 403, { error: 'built_in_link', message: 'this link is built in: it is made at sign-in and cannot be unlinked' }), true;
  }
  // Fail closed: the ledger row is written first, so a ledger failure leaves the link in place and the caller gets an error.
  try {
    ledgerSelf(state, 'IDENTITY_UNLINKED', caller, { provider, id, linked: held.actor });
  } catch {
    return json(res, 503, { error: 'ledger_unavailable', message: 'the unlink was not recorded, so nothing was changed' }), true;
  }
  const removed = store.unlink(provider, id);
  if (!removed) return json(res, 404, { error: 'not_found' }), true;
  state.channels?.forgetLink(provider, id);
  json(res, 200, { ok: true });
  return true;
}

/**
 * E6-S3: at sign-in, link the person's web console identity (`webui`) to their own principal. The session is the proof:
 * the caller passes the session's actor (the principal resolved from the IdP-verified email) and the principal to link;
 * proveSelfServiceChannel refuses (and ledgers IDENTITY_LINK_REFUSED) unless both are the same person, so nobody is
 * linked to someone else. The real guarantee is that login.ts passes only the email-resolved principal for both.
 * Idempotent: a second sign-in changes nothing and writes no ledger row. An existing link for this id keeps its name,
 * roles and agentRoles when it is upgraded to built in (a hand-made one cannot normally exist, because the API rejects
 * ids with a colon, but a link file can). Best effort: a failure never blocks the sign-in.
 */
export function linkWebuiAtSignIn(state: FactoryState, sessionActor: string, principalActor = sessionActor): void {
  const store = state.identityLinks;
  if (!store || !principalActor.startsWith('user:')) return;
  try {
    const proof = proveSelfServiceChannel(state, { channel: 'webui', subject: principalActor, externalId: principalActor, session: { actor: sessionActor } });
    if (!proof.ok) return;
    const held = store.resolveLink('webui', principalActor);
    if (held && held.actor !== principalActor) return; // never re-point another person's link
    const { changed } = store.link('webui', principalActor, principalActor, 'system', {
      builtIn: true,
      ...(held?.name ? { name: held.name } : {}),
      ...(held?.roles ? { roles: held.roles } : {}),
      ...(held?.agentRoles ? { agentRoles: held.agentRoles } : {}),
    });
    if (!changed) return;
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: 'factory',
      type: 'action',
      action: 'IDENTITY_LINKED',
      actor: principalActor,
      payloadSha256: payloadHash({ provider: 'webui', id: principalActor, actor: principalActor }),
    });
  } catch (err) {
    console.error(`[identity-links] webui link at sign-in failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
