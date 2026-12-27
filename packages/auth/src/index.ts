import { randomBytes, timingSafeEqual } from 'node:crypto';
import { SignJWT, createLocalJWKSet, createRemoteJWKSet, decodeProtectedHeader, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { parseIssuerAliases, publicJwksOf, stripTrailingSlash, type AsKeySet } from './as-keys.js';

export {
  accessAssertionOf,
  accessAuthFromEnv,
  accessIdentityPrincipal,
  accessPrincipal,
  cloudflareAccessAuth,
  normalizeTeamDomain,
  type AccessAuth,
  type AccessClaims,
  type AccessOptions,
  type AccessVerifyResult,
  type JwksFetcher,
} from './access.js';

export { AddressLimit, PendingTable, clientAddress, trustedProxyCountFromEnv } from './client-address.js';
export { API_KEY_PREFIX, apiKeyFromAuthorization, generateApiKey, hashApiKey, sameHash } from './keys.js';
export {
  AS_SIGNING_ALG,
  JWKS_CACHE_CONTROL,
  asKeyFromMaterial,
  generateEphemeralAsKey,
  loadAsKeySet,
  loadAsKeySetFromEnv,
  missingDurableAsKeyError,
  parseIssuerAliases,
  publicJwksOf,
  stripTrailingSlash,
  type AsKey,
  type AsKeySet,
  type AsPublicJwk,
  type ExternalAsSigner,
  type SecretReader,
} from './as-keys.js';
export {
  ACCESS_JWT_TYP,
  ACCESS_TOKEN_TTL_SECONDS,
  accessKindOfUrl,
  accessResourceKind,
  canonicalAccessResource,
  canonicalAudiences,
  isFactoryAccessJwt,
  signAccessToken,
  verifyAccessToken,
  type AccessAudienceKind,
  type AccessTokenHints,
  type AccessTokenInput,
  type AccessTokenVerifyResult,
  type VerifiedAccessToken,
} from './access-jwt.js';

export {
  DEFAULT_OAUTH_SCOPE,
  FACTORY_SCOPES,
  FACTORY_SCOPE_LABELS,
  FIRST_PARTY_HEADS,
  LEGACY_FULL_SCOPE,
  THIRD_PARTY_DENIED_SCOPES,
  isFactoryScope,
  isThirdPartyDeniedScope,
  scopeLabel,
  type FactoryScope,
} from './factory-scopes.js';

export const ROLES =['viewer', 'operator', 'approver', 'ingest', 'gatekeeper-egress', 'gatekeeper-ingress', 'admin'] as const;
export type Role = (typeof ROLES)[number];

/** S5: scopes a factory API key narrows its owner's live grants to (absent = no narrowing). */
export type KeyScopes = { privileges?: string[]; agents?: string[] };

export type Principal = { actor: string; roles: Role[]; onBehalfOf?: string; keyId?: string; keyScopes?: KeyScopes; emailVerified?: boolean };

export type OidcIdentityClaims = { email: string; emailVerified: true; sub: string };

export type OidcIdentityResult =
  | { ok: true; principal: Principal; claims: OidcIdentityClaims }
  | { ok: false; reason: string };

export type AuthResult = { ok: true; principal: Principal; claims?: OidcIdentityClaims } | { ok: false; reason: string };

export type AuthProvider = {
  name: string;
  verify(authorization: string | undefined): Promise<AuthResult>;
};

function asRoles(values: unknown, roleMap?: Record<string, Role>): Role[] {
  const list = Array.isArray(values) ? values : typeof values === 'string' ? values.split(/[\s,]+/) : [];
  const out = new Set<Role>();
  for (const v of list) {
    if (typeof v !== 'string') continue;
    const mapped = roleMap ? roleMap[v] : (v as Role);
    if (mapped && (ROLES as readonly string[]).includes(mapped)) out.add(mapped);
  }
  return [...out];
}

function bearerOf(authorization: string | undefined): string | undefined {
  if (!authorization?.startsWith('Bearer ')) return undefined;
  const t = authorization.slice('Bearer '.length).trim();
  return t || undefined;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export type NamedToken = { name: string; token: string; roles: Role[] };

/** Static bearer tokens for services and first bring-up. Each token carries its own name and roles. */
export function bearerAuth(tokens: NamedToken[] | string): AuthProvider {
  const list: NamedToken[] =
    typeof tokens === 'string' ? (tokens ? [{ name: 'admin', token: tokens, roles: ['admin'] }] : []) : tokens;
  const usable = list.filter((t) => t.token.length > 0);
  return {
    name: 'bearer',
    async verify(authorization) {
      const presented = bearerOf(authorization);
      if (!presented) return { ok: false, reason: 'missing bearer token' };
      for (const t of usable) {
        if (safeEqual(presented, t.token)) return { ok: true, principal: { actor: `token:${t.name}`, roles: t.roles } };
      }
      return { ok: false, reason: 'unknown token' };
    },
  };
}

export type OidcOptions = {
  issuer: string;
  audience: string;
  jwksUrl?: string;
  /** Test/advanced hook: supply the key resolver directly instead of fetching JWKS. */
  keys?: JWTVerifyGetKey;
  rolesClaim?: string;
  roleMap?: Record<string, Role>;
  clockToleranceSec?: number;
  adminEmails?: string[];
  /** R1/R13/D1/D2: require `email_verified: true` and emit identity-only `user:<email>` with zero roles. */
  identityOnly?: boolean;
  /** R13: require `email_verified: true` on verified OIDC tokens. */
  requireEmailVerified?: boolean;
};

async function discoverJwks(issuer: string): Promise<string> {
  const url = `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`;
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`OIDC discovery ${res.status} at ${url}`);
  const doc = (await res.json()) as { jwks_uri?: string; issuer?: string };
  if (!doc.jwks_uri) throw new Error('OIDC discovery document has no jwks_uri');
  return doc.jwks_uri;
}

const MAX_OIDC_RESOLVERS = 64;
const oidcResolverCache = new Map<string, () => Promise<JWTVerifyGetKey>>();

function createOidcKeyResolver(opts: OidcOptions): () => Promise<JWTVerifyGetKey> {
  let keys: JWTVerifyGetKey | undefined = opts.keys;
  let pending: Promise<JWTVerifyGetKey> | undefined;
  return async (): Promise<JWTVerifyGetKey> => {
    if (keys) return keys;
    pending ??= (async () => {
      const jwks = opts.jwksUrl ?? (await discoverJwks(opts.issuer));
      keys = createRemoteJWKSet(new URL(jwks));
      return keys;
    })();
    try {
      return await pending;
    } catch (err) {
      pending = undefined;
      throw err;
    }
  };
}

function getOidcKeyResolver(opts: OidcOptions): () => Promise<JWTVerifyGetKey> {
  if (opts.keys) return createOidcKeyResolver(opts);
  const cacheKey = `${opts.issuer}\0${opts.jwksUrl ?? ''}`;
  const cached = oidcResolverCache.get(cacheKey);
  if (cached) return cached;
  if (oidcResolverCache.size >= MAX_OIDC_RESOLVERS) {
    const oldest = oidcResolverCache.keys().next().value;
    if (oldest !== undefined) oidcResolverCache.delete(oldest);
  }
  const resolver = createOidcKeyResolver(opts);
  oidcResolverCache.set(cacheKey, resolver);
  return resolver;
}

async function verifyOidcPayload(
  jwt: string | undefined,
  opts: OidcOptions,
  resolveKeys: () => Promise<JWTVerifyGetKey>,
): Promise<{ ok: true; payload: JWTPayload & { sub: string } } | { ok: false; reason: string }> {
  if (!jwt || jwt.split('.').length !== 3) return { ok: false, reason: 'missing bearer jwt' };
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(jwt, await resolveKeys(), {
      issuer: opts.issuer,
      audience: opts.audience,
      clockTolerance: opts.clockToleranceSec ?? 30,
      algorithms: ['RS256', 'PS256', 'ES256', 'EdDSA'],
    }));
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'jwt rejected' };
  }
  if (typeof payload.sub !== 'string' || !payload.sub) return { ok: false, reason: 'jwt has no sub' };
  return { ok: true, payload: payload as JWTPayload & { sub: string } };
}

