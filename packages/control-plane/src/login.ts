// plans/factory-auth.md S12 (R13, R14, R18, D18, D19, D22), #362
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { bindSecrets } from '@beercanlabs/factory-secrets-bind';
import { PendingTable, clientAddress, type AuthResult } from '@beercanlabs/factory-auth';
import { MemoryDocBackend, isDamagedDocument, publicKeyView, snapshotSha256, type VersionedDocBackend } from '@beercanlabs/factory-bouncer';
import { json, readJson, resolveVerifiedPrincipal, type FactoryState } from './app.js';
import type { IdpKind, IdpProvider } from './idp-config.js';
import { applyGroupRoles, groupsFromClaim } from './idp-group-mappings.js';
import { isSnapshotConflict } from './revocation-set.js';
import { holdsAnyRole, recordSignedInPerson } from './role-assignments.js';
import { linkWebuiAtSignIn } from './identity-links.js';
import { finishSetupTest, recordSetupTestFailure, setupPendingProvider, takeSetupTest, type SetupTestMode } from './setup-flow.js';
import { META_SCOPE, OIDC_SCOPE } from './provider-requirements.js';
import { classifyCallbackError, classifyProviderResponse, failure, SignInFailureError, type SignInFailure } from './sign-in-causes.js';
import { httpsOrigin } from './browser-origin.js';
import { signInPage } from './sign-in-style.js';
import { failOrJson, TRY_AGAIN, wantsHtml } from './sign-in-failure.js';

export const SESSION_COOKIE = 'factory_session';
/** Binds an OAuth state to the browser that started it, so nobody can sign a victim in as themselves (login CSRF). */
const STATE_COOKIE = 'factory_oauth_state';
/** D-4: a session ends after this long with no use. */
export const SESSION_IDLE_MS = 12 * 60 * 60 * 1000;
/** D-4: a session ends this long after it was created, even if it is still in use. */
export const SESSION_ABSOLUTE_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * An idle slide is written at least this often. A crash can only make the recorded idle shorter, so the session
 * ends early by at most this much. It never extends the 12 h idle window.
 */
const SESSION_TOUCH_COALESCE_MS = 60 * 1000;
const STATE_TTL_MS = 10 * 60 * 1000;
const LABELS: Record<IdpKind, string> = { google: 'Google', meta: 'Meta', cloudflare: 'Cloudflare', entra: 'Microsoft', oidc: 'Single sign-on' };

/** What a caller may see. The cookie secret and its hash never leave the store. */
export type Session = {
  sid: string;
  email: string;
  idp: IdpKind;
  createdAt: number;
  lastSeenAt: number;
  absoluteExpiresAt: number;
  revokedAt?: number;
};
type StoredSession = Session & { idHash: string };
export type SessionsDoc = { sessions: StoredSession[] };
type Pending = { idp: IdpKind | 'cli'; verifier: string; expiresAt: number; cli?: CliLogin; owner?: string; oauthReq?: string; setupTest?: { returnOrigin: string; mode: SetupTestMode } };
/** S13: a CLI sign-in in flight: the loopback port, the CLI's own state, and its PKCE challenge for the key exchange. */
export type CliLogin = { port: number; state: string; challenge: string };
const CLI_CODE_TTL_MS = 2 * 60 * 1000;
type Endpoints = { authorize: string; token: string; userinfo: string; scope: string; issuer?: string };
const ENTRA_AUTHORITY = 'https://login.microsoftonline.com';

const sha256 = (s: string) => createHash('sha256').update(s).digest();
const b64url = (b: Buffer) => b.toString('base64url');
const earliest = (a?: number, b?: number): number | undefined => (a === undefined ? b : b === undefined ? a : Math.min(a, b));

/**
 * Server-backed sessions (D-4, #564). The cookie holds a random id; the store holds only its SHA-256 plus a public
 * `sid` for listing and revocation, so a leaked store names no live cookie. Idle is 12 h, absolute life is 7 days.
 * With a document backend the record survives a restart and is visible to other tasks after `reload`. Each request
 * re-resolves the email to the principal, so grants stay live (D2).
 */
