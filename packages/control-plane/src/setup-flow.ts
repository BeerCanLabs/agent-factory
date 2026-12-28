import http from 'node:http';
import { clientAddress } from '@beercanlabs/factory-auth';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { MemoryDocBackend, isDamagedDocument, snapshotSha256, type VersionedDocBackend } from '@beercanlabs/factory-bouncer';
import { json, readJson, type FactoryState } from './app.js';
import { validateIdpConfig, type IdpConfigDoc, type IdpKind, type IdpProvider } from './idp-config.js';
import { writableProvider } from '@beercanlabs/factory-secrets-bind';
import { invalidateSecret } from './app-setup-providers.js';
import { cookieValue } from './login.js';
import { ensureAdmin } from './recover.js';
import { activeHumanAdmins } from './recover.js';
import { finishIdpChangeTest, IDP_ADMIN_VIEW } from './idp-admin.js';
import type { SignInCause, SignInFailure } from './sign-in-causes.js';
import { loadSetupDigest, resumeStep, setupProgress, reissueCommandFor, setupCodeConsumed, setupCodeConsumedAction, setupCodeMatches, type SetupDigest } from './setup-code.js';

/**
 * First-run setup state machine (#940, docs/design/first-run-setup.md).
 *
 *   unconfigured --claim(code)--> claimed --provider+admin (#941)--> verifying --test sign-in (#942)--> locked
 *
 * The setup code (#939) is the only owner proof. Claiming it burns it (a ledger row) and starts one setup session: an
 * HttpOnly, SameSite=Strict cookie scoped to /api/v1/setup, 30 minutes idle and 2 hours absolute. A later valid code
 * replaces the session. A deployment with a sign-in provider and an active human admin is locked whatever the store
 * says (every deployment before #940). Once locked, only a code issued after the lock reopens setup (recovery, #942).
 */

export type SetupPhase = 'unconfigured' | 'claimed' | 'verifying' | 'locked';

export type SetupSessionRecord = {
  sha256: string;
  issueId: string;
  recovery: boolean;
  startedAt: string;
  lastSeenAt: string;
};

export type SetupPending = { provider: IdpProvider; adminEmail: string; setAt: string };
export type SetupTestResult = { at: string; outcome: 'mismatch' | 'failed'; message: string; /** E3-S1: why a failed test failed. */ cause?: SignInCause; host?: string };

/** #944: an admin's provider change, live only after a test sign-in through it. */
export type IdpChangePending = { provider: IdpProvider; testerEmail: string; requestedBy: string; setAt: string };
export type IdpChangeResult = { at: string; outcome: 'ok' | 'mismatch' | 'failed'; kind: IdpKind; message: string; cause?: SignInCause; host?: string };

export type SetupDoc = {
  phase: SetupPhase;
  session?: SetupSessionRecord;
  pending?: SetupPending;
  lastTest?: SetupTestResult;
  lockedAt?: string;
  idpChange?: IdpChangePending;
  idpLastTest?: IdpChangeResult;
};

/** Whose test sign-in this is: first-run setup (and recovery), or an admin changing providers later (#944). */
export type SetupTestMode = 'setup' | 'admin';

export const SETUP_COOKIE = 'factory_setup';
export const SETUP_IDLE_MS = 30 * 60 * 1000;
export const SETUP_ABSOLUTE_MS = 2 * 60 * 60 * 1000;
export const CLAIM_MAX_FAILURES = 5;
export const CLAIM_FAILURE_WINDOW_MS = 15 * 60 * 1000;
export const CLAIM_MAX_FAILURES_PER_ADDRESS = 10;
export const CLAIM_ADDRESS_WINDOW_MS = 60 * 60 * 1000;
const CODE_MAX = 256;
const SEEN_WRITE_MS = 60_000;

export class SetupStore {
  private doc: SetupDoc = { phase: 'unconfigured' };
  private version = 0;
  private constructor(private readonly backend: VersionedDocBackend<SetupDoc>) {}

