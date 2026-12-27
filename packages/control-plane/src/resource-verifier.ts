// Front-door Phase 1 Slice 5 (#566, D-5): unified resource-server verifier for /api/v1/* and /mcp.
import type http from 'node:http';
import { apiKeyFromAuthorization, canonicalAccessResource, isFactoryAccessJwt, verifyAccessToken, type KeyScopes, type Principal } from '@beercanlabs/factory-auth';
import { AGENT_SCOPED, authorize, BREAK_GLASS_OWNER, PRIVILEGES, SKILL_SCOPED, type ApiKeyRecord, type EffectiveGrant, type Privilege } from '@beercanlabs/factory-bouncer';
import { allowedIssuerOrigins, ensureAsKeys } from './as-discovery.js';
import { keyAuthMethod, keyKindOf, requestAccessJwt, requestAuthMethod, requestKeyInfo } from './auth-method.js';
import { getOAuthIssuer, mapOAuthScopeToKeyScopes, wwwAuthenticateResourceMetadata } from './mcp-oauth.js';
import { agentKindOf, effectiveGrantsForActor, json, requestApiKey, resolveVerifiedPrincipal, type FactoryState } from './app.js';

const PRIV_SET = new Set<string>(PRIVILEGES);

export type LiveGrantScopeOptions = { agentKind?: (agentId: string) => 'personal' | 'team' | undefined };

export function resourceAudiences(issuers: readonly string[], kind: 'api' | 'mcp'): string[] {
  return [...new Set(issuers.map((i) => canonicalAccessResource(i, kind)))];
}

function scopeIds(grants: readonly EffectiveGrant[] | undefined, kind: 'agent' | 'skill'): string[] {
  const out: string[] = [];
  for (const eg of grants ?? []) {
    if (eg.grant.scope.kind !== kind) continue;
    const id = eg.grant.scope.id;
    if (!out.some((h) => h.toLowerCase() === id.toLowerCase())) out.push(id);
  }
  return out;
}

/** D-5: token scopes only narrow live grants; agent/skill privileges stay when any live grant allows them. */
export function intersectTokenScopesWithLiveGrants(
  principal: Principal,
  tokenScopes: KeyScopes | undefined,
  liveGrants: readonly EffectiveGrant[] | undefined,
  options?: LiveGrantScopeOptions,
): KeyScopes | undefined {
  if (!tokenScopes?.privileges) return tokenScopes;
  const bare: Principal = { actor: principal.actor, roles: [...principal.roles] };
  const g = liveGrants ? { grants: liveGrants } : {};
  const privileges = tokenScopes.privileges.filter((name) => {
    if (!PRIV_SET.has(name)) return false;
    const p = name as Privilege;
    if (authorize({ principal: bare, privilege: p, resource: g }).allowed) return true;
    if (AGENT_SCOPED.has(p)) {
      return scopeIds(liveGrants, 'agent').some((agentId) => {
        const k = options?.agentKind?.(agentId);
        return authorize({ principal: bare, privilege: p, resource: { ...g, agentId, ...(k ? { agentKind: k } : {}) } }).allowed;
      });
    }
    return SKILL_SCOPED.has(p) && scopeIds(liveGrants, 'skill').some((skillId) => authorize({ principal: bare, privilege: p, resource: { ...g, skillId } }).allowed);
  });
  return { ...tokenScopes, privileges };
}

/** S5/D-5: check `fk_`/`fk_at_` keys and factory access JWTs on /api/v1 or /mcp before routing. */
export async function verifyResourceRequest(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
  const path = (req.url ?? '/').split('?')[0];
  const isMcp = path === '/mcp' || (path.startsWith('/mcp/') && !path.startsWith('/mcp/run'));
  if (!(isMcp || path.startsWith('/api/v1/') || path === '/healthz' || path === '/' || path === '/metrics')) return true;
  const key = apiKeyFromAuthorization(req.headers.authorization);
  if (key !== undefined) return acceptLegacyKey(state, req, res, key, isMcp, path);
  const bearer = /^Bearer\s+(\S+)\s*$/.exec(req.headers.authorization ?? '')?.[1];
  return bearer && isFactoryAccessJwt(bearer) ? acceptFactoryAccessJwt(state, req, res, bearer, isMcp) : true;
}

function reject401(
  state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, isMcp: boolean,
  error: 'invalid_key' | 'invalid_token' | 'invalid_token_audience', message: string, wwwAuth = true,
): false {
  if (isMcp && wwwAuth) res.setHeader('www-authenticate', wwwAuthenticateResourceMetadata(getOAuthIssuer(state, req), 'mcp'));
  json(res, 401, { error, message });
  return false;
}

const anchorInvalid = (a: ApiKeyRecord, sub: string, cid: string, now: number, reqCid: boolean) =>
  Boolean(a.revokedAt || (a.expiresAt !== null && !(Date.parse(a.expiresAt) > now)) || a.owner !== sub || ((reqCid || a.oauthClientId !== undefined) && a.oauthClientId !== cid));

