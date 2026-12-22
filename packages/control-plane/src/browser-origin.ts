/**
 * Hosts a person's browser may hold a factory session on.
 *
 * `factory_session` and `factory_oauth_state` are host-only (no Domain attribute).
 * A session created while browsing the console is not sent to the API host or the auth host.
 * A link a person opens has to use a host that will receive that cookie.
 * The provider's consent callback is separate: signed state authorizes it, not the session cookie,
 * and it stays on the public base registered with the provider.
 */
import type http from 'node:http';

export type BrowserOrigins = {
  consoleBaseUrl?: string;
  loginBaseUrl?: string;
  publicBaseUrl?: string;
  loginAllowedOrigins?: readonly string[];
};

const HOST = /^[a-z0-9.-]+(:[0-9]+)?$/;

export function httpsOrigin(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const origin = new URL(raw).origin;
    return origin.startsWith('https://') ? origin : undefined;
  } catch {
    return undefined;
  }
}

/** The browser's public host, from x-forwarded-host or Host. This does not check an allow-list. */
export function requestHttpsOrigin(req: http.IncomingMessage): string | undefined {
  const fwd = String(req.headers['x-forwarded-host'] ?? '').split(',')[0]!.trim().toLowerCase();
  const host = (fwd || String(req.headers.host ?? '').split(',')[0]!.trim()).toLowerCase();
  if (!host || !HOST.test(host)) return undefined;
  return httpsOrigin(`https://${host}`);
}

/**
 * Where a person's host-only session cookie lives when they use the console.
 * The console origin, else the login base, else the single public host.
 */
export function browserSessionOrigin(state: BrowserOrigins): string | undefined {
  for (const raw of [state.consoleBaseUrl, state.loginBaseUrl, state.publicBaseUrl]) {
    const origin = httpsOrigin(raw);
    if (origin) return origin;
  }
  return undefined;
}

/** Origins this factory serves. An unknown forwarded host is not one of them. */
export function knownFactoryOrigins(state: BrowserOrigins): Set<string> {
  const allowed = new Set<string>();
  for (const raw of [state.consoleBaseUrl, state.loginBaseUrl, state.publicBaseUrl, ...(state.loginAllowedOrigins ?? [])]) {
    const origin = httpsOrigin(raw);
    if (origin) allowed.add(origin);
  }
  return allowed;
}
