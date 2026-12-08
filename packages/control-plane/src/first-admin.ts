import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { json, readJson, type FactoryState } from './app.js';
import { validateIdpConfig } from './idp-config.js';
import { activeHumanAdmins, ensureAdmin, recoveryRunbookRef } from './recover.js';

/**
 * First-admin setup (#865). A fresh install has no admin and no sign-in provider. The installer mints a one-time
 * bootstrap token, gives the factory only its SHA-256 and an expiry (`FACTORY_BOOTSTRAP_TOKEN_SHA256`,
 * `FACTORY_BOOTSTRAP_TOKEN_EXPIRES_AT`), and presents the token once to `POST /api/v1/setup/bootstrap`. That call
 * creates the first admin's principal and fleet admin grant (and the sign-in providers, while none exist). It returns
 * no credential: the admin then signs in through the factory login page like anyone else.
 *
 * The token works once (the use is a ledger row, so it also survives a restart), only before it expires, and only
 * while no active human admin exists. Once an admin exists the route is closed; the way back in is the cloud-credential
 * recovery runbook (`recoverLockout`), never this route.
 */

export const BOOTSTRAP_MAX_FAILURES = 5;
export const BOOTSTRAP_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const TOKEN_MAX = 256;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export type BootstrapTokenConfig = { sha256: string; expiresAt: string };

/** Reads the token digest and expiry from the environment. Anything malformed means "no token": the route stays closed. */
export function bootstrapTokenFromEnv(env: NodeJS.ProcessEnv = process.env): BootstrapTokenConfig | undefined {
  const sha256 = (env.FACTORY_BOOTSTRAP_TOKEN_SHA256 ?? '').trim().toLowerCase();
  const expiresAt = (env.FACTORY_BOOTSTRAP_TOKEN_EXPIRES_AT ?? '').trim();
  if (!SHA256_HEX.test(sha256) || !expiresAt || Number.isNaN(Date.parse(expiresAt))) return undefined;
  return { sha256, expiresAt: new Date(expiresAt).toISOString() };
}

const consumedAction = (sha256: string) => `BOOTSTRAP_TOKEN_CONSUMED:${sha256.slice(0, 16)}`;

function tokenConsumed(state: FactoryState, sha256: string): boolean {
  const action = consumedAction(sha256);
  return state.ledger.query().some((e) => e.action === action);
}

const failures = new WeakMap<FactoryState, number[]>();

function tooManyFailures(state: FactoryState, now: number): boolean {
  const recent = (failures.get(state) ?? []).filter((t) => now - t < BOOTSTRAP_FAILURE_WINDOW_MS);
  failures.set(state, recent);
  return recent.length >= BOOTSTRAP_MAX_FAILURES;
}

function digestMatches(token: string, expectedHex: string): boolean {
  const got = createHash('sha256').update(token, 'utf8').digest();
  const want = Buffer.from(expectedHex, 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

const EMAIL = /^[^@\s]{1,64}@[^@\s]{1,255}$/;

/** POST /api/v1/setup/bootstrap. Anonymous by design: the one-time token is the credential. */
export async function handleBootstrapRoute(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string, now: () => number = Date.now): Promise<boolean> {
  if (path !== '/api/v1/setup/bootstrap') return false;
  if (req.method !== 'POST') {
    json(res, 405, { error: 'method_not_allowed' });
    return true;
  }
  const cfg = state.bootstrapToken;
  if (!cfg || !state.principals || !state.grants) {
    // No token configured (every deployment after first-admin setup): the route does not exist.
    json(res, 404, { error: 'not_found' });
    return true;
  }
  const t = now();
  if (tooManyFailures(state, t)) {
    res.setHeader('retry-after', String(Math.ceil(BOOTSTRAP_FAILURE_WINDOW_MS / 1000)));
    json(res, 429, { error: 'bootstrap_locked', message: 'Too many invalid bootstrap attempts. Wait, or re-run the installer for a new token.' });
    return true;
  }
  let body: Record<string, unknown>;
  try {
    body = await readJson(req);
  } catch {
    json(res, 400, { error: 'invalid_request', message: 'body must be a JSON object' });
    return true;
  }
  const token = typeof body.token === 'string' ? body.token : '';
  if (!token || token.length > TOKEN_MAX || !digestMatches(token, cfg.sha256)) {
    failures.set(state, [...(failures.get(state) ?? []), t]);
    json(res, 403, { error: 'invalid_bootstrap_token' });
    return true;
  }
  // From here the caller holds the token, so the specific reason is safe to give.
  if (t >= Date.parse(cfg.expiresAt)) {
    json(res, 410, { error: 'bootstrap_token_expired', message: 'Re-run the installer to mint a new bootstrap token.' });
    return true;
  }
  if (tokenConsumed(state, cfg.sha256)) {
    json(res, 409, { error: 'bootstrap_token_used', message: 'This bootstrap token was already used.' });
    return true;
  }
  if (activeHumanAdmins(state.grants).length > 0) {
    json(res, 409, { error: 'bootstrap_closed', message: 'An admin already exists. Recovery needs cloud credentials.', recoveryRunbook: recoveryRunbookRef() });
    return true;
  }
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  if (!EMAIL.test(email)) {
    json(res, 400, { error: 'invalid_request', message: 'email is required' });
    return true;
  }
  let providers: ReturnType<typeof validateIdpConfig> | undefined;
  if (body.idps !== undefined) {
    providers = validateIdpConfig({ providers: body.idps });
    if (!providers.ok) {
      json(res, 400, { error: 'invalid_idp_config', message: providers.error });
      return true;
    }
  }
  const stamp = () => new Date(now()).toISOString();
  // Burn the token first. A crash between the two writes wastes the token (the installer mints another) and never
  // leaves a token that can be replayed.
  state.ledger.append({ timestamp: stamp(), agentId: 'control-plane', type: 'action', action: consumedAction(cfg.sha256), actor: 'service:bootstrap-token' });
  const adminId = await ensureAdmin({ principals: state.principals, grants: state.grants }, email, 'service:bootstrap-token');
  state.ledger.append({ timestamp: stamp(), agentId: 'control-plane', type: 'action', action: 'BOOTSTRAP_ADMIN', actor: 'service:bootstrap-token', subject: adminId });
  state.bootstrapAdmin = 'bootstrapped';
  let idpApplied = false;
  if (providers?.ok && state.idpConfig && !state.idpConfig.configured) {
    await state.idpConfig.put(providers.doc, 'service:bootstrap-token');
    state.ledger.append({ timestamp: stamp(), agentId: 'control-plane', type: 'action', action: `IDP_CONFIG_SET:${providers.doc.providers.map((p) => p.id).join('+')}`, actor: 'service:bootstrap-token' });
    idpApplied = true;
  }
  json(res, 200, {
    adminId,
    idpApplied,
    setupComplete: Boolean(state.idpConfig?.configured),
    providers: state.idpConfig?.get().providers.map((p) => p.id) ?? [],
    signIn: { path: '/login' },
  });
  return true;
}