export class SessionStore {
  private readonly sessions = new Map<string, StoredSession>();
  private readonly pending: PendingTable<Pending>;
  private readonly dirty = new Set<string>();
  private docVersion = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private reloadFlight?: Promise<void>;
  private flushTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly backend?: VersionedDocBackend<SessionsDoc>,
  ) {
    this.pending = new PendingTable<Pending>(undefined, undefined, now);
  }

  static async open(
    backend: VersionedDocBackend<SessionsDoc> = new MemoryDocBackend<SessionsDoc>(),
    opts?: { now?: () => number },
  ): Promise<SessionStore> {
    const store = new SessionStore(opts?.now ?? Date.now, backend);
    // R2: damaged beyond its previous copy, it starts with nobody signed in, and signing in is refused until it is repaired.
    await store.reload().catch((err) => {
      if (!isDamagedDocument(err)) throw err;
      console.error(`[state] sessions cannot be read (${(err as Error).message}); nobody is signed in and no one can sign in until it is repaired`);
    });
    return store;
  }

  create(email: string, idp: IdpKind): string {
    const id = b64url(randomBytes(32));
    const now = this.now();
    const idHash = b64url(sha256(id));
    this.sessions.set(idHash, {
      sid: `sess_${randomBytes(16).toString('hex')}`,
      idHash,
      email: email.trim().toLowerCase(),
      idp,
      createdAt: now,
      lastSeenAt: now,
      absoluteExpiresAt: now + SESSION_ABSOLUTE_MS,
    });
    this.dirty.add(idHash);
    return id;
  }

  get(id: string | undefined): Session | undefined {
    if (!id) return undefined;
    const key = b64url(sha256(id));
    const s = this.sessions.get(key);
    if (!s) return undefined;
    const now = this.now();
    if (!this.isLive(s, now)) {
      if (!s.revokedAt) {
        s.revokedAt = now;
        this.dirty.add(key);
        this.scheduleFlush();
      }
      return undefined;
    }
    if (now > s.lastSeenAt) {
      s.lastSeenAt = now;
      this.dirty.add(key);
      this.scheduleFlush();
    }
    return this.view(s);
  }

  /** Live sessions for these emails, newest activity first. No cookie secret, no hash. */
  listForEmails(emails: readonly string[]): Session[] {
    const set = new Set(emails.map((e) => e.trim().toLowerCase()));
    const now = this.now();
    return [...this.sessions.values()]
      .filter((s) => set.has(s.email) && this.isLive(s, now))
      .map((s) => this.view(s))
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  /** End one session by its public id. Returns the record when it existed. */
  revokeBySid(sid: string): Session | undefined {
    for (const s of this.sessions.values()) {
      if (s.sid !== sid) continue;
      if (!s.revokedAt) {
        s.revokedAt = this.now();
        this.dirty.add(s.idHash);
      }
      return this.view(s);
    }
    return undefined;
  }

  /** #436: end every live session of these (verified) emails. */
  destroyForEmails(emails: readonly string[]): { ended: number; sids: string[] } {
    const set = new Set(emails.map((e) => e.trim().toLowerCase()));
    const sids: string[] = [];
    const now = this.now();
    for (const s of this.sessions.values()) {
      if (!set.has(s.email) || !this.isLive(s, now)) continue;
      s.revokedAt = now;
      this.dirty.add(s.idHash);
      sids.push(s.sid);
    }
    return { ended: sids.length, sids };
  }

  destroy(id: string | undefined): Session | undefined {
    if (!id) return undefined;
    const key = b64url(sha256(id));
    const s = this.sessions.get(key);
    if (!s) return undefined;
    if (!s.revokedAt) {
      s.revokedAt = this.now();
      this.dirty.add(key);
    }
    return this.view(s);
  }

  /** Write dirty records. Create, revoke and sign-out await this so a crash cannot resurrect them. */
  async flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (!this.backend || this.dirty.size === 0) return;
    await this.serial(() => this.flushUnlocked());
  }

  /** Pull another task's creates and revokes. Dirty local slides and revokes still win. */
  async reload(): Promise<void> {
    if (!this.backend) return;
    if (this.reloadFlight) return this.reloadFlight;
    const flight = this.serial(() => this.reloadUnlocked());
    this.reloadFlight = flight;
    try {
      await flight;
    } finally {
      if (this.reloadFlight === flight) this.reloadFlight = undefined;
    }
  }

  private isLive(s: StoredSession, now: number): boolean {
    return !s.revokedAt && now < s.absoluteExpiresAt && now < s.lastSeenAt + SESSION_IDLE_MS;
  }

  private view(s: StoredSession): Session {
    return {
      sid: s.sid,
      email: s.email,
      idp: s.idp,
      createdAt: s.createdAt,
      lastSeenAt: s.lastSeenAt,
      absoluteExpiresAt: s.absoluteExpiresAt,
      ...(s.revokedAt ? { revokedAt: s.revokedAt } : {}),
    };
  }

  private scheduleFlush(): void {
    if (!this.backend || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush().catch(() => undefined);
    }, SESSION_TOUCH_COALESCE_MS);
    this.flushTimer.unref?.();
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async reloadUnlocked(): Promise<void> {
    if (!this.backend) return;
    const st = this.backend.loadState
      ? await this.backend.loadState()
      : await (async () => {
          const snapshot = await this.backend!.loadLatest();
          return { snapshot, maxSeenVersion: snapshot?.version ?? 0 };
        })();
    const disk = new Map<string, StoredSession>();
    for (const row of st.snapshot?.data?.sessions ?? []) {
      if (row?.idHash && row.sid && row.email) disk.set(row.idHash, { ...row });
    }
    for (const [key, local] of this.sessions) {
      if (!this.dirty.has(key)) continue;
      const stored = disk.get(key);
      if (!stored) {
        disk.set(key, { ...local });
        continue;
      }
      const revokedAt = earliest(stored.revokedAt, local.revokedAt);
      disk.set(key, {
        ...stored,
        lastSeenAt: Math.max(stored.lastSeenAt, local.lastSeenAt),
        ...(revokedAt ? { revokedAt } : {}),
      });
    }
    this.sessions.clear();
    for (const [key, row] of disk) this.sessions.set(key, row);
    this.docVersion = st.snapshot?.version ?? 0;
  }

  private async flushUnlocked(): Promise<void> {
    if (!this.backend || this.dirty.size === 0) return;
    let last: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      await this.reloadUnlocked();
      const written = new Map<string, { lastSeenAt: number; revokedAt?: number }>();
      for (const key of this.dirty) {
        const row = this.sessions.get(key);
        if (row) written.set(key, { lastSeenAt: row.lastSeenAt, revokedAt: row.revokedAt });
      }
      try {
        await this.commit();
        for (const [key, snap] of written) {
          const cur = this.sessions.get(key);
          if (cur && cur.lastSeenAt === snap.lastSeenAt && cur.revokedAt === snap.revokedAt) this.dirty.delete(key);
        }
        return;
      } catch (err) {
        last = err;
        if (!isSnapshotConflict(err)) throw err;
      }
    }
    throw last instanceof Error ? last : new Error('session_conflict');
  }

  private async commit(): Promise<void> {
    if (!this.backend) return;
    const now = this.now();
    const sessions = [...this.sessions.values()]
      .filter((s) => s.absoluteExpiresAt > now)
      .sort((a, b) => a.idHash.localeCompare(b.idHash));
    const data: SessionsDoc = { sessions };
    const version = this.docVersion + 1;
    await this.backend.write({
      version,
      updatedAt: new Date(now).toISOString(),
      updatedBy: 'session',
      sha256: snapshotSha256(data),
      data,
    });
    this.docVersion = version;
  }

  /** OAuth state: one-time, short-lived, bound to its IdP and PKCE verifier. */
  begin(idp: IdpKind, cli?: CliLogin, oauthReq?: string, setupTest?: { returnOrigin: string; mode: SetupTestMode }, client = 'unknown'): { state: string; challenge: string } {
    const state = b64url(randomBytes(24));
    const verifier = b64url(randomBytes(32));
    this.pending.set(state, { idp, verifier, expiresAt: this.now() + STATE_TTL_MS, ...(cli ? { cli } : {}), ...(oauthReq ? { oauthReq } : {}), ...(setupTest ? { setupTest } : {}) }, client);
    return { state, challenge: b64url(sha256(verifier)) };
  }
  /** #942: whether an OAuth state belongs to a setup test sign-in, without spending it. */
  peekSetupTest(state: string): SetupTestMode | undefined {
    const p = this.pending.get(state);
    return p?.setupTest && p.expiresAt > this.now() ? p.setupTest.mode : undefined;
  }
  take(state: string, idp: IdpKind | 'cli'): Pending | undefined {
    const p = this.pending.get(state);
    this.pending.delete(state);
    if (!p || p.idp !== idp || p.expiresAt <= this.now()) return undefined;
    return p;
  }
  /** S13: a one-time code the CLI trades, with the verifier for `challenge`, for its key. */
  cliCode(owner: string, challenge: string): string {
    const code = b64url(randomBytes(24));
    this.pending.set(code, { idp: 'cli', verifier: challenge, owner, expiresAt: this.now() + CLI_CODE_TTL_MS }, owner);
    return code;
  }
}