function toIdentityResult(payload: JWTPayload & { sub: string }): OidcIdentityResult {
  if (payload.email_verified !== true) return { ok: false, reason: 'email not verified' };
  const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  if (!email) return { ok: false, reason: 'jwt has no email' };
  return {
    ok: true,
    principal: { actor: `user:${email}`, roles: [] },
    claims: { email, emailVerified: true, sub: payload.sub },
  };
}

/** Verifies an OIDC token (raw JWT or `Bearer <jwt>`) as an identity-only assertion requiring `email_verified: true` (R1, R13, D1, D2). */
export async function verifyOidcIdentity(tokenOrAuth: string | undefined, opts: OidcOptions): Promise<OidcIdentityResult> {
  const trimmed = tokenOrAuth?.trim();
  const jwt = bearerOf(tokenOrAuth) ?? (trimmed && !/\s/.test(trimmed) ? trimmed : undefined);
  const verified = await verifyOidcPayload(jwt, opts, getOidcKeyResolver(opts));
  if (!verified.ok) return verified;
  return toIdentityResult(verified.payload);
}

/** OIDC/JWT (Entra, Cloudflare Access, Google, Cognito): signature via JWKS, iss, aud, exp/nbf. */
export function oidcAuth(opts: OidcOptions): AuthProvider {
  const resolveKeys = getOidcKeyResolver(opts);
  const claim = opts.rolesClaim ?? 'roles';
  const identityMode = Boolean(opts.identityOnly);

  return {
    name: 'oidc',
    async verify(authorization) {
      const verified = await verifyOidcPayload(bearerOf(authorization), opts, resolveKeys);
      if (!verified.ok) return verified;
      const { payload } = verified;
      if (identityMode) return toIdentityResult(payload);
      if (opts.requireEmailVerified && payload.email_verified !== true) {
        return { ok: false, reason: 'email not verified' };
      }
      const email = typeof payload.email === 'string' ? payload.email : undefined;
      const roles = asRoles(payload[claim], opts.roleMap);
      // No built-in admins: S11 grants decide; a caller may still pass adminEmails explicitly.
      const adminList = opts.adminEmails ?? [];
      if (email && adminList.some((e) => e.toLowerCase() === email.toLowerCase())) {
        if (!roles.includes('admin')) roles.push('admin');
      }
      return {
        ok: true,
        principal: {
          actor: `oidc:${email ?? payload.sub}`,
          roles,
          ...(payload.email_verified === true ? { emailVerified: true } : {}),
        },
      };
    },
  };
}

