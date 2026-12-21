// #940: first-run setup state machine: anonymous state, claim with the setup code, the setup session cookie.
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { GrantStore, MemoryDocBackend, PrincipalStore } from '@beercanlabs/factory-bouncer';
import { MemoryRunStore, noopRuntime, RunTokens } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { ScheduleStore } from '@beercanlabs/factory-timekeeper';
import { createFactoryServer, type FactoryState } from './app.js';
import { SETUP_REISSUE_UNKNOWN } from './setup-code.js';
import { IdpConfigStore } from './idp-config.js';
import { activeHumanAdmins, ensureAdmin } from './recover.js';
import { SETUP_IDLE_MS, SetupStore, type SetupDoc } from './setup-flow.js';
import { invalidateSecret } from './app-setup-providers.js';

const CODE = 'ABCDE-FGHJK-MNPQR-STV1X'; // secret-scan:allow (test fixture)
const NORMAL = 'ABCDEFGHJKMNPQRSTV1X';
const sha = (t: string) => createHash('sha256').update(t).digest('hex');
const iso = (ms: number) => new Date(ms).toISOString();
const digest = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ v: 1, sha256: sha(NORMAL), issuedAt: iso(Date.now() - 60_000), expiresAt: iso(Date.now() + 86_400_000), issueId: 'issue-0001-abcd', ...over });

async function makeState(secrets: Record<string, string>): Promise<FactoryState> {
  const principals = await PrincipalStore.open();
  const grants = await GrantStore.open(new MemoryDocBackend(), { principals });
  return {
    agents: new Map(),
    ledger: new MemoryLedger(),
    auth: bearerAuth([]),
    version: 'test',
    providers: [envProvider(secrets)],
    runtime: noopRuntime(),
    runs: new MemoryRunStore(),
    runTokens: new RunTokens(undefined),
    callbacks: { signingKey: 'k', allowInsecure: true, attempts: 1, backoffMs: 1 },
    approvals: new ApprovalStore(),
    policies: new PolicyStore(),
    spend: new SpendTracker(),
    schedules: new ScheduleStore(),
    idleMs: 0,
    idleTimers: new Map(),
    secretValues: new Set<string>(),
    principals,
    grants,
    idpConfig: await IdpConfigStore.open(),
  } as unknown as FactoryState;
}

type Res = { status: number; body: Record<string, unknown>; cookie?: string };
async function call(port: number, method: string, path: string, opts: { body?: unknown; cookie?: string; xff?: string; contentType?: string; origin?: string } = {}): Promise<Res> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['content-type'] = opts.contentType ?? 'application/json';
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.xff) headers['x-forwarded-for'] = opts.xff;
  if (opts.origin) headers.origin = opts.origin;
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await res.text();
  const set = res.headers.get('set-cookie') ?? undefined;
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {}, cookie: set };
}
const cookieOf = (setCookie: string | undefined) => setCookie?.split(';')[0];

