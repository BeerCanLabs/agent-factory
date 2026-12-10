// #865: first-admin setup. A fresh install creates its first admin with a one-time bootstrap token.
import { describe, it, beforeEach, afterEach } from 'node:test';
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
import { BOOTSTRAP_MAX_FAILURES, bootstrapTokenFromEnv } from './first-admin.js';
import { IdpConfigStore } from './idp-config.js';
import { activeHumanAdmins, RECOVERY_RUNBOOK_PATH } from './recover.js';

const TOKEN = 'bt-test-token-0123456789abcdef'; // secret-scan:allow (test fixture)
const sha = (t: string) => createHash('sha256').update(t).digest('hex');
const inAnHour = () => new Date(Date.now() + 3_600_000).toISOString();
const anHourAgo = () => new Date(Date.now() - 3_600_000).toISOString();

async function makeState(token: { sha256: string; expiresAt: string } | undefined): Promise<FactoryState> {
  const principals = await PrincipalStore.open();
  const grants = await GrantStore.open(new MemoryDocBackend(), { principals });
  const state = {
    agents: new Map(),
    ledger: new MemoryLedger(),
    auth: bearerAuth([]),
    version: 'test',
    providers: [envProvider({})],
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
    ...(token ? { bootstrapToken: token } : {}),
  };
  return state as unknown as FactoryState;
}

async function post(port: number, body: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/setup/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {}, text };
}

