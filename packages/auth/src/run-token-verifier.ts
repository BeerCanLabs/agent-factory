/**
 * §6.12 A2, §6.3.2 S1 (GAP-524): run tokens checked with the public key alone.
 *
 * The control plane signs a run token with its private key (ES256) and publishes the public half at `/jwks`. A holder
 * of this class can tell whose token it is and can never make one. It accepts that one kind only: from the switch to
 * ES256 on, a token of the older kind is refused, and a run that still holds one ends.
 */
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify, type JSONWebKeySet } from 'jose';

/** Audience of every run token, HS256 and ES256. */
export const RUN_TOKEN_AUDIENCE = 'agent-factory:run';
/** `typ` header of a run token. Access tokens (`at+jwt`) signed by the same AS key are not run tokens. */
export const RUN_TOKEN_TYP = 'factory-run+jwt';
/** Issuer of an HS256 run token, and of an ES256 run token when no AS issuer is configured. */
export const RUN_TOKEN_ISSUER = 'agent-factory';

export type RunTokenClaims = { runId: string; agentId: string };

/** The signing algorithm and key id a token names, before anything about it is trusted. */
export function runTokenHeader(token: string): { alg?: string; kid?: string } {
  try {
    const { alg, kid, typ } = decodeProtectedHeader(token);
    return typ === RUN_TOKEN_TYP ? { ...(typeof alg === 'string' ? { alg } : {}), ...(typeof kid === 'string' && kid ? { kid } : {}) } : {};
  } catch {
    return {};
  }
}

export async function verifyPublicRunToken(token: string, jwks: JSONWebKeySet, issuers?: string[]): Promise<RunTokenClaims | null> {
  const { alg, kid } = runTokenHeader(token);
  if (alg !== 'ES256' || !kid || !jwks.keys.some((key) => key.kid === kid)) return null;
  try {
    const { payload } = await jwtVerify(token, createLocalJWKSet(jwks), {
      ...(issuers ? { issuer: issuers } : {}),
      audience: RUN_TOKEN_AUDIENCE,
      algorithms: ['ES256'],
      typ: RUN_TOKEN_TYP,
    });
    if (typeof payload.sub !== 'string' || !payload.sub || typeof payload.agent !== 'string' || !payload.agent) return null;
    return { runId: payload.sub, agentId: payload.agent };
  } catch {
    return null;
  }
}

export async function verifySharedRunToken(token: string, key: Uint8Array): Promise<RunTokenClaims | null> {
  try {
    const { payload } = await jwtVerify(token, key, { issuer: RUN_TOKEN_ISSUER, audience: RUN_TOKEN_AUDIENCE, algorithms: ['HS256'], typ: RUN_TOKEN_TYP });
    if (typeof payload.run !== 'string' || typeof payload.sub !== 'string') return null;
    return { runId: payload.run, agentId: payload.sub };
  } catch {
    return null;
  }
}

export type PublicRunTokenOptions = {
  /** Reads the control plane's published key set. */
  fetchJwks: () => Promise<JSONWebKeySet>;
  /**
   * Accepted `iss` values. Not needed when the key set comes from the factory's own control plane over its private
   * address: only that control plane can have signed for those keys.
   */
  issuers?: string[];
  now?: () => number;
};

/** How long a key set is used before it is read again. */
export const JWKS_FRESH_MS = 5 * 60_000;
/** A token naming an unknown key reads the set again (a new key), at most this often. */
export const JWKS_RETRY_MS = 5_000;

export class PublicRunTokenVerifier {
  private keys?: { set: JSONWebKeySet; at: number };
  private triedAt = Number.NEGATIVE_INFINITY;
  private flight?: Promise<void>;
  private readonly now: () => number;

  constructor(private readonly opts: PublicRunTokenOptions) {
    this.now = opts.now ?? Date.now;
  }

  async verify(token: string | undefined): Promise<RunTokenClaims | null> {
    if (!token) return null;
    const { alg, kid } = runTokenHeader(token);
    if (alg !== 'ES256' || !kid) return null;
    const known = () => Boolean(this.keys?.set.keys.some((k) => k.kid === kid));
    if (!known() || this.now() - this.keys!.at > JWKS_FRESH_MS) await this.refresh();
    return this.keys ? verifyPublicRunToken(token, this.keys.set, this.opts.issuers) : null;
  }

  /** One read at a time. A failed read keeps the last good set, so a control-plane restart cuts nobody off. */
  private refresh(): Promise<void> {
    if (this.flight) return this.flight;
    if (this.now() - this.triedAt < JWKS_RETRY_MS) return Promise.resolve();
    this.triedAt = this.now();
    this.flight = this.opts
      .fetchJwks()
      .then((set) => {
        if (!Array.isArray(set?.keys)) throw new Error('not a key set');
        this.keys = { set, at: this.now() };
      })
      .catch((err: unknown) => console.error(`[run-tokens] could not read the factory's public keys: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => {
        this.flight = undefined;
      });
    return this.flight;
  }
}

/** The public-key verifier, reading the key set from the control plane's private address. */
export function publicRunTokenVerifier(controlPlaneUrl: string, fetchFn: typeof fetch = fetch): PublicRunTokenVerifier {
  const url = new URL('/jwks', controlPlaneUrl);
  return new PublicRunTokenVerifier({
    fetchJwks: async () => {
      const res = await fetchFn(url, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(5_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as JSONWebKeySet;
    },
  });
}