describe('first-run setup state machine (#940)', { concurrency: false }, () => {
  let server: http.Server | undefined;
  afterEach(() => server?.close());
  async function start(secrets: Record<string, string>, setup?: SetupStore) {
    const state = await makeState(secrets);
    if (setup) (state as unknown as { setup: SetupStore }).setup = setup;
    server = createFactoryServer(state);
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const a = server.address();
    if (!a || typeof a === 'string') throw new Error('no port');
    return { state, port: a.port };
  }

  it('a fresh deployment is unconfigured; the code claims it once and starts a strict, scoped setup session', async () => {
    const { state, port } = await start({ SETUP_CODE_DIGEST: digest() });
    assert.deepEqual((await call(port, 'GET', '/api/v1/setup/state')).body, { state: 'unconfigured', recoveryOpen: false, reissueCommand: SETUP_REISSUE_UNKNOWN });
    assert.equal((await call(port, 'GET', '/api/v1/setup/session')).status, 401);
    const r = await call(port, 'POST', '/api/v1/setup/claim', { body: { code: 'abcde fghjk mnpqr stvlx' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.state, 'claimed');
    assert.equal(r.body.recovery, false);
    assert.match(r.cookie ?? '', /^factory_setup=[A-Za-z0-9_-]{43}; HttpOnly; Secure; SameSite=Strict; Path=\/api\/v1\/setup; Max-Age=7200$/);
    assert.ok(!JSON.stringify(r.body).includes(NORMAL));
    assert.ok(state.ledger.query().some((e) => e.action === 'SETUP_CODE_CONSUMED:issue-0001-abcd'));
    const s = await call(port, 'GET', '/api/v1/setup/session', { cookie: cookieOf(r.cookie) });
    assert.equal(s.status, 200);
    assert.equal(s.body.state, 'claimed');
    assert.equal((await call(port, 'GET', '/api/v1/setup/state')).body.state, 'claimed');
    // Burned: the same code never claims again.
    assert.equal((await call(port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } })).status, 409);
    // A forged cookie is no session.
    assert.equal((await call(port, 'GET', '/api/v1/setup/session', { cookie: 'factory_setup=' + 'A'.repeat(43) })).status, 401);
    // The session gives no factory access.
    assert.equal((await call(port, 'GET', '/api/v1/setup/idp', { cookie: cookieOf(r.cookie) })).status, 401);
    // Ending it clears the cookie.
    const end = await call(port, 'DELETE', '/api/v1/setup/session', { cookie: cookieOf(r.cookie) });
    assert.equal(end.body.ended, true);
    assert.match(end.cookie ?? '', /Max-Age=0/);
    assert.equal((await call(port, 'GET', '/api/v1/setup/session', { cookie: cookieOf(r.cookie) })).status, 401);
  });

  it('refuses expired codes, form posts, and no code at all', async () => {
    let s = await start({ SETUP_CODE_DIGEST: digest({ expiresAt: iso(Date.now() - 1000) }) });
    assert.equal((await call(s.port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } })).status, 410);
    assert.equal((await call(s.port, 'POST', '/api/v1/setup/claim', { body: { code: CODE }, contentType: 'text/plain' })).status, 415);
    server!.close();
    s = await start({});
    assert.equal((await call(s.port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } })).status, 403);
  });

  it('rate limits wrong codes per factory (5 per 15 minutes) and per address (10 per hour)', async () => {
    let { port } = await start({ SETUP_CODE_DIGEST: digest() });
    for (let i = 0; i < 5; i++) assert.equal((await call(port, 'POST', '/api/v1/setup/claim', { body: { code: 'ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ' }, xff: `203.0.113.${i}` })).status, 403);
    assert.equal((await call(port, 'POST', '/api/v1/setup/claim', { body: { code: CODE }, xff: '198.51.100.7' })).status, 429);
    server!.close();
    ({ port } = await start({ SETUP_CODE_DIGEST: digest() }));
    // The rightmost X-Forwarded-For entry is the address; a spoofed left entry does not spread the count.
    for (let i = 0; i < 4; i++) assert.equal((await call(port, 'POST', '/api/v1/setup/claim', { body: { code: 'ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ' }, xff: `10.0.0.${i}, 203.0.113.9` })).status, 403);
    assert.equal((await call(port, 'POST', '/api/v1/setup/claim', { body: { code: CODE }, xff: '198.51.100.7' })).status, 200);
  });

  it('a session ends after 30 idle minutes', async () => {
    const setup = await SetupStore.open();
    const { port } = await start({ SETUP_CODE_DIGEST: digest() }, setup);
    const r = await call(port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } });
    const doc = setup.get() as SetupDoc;
    doc.session!.lastSeenAt = iso(Date.now() - SETUP_IDLE_MS - 1000);
    await setup.put(doc, 'test');
    assert.equal((await call(port, 'GET', '/api/v1/setup/session', { cookie: cookieOf(r.cookie) })).status, 401);
  });

  it('a deployment with a provider and an admin is locked; only a code issued after the lock reopens it (recovery)', async () => {
    const setup = await SetupStore.open();
    const lockedAt = iso(Date.now() - 3_600_000);
    await setup.put({ phase: 'locked', lockedAt }, 'test');
    // Code issued before the lock: setup stays shut.
    let s = await start({ SETUP_CODE_DIGEST: digest({ issuedAt: iso(Date.parse(lockedAt) - 60_000) }) }, setup);
    assert.deepEqual((await call(s.port, 'GET', '/api/v1/setup/state')).body, { state: 'locked', recoveryOpen: false, reissueCommand: SETUP_REISSUE_UNKNOWN });
    assert.equal((await call(s.port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } })).status, 409);
    server!.close();
    // Issued after the lock: recovery is open, and the claim is a recovery session.
    s = await start({ SETUP_CODE_DIGEST: digest({ issueId: 'issue-0002-abcd' }) }, setup);
    assert.deepEqual((await call(s.port, 'GET', '/api/v1/setup/state')).body, { state: 'locked', recoveryOpen: true, reissueCommand: SETUP_REISSUE_UNKNOWN });
    const r = await call(s.port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } });
    assert.equal(r.status, 200);
    assert.equal(r.body.recovery, true);
    assert.equal(r.body.state, 'locked');
    assert.equal((await call(s.port, 'GET', '/api/v1/setup/state')).body.recoveryOpen, false);
  });

  it('a pre-#940 deployment (provider + admin, no setup record) reads as locked', async () => {
    const { state, port } = await start({});
    await state.idpConfig!.put({ providers: [{ id: 'google', clientId: 'c' }] }, 'test');
    await ensureAdmin({ principals: state.principals!, grants: state.grants! }, 'owner@example.com', 'test');
    assert.deepEqual((await call(port, 'GET', '/api/v1/setup/state')).body, { state: 'locked', recoveryOpen: false, reissueCommand: SETUP_REISSUE_UNKNOWN });
  });

  it('the #865 bootstrap and a claim cannot both spend one environment token', async () => {
    const { state, port } = await start({});
    (state as unknown as { bootstrapToken: unknown }).bootstrapToken = { sha256: sha(NORMAL), expiresAt: iso(Date.now() + 3_600_000) };
    const b = await fetch(`http://127.0.0.1:${port}/api/v1/setup/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: CODE, email: 'owner@example.com' }) });
    assert.equal(b.status, 200);
    assert.equal((await call(port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } })).status, 409);
  });
});

describe('setup: provider and first admin (#941)', { concurrency: false }, () => {
  let server: http.Server | undefined;
  afterEach(() => server?.close());
  function memorySecrets(seed: Record<string, string>) {
    const values = new Map(Object.entries(seed));
    return { name: 'memory', values, async get(n: string) { return values.get(n); }, async put(n: string, v: string) { values.set(n, v); } };
  }
  async function claimed() {
    const secrets = memorySecrets({ SETUP_CODE_DIGEST: digest() });
    const state = await makeState({});
    (state as unknown as { providers: unknown[] }).providers = [secrets];
    (state as unknown as { loginBaseUrl: string }).loginBaseUrl = 'https://auth.example.com';
    server = createFactoryServer(state);
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const a = server.address();
    if (!a || typeof a === 'string') throw new Error('no port');
    const r = await call(a.port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } });
    assert.equal(r.status, 200);
    assert.equal(r.body.callbackBase, 'https://auth.example.com/api/v1/auth/');
    assert.deepEqual(r.body.callbackBases, ['https://auth.example.com/api/v1/auth/']);
    return { state, port: a.port, cookie: cookieOf(r.cookie)!, secrets };
  }

  it('lists every callback a sign-in can use, including the factory host', async () => {
    const secrets = memorySecrets({ SETUP_CODE_DIGEST: digest() });
    const state = await makeState({});
    (state as unknown as { providers: unknown[] }).providers = [secrets];
    (state as unknown as { loginBaseUrl: string }).loginBaseUrl = 'https://auth.example.com';
    (state as unknown as { loginAllowedOrigins: string[] }).loginAllowedOrigins = ['https://factory.example.com', 'https://auth.example.com'];
    server = createFactoryServer(state);
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const a = server.address();
    if (!a || typeof a === 'string') throw new Error('no port');
    const r = await call(a.port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.callbackBase, 'https://auth.example.com/api/v1/auth/');
    assert.deepEqual(r.body.callbackBases, ['https://auth.example.com/api/v1/auth/', 'https://factory.example.com/api/v1/auth/']);
  });

  it('keeps the client secret in the secret store under a factory-chosen name, never echoes it, and moves to verifying', async () => {
    const { state, port, cookie, secrets } = await claimed();
    const r = await call(port, 'PUT', '/api/v1/setup/session/provider', { cookie, body: { provider: { id: 'google', clientId: 'cid.apps.googleusercontent.com' }, clientSecret: 'GOCSPX-shh', adminEmail: 'Owner@Example.com' } }); // secret-scan:allow fixture
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.state, 'verifying');
    assert.equal(secrets.values.get('IDP_GOOGLE_CLIENT_SECRET'), 'GOCSPX-shh');
    assert.ok(!JSON.stringify(r.body).includes('GOCSPX'));
    assert.deepEqual((r.body.pending as Record<string, unknown>).adminEmail, 'owner@example.com');
    // Nothing is live yet: no provider, no admin.
    assert.equal(state.idpConfig!.configured, false);
    assert.equal((await call(port, 'GET', '/api/v1/setup/state')).body.state, 'verifying');
    // Changing other fields keeps the stored secret.
    const again = await call(port, 'PUT', '/api/v1/setup/session/provider', { cookie, body: { provider: { id: 'google', clientId: 'cid2.apps.googleusercontent.com' }, adminEmail: 'owner@example.com' } });
    assert.equal(again.status, 200);
    assert.equal(((again.body.pending as Record<string, unknown>).provider as Record<string, unknown>).clientSecretRef, 'set');
  });

  it('refuses without a session, a caller-chosen secret name, Meta, a bad email, and an Entra common tenant', async () => {
    const { port, cookie } = await claimed();
    const put = (body: unknown, c: string | null = cookie) => call(port, 'PUT', '/api/v1/setup/session/provider', { cookie: c ?? undefined, body });
    assert.equal((await put({ provider: { id: 'google', clientId: 'c' }, adminEmail: 'a@b.co' }, null)).status, 401);
    assert.equal((await put({ provider: { id: 'google', clientId: 'c', clientSecretRef: 'factory/prod/GITHUB_APP_KEY' }, adminEmail: 'a@b.co' })).status, 400); // secret-scan:allow fixture
    assert.equal((await put({ provider: { id: 'meta', clientId: 'c' }, adminEmail: 'a@b.co' })).status, 400);
    assert.equal((await put({ provider: { id: 'google', clientId: 'c' }, adminEmail: 'not-an-email' })).status, 400);
    assert.equal((await put({ provider: { id: 'entra', clientId: 'c', tenant: 'common' }, adminEmail: 'a@b.co' })).status, 400);
    assert.equal((await put({ provider: { id: 'google', clientId: 'c', allowedDomains: ['corp.example'] }, adminEmail: 'a@b.co' })).status, 400);
  });
});

describe('setup: test sign-in, then lock (#942)', { concurrency: false }, () => {
  const ISSUER = 'https://idp.test';
  let server: http.Server | undefined;
  afterEach(() => {
    server?.close();
    hook = undefined;
  });
  let nextUser: Record<string, unknown> = {};
  const challenges = new Map<string, string>();
  let lastTokenForm: URLSearchParams | undefined;
  /** E3-S1: a test can answer a request itself (a refusal, a consent error); undefined falls through to the happy path. */
  let hook: ((u: URL) => Response | undefined) | undefined;
  const idpFetch = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const hooked = hook?.(u);
    if (hooked) return hooked;
    const j = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/.well-known/openid-configuration') return j({ authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, userinfo_endpoint: `${ISSUER}/userinfo` });
    if (u.pathname === '/token') {
      lastTokenForm = new URLSearchParams(String(init?.body));
      const code = lastTokenForm.get('code')!;
      const got = createHash('sha256').update(lastTokenForm.get('code_verifier') ?? '').digest('base64url');
      return challenges.get(code) === got ? j({ access_token: `at-${code}` }) : j({ error: 'invalid_grant' }, 400);
    }
    if (u.pathname === '/userinfo') return j(nextUser);
    return j({ error: 'nope' }, 404);
  }) as typeof fetch;

  async function boot(secrets: Map<string, string>) {
    const state = await makeState({});
    Object.assign(state as object, {
      providers: [{ name: 'memory', async get(n: string) { return secrets.get(n); }, async put(n: string, v: string) { secrets.set(n, v); } }],
      loginBaseUrl: 'https://auth.test',
      publicBaseUrl: 'https://api.test',
      loginAllowedOrigins: ['https://auth.test', 'https://console.test'],
      oauthFetch: idpFetch,
    });
    server = createFactoryServer(state);
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const a = server.address();
    if (!a || typeof a === 'string') throw new Error('no port');
    return { state, port: a.port };
  }

  /** Browser: setup page asks for a test link, follows it to the IdP and back to the callback. */
  async function testSignIn(port: number, cookie: string, user: Record<string, unknown>) {
    const t = await fetch(`http://127.0.0.1:${port}/api/v1/setup/session/test`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: 'https://console.test' }, body: '{}' });
    assert.equal(t.status, 200);
    return followTestLink(port, ((await t.json()) as { startUrl: string }).startUrl, user);
  }

  /** Browser: a one-use test link to the IdP and back to the callback. */
  async function followTestLink(port: number, link: string, user: Record<string, unknown>, clientId = 'setup-client') {
    nextUser = user;
    const startUrl = new URL(link);
    assert.equal(startUrl.origin, 'https://auth.test');
    const start = await fetch(`http://127.0.0.1:${port}${startUrl.pathname}${startUrl.search}`, { redirect: 'manual' });
    assert.equal(start.status, 302);
    const auth = new URL(start.headers.get('location')!);
    assert.equal(auth.origin + auth.pathname, `${ISSUER}/authorize`);
    assert.equal(auth.searchParams.get('client_id'), clientId);
    assert.equal(auth.searchParams.get('redirect_uri'), 'https://auth.test/api/v1/auth/oidc/callback');
    // The link is single use.
    assert.equal((await fetch(`http://127.0.0.1:${port}${startUrl.pathname}${startUrl.search}`, { redirect: 'manual' })).status, 400);
    const code = `code-${Math.random().toString(36).slice(2)}`;
    challenges.set(code, auth.searchParams.get('code_challenge')!);
    return fetch(`http://127.0.0.1:${port}/api/v1/auth/oidc/callback?code=${code}&state=${encodeURIComponent(auth.searchParams.get('state')!)}`, { headers: { cookie: (start.headers.get('set-cookie') ?? '').split(';')[0] }, redirect: 'manual' });
  }

  it('a wrong account is reported back; the right one makes the provider live, the admin, and locks setup', async () => {
    const secrets = new Map([['SETUP_CODE_DIGEST', digest()]]);
    const { state, port } = await boot(secrets);
    const claim = await call(port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } });
    const cookie = cookieOf(claim.cookie)!;
    // Before a provider there is nothing to test.
    assert.equal((await call(port, 'POST', '/api/v1/setup/session/test', { cookie, body: {} })).status, 409);
    const put = await call(port, 'PUT', '/api/v1/setup/session/provider', { cookie, body: { provider: { id: 'oidc', clientId: 'setup-client', issuer: ISSUER }, clientSecret: 'setup-secret', adminEmail: 'owner@example.com' } }); // secret-scan:allow fixture
    assert.equal(put.status, 200, JSON.stringify(put.body));

    const wrong = await testSignIn(port, cookie, { email: 'someone@example.com', email_verified: true });
    assert.equal(wrong.status, 302);
    assert.equal(wrong.headers.get('location'), 'https://console.test/setup');
    assert.equal(wrong.headers.get('set-cookie'), null, 'no factory session for a failed test');
    assert.equal(lastTokenForm?.get('client_secret'), 'setup-secret');
    const s = await call(port, 'GET', '/api/v1/setup/session', { cookie });
    assert.match(String((s.body.lastTest as Record<string, unknown>).message), /signed you in as someone@example.com/);
    assert.equal(state.idpConfig!.configured, false);

    const right = await testSignIn(port, cookie, { email: 'Owner@Example.com', email_verified: true });
    assert.equal(right.status, 302);
    assert.equal(right.headers.get('location'), 'https://console.test/');
    assert.match(right.headers.get('set-cookie') ?? '', /^factory_session=/);
    assert.deepEqual(state.idpConfig!.get().providers.map((p) => p.id), ['oidc']);
    assert.equal(state.idpConfig!.get().providers[0]!.clientSecretRef, 'IDP_OIDC_CLIENT_SECRET');
    assert.equal(activeHumanAdmins(state.grants!).length, 1);
    assert.deepEqual((await call(port, 'GET', '/api/v1/setup/state')).body, { state: 'locked', recoveryOpen: false, reissueCommand: SETUP_REISSUE_UNKNOWN });
    assert.equal((await call(port, 'GET', '/api/v1/setup/session', { cookie })).status, 401, 'the setup session ends at the lock');
    assert.ok(state.ledger.query().some((e) => e.action === 'SETUP_LOCKED'));

    // Recovery: a code issued after the lock reopens setup; the new provider joins the existing one.
    secrets.set('SETUP_CODE_DIGEST', digest({ issueId: 'issue-0002-abcd', issuedAt: iso(Date.now() + 1000) }));
    invalidateSecret(state, 'SETUP_CODE_DIGEST');
    assert.deepEqual((await call(port, 'GET', '/api/v1/setup/state')).body, { state: 'locked', recoveryOpen: true, reissueCommand: SETUP_REISSUE_UNKNOWN });
    const rc = await call(port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } });
    assert.equal(rc.status, 200);
    assert.equal(rc.body.recovery, true);
    const rcookie = cookieOf(rc.cookie)!;
    assert.equal((await call(port, 'PUT', '/api/v1/setup/session/provider', { cookie: rcookie, body: { provider: { id: 'oidc', clientId: 'setup-client', issuer: ISSUER }, adminEmail: 'second@example.com' } })).status, 200);
    const rec = await testSignIn(port, rcookie, { email: 'second@example.com', email_verified: true });
    assert.equal(rec.headers.get('location'), 'https://console.test/');
    assert.equal(activeHumanAdmins(state.grants!).length, 2, 'recovery adds an admin; nobody is removed');
    assert.ok(state.ledger.query().some((e) => e.action === 'SETUP_RECOVERED'));
    assert.deepEqual((await call(port, 'GET', '/api/v1/setup/state')).body, { state: 'locked', recoveryOpen: false, reissueCommand: SETUP_REISSUE_UNKNOWN });
  });

  /** #944: set up and lock with owner@example.com through OIDC; returns the owner's factory session cookie. */
  async function lockedFactory() {
    const secrets = new Map([['SETUP_CODE_DIGEST', digest()]]); // secret-scan:allow fixture
    const { state, port } = await boot(secrets);
    const cookie = cookieOf((await call(port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } })).cookie)!;
    await call(port, 'PUT', '/api/v1/setup/session/provider', { cookie, body: { provider: { id: 'oidc', clientId: 'setup-client', issuer: ISSUER }, clientSecret: 'setup-secret', adminEmail: 'owner@example.com' } }); // secret-scan:allow fixture
    const right = await testSignIn(port, cookie, { email: 'owner@example.com', email_verified: true });
    const session = (right.headers.get('set-cookie') ?? '').split(';')[0]!;
    assert.match(session, /^factory_session=/);
    return { state, port, secrets, session };
  }

  it('#944: an admin\'s new or changed provider is pending until they sign in through it as themselves; PUT cannot skip the test', async () => {
    const { state, port, secrets, session } = await lockedFactory();
    const admin = (method: string, path: string, body?: unknown) => call(port, method, path, { cookie: session, origin: 'https://console.test', ...(body !== undefined ? { body } : {}) });
    assert.deepEqual((await admin('GET', '/api/v1/setup/idp/test')).body, { callbackBase: 'https://auth.test', callbackBases: ['https://auth.test', 'https://console.test'], pending: null, lastTest: null });
    assert.equal((await call(port, 'GET', '/api/v1/setup/idp/test')).status, 401, 'admin only');

    // PUT can no longer add or change a provider once one is live.
    const changed = await admin('PUT', '/api/v1/setup/idp', { providers: [{ id: 'oidc', clientId: 'next-client', issuer: ISSUER, clientSecretRef: 'IDP_OIDC_CLIENT_SECRET' }] }); // secret-scan:allow fixture
    assert.equal(changed.status, 409, JSON.stringify(changed.body));
    assert.equal(changed.body.error, 'test_required');

    const stage = () => admin('POST', '/api/v1/setup/idp/test', { provider: { id: 'oidc', clientId: 'next-client', issuer: ISSUER, allowedDomains: ['example.com'] }, clientSecret: 'next-secret', returnOrigin: 'https://console.test' }); // secret-scan:allow fixture
    const s1 = await stage();
    assert.equal(s1.status, 200, JSON.stringify(s1.body));
    assert.equal(s1.body.testerEmail, 'owner@example.com');
    assert.equal(secrets.get('IDP_OIDC_CLIENT_SECRET_NEXT'), 'next-secret', 'the new secret goes in the slot the live provider is not using'); // secret-scan:allow fixture
    assert.equal(secrets.get('IDP_OIDC_CLIENT_SECRET'), 'setup-secret', 'the live secret is untouched'); // secret-scan:allow fixture
    assert.ok(!JSON.stringify(s1.body).includes('next-secret')); // secret-scan:allow fixture
    assert.equal(state.idpConfig!.get().providers[0]!.clientId, 'setup-client', 'nothing live changes before the test');

    const wrong = await followTestLink(port, String(s1.body.startUrl), { email: 'person@example.org', email_verified: true }, 'next-client');
    assert.equal(wrong.headers.get('location'), 'https://console.test/?view=sign-in');
    assert.equal(wrong.headers.get('set-cookie'), null);
    const after = (await admin('GET', '/api/v1/setup/idp/test')).body;
    // #1185 (b): an email outside the new provider's allowed domains changes nothing, and the result says why.
    assert.equal((after.lastTest as Record<string, unknown>).outcome, 'failed');
    assert.equal((after.lastTest as Record<string, unknown>).cause, 'email_outside_allowed_domains');
    assert.match(String((after.lastTest as Record<string, unknown>).message), /allowed domains/);
    assert.ok(state.ledger.query().some((e) => e.action === 'IDP_TEST_FAILED:oidc:email_outside_allowed_domains'));
    assert.equal((after.pending as Record<string, unknown>).testerEmail, 'owner@example.com');
    assert.equal(state.idpConfig!.get().providers[0]!.clientId, 'setup-client');

    const s2 = await stage();
    const ok = await followTestLink(port, String(s2.body.startUrl), { email: 'owner@example.com', email_verified: true }, 'next-client');
    assert.equal(ok.headers.get('location'), 'https://console.test/?view=sign-in');
    assert.equal(lastTokenForm?.get('client_secret'), 'next-secret'); // secret-scan:allow fixture
    const live = state.idpConfig!.get().providers;
    assert.deepEqual(live.map((p) => [p.id, p.clientId, p.clientSecretRef]), [['oidc', 'next-client', 'IDP_OIDC_CLIENT_SECRET_NEXT']]); // secret-scan:allow fixture
    const done = (await admin('GET', '/api/v1/setup/idp/test')).body;
    assert.equal(done.pending, null);
    assert.equal((done.lastTest as Record<string, unknown>).outcome, 'ok');
    assert.ok(state.ledger.query().some((e) => e.action === 'IDP_TEST_PASSED:oidc'));
    assert.deepEqual((await call(port, 'GET', '/api/v1/setup/state')).body, { state: 'locked', recoveryOpen: false, reissueCommand: SETUP_REISSUE_UNKNOWN }, 'still locked; no admin was added');
    assert.equal(activeHumanAdmins(state.grants!).length, 1);

    // The next change goes back to the first slot; cancelling leaves the live provider alone.
    assert.equal((await stage()).status, 200);
    assert.equal(secrets.get('IDP_OIDC_CLIENT_SECRET'), 'next-secret'); // secret-scan:allow fixture
    assert.equal((await admin('DELETE', '/api/v1/setup/idp/test')).body.pending, null);
    assert.equal(state.idpConfig!.get().providers[0]!.clientSecretRef, 'IDP_OIDC_CLIENT_SECRET_NEXT'); // secret-scan:allow fixture
  });

  it('#944: refuses a provider list no active admin can sign in with, and starts a test whose provider does not accept the admin\'s own domain (#1185)', async () => {
    const { state, port, session } = await lockedFactory();
    const admin = (method: string, path: string, body?: unknown) => call(port, method, path, { cookie: session, origin: 'https://console.test', ...(body !== undefined ? { body } : {}) });
    const oidc = state.idpConfig!.get().providers[0]!;
    const entra = { id: 'entra' as const, clientId: 'entra-client', tenant: 'other.org', allowedDomains: ['other.org'] };
    await state.idpConfig!.put({ providers: [oidc, entra] }, 'test');
    const lockout = await admin('PUT', '/api/v1/setup/idp', { providers: [entra] });
    assert.equal(lockout.status, 409);
    assert.equal(lockout.body.error, 'would_lock_out_admins');
    assert.equal(state.idpConfig!.get().providers.length, 2);
    assert.equal((await admin('PUT', '/api/v1/setup/idp', { providers: [oidc] })).status, 200, 'removing a provider nobody needs is fine');
    const outside = await admin('POST', '/api/v1/setup/idp/test', { provider: entra, clientSecret: 'x' }); // secret-scan:allow fixture
    assert.equal(outside.status, 200, JSON.stringify(outside.body)); // #1185: the admin's own domain no longer has to be allowed; whoever completes the test does
    assert.equal((await admin('POST', '/api/v1/setup/idp/test', { provider: { ...entra, allowedDomains: undefined, clientSecretRef: 'factory/prod/X' } })).status, 400, 'no caller-chosen secret names'); // secret-scan:allow fixture
  });

  it('#1185: a test started by one admin is completed by a different person the new provider accepts, and the ledger records who', async () => {
    const { state, port, session } = await lockedFactory();
    const admin = (method: string, path: string, body?: unknown) => call(port, method, path, { cookie: session, origin: 'https://console.test', ...(body !== undefined ? { body } : {}) });
    const stage = async () => (await admin('POST', '/api/v1/setup/idp/test', { provider: { id: 'oidc', clientId: 'next-client', issuer: ISSUER, allowedDomains: ['example.com', 'example.org'] }, clientSecret: 'next-secret', returnOrigin: 'https://console.test' })).body.startUrl as string; // secret-scan:allow fixture

    // (c) an unverified email never passes; nothing changes.
    await followTestLink(port, await stage(), { email: 'person@example.org', email_verified: false }, 'next-client');
    assert.equal(state.idpConfig!.get().providers[0]!.clientId, 'setup-client');
    assert.ok(!state.ledger.query().some((e) => e.action === 'IDP_TEST_PASSED:oidc'));
    assert.equal(((await admin('GET', '/api/v1/setup/idp/test')).body.pending as Record<string, unknown>).testerEmail, 'owner@example.com', 'still pending');

    // (a) a different person, inside the allowed domains, completes the test.
    await followTestLink(port, await stage(), { email: 'person@example.org', email_verified: true }, 'next-client');
    assert.equal(state.idpConfig!.get().providers[0]!.clientId, 'next-client');
    const passed = state.ledger.query().find((e) => e.action === 'IDP_TEST_PASSED:oidc');
    assert.equal(passed?.actor, 'oidc:person@example.org');
    const done = (await admin('GET', '/api/v1/setup/idp/test')).body;
    assert.equal((done.lastTest as Record<string, unknown>).outcome, 'ok');
    assert.match(String((done.lastTest as Record<string, unknown>).message), /person@example\.org/);
  });

  it('#1185: a provider that fails the code exchange changes nothing', async () => {
    const { state, port, session } = await lockedFactory();
    const admin = (method: string, path: string, body?: unknown) => call(port, method, path, { cookie: session, origin: 'https://console.test', ...(body !== undefined ? { body } : {}) });
    const link = (await admin('POST', '/api/v1/setup/idp/test', { provider: { id: 'oidc', clientId: 'next-client', issuer: ISSUER }, clientSecret: 'next-secret', returnOrigin: 'https://console.test' })).body.startUrl as string; // secret-scan:allow fixture
    const start = await fetch(`http://127.0.0.1:${port}${new URL(link).pathname}${new URL(link).search}`, { redirect: 'manual' });
    const auth = new URL(start.headers.get('location')!);
    // No code challenge was registered for this code, so the mock provider refuses the exchange.
    await fetch(`http://127.0.0.1:${port}/api/v1/auth/oidc/callback?code=bogus&state=${encodeURIComponent(auth.searchParams.get('state')!)}`, { headers: { cookie: (start.headers.get('set-cookie') ?? '').split(';')[0] }, redirect: 'manual' });
    assert.equal(state.idpConfig!.get().providers[0]!.clientId, 'setup-client');
    assert.ok(!state.ledger.query().some((e) => e.action === 'IDP_TEST_PASSED:oidc'));
  });

  /** E3-S1: claim, stage the oidc provider with owner@example.com (optionally limited to domains) and return the cookie. */
  async function staged(allowedDomains?: string[]) {
    const { state, port } = await boot(new Map([['SETUP_CODE_DIGEST', digest()]]));
    const cookie = cookieOf((await call(port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } })).cookie)!;
    const put = await call(port, 'PUT', '/api/v1/setup/session/provider', { cookie, body: { provider: { id: 'oidc', clientId: 'setup-client', issuer: ISSUER, ...(allowedDomains ? { allowedDomains } : {}) }, clientSecret: 'setup-secret-value', adminEmail: 'owner@example.com' } }); // secret-scan:allow fixture
    assert.equal(put.status, 200, JSON.stringify(put.body));
    return { state, port, cookie };
  }
  async function lastTest(port: number, cookie: string) {
    const s = await call(port, 'GET', '/api/v1/setup/session', { cookie });
    return s.body.lastTest as { outcome: string; cause: string; host?: string; message: string };
  }

  it('an unverified email never locks setup, and is named email_unverified', async () => {
    const { state, port, cookie } = await staged();
    const r = await testSignIn(port, cookie, { email: 'owner@example.com', email_verified: false });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), 'https://console.test/setup');
    assert.equal(state.idpConfig!.configured, false);
    assert.equal((await call(port, 'GET', '/api/v1/setup/state')).body.state, 'verifying');
    const t = await lastTest(port, cookie);
    assert.deepEqual([t.outcome, t.cause], ['failed', 'email_unverified']);
    assert.match(t.message, /verified/);
  });

  it('an email outside the allowed domains is named email_outside_allowed_domains', async () => {
    const { port, cookie } = await staged(['example.com']);
    await testSignIn(port, cookie, { email: 'someone@example.org', email_verified: true });
    const t = await lastTest(port, cookie);
    assert.equal(t.cause, 'email_outside_allowed_domains');
    assert.match(t.message, /allowed domains/);
  });

  it('a failed token exchange is named token_exchange_failed', async () => {
    const { port, cookie } = await staged();
    hook = (u) => (u.pathname === '/token' ? new Response(JSON.stringify({ error: 'invalid_client' }), { status: 401, headers: { 'content-type': 'application/json' } }) : undefined);
    await testSignIn(port, cookie, { email: 'owner@example.com', email_verified: true });
    assert.equal((await lastTest(port, cookie)).cause, 'token_exchange_failed');
  });

  it('a consent-required answer is named consent_needed', async () => {
    const { port, cookie } = await staged();
    hook = (u) => (u.pathname === '/token' ? new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'AADSTS65001: consent required' }), { status: 400, headers: { 'content-type': 'application/json' } }) : undefined);
    await testSignIn(port, cookie, { email: 'owner@example.com', email_verified: true });
    assert.equal((await lastTest(port, cookie)).cause, 'consent_needed');
  });

  it('a gatekeeper-egress refusal at the token endpoint names the refused host', async () => {
    const { state, port, cookie } = await staged();
    hook = (u) => (u.pathname === '/token' ? new Response(JSON.stringify({ ok: false, error: 'host_not_allowed', host: 'example.com' }), { status: 403, headers: { 'content-type': 'application/json' } }) : undefined);
    await testSignIn(port, cookie, { email: 'owner@example.com', email_verified: true });
    const t = await lastTest(port, cookie);
    assert.deepEqual([t.cause, t.host], ['provider_host_refused', 'example.com']);
    assert.match(t.message, /example\.com/);
    assert.deepEqual(state.ledger.query().filter((e) => e.action.startsWith('SETUP_TEST_FAILED')).map((e) => e.action), ['SETUP_TEST_FAILED:oidc:provider_host_refused'], 'the ledger names the cause, not the host');
  });

  it('a refusal of the provider discovery host is named when the test starts', async () => {
    const { port, cookie } = await staged();
    const t0 = await fetch(`http://127.0.0.1:${port}/api/v1/setup/session/test`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: 'https://console.test' }, body: '{}' });
    const link = new URL(((await t0.json()) as { startUrl: string }).startUrl);
    hook = (u) => (u.pathname === '/.well-known/openid-configuration' ? new Response(JSON.stringify({ ok: false, error: 'host_not_allowed', host: 'example.com' }), { status: 403, headers: { 'content-type': 'application/json' } }) : undefined);
    const start = await fetch(`http://127.0.0.1:${port}${link.pathname}${link.search}`, { redirect: 'manual' });
    assert.equal(start.status, 302);
    assert.equal(start.headers.get('location'), 'https://console.test/setup');
    const t = await lastTest(port, cookie);
    assert.deepEqual([t.cause, t.host], ['provider_host_refused', 'example.com']);
  });

  it('no token, code or secret appears in the stored result, the ledger or the response of a failed test', async () => {
    const { state, port, cookie } = await staged();
    hook = (u) =>
      u.pathname === '/token'
        ? new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'bad code', access_token: 'leaked-access-token', id_token: 'leaked-id-token' }), { status: 400, headers: { 'content-type': 'application/json' } }) // secret-scan:allow fixture
        : undefined;
    const r = await testSignIn(port, cookie, { email: 'owner@example.com', email_verified: true });
    const code = lastTokenForm!.get('code')!;
    const s = await call(port, 'GET', '/api/v1/setup/session', { cookie });
    const all = JSON.stringify([s.body, state.ledger.query(), r.headers.get('location'), await r.text()]);
    for (const bad of ['leaked-access-token', 'leaked-id-token', 'setup-secret-value', code, lastTokenForm!.get('code_verifier')!]) assert.ok(!all.includes(bad), `${bad} leaked`);
    const failed = state.ledger.query().filter((e) => e.action.startsWith('SETUP_TEST_FAILED'));
    assert.deepEqual(failed.map((e) => e.action), ['SETUP_TEST_FAILED:oidc:token_exchange_failed'], 'the ledger row holds the provider and cause code only');
  });

  it('a callback that comes back with ?error= (consent denied) is named consent_needed and sends the browser back to setup', async () => {
    const { state, port, cookie } = await staged();
    const t0 = await fetch(`http://127.0.0.1:${port}/api/v1/setup/session/test`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: 'https://console.test' }, body: '{}' });
    const link = new URL(((await t0.json()) as { startUrl: string }).startUrl);
    const start = await fetch(`http://127.0.0.1:${port}${link.pathname}${link.search}`, { redirect: 'manual' });
    const auth = new URL(start.headers.get('location')!);
    const qs = new URLSearchParams({ error: 'access_denied', error_description: 'AADSTS65001: admin consent required for secret-description-text', state: auth.searchParams.get('state')! });
    const r = await fetch(`http://127.0.0.1:${port}/api/v1/auth/oidc/callback?${qs}`, { headers: { cookie: (start.headers.get('set-cookie') ?? '').split(';')[0] }, redirect: 'manual' });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), 'https://console.test/setup');
    assert.equal(r.headers.get('set-cookie'), null);
    const t = await lastTest(port, cookie);
    assert.deepEqual([t.outcome, t.cause], ['failed', 'consent_needed']);
    assert.ok(!JSON.stringify([t, state.ledger.query()]).includes('secret-description-text'), 'the provider text is never stored');
    assert.deepEqual(state.ledger.query().filter((e) => e.action.startsWith('SETUP_TEST_FAILED')).map((e) => e.action), ['SETUP_TEST_FAILED:oidc:consent_needed']);
    assert.equal(state.idpConfig!.configured, false);
  });

  it('a userinfo failure (401 or 5xx) is token_exchange_failed, never email_unverified', async () => {
    for (const status of [401, 503]) {
      const { port, cookie } = await staged();
      hook = (u) => (u.pathname === '/userinfo' ? new Response(JSON.stringify({ error: 'server_error' }), { status, headers: { 'content-type': 'application/json' } }) : undefined);
      await testSignIn(port, cookie, { email: 'owner@example.com', email_verified: true });
      const t = await lastTest(port, cookie);
      assert.equal(t.cause, 'token_exchange_failed', `status ${status}`);
      assert.notEqual(t.cause, 'email_unverified');
      server?.close();
      hook = undefined;
    }
  });

  it('an admin provider test that fails is recorded for the Sign-in providers view with its cause and host', async () => {
    const { state, port, session } = await lockedFactory();
    const admin = (method: string, path: string, body?: unknown) => call(port, method, path, { cookie: session, origin: 'https://console.test', ...(body !== undefined ? { body } : {}) });
    const s1 = await admin('POST', '/api/v1/setup/idp/test', { provider: { id: 'oidc', clientId: 'next-client', issuer: ISSUER }, clientSecret: 'next-secret', returnOrigin: 'https://console.test' }); // secret-scan:allow fixture
    assert.equal(s1.status, 200, JSON.stringify(s1.body));
    hook = (u) => (u.pathname === '/token' ? new Response(JSON.stringify({ ok: false, error: 'host_not_allowed', host: 'example.com' }), { status: 403, headers: { 'content-type': 'application/json' } }) : undefined);
    const r = await followTestLink(port, String(s1.body.startUrl), { email: 'owner@example.com', email_verified: true }, 'next-client');
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), 'https://console.test/?view=sign-in');
    assert.equal(r.headers.get('set-cookie'), null);
    const last = (await admin('GET', '/api/v1/setup/idp/test')).body.lastTest as Record<string, unknown>;
    assert.deepEqual([last.outcome, last.cause, last.host], ['failed', 'provider_host_refused', 'example.com']);
    assert.match(String(last.message), /example\.com/);
    assert.equal(state.idpConfig!.get().providers[0]!.clientId, 'setup-client', 'nothing live changed');
    const rows = state.ledger.query().filter((e) => e.action.startsWith('IDP_TEST_FAILED'));
    assert.deepEqual(rows.map((e) => e.action), ['IDP_TEST_FAILED:oidc:provider_host_refused']);
    assert.ok(!JSON.stringify(rows).includes('example.com'));
  });
});

