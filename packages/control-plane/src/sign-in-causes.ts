/**
 * E3-S1 (#1121): why a test sign-in failed, in five causes the admin can act on. The type is exported so readiness rows
 * (E5-S4) can reuse it. Nothing here ever carries a token, an authorization code or a secret: a cause is one of five
 * fixed codes, the only free value is a validated host name, and every sentence is built from fixed text.
 */

export const SIGN_IN_CAUSES = ['provider_host_refused', 'consent_needed', 'token_exchange_failed', 'email_unverified', 'email_outside_allowed_domains'] as const;
export type SignInCause = (typeof SIGN_IN_CAUSES)[number];

export type SignInFailure = { cause: SignInCause; /** Only for provider_host_refused: the host the gatekeeper-egress refused. */ host?: string; message: string };

const HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[0-9]{1,5})?$/i;

/** A host name safe to show and store, or undefined. Anything else (a URL, a token-looking blob, spaces) is dropped. */
export function safeHost(h: unknown): string | undefined {
  return typeof h === 'string' && HOST.test(h) ? h.toLowerCase() : undefined;
}

/** The plain sentence for a cause; the host is named for provider_host_refused. */
export function causeSentence(cause: SignInCause, host?: string): string {
  switch (cause) {
    case 'provider_host_refused':
      return host
        ? `The gatekeeper-egress refused to reach the sign-in provider at ${host}. Add that host to the allowed hosts, then test again.`
        : "The gatekeeper-egress refused to reach the sign-in provider. Add the provider's host to the allowed hosts, then test again.";
    case 'consent_needed':
      return 'The provider needs consent before it will sign anyone in. A directory admin must grant consent for this app, then test again.';
    case 'token_exchange_failed':
      return 'The provider would not exchange the sign-in for a token. Check the client ID, the client secret and the redirect address, then test again.';
    case 'email_unverified':
      return 'The provider did not confirm that your email address is verified, so it cannot be used to sign in.';
    case 'email_outside_allowed_domains':
      return "Your email address is outside this provider's allowed domains. Sign in with an address from an allowed domain, or change the allowed domains.";
  }
}

export function failure(cause: SignInCause, host?: string): SignInFailure {
  const h = cause === 'provider_host_refused' ? safeHost(host) : undefined;
  return { cause, ...(h ? { host: h } : {}), message: causeSentence(cause, h) };
}

const CONSENT_ERRORS = new Set(['consent_required', 'interaction_required']);

/** Whether an OAuth error code or description means the directory has not granted consent (Entra AADSTS65001 and kin). */
export function needsConsent(error: unknown, description?: unknown): boolean {
  if (typeof error === 'string' && CONSENT_ERRORS.has(error)) return true;
  return typeof description === 'string' && /AADSTS(65001|90094|65004)|consent/i.test(description);
}

/**
 * The cause of a failed provider response (discovery, token or userinfo), read from its status and parsed JSON body.
 * Only the error fields are looked at; the body is never copied into the result. A response that is fine returns
 * undefined, and so does a failure that is none of the first three causes at the discovery stage (`stage: 'discovery'`).
 */
export function classifyProviderResponse(status: number, body: unknown, stage: 'discovery' | 'token' | 'userinfo' = 'token'): SignInFailure | undefined {
  const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  if (b.error === 'host_not_allowed' || b.error === 'egress_denied') return failure('provider_host_refused', safeHost(b.host));
  if (status >= 200 && status < 300) return undefined;
  if (needsConsent(b.error, b.error_description)) return failure('consent_needed');
  return stage === 'token' ? failure('token_exchange_failed') : undefined;
}

/** The cause of an OAuth callback that came back with `?error=` instead of a code. */
export function classifyCallbackError(error: string, description?: string): SignInFailure {
  return needsConsent(error, description) ? failure('consent_needed') : failure('token_exchange_failed');
}

/** Thrown inside endpoint discovery so a refusal is not mistaken for an unreachable provider. */
export class SignInFailureError extends Error {
  constructor(readonly failure: SignInFailure) {
    super(failure.cause);
  }
}
