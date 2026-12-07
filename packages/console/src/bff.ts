// First-party console BFF (#597, front-door §5.3). The browser holds an opaque cookie.
// Access and refresh tokens stay in this process. No factory service credential is read here.
import { createHash, randomBytes } from 'node:crypto';
import type http from 'node:http';

export const BFF_COOKIE = 'factory_bff';
export const BFF_PKCE_COOKIE = 'factory_bff_pkce';
export const CONSOLE_CLIENT_ID = 'factory-console';
export const ACCESS_REFRESH_SKEW_MS = 60_000;
export const CONSOLE_OAUTH_SCOPE = [
  'openid',
  'profile',
  'email',
  'api',
  'mcp',
  'agents:read',
  'agents:converse',
  'agents:manage',
  'skills:manage',
  'grants:manage',
  'keys:manage',
  'admin',
  'offline_access',
].join(' ');

const SESSION_MAX_AGE = 7 * 24 * 60 * 60;
const PKCE_MAX_AGE = 10 * 60;
/** Upper bound on live BFF sessions held in this process; the oldest is dropped (that caller signs in again). */
export const BFF_MAX_SESSIONS = 10_000;

export function consoleBearerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.FACTORY_CONSOLE_BEARER === '1';
}

function b64url(bytes: Buffer): string {
  return bytes.toString('base64url');
}

export function pkcePair(): { verifier: string; challenge: string; state: string } {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const state = b64url(randomBytes(16));
  return { verifier, challenge, state };
}

export function newOpaqueId(): string {
  return b64url(randomBytes(16));
}

export function readCookie(header: string | string[] | undefined, name: string): string | undefined {
  const raw = Array.isArray(header) ? header.join('; ') : header;
  if (!raw) return undefined;
  for (const part of raw.split(';')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    const key = eq === -1 ? trimmed : trimmed.slice(0, eq);
    if (key === name) return eq === -1 ? '' : trimmed.slice(eq + 1);
  }
  return undefined;
}

/** Drop one cookie name. Other cookies stay, in order. */
export function stripCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  const kept = header
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part !== name && !part.startsWith(`${name}=`));
  return kept.length > 0 ? kept.join('; ') : undefined;
}

export function shouldRefreshAccess(expiresAtMs: number, now: number, skewMs = ACCESS_REFRESH_SKEW_MS): boolean {
  return now >= expiresAtMs - skewMs;
}

export function bffSessionCookie(id: string): string {
  return `${BFF_COOKIE}=${id}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_AGE}`;
}

