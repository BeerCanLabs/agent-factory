/**
 * §6.20 AS6 (GAP-540): the factory's word for which agent is calling an add-on.
 *
 * The control plane signs one for each call with its sign-in key; the public half is at `/jwks`. The same key can sign
 * run tokens and people's access tokens, so a good signature alone says nothing: `typ` and `aud` are both checked, and
 * either one alone is enough to refuse a token of another kind.
 */
import { randomUUID } from 'node:crypto';
import { SignJWT, createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose';
import type { AsKeySet } from './as-keys.js';

/** `typ` header of an assertion. No other token of the factory carries it. */
export const ADDON_ASSERTION_TYP = 'factory-addon-agent+jwt';
export const ADDON_ASSERTION_TTL_SEC = 60;
/** The one header an add-on reads it from. */
export const ADDON_ASSERTION_HEADER = 'x-factory-agent-assertion';
/** `iss` when the factory has no public address. */
export const ADDON_ASSERTION_FALLBACK_ISSUER = 'agent-factory';

export function addonAudience(addon: string): string {
  return `addon:${addon}`;
}

/** `iss`: the public address an add-on is given as `FACTORY_PUBLIC_URL`, without a trailing slash. */
export function addonAssertionIssuer(publicUrl: string | undefined): string {
  return publicUrl?.replace(/\/+$/, '') || ADDON_ASSERTION_FALLBACK_ISSUER;
}

export type AddonAssertionSubject = { agentId: string; runId: string; addon: string; issuer: string };

export async function mintAddonAssertion(keys: AsKeySet, s: AddonAssertionSubject, now: () => number = Date.now): Promise<{ assertion: string; jti: string }> {
  const iat = Math.floor(now() / 1000);
  const jti = randomUUID();
  const assertion = await new SignJWT({ run_id: s.runId })
    .setProtectedHeader({ alg: 'ES256', kid: keys.current.kid, typ: ADDON_ASSERTION_TYP })
    .setSubject(s.agentId)
    .setIssuer(s.issuer)
    .setAudience(addonAudience(s.addon))
    .setJti(jti)
    .setIssuedAt(iat)
    .setExpirationTime(iat + ADDON_ASSERTION_TTL_SEC)
    .sign(keys.current.privateKey);
  return { assertion, jti };
}

/** What an add-on must do with one (docs/design/addon-services.md). Used by the factory's own tests of the contract. */
export async function verifyAddonAssertion(token: string, jwks: JSONWebKeySet, expect: { addon: string; issuer: string; now?: () => number }): Promise<{ agentId: string; runId: string; jti: string } | null> {
  try {
    const { payload } = await jwtVerify(token, createLocalJWKSet(jwks), {
      issuer: expect.issuer,
      audience: addonAudience(expect.addon),
      typ: ADDON_ASSERTION_TYP,
      algorithms: ['ES256'],
      maxTokenAge: ADDON_ASSERTION_TTL_SEC,
      clockTolerance: 5,
      requiredClaims: ['sub', 'run_id', 'jti', 'iat', 'exp'],
      ...(expect.now ? { currentDate: new Date(expect.now()) } : {}),
    });
    if (typeof payload.sub !== 'string' || typeof payload.run_id !== 'string' || typeof payload.jti !== 'string' || typeof payload.aud !== 'string') return null;
    return { agentId: payload.sub, runId: payload.run_id, jti: payload.jti };
  } catch {
    return null;
  }
}
