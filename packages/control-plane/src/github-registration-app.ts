/**
 * GAP-579: the registration app, a GitHub App of the organization that belongs to no agent. People who register a product
 * sign in through it (github-repo-setup.ts). An organization owner installs it on all repositories.
 *
 *   GET  /api/v1/keymaster/github-registration-app               credentials.provider.read → { configured, slug?, org?, installUrl? }
 *   POST /api/v1/keymaster/github-registration-app/start         credentials.provider.set: { org, redirectUri, name?, replace? } → { action, manifest, state }
 *   POST /api/v1/keymaster/github-registration-app/conversions   credentials.provider.set: { code, state } → { configured, slug, org, installUrl, missingPermissions }
 *
 * The factory keeps the app's client id and client secret, where the approved system `github-sign-in` reads its client, and
 * nothing else that signs: GitHub's answer also holds a private key, which is never read, stored or logged. So the factory
 * can act with this app only through the token of a person who has just signed in.
 */
import http from 'node:http';
import { createHmac, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { StateFile } from '@beercanlabs/factory-ledger';
import type { OAuthClient, UserOAuthProvider } from '@beercanlabs/factory-keymaster';
import { writableProvider } from '@beercanlabs/factory-secrets-bind';
import { requirePrivilege, json, readJson, type FactoryState } from './app.js';
import { addonPage } from './addons.js';
import { invalidateSecret } from './app-setup-providers.js';
import { getConnections, signConsentState, verifyConsentState } from './connections.js';
import { invalidateCredentials } from './credentials.js';
import { GITHUB_CALL_TIMEOUT_MS, appInstallUrl, thrownCause } from './github-app-install.js';
import { OWNER, appsDir } from './github-app-owners.js';

/** The approved system that describes this sign-in. */
export const GITHUB_SIGN_IN = 'github-sign-in';
/** The one page of the add-on GitHub sends a person back to. */
export const RETURN_PAGE = 'ui/setup/github-repo/callback';
/** Everything the app may do, and only as the person who signed in. */
export const REGISTRATION_PERMISSIONS: Readonly<Record<string, 'read' | 'write'>> = { administration: 'write', contents: 'read', metadata: 'read', installation_repositories: 'write' };

const STATE_PROVIDER = 'github-registration-app';
const STATE_TTL_MS = 10 * 60_000;
/** Ledger rows of the factory's own credentials carry this, as submitProviderClient's do. */
const PLATFORM = 'platform';

/** What is known of the app beside its client. All of it is public. `clientId` ties it to the stored client. */
type Registration = { appId: number; slug: string; org: string; clientId: string; at: string; by: string };
type SignInProvider = UserOAuthProvider & Required<Pick<UserOAuthProvider, 'forAddon'>>;

export const signInProvider = (state: FactoryState): SignInProvider | undefined => {
  const def = state.systems?.getConnectionProvider(GITHUB_SIGN_IN);
  return def?.kind === 'oauth-user' && def.forAddon ? { ...def, forAddon: def.forAddon } : undefined;
};

/** Beside the agents' app records. No agent id has an underscore, so the name is nobody else's. */
function recordFile(state: FactoryState): StateFile<Registration> | undefined {
  const dir = appsDir(state);
  if (!dir) return undefined;
  return new StateFile<Registration>(join(dir, '_registration.json'), {
    parse: (raw) => {
      const r = raw as Registration | null;
      if (!r || typeof r.appId !== 'number' || [r.slug, r.org, r.clientId].some((v) => typeof v !== 'string')) throw new Error('not a registration app record');
      return r;
    },
  });
}

/**
 * The registration app and its client. Undefined when there is none, and when the stored client is another app's, such as
 * the agent's app people signed in through before. A new secret of the same app (providers/github-sign-in/client) is fine.
 */
export async function registrationApp(state: FactoryState, def: UserOAuthProvider | undefined = signInProvider(state)): Promise<{ app: Registration; client: OAuthClient } | undefined> {
  const app = recordFile(state)?.read();
  const client = app && def ? await getConnections(state).oauthClient(def.clientSecret) : undefined;
  return app && client?.client_id === app.clientId ? { app, client } : undefined;
}

function stateKey(state: FactoryState): Buffer | undefined {
  const key = state.connectionStateKey ?? state.callbacks?.signingKey;
  return key ? createHmac('sha256', key).update('factory:keymaster:github-registration-app-state:v1').digest() : undefined;
}

const used = new Map<string, number>();
function redeem(nonce: string, exp: number): boolean {
  const now = Date.now();
  for (const [n, e] of used) if (e < now) used.delete(n);
  if (used.has(nonce)) return false;
  used.set(nonce, exp);
  return true;
}

/** One app is stored at a time, so that the second of two sees the first. */
const storing = new WeakMap<FactoryState, Promise<unknown>>();

const view = (state: FactoryState, app: Registration) => ({ configured: true, slug: app.slug, org: app.org, installUrl: appInstallUrl(state, app.slug) });

/** Handles the three routes. Returns false when the path is not one of them. */
export async function handleGitHubRegistrationApp(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  if (path === '/api/v1/keymaster/github-registration-app' && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'credentials.provider.read'))) return true;
    const there = await registrationApp(state);
    res.setHeader('Cache-Control', 'no-store');
    json(res, 200, there ? view(state, there.app) : { configured: false });
    return true;
  }
  if (path === '/api/v1/keymaster/github-registration-app/start' && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'credentials.provider.set');
    if (principal) await create(state, req, res, principal.actor, 'start');
    return true;
  }
  if (path === '/api/v1/keymaster/github-registration-app/conversions' && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'credentials.provider.set');
    if (principal) await create(state, req, res, principal.actor, 'conversion');
    return true;
  }
  return false;
}