export function clearBffCookie(): string {
  return `${BFF_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

export function pkceCookie(state: string): string {
  return `${BFF_PKCE_COOKIE}=${state}; HttpOnly; Secure; SameSite=Lax; Path=/oauth/callback; Max-Age=${PKCE_MAX_AGE}`;
}

export function clearPkceCookie(): string {
  return `${BFF_PKCE_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/oauth/callback; Max-Age=0`;
}

/** Same-origin path only. OAuth endpoints are not return targets. */
export function safeReturnPath(raw: string | undefined): string {
  if (!raw) return '/';
  const path = raw.split('#')[0] ?? '';
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || path.includes('://')) return '/';
  if (path.startsWith('/oauth') || path.startsWith('/authorize') || path.startsWith('/token') || path.startsWith('/revoke')) return '/';
  return path;
}

export function wantsDocument(method: string | undefined, pathname: string, _accept?: string): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (pathname.startsWith('/api/') || pathname.startsWith('/mcp') || pathname.startsWith('/.well-known')) return false;
  if (pathname === '/jwks' || pathname === '/token' || pathname === '/revoke' || pathname === '/register' || pathname === '/authorize') return false;
  if (pathname === '/login' || pathname.startsWith('/login/')) return false;
  if (pathname === '/garrison' || pathname.startsWith('/garrison/')) return false;
  if (pathname === '/oauth/callback' || pathname === '/oauth/start') return false;
  if (/\.[A-Za-z0-9]+$/.test(pathname)) return false;
  return true;
}

export function authorizePath(input: { redirectUri: string; challenge: string; state: string; issuer: string }): string {
  const query = new URLSearchParams({
    client_id: CONSOLE_CLIENT_ID,
    redirect_uri: input.redirectUri,
    response_type: 'code',
    code_challenge: input.challenge,
    code_challenge_method: 'S256',
    state: input.state,
    scope: CONSOLE_OAUTH_SCOPE,
  });
  const issuer = input.issuer.replace(/\/$/, '');
  query.append('resource', `${issuer}/api`);
  query.append('resource', `${issuer}/mcp`);
  return `/authorize?${query.toString()}`;
}

export function authorizationCodeFields(input: { code: string; verifier: string; redirectUri: string }): Record<string, string> {
  return {
    grant_type: 'authorization_code',
    code: input.code,
    client_id: CONSOLE_CLIENT_ID,
    redirect_uri: input.redirectUri,
    code_verifier: input.verifier,
  };
}

export function refreshFields(refreshToken: string): Record<string, string> {
  return { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CONSOLE_CLIENT_ID };
}

export function revokeFields(refreshToken: string): Record<string, string> {
  return { token: refreshToken, token_type_hint: 'refresh_token', client_id: CONSOLE_CLIENT_ID };
}

export type TokenSuccess = { ok: true; accessToken: string; refreshToken: string; expiresIn: number };
export type TokenFailure = { ok: false; error: 'invalid_grant' | 'error' };

export function readTokenResult(status: number, body: unknown): TokenSuccess | TokenFailure {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  if (
    status === 200 &&
    typeof record.access_token === 'string' &&
    record.access_token.length > 0 &&
    typeof record.refresh_token === 'string' &&
    record.refresh_token.length > 0 &&
    typeof record.expires_in === 'number' &&
    Number.isFinite(record.expires_in)
  ) {
    return { ok: true, accessToken: record.access_token, refreshToken: record.refresh_token, expiresIn: record.expires_in };
  }
  if (record.error === 'invalid_grant') return { ok: false, error: 'invalid_grant' };
  return { ok: false, error: 'error' };
}

/** Attach the access token the authorization server issued to this caller. Not a factory credential. */
export function attachCallerAccessToken(headers: http.OutgoingHttpHeaders, accessToken: string): void {
  headers.authorization = `Bearer ${accessToken}`;
}

export function omitSessionCookie(headers: http.OutgoingHttpHeaders): void {
  const raw = headers.cookie;
  const value = Array.isArray(raw) ? raw.join('; ') : typeof raw === 'string' ? raw : undefined;
  const next = stripCookie(value, 'factory_session');
  if (next) headers.cookie = next;
  else delete headers.cookie;
}

type Pending = { verifier: string; returnPath: string; expiresAt: number };
type Session = {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: number;
  flight?: Promise<'ready' | 'invalid_grant' | 'error'>;
};

export type RefreshExchange = (refreshToken: string) => Promise<TokenSuccess | TokenFailure>;

/**
 * Process-local map from the opaque BFF cookie to this caller's tokens.
 * A second console task does not see these sessions; the flag stays off until an operator turns it on.
 */
export class BffSessions {
  private pending = new Map<string, Pending>();
  private sessions = new Map<string, Session>();

  savePending(state: string, pending: Pending): void {
    const now = pending.expiresAt - PKCE_MAX_AGE * 1000;
    for (const [key, row] of this.pending) {
      if (row.expiresAt <= now) this.pending.delete(key);
    }
    if (this.pending.size > 1000) {
      const oldest = this.pending.keys().next().value;
      if (oldest) this.pending.delete(oldest);
    }
    this.pending.set(state, pending);
  }

  takePending(state: string, now: number): Pending | undefined {
    const row = this.pending.get(state);
    this.pending.delete(state);
    if (!row || row.expiresAt <= now) return undefined;
    return row;
  }

  save(grant: { accessToken: string; refreshToken: string; expiresIn: number }, now: number): string {
    const id = newOpaqueId();
    while (this.sessions.size >= BFF_MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
    this.sessions.set(id, {
      accessToken: grant.accessToken,
      refreshToken: grant.refreshToken,
      accessExpiresAt: now + grant.expiresIn * 1000,
    });
    return id;
  }

  accessToken(id: string): string | undefined {
    return this.sessions.get(id)?.accessToken;
  }

  /** Remove the session and return its refresh token for /revoke. */
  takeRefresh(id: string): string | undefined {
    const row = this.sessions.get(id);
    this.sessions.delete(id);
    return row?.refreshToken;
  }

  /**
   * Refresh once when the access token is within 60s of expiry.
   * Concurrent callers share that one refresh. invalid_grant drops the session and is not retried.
   */
  refreshIfDue(id: string, now: number, exchange: RefreshExchange): Promise<'ready' | 'invalid_grant' | 'missing' | 'error'> {
    const session = this.sessions.get(id);
    if (!session) return Promise.resolve('missing');
    if (session.flight) return session.flight;
    if (!shouldRefreshAccess(session.accessExpiresAt, now)) return Promise.resolve('ready');
    const flight = this.runRefresh(session, now, exchange).finally(() => {
      if (session.flight === flight) session.flight = undefined;
    });
    session.flight = flight;
    return flight;
  }

  private async runRefresh(session: Session, now: number, exchange: RefreshExchange): Promise<'ready' | 'invalid_grant' | 'error'> {
    const result = await exchange(session.refreshToken);
    if (result.ok) {
      session.accessToken = result.accessToken;
      session.refreshToken = result.refreshToken;
      session.accessExpiresAt = now + result.expiresIn * 1000;
      return 'ready';
    }
    if (result.error === 'invalid_grant') {
      for (const [id, row] of this.sessions) {
        if (row === session) this.sessions.delete(id);
      }
      return 'invalid_grant';
    }
    return 'error';
  }
}