/** Try each provider in order; first success wins. */
export function anyAuth(providers: AuthProvider[]): AuthProvider {
  return {
    name: providers.map((p) => p.name).join('+'),
    async verify(authorization) {
      const reasons: string[] = [];
      for (const p of providers) {
        const r = await p.verify(authorization);
        if (r.ok) return r;
        reasons.push(`${p.name}: ${r.reason}`);
      }
      return { ok: false, reason: reasons.join('; ') || 'no auth provider' };
    },
  };
}

/** Explicit dev-only escape hatch. Never the default. */
export function insecureNoAuth(): AuthProvider {
  return {
    name: 'none',
    async verify() {
      return { ok: true, principal: { actor: 'anonymous', roles: ['admin'] } };
    },
  };
}

/** The retired env admin list (E2-S1). Named here only so a deployment that still sets it gets one log line. */
const RETIRED_ADMIN_LIST_ENV = ['FACTORY_ADMIN_EMAILS'] as const;

/**
 * Fails closed: with nothing configured this throws. Configure any of
 *  - FACTORY_TOKEN (admin bearer). S11: FACTORY_TOKENS and FACTORY_ADMIN_EMAILS grant nothing; grants decide. A set FACTORY_ADMIN_EMAILS is ignored with one log line.
 *  - FACTORY_OIDC_ISSUER + FACTORY_OIDC_AUDIENCE (+ FACTORY_OIDC_JWKS_URL, _ROLES_CLAIM, _ROLE_MAP)
 * FACTORY_AUTH=none is honored only together with FACTORY_INSECURE_NO_AUTH=1.
 */
