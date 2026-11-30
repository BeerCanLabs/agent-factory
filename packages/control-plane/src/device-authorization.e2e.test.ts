import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { RunTokens, canonicalAccessResource, hashApiKey, verifyAccessToken } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import {
  ApiKeyStore,
  ApprovalStore,
  FileDocBackend,
  GrantStore,
  MemoryDocBackend,
  PrincipalStore,
  docBackendFromUri,
  type ApiKeysDoc,
  type GrantsDoc,
  type PrincipalsDoc,
} from '@beercanlabs/factory-bouncer';
import { GroupStore } from '@beercanlabs/factory-registrar';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from './app.js';
import { DEVICE_AUTHORIZATION_GRANT } from './as-discovery.js';
import {
  DEVICE_USER_CODE_PATTERN,
  McpOAuthStore,
  REFRESH_DEVICE_MS,
  approveDeviceCode,
  denyDeviceCode,
  type McpOAuthDoc,
} from './mcp-oauth.js';
import { ROUTE_EXCEPTIONS, getMcpSchemaCatalog, getOpenApiDocument } from './route-registry.js';

const BASE = 'https://factory.test';
const CLIENT_ID = 'higgins-tesla';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

describe('RFC 8628 device authorization (#598)', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let state: FactoryState;
  let ledger: MemoryLedger;
  let backend: MemoryDocBackend<McpOAuthDoc>;
  let port = 0;
  let clock = Date.now();

  const postForm = (path: string, params: Record<string, string>, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams(params).toString(),
    });

  async function start(path = '/device_authorization', extra: Record<string, string> = {}) {
    const res = await postForm(path, {
      client_id: CLIENT_ID,
      scope: 'mcp',
      resource: `${BASE}/mcp`,
      ...extra,
    });
    const body = (await res.json()) as Record<string, unknown>;
    return { status: res.status, body };
  }

  async function poll(deviceCode: string, path = '/token') {
    const res = await postForm(path, {
      grant_type: DEVICE_GRANT,
      device_code: deviceCode,
      client_id: CLIENT_ID,
    });
    const body = (await res.json()) as Record<string, unknown>;
    return { status: res.status, body };
  }

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'device-auth-'));
    ledger = new MemoryLedger();
    const principals = await PrincipalStore.open(new FileDocBackend<PrincipalsDoc>(join(dir, 'principals.json')));
    const groups = await GroupStore.open(join(dir, 'groups'));
    const grants = await GrantStore.open(new FileDocBackend<GrantsDoc>(join(dir, 'grants.json')), {
      principals,
      knownGroups: (g) => Boolean(groups.getGroup(g)),
    });
    await principals.create({ id: 'user:stephanie', displayName: 'Stephanie', emails: ['stephanie@example.com'], by: 'user:admin' });
    await grants.grant({ subject: 'user:stephanie', scope: { kind: 'fleet' }, role: 'admin', by: 'user:admin', granterIsAdmin: true });
    const keys = await ApiKeyStore.open(docBackendFromUri<ApiKeysDoc>(undefined, join(dir, 'auth', 'keys')));
    backend = new MemoryDocBackend<McpOAuthDoc>();
    const mcpOAuthStore = await McpOAuthStore.open(backend, { now: () => new Date(clock) });
    await mcpOAuthStore.upsertAdminClient({
      clientId: CLIENT_ID,
      clientName: 'Higgins',
      redirectUris: ['http://127.0.0.1/callback'],
      firstParty: false,
    });

    state = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger,
      auth: { name: 'none', verify: async () => ({ ok: false, reason: 'no bearer' }) },
      principals,
      grants,
      groups,
      version: '0.1.0',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('device-auth-run-token-secret-0123456789'),
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
      publicBaseUrl: BASE,
      keys,
      mcpOAuthStore,
    } as FactoryState;

    cp = createFactoryServer(state);
    port = await new Promise<number>((resolve) => {
      cp.listen(0, '127.0.0.1', () => resolve((cp.address() as { port: number }).port));
    });
  });

  after(async () => {
    cp.closeAllConnections?.();
    await new Promise<void>((r) => cp.close(() => r()));
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('AC1: a registered public client receives hashed codes, an 8-character user code, and a 10-minute device grant', async () => {
    const started = await start();
    assert.equal(started.status, 200);
    const deviceCode = String(started.body.device_code);
    const userCode = String(started.body.user_code);
    assert.ok(deviceCode.length >= 32);
    assert.match(userCode, DEVICE_USER_CODE_PATTERN);
    assert.equal(started.body.verification_uri, `${BASE}/device`);
    assert.equal(started.body.verification_uri_complete, `${BASE}/device?user_code=${userCode}`);
    assert.equal(started.body.expires_in, 600);
    assert.equal(started.body.interval, 5);

    const snap = await backend.loadLatest();
    const raw = JSON.stringify(snap?.data ?? {});
    assert.equal(raw.includes(deviceCode), false, 'device code is not stored in plaintext');
    assert.equal(raw.includes(userCode), false, 'user code is not stored in plaintext');
    const row = snap?.data.deviceAuthorizations?.find((d) => d.deviceCodeHash === hashApiKey(deviceCode));
    assert.ok(row);
    assert.equal(row?.userCodeHash, hashApiKey(userCode));
    assert.equal(row?.status, 'pending');

    const reloaded = await McpOAuthStore.open(backend, { now: () => new Date(clock) });
    const described = await reloaded.describeDeviceUserCode(userCode);
    assert.equal(described?.clientId, CLIENT_ID);
    assert.equal(described?.clientName, 'Higgins');
    assert.equal(described?.scope, 'mcp');

    const alias = await start('/api/v1/auth/oauth/device_authorization');
    assert.equal(alias.status, 200);
    assert.match(String(alias.body.user_code), DEVICE_USER_CODE_PATTERN);

    const unknown = await postForm('/device_authorization', { client_id: 'no-such-client', scope: 'mcp', resource: `${BASE}/mcp` });
    assert.equal(unknown.status, 401);
    assert.equal(((await unknown.json()) as { error: string }).error, 'invalid_client');

    const adminOnly = await postForm('/device_authorization', { client_id: CLIENT_ID, scope: 'admin', resource: `${BASE}/mcp` });
    assert.equal(adminOnly.status, 400);
    assert.equal(((await adminOnly.json()) as { error: string }).error, 'invalid_scope');
  });

  it('AC2: an unapproved code is authorization_pending, and polling faster than the interval returns slow_down', async () => {
    const started = await start();
    const deviceCode = String(started.body.device_code);
    const first = await poll(deviceCode);
    assert.equal(first.status, 400);
    assert.equal(first.body.error, 'authorization_pending');

    const fast = await poll(deviceCode);
    assert.equal(fast.status, 400);
    assert.equal(fast.body.error, 'slow_down');
    assert.equal(fast.body.interval, 10);

    clock += 5_000;
    const stillFast = await poll(deviceCode);
    assert.equal(stillFast.body.error, 'slow_down');
    assert.equal(stillFast.body.interval, 15);

    clock += 15_000;
    const again = await poll(deviceCode);
    assert.equal(again.body.error, 'authorization_pending');
  });

  it('AC3: an approved code is redeemed once for a JWT and a 90-day device refresh token', async () => {
    const started = await start();
    const deviceCode = String(started.body.device_code);
    const userCode = String(started.body.user_code);
    const typed = `${userCode.slice(0, 4)}-${userCode.slice(4)}`;
    const approved = await approveDeviceCode(state, { userCode: typed, principalId: 'user:stephanie' });
    assert.equal(approved.ok, true);
    if (!approved.ok) return;
    assert.equal(approved.clientId, CLIENT_ID);

    const ledgerRow = ledger.query().filter((e) => e.action === 'DEVICE_APPROVED').at(-1);
    assert.ok(ledgerRow);
    assert.equal(ledgerRow?.actor, 'user:stephanie');
    assert.equal(ledgerRow?.subject, `client:${CLIENT_ID}`);
    const ledgerRaw = JSON.stringify(ledgerRow);
    assert.equal(ledgerRaw.includes(deviceCode), false);
    assert.equal(ledgerRaw.includes(userCode), false);

    const issued = await poll(deviceCode, '/api/v1/auth/oauth/token');
    assert.equal(issued.status, 200);
    const access = String(issued.body.access_token);
    const refresh = String(issued.body.refresh_token);
    assert.equal(issued.body.token_type, 'Bearer');
    assert.ok(refresh.startsWith('fk_rt_'));
    const header = JSON.parse(Buffer.from(access.split('.')[0]!, 'base64url').toString()) as { typ?: string };
    assert.equal(header.typ, 'at+jwt');
    const payload = JSON.parse(Buffer.from(access.split('.')[1]!, 'base64url').toString()) as { act?: { sub?: string } };
    assert.equal(payload.act?.sub, `client:${CLIENT_ID}`);
    const verdict = await verifyAccessToken(access, {
      keys: state.asKeys!,
      issuers: [BASE],
      audience: canonicalAccessResource(BASE, 'mcp'),
    });
    assert.equal(verdict.ok, true);
    if (verdict.ok) {
      assert.equal(verdict.token.sub, 'user:stephanie');
      assert.equal(verdict.token.clientId, CLIENT_ID);
      assert.equal(verdict.token.scope, 'mcp');
    }

    const stored = state.mcpOAuthStore!.getRefreshTokenByHash(hashApiKey(refresh));
    assert.equal(stored?.holder, 'device');
    assert.ok(Math.abs(Date.parse(stored!.expiresAt) - Date.now() - REFRESH_DEVICE_MS) < 10_000);

    const rotated = await postForm('/token', { grant_type: 'refresh_token', refresh_token: refresh });
    assert.equal(rotated.status, 200);
    const rotatedBody = (await rotated.json()) as { refresh_token: string };
    const rotatedRow = state.mcpOAuthStore!.getRefreshTokenByHash(hashApiKey(rotatedBody.refresh_token));
    assert.equal(rotatedRow?.holder, 'device');
    assert.ok(Math.abs(Date.parse(rotatedRow!.expiresAt) - Date.now() - REFRESH_DEVICE_MS) < 10_000);

    const again = await poll(deviceCode);
    assert.equal(again.status, 400);
    assert.equal(again.body.error, 'invalid_grant');
  });

  it('AC4: a denied code returns access_denied, and a code older than 10 minutes returns expired_token', async () => {
    const deniedStart = await start();
    const denied = await denyDeviceCode(state, {
      userCode: String(deniedStart.body.user_code),
      principalId: 'user:stephanie',
    });
    assert.equal(denied.ok, true);
    const deniedPoll = await poll(String(deniedStart.body.device_code));
    assert.equal(deniedPoll.status, 400);
    assert.equal(deniedPoll.body.error, 'access_denied');
    assert.equal(ledger.query().filter((e) => e.action === 'DEVICE_DENIED').at(-1)?.subject, `client:${CLIENT_ID}`);

    const expiredStart = await start();
    clock += 10 * 60 * 1000 + 1;
    const expiredPoll = await poll(String(expiredStart.body.device_code));
    assert.equal(expiredPoll.status, 400);
    assert.equal(expiredPoll.body.error, 'expired_token');
  });

  it('AC5: authorization-server metadata advertises the device endpoint and grant', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/.well-known/oauth-authorization-server`);
    assert.equal(res.status, 200);
    const meta = (await res.json()) as { device_authorization_endpoint: string; grant_types_supported: string[] };
    assert.equal(meta.device_authorization_endpoint, `${BASE}/device_authorization`);
    assert.ok(meta.grant_types_supported.includes(DEVICE_AUTHORIZATION_GRANT));
    assert.equal(DEVICE_AUTHORIZATION_GRANT, DEVICE_GRANT);
  });

  it('AC6 and AC7: the route exception is oauth-*, and OpenAPI lists the operations from the contract', () => {
    const exc = ROUTE_EXCEPTIONS['oauth-device-authorization'];
    assert.equal(exc.protection, 'oauth-token-pkce');
    assert.match(exc.protection, /^oauth-/);

    const doc = getOpenApiDocument();
    const startOp = doc.paths['/device_authorization']?.post;
    const aliasOp = doc.paths['/api/v1/auth/oauth/device_authorization']?.post;
    assert.equal(startOp?.operationId, 'start_device_authorization');
    assert.equal(aliasOp?.operationId, 'start_device_authorization_api');
    const tokenSchema = doc.paths['/token']?.post?.requestBody?.content?.['application/json']?.schema as {
      properties?: { grant_type?: { enum?: string[] }; device_code?: unknown };
    };
    assert.ok(tokenSchema.properties?.grant_type?.enum?.includes(DEVICE_GRANT));
    assert.ok(tokenSchema.properties?.device_code);

    const catalog = getMcpSchemaCatalog();
    assert.equal(catalog.tools.some((t) => t.name === 'start_device_authorization'), false);
    assert.equal(catalog.tools.some((t) => t._meta?.operationId === 'start_device_authorization'), false);
  });

  it('rate-limits device authorization per IP the way a public token endpoint is bounded', async () => {
    const headers = { 'x-forwarded-for': '203.0.113.50' };
    for (let i = 0; i < 20; i++) {
      const res = await postForm('/device_authorization', { client_id: CLIENT_ID, scope: 'mcp', resource: `${BASE}/mcp` }, headers);
      assert.equal(res.status, 200, `request ${i + 1}`);
    }
    const blocked = await postForm('/device_authorization', { client_id: CLIENT_ID, scope: 'mcp', resource: `${BASE}/mcp` }, headers);
    assert.equal(blocked.status, 429);
    assert.equal(((await blocked.json()) as { error: string }).error, 'rate_limit_exceeded');
  });
});