describe('first-admin setup with a one-time bootstrap token (#865)', { concurrency: false }, () => {
  let server: http.Server;
  let port: number;
  let state: FactoryState;

  async function start(token: { sha256: string; expiresAt: string } | undefined) {
    state = await makeState(token);
    server = createFactoryServer(state);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const a = server.address();
    if (!a || typeof a === 'string') throw new Error('no port');
    port = a.port;
  }
  afterEach(() => server?.close());

  it('success: the first admin gets a fleet admin grant, the providers are set once, the token is burned, and nothing secret is returned', async () => {
    await start({ sha256: sha(TOKEN), expiresAt: inAnHour() });
    const r = await post(port, { token: TOKEN, email: 'First.Admin@Example.com', idps: [{ id: 'google', clientId: 'client-1', clientSecretRef: 'factory/prod/GOOGLE_SECRET' }] }); // secret-scan:allow fixture: a secret reference name, not a value
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.idpApplied, true);
    assert.equal(r.body.setupComplete, true);
    assert.deepEqual(r.body.providers, ['google']);
    assert.deepEqual(r.body.signIn, { path: '/login' });
    assert.ok(!r.text.includes(TOKEN) && !/fk_/.test(r.text), 'no token or key in the response');
    const p = state.principals!.findByEmail('first.admin@example.com');
    assert.ok(p && activeHumanAdmins(state.grants!).includes(p.id));
    const actions = state.ledger.query().map((e) => e.action);
    assert.ok(actions.some((a) => a.startsWith('BOOTSTRAP_TOKEN_CONSUMED:')));
    assert.ok(actions.includes('BOOTSTRAP_ADMIN'));
    assert.ok(actions.includes('IDP_CONFIG_SET:google'));
    assert.equal(state.bootstrapAdmin, 'bootstrapped');
    assert.ok(!JSON.stringify(state.ledger.query()).includes(TOKEN), 'the ledger never holds the token');
    assert.equal(state.ledger.verify().ok, true);
  });

  it('replay: the same token a second time is rejected, and a restart (same ledger) does not reopen it', async () => {
    await start({ sha256: sha(TOKEN), expiresAt: inAnHour() });
    assert.equal((await post(port, { token: TOKEN, email: 'a@example.com' })).status, 200);
    const again = await post(port, { token: TOKEN, email: 'b@example.com' });
    assert.equal(again.status, 409);
    assert.equal(again.body.error, 'bootstrap_token_used');
    assert.equal(state.principals!.findByEmail('b@example.com'), undefined, 'no second admin');
    // Even with the admin gone (zero admins again), the burned token stays burned: the ledger row survives a restart.
    server.close();
    const ledger = state.ledger;
    const fresh = await makeState({ sha256: sha(TOKEN), expiresAt: inAnHour() });
    (fresh as { ledger: unknown }).ledger = ledger;
    state = fresh;
    server = createFactoryServer(state);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as { port: number }).port;
    const afterRestart = await post(port, { token: TOKEN, email: 'c@example.com' });
    assert.equal(afterRestart.status, 409);
    assert.equal(afterRestart.body.error, 'bootstrap_token_used');
  });

  it('expiry: a token past its window is refused with 410 and creates no admin', async () => {
    await start({ sha256: sha(TOKEN), expiresAt: anHourAgo() });
    const r = await post(port, { token: TOKEN, email: 'late@example.com' });
    assert.equal(r.status, 410);
    assert.equal(r.body.error, 'bootstrap_token_expired');
    assert.equal(activeHumanAdmins(state.grants!).length, 0);
    assert.equal(state.ledger.query().some((e) => e.action.startsWith('BOOTSTRAP_TOKEN_CONSUMED')), false, 'an expired attempt does not burn the token');
  });

  it('a wrong token is 403, is rate limited after repeated failures (even for the right token), and creates no admin', async () => {
    await start({ sha256: sha(TOKEN), expiresAt: inAnHour() });
    for (let i = 0; i < BOOTSTRAP_MAX_FAILURES; i++) assert.equal((await post(port, { token: `wrong-${i}`, email: 'x@example.com' })).status, 403);
    const locked = await post(port, { token: TOKEN, email: 'x@example.com' });
    assert.equal(locked.status, 429);
    assert.match(String(locked.body.message), /factory setup reissue/, 'the lockout points at reissuing the code');
    assert.equal(activeHumanAdmins(state.grants!).length, 0);
  });

  it('closed once an admin exists: a valid token cannot add another, and the answer points at the cloud-credential runbook', async () => {
    await start({ sha256: sha(TOKEN), expiresAt: inAnHour() });
    const existing = await state.principals!.create({ displayName: 'Existing', emails: ['existing@example.com'], by: 'test' });
    await state.grants!.grant({ subject: existing.id, scope: { kind: 'fleet' }, role: 'admin', by: 'test', granterIsAdmin: true });
    const r = await post(port, { token: TOKEN, email: 'intruder@example.com' });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'bootstrap_closed');
    assert.equal(r.body.recoveryRunbook, RECOVERY_RUNBOOK_PATH);
    assert.equal(state.principals!.findByEmail('intruder@example.com'), undefined);
    // The token was not burned by a refused call, and a wrong token still learns nothing about the admin.
    assert.equal((await post(port, { token: 'nope', email: 'x@example.com' })).status, 403);
  });

  it('the route does not exist when no token is configured', async () => {
    await start(undefined);
    assert.equal((await post(port, { token: TOKEN, email: 'a@example.com' })).status, 404);
    assert.equal(activeHumanAdmins(state.grants!).length, 0);
  });

  it('providers are not overwritten when some are already configured, and bad provider config is refused before anything is written', async () => {
    await start({ sha256: sha(TOKEN), expiresAt: inAnHour() });
    const bad = await post(port, { token: TOKEN, email: 'a@example.com', idps: [{ id: 'google', clientId: 'c', clientSecret: 'literal' }] });
    assert.equal(bad.status, 400);
    assert.equal(activeHumanAdmins(state.grants!).length, 0);
    assert.equal(state.ledger.query().some((e) => e.action.startsWith('BOOTSTRAP_TOKEN_CONSUMED')), false);
    await state.idpConfig!.put({ providers: [{ id: 'oidc', clientId: 'c', issuer: 'https://idp.example.com' }] }, 'test');
    const ok = await post(port, { token: TOKEN, email: 'a@example.com', idps: [{ id: 'google', clientId: 'other' }] });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.idpApplied, false);
    assert.deepEqual(state.idpConfig!.get().providers.map((p) => p.id), ['oidc']);
  });

  it('an email is required, and only POST is accepted', async () => {
    await start({ sha256: sha(TOKEN), expiresAt: inAnHour() });
    assert.equal((await post(port, { token: TOKEN })).status, 400);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/v1/setup/bootstrap`)).status, 405);
  });

  it('bootstrapTokenFromEnv: digest and expiry only; malformed means no token', () => {
    assert.deepEqual(bootstrapTokenFromEnv({ FACTORY_BOOTSTRAP_TOKEN_SHA256: sha(TOKEN).toUpperCase(), FACTORY_BOOTSTRAP_TOKEN_EXPIRES_AT: '2030-01-01T00:00:00Z' }), { sha256: sha(TOKEN), expiresAt: '2030-01-01T00:00:00.000Z' });
    assert.equal(bootstrapTokenFromEnv({ FACTORY_BOOTSTRAP_TOKEN_SHA256: 'abc', FACTORY_BOOTSTRAP_TOKEN_EXPIRES_AT: '2030-01-01T00:00:00Z' }), undefined);
    assert.equal(bootstrapTokenFromEnv({ FACTORY_BOOTSTRAP_TOKEN_SHA256: sha(TOKEN), FACTORY_BOOTSTRAP_TOKEN_EXPIRES_AT: 'not a date' }), undefined);
    assert.equal(bootstrapTokenFromEnv({}), undefined);
  });
});

describe('#939 setup code from the SETUP_CODE_DIGEST secret', { concurrency: false }, () => {
  const CODE = 'ABCDE-FGHJK-MNPQR-STV1X'; // secret-scan:allow (test fixture)
  const digest = (over: Record<string, unknown> = {}) => JSON.stringify({ v: 1, sha256: sha('ABCDEFGHJKMNPQRSTV1X'), expiresAt: inAnHour(), issueId: 'issue-0001-abcd', ...over });
  let server: http.Server | undefined;
  afterEach(() => server?.close());
  async function startWith(secretDigest: string | undefined, envToken?: { sha256: string; expiresAt: string }) {
    const state = await makeState(envToken);
    (state as unknown as { providers: unknown[] }).providers = [envProvider(secretDigest ? { SETUP_CODE_DIGEST: secretDigest } : {})];
    server = createFactoryServer(state);
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const a = server.address();
    if (!a || typeof a === 'string') throw new Error('no port');
    return { state, port: a.port };
  }

  it('accepts the code in any case, with or without hyphens, and look-alike letters; then it is used', async () => {
    const { state, port } = await startWith(digest());
    const loose = 'abcde fghjk mnpqr stvlx';
    const r = await post(port, { token: loose, email: 'owner@example.com', idps: [{ id: 'google', clientId: 'c' }] });
    assert.equal(r.status, 200, r.text);
    assert.equal(activeHumanAdmins(state.grants!).length, 1);
    assert.equal((await post(port, { token: CODE, email: 'owner@example.com' })).status, 409);
  });

  it('refuses a wrong code and an expired one; a malformed record keeps the route closed', async () => {
    let s = await startWith(digest());
    assert.equal((await post(s.port, { token: 'ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ', email: 'owner@example.com' })).status, 403);
    server!.close();
    s = await startWith(digest({ expiresAt: anHourAgo() }));
    assert.equal((await post(s.port, { token: CODE, email: 'owner@example.com' })).status, 410);
    server!.close();
    s = await startWith('{"sha256":"nope"}');
    assert.equal((await post(s.port, { token: CODE, email: 'owner@example.com' })).status, 404);
  });

  it('the secret record wins over the #865 task-environment digest (a reissue needs no redeploy)', async () => {
    const { port } = await startWith(digest(), { sha256: sha(TOKEN), expiresAt: inAnHour() });
    assert.equal((await post(port, { token: TOKEN, email: 'owner@example.com' })).status, 403);
    assert.equal((await post(port, { token: CODE, email: 'owner@example.com', idps: [{ id: 'google', clientId: 'c' }] })).status, 200);
  });
});
