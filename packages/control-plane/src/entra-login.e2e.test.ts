// Microsoft Entra ID as a first-class sign-in kind: config validation, the id_token pin, and the login flow.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore, ApiKeyStore, FileDocBackend, GrantStore, PrincipalStore, type GrantsDoc, type PrincipalsDoc } from '@beercanlabs/factory-bouncer';
import { GroupStore } from '@beercanlabs/factory-registrar';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from './app.js';
import { IdpConfigStore, validateIdpConfig } from './idp-config.js';
import { SessionStore, emailVerified, entraIdTokenClaims } from './login.js';

const TENANT = '11111111-2222-4333-8444-555555555555';
const ISSUER = `https://login.microsoftonline.com/${TENANT}/v2.0`;
const CLIENT = 'entra-client-id';
const BASE = 'https://factory.test';

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const idToken = (claims: Record<string, unknown>) => `${b64({ alg: 'RS256' })}.${b64(claims)}.sig`;
const future = () => Math.floor(Date.now() / 1000) + 600;

describe('Entra: provider config', () => {
  it('accepts a tenant id or a verified domain, and stores the tenant', () => {
    for (const tenant of [TENANT, 'contoso.onmicrosoft.com', 'example.com']) {
      const v = validateIdpConfig({ providers: [{ id: 'entra', clientId: CLIENT, tenant, clientSecretRef: 'ENTRA_SECRET' }] });
      assert.ok(v.ok, tenant);
      if (v.ok) assert.equal(v.doc.providers[0].tenant, tenant);
    }
  });

  it('refuses a missing tenant, the multi-tenant authorities, a malformed tenant, and a set issuer', () => {
    const bad = (p: Record<string, unknown>) => validateIdpConfig({ providers: [{ id: 'entra', clientId: CLIENT, ...p }] });
    assert.equal(bad({}).ok, false);
    for (const t of ['common', 'Organizations', 'consumers']) assert.equal(bad({ tenant: t }).ok, false, t);
    for (const t of ['not a tenant', 'one-label', '../etc']) assert.equal(bad({ tenant: t }).ok, false, t);
    assert.equal(bad({ tenant: TENANT, issuer: 'https://evil.test' }).ok, false);
  });

  it('refuses a tenant on any other kind', () => {
    const v = validateIdpConfig({ providers: [{ id: 'oidc', clientId: 'c', issuer: 'https://idp.test', tenant: TENANT }] });
    assert.equal(v.ok, false);
  });
});

describe('Entra: id_token pin and email rule', () => {
  const want = { issuer: ISSUER, clientId: CLIENT };

  it('accepts a token for this tenant and client, lower-casing the email', () => {
    assert.deepEqual(entraIdTokenClaims(idToken({ iss: ISSUER, aud: CLIENT, exp: future(), email: 'Pat@Example.com' }), want), { email: 'pat@example.com' });
    assert.deepEqual(entraIdTokenClaims(idToken({ iss: ISSUER, aud: [CLIENT, 'other'], exp: future() }), want), {});
  });

  it('refuses another tenant, another client, an expired token, and anything malformed', () => {
    const ok = { iss: ISSUER, aud: CLIENT, exp: future(), email: 'pat@example.com' };
    assert.equal(entraIdTokenClaims(idToken({ ...ok, iss: 'https://login.microsoftonline.com/99999999-2222-4333-8444-555555555555/v2.0' }), want), undefined);
    assert.equal(entraIdTokenClaims(idToken({ ...ok, aud: 'someone-else' }), want), undefined);
    assert.equal(entraIdTokenClaims(idToken({ ...ok, exp: 1 }), want), undefined);
    assert.equal(entraIdTokenClaims(idToken({ ...ok, exp: undefined }), want), undefined);
    for (const junk of [undefined, 42, '', 'a.b', 'a.b.c', `${b64({})}.${Buffer.from('not json').toString('base64url')}.s`]) assert.equal(entraIdTokenClaims(junk, want), undefined);
  });

  it('counts a missing email_verified for entra and cloudflare only, and never an explicit false', () => {
    assert.equal(emailVerified('entra', {}), true);
    assert.equal(emailVerified('entra', { email_verified: false }), false);
    assert.equal(emailVerified('entra', { email_verified: 'false' }), false);
    assert.equal(emailVerified('entra', { email_verified: true }), true);
    assert.equal(emailVerified('cloudflare', {}), true);
    assert.equal(emailVerified('oidc', {}), false);
    assert.equal(emailVerified('google', {}), false);
    assert.equal(emailVerified('meta', {}), false);
  });
});

