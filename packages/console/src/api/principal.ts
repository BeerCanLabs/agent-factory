/**
 * One spelling of a person for the console: `user:<email>`. The factory stores `user:<email>` as the canonical principal
 * (#350) and still resolves the legacy `cloudflare:<email>` and `oidc:<email>` records, so the console shows every one of
 * them as `user:<email>` and never asks a person to type a provider prefix. Display and input only: nothing here changes
 * how the factory stores or resolves a principal.
 */

/** Prefixes that legacy records used for a person, all of which resolve to the same `user:` principal. */
const LEGACY_PERSON_PREFIXES = ['cloudflare', 'oidc'] as const;

const looksLikeEmail = (s: string): boolean => /^[^\s@:]+@[^\s@:]+$/.test(s);

/**
 * Canonical form of a principal actor, for display and for what the console sends.
 * - `user:<id>`, bare `<email>`, `cloudflare:<email>` and `oidc:<email>` become `user:<email>` (lower case).
 * - `cloudflare:<id>` that is not an email also becomes `user:<id>` (a Cloudflare principal is always a person).
 * - Anything else (`group:`, `domain:`, `token:`, `service:`, `oidc:<opaque subject>`, ...) is returned trimmed and lower case.
 */
export function canonicalPrincipal(raw: string | undefined | null): string {
  const s = (raw ?? '').trim().toLowerCase();
  if (!s) return '';
  if (looksLikeEmail(s)) return `user:${s}`;
  const i = s.indexOf(':');
  if (i < 0) return s;
  const prefix = s.slice(0, i);
  const rest = s.slice(i + 1);
  if (!rest) return s;
  if (prefix === 'user') return s;
  if (prefix === 'cloudflare') return `user:${rest}`;
  if (prefix === 'oidc' && looksLikeEmail(rest)) return `user:${rest}`;
  return s;
}

/** How a stored principal is shown on screen. */
export const displayPrincipal = (stored: string | undefined | null): string => canonicalPrincipal(stored);

/** What a typed principal becomes in the request. */
export const normalizePrincipalInput = (typed: string): string => canonicalPrincipal(typed);

/** True when the two spellings name the same principal (a legacy record and its canonical form). */
export const samePrincipal = (a: string | undefined | null, b: string | undefined | null): boolean => {
  const x = canonicalPrincipal(a);
  return x !== '' && x === canonicalPrincipal(b);
};

/** Whether a prefix is a legacy person prefix (for tests and callers that need to tell). */
export const isLegacyPersonPrefix = (p: string): boolean => (LEGACY_PERSON_PREFIXES as readonly string[]).includes(p.toLowerCase());

/** Placeholder and help text for every principal input; they never name a provider prefix. */
export const PRINCIPAL_PLACEHOLDER = 'user:alice@example.com';
export const PRINCIPAL_HELP = 'Format: user:email@example.com (or just the e-mail), group:name, domain:name or token:name (max 256 characters).';