async function acceptLegacyKey(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, key: string, isMcp: boolean, path: string): Promise<boolean> {
  const rec = key && state.keys ? state.keys.verify(key) : undefined;
  if (!rec) return reject401(state, req, res, isMcp, 'invalid_key', 'API key is unknown, revoked or expired');
  if (rec.audience) {
    if (!isMcp) return reject401(state, req, res, false, 'invalid_token_audience', 'Token audience does not permit direct API access', false);
    if (rec.audience !== `${getOAuthIssuer(state, req)}/mcp` && !rec.audience.endsWith('/mcp')) {
      return reject401(state, req, res, false, 'invalid_token_audience', 'Token audience does not match this resource', false);
    }
  }
  requestApiKey.set(req, rec);
  requestKeyInfo.set(req, { keyId: rec.id, keyKind: keyKindOf(rec, BREAK_GLASS_OWNER), ...(rec.oauthClientId ? { oauthClientId: rec.oauthClientId } : {}) });
  requestAuthMethod.set(req, keyAuthMethod(rec));
  if (rec.owner === BREAK_GLASS_OWNER) {
    state.ledger.append({
      timestamp: new Date().toISOString(), agentId: 'control-plane', type: 'action', action: 'BREAK_GLASS_USED', actor: BREAK_GLASS_OWNER,
      subject: `${req.method ?? 'GET'}:${path}`.slice(0, 200).replace(/[^A-Za-z0-9:._@+/-]/g, '_').replace(/^/, 'route:'),
    });
    void state.keys!.markUsed(rec.id).catch(() => undefined);
  }
  return true;
}

type Reloads = { running?: Promise<void>; next?: Promise<void> };
const reloads = new WeakMap<FactoryState, Reloads>();

/**
 * Read the five sign-in stores side by side, once for every request waiting. A request never settles for a read that
 * began before it arrived (that read may be older than a revocation the caller has already been told of), so those that
 * arrive during a read share the next one. Rejects when any store does.
 */
function reloadAuthStores(state: FactoryState): Promise<void> {
  const r = reloads.get(state) ?? {};
  reloads.set(state, r);
  const read = () => {
    r.next = undefined;
    const running: Promise<void> = Promise.allSettled([state.revocations, state.mcpOAuthStore, state.grants, state.keys, state.principals].map(async (s) => s?.reload()))
      .then((all) => {
        const failed = all.find((x) => x.status === 'rejected');
        if (failed) throw failed.reason;
      })
      .finally(() => {
        if (r.running === running) r.running = undefined;
      });
    r.running = running;
    return running;
  };
  if (!r.running) return read();
  return (r.next ??= r.running.then(read, read));
}

async function acceptFactoryAccessJwt(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, bearer: string, isMcp: boolean): Promise<boolean> {
  const issuer = getOAuthIssuer(state, req), cfg = allowedIssuerOrigins(state), issuers = cfg.length > 0 ? cfg : [issuer];
  const bad = () => reject401(state, req, res, isMcp, 'invalid_token', 'Access token is invalid or expired');
  const v = await verifyAccessToken(bearer, { keys: await ensureAsKeys(state), issuers, audience: resourceAudiences(issuers, isMcp ? 'mcp' : 'api') });
  if (!v.ok) {
    return v.reason === 'audience'
      ? reject401(state, req, res, isMcp, 'invalid_token_audience', isMcp ? 'Token audience does not match this resource' : 'Token audience does not permit direct API access')
      : bad();
  }
  const t = v.token;
  const fail503 = () => {
    json(res, 503, { error: 'auth_store_unavailable', message: 'Sign-in state could not be read' });
    return false as const;
  };
  try {
    await reloadAuthStores(state);
  } catch {
    return fail503();
  }
  if (state.revocations?.has(t.jti) || state.revocations?.has(t.sid)) return bad();
  const fam = state.mcpOAuthStore?.liveFamily(t.sid), now = Date.now();
  const needKey = !fam || Boolean(fam.keyId);
  if (needKey && state.keys && !state.keys.healthy) return fail503();
  if (t.sub.startsWith('user:') && state.principals && !state.principals.healthy) return fail503();
  if (fam) {
    const a = fam.keyId && state.keys ? state.keys.get(fam.keyId) : undefined;
    if (fam.revoked || fam.principalId !== t.sub || fam.clientId !== t.clientId || (a && anchorInvalid(a, t.sub, t.clientId, now, false))) return bad();
  } else {
    const a = state.keys ? state.keys.get(t.sid) : undefined;
    if (!a || anchorInvalid(a, t.sub, t.clientId, now, true)) return bad();
  }
  if (state.principals && t.sub.startsWith('user:') && !state.principals.get(t.sub)) return bad();
  // D-5: hints are not copied; live grants are loaded here and re-checked by Bouncer on the handler.
  const owner = await resolveVerifiedPrincipal(state, { actor: t.sub, roles: [], emailVerified: true }, false);
  const gr = effectiveGrantsForActor(state, owner.actor);
  if (!gr.ok) { json(res, 503, { error: gr.error }); return false; }
  const scopes = intersectTokenScopesWithLiveGrants(owner, mapOAuthScopeToKeyScopes(t.scope), gr.grants, { agentKind: (id) => agentKindOf(state, id) });
  if (t.hints.grantsVersion !== undefined && state.grants && state.grants.version > t.hints.grantsVersion) res.setHeader('X-Factory-Grants-Stale', '1');
  requestAccessJwt.set(req, { sub: t.sub, clientId: t.clientId, sid: t.sid, jti: t.jti, ...(t.scope ? { scope: t.scope } : {}), ...(scopes ? { scopes } : {}) });
  requestAuthMethod.set(req, 'access-jwt');
  requestKeyInfo.set(req, { keyId: t.sid, keyKind: 'oauth', oauthClientId: t.clientId });
  return true;
}
