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
async function call(port: number, method: string, path: string, opts: { body?: unknown; cookie?: string; xff?: string; contentType?: string } = {}): Promise<Res> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['content-type'] = opts.contentType ?? 'application/json';
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.xff) headers['x-forwarded-for'] = opts.xff;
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
    assert.deepEqual((await call(port, 'GET', '/api/v1/setup/state')).body, { state: 'unconfigured', recoveryOpen: false });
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
    assert.deepEqual((await call(s.port, 'GET', '/api/v1/setup/state')).body, { state: 'locked', recoveryOpen: false });
    assert.equal((await call(s.port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } })).status, 409);
    server!.close();
    // Issued after the lock: recovery is open, and the claim is a recovery session.
    s = await start({ SETUP_CODE_DIGEST: digest({ issueId: 'issue-0002-abcd' }) }, setup);
    assert.deepEqual((await call(s.port, 'GET', '/api/v1/setup/state')).body, { state: 'locked', recoveryOpen: true });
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
    assert.deepEqual((await call(port, 'GET', '/api/v1/setup/state')).body, { state: 'locked', recoveryOpen: false });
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
    return { state, port: a.port, cookie: cookieOf(r.cookie)!, secrets };
  }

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
  afterEach(() => server?.close());
  let nextUser: Record<string, unknown> = {};
  const challenges = new Map<string, string>();
  let lastTokenForm: URLSearchParams | undefined;
  const idpFetch = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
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
    nextUser = user;
    const t = await fetch(`http://127.0.0.1:${port}/api/v1/setup/session/test`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: 'https://console.test' }, body: '{}' });
    assert.equal(t.status, 200);
    const startUrl = new URL(((await t.json()) as { startUrl: string }).startUrl);
    assert.equal(startUrl.origin, 'https://auth.test');
    const start = await fetch(`http://127.0.0.1:${port}${startUrl.pathname}${startUrl.search}`, { redirect: 'manual' });
    assert.equal(start.status, 302);
    const auth = new URL(start.headers.get('location')!);
    assert.equal(auth.origin + auth.pathname, `${ISSUER}/authorize`);
    assert.equal(auth.searchParams.get('client_id'), 'setup-client');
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
    assert.deepEqual((await call(port, 'GET', '/api/v1/setup/state')).body, { state: 'locked', recoveryOpen: false });
    assert.equal((await call(port, 'GET', '/api/v1/setup/session', { cookie })).status, 401, 'the setup session ends at the lock');
    assert.ok(state.ledger.query().some((e) => e.action === 'SETUP_LOCKED'));

    // Recovery: a code issued after the lock reopens setup; the new provider joins the existing one.
    secrets.set('SETUP_CODE_DIGEST', digest({ issueId: 'issue-0002-abcd', issuedAt: iso(Date.now() + 1000) }));
    invalidateSecret(state, 'SETUP_CODE_DIGEST');
    assert.deepEqual((await call(port, 'GET', '/api/v1/setup/state')).body, { state: 'locked', recoveryOpen: true });
    const rc = await call(port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } });
    assert.equal(rc.status, 200);
    assert.equal(rc.body.recovery, true);
    const rcookie = cookieOf(rc.cookie)!;
    assert.equal((await call(port, 'PUT', '/api/v1/setup/session/provider', { cookie: rcookie, body: { provider: { id: 'oidc', clientId: 'setup-client', issuer: ISSUER }, adminEmail: 'second@example.com' } })).status, 200);
    const rec = await testSignIn(port, rcookie, { email: 'second@example.com', email_verified: true });
    assert.equal(rec.headers.get('location'), 'https://console.test/');
    assert.equal(activeHumanAdmins(state.grants!).length, 2, 'recovery adds an admin; nobody is removed');
    assert.ok(state.ledger.query().some((e) => e.action === 'SETUP_RECOVERED'));
    assert.deepEqual((await call(port, 'GET', '/api/v1/setup/state')).body, { state: 'locked', recoveryOpen: false });
  });

  it('an unverified email never locks setup', async () => {
    const { state, port } = await boot(new Map([['SETUP_CODE_DIGEST', digest()]]));
    const cookie = cookieOf((await call(port, 'POST', '/api/v1/setup/claim', { body: { code: CODE } })).cookie)!;
    await call(port, 'PUT', '/api/v1/setup/session/provider', { cookie, body: { provider: { id: 'oidc', clientId: 'setup-client', issuer: ISSUER }, clientSecret: 's', adminEmail: 'owner@example.com' } });
    const r = await testSignIn(port, cookie, { email: 'owner@example.com', email_verified: false });
    assert.equal(r.status, 403);
    assert.equal(state.idpConfig!.configured, false);
    assert.equal((await call(port, 'GET', '/api/v1/setup/state')).body.state, 'verifying');
  });
});
