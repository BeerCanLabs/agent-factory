import http from 'node:http';
import { writableProvider } from '@beercanlabs/factory-secrets-bind';
import { json, readJson, requirePrivilege, type FactoryState } from './app.js';
import { invalidateSecret } from './app-setup-providers.js';
import { IDP_KINDS, validateIdpConfig, type IdpConfigDoc, type IdpKind, type IdpProvider } from './idp-config.js';
import { activeHumanAdmins } from './recover.js';
import { issueSetupTestTicket, loginBaseOrigin, returnOriginOf, setupClientSecretName, setupPhase, setupStore, SETUP_TEST_TTL_MS } from './setup-flow.js';

/**
 * #944: an admin adds or changes a sign-in provider after setup (docs/design/first-run-setup.md, "After setup").
 *
 * A new or changed provider stays pending until the admin signs in through it as themselves (the same one-use test link
 * as first-run setup, mode `admin`). Only then is it merged into the live list. A client secret goes to the factory's
 * secret store, into the slot the live provider of that kind is NOT using, so a failed test never breaks sign-in.
 * PUT /api/v1/setup/idp can still remove providers, but never adds or changes one once any is live, and refuses a list
 * that no active admin could sign in with.
 */

const CLIENT_SECRET_MAX = 4096;
/** Where the console's Sign-in providers view lives; the test sign-in returns here. */
export const IDP_ADMIN_VIEW = '/?view=sign-in';

export function providerAccepts(p: IdpProvider, email: string): boolean {
  const domain = email.slice(email.lastIndexOf('@') + 1).toLowerCase();
  return !p.allowedDomains?.length || p.allowedDomains.includes(domain);
}

/** The emails of active human fleet admins. */
function adminEmails(state: FactoryState): string[] {
  if (!state.grants || !state.principals) return [];
  return activeHumanAdmins(state.grants).flatMap((id) => state.principals!.get(id)?.emails ?? []);
}

/**
 * Why `next` would lock every admin out, or undefined. Only applies while an active human admin exists (a deployment
 * run on keys alone has no one to lock out). An admin can sign in when some provider accepts their email's domain.
 */
export function lockoutProblem(state: FactoryState, next: IdpConfigDoc): string | undefined {
  if (!state.grants || activeHumanAdmins(state.grants).length === 0) return undefined;
  const emails = adminEmails(state);
  if (emails.some((e) => next.providers.some((p) => providerAccepts(p, e)))) return undefined;
  return 'No active admin could sign in with these providers. Keep a provider an admin can use, or add one first.';
}

const same = (a: IdpProvider, b: IdpProvider) => JSON.stringify(a) === JSON.stringify(b);

/** A provider in `next` that is new or changed compared with the live list (it needs a test sign-in first). */
export function untestedProvider(live: IdpConfigDoc, next: IdpConfigDoc): IdpProvider | undefined {
  return next.providers.find((p) => !live.providers.some((l) => l.id === p.id && same(l, p)));
}

/** The secret slot a new client secret for `kind` goes in: whichever of the two the live provider is not using. */
export function stagingSecretName(live: IdpProvider | undefined, kind: IdpKind): string {
  const base = setupClientSecretName(kind);
  return live?.clientSecretRef === base ? `${base}_NEXT` : base;
}

/** The end of an admin's test sign-in (called from login.ts through finishSetupTest). */
export async function finishIdpChangeTest(state: FactoryState, returnOrigin: string, email: string, p: IdpProvider, now = Date.now()): Promise<{ ok: boolean; location: string }> {
  const store = await setupStore(state);
  const doc = store.get();
  const back = `${returnOrigin}${IDP_ADMIN_VIEW}`;
  const stamp = new Date(now).toISOString();
  const change = doc.idpChange;
  if (!change || change.provider.id !== p.id || !state.idpConfig) return { ok: false, location: back };
  if (email.toLowerCase() !== change.testerEmail) {
    await store.put({ ...doc, idpLastTest: { at: stamp, outcome: 'mismatch', kind: p.id, message: `The provider signed you in as ${email}, but this test needs ${change.testerEmail}. Nothing changed.` } }, 'service:idp-test');
    state.ledger.append({ timestamp: stamp, agentId: 'control-plane', type: 'action', action: `IDP_TEST_MISMATCH:${p.id}`, actor: change.requestedBy });
    return { ok: false, location: back };
  }
  const next: IdpConfigDoc = { providers: [...state.idpConfig.get().providers.filter((x) => x.id !== p.id), change.provider] };
  await state.idpConfig.put(next, change.requestedBy);
  state.ledger.append({ timestamp: stamp, agentId: 'control-plane', type: 'action', action: `IDP_CONFIG_SET:${next.providers.map((x) => x.id).join('+')}`, actor: change.requestedBy });
  state.ledger.append({ timestamp: stamp, agentId: 'control-plane', type: 'action', action: `IDP_TEST_PASSED:${p.id}`, actor: `oidc:${email}` });
  await store.put({ ...doc, idpChange: undefined, idpLastTest: { at: stamp, outcome: 'ok', kind: p.id, message: `${p.id} is live. You signed in through it as ${email}.` } }, 'service:idp-test');
  return { ok: true, location: back };
}