/** Both steps of creating the app, by an admin. */
async function create(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, actor: string, step: 'start' | 'conversion'): Promise<true> {
  res.setHeader('Cache-Control', 'no-store');
  const no = (status: number, error: string, message: string, more: object = {}): true => (json(res, status, { error, message, ...more }), true);

  const def = signInProvider(state);
  const file = recordFile(state);
  const key = stateKey(state);
  const writer = writableProvider(state.providers);
  const pages = def && addonPage(state, def.forAddon.name, '');
  if (!def) return no(409, 'sign_in_system_missing', `Approve the system ${GITHUB_SIGN_IN} for the add-on first: the app's client is stored with it`);
  if (!key || !pages || !state.publicBaseUrl) return no(503, 'github_app_setup_unconfigured', 'The public address of the factory and a factory signing key are required');
  if (!file || !writer) return no(503, 'secret_store_unavailable', 'The factory has no writable secret store or no data directory');
  const body = await readJson(req).catch((): Record<string, unknown> => ({}));
  const row = (action: string, more: object) => state.ledger.append({ timestamp: new Date().toISOString(), agentId: PLATFORM, type: 'action', action, actor, provider: GITHUB_SIGN_IN, ...more });

  if (step === 'start') {
    const now = await registrationApp(state, def);
    const { org, name, redirectUri } = body;
    if (typeof org !== 'string' || !OWNER.test(org)) return no(400, 'invalid_org', 'org is a GitHub organization');
    if (name !== undefined && (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 ()._-]{0,33}$/.test(name))) return no(400, 'invalid_name', 'name: 1 to 34 letters, digits, spaces and ( ) . _ -');
    // GitHub's code goes only to a page of the add-on this sign-in is for.
    if (typeof redirectUri !== 'string' || !redirectUri.startsWith(`${pages}ui/`) || !/^[A-Za-z0-9/_-]+$/.test(redirectUri.slice(pages.length))) return no(400, 'invalid_redirect_uri', `redirectUri is a page under ${pages}ui/`);
    if (now && body.replace !== true) return no(409, 'registration_app_exists', `The factory already has the registration app "${now.app.slug}". Install it from the install link; send replace:true to create a new one.`, { slug: now.app.slug, org: now.app.org, installUrl: appInstallUrl(state, now.app.slug) });
    const signed = signConsentState(key, { agentId: PLATFORM, provider: STATE_PROVIDER, scopes: [], actor, nonce: randomUUID(), exp: Date.now() + STATE_TTL_MS, owner: org, ...(body.replace === true ? { replace: true } : {}) });
    row('GITHUB_REGISTRATION_APP_STARTED', { org });
    const web = (state.githubWebBase ?? 'https://github.com').replace(/\/$/, '');
    json(res, 200, {
      action: `${web}/organizations/${encodeURIComponent(org)}/settings/apps/new?state=${encodeURIComponent(signed)}`,
      manifest: {
        // App names are global on GitHub: the tag keeps a second start from being refused. No hook and no `public` are sent.
        name: name ?? `${`Registration (${new URL(pages).hostname.split('.')[0]})`.slice(0, 29)} ${randomUUID().slice(0, 4)}`,
        url: state.publicBaseUrl.replace(/\/$/, ''),
        description: 'Product registration. It acts only as a person who has just signed in.',
        redirect_url: redirectUri,
        callback_urls: [addonPage(state, def.forAddon.name, RETURN_PAGE)],
        request_oauth_on_install: false,
        default_permissions: REGISTRATION_PERMISSIONS,
        default_events: [],
      },
      state: signed,
    });
    return true;
  }

  const signed = typeof body.state === 'string' ? verifyConsentState(key, body.state) : undefined;
  // One answer for a state that is unknown, expired or another person's. Theirs stays usable for them.
  if (!signed || signed.provider !== STATE_PROVIDER || signed.actor !== actor || typeof signed.owner !== 'string') return no(400, 'state_invalid', 'This setup is not yours, or it has expired. Start again.');
  if (typeof body.code !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(body.code)) return no(400, 'bad_input', 'code is the one GitHub returned');
  // Before the code is used: a damaged record (R2) would leave a client nobody can use.
  file.read();
  file.assertWritable();
  // Another admin may have created one since this start. Only a start that said so replaces it.
  const taken = async () => {
    const other = signed.replace === true ? undefined : (await registrationApp(state, def))?.app;
    return other && no(409, 'registration_app_exists', `The factory has had the registration app "${other.slug}" since this setup was started, so the new one was not stored. Delete the new one on GitHub, or start again with replace:true.`, { slug: other.slug, org: other.org, installUrl: appInstallUrl(state, other.slug) });
  };
  if (await taken()) return true;
  if (!redeem(signed.nonce, signed.exp)) return no(400, 'state_invalid', 'This setup was already finished. Start again.');

  const app = await convert(state, body.code);
  if (!app) {
    row('GITHUB_REGISTRATION_APP_REFUSED', { org: signed.owner, reason: 'not_converted' });
    return no(502, 'github_unavailable', 'GitHub did not convert the manifest, or its answer was not complete. Nothing was stored. Delete the app on GitHub if it is there, and start again.');
  }
  // The manifest went through a browser, so what GitHub made is checked, not what was asked. Anything more is refused.
  const given = Object.entries(app.permissions);
  const wrong =
    app.ownerType !== 'Organization' || app.owner.toLowerCase() !== signed.owner.toLowerCase() ? 'owner_mismatch'
    : given.some(([k, v]) => !(v === REGISTRATION_PERMISSIONS[k] || (v === 'read' && REGISTRATION_PERMISSIONS[k] === 'write'))) || app.events > 0 ? 'too_many_permissions'
    : undefined;
  if (wrong) {
    row('GITHUB_REGISTRATION_APP_REFUSED', { org: signed.owner, appSlug: app.slug, reason: wrong });
    return no(409, wrong, `${wrong === 'owner_mismatch' ? `GitHub did not create the app "${app.slug}" under the organization ${signed.owner}` : `The app "${app.slug}" has more permissions or events than the registration app may have`}. Nothing was stored. Delete that app on GitHub and start again.`);
  }
  const store = async (): Promise<true> => {
    state.secretValues.add(app.clientSecret);
    const at = new Date().toISOString();
    const record: Registration = { appId: app.id, slug: app.slug, org: app.owner, clientId: app.clientId, at, by: actor };
    try {
      await writer.put(def.clientSecret, JSON.stringify({ client_id: app.clientId, client_secret: app.clientSecret }));
      file.write(record);
    } catch (err) {
      console.error(`[keymaster] storing the registration app failed (${thrownCause(err)})`);
      return no(502, 'write_failed', `The factory could not store the client of "${app.slug}". Delete that app on GitHub and start again.`);
    } finally {
      invalidateSecret(state, def.clientSecret);
      invalidateCredentials(state);
    }
    // GitHub may leave out a permission its manifests do not know. An owner adds it in the app's settings.
    const missingPermissions = Object.keys(REGISTRATION_PERMISSIONS).filter((k) => app.permissions[k] !== REGISTRATION_PERMISSIONS[k]);
    row('GITHUB_REGISTRATION_APP_CREATED', { org: app.owner, appSlug: app.slug });
    json(res, 200, { ...view(state, record), missingPermissions });
    return true;
  };
  const before = storing.get(state);
  let done!: () => void;
  storing.set(state, new Promise<void>((r) => (done = r)));
  try {
    await before;
    return (await taken()) || (await store());
  } finally {
    done();
  }
}