describe('setup: continue a claimed but unfinished setup (E3-S2)', { concurrency: false }, () => {
  let server: http.Server | undefined;
  afterEach(() => server?.close());
  async function start(secrets: Record<string, string>, setup?: SetupStore) {
    const state = await makeState(secrets);
    if (setup) (state as unknown as { setup: SetupStore }).setup = setup;
    server = createFactoryServer(state);
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const a = server.address();
    if (!a || typeof a === 'string') throw new Error('no port');
    return { state, port: a.port };
  }
  const provider = { provider: { id: 'oidc', clientId: 'client-1', issuer: 'https://idp.example.com' }, adminEmail: 'admin@example.com' };

  it('session A reloads and resumes at the step it left; the state names the next step', async () => {
    const { port } = await start({ SETUP_CODE_DIGEST: digest() });
    const a = await call(port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } });
    const ck = cookieOf(a.cookie);
    assert.equal((await call(port, 'GET', '/api/v1/setup/session', { cookie: ck })).body.step, 'provider');
    assert.equal((await call(port, 'PUT', '/api/v1/setup/session/provider', { cookie: ck, body: provider })).status, 200);
    const again = await call(port, 'GET', '/api/v1/setup/session', { cookie: ck });
    assert.equal(again.status, 200);
    assert.equal(again.body.state, 'verifying');
    assert.equal(again.body.step, 'test');
    assert.equal((again.body.pending as { adminEmail: string }).adminEmail, 'admin@example.com');
    const st = await call(port, 'GET', '/api/v1/setup/state', { cookie: ck });
    assert.equal(st.body.unfinished, true);
    assert.equal(st.body.resumable, true);
  });

  it('session B is not given access and is told how to issue a new code', async () => {
    const { port } = await start({ SETUP_CODE_DIGEST: digest() });
    const a = await call(port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } });
    const ck = cookieOf(a.cookie);
    const st = await call(port, 'GET', '/api/v1/setup/state');
    assert.equal(st.body.unfinished, true);
    assert.equal(st.body.resumable, false);
    assert.equal(st.body.reissueCommand, SETUP_REISSUE_UNKNOWN);
    assert.equal((await call(port, 'GET', '/api/v1/setup/session')).status, 401);
    assert.equal((await call(port, 'GET', '/api/v1/setup/session', { cookie: 'factory_setup=' + 'B'.repeat(43) })).status, 401);
    assert.equal((await call(port, 'PUT', '/api/v1/setup/session/provider', { body: provider })).status, 401);
    const again = await call(port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } });
    assert.equal(again.status, 409);
    assert.match(String(again.body.message), /not finished[\s\S]*factory setup reissue --deployment <id>/);
    // Session A is unaffected by the refusal.
    assert.equal((await call(port, 'GET', '/api/v1/setup/session', { cookie: ck })).status, 200);
  });

  it('a new code replaces the claim: the new code claims, the old session ends', async () => {
    const setup = await SetupStore.open();
    let s = await start({ SETUP_CODE_DIGEST: digest() }, setup);
    const a = await call(s.port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } });
    const ckA = cookieOf(a.cookie);
    assert.equal((await call(s.port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } })).status, 409);
    server!.close();
    s = await start({ SETUP_CODE_DIGEST: digest({ issueId: 'issue-0002-abcd', issuedAt: iso(Date.now() + 1000) }) }, setup);
    const b = await call(s.port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } });
    assert.equal(b.status, 200);
    const ckB = cookieOf(b.cookie);
    assert.equal((await call(s.port, 'GET', '/api/v1/setup/session', { cookie: ckB })).status, 200);
    assert.equal((await call(s.port, 'GET', '/api/v1/setup/session', { cookie: ckA })).status, 401);
  });

  it('an expired session is recoverable with a new code without wiping the saved provider and admin', async () => {
    const setup = await SetupStore.open();
    let s = await start({ SETUP_CODE_DIGEST: digest() }, setup);
    const a = await call(s.port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } });
    const ckA = cookieOf(a.cookie);
    assert.equal((await call(s.port, 'PUT', '/api/v1/setup/session/provider', { cookie: ckA, body: provider })).status, 200);
    const doc = setup.get() as SetupDoc;
    doc.session!.lastSeenAt = iso(Date.now() - SETUP_IDLE_MS - 1000);
    await setup.put(doc, 'test');
    assert.equal((await call(s.port, 'GET', '/api/v1/setup/session', { cookie: ckA })).status, 401);
    const expired = await call(s.port, 'GET', '/api/v1/setup/state');
    assert.equal(expired.body.unfinished, true);
    assert.equal(expired.body.resumable, false);
    server!.close();
    s = await start({ SETUP_CODE_DIGEST: digest({ issueId: 'issue-0002-abcd', issuedAt: iso(Date.now() + 1000) }) }, setup);
    const b = await call(s.port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } });
    assert.equal(b.status, 200, JSON.stringify(b.body));
    assert.equal(b.body.state, 'verifying');
    assert.equal(b.body.step, 'test');
    assert.equal((b.body.pending as { adminEmail: string }).adminEmail, 'admin@example.com');
    assert.equal(((b.body.pending as { provider: { clientId: string } }).provider).clientId, 'client-1');
    const ckB = cookieOf(b.cookie);
    const resumed = await call(s.port, 'GET', '/api/v1/setup/session', { cookie: ckB });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.body.step, 'test');
    assert.equal((resumed.body.pending as { adminEmail: string }).adminEmail, 'admin@example.com');
    assert.equal((await call(s.port, 'GET', '/api/v1/setup/session', { cookie: ckA })).status, 401);
  });

  it('a finished setup shows used and never resumes', async () => {
    const setup = await SetupStore.open();
    await setup.put({ phase: 'locked', lockedAt: iso(Date.now()) }, 'test');
    const { port } = await start({ SETUP_CODE_DIGEST: digest() }, setup);
    const st = await call(port, 'GET', '/api/v1/setup/state');
    assert.equal(st.body.state, 'locked');
    assert.equal(st.body.unfinished, undefined);
    assert.equal((await call(port, 'GET', '/api/v1/setup/session')).status, 401);
  });

  for (const install of ['terraform', 'compose'] as const) {
    it(`a fresh, unclaimed ${install} setup already names its own reissue command (the lost-code hint)`, async () => {
      const { port } = await start({ SETUP_CODE_DIGEST: digest({ install }) });
      const st = await call(port, 'GET', '/api/v1/setup/state');
      assert.equal(st.body.state, 'unconfigured');
      assert.match(String(st.body.reissueCommand), install === 'terraform' ? /output -raw setup_code_command/ : /scripts\/issue-setup-code\.mjs --reissue --install compose --deployment <id> --environment <env> --region <region>/);
    });
  }

  it('a digest with no install field names both reissue ways, not only the installer command', async () => {
    const { port } = await start({ SETUP_CODE_DIGEST: digest() });
    const cmd = String((await call(port, 'GET', '/api/v1/setup/state')).body.reissueCommand);
    assert.match(cmd, /factory setup reissue --deployment <id>/);
    assert.match(cmd, /setup_code_command/);
  });

  for (const [install, want] of [[undefined, /factory setup reissue --deployment <id>/], ['installer', /factory setup reissue --deployment <id>/], ['terraform', /output -raw setup_code_command/], ['compose', /scripts\/issue-setup-code\.mjs --reissue/]] as const) {
    it(`the already-used message names the ${install ?? 'default'} install's own command`, async () => {
      const setup = await SetupStore.open();
      const { port } = await start({ SETUP_CODE_DIGEST: digest(install ? { install } : {}) }, setup);
      assert.equal((await call(port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } })).status, 200);
      const used = await call(port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } });
      assert.equal(used.status, 409);
      assert.match(String(used.body.message), want);
      assert.match(String((await call(port, 'GET', '/api/v1/setup/state')).body.reissueCommand), want);
      await setup.put({ phase: 'locked', lockedAt: iso(Date.now()) }, 'test');
      const locked = await call(port, 'GET', '/api/v1/setup/state');
      assert.equal(locked.body.state, 'locked');
      assert.match(String(locked.body.reissueCommand), want);
    });
  }

  it('a resumed setup never stores or returns the plain code', async () => {
    const setup = await SetupStore.open();
    const { state, port } = await start({ SETUP_CODE_DIGEST: digest() }, setup);
    const a = await call(port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } });
    const ck = cookieOf(a.cookie);
    await call(port, 'PUT', '/api/v1/setup/session/provider', { cookie: ck, body: provider });
    const r = await call(port, 'GET', '/api/v1/setup/session', { cookie: ck });
    const st = await call(port, 'GET', '/api/v1/setup/state', { cookie: ck });
    const all = JSON.stringify([r.body, st.body, setup.get(), state.ledger.query()]);
    assert.ok(!all.includes(NORMAL));
    assert.ok(!all.includes(CODE));
  });
});