describe('Entra: sign-in flow', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let state: FactoryState;
  let ledger: MemoryLedger;
  let port = 0;
  // What the mock directory says on the next sign-in.
  let nextUser: Record<string, unknown> = {};
  let nextIdToken: unknown;
  const challenges = new Map<string, string>();

  const idpFetch = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const j = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    if (u.origin === 'https://login.microsoftonline.com' && u.pathname === `/${TENANT}/v2.0/.well-known/openid-configuration`) {
      return j({
        issuer: ISSUER,
        authorization_endpoint: `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/authorize`,
        token_endpoint: `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`,
        userinfo_endpoint: 'https://graph.microsoft.com/oidc/userinfo',
      });
    }
    if (u.pathname.endsWith('/oauth2/v2.0/token')) {
      const form = new URLSearchParams(String(init?.body));
      const want = challenges.get(form.get('code')!);
      const got = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      return want && want === got ? j({ access_token: 'at', ...(nextIdToken === undefined ? {} : { id_token: nextIdToken }) }) : j({ error: 'invalid_grant' }, 400);
    }
    if (u.origin === 'https://graph.microsoft.com' && u.pathname === '/oidc/userinfo') return j(nextUser);
    return j({ error: 'nope' }, 404);
  }) as typeof fetch;

  const get = (path: string, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${port}${path}`, { headers, redirect: 'manual' });

  async function signIn(user: Record<string, unknown>, token: unknown) {
    nextUser = user;
    nextIdToken = token;
    const start = await get('/api/v1/auth/entra/start');
    assert.equal(start.status, 302);
    const auth = new URL(start.headers.get('location')!);
    assert.equal(auth.origin + auth.pathname, `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/authorize`);
    assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(auth.searchParams.get('client_id'), CLIENT);
    assert.equal(auth.searchParams.get('redirect_uri'), `${BASE}/api/v1/auth/entra/callback`);
    const code = `code-${Math.random().toString(36).slice(2)}`;
    challenges.set(code, auth.searchParams.get('code_challenge')!);
    return get(`/api/v1/auth/entra/callback?code=${code}&state=${encodeURIComponent(auth.searchParams.get('state')!)}`, {
      cookie: (start.headers.get('set-cookie') ?? '').split(';')[0],
    });
  }
  const goodToken = (extra: Record<string, unknown> = {}) => idToken({ iss: ISSUER, aud: CLIENT, exp: future(), ...extra });
  const sessionCookie = (r: Response) => (r.headers.get('set-cookie') ?? '').split(';')[0];

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'entra-login-'));
    ledger = new MemoryLedger();
    const principals = await PrincipalStore.open(new FileDocBackend<PrincipalsDoc>(join(dir, 'principals.json')));
    const groups = await GroupStore.open(join(dir, 'groups'));
    const grants = await GrantStore.open(new FileDocBackend<GrantsDoc>(join(dir, 'grants.json')), { principals, knownGroups: (g) => Boolean(groups.getGroup(g)) });
    // The role is granted to the email before the person has ever signed in.
    await principals.create({ id: 'user:pat', displayName: 'Pat', emails: ['pat@example.com'], by: 'user:admin' });
    await grants.grant({ subject: 'user:pat', scope: { kind: 'fleet' }, role: 'viewer', by: 'user:admin', granterIsAdmin: true });
    state = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger,
      auth: { name: 'none', verify: async () => ({ ok: false, reason: 'no bearer' }) },
      principals,
      grants,
      groups,
      version: '0.1.0',
      providers: [envProvider({ ENTRA_TEST_SECRET: 'entra-client-secret' })], // secret-scan:allow (test fixture)
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('entra-login-run-token-key-0123456789abcdef'), // secret-scan:allow (test fixture)
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
      publicBaseUrl: BASE,
      oauthFetch: idpFetch,
      sessions: new SessionStore(),
    } as unknown as FactoryState;
    state.keys = await ApiKeyStore.open();
    state.idpConfig = await IdpConfigStore.open();
    await state.idpConfig.put({ providers: [{ id: 'entra', clientId: CLIENT, tenant: TENANT, clientSecretRef: 'ENTRA_TEST_SECRET', allowedDomains: ['example.com'] }] }, 'user:admin');
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
  });
  after(async () => {
    cp.closeAllConnections?.();
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('shows a Microsoft button on the login page', async () => {
    const html = await (await get('/login')).text();
    assert.match(html, /Sign in with Microsoft/);
    assert.match(html, /href="\/api\/v1\/auth\/entra\/start"/);
  });

  it('signs in a user whose email is only in the id_token, with no email_verified claim, and resolves the pre-granted role', async () => {
    const cb = await signIn({ sub: 'abc', name: 'Pat' }, goodToken({ email: 'Pat@Example.com' }));
    assert.equal(cb.status, 302);
    assert.equal(cb.headers.get('location'), '/ui');
    const who = await get('/api/v1/whoami', { cookie: sessionCookie(cb) });
    assert.equal(who.status, 200);
    const body = (await who.json()) as { actor: string; signedInWith?: string };
    assert.equal(body.actor, 'user:pat');
    assert.equal(body.signedInWith, 'entra');
    const rows = ledger.query() as Array<{ action?: string; actor?: string; subject?: string }>;
    assert.ok(rows.some((r) => r.action === 'SIGN_IN' && r.actor === 'oidc:pat@example.com' && r.subject === 'idp:entra'));
  });

  it('signs in when the email comes from userinfo', async () => {
    const cb = await signIn({ sub: 'abc', email: 'pat@example.com' }, goodToken());
    assert.equal(cb.status, 302);
  });

  it('refuses an id_token from another tenant, for another client, or missing', async () => {
    const other = await signIn({ email: 'pat@example.com' }, goodToken({ iss: 'https://login.microsoftonline.com/99999999-2222-4333-8444-555555555555/v2.0' }));
    assert.equal(other.status, 401);
    assert.equal(other.headers.get('set-cookie'), null);
    assert.equal((await signIn({ email: 'pat@example.com' }, goodToken({ aud: 'another-app' }))).status, 401);
    assert.equal((await signIn({ email: 'pat@example.com' }, undefined)).status, 401);
  });

  it('refuses an explicit email_verified false, no email at all, and a domain outside allowedDomains', async () => {
    assert.equal((await signIn({ email: 'pat@example.com', email_verified: false }, goodToken())).status, 403);
    assert.equal((await signIn({ sub: 'abc' }, goodToken())).status, 403);
    assert.equal((await signIn({ email: 'pat@elsewhere.test' }, goodToken())).status, 403);
  });
});