/** The one-time state check for the IdP callback: the PKCE verifier bound to it, or undefined when forged/expired/replayed. */
export function verifyOAuthState(state: FactoryState, st: string, idp: IdpKind | 'cli'): Pending | undefined {
  return st ? sessions(state).take(st, idp) : undefined;
}

const B64URL = /^[A-Za-z0-9_-]{16,128}$/;
/** S13: the CLI's loopback request, or undefined when absent or malformed. */
export function cliLoginOf(q: URLSearchParams): CliLogin | undefined {
  const port = Number(q.get('cli_port'));
  const st = q.get('cli_state') ?? '';
  const challenge = q.get('cli_challenge') ?? '';
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !B64URL.test(st) || !B64URL.test(challenge)) return undefined;
  return { port, state: st, challenge };
}
const authQuery = (c?: CliLogin, oauthReq?: string) => {
  const p = new URLSearchParams();
  if (c) {
    p.set('cli_port', String(c.port));
    p.set('cli_state', c.state);
    p.set('cli_challenge', c.challenge);
  }
  if (oauthReq) p.set('oauth_req', oauthReq);
  const s = p.toString();
  return s ? `?${s}` : '';
};

export function sessions(state: FactoryState): SessionStore {
  return (state.sessions ??= new SessionStore());
}

export function cookieValue(req: http.IncomingMessage, name: string): string | undefined {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim() || undefined;
  }
  return undefined;
}

export function sameOrigin(state: FactoryState, req: http.IncomingMessage): boolean {
  const origin = req.headers.origin ?? (req.headers.referer ? safeOrigin(String(req.headers.referer)) : undefined);
  if (!origin) return false;
  const allowed = new Set<string>();
  if (state.publicBaseUrl) allowed.add(safeOrigin(state.publicBaseUrl) ?? '');
  if (state.loginBaseUrl) allowed.add(safeOrigin(state.loginBaseUrl) ?? '');
  const consoleOrigin = httpsOrigin(state.consoleBaseUrl);
  if (consoleOrigin) allowed.add(consoleOrigin);
  for (const o of state.loginAllowedOrigins ?? []) allowed.add(o);
  if (req.headers.host) for (const p of ['https', 'http']) allowed.add(`${p}://${req.headers.host}`);
  return allowed.has(String(origin));
}
function safeOrigin(u: string): string | undefined {
  try {
    return new URL(u).origin;
  } catch {
    return undefined;
  }
}

/**
 * The session's verified email, or undefined. A cookie on a state-changing request counts only from the factory's own
 * origin, so another site cannot ride the cookie (CSRF), on top of SameSite=Lax.
 */
export function sessionEmail(state: FactoryState, req: http.IncomingMessage): string | undefined {
  if (!state.sessions) return undefined;
  const s = state.sessions.get(cookieValue(req, SESSION_COOKIE));
  if (!s) return undefined;
  const safe = req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS';
  if (!safe && !sameOrigin(state, req)) return undefined;
  return s.email;
}

/** The IdP of the caller's live factory session, if that is how they signed in (#432). */
export function sessionIdp(state: FactoryState, req: http.IncomingMessage): IdpKind | undefined {
  return sessionEmail(state, req) ? state.sessions?.get(cookieValue(req, SESSION_COOKIE))?.idp : undefined;
}

/** The session verifier: a live factory session is a verified email with zero claim-derived roles (D2). */
export function verifySession(state: FactoryState, req: http.IncomingMessage): AuthResult {
  const email = sessionEmail(state, req);
  // A live factory session was issued only after the IdP attested a verified email (R13 / #527).
  return email ? { ok: true, principal: { actor: `oidc:${email}`, roles: [], emailVerified: true } } : { ok: false, reason: 'no session' };
}