function pendingView(state: FactoryState, doc: { idpChange?: { provider: IdpProvider; testerEmail: string; setAt: string }; idpLastTest?: unknown }) {
  return {
    /** Where providers send people back: register `${callbackBase}/api/v1/auth/<kind>/callback` with the OAuth client. */
    callbackBase: loginBaseOrigin(state) ?? null,
    pending: doc.idpChange ? { provider: doc.idpChange.provider, testerEmail: doc.idpChange.testerEmail, setAt: doc.idpChange.setAt } : null,
    lastTest: doc.idpLastTest ?? null,
  };
}

/** GET, POST and DELETE /api/v1/setup/idp/test (admin, grants.manage). */
export async function handleIdpAdminRoutes(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string, now: () => number = Date.now): Promise<boolean> {
  if (path !== '/api/v1/setup/idp/test') return false;
  if (req.method !== 'GET' && req.method !== 'POST' && req.method !== 'DELETE') {
    json(res, 405, { error: 'method_not_allowed' });
    return true;
  }
  const principal = await requirePrivilege(req, res, state, 'grants.manage');
  if (!principal) return true;
  const store = await setupStore(state);
  res.setHeader('cache-control', 'no-store');
  if (req.method === 'GET') {
    json(res, 200, pendingView(state, store.get()));
    return true;
  }
  if (req.method === 'DELETE') {
    const doc = store.get();
    if (doc.idpChange) {
      await store.put({ ...doc, idpChange: undefined }, principal.actor);
      state.ledger.append({ timestamp: new Date(now()).toISOString(), agentId: 'control-plane', type: 'action', action: `IDP_TEST_CANCELLED:${doc.idpChange.provider.id}`, actor: principal.actor });
    }
    json(res, 200, pendingView(state, store.get()));
    return true;
  }

  // POST: stage a provider and return a one-use sign-in link through it.
  if (!state.idpConfig || !state.principals) return json(res, 503, { error: 'idp_config_unavailable' }), true;
  if (setupPhase(state, store.get()) !== 'locked') return json(res, 409, { error: 'setup_not_finished', message: 'Finish first-run setup before changing providers here.' }), true;
  const tester = state.principals.get(principal.actor)?.emails[0]?.toLowerCase();
  if (!principal.actor.startsWith('user:') || !tester) return json(res, 409, { error: 'needs_a_person', message: 'A provider test needs a signed-in person with an email address.' }), true;
  let body: Record<string, unknown>;
  try {
    body = await readJson(req);
  } catch {
    return json(res, 400, { error: 'invalid_request', message: 'body must be a JSON object' }), true;
  }
  const raw = body.provider && typeof body.provider === 'object' ? { ...(body.provider as Record<string, unknown>) } : undefined;
  if (!raw) return json(res, 400, { error: 'invalid_request', message: 'provider is required' }), true;
  if ('clientSecretRef' in raw) return json(res, 400, { error: 'invalid_request', message: 'send clientSecret; the factory names where it is kept' }), true;
  const kind = raw.id as IdpKind;
  if (!(IDP_KINDS as readonly string[]).includes(kind)) return json(res, 400, { error: 'invalid_request', message: `provider must be one of ${IDP_KINDS.join(', ')}` }), true;
  const clientSecret = typeof body.clientSecret === 'string' ? body.clientSecret.trim() : '';
  if (clientSecret.length > CLIENT_SECRET_MAX) return json(res, 400, { error: 'invalid_request', message: 'clientSecret is too long' }), true;
  const live = state.idpConfig.get().providers.find((p) => p.id === kind);
  const secretName = clientSecret ? stagingSecretName(live, kind) : live?.clientSecretRef;
  const v = validateIdpConfig({ providers: [{ ...raw, ...(secretName ? { clientSecretRef: secretName } : {}) }] });
  if (!v.ok) return json(res, 400, { error: 'invalid_idp_config', message: v.error }), true;
  const provider = v.doc.providers[0]!;
  if (!providerAccepts(provider, tester)) return json(res, 400, { error: 'invalid_request', message: `You (${tester}) could not sign in through this provider to test it: your domain is not in its allowed domains.` }), true;
  const base = loginBaseOrigin(state);
  const returnOrigin = returnOriginOf(state, req, typeof body.returnOrigin === 'string' ? body.returnOrigin : undefined);
  if (!base || !returnOrigin) return json(res, 503, { error: 'login_unconfigured', message: 'FACTORY_LOGIN_BASE_URL is required' }), true;
  if (clientSecret) {
    const writer = writableProvider(state.providers);
    if (!writer) return json(res, 503, { error: 'secret_store_unavailable', message: 'This factory has no writable secret store for the client secret' }), true;
    try {
      await writer.put(secretName!, clientSecret);
    } catch {
      return json(res, 503, { error: 'secret_store_unavailable', message: 'The client secret could not be saved' }), true;
    }
    invalidateSecret(state, secretName!);
  }
  const t = now();
  const stamp = new Date(t).toISOString();
  await store.put({ ...store.get(), idpChange: { provider, testerEmail: tester, requestedBy: principal.actor, setAt: stamp }, idpLastTest: undefined }, principal.actor);
  state.ledger.append({ timestamp: stamp, agentId: 'control-plane', type: 'action', action: `IDP_TEST_STARTED:${kind}`, actor: principal.actor });
  const { nonce, expiresAt } = issueSetupTestTicket(state, kind, returnOrigin, 'admin', t);
  json(res, 200, { startUrl: `${base}/api/v1/auth/${kind}/start?setup_test=${nonce}`, expiresAt: new Date(expiresAt).toISOString(), testerEmail: tester, ttlSeconds: SETUP_TEST_TTL_MS / 1000 });
  return true;
}
