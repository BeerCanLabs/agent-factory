// E2-S3 (#1122): an identity-provider group maps to a role; members get it at their next sign-in.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { RunTokens, type AuthProvider } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApiKeyStore, ApprovalStore, FileDocBackend, GrantStore, PrincipalStore, type GrantsDoc, type PrincipalsDoc } from '@beercanlabs/factory-bouncer';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from './app.js';
import { IdpConfigStore } from './idp-config.js';
import { SessionStore } from './login.js';

const ISSUER = 'https://idp.test';
const BASE = 'https://factory.test';
const ACTORS: Record<string, string> = { 'tok-gm-admin': 'user:admin', 'tok-gm-alice': 'user:alice' }; // secret-scan:allow (test fixture)
const bearer: AuthProvider = {
  name: 'gm-identity-only',
  async verify(authorization) {
    const actor = ACTORS[authorization?.replace(/^Bearer /, '') ?? ''];
    return actor ? { ok: true, principal: { actor, roles: [] } } : { ok: false, reason: 'unknown token' };
  },
};

describe('E2-S3: groups claim to role mapping (#1122)', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let state: FactoryState;
  let ledger: MemoryLedger;
  let port = 0;
  let nextUser: Record<string, unknown> = {};
  const challenges = new Map<string, string>();

  const idpFetch = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const j = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/.well-known/openid-configuration') return j({ authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, userinfo_endpoint: `${ISSUER}/userinfo` });
    if (u.pathname === '/token') {
      const f = new URLSearchParams(String(init?.body));
      const want = challenges.get(f.get('code')!);
      const got = createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url');
      return want && want === got ? j({ access_token: 'at' }) : j({ error: 'invalid_grant' }, 400);
    }
    if (u.pathname === '/userinfo') return j(nextUser);
    return j({ error: 'nope' }, 404);
  }) as typeof fetch;

  const get = (path: string, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${port}${path}`, { headers, redirect: 'manual' });
  const call = async (method: string, path: string, token?: string, body?: unknown) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  /** Signs a person in through the mock provider, which sends `user` as its userinfo. */
  async function signIn(user: Record<string, unknown>) {
    nextUser = user;
    const start = await get('/api/v1/auth/oidc/start');
    const auth = new URL(start.headers.get('location')!);
    const code = `code-${Math.random().toString(36).slice(2)}`;
    challenges.set(code, auth.searchParams.get('code_challenge')!);
    const r = await get(`/api/v1/auth/oidc/callback?code=${code}&state=${encodeURIComponent(auth.searchParams.get('state')!)}`, { cookie: (start.headers.get('set-cookie') ?? '').split(';')[0] });
    assert.equal(r.status, 302, 'sign-in succeeds');
    return r;
  }
  const fleetRoles = (email: string) => {
    const p = state.principals!.findByEmail(email);
    return p ? state.grants!.list({ subject: p.id, scopeKind: 'fleet' }).map((g) => g.role).sort() : [];
  };
  const setMappings = (mappings: unknown, token = 'tok-gm-admin') => call('PUT', '/api/v1/setup/idp/group-mappings/oidc', token, { mappings });
  const rows = () => ledger.query() as Array<Record<string, unknown>>;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'e2s3-'));
    ledger = new MemoryLedger();
    const principals = await PrincipalStore.open(new FileDocBackend<PrincipalsDoc>(join(dir, 'principals.json')));
    const grants = await GrantStore.open(new FileDocBackend<GrantsDoc>(join(dir, 'grants.json')), { principals });
    await principals.create({ id: 'user:admin', displayName: 'Admin', emails: ['admin@example.com'], by: 'user:admin' });
    await principals.create({ id: 'user:alice', displayName: 'Alice', emails: ['alice@example.com'], by: 'user:admin' });
    await grants.grant({ subject: 'user:admin', scope: { kind: 'fleet' }, role: 'admin', by: 'user:admin', granterIsAdmin: true });
    await grants.grant({ subject: 'user:alice', scope: { kind: 'fleet' }, role: 'viewer', by: 'user:admin', granterIsAdmin: true });
    state = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger,
      auth: bearer,
      principals,
      grants,
      version: '0.1.0',
      providers: [envProvider({ GM_IDP_SECRET: 'idp-client-secret' })], // secret-scan:allow (test fixture)
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('gm-run-token-key-0123456789abcdef0123'), // secret-scan:allow (test fixture)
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
    await state.idpConfig.put({ providers: [{ id: 'oidc', clientId: 'factory-client', issuer: ISSUER, clientSecretRef: 'GM_IDP_SECRET' }] }, 'user:admin');
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
  });
  after(async () => {
    cp.closeAllConnections?.();
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('AC1: a member of a mapped group holds the role after that sign-in, and the change is ledgered', async () => {
    const set = await setMappings([{ group: 'g1', role: 'admin' }]);
    assert.equal(set.status, 200);
    assert.deepEqual((await call('GET', '/api/v1/setup/idp/group-mappings', 'tok-gm-admin')).body.mappings, [{ provider: 'oidc', group: 'g1', role: 'admin' }]);
    assert.deepEqual(fleetRoles('alice@example.com'), ['viewer']);
    await signIn({ email: 'alice@example.com', email_verified: true, groups: ['g1', 'other'] });
    assert.deepEqual(fleetRoles('alice@example.com'), ['admin', 'viewer']);
    assert.ok(rows().some((r) => r.action === 'IDP_GROUP_MAPPINGS_SET:oidc' && r.actor === 'user:admin'));
    assert.ok(rows().some((r) => r.action === 'GROUP_MAPPING_ROLE_GRANTED' && r.role === 'admin'));
    // A second sign-in changes nothing and grants nothing twice.
    await signIn({ email: 'alice@example.com', email_verified: true, groups: ['g1'] });
    assert.equal(rows().filter((r) => r.action === 'GROUP_MAPPING_ROLE_GRANTED').length, 1);
  });

  it('AC1: a person with no principal yet is created and granted the mapped role at first sign-in', async () => {
    await signIn({ email: 'newcomer@example.com', email_verified: true, groups: ['G1'] });
    assert.deepEqual(fleetRoles('newcomer@example.com'), ['admin']);
  });

  it('AC2: when the mapping is removed, the next sign-in no longer grants the role; a role granted by hand stays', async () => {
    await state.grants!.grant({ subject: 'user:alice', scope: { kind: 'fleet' }, role: 'operator', by: 'user:admin', granterIsAdmin: true });
    assert.equal((await setMappings([])).status, 200);
    await signIn({ email: 'alice@example.com', email_verified: true, groups: ['g1'] });
    assert.deepEqual(fleetRoles('alice@example.com'), ['operator', 'viewer'], 'mapped admin gone; hand-granted viewer and operator remain');
    assert.ok(rows().some((r) => r.action === 'GROUP_MAPPING_ROLE_REVOKED' && r.role === 'admin'));
  });

  it('AC2: leaving the group revokes the mapped role, but a role granted by hand with the same name is not removed', async () => {
    await setMappings([{ group: 'g2', role: 'viewer' }, { group: 'g1', role: 'admin' }]);
    await signIn({ email: 'alice@example.com', email_verified: true, groups: ['g1', 'g2'] });
    assert.deepEqual(fleetRoles('alice@example.com'), ['admin', 'operator', 'viewer']);
    await signIn({ email: 'alice@example.com', email_verified: true, groups: ['g2'] });
    assert.deepEqual(fleetRoles('alice@example.com'), ['operator', 'viewer']);
    await setMappings([]);
    await signIn({ email: 'alice@example.com', email_verified: true, groups: ['g2'] });
    assert.deepEqual(fleetRoles('alice@example.com'), ['operator', 'viewer'], 'the hand-granted viewer survives');
  });

  it('AC3: a token with no groups claim signs in and is granted no mapped role', async () => {
    await setMappings([{ group: 'g1', role: 'admin' }]);
    const r = await signIn({ email: 'bob@example.com', email_verified: true });
    assert.ok((r.headers.get('set-cookie') ?? '').includes('HttpOnly'));
    assert.deepEqual(fleetRoles('bob@example.com'), []);
    await signIn({ email: 'bob@example.com', email_verified: true, groups: 'g1' });
    assert.deepEqual(fleetRoles('bob@example.com'), [], 'a groups claim that is not a list grants nothing');
  });

  it('AC4: a caller without the admin privilege gets 403 on set and on list, and each attempt is ledgered', async () => {
    const before = rows().filter((r) => r.action === 'AUTHZ_DENIED' && r.actor === 'user:alice' && r.privilege === 'grants.manage').length;
    const set = await setMappings([{ group: 'g9', role: 'admin' }], 'tok-gm-alice');
    assert.equal(set.status, 403);
    assert.equal((await call('GET', '/api/v1/setup/idp/group-mappings', 'tok-gm-alice')).status, 403);
    assert.equal(rows().filter((r) => r.action === 'AUTHZ_DENIED' && r.actor === 'user:alice' && r.privilege === 'grants.manage').length, before + 2);
    assert.ok(!(await call('GET', '/api/v1/setup/idp/group-mappings', 'tok-gm-admin')).body.mappings.some((m: { group: string }) => m.group === 'g9'), 'nothing was stored');
    assert.equal((await setMappings([{ group: 'g9', role: 'admin' }], 'nope')).status, 401);
  });

  it('refuses a role that is not mappable, an unknown provider, and keeps the mapping when the providers are re-saved', async () => {
    assert.equal((await setMappings([{ group: 'g1', role: 'gatekeeper-egress' }])).status, 400);
    assert.equal((await call('PUT', '/api/v1/setup/idp/group-mappings/entra', 'tok-gm-admin', { mappings: [] })).status, 404);
    await setMappings([{ group: 'g1', role: 'admin' }]);
    await state.idpConfig!.put(state.idpConfig!.get(), 'user:admin');
    assert.deepEqual(state.idpConfig!.groupMappings('oidc'), [{ group: 'g1', role: 'admin' }]);
  });

  it('ledger rows name the real provider, not oidc', async () => {
    await state.idpConfig!.setGroupMappings('entra', [{ group: 'g1', role: 'operator' }], 'user:admin');
    const { applyGroupRoles } = await import('./idp-group-mappings.js');
    const out = await applyGroupRoles(state, { provider: 'entra', email: 'carol@example.com', groups: ['g1'] });
    assert.deepEqual(out.granted, ['operator']);
    assert.ok(rows().some((r) => r.action === 'GROUP_MAPPING_ROLE_GRANTED' && r.actor === 'idp-group-mapping:entra' && r.subject === 'entra:carol@example.com'));
    await applyGroupRoles(state, { provider: 'entra', email: 'carol@example.com', groups: [] });
    assert.ok(rows().some((r) => r.action === 'GROUP_MAPPING_ROLE_REVOKED' && r.subject === 'entra:carol@example.com'));
  });

  it('a grant an old mapping minted for the retired approver role is revoked at next sign-in', async () => {
    const { applyGroupRoles } = await import('./idp-group-mappings.js');
    await state.idpConfig!.setGroupMappings('entra', [{ group: 'g1', role: 'viewer' }], 'user:admin');
    const gdir = join(dir, 'grants-legacy');
    const first = await GrantStore.open(new FileDocBackend<GrantsDoc>(gdir), { principals: state.principals! });
    const s1 = { ...state, grants: first } as FactoryState;
    await applyGroupRoles(s1, { provider: 'entra', email: 'dana@example.com', groups: ['g1'] });
    const subject = state.principals!.findByEmail('dana@example.com')!.id;
    const viewerId = first.list({ subject, scopeKind: 'fleet' }).find((x) => x.id.startsWith('gm-entra-viewer-'))!.id;
    const legacyId = viewerId.replace('-viewer-', '-approver-');
    // Simulate a grant minted by an old mapping to approver: the stored snapshot, as it would exist before the upgrade.
    const inner = new FileDocBackend<GrantsDoc>(gdir);
    const rewrite = <S extends { data: GrantsDoc } | undefined>(snap: S): S =>
      snap && ({ ...snap, data: { grants: snap.data.grants.map((g) => (g.id === viewerId ? { ...g, id: legacyId, role: 'approver' } : g)) } } as unknown as S);
    const legacyBackend = {
      description: inner.description,
      loadState: async () => { const st = await inner.loadState(); return { ...st, snapshot: rewrite(st.snapshot as never) } as never; },
      loadLatest: async () => rewrite((await inner.loadLatest()) as never),
      write: (snap: never) => inner.write(snap),
    };
    const reopened = await GrantStore.open(legacyBackend as never, { principals: state.principals! });
    const stateOf = () => reopened.list({ subject, scopeKind: 'fleet' }).find((x) => x.id === legacyId)?.state;
    assert.equal(stateOf(), 'active');
    await applyGroupRoles({ ...state, grants: reopened } as FactoryState, { provider: 'entra', email: 'dana@example.com', groups: ['g1'] });
    assert.notEqual(stateOf(), 'active');
    assert.ok(rows().some((r) => r.action === 'GROUP_MAPPING_ROLE_REVOKED' && r.role === 'approver' && r.subject === 'entra:dana@example.com'));
  });

  it('the groups claim is read from an Entra id_token too', async () => {
    const { entraIdTokenClaims } = await import('./login.js');
    const payload = Buffer.from(JSON.stringify({ iss: 'https://login.example.test/t/v2.0', aud: 'cid', exp: 4102444800, email: 'a@example.com', groups: ['g1'] })).toString('base64url');
    assert.deepEqual(entraIdTokenClaims(`h.${payload}.s`, { issuer: 'https://login.example.test/t/v2.0', clientId: 'cid' }), { email: 'a@example.com', groups: ['g1'] });
  });
});
