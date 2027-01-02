/**
 * Keymaster connections API (DESIGN_AUTHORITY.md §6.11 K1–K4).
 *
 *   GET  /api/v1/connections/:agentId/:provider/start?scopes=…   admin → 302 to the provider's consent page (K2)
 *   GET  /api/v1/connections/:provider/callback?code&state        provider redirect; the signed state is the auth
 *   POST /api/v1/connections/:agentId/:provider/import           admin: import an existing authorized-user credential
 *   GET  /api/v1/connections/:agentId                             viewer: connections, scopes, status (never tokens)
 *   POST /api/v1/gatekeeper-egress/connections/token                        gatekeeper-egress only: access token for a live run (K3/K4)
 *   POST /api/v1/gatekeeper-egress/subscriptions/token                      gatekeeper-egress only: access token for a model subscription connection (M5(6))
 */
import http from 'node:http';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { ConnectionKeymaster, grantSecretName, type Grant, type OAuthClient, type UserOAuthProvider } from '@beercanlabs/factory-keymaster';
import { requirePrivilege, json, readJson, type FactoryState } from './app.js';
import { browserSessionOrigin, knownFactoryOrigins, requestHttpsOrigin } from './browser-origin.js';
import { isTerminal } from '@beercanlabs/factory-property-manager';
import { invalidateCredentials } from './credentials.js';
import { getSubscriptions } from './subscriptions.js';

const STATE_TTL_MS = 10 * 60 * 1000;
const SLUG = /^[a-z0-9][a-z0-9_-]*$/i;

export function getConnections(state: FactoryState): ConnectionKeymaster {
  if (!state.connections) {
    state.connections = new ConnectionKeymaster({
      providers: state.providers,
      ledger: state.ledger,
      secretValues: state.secretValues,
      getProvider: (name) => state.systems?.getConnectionProvider(name),
    });
  } else if (!state.connections.hasProviderResolver()) {
    state.connections.setProviderResolver((name) => state.systems?.getConnectionProvider(name));
  }
  return state.connections;
}

/** The factory's public origin (e.g. https://api.example.com); set by the landing zone. Never hard-coded. */
function publicBase(state: FactoryState): string | undefined {
  return state.publicBaseUrl?.replace(/\/$/, '') || undefined;
}

/**
 * The host a person's browser will send factory_session to. Connect links use this, not the API public base:
 * the session cookie is host-only, so a link on the API host is opened with no session and consent never starts.
 */
function sessionBase(state: FactoryState): string | undefined {
  return browserSessionOrigin(state);
}

/** A provider an agent can be connected to by a person's consent. */
function agentProvider(state: FactoryState, provider: string): UserOAuthProvider | undefined {
  const def = state.systems?.getConnectionProvider(provider);
  return def?.kind === 'oauth-user' && !def.forAddon ? def : undefined;
}

export function connectUrl(state: FactoryState, agentId: string, provider: string): string | undefined {
  if (!agentProvider(state, provider)) return undefined;
  const path = `/api/v1/connections/${encodeURIComponent(agentId)}/${encodeURIComponent(provider)}/start`;
  const base = sessionBase(state);
  return base ? `${base}${path}` : path;
}

const callbackUrl = (base: string, provider: string) => `${base}/api/v1/connections/${provider}/callback`;

/** The agent's credentials page on the host that holds the browser session (K5.3). */
export function consoleCredentialsUrl(state: FactoryState, agentId: string): string | undefined {
  const base = sessionBase(state);
  return base ? `${base}/?view=credentials&agent=${encodeURIComponent(agentId)}` : undefined;
}

function browserNavigation(req: http.IncomingMessage): boolean {
  const mode = String(req.headers['sec-fetch-mode'] ?? '').toLowerCase();
  if (mode === 'navigate' || mode === 'nested-navigate') return true;
  return String(req.headers.accept ?? '').toLowerCase().includes('text/html');
}

/**
 * A browser opened consent start on a factory host that will not receive the session cookie.
 * Send it to the same path on the session host. A caller that already presented a credential,
 * and a non-browser client, stay here and get the normal answer. The destination host comes
 * only from factory configuration.
 */