  static async open(backend: VersionedDocBackend<SetupDoc> = new MemoryDocBackend()): Promise<SetupStore> {
    const s = new SetupStore(backend);
    // R2: damaged beyond its previous copy, it reads as finished: never as a factory nobody has claimed yet.
    const snap = await backend.loadLatest().catch((err) => {
      if (!isDamagedDocument(err)) throw err;
      console.error(`[state] the setup record cannot be read (${(err as Error).message}); setup stays locked until it is repaired`);
      s.doc = { phase: 'locked' };
      return undefined;
    });
    if (snap?.data && typeof snap.data === 'object' && ['unconfigured', 'claimed', 'verifying', 'locked'].includes(snap.data.phase)) {
      s.doc = structuredClone(snap.data);
      s.version = snap.version;
    } else if (snap) {
      s.version = snap.version;
    }
    return s;
  }

  get(): SetupDoc {
    return structuredClone(this.doc);
  }

  async put(doc: SetupDoc, by: string): Promise<void> {
    const version = this.version + 1;
    await this.backend.write({ version, updatedAt: new Date().toISOString(), updatedBy: by, sha256: snapshotSha256(doc), data: doc });
    this.doc = structuredClone(doc);
    this.version = version;
  }
}

/** The setup store, or an in-memory one for a server started without it (tests, local runs). */
export async function setupStore(state: FactoryState): Promise<SetupStore> {
  if (!state.setup) state.setup = await SetupStore.open();
  return state.setup;
}

/** Locked when the store says so, or when a provider and an active human admin both exist (pre-#940 deployments). */
export function setupPhase(state: FactoryState, doc: SetupDoc): SetupPhase {
  if (doc.phase === 'locked') return 'locked';
  if (state.idpConfig?.configured && state.grants && activeHumanAdmins(state.grants).length > 0) return 'locked';
  return doc.phase;
}

/**
 * Recovery (#942): once locked, setup reopens only for a code from the secret store (owner cloud credentials) that was
 * issued after the lock, is unexpired and unused. A deployment locked before #940 has no lockedAt; any such code counts.
 */
export function recoveryOpen(state: FactoryState, doc: SetupDoc, digest: SetupDigest | undefined, now: number): boolean {
  if (!digest || digest.source !== 'secret' || !digest.issuedAt) return false;
  if (now >= Date.parse(digest.expiresAt) || setupCodeConsumed(state, digest)) return false;
  return !doc.lockedAt || Date.parse(digest.issuedAt) > Date.parse(doc.lockedAt);
}

const sha = (v: string) => createHash('sha256').update(v, 'utf8').digest('hex');