type Converted = { id: number; slug: string; clientId: string; clientSecret: string; owner: string; ownerType: string; permissions: Record<string, unknown>; events: number };

/** GitHub's answer without its private key and webhook secret, which are dropped here. Undefined when it is not complete. */
async function convert(state: FactoryState, code: string): Promise<Converted | undefined> {
  try {
    const r = await fetch(`${(state.githubApiBase ?? 'https://api.github.com').replace(/\/$/, '')}/app-manifests/${code}/conversions`, { method: 'POST', headers: { accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(GITHUB_CALL_TIMEOUT_MS) });
    if (r.status !== 201) return undefined;
    const { id, slug, client_id: clientId, client_secret: clientSecret, owner, permissions, events } = (await r.json()) as Record<string, any>;
    if (typeof id !== 'number' || typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(slug)) return undefined;
    if (typeof clientId !== 'string' || !clientId || typeof clientSecret !== 'string' || !clientSecret) return undefined;
    if (typeof owner?.login !== 'string' || !OWNER.test(owner.login) || !permissions || typeof permissions !== 'object' || !Array.isArray(events)) return undefined;
    return { id, slug, clientId, clientSecret, owner: owner.login, ownerType: String(owner.type), permissions, events: events.length };
  } catch (err) {
    console.warn(`[keymaster] registration app: GitHub did not convert the manifest (${thrownCause(err)})`);
    return undefined;
  }
}