function bounceToSessionHost(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, agentId: string, provider: string, url: URL): boolean {
  const sessionHost = sessionBase(state);
  const here = requestHttpsOrigin(req);
  if (!sessionHost || !here || here === sessionHost) return false;
  if (!knownFactoryOrigins(state).has(here)) return false;
  if (req.headers.authorization || /(?:^|;\s*)factory_session=/.test(String(req.headers.cookie ?? ''))) return false;
  if (!browserNavigation(req)) return false;
  if (!SLUG.test(agentId) || !SLUG.test(provider)) return false;
  const dest = new URL(`/api/v1/connections/${encodeURIComponent(agentId)}/${encodeURIComponent(provider)}/start`, sessionHost);
  const scopes = url.searchParams.get('scopes');
  if (scopes !== null) dest.searchParams.set('scopes', scopes);
  res.writeHead(302, { Location: dest.toString(), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  res.end();
  return true;
}

/** Why a consent flow cannot start on this factory, or undefined when it can. */
export function consentUnavailable(state: FactoryState): string | undefined {
  if (!publicBase(state)) return 'FACTORY_PUBLIC_BASE_URL is not configured';
  if (!stateKey(state)) return 'no factory signing key is configured';
  return undefined;
}

// ---- signed consent state ----------------------------------------------------------------------

type ConsentState = { agentId: string; provider: string; scopes: string[]; actor: string; nonce: string; exp: number; owner?: string; ownerType?: 'org' | 'user'; migrate?: boolean; replace?: boolean; signIn?: { redirectUri: string; request: unknown } };

function stateKey(state: FactoryState): Buffer | undefined {
  const key = state.connectionStateKey ?? state.callbacks.signingKey;
  // Domain-separated from the key's other uses (callback signatures).
  return key ? createHmac('sha256', key).update('factory:keymaster:connection-state:v1').digest() : undefined;
}

export function signConsentState(key: Buffer, payload: ConsentState): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`;
}

export function verifyConsentState(key: Buffer, token: string, now = Date.now()): ConsentState | undefined {
  const [body, sig, extra] = token.split('.');
  if (!body || !sig || extra !== undefined) return undefined;
  const want = createHmac('sha256', key).update(body).digest();
  const got = Buffer.from(sig, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return undefined;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as ConsentState;
    if (typeof p.exp !== 'number' || p.exp < now) return undefined;
    if (typeof p.agentId !== 'string' || typeof p.provider !== 'string' || !Array.isArray(p.scopes) || typeof p.nonce !== 'string') return undefined;
    return p;
  } catch {
    return undefined;
  }
}

/** Consent states already redeemed (replay protection), kept until they would have expired anyway. */
const usedNonces = new Map<string, number>();
function redeem(nonce: string, exp: number): boolean {
  const now = Date.now();
  for (const [n, e] of usedNonces) if (e < now) usedNonces.delete(n);
  if (usedNonces.has(nonce)) return false;
  usedNonces.set(nonce, exp);
  return true;
}

/** The provider's consent page for this client, return address and signed state. */
function consentPage(def: UserOAuthProvider, client: OAuthClient, redirectUri: string, signed: string, more: Record<string, string>): string {
  const consent = new URL(def.authUrl);
  for (const [k, v] of Object.entries({ client_id: client.client_id, redirect_uri: redirectUri, state: signed, ...more, ...def.authParams })) consent.searchParams.set(k, v);
  return consent.toString();
}

// ---- a person's sign-in for one request (GAP-572; K1, K2, S1, AS5) -------------------------------

/**
 * The same consent as above, for a person and not for an agent. They start it in an add-on, the provider sends them back
 * to that add-on's page on the factory's address, and the add-on hands the code to the factory. The token serves one
 * request and is then revoked and forgotten: nothing is stored.
 */
export type SignIn = ConsentState & { signIn: { redirectUri: string; request: unknown } };

/** The PKCE verifier follows from the factory's key and the state's nonce, so it is neither stored nor sent anywhere. */
const verifierOf = (key: Buffer, nonce: string) => createHmac('sha256', key).update(`pkce:${nonce}`).digest('base64url');

/** What the person agrees to is in the signed state, so nothing in it can change later. */
export function startSignIn(
  state: FactoryState,
  def: UserOAuthProvider,
  client: OAuthClient,
  who: { agentId: string; actor: string },
  signIn: SignIn['signIn'],
): { authorizeUrl: string; state: string } | undefined {
  const key = stateKey(state);
  if (!key || !def.forAddon) return undefined;
  const nonce = randomUUID();
  const signed = signConsentState(key, { ...who, provider: def.provider, scopes: [], nonce, exp: Date.now() + STATE_TTL_MS, signIn });
  const challenge = createHash('sha256').update(verifierOf(key, nonce)).digest('base64url');
  return { authorizeUrl: consentPage(def, client, signIn.redirectUri, signed, { code_challenge: challenge, code_challenge_method: 'S256' }), state: signed };
}

export function readSignIn(state: FactoryState, provider: string, signed: unknown): SignIn | undefined {
  const key = stateKey(state);
  const parsed = key && typeof signed === 'string' ? verifyConsentState(key, signed) : undefined;
  return parsed?.signIn && parsed.provider === provider ? (parsed as SignIn) : undefined;
}

/** One sign-in that is being used. `end` revokes the token and records it, once. */
type InUse = { signIn: SignIn; over: Promise<void>; end?: () => Promise<void>; recorded?: boolean };
const inUse = new WeakMap<FactoryState, Set<InUse>>();
const stopping = new WeakSet<FactoryState>();

/** False once this process is ending or handing over (LG1). */
export const takesSignIns = (state: FactoryState): boolean => !stopping.has(state);

/** The rows of one sign-in carry its id: SIGN_IN_TOKEN_ISSUED is closed by _REVOKED or _NOT_REVOKED. */
function tokenRow(state: FactoryState, it: InUse, what: 'ISSUED' | 'REVOKED' | 'NOT_REVOKED'): void {
  const { agentId, actor, provider, nonce } = it.signIn;
  if (what !== 'ISSUED') it.recorded = true;
  state.ledger.append({ timestamp: new Date().toISOString(), agentId, type: 'action', action: `SIGN_IN_TOKEN_${what}`, actor, provider, requestId: nonce });
}

/**
 * Exchanges the code, once, and lends the token to `use`. Whatever happens there, `revoke` ends the token at the
 * provider and the factory forgets it. A token that could not be ended stays in the redaction set until a restart.
 */
export async function withSignIn<T>(
  state: FactoryState,
  signIn: SignIn,
  code: string,
  use: (token: string) => Promise<T>,
  revoke: (client: OAuthClient, token: string) => Promise<boolean>,
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  const key = stateKey(state);
  if (stopping.has(state)) return { ok: false, error: 'stopping' };
  if (!key || !redeem(signIn.nonce, signIn.exp)) return { ok: false, error: 'state_used' };
  let over!: () => void;
  const it: InUse = { signIn, over: new Promise((r) => (over = r)) };
  const all = inUse.get(state) ?? new Set<InUse>();
  inUse.set(state, all.add(it));
  try {
    const km = getConnections(state);
    const out = await km.exchangeCode(signIn.provider, { code, redirectUri: signIn.signIn.redirectUri, codeVerifier: verifierOf(key, signIn.nonce) });
    if (!out.ok) return out;
    const token = out.accessToken!;
    let ended: Promise<void> | undefined;
    it.end = () =>
      (ended ??= (async () => {
        const client = await km.oauthClient(out.clientRef).catch(() => undefined);
        const gone = Boolean(client && (await revoke(client, token).catch(() => false)));
        if (gone) km.forget(token, out.refreshToken);
        if (!it.recorded) tokenRow(state, it, gone ? 'REVOKED' : 'NOT_REVOKED');
      })());
    try {
      tokenRow(state, it, 'ISSUED');
      return stopping.has(state) ? { ok: false, error: 'stopping' } : { ok: true, value: await use(token) };
    } finally {
      await it.end();
    }
  } finally {
    all.delete(it);
    over();
  }
}

/**
 * Before this process ends or stops being the writer: takes no more sign-ins, ends the tokens in use, and records each one
 * it could not end within `ms`. Work that is cut short this way can be done again.
 */
export async function endSignIns(state: FactoryState, ms: number): Promise<void> {
  stopping.add(state);
  const open = [...(inUse.get(state) ?? [])];
  let timer: NodeJS.Timeout | undefined;
  // One whose code is still being exchanged ends itself as soon as it has a token.
  await Promise.race([Promise.allSettled(open.map((it) => (it.end ? it.end() : it.over))), new Promise((r) => (timer = setTimeout(r, ms)))]);
  clearTimeout(timer);
  for (const it of open) {
    if (it.recorded || !inUse.get(state)!.has(it)) continue;
    try {
      tokenRow(state, it, 'NOT_REVOKED');
    } catch (err) {
      console.error(`[connections] a sign-in token at ${it.signIn.provider} was not revoked, and that could not be recorded: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

// ---- helpers -----------------------------------------------------------------------------------

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function page(res: http.ServerResponse, status: number, title: string, message: string, link?: { href: string; text: string }) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  const back = link ? `<p><a href="${esc(link.href)}">${esc(link.text)}</a></p>` : '';
  res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title></head>` +
    `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1>${esc(title)}</h1><p>${esc(message)}</p>${back}</body></html>`);
}

const backLink = (state: FactoryState, agentId: string) => {
  const href = consoleCredentialsUrl(state, agentId);
  return href ? { href, text: 'Back to this agent\'s credentials' } : undefined;
};

function parseScopes(raw: string | null): string[] {
  return raw ? [...new Set(raw.split(/[\s,]+/).filter(Boolean))] : [];
}

/**
 * Connections an agent needs (K1, K5, SK2): cartridge or repository declarations, plus connections required by
 * skills the agent has adopted. A skill requirement is a request shown for consent, never a route grant (SK3, E7).
 */
export async function effectiveConnections(state: FactoryState, agentId: string): Promise<Array<{ provider: string; scopes: string[] }>> {
  const byProvider = new Map<string, string[]>();
  const add = (provider: string, scopes: readonly string[] | undefined) => {
    const current = byProvider.get(provider) ?? [];
    for (const scope of scopes ?? []) {
      if (scope && !current.includes(scope)) current.push(scope);
    }
    byProvider.set(provider, current);
  };
  for (const c of state.agents.get(agentId)?.connections ?? []) add(c.provider, c.scopes);
  const adopted = state.configs?.current(agentId)?.skills ?? [];
  if (adopted.length) {
    // Loaded at call time so connections.ts does not import the skill registry during startup.
    const { skillRegistry } = await import('./skills.js');
    const registry = skillRegistry(state);
    for (const skill of adopted) {
      const rec = registry.get(skill.id, skill.version);
      for (const c of rec?.manifest?.requires?.connections ?? []) add(c.provider, c.scopes);
    }
  }
  return [...byProvider.entries()].map(([provider, scopes]) => ({ provider, scopes }));
}

async function declaredScopes(state: FactoryState, agentId: string, provider: string): Promise<string[]> {
  return (await effectiveConnections(state, agentId)).find((c) => c.provider === provider)?.scopes ?? [];
}

// ---- routes ------------------------------------------------------------------------------------

/** Handles the connections API. Returns false when the path is not one of its routes. */
export async function handleConnections(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://factory.local');

  if (path === '/api/v1/gatekeeper-egress/connections/token' && req.method === 'POST') {
    await tokenForGatekeeperEgress(state, req, res);
    return true;
  }

  if (path === '/api/v1/gatekeeper-egress/subscriptions/token' && req.method === 'POST') {
    await subscriptionTokenForGatekeeperEgress(state, req, res);
    return true;
  }

  const cb = path.match(/^\/api\/v1\/connections\/([a-z0-9-]+)\/callback$/i);
  if (cb && req.method === 'GET') {
    await callback(state, res, cb[1], url);
    return true;
  }

  const start = path.match(/^\/api\/v1\/connections\/([^/]+)\/([^/]+)\/start$/);
  if (start && req.method === 'GET') {
    const [agentId, provider] = [decodeURIComponent(start[1]), decodeURIComponent(start[2])];
    if (bounceToSessionHost(state, req, res, agentId, provider, url)) return true;
    const principal = await requirePrivilege(req, res, state, 'connections.start', { agentId });
    if (!principal) return true;
    const def = agentProvider(state, provider);
    if (!def) return json(res, 404, { error: 'unknown_provider', provider }), true;
    if (!state.agents.has(agentId)) return json(res, 404, { error: 'not_found' }), true;
    // The provider redirect_uri stays on the public base. That URL is what the provider was registered with.
    // The callback does not need the browser session: the signed state is the authorization.
    const base = publicBase(state);
    const key = stateKey(state);
    if (!base || !key) return json(res, 503, { error: 'connections_unconfigured', message: 'FACTORY_PUBLIC_BASE_URL and a factory signing key are required' }), true;
    const scopes = url.searchParams.has('scopes') ? parseScopes(url.searchParams.get('scopes')) : await declaredScopes(state, agentId, provider);
    if (!scopes.length) return json(res, 400, { error: 'scopes_required', message: `no scopes given and ${agentId} declares none for ${provider}` }), true;
    const client = await getConnections(state).oauthClient(def.clientSecret);
    if (!client) return json(res, 503, { error: 'oauth_client_unconfigured', secret: def.clientSecret }), true;
    const signed = signConsentState(key, { agentId, provider, scopes, actor: principal.actor, nonce: randomUUID(), exp: Date.now() + STATE_TTL_MS });
    const consent = consentPage(def, client, callbackUrl(base, provider), signed, { response_type: 'code', scope: scopes.join(' ') });
    state.ledger.append({ timestamp: new Date().toISOString(), agentId, type: 'action', action: 'CONNECTION_CONSENT_STARTED', actor: principal.actor, provider, scopes });
    res.writeHead(302, { Location: consent, 'Cache-Control': 'no-store' });
    res.end();
    return true;
  }

  const imp = path.match(/^\/api\/v1\/connections\/([^/]+)\/([^/]+)\/import$/);
  if (imp && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'connections.import', { agentId: decodeURIComponent(imp[1]) });
    if (!principal) return true;
    await importGrant(state, res, decodeURIComponent(imp[1]), decodeURIComponent(imp[2]), await readJson(req), principal.actor);
    return true;
  }

  const list = path.match(/^\/api\/v1\/connections\/([^/]+)$/);
  if (list && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'connections.read'))) return true;
    const agentId = decodeURIComponent(list[1]);
    const agent = state.agents.get(agentId);
    if (!agent) return json(res, 404, { error: 'not_found' }), true;
    const declared = await effectiveConnections(state, agentId);
    const providers = [
      ...new Set([
        ...(state.systems?.getConnectionProviders().map((p) => p.provider) ?? []),
        ...declared.map((c) => c.provider),
      ]),
    ];
    const connections = await getConnections(state).listGrants(agentId, providers);
    json(res, 200, {
      agentId,
      declared,
      connections: connections.map((c) => {
        const url = connectUrl(state, agentId, c.provider);
        return {
          ...c,
          ...(c.status === 'needs_reconsent' && url ? { connectUrl: url } : {}),
        };
      }),
    });
    return true;
  }

  return false;
}

async function callback(state: FactoryState, res: http.ServerResponse, provider: string, url: URL) {
  const key = stateKey(state);
  const base = publicBase(state);
  const def = agentProvider(state, provider);
  if (!key || !base || !def) return page(res, 404, 'Not found', 'Unknown connection provider.');
  const parsed = verifyConsentState(key, url.searchParams.get('state') ?? '');
  if (!parsed || parsed.provider !== provider) {
    state.ledger.append({ timestamp: new Date().toISOString(), agentId: 'unknown', type: 'action', action: 'CONNECTION_CALLBACK_REJECTED', actor: 'anonymous', provider });
    return page(res, 400, 'Connection failed', 'This link is invalid or has expired. Start again from the factory.');
  }
  if (url.searchParams.get('error')) {
    state.ledger.append({ timestamp: new Date().toISOString(), agentId: parsed.agentId, type: 'action', action: 'CONNECTION_CONSENT_DECLINED', actor: parsed.actor, provider });
    return page(res, 400, 'Connection not made', `${def.provider} did not grant access. Nothing was changed.`, backLink(state, parsed.agentId));
  }
  const code = url.searchParams.get('code');
  if (!code) return page(res, 400, 'Connection failed', 'The provider did not return an authorization code.');
  if (!redeem(parsed.nonce, parsed.exp)) return page(res, 400, 'Connection failed', 'This link was already used. Start again from the factory.');
  if (!state.agents.has(parsed.agentId)) return page(res, 404, 'Connection failed', 'That agent no longer exists.');

  const km = getConnections(state);
  const out = await km.exchangeCode(provider, { code, redirectUri: callbackUrl(base, provider) });
  if (!out.ok) {
    state.ledger.append({ timestamp: new Date().toISOString(), agentId: parsed.agentId, type: 'action', action: 'CONNECTION_CALLBACK_FAILED', actor: parsed.actor, provider });
    return page(res, 502, 'Connection failed', `The token exchange failed (${out.error}). Start again from the factory.`, backLink(state, parsed.agentId));
  }
  const grant: Grant = {
    provider,
    clientRef: out.clientRef,
    refreshToken: out.refreshToken,
    scopes: out.scopes.length ? out.scopes : parsed.scopes,
    accessToken: out.accessToken,
    expiresAt: out.expiresAt,
    obtainedAt: new Date().toISOString(),
    grantedBy: parsed.actor,
    status: 'active',
  };
  await km.saveGrant(parsed.agentId, grant);
  invalidateCredentials(state);
  // K2: who granted what, and when. Never tokens.
  state.ledger.append({ timestamp: grant.obtainedAt, agentId: parsed.agentId, type: 'action', action: 'CONNECTION_GRANTED', actor: parsed.actor, provider, scopes: grant.scopes });
  const agentName = state.agents.get(parsed.agentId)?.name ?? parsed.agentId;
  const back = backLink(state, parsed.agentId);
  page(res, 200, `Connected ${PROVIDER_NAMES[def.provider] ?? def.provider} for ${agentName}`, back ? 'The grant is stored with the Keymaster.' : 'You can close this window.', back);
}

const PROVIDER_NAMES: Record<string, string> = { google: 'Google', linkedin: 'LinkedIn' };

type AuthorizedUser = { client_id?: string; client_secret?: string; refresh_token?: string; scopes?: string[] | string; scope?: string; token_uri?: string };

async function importGrant(state: FactoryState, res: http.ServerResponse, agentId: string, provider: string, body: Record<string, unknown>, actor: string) {
  const def = agentProvider(state, provider);
  if (!def) return json(res, 404, { error: 'unknown_provider', provider });
  if (!state.agents.has(agentId) || !SLUG.test(agentId)) return json(res, 404, { error: 'not_found' });
  const secretRef = typeof body.secretRef === 'string' ? body.secretRef : undefined;
  const clientSecretRef = typeof body.clientSecretRef === 'string' ? body.clientSecretRef : undefined;
  if (!secretRef) return json(res, 400, { error: 'secretRef required' });
  const km = getConnections(state);
  const raw = await km.readSecret(secretRef);
  if (!raw) return json(res, 404, { error: 'secret_not_found', secretRef });
  let cred: AuthorizedUser;
  try {
    cred = JSON.parse(raw) as AuthorizedUser;
  } catch {
    return json(res, 400, { error: 'secret_not_json', secretRef });
  }
  if (typeof cred.refresh_token !== 'string' || !cred.refresh_token) return json(res, 400, { error: 'no_refresh_token', secretRef });
  if (cred.token_uri && new URL(cred.token_uri).hostname !== new URL(def.tokenUrl).hostname) return json(res, 400, { error: 'token_uri_mismatch' });
  const scopes = Array.isArray(cred.scopes) ? cred.scopes : typeof cred.scopes === 'string' ? parseScopes(cred.scopes) : parseScopes(cred.scope ?? null);

  // The refresh token is bound to the client that issued it; keep that client as a Keymaster-held app credential.
  let clientRef: string;
  if (clientSecretRef) {
    if (!(await km.oauthClient(clientSecretRef))) return json(res, 400, { error: 'client_secret_not_found', clientSecretRef });
    clientRef = clientSecretRef;
  } else {
    if (!cred.client_id || !cred.client_secret) return json(res, 400, { error: 'no_client', message: 'the credential has no client_id/client_secret; pass clientSecretRef' });
    const existing = await km.oauthClient(def.clientSecret);
    const client = JSON.stringify({ client_id: cred.client_id, client_secret: cred.client_secret });
    if (!existing) {
      await km.writeSecret(def.clientSecret, client);
      clientRef = def.clientSecret;
    } else if (existing.client_id === cred.client_id) {
      clientRef = def.clientSecret;
    } else {
      clientRef = `${grantSecretName(agentId, provider)}-client`;
      await km.writeSecret(clientRef, client);
    }
  }
  const grant: Grant = { provider, clientRef, refreshToken: cred.refresh_token, scopes, obtainedAt: new Date().toISOString(), grantedBy: actor, status: 'active' };
  await km.saveGrant(agentId, grant);
  invalidateCredentials(state);
  state.ledger.append({ timestamp: grant.obtainedAt, agentId, type: 'action', action: 'CONNECTION_IMPORTED', actor, provider, scopes });
  json(res, 201, { agentId, ...ConnectionKeymaster.view(grant), clientRef });
}

async function tokenForGatekeeperEgress(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse) {
  const principal = await requirePrivilege(req, res, state, 'egress.connections.token');
  if (!principal) return;
  // Only the gatekeeper-egress injects tokens (K3): `egress.connections.token` is exclusive, an admin token is not enough.
  const b = await readJson(req);
  const runId = typeof b.runId === 'string' ? b.runId : undefined;
  const agentId = typeof b.agentId === 'string' ? b.agentId : undefined;
  const connection = typeof b.connection === 'string' ? b.connection : undefined;
  const scopes = Array.isArray(b.scopes) ? b.scopes.filter((s): s is string => typeof s === 'string') : [];
  if (!runId || !agentId || !connection) return json(res, 400, { error: 'runId, agentId, connection required' });
  const run = state.runs.get(runId);
  if (!run || run.agentId !== agentId || isTerminal(run.state)) return json(res, 403, { error: 'run_not_live' });
  const def = state.systems?.getConnectionProvider(connection);
  if (!def) return json(res, 400, { error: 'unknown_connection', connection });
  const out = await getConnections(state).accessToken(agentId, connection, scopes);
  if (out.ok) return json(res, 200, { accessToken: out.accessToken, expiresAt: out.expiresAt });
  if (out.error === 'needs_reconsent') {
    invalidateCredentials(state); // the grant just changed state; owners must see it now (K4)
    const url = connectUrl(state, agentId, out.provider);
    return json(res, 428, { error: 'needs_reconsent', provider: out.provider, ...(url ? { connectUrl: url } : {}) });
  }
  console.error(`[keymaster] ${agentId}/${connection}: ${out.error}: ${out.message}`);
  return json(res, out.error === 'connection_unavailable' ? 502 : 503, { error: out.error });
}

/**
 * M5(6): the access token of a subscription connection, for the gatekeeper-egress to send to the template's inference host.
 * The connection is the factory's, not an agent's, so no run is involved (a probe or a discovery has none). The reply names
 * the connection's template so the egress takes the host and headers from the reviewed template, never from the catalog.
 * A grant that needs re-consent is reported as such and is never refreshed again (428); no token is ever logged.
 */
async function subscriptionTokenForGatekeeperEgress(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse) {
  const principal = await requirePrivilege(req, res, state, 'egress.connections.token');
  if (!principal) return;
  const b = await readJson(req);
  const connection =
    typeof b.connection === 'string' && b.connection
      ? b.connection
      : typeof b.id === 'string' && b.id
        ? b.id
        : undefined;
  if (!connection) return json(res, 400, { error: 'connection required' });
  const invalidate = b.invalidate === true;
  const km = getSubscriptions(state);
  const view = await km.get(connection);
  if (!view) return json(res, 404, { error: 'unknown_connection', connection });
  const out = await km.accessToken(connection, invalidate ? { invalidate: true } : undefined);
  if (out.ok) {
    return json(res, 200, {
      accessToken: out.accessToken,
      expiresAt: out.expiresAt,
      templateId: view.templateId,
      provider: view.provider,
      ...(out.accountId ? { accountId: out.accountId } : {}),
    });
  }
  if (out.error === 'needs_reconsent') return json(res, 428, { error: 'needs_reconsent', connection, reason: out.reason });
  console.error(`[keymaster] subscription ${connection}: ${out.error}`);
  return json(res, out.error === 'connection_unavailable' ? 502 : 404, { error: out.error });
}