function cookie(value: string, maxAgeSeconds: number): string {
  return `${SESSION_COOKIE}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The standalone login page: no SPA assets, no status, one button per configured IdP (D19, D22). */
export function loginPage(state: FactoryState, error?: string, cli?: CliLogin, oauthReq?: string): string {
  const providers = state.idpConfig?.get().providers ?? [];
  const buttons = providers.length
    ? `<ul class="idps">${providers.map((p) => `<li><a class="btn" href="/api/v1/auth/${p.id}/start${esc(authQuery(cli, oauthReq))}">Sign in with ${esc(LABELS[p.id])}</a></li>`).join('')}</ul>`
    : '<p>No sign-in provider is configured yet.</p><p>Ask the person who installed this factory to add one, then <a href="/login">try again</a>.</p>';
  // TSK-522 (d8): a failure says what happened and that the buttons below are the way back (try again or another account).
  const hint = error && providers.length ? '<p class="hint">Try again below, or sign in with a different account.</p>' : '';
  const body = `${error ? `<p class="error" role="alert">${esc(error)}</p>${hint}` : ''}<div class="card">${buttons}</div>`;
  return signInPage({ title: 'Agent Factory: sign in', heading: 'Sign in', subtitle: 'Choose how to sign in to the Agent Factory.', body });
}

export function sendLoginPage(state: FactoryState, res: http.ServerResponse, status = 200, error?: string, cli?: CliLogin, oauthReq?: string): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY' });
  res.end(loginPage(state, error, cli, oauthReq));
}

const fetcher = (state: FactoryState) => state.oauthFetch ?? fetch;

/** E3-S1: a failed provider response's cause (host refusal, consent, token failure), from its status and JSON error fields. */
async function failureOf(r: Response | undefined, stage: 'discovery' | 'token' | 'userinfo'): Promise<SignInFailure | undefined> {
  if (!r) return stage === 'token' ? failure('token_exchange_failed') : undefined;
  const body = await r.json().catch(() => undefined);
  return classifyProviderResponse(r.status, body, stage);
}

/** Discovery that failed: a gatekeeper-egress refusal is named; anything else stays "unreachable". */
async function refusalOrUndefined(r: Response): Promise<undefined> {
  const f = await failureOf(r, 'discovery');
  if (f?.cause === 'provider_host_refused') throw new SignInFailureError(f);
  return undefined;
}

/** A failed test sign-in goes back to the setup page with its cause; any other sign-in keeps its login-page message. */
async function failSignIn(state: FactoryState, res: http.ServerResponse, p: IdpProvider, test: { returnOrigin: string; mode: SetupTestMode } | undefined, f: SignInFailure, status: number, fallback: string): Promise<true> {
  if (test) {
    const location = await recordSetupTestFailure(state, test, p, f);
    res.writeHead(302, { location, 'cache-control': 'no-store' });
    res.end();
    return true;
  }
  return sendLoginPage(state, res, status, fallback), true;
}

export async function endpointsFor(state: FactoryState, p: IdpProvider): Promise<Endpoints | undefined> {
  if (p.id === 'google') {
    return { authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token', userinfo: 'https://openidconnect.googleapis.com/v1/userinfo', scope: OIDC_SCOPE };
  }
  if (p.id === 'meta') {
    // Meta's Graph API names no email_verified claim, so R13 refuses its sign-ins until it does (fail closed).
    return { authorize: 'https://www.facebook.com/v19.0/dialog/oauth', token: 'https://graph.facebook.com/v19.0/oauth/access_token', userinfo: 'https://graph.facebook.com/me?fields=id,email', scope: META_SCOPE };
  }
  if (p.id === 'entra') return entraEndpoints(state, p);
  if (!p.issuer) return undefined;
  const base = p.id === 'cloudflare' && !p.issuer.includes('/cdn-cgi/') ? `${p.issuer.replace(/\/$/, '')}/cdn-cgi/access/sso/oidc/${encodeURIComponent(p.clientId)}` : p.issuer.replace(/\/$/, '');
  const r = await fetcher(state)(`${base}/.well-known/openid-configuration`);
  if (!r.ok) return refusalOrUndefined(r);
  const d = (await r.json()) as { authorization_endpoint?: string; token_endpoint?: string; userinfo_endpoint?: string };
  const https = (u?: string) => typeof u === 'string' && u.startsWith('https://');
  if (!https(d.authorization_endpoint) || !https(d.token_endpoint) || !https(d.userinfo_endpoint)) return undefined;
  return { authorize: d.authorization_endpoint!, token: d.token_endpoint!, userinfo: d.userinfo_endpoint!, scope: OIDC_SCOPE };
}

/**
 * Microsoft Entra ID, single directory: discovery is read from that tenant's own v2.0 authority, and the discovery
 * document's `issuer` (which names the tenant id) is kept so the id_token can be pinned to it at sign-in.
 */
async function entraEndpoints(state: FactoryState, p: IdpProvider): Promise<Endpoints | undefined> {
  if (!p.tenant) return undefined;
  const r = await fetcher(state)(`${ENTRA_AUTHORITY}/${encodeURIComponent(p.tenant)}/v2.0/.well-known/openid-configuration`);
  if (!r.ok) return refusalOrUndefined(r);
  const d = (await r.json()) as { authorization_endpoint?: string; token_endpoint?: string; userinfo_endpoint?: string; issuer?: string };
  const https = (u?: string) => typeof u === 'string' && u.startsWith('https://');
  if (!https(d.authorization_endpoint) || !https(d.token_endpoint) || !https(d.userinfo_endpoint) || !https(d.issuer)) return undefined;
  return { authorize: d.authorization_endpoint!, token: d.token_endpoint!, userinfo: d.userinfo_endpoint!, scope: OIDC_SCOPE, issuer: d.issuer };
}

/**
 * The claims this factory relies on from an Entra id_token, or undefined if it is not for this sign-in: the issuer must
 * be the configured tenant's (the discovery issuer names the tenant id), the audience must be this client, and it must
 * not be expired. The token arrives straight from the token endpoint over TLS in exchange for the PKCE-bound code, so
 * its signature is not re-checked (OpenID Connect Core 3.1.3.7, item 6); the same trust is placed in the userinfo call.
 */
export function entraIdTokenClaims(idToken: unknown, want: { issuer: string; clientId: string; nowSec?: number }): { email?: string; groups?: unknown } | undefined {
  if (typeof idToken !== 'string') return undefined;
  const parts = idToken.split('.');
  if (parts.length !== 3) return undefined;
  let c: Record<string, unknown>;
  try {
    c = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (!c || typeof c !== 'object' || c.iss !== want.issuer) return undefined;
  const aud = c.aud;
  if (!(aud === want.clientId || (Array.isArray(aud) && aud.includes(want.clientId)))) return undefined;
  if (typeof c.exp !== 'number' || c.exp <= (want.nowSec ?? Math.floor(Date.now() / 1000))) return undefined;
  const email = typeof c.email === 'string' ? c.email.trim().toLowerCase() : '';
  return { ...(email ? { email } : {}), ...(c.groups !== undefined ? { groups: c.groups } : {}) };
}

function provider(state: FactoryState, id: string): IdpProvider | undefined {
  return state.idpConfig?.get().providers.find((p) => p.id === id);
}

/** Sign-in callbacks land on the host people browse (the console), so its session cookie is set there (S12). */
const loginBase = (state: FactoryState) => state.loginBaseUrl || state.publicBaseUrl;
/**
 * R13: only a verified email counts. Cloudflare Access issues a SaaS OIDC token only after it has verified the user's
 * email itself (one-time PIN or its upstream IdP), and its id_token/userinfo omit `email_verified` (#420). So for the
 * `cloudflare` provider only, an email without the claim is verified; an explicit false is still refused.
 *
 * `entra` is the same shape: a single Entra directory authenticates its own users and issues the address, but its
 * tokens carry no `email_verified`. An email without the claim counts only after the id_token has been pinned to the
 * configured tenant and this client (`entraIdTokenClaims`); an explicit false is still refused. Entra's `email` claim is
 * an attribute a directory administrator can set, so set `allowedDomains` on the provider to the domains you own.
 */
export function emailVerified(idp: string, info: { email_verified?: unknown }): boolean {
  if (info.email_verified === true || info.email_verified === 'true') return true;
  return (idp === 'cloudflare' || idp === 'entra') && info.email_verified === undefined;
}

/** FACTORY_LOGIN_ALLOWED_ORIGINS and FACTORY_CORS_DENIED_ORIGINS: comma-separated `https://host` origins; anything else is dropped. */
export function parseLoginAllowedOrigins(raw: string | undefined): string[] {
  const out: string[] = [];
  for (const part of (raw ?? '').split(',')) {
    const o = safeOrigin(part.trim());
    if (o && o.startsWith('https://') && !out.includes(o)) out.push(o);
  }
  return out;
}

/**
 * The origin a sign-in started on, if it is one of the factory's own login hosts (FACTORY_LOGIN_BASE_URL,
 * FACTORY_CONSOLE_BASE_URL, and FACTORY_LOGIN_ALLOWED_ORIGINS), else the configured login base. The console puts the
 * browser's host in x-forwarded-host. The OAuth state cookie is host-only, so the IdP must send the browser back to
 * the host it left, or the callback arrives without its cookie and fails (the factory. -> factory-dashboard. sign-in
 * bug, 29 Nov 2026, and a console start that returned on the auth host, 21 Dec 2026).
 */
export function loginOrigin(state: FactoryState, req: http.IncomingMessage): string {
  const base = loginBase(state)!.replace(/\/$/, '');
  const fwd = String(req.headers['x-forwarded-host'] ?? '').split(',')[0]!.trim().toLowerCase();
  const host = fwd || String(req.headers.host ?? '').trim().toLowerCase();
  if (!host || !/^[a-z0-9.-]+(:[0-9]+)?$/.test(host)) return base;
  const candidate = safeOrigin(`https://${host}`);
  const allowed = new Set<string>([safeOrigin(base) ?? '']);
  for (const o of state.loginAllowedOrigins ?? []) allowed.add(o);
  const consoleOrigin = httpsOrigin(state.consoleBaseUrl);
  if (consoleOrigin) allowed.add(consoleOrigin);
  return candidate && allowed.has(candidate) ? candidate : base;
}

/**
 * Where a finished sign-in lands. On the console's own origin (FACTORY_CONSOLE_BASE_URL) that is the console, at `/`,
 * where the session cookie just set is the credential. On any other host (an API host, or no console configured) it is
 * the legacy `/ui` page. Always a relative path, so it stays on the host that holds the cookie.
 */
export function landingPath(state: FactoryState, req: http.IncomingMessage): string {
  const consoleOrigin = state.consoleBaseUrl ? safeOrigin(state.consoleBaseUrl) : undefined;
  return consoleOrigin && loginBase(state) && loginOrigin(state, req) === consoleOrigin ? '/' : '/ui';
}

const callbackUrl = (state: FactoryState, req: http.IncomingMessage, idp: string) => `${loginOrigin(state, req)}/api/v1/auth/${idp}/callback`;

function ledger(state: FactoryState, action: 'SIGN_IN' | 'SIGN_OUT', email: string, idp: string): void {
  state.ledger.append({ timestamp: new Date().toISOString(), agentId: 'control-plane', type: 'action', action, actor: `oidc:${email}`, subject: `idp:${idp}` });
}

/** GET /login, GET /api/v1/auth/:idp/start, GET /api/v1/auth/:idp/callback, POST /api/v1/auth/logout. */
export async function handleLoginRoutes(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  if (path === '/login' && req.method === 'GET') {
    const q = new URL(req.url ?? '/', 'http://x').searchParams;
    const oauthReq = q.get('oauth_req') ?? undefined;
    if (oauthReq && sessionEmail(state, req)) {
      res.writeHead(302, { location: `/authorize?oauth_req=${encodeURIComponent(oauthReq)}`, 'cache-control': 'no-store' });
      res.end();
      return true;
    }
    return sendLoginPage(state, res, 200, undefined, cliLoginOf(q), oauthReq), true;
  }
  if (path === '/api/v1/auth/cli/token' && req.method === 'POST') return cliToken(state, req, res);

  if (path === '/api/v1/auth/bff/token' && req.method === 'POST') {
    const email = sessionEmail(state, req);
    const sid = state.sessions?.get(cookieValue(req, SESSION_COOKIE))?.sid;
    if (!email || !sid) return json(res, 401, { error: 'unauthorized' }), true;
    const idp = sessionIdp(state, req) ?? 'oidc';
    try {
      const { issueSessionBrowserAccessToken } = await import('./mcp-oauth.js');
      const minted = await issueSessionBrowserAccessToken(state, { email, amr: idp, sessionSid: sid });
      res.setHeader('cache-control', 'no-store');
      return json(res, 200, { access_token: minted.access_token, token_type: 'Bearer', expires_in: minted.expires_in }), true;
    } catch (err) {
      const status = typeof (err as { status?: number }).status === 'number' ? (err as { status: number }).status : 503;
      return json(res, status, { error: 'token_unavailable' }), true;
    }
  }

  if (path === '/api/v1/auth/logout' && req.method === 'POST') {
    const id = cookieValue(req, SESSION_COOKIE);
    if (id && state.sessions?.get(id) && !sessionEmail(state, req)) return json(res, 403, { error: 'cross_origin' }), true;
    const s = state.sessions?.destroy(id);
    try {
      await state.sessions?.flush();
    } catch {
      return json(res, 503, { error: 'session_store_unavailable', message: 'Sign-out could not be saved' }), true;
    }
    if (s) {
      ledger(state, 'SIGN_OUT', s.email, s.idp);
      const { endSessionCredentials } = await import('./account-sessions.js');
      await endSessionCredentials(state, s, 'sign-out');
    }
    // Also expire a Cloudflare Access cookie on this host (#427): the console host used to sit behind Access, and a
    // browser still holding CF_Authorization stayed signed in as cloudflare:<email> after the factory session ended.
    res.setHeader('set-cookie', [cookie('', 0), 'CF_Authorization=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0']);
    res.setHeader('clear-site-data', '"cookies"');
    return json(res, 200, { ok: true }), true;
  }

  const start = path.match(/^\/api\/v1\/auth\/([^/]+)\/start$/);
  if (start && req.method === 'GET') {
    const q = new URL(req.url ?? '/', 'http://x').searchParams;
    const setupNonce = q.get('setup_test');
    if (setupNonce) return beginSetupTest(state, req, res, start[1], setupNonce);
    return beginSignIn(state, req, res, start[1], cliLoginOf(q), q.get('oauth_req') ?? undefined);
  }
  const cb = path.match(/^\/api\/v1\/auth\/([^/]+)\/callback$/);
  if (cb && req.method === 'GET') return finishSignIn(state, req, res, cb[1]);
  return false;
}

/** TSK-522 (d8): a sign-in failure is the login page for a browser (its buttons are the way back) and JSON for anyone else. */
function failLogin(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, status: number, body: Record<string, unknown>, message: string): void {
  if (wantsHtml(req)) sendLoginPage(state, res, status, message);
  else json(res, status, body);
}

async function resolveIdp(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, id: string, override?: IdpProvider, test?: { returnOrigin: string; mode: SetupTestMode }): Promise<{ p: IdpProvider; ep: Endpoints } | undefined> {
  const p = override ?? provider(state, id);
  if (!p) return void failLogin(state, req, res, 404, { error: 'unknown_idp' }, "That sign-in option isn't available on this factory.");
  if (!loginBase(state)) {
    return void failOrJson(req, res, 503, { error: 'login_unconfigured', message: 'FACTORY_PUBLIC_BASE_URL is required' }, {
      heading: "Sign-in isn't set up yet",
      message: "This factory's web address has not been set, so sign-in cannot finish.",
      nextStep: 'Ask the person who installed this factory to finish its setup, then try again.',
      links: [TRY_AGAIN],
    });
  }
  let refused: SignInFailure | undefined;
  const ep = await endpointsFor(state, p).catch((e: unknown) => {
    if (e instanceof SignInFailureError) refused = e.failure;
    return undefined;
  });
  if (!ep && refused) {
    if (test) await failSignIn(state, res, p, test, refused, 502, refused.message);
    else failLogin(state, req, res, 502, { error: 'idp_unreachable', cause: refused.cause, ...(refused.host ? { host: refused.host } : {}), message: refused.message }, unreachable(p));
    return undefined;
  }
  if (!ep) return void failLogin(state, req, res, 502, { error: 'idp_unreachable' }, unreachable(p));
  return { p, ep };
}

const unreachable = (p: IdpProvider) => `The factory couldn't reach ${LABELS[p.id] ?? 'the sign-in provider'} to sign you in. Wait a minute and try again; if it keeps failing, tell your factory admin.`;

/** #942: a first-run test sign-in through the pending (not yet live) provider, from a one-use setup link. */
async function beginSetupTest(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, id: string, nonce: string): Promise<boolean> {
  const t = await takeSetupTest(state, nonce, id);
  if (!t) return sendLoginPage(state, res, 400, 'This test sign-in link expired or was already used. Start it again from the setup page.'), true;
  return beginSignIn(state, req, res, id, undefined, undefined, t);
}

async function beginSignIn(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, id: string, cli?: CliLogin, oauthReq?: string, setupTest?: { provider: IdpProvider; returnOrigin: string; mode: SetupTestMode }): Promise<boolean> {
  const r = await resolveIdp(state, req, res, id, setupTest?.provider, setupTest ? { returnOrigin: setupTest.returnOrigin, mode: setupTest.mode } : undefined);
  if (!r) return true;
  const { p, ep } = r;
  {
    const { state: st, challenge } = sessions(state).begin(p.id, cli, oauthReq, setupTest ? { returnOrigin: setupTest.returnOrigin, mode: setupTest.mode } : undefined, clientAddress(req));
    const u = new URL(ep.authorize);
    u.search = new URLSearchParams({ response_type: 'code', client_id: p.clientId, redirect_uri: callbackUrl(state, req, p.id), scope: ep.scope, state: st, code_challenge: challenge, code_challenge_method: 'S256' }).toString();
    res.writeHead(302, { location: u.toString(), 'cache-control': 'no-store', 'set-cookie': `${STATE_COOKIE}=${st}; HttpOnly; Secure; SameSite=Lax; Path=/api/v1/auth; Max-Age=${STATE_TTL_MS / 1000}` });
    res.end();
    return true;
  }
}

async function finishSignIn(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, id: string): Promise<boolean> {
  const q = new URL(req.url ?? '/', 'http://x').searchParams;
  const st = q.get('state') ?? '';
  // #942: a setup test sign-in runs through the pending provider, which is not in the live provider list yet.
  const testing = st && cookieValue(req, STATE_COOKIE) === st ? sessions(state).peekSetupTest(st) : undefined;
  const override = testing ? await setupPendingProvider(state, id, testing) : undefined;
  if (testing && !override) return sendLoginPage(state, res, 400, 'Setup changed while you were signing in. Start the test again from the setup page.'), true;
  const r = await resolveIdp(state, req, res, id, override);
  if (!r) return true;
  const { p, ep } = r;
  const code = q.get('code') ?? '';
  const pending = st && cookieValue(req, STATE_COOKIE) === st ? verifyOAuthState(state, st, p.id) : undefined;
  const verifier = pending?.verifier;
  const test = pending?.setupTest;
  const cbError = q.get('error');
  if (test && cbError) return failSignIn(state, res, p, test, classifyCallbackError(cbError, q.get('error_description') ?? undefined), 401, 'The identity provider refused the sign-in.');
  if (!verifier || !code) return sendLoginPage(state, res, 400, 'Sign-in expired or was not started here. Try again.'), true;

  let secret: string | undefined;
  if (p.clientSecretRef) {
    const b = await bindSecrets([p.clientSecretRef], state.providers);
    secret = b.ok ? b.env[p.clientSecretRef] : undefined;
    if (!secret) return failLogin(state, req, res, 503, { error: 'idp_secret_missing' }, `Sign-in with ${LABELS[p.id] ?? 'this provider'} isn't fully set up. Ask your factory admin to finish it, or choose another option.`), true;
  }
  const form = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: callbackUrl(state, req, p.id), client_id: p.clientId, code_verifier: verifier });
  if (secret) form.set('client_secret', secret);
  const tok = await fetcher(state)(ep.token, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: form.toString() }).catch(() => undefined);
  const tokJson = tok ? ((await tok.json().catch(() => undefined)) as { access_token?: string; id_token?: string; error?: string } | undefined) : undefined;
  const tokBody = tok?.ok ? tokJson : undefined;
  const access = tokBody?.access_token;
  if (!access) {
    const f = tok ? classifyProviderResponse(tok.ok ? 400 : tok.status, tokJson, 'token') : failure('token_exchange_failed');
    return failSignIn(state, res, p, test, f ?? failure('token_exchange_failed'), 401, 'The identity provider refused the sign-in.');
  }
  // Entra: the id_token must belong to this tenant and client before its sign-in counts, and may supply the address.
  const entra = p.id === 'entra' ? (ep.issuer ? entraIdTokenClaims(tokBody?.id_token, { issuer: ep.issuer, clientId: p.clientId }) : undefined) : undefined;
  if (p.id === 'entra' && !entra) return failSignIn(state, res, p, test, failure('token_exchange_failed'), 401, 'The identity provider refused the sign-in.');
  const ui = await fetcher(state)(ep.userinfo, { headers: { authorization: `Bearer ${access}`, accept: 'application/json' } }).catch(() => undefined);
  if (test && !ui?.ok) {
    // A refusal is named; any other userinfo failure (401, 5xx, network) is the provider's answer failing, not an unverified email.
    const f = ui ? await failureOf(ui, 'userinfo') : undefined;
    if (f?.cause === 'provider_host_refused') return failSignIn(state, res, p, test, f, 502, f.message);
    if (!entra?.email) return failSignIn(state, res, p, test, failure('token_exchange_failed'), 401, 'The identity provider refused the sign-in.');
  }
  const info = ui?.ok ? ((await ui.json()) as { email?: unknown; email_verified?: unknown; groups?: unknown }) : {};
  const email = typeof info.email === 'string' ? info.email.trim().toLowerCase() : (entra?.email ?? '');
  // R13: only a verified email counts.
  if (!email || !emailVerified(p.id, info)) return failSignIn(state, res, p, test, failure('email_unverified'), 403, 'Your identity provider did not confirm a verified email.');
  const domain = email.slice(email.indexOf('@') + 1);
  if (p.allowedDomains?.length && !p.allowedDomains.map((d) => d.toLowerCase()).includes(domain)) return failSignIn(state, res, p, test, failure('email_outside_allowed_domains'), 403, 'This email domain may not sign in here. Use a different account, or ask your factory admin to allow your domain.');

  let afterSetup: string | undefined;
  if (pending?.setupTest) {
    const out = await finishSetupTest(state, pending.setupTest, email, p);
    if (!out.ok) {
      res.writeHead(302, { location: out.location, 'cache-control': 'no-store' });
      res.end();
      return true;
    }
    afterSetup = out.location;
  }

  // E2-S5: a person who signs in is recorded (identity only, no role) so an admin can list and grant them. Not for a setup test.
  if (!pending?.setupTest) await recordSignedInPerson(state, { provider: p.id, email });
  // E2-S3: the groups claim (userinfo, or the Entra id_token) sets the person's mapped roles before the session exists, so
  // they hold them from this sign-in on. No claim means no mapped role; it never fails the sign-in. Not for a setup test.
  if (!pending?.setupTest) await applyGroupRoles(state, { provider: p.id, email, groups: groupsFromClaim(info.groups ?? entra?.groups) });

  const sid = sessions(state).create(email, p.id);
  try {
    await sessions(state).flush();
  } catch {
    return failLogin(state, req, res, 503, { error: 'session_store_unavailable', message: 'The sign-in could not be saved' }, "You signed in, but the factory couldn't save your sign-in. Please try again."), true;
  }
  ledger(state, 'SIGN_IN', email, p.id);
  // E6-S3: the session is the proof, so the person's console chat identity is linked with no typing.
  try {
    const who = await resolveVerifiedPrincipal(state, { actor: `oidc:${email}`, roles: [], emailVerified: true }, false);
    if (holdsAnyRole(state, who.actor)) linkWebuiAtSignIn(state, who.actor);
  } catch {
    // The sign-in stands; the link is made at the next one.
  }
  if (afterSetup) {
    // The first admin is signed in on the login host; the console's own sign-in then completes without a prompt.
    res.writeHead(302, { location: afterSetup, 'set-cookie': cookie(sid, SESSION_ABSOLUTE_MS / 1000), 'cache-control': 'no-store' });
    res.end();
    return true;
  }
  if (pending?.oauthReq) {
    res.writeHead(302, { location: `/authorize?oauth_req=${encodeURIComponent(pending.oauthReq)}`, 'set-cookie': cookie(sid, SESSION_ABSOLUTE_MS / 1000), 'cache-control': 'no-store' });
    res.end();
    return true;
  }
  if (pending?.cli) {
    // S13: hand the CLI a one-time code on its loopback; the key itself only travels in the CLI's own POST.
    const who = await resolveVerifiedPrincipal(state, { actor: `oidc:${email}`, roles: [], emailVerified: true }, true);
    if (!state.keys || !/^user:/.test(who.actor) || !holdsAnyRole(state, who.actor)) return sendLoginPage(state, res, 403, 'You are signed in, but this factory has not granted you access yet. Ask your factory admin to give you a role, then sign in again.'), true;
    const code = sessions(state).cliCode(who.actor, pending.cli.challenge);
    res.writeHead(302, { location: `http://127.0.0.1:${pending.cli.port}/callback?${new URLSearchParams({ code, state: pending.cli.state })}`, 'set-cookie': cookie(sid, SESSION_ABSOLUTE_MS / 1000), 'cache-control': 'no-store' });
    res.end();
    return true;
  }
  res.writeHead(302, { location: landingPath(state, req), 'set-cookie': cookie(sid, SESSION_ABSOLUTE_MS / 1000), 'cache-control': 'no-store' });
  res.end();
  return true;
}