export function authFromEnv(env: NodeJS.ProcessEnv = process.env, log: (line: string) => void = (line) => console.warn(line)): AuthProvider {
  // The retired role list is never used. An old deployment may still set it; say so once and carry on.
  if (RETIRED_ADMIN_LIST_ENV.some((name) => (env[name] ?? '').trim() !== '')) {
    log(`${RETIRED_ADMIN_LIST_ENV[0]} is no longer used and is ignored; admins come from stored role assignments. Remove it from the deployment.`);
  }
  if ((env.FACTORY_AUTH ?? '').toLowerCase() === 'none') {
    if (env.FACTORY_INSECURE_NO_AUTH !== '1') {
      throw new Error('FACTORY_AUTH=none requires FACTORY_INSECURE_NO_AUTH=1 (dev only)');
    }
    return insecureNoAuth();
  }
  const providers: AuthProvider[] = [];
  const tokens: NamedToken[] = [];
  if (env.FACTORY_TOKEN) tokens.push({ name: 'admin', token: env.FACTORY_TOKEN, roles: ['admin'] });
  if (tokens.length) providers.push(bearerAuth(tokens));
  if (env.FACTORY_OIDC_ISSUER || env.FACTORY_OIDC_AUDIENCE) {
    if (!env.FACTORY_OIDC_ISSUER || !env.FACTORY_OIDC_AUDIENCE) {
      throw new Error('OIDC needs both FACTORY_OIDC_ISSUER and FACTORY_OIDC_AUDIENCE');
    }
    providers.push(
      oidcAuth({
        issuer: env.FACTORY_OIDC_ISSUER,
        audience: env.FACTORY_OIDC_AUDIENCE,
        jwksUrl: env.FACTORY_OIDC_JWKS_URL || undefined,
        rolesClaim: env.FACTORY_OIDC_ROLES_CLAIM || undefined,
        roleMap: env.FACTORY_OIDC_ROLE_MAP ? (JSON.parse(env.FACTORY_OIDC_ROLE_MAP) as Record<string, Role>) : undefined,
        // #527 / R13: a correctly signed token is not enough; the IdP must attest email_verified.
        requireEmailVerified: true,
      }),
    );
  }
  if (!providers.length) {
    throw new Error('no auth configured: set FACTORY_TOKEN or FACTORY_OIDC_ISSUER+AUDIENCE');
  }
  return providers.length === 1 ? providers[0] : anyAuth(providers);
}

/** Audience of every run token, HS256 and ES256. */
export const RUN_TOKEN_AUDIENCE = 'agent-factory:run';
/** `typ` header of a run token. Access tokens (`at+jwt`) signed by the same AS key are not run tokens. */
export const RUN_TOKEN_TYP = 'factory-run+jwt';
/** Current run-token lifetime: six hours. */
export const RUN_TOKEN_TTL_SEC = 6 * 3600;
/** Issuer of an HS256 run token, and of an ES256 run token when no AS issuer is configured. */
export const RUN_TOKEN_ISSUER = 'agent-factory';

export type RunTokenAlg = 'HS256' | 'ES256';

/**
 * `FACTORY_RUN_TOKEN_ALG`. Unset and `HS256` keep today's shared-secret tokens.
 * `ES256` is the AS-signed path (#601). Leave it unset until #764 verifies those tokens at egress.
 */