function sameHex(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

/** The live setup session for this request, or undefined (no cookie, wrong cookie, idle or absolute expiry). */
export function liveSession(req: http.IncomingMessage, doc: SetupDoc, now: number): SetupSessionRecord | undefined {
  const s = doc.session;
  const presented = cookieValue(req, SETUP_COOKIE);
  if (!s || !presented || presented.length > 128) return undefined;
  if (!sameHex(sha(presented), s.sha256)) return undefined;
  if (now - Date.parse(s.lastSeenAt) >= SETUP_IDLE_MS || now - Date.parse(s.startedAt) >= SETUP_ABSOLUTE_MS) return undefined;
  return s;
}

/** Marks the session used (persisted at most once a minute, so the idle clock survives a restart). */
export async function touchSession(state: FactoryState, store: SetupStore, now: number): Promise<void> {
  const doc = store.get();
  if (!doc.session) return;
  if (now - Date.parse(doc.session.lastSeenAt) < SEEN_WRITE_MS) return;
  doc.session.lastSeenAt = new Date(now).toISOString();
  await store.put(doc, 'service:setup-session');
}

export function setupCookie(value: string, maxAgeSeconds: number): string {
  return `${SETUP_COOKIE}=${value}; HttpOnly; Secure; SameSite=Strict; Path=/api/v1/setup; Max-Age=${maxAgeSeconds}`;
}

type Limits = { factory: number[]; byAddress: Map<string, number[]> };
const limits = new WeakMap<FactoryState, Limits>();

function limitsFor(state: FactoryState, now: number): Limits {
  const l = limits.get(state) ?? { factory: [], byAddress: new Map<string, number[]>() };
  l.factory = l.factory.filter((t) => now - t < CLAIM_FAILURE_WINDOW_MS);
  for (const [k, v] of l.byAddress) {
    const kept = v.filter((t) => now - t < CLAIM_ADDRESS_WINDOW_MS);
    if (kept.length) l.byAddress.set(k, kept);
    else l.byAddress.delete(k);
  }
  limits.set(state, l);
  return l;
}

function sessionBody(state: FactoryState, doc: SetupDoc, s: SetupSessionRecord, req?: http.IncomingMessage) {
  return {
    ...(req ? { callbackBase: setupCallbackBase(state, req), callbackBases: setupCallbackBases(state) } : {}),
    state: setupPhase(state, doc),
    recovery: s.recovery,
    step: resumeStep(doc),
    idleExpiresAt: new Date(Date.parse(s.lastSeenAt) + SETUP_IDLE_MS).toISOString(),
    expiresAt: new Date(Date.parse(s.startedAt) + SETUP_ABSOLUTE_MS).toISOString(),
    pending: doc.pending
      ? { provider: { ...doc.pending.provider, clientSecretRef: doc.pending.provider.clientSecretRef ? 'set' : undefined }, adminEmail: doc.pending.adminEmail }
      : null,
    lastTest: doc.lastTest ?? null,
  };
}

/** The providers a person can finish setup with. Meta names no verified email, so its sign-ins are always refused. */
export const SETUP_KINDS: readonly IdpKind[] = ['google', 'entra', 'oidc', 'cloudflare'];

/** Where the IdP sends people back: `<base><kind>/callback`. The owner pastes it into the OAuth client. */
export function setupCallbackBase(state: FactoryState, _req?: http.IncomingMessage): string | undefined {
  return setupCallbackBases(state)[0];
}

/**
 * Every redirect-URI prefix a sign-in can use. Sign-in finishes on the host it started on (S12, GAP-306), so the
 * login base and every `FACTORY_LOGIN_ALLOWED_ORIGINS` host each need `<origin>/api/v1/auth/<kind>/callback`.
 */
export function setupCallbackBases(state: FactoryState): string[] {
  return loginCallbackOrigins(state).map((origin) => `${origin}/api/v1/auth/`);
}

/** Origins a browser sign-in may start and finish on: the login base, then each allowed login origin, once each. */
export function loginCallbackOrigins(state: FactoryState): string[] {
  const out: string[] = [];
  const add = (raw?: string) => {
    if (!raw) return;
    try {
      const origin = new URL(raw).origin;
      if (origin && !out.includes(origin)) out.push(origin);
    } catch {
      // skip a malformed setting
    }
  };
  add(loginBaseOrigin(state));
  for (const origin of state.loginAllowedOrigins ?? []) add(origin);
  return out;
}

/** The login host (FACTORY_LOGIN_BASE_URL, else FACTORY_PUBLIC_BASE_URL) as an origin. Test sign-ins run there. */
export function loginBaseOrigin(state: FactoryState): string | undefined {
  for (const u of [state.loginBaseUrl, state.publicBaseUrl]) {
    if (!u) continue;
    try {
      return new URL(u).origin;
    } catch {
      // try the next
    }
  }
  return undefined;
}

/** The factory secret a client secret entered during setup is kept in (the control plane's writable provider). */
export const setupClientSecretName = (kind: IdpKind) => `IDP_${kind.toUpperCase()}_CLIENT_SECRET`;

const EMAIL = /^[^@\s]{1,64}@[^@\s]{1,255}\.[^@\s]{2,}$/;
const CLIENT_SECRET_MAX = 4096;

/** PUT /api/v1/setup/session/provider: the pending provider and the first admin's email (#941). */
async function putPendingProvider(state: FactoryState, store: SetupStore, req: http.IncomingMessage, res: http.ServerResponse, s: SetupSessionRecord, t: number): Promise<void> {
  let body: Record<string, unknown>;
  try {
    body = await readJson(req);
  } catch {
    return json(res, 400, { error: 'invalid_request', message: 'body must be a JSON object' });
  }
  const raw = body.provider && typeof body.provider === 'object' ? { ...(body.provider as Record<string, unknown>) } : undefined;
  if (!raw) return json(res, 400, { error: 'invalid_request', message: 'provider is required' });
  if ('clientSecretRef' in raw) return json(res, 400, { error: 'invalid_request', message: 'send clientSecret; the factory names where it is kept' });
  const kind = raw.id as IdpKind;
  if (!SETUP_KINDS.includes(kind)) return json(res, 400, { error: 'invalid_request', message: `provider must be one of ${SETUP_KINDS.join(', ')}` });
  const adminEmail = typeof body.adminEmail === 'string' ? body.adminEmail.trim().toLowerCase() : '';
  if (!EMAIL.test(adminEmail)) return json(res, 400, { error: 'invalid_request', message: 'adminEmail must be an email address' });
  const clientSecret = typeof body.clientSecret === 'string' ? body.clientSecret.trim() : '';
  if (clientSecret.length > CLIENT_SECRET_MAX) return json(res, 400, { error: 'invalid_request', message: 'clientSecret is too long' });
  const doc = store.get();
  const keep = doc.pending?.provider.id === kind ? doc.pending.provider.clientSecretRef : undefined;
  const secretName = setupClientSecretName(kind);
  const ref = clientSecret ? secretName : keep;
  const v = validateIdpConfig({ providers: [{ ...raw, ...(ref ? { clientSecretRef: ref } : {}) }] });
  if (!v.ok) return json(res, 400, { error: 'invalid_idp_config', message: v.error });
  const provider = v.doc.providers[0]!;
  if (provider.allowedDomains?.length && !provider.allowedDomains.includes(adminEmail.slice(adminEmail.indexOf('@') + 1))) {
    return json(res, 400, { error: 'invalid_request', message: 'adminEmail is outside the provider\'s allowed domains' });
  }
  if (clientSecret) {
    const writer = writableProvider(state.providers);
    if (!writer) return json(res, 503, { error: 'secret_store_unavailable', message: 'This factory has no writable secret store for the client secret' });
    try {
      await writer.put(secretName, clientSecret);
    } catch {
      return json(res, 503, { error: 'secret_store_unavailable', message: 'The client secret could not be saved' });
    }
    invalidateSecret(state, secretName);
  }
  const stamp = new Date(t).toISOString();
  const next: SetupDoc = {
    ...doc,
    phase: doc.phase === 'locked' || s.recovery ? 'locked' : 'verifying',
    session: { ...s, lastSeenAt: stamp },
    pending: { provider, adminEmail, setAt: stamp },
    lastTest: undefined,
  };
  await store.put(next, 'service:setup-session');
  state.ledger.append({ timestamp: stamp, agentId: 'control-plane', type: 'action', action: `SETUP_PROVIDER_SET:${kind}`, actor: 'service:setup-session' });
  res.setHeader('cache-control', 'no-store');
  json(res, 200, sessionBody(state, next, next.session!, req));
}

function wantsJson(req: http.IncomingMessage): boolean {
  return /^application\/json\b/i.test(String(req.headers['content-type'] ?? ''));
}

// ---- #942: test sign-in, then lock ------------------------------------------------------------------------------

export const SETUP_TEST_TTL_MS = 10 * 60 * 1000;
type SetupTestTicket = { kind: IdpKind; returnOrigin: string; expiresAt: number; mode: SetupTestMode };
const tickets = new WeakMap<FactoryState, Map<string, SetupTestTicket>>();

/** Where to send the browser after a test sign-in: the page's own origin if it is one of the factory's, else the login host. */
export function returnOriginOf(state: FactoryState, req: http.IncomingMessage, asked?: string): string | undefined {
  const origin = String(asked ?? req.headers.origin ?? '').trim();
  const allowed = new Set<string>(state.loginAllowedOrigins ?? []);
  for (const u of [state.publicBaseUrl, state.loginBaseUrl]) {
    try {
      if (u) allowed.add(new URL(u).origin);
    } catch {
      // ignore a malformed setting
    }
  }
  return allowed.has(origin) ? origin : loginBaseOrigin(state);
}

/** The test ticket for a sign-in start (one use), with the pending provider it tests. */
export async function takeSetupTest(state: FactoryState, nonce: string, kind: string, now = Date.now()): Promise<{ provider: IdpProvider; returnOrigin: string; mode: SetupTestMode } | undefined> {
  const map = tickets.get(state);
  const t = map?.get(nonce);
  map?.delete(nonce);
  if (!t || t.kind !== kind || now >= t.expiresAt) return undefined;
  const provider = await setupPendingProvider(state, kind, t.mode);
  return provider ? { provider, returnOrigin: t.returnOrigin, mode: t.mode } : undefined;
}

/** The pending provider of this kind, for a test sign-in's callback: setup's, or an admin's change (#944). */
export async function setupPendingProvider(state: FactoryState, kind: string, mode: SetupTestMode = 'setup'): Promise<IdpProvider | undefined> {
  const doc = (await setupStore(state)).get();
  const p = mode === 'admin' ? doc.idpChange?.provider : doc.pending?.provider;
  return p && p.id === kind ? p : undefined;
}

/** #944: one live test link at a time, for setup or for an admin's provider change. */
export function issueSetupTestTicket(state: FactoryState, kind: IdpKind, returnOrigin: string, mode: SetupTestMode, t: number): { nonce: string; expiresAt: number } {
  const nonce = randomBytes(32).toString('base64url');
  const expiresAt = t + SETUP_TEST_TTL_MS;
  tickets.set(state, new Map([[nonce, { kind, returnOrigin, expiresAt, mode }]]));
  return { nonce, expiresAt };
}

/**
 * The end of a test sign-in. The IdP confirmed `email` (verified) through the pending provider. If it is the pending
 * admin: the provider goes live (added beside any existing ones on recovery), that person becomes an admin, and setup
 * locks; the caller then signs them in as usual. Otherwise the reason is kept for the setup page.
 */
export async function finishSetupTest(state: FactoryState, test: { returnOrigin: string; mode?: SetupTestMode }, email: string, p: IdpProvider, now = Date.now()): Promise<{ ok: boolean; location: string }> {
  if (test.mode === 'admin') return finishIdpChangeTest(state, test.returnOrigin, email, p, now);
  const store = await setupStore(state);
  const doc = store.get();
  const back = `${test.returnOrigin}/setup`;
  const stamp = new Date(now).toISOString();
  const pending = doc.pending;
  if (!pending || pending.provider.id !== p.id || !state.principals || !state.grants || !state.idpConfig) return { ok: false, location: back };
  if (email.toLowerCase() !== pending.adminEmail) {
    await store.put({ ...doc, lastTest: { at: stamp, outcome: 'mismatch', message: `The provider signed you in as ${email}, but the first admin is ${pending.adminEmail}. Sign in as that person, or change the admin email.` } }, 'service:setup-test');
    state.ledger.append({ timestamp: stamp, agentId: 'control-plane', type: 'action', action: `SETUP_TEST_MISMATCH:${p.id}`, actor: 'service:setup-test' });
    return { ok: false, location: back };
  }
  const current = state.idpConfig.get().providers.filter((x) => x.id !== pending.provider.id);
  const next: IdpConfigDoc = { providers: [...current, pending.provider] };
  await state.idpConfig.put(next, `oidc:${email}`);
  state.ledger.append({ timestamp: stamp, agentId: 'control-plane', type: 'action', action: `IDP_CONFIG_SET:${next.providers.map((x) => x.id).join('+')}`, actor: `oidc:${email}` });
  const adminId = await ensureAdmin({ principals: state.principals, grants: state.grants }, email, 'service:setup-test');
  state.ledger.append({ timestamp: stamp, agentId: 'control-plane', type: 'action', action: 'BOOTSTRAP_ADMIN', actor: 'service:setup-test', subject: adminId });
  state.bootstrapAdmin = 'bootstrapped';
  await store.put({ phase: 'locked', lockedAt: stamp }, 'service:setup-test');
  state.ledger.append({ timestamp: stamp, agentId: 'control-plane', type: 'action', action: doc.session?.recovery ? 'SETUP_RECOVERED' : 'SETUP_LOCKED', actor: `oidc:${email}`, subject: adminId });
  return { ok: true, location: `${test.returnOrigin}/` };
}

/**
 * E3-S1: a test sign-in that failed for a named cause. The cause, the refused host (if any) and a fixed sentence are kept
 * for the setup page (or the Sign-in providers view); the ledger gets the cause code only. Returns where to send the browser.
 */
export async function recordSetupTestFailure(state: FactoryState, test: { returnOrigin: string; mode?: SetupTestMode }, p: IdpProvider, f: SignInFailure, now = Date.now()): Promise<string> {
  const store = await setupStore(state);
  const doc = store.get();
  const stamp = new Date(now).toISOString();
  const extra = { cause: f.cause, ...(f.host ? { host: f.host } : {}) };
  if (test.mode === 'admin') {
    if (doc.idpChange?.provider.id === p.id) {
      await store.put({ ...doc, idpLastTest: { at: stamp, outcome: 'failed', kind: p.id, message: f.message, ...extra } }, 'service:idp-test');
      state.ledger.append({ timestamp: stamp, agentId: 'control-plane', type: 'action', action: `IDP_TEST_FAILED:${p.id}:${f.cause}`, actor: doc.idpChange.requestedBy });
    }
    return `${test.returnOrigin}${IDP_ADMIN_VIEW}`;
  }
  if (doc.pending?.provider.id === p.id) {
    await store.put({ ...doc, lastTest: { at: stamp, outcome: 'failed', message: f.message, ...extra } }, 'service:setup-test');
    state.ledger.append({ timestamp: stamp, agentId: 'control-plane', type: 'action', action: `SETUP_TEST_FAILED:${p.id}:${f.cause}`, actor: 'service:setup-test' });
  }
  return `${test.returnOrigin}/setup`;
}

/** POST /api/v1/setup/session/test: a one-use link that starts a sign-in through the pending provider. */
async function startSetupTest(state: FactoryState, store: SetupStore, req: http.IncomingMessage, res: http.ServerResponse, t: number): Promise<void> {
  const pending = store.get().pending;
  if (!pending) return json(res, 409, { error: 'no_pending_provider', message: 'Choose a sign-in provider first.' });
  const base = loginBaseOrigin(state);
  const returnOrigin = returnOriginOf(state, req);
  if (!base || !returnOrigin) return json(res, 503, { error: 'login_unconfigured', message: 'FACTORY_LOGIN_BASE_URL is required' });
  const { nonce, expiresAt } = issueSetupTestTicket(state, pending.provider.id, returnOrigin, 'setup', t);
  res.setHeader('cache-control', 'no-store');
  json(res, 200, { startUrl: `${base}/api/v1/auth/${pending.provider.id}/start?setup_test=${nonce}`, expiresAt: new Date(expiresAt).toISOString() });
}

/**
 * GET /api/v1/setup/state (anonymous), POST /api/v1/setup/claim (anonymous; the setup code is the credential),
 * GET and DELETE /api/v1/setup/session (the setup session cookie).
 */
export async function handleSetupFlowRoutes(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string, now: () => number = Date.now): Promise<boolean> {
  if (path === '/api/v1/setup/state' && req.method === 'GET') {
    const store = await setupStore(state);
    const doc = store.get();
    const phase = setupPhase(state, doc);
    const unfinished = setupProgress(phase) === 'unfinished';
    const digest = await loadSetupDigest(state);
    res.setHeader('cache-control', 'no-store');
    // A claimed, unfinished setup is not resumable from here: the page offers a new code unless the caller's cookie is a live session.
    json(res, 200, {
      state: phase,
      recoveryOpen: phase === 'locked' ? recoveryOpen(state, doc, digest, now()) : false,
      reissueCommand: reissueCommandFor(digest?.install),
      ...(unfinished ? { unfinished: true, resumable: Boolean(liveSession(req, doc, now())) } : {}),
    });
    return true;
  }

  if (path === '/api/v1/setup/claim') {
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method_not_allowed' });
      return true;
    }
    if (!wantsJson(req)) {
      json(res, 415, { error: 'unsupported_media_type', message: 'send application/json' });
      return true;
    }
    const t = now();
    const addr = clientAddress(req);
    const l = limitsFor(state, t);
    if (l.factory.length >= CLAIM_MAX_FAILURES || (l.byAddress.get(addr)?.length ?? 0) >= CLAIM_MAX_FAILURES_PER_ADDRESS) {
      res.setHeader('retry-after', String(Math.ceil(CLAIM_FAILURE_WINDOW_MS / 1000)));
      json(res, 429, { error: 'setup_rate_limited', message: 'Too many invalid codes. Wait 15 minutes and try again.' });
      return true;
    }
    let body: Record<string, unknown>;
    try {
      body = await readJson(req);
    } catch {
      json(res, 400, { error: 'invalid_request', message: 'body must be a JSON object' });
      return true;
    }
    const code = typeof body.code === 'string' ? body.code : '';
    const digest = await loadSetupDigest(state);
    if (!code || code.length > CODE_MAX || !digest || !setupCodeMatches(code, digest)) {
      l.factory.push(t);
      l.byAddress.set(addr, [...(l.byAddress.get(addr) ?? []), t]);
      json(res, 403, { error: 'invalid_setup_code', message: 'That code is not valid. Read it again with: factory setup code --deployment <id>' });
      return true;
    }
    // The caller holds the code, so the specific reason is safe to give.
    if (t >= Date.parse(digest.expiresAt)) {
      json(res, 410, { error: 'setup_code_expired', message: `This code expired. Issue a new one: ${reissueCommandFor(digest.install)}` });
      return true;
    }
    if (setupCodeConsumed(state, digest)) {
      const unfinished = setupProgress(setupPhase(state, (await setupStore(state)).get())) === 'unfinished';
      json(res, 409, { error: 'setup_code_used', message: unfinished ? `This code was already claimed by a setup that is not finished. Continue it in the browser that claimed it, or issue a new code: ${reissueCommandFor(digest.install)}` : `This code was already used. Issue a new one: ${reissueCommandFor(digest.install)}` });
      return true;
    }
    const store = await setupStore(state);
    const doc = store.get();
    const phase = setupPhase(state, doc);
    const recovery = phase === 'locked';
    if (recovery && !recoveryOpen(state, doc, digest, t)) {
      json(res, 409, { error: 'setup_locked', message: 'Setup is complete. Sign in, or issue a new code to recover: factory setup reissue --deployment <id>' });
      return true;
    }
    const stamp = new Date(t).toISOString();
    // Burn the code before anything else: a crash after this wastes the code, never leaves one that replays.
    state.ledger.append({ timestamp: stamp, agentId: 'control-plane', type: 'action', action: setupCodeConsumedAction(digest), actor: 'service:setup-code' });
    const secret = randomBytes(32).toString('base64url');
    const session: SetupSessionRecord = { sha256: sha(secret), issueId: digest.issueId, recovery, startedAt: stamp, lastSeenAt: stamp };
    // A reissued code replaces the session and keeps any provider and admin already saved. Recovery after lock starts with none, because the lock cleared them.
    const next: SetupDoc = {
      ...doc,
      phase: recovery ? 'locked' : doc.pending ? 'verifying' : 'claimed',
      session,
    };
    await store.put(next, 'service:setup-code');
    state.ledger.append({ timestamp: stamp, agentId: 'control-plane', type: 'action', action: recovery ? 'SETUP_RECOVERY_CLAIMED' : 'SETUP_CLAIMED', actor: 'service:setup-code' });
    res.setHeader('set-cookie', setupCookie(secret, Math.floor(SETUP_ABSOLUTE_MS / 1000)));
    res.setHeader('cache-control', 'no-store');
    json(res, 200, sessionBody(state, next, session, req));
    return true;
  }

  if (path === '/api/v1/setup/session') {
    const store = await setupStore(state);
    const doc = store.get();
    const t = now();
    const s = liveSession(req, doc, t);
    if (req.method === 'GET') {
      if (!s) {
        json(res, 401, { error: 'no_setup_session', message: 'Enter the setup code to continue.' });
        return true;
      }
      await touchSession(state, store, t);
      res.setHeader('cache-control', 'no-store');
      json(res, 200, sessionBody(state, store.get(), store.get().session ?? s, req));
      return true;
    }
    if (req.method === 'DELETE') {
      if (s) {
        await store.put({ ...doc, session: undefined }, 'service:setup-session');
        state.ledger.append({ timestamp: new Date(t).toISOString(), agentId: 'control-plane', type: 'action', action: 'SETUP_SESSION_ENDED', actor: 'service:setup-session' });
      }
      res.setHeader('set-cookie', setupCookie('', 0));
      json(res, 200, { ended: Boolean(s) });
      return true;
    }
    json(res, 405, { error: 'method_not_allowed' });
    return true;
  }
  if (path === '/api/v1/setup/session/provider') {
    if (req.method !== 'PUT') {
      json(res, 405, { error: 'method_not_allowed' });
      return true;
    }
    if (!wantsJson(req)) {
      json(res, 415, { error: 'unsupported_media_type', message: 'send application/json' });
      return true;
    }
    const store = await setupStore(state);
    const t = now();
    const s = liveSession(req, store.get(), t);
    if (!s) {
      json(res, 401, { error: 'no_setup_session', message: 'Enter the setup code to continue.' });
      return true;
    }
    await putPendingProvider(state, store, req, res, s, t);
    return true;
  }
  if (path === '/api/v1/setup/session/test') {
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method_not_allowed' });
      return true;
    }
    if (!wantsJson(req)) {
      json(res, 415, { error: 'unsupported_media_type', message: 'send application/json' });
      return true;
    }
    const store = await setupStore(state);
    const t = now();
    if (!liveSession(req, store.get(), t)) {
      json(res, 401, { error: 'no_setup_session', message: 'Enter the setup code to continue.' });
      return true;
    }
    await startSetupTest(state, store, req, res, t);
    return true;
  }
  return false;
}