/**
 * S13: POST /api/v1/auth/cli/token {code, verifier}. The one-time code from the loopback plus the CLI's PKCE verifier
 * yield the person's `cli` device-family key: the active one is rotated (its old secret stops working), else one is issued.
 */
async function cliToken(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
  const body = (await readJson(req).catch(() => ({}))) as { code?: unknown; verifier?: unknown };
  const pending = typeof body.code === 'string' ? verifyOAuthState(state, body.code, 'cli') : undefined;
  const ok = pending?.owner && typeof body.verifier === 'string' && b64url(sha256(body.verifier)) === pending.verifier;
  if (!ok || !state.keys) return json(res, 400, { error: 'invalid_grant' }), true;
  const owner = pending.owner!;
  const existing = state.keys.list({ owner }).find((k) => k.deviceFamily === 'cli' && !k.revokedAt);
  const out = existing ? await state.keys.rotate(existing.id, { by: owner }) : await state.keys.create({ owner, deviceFamily: 'cli', by: owner });
  state.ledger.append({ timestamp: new Date().toISOString(), agentId: 'control-plane', type: 'action', action: `${existing ? 'KEY_ROTATED' : 'KEY_ISSUED'}:${out.record.id}`, actor: owner, subject: owner });
  res.setHeader('cache-control', 'no-store');
  return json(res, 200, { key: publicKeyView(out.record), secret: out.plaintext }), true;
}