export function runTokenAlgFromEnv(env: NodeJS.ProcessEnv = process.env): RunTokenAlg {
  const raw = (env.FACTORY_RUN_TOKEN_ALG ?? '').trim();
  if (raw === '' || raw === 'HS256') return 'HS256';
  if (raw === 'ES256') return 'ES256';
  throw new Error(`FACTORY_RUN_TOKEN_ALG must be HS256 or ES256 (got ${JSON.stringify(raw)})`);
}

export type RunTokensOptions = {
  /** Defaults to HS256. ES256 mints with the active AS key and verifies via its public JWKS. */
  alg?: RunTokenAlg;
  /** Required when `alg` is ES256. Verification uses only the public JWKS. */
  asKeys?: AsKeySet;
  /** ES256 `iss`. Defaults to `agent-factory`. */
  issuer?: string;
  /** Extra issuers accepted on ES256 verify (`FACTORY_AS_ISSUER_ALIASES`). */
  issuerAliases?: readonly string[];
  ttlSec?: number;
};

/**
 * Run tokens for this process. The flag defaults off, so a caller that passes no alg gets HS256
 * even when an AS key set is available. Egress keeps constructing `new RunTokens(secret)` until #764.
 */
export function runTokensFromEnv(env: NodeJS.ProcessEnv = process.env, asKeys?: AsKeySet): RunTokens {
  const alg = runTokenAlgFromEnv(env);
  const issuer = stripTrailingSlash(
    env.FACTORY_AS_ISSUER?.trim() || env.FACTORY_LOGIN_BASE_URL?.trim() || env.FACTORY_PUBLIC_BASE_URL?.trim() || RUN_TOKEN_ISSUER,
  );
  return new RunTokens(env.FACTORY_RUN_TOKEN_KEY, {
    alg,
    ...(alg === 'ES256' ? { asKeys } : {}),
    issuer,
    issuerAliases: parseIssuerAliases(env.FACTORY_AS_ISSUER_ALIASES),
  });
}

/**
 * Short-lived credential an agent run presents to the factory and its gatekeeper-egress.
 * Default: HS256 over FACTORY_RUN_TOKEN_KEY, shared by the control plane (mint) and gatekeeper-egress (verify).
 * `FACTORY_RUN_TOKEN_ALG=ES256`: mint with the active AS key and verify via the public JWKS (current and previous).
 * HS256 tokens stay accepted while that flag is on, until they expire. Signature and expiry only;
 * the holder must also confirm the run is still live.
 */
export class RunTokens {
  private readonly key: Uint8Array;
  readonly ephemeral: boolean;
  /** Signing algorithm for tokens this instance mints. Verification of HS256 stays available either way. */
  readonly alg: RunTokenAlg;
  private readonly ttlSec: number;
  private readonly asKeys?: AsKeySet;
  private readonly esIssuer: string;
  private readonly esIssuers: string[];

  constructor(secret: string | undefined, ttlOrOpts: number | RunTokensOptions = RUN_TOKEN_TTL_SEC) {
    const opts: RunTokensOptions = typeof ttlOrOpts === 'number' ? { ttlSec: ttlOrOpts } : ttlOrOpts;
    if (secret && secret.length < 32) throw new Error('FACTORY_RUN_TOKEN_KEY must be at least 32 characters');
    this.ephemeral = !secret;
    this.key = secret ? new TextEncoder().encode(secret) : randomBytes(32);
    this.alg = opts.alg ?? 'HS256';
    this.ttlSec = opts.ttlSec ?? RUN_TOKEN_TTL_SEC;
    if (!Number.isFinite(this.ttlSec) || this.ttlSec <= 0) throw new Error('run token lifetime must be a positive number of seconds');
    if (this.alg === 'ES256') {
      if (!opts.asKeys) throw new Error('FACTORY_RUN_TOKEN_ALG=ES256 requires the AS signing key set');
      this.asKeys = opts.asKeys;
    }
    this.esIssuer = stripTrailingSlash(opts.issuer?.trim() || RUN_TOKEN_ISSUER);
    this.esIssuers = [...new Set([this.esIssuer, ...(opts.issuerAliases ?? []).map((v) => stripTrailingSlash(v.trim()))].filter(Boolean))];
  }

  mint(run: { runId: string; agentId: string }): Promise<string> {
    if (this.alg === 'ES256') return this.mintEs256(run);
    return this.mintHs256(run);
  }

  async verify(token: string | undefined): Promise<{ runId: string; agentId: string } | null> {
    if (!token) return null;
    const alg = headerAlg(token);
    if (alg === 'ES256') {
      if (this.alg !== 'ES256') return null;
      return this.verifyEs256(token);
    }
    if (alg !== undefined && alg !== 'HS256') return null;
    return this.verifyHs256(token);
  }

  private mintHs256(run: { runId: string; agentId: string }): Promise<string> {
    return new SignJWT({ run: run.runId })
      .setProtectedHeader({ alg: 'HS256', typ: RUN_TOKEN_TYP })
      .setSubject(run.agentId)
      .setIssuer(RUN_TOKEN_ISSUER)
      .setAudience(RUN_TOKEN_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(`${this.ttlSec}s`)
      .sign(this.key);
  }

  private async verifyHs256(token: string): Promise<{ runId: string; agentId: string } | null> {
    try {
      const { payload } = await jwtVerify(token, this.key, {
        issuer: RUN_TOKEN_ISSUER,
        audience: RUN_TOKEN_AUDIENCE,
        algorithms: ['HS256'],
        typ: RUN_TOKEN_TYP,
      });
      if (typeof payload.run !== 'string' || typeof payload.sub !== 'string') return null;
      return { runId: payload.run, agentId: payload.sub };
    } catch {
      return null;
    }
  }

  private mintEs256(run: { runId: string; agentId: string }): Promise<string> {
    const keys = this.asKeys;
    if (!keys) throw new Error('FACTORY_RUN_TOKEN_ALG=ES256 requires the AS signing key set');
    return new SignJWT({ agent: run.agentId })
      .setProtectedHeader({ alg: 'ES256', kid: keys.current.kid, typ: RUN_TOKEN_TYP })
      .setSubject(run.runId)
      .setIssuer(this.esIssuer)
      .setAudience(RUN_TOKEN_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(`${this.ttlSec}s`)
      .sign(keys.current.privateKey);
  }

  /** Public JWKS only. A rotated-out key still in the set verifies; an unknown `kid` does not. */
  private async verifyEs256(token: string): Promise<{ runId: string; agentId: string } | null> {
    const keys = this.asKeys;
    if (!keys) return null;
    let header: ReturnType<typeof decodeProtectedHeader>;
    try {
      header = decodeProtectedHeader(token);
    } catch {
      return null;
    }
    if (header.alg !== 'ES256' || header.typ !== RUN_TOKEN_TYP || typeof header.kid !== 'string' || !header.kid) return null;
    const jwks = publicJwksOf(keys);
    if (!jwks.keys.some((key) => key.kid === header.kid)) return null;
    try {
      const { payload } = await jwtVerify(token, createLocalJWKSet({ keys: jwks.keys }), {
        issuer: this.esIssuers,
        audience: RUN_TOKEN_AUDIENCE,
        algorithms: ['ES256'],
        typ: RUN_TOKEN_TYP,
      });
      if (typeof payload.sub !== 'string' || !payload.sub) return null;
      if (typeof payload.agent !== 'string' || !payload.agent) return null;
      return { runId: payload.sub, agentId: payload.agent };
    } catch {
      return null;
    }
  }
}

function headerAlg(token: string): string | undefined {
  try {
    const alg = decodeProtectedHeader(token).alg;
    return typeof alg === 'string' ? alg : undefined;
  } catch {
    return undefined;
  }
}
