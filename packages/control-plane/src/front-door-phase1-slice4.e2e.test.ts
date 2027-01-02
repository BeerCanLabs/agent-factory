// Front-door Phase 1 Slice 4 (#565, D-2): real scopes, scope consent, first-party flag, admin block.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { FACTORY_SCOPES, LEGACY_FULL_SCOPE } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApiKeyStore, ApprovalStore, FileDocBackend, GrantStore, MemoryDocBackend, PrincipalStore, type ApiKeysDoc, type GrantsDoc, type PrincipalsDoc } from '@beercanlabs/factory-bouncer';
import { GroupStore } from '@beercanlabs/factory-registrar';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from './app.js';
import { SessionStore } from './login.js';
import { McpOAuthStore, type McpOAuthDoc } from './mcp-oauth.js';
import { RevocationSet, type RevocationDoc } from './revocation-set.js';

const BASE = 'https://factory.test';

describe('front-door Phase 1 Slice 4 (#565)', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let state: FactoryState;
  let port = 0;

  const request = (path: string, opts: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${path}`, { redirect: 'manual', ...opts });
  const get = (path: string, headers: Record<string, string> = {}) => request(path, { method: 'GET', headers });
  const postForm = (path: string, params: Record<string, string>, headers: Record<string, string> = {}) =>
    request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams(params).toString(),
    });

  function cookieFor(email: string): string {
    return `factory_session=${state.sessions!.create(email, 'google')}`;
  }

  async function register(name: string, redirect: string): Promise<string> {
    const res = await request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: name, redirect_uris: [redirect], firstParty: true, first_party: true }),
    });
    assert.equal(res.status, 201);
    return ((await res.json()) as { client_id: string }).client_id;
  }

  async function authorize(input: {
    cookie: string;
    clientId: string;
    redirect: string;
    scope?: string;
    resource?: string;
  }): Promise<{ status: number; location: string; html: string }> {
    const verifier = `verifier_${randomBytes(16).toString('hex')}`;
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const scope = input.scope ? `&scope=${encodeURIComponent(input.scope)}` : '';
    const resource = input.resource ? `&resource=${encodeURIComponent(input.resource)}` : '';
    const authRes = await get(
      `/authorize?client_id=${encodeURIComponent(input.clientId)}&redirect_uri=${encodeURIComponent(input.redirect)}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256${scope}${resource}`,
      { cookie: input.cookie },
    );
    const html = await authRes.text();
    return { status: authRes.status, location: authRes.headers.get('location') ?? '', html: html + `\n<!--verifier:${verifier}-->` };
  }

  function verifierOf(html: string): string {
    return html.match(/<!--verifier:([^>]+)-->/)?.[1] ?? '';
  }

  async function exchange(clientId: string, redirect: string, location: string, verifier: string, resource?: string) {
    const code = new URL(location).searchParams.get('code');
    assert.ok(code, 'authorization redirect carries a code');
    const tok = await postForm('/token', {
      grant_type: 'authorization_code',
      code: code!,
      client_id: clientId,
      redirect_uri: redirect,
      code_verifier: verifier,
      ...(resource ? { resource } : {}),
    });
    const body = (await tok.json()) as { access_token?: string; refresh_token?: string; scope?: string; error?: string };
    assert.equal(tok.status, 200, JSON.stringify(body));
    return body;
  }

  async function toolNames(token: string): Promise<string[]> {
    const res = await request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { result?: { tools?: { name: string }[] } };
    return body.result?.tools?.map((tool) => tool.name) ?? [];
  }

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'slice4-'));
    const principals = await PrincipalStore.open(new FileDocBackend<PrincipalsDoc>(join(dir, 'principals.json')));
    const groups = await GroupStore.open(join(dir, 'groups'));
    const grants = await GrantStore.open(new FileDocBackend<GrantsDoc>(join(dir, 'grants.json')), {
      principals,
      knownGroups: (g) => Boolean(groups.getGroup(g)),
    });
    await principals.create({ id: 'user:stephanie', displayName: 'Stephanie', emails: ['stephanie@example.com'], by: 'user:admin' });
    await principals.create({ id: 'user:ada', displayName: 'Ada', emails: ['ada@example.com'], by: 'user:admin' });
    await grants.grant({ subject: 'user:stephanie', scope: { kind: 'fleet' }, role: 'admin', by: 'user:admin', granterIsAdmin: true });
    await grants.grant({ subject: 'user:ada', scope: { kind: 'fleet' }, role: 'viewer', by: 'user:admin', granterIsAdmin: true });
    state = {
      agents: new Map([['castle', { id: 'castle', name: 'Castle', role: 'Agent', state: 'SLEEPING', provider: 'local', artifact: '', requires: [], ungated: [], gated: [], triggers: [], dir: '/agents/castle' }]]),
      ledger: new MemoryLedger(),
      auth: { name: 'none', verify: async () => ({ ok: false, reason: 'no bearer' }) },
      principals,
      grants,
      groups,
      version: '0.1.0',
      providers: [],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
      publicBaseUrl: BASE,
      keys: await ApiKeyStore.open(new FileDocBackend<ApiKeysDoc>(join(dir, 'keys.json'))),
      mcpOAuthStore: await McpOAuthStore.open(new MemoryDocBackend<McpOAuthDoc>()),
      sessions: new SessionStore(),
      revocations: await RevocationSet.open(new MemoryDocBackend<RevocationDoc>()),
    } as FactoryState;
    cp = createFactoryServer(state);
    port = await new Promise<number>((resolve) => {
      const server = cp.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
    });
  });

  after(async () => {
    cp.closeAllConnections?.();
    await new Promise<void>((resolve) => cp.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('advertises the real scope list and not mcp:full', async () => {
    for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource/mcp']) {
      const body = (await (await get(path)).json()) as { scopes_supported: string[] };
      assert.deepEqual(body.scopes_supported, [...FACTORY_SCOPES], path);
      assert.equal(body.scopes_supported.includes(LEGACY_FULL_SCOPE), false);
    }
  });

  it('shows a third-party consent screen in plain language, names the origin, and does not offer admin scopes', async () => {
    const cookie = cookieFor('stephanie@example.com');
    const redirect = 'https://thisismadeup.ai/callback';
    const clientId = await register('Made Up Console', redirect);
    const auth = await authorize({
      cookie,
      clientId,
      redirect,
      scope: 'admin grants:manage keys:manage mcp agents:read',
    });
    assert.equal(auth.status, 200, 'a third-party client still stops for consent');
    assert.match(auth.html, /to use your Agent Factory account\?/);
    assert.match(auth.html, /thisismadeup\.ai/);
    assert.match(auth.html, /https:\/\/thisismadeup\.ai/);
    assert.match(auth.html, /See your agents and their status/);
    assert.match(auth.html, /Use the factory MCP tools your account already allows/);
    assert.match(auth.html, /data-scope="mcp"/);
    assert.match(auth.html, /data-scope="agents:read"/);
    assert.doesNotMatch(auth.html, /data-scope="admin"/);
    assert.doesNotMatch(auth.html, /data-scope="grants:manage"/);
    assert.doesNotMatch(auth.html, /data-scope="keys:manage"/);
    assert.match(auth.html, /Security &gt; API keys, in Connected apps/);
    const nonce = auth.html.match(/name="consent_nonce"\s+value="([^"]+)"/)?.[1] ?? '';
    const csrf = auth.html.match(/name="csrf_token"\s+value="([^"]+)"/)?.[1] ?? '';
    const approve = await postForm('/authorize', { consent_nonce: nonce, decision: 'approve', csrf_token: csrf }, { cookie, origin: BASE });
    assert.equal(approve.status, 302);
    const tokens = await exchange(clientId, redirect, approve.headers.get('location') ?? '', verifierOf(auth.html));
    assert.equal(tokens.scope, 'mcp agents:read');
    const names = await toolNames(tokens.access_token!);
    assert.ok(names.includes('list_agents'));
    assert.equal(names.includes('grant_role'), false, 'a third-party token is below grants:manage');
    const families = (await (await get('/api/v1/account/refresh-families', { cookie })).json()) as { refreshFamilies: { holder: string; clientId: string }[] };
    assert.equal(families.refreshFamilies.find((row) => row.clientId === clientId)?.holder, 'person');
  });

  it('flags a first-party head, skips the consent screen, and does not describe it as a third-party console', async () => {
    const cookie = cookieFor('stephanie@example.com');
    const redirect = 'https://factory.example/oauth/callback';
    const viewer = await request('/api/v1/oauth/clients', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: cookieFor('ada@example.com'), origin: BASE },
      body: JSON.stringify({ clientId: 'factory-console', clientName: 'Factory Console', redirectUris: [redirect], firstParty: true }),
    });
    assert.equal(viewer.status, 403);
    const put = await request('/api/v1/oauth/clients', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie, origin: BASE },
      body: JSON.stringify({ clientId: 'factory-console', clientName: 'Factory Console', redirectUris: [redirect], firstParty: true }),
    });
    assert.equal(put.status, 200, await put.clone().text());
    const auth = await authorize({ cookie, clientId: 'factory-console', redirect, scope: 'admin mcp api' });
    assert.equal(auth.status, 302, 'a first-party client skips the consent screen');
    assert.doesNotMatch(auth.html, /wants to act as you/);
    assert.doesNotMatch(auth.html, /third-party application/);
    const tokens = await exchange('factory-console', redirect, auth.location, verifierOf(auth.html));
    assert.equal(tokens.scope, 'mcp api admin');
    const names = await toolNames(tokens.access_token!);
    assert.ok(names.includes('grant_role'), 'admin scope on a first-party client keeps the person grants');
    const listed = (await (await get('/api/v1/oauth/consents', { cookie })).json()) as {
      consents: { clientId: string; firstParty: boolean; origin: string; scopes: { id: string; label: string }[] }[];
    };
    const row = listed.consents.find((consent) => consent.clientId === 'factory-console');
    assert.equal(row?.firstParty, true);
    assert.equal(row?.origin, 'https://factory.example');
    assert.ok(row?.scopes.some((scope) => scope.id === 'admin' && scope.label === 'Administer the factory'));
  });

  it('lets an admin block a client, which stops new grants and kills tokens already issued', async () => {
    const cookie = cookieFor('stephanie@example.com');
    const redirect = 'http://127.0.0.1:9144/callback';
    const clientId = await register('Blocked Later', redirect);
    const auth = await authorize({ cookie, clientId, redirect, scope: 'mcp' });
    const nonce = auth.html.match(/name="consent_nonce"\s+value="([^"]+)"/)?.[1] ?? '';
    const csrf = auth.html.match(/name="csrf_token"\s+value="([^"]+)"/)?.[1] ?? '';
    const approve = await postForm('/authorize', { consent_nonce: nonce, decision: 'approve', csrf_token: csrf }, { cookie, origin: BASE });
    const tokens = await exchange(clientId, redirect, approve.headers.get('location') ?? '', verifierOf(auth.html));
    assert.equal((await toolNames(tokens.access_token!)).includes('list_agents'), true);
    const block = await request('/api/v1/oauth/clients', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie, origin: BASE },
      body: JSON.stringify({ clientId, clientName: 'Blocked Later', redirectUris: [redirect], blocked: true }),
    });
    assert.equal(block.status, 200);
    assert.equal(((await block.json()) as { client: { blocked: boolean; firstParty: boolean } }).client.blocked, true);
    const again = await authorize({ cookie, clientId, redirect, scope: 'mcp' });
    assert.equal(again.status, 302);
    assert.equal(new URL(again.location).searchParams.get('error'), 'access_denied');
    const refresh = await postForm('/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token! });
    assert.equal(refresh.status, 400);
    const after = await request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.access_token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(after.status, 401);
    const listed = (await (await get('/api/v1/oauth/consents', { cookie })).json()) as { consents: { clientId: string; blocked: boolean; scopes: { label: string }[] }[] };
    const row = listed.consents.find((consent) => consent.clientId === clientId);
    assert.equal(row?.blocked, true);
    assert.ok(row?.scopes.some((scope) => scope.label.includes('MCP tools')));
    const revoke = await request(`/api/v1/oauth/consents/${encodeURIComponent(clientId)}`, { method: 'DELETE', headers: { cookie, origin: BASE } });
    assert.equal(revoke.status, 200);
  });

  it('keeps legacy fk_ and fk_at_ keys working, and every current client is a person holder', async () => {
    const fk = await state.keys!.create({
      owner: 'user:stephanie',
      deviceFamily: 'legacy-cli',
      by: 'user:stephanie',
      expiresAt: null,
    });
    assert.ok(fk.plaintext.startsWith('fk_'));
    assert.equal(fk.plaintext.startsWith('fk_at_'), false);
    const who = await get('/api/v1/whoami', { authorization: `Bearer ${fk.plaintext}` });
    assert.equal(who.status, 200, await who.clone().text());
    const at = await state.keys!.create({
      owner: 'user:stephanie',
      deviceFamily: 'legacy-at',
      by: 'user:stephanie',
      expiresAt: null,
      secretPrefix: 'fk_at_',
      audience: `${BASE}/mcp`,
    });
    assert.ok(at.plaintext.startsWith('fk_at_'));
    const mcp = await request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${at.plaintext}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(mcp.status, 200, await mcp.clone().text());
    const families = (await (await get('/api/v1/account/refresh-families', { cookie: cookieFor('stephanie@example.com') })).json()) as { refreshFamilies: { holder: string }[] };
    assert.ok(families.refreshFamilies.every((row) => row.holder === 'person'));
  });

  it('#653: admin lists OAuth clients without refresh hashes and toggles firstParty/blocked without clobbering redirectUris', async () => {
    const adminCookie = cookieFor('stephanie@example.com');
    const viewerCookie = cookieFor('ada@example.com');
    const redirect = 'http://127.0.0.1:9199/callback';
    const clientId = await register('Cursor Connector', redirect);

    // Issue a refresh token and api-scoped access token for this client so we can assert hashes never leak and access JWTs are refused 403.
    const auth = await authorize({ cookie: adminCookie, clientId, redirect, scope: 'mcp api', resource: `${BASE}/api` });
    const nonce = auth.html.match(/name="consent_nonce"\s+value="([^"]+)"/)?.[1] ?? '';
    const csrf = auth.html.match(/name="csrf_token"\s+value="([^"]+)"/)?.[1] ?? '';
    const approve = await postForm('/authorize', { consent_nonce: nonce, decision: 'approve', csrf_token: csrf }, { cookie: adminCookie, origin: BASE });
    assert.equal(approve.status, 302);
    const tokens = await exchange(clientId, redirect, approve.headers.get('location') ?? '', verifierOf(auth.html), `${BASE}/api`);
    assert.ok(tokens.refresh_token);

    // 1. Unauthenticated refused 401 across GET, PUT, PATCH.
    for (const method of ['GET', 'PUT', 'PATCH'] as const) {
      const unauth = await request('/api/v1/oauth/clients', {
        method,
        headers: method === 'GET' ? {} : { 'content-type': 'application/json', origin: BASE },
        ...(method === 'GET' ? {} : { body: JSON.stringify({ clientId, firstParty: true }) }),
      });
      assert.equal(unauth.status, 401, `${method} without credential`);
    }

    // 2. Non-admin refused 403 across GET, PUT, PATCH.
    for (const method of ['GET', 'PUT', 'PATCH'] as const) {
      const forbidden = await request('/api/v1/oauth/clients', {
        method,
        headers: {
          cookie: viewerCookie,
          ...(method === 'GET' ? {} : { 'content-type': 'application/json', origin: BASE }),
        },
        ...(method === 'GET' ? {} : { body: JSON.stringify({ clientId, firstParty: true }) }),
      });
      assert.equal(forbidden.status, 403, `${method} non-admin`);
    }

    // 3. Static API key and OAuth access JWT refused 403 across GET, PUT, PATCH.
    const fk = await state.keys!.create({
      owner: 'user:stephanie',
      deviceFamily: 'admin-cli',
      by: 'user:stephanie',
      expiresAt: null,
    });
    for (const bearer of [fk.plaintext, tokens.access_token!]) {
      for (const method of ['GET', 'PUT', 'PATCH'] as const) {
        const res = await request('/api/v1/oauth/clients', {
          method,
          headers: {
            authorization: `Bearer ${bearer}`,
            ...(method === 'GET' ? {} : { 'content-type': 'application/json', origin: BASE }),
          },
          ...(method === 'GET' ? {} : { body: JSON.stringify({ clientId, firstParty: true }) }),
        });
        assert.equal(res.status, 403, `${method} bearer refused`);
      }
    }

    // 4. CSRF Origin rule kept: missing or cross-origin Origin on PUT/PATCH is rejected and leaves client unchanged.
    for (const method of ['PUT', 'PATCH'] as const) {
      const missingOrigin = await request('/api/v1/oauth/clients', {
        method,
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({ clientId, firstParty: true }),
      });
      assert.ok(missingOrigin.status === 401 || missingOrigin.status === 403, `${method} missing origin`);

      const crossOrigin = await request('/api/v1/oauth/clients', {
        method,
        headers: { 'content-type': 'application/json', cookie: adminCookie, origin: 'https://evil.example' },
        body: JSON.stringify({ clientId, firstParty: true }),
      });
      assert.ok(crossOrigin.status === 401 || crossOrigin.status === 403, `${method} cross-origin`);
    }

    // 5. GET /api/v1/oauth/clients returns non-secret fields only (no tokenHash or refresh tokens).
    const listedRes = await get('/api/v1/oauth/clients', { cookie: adminCookie });
    assert.equal(listedRes.status, 200);
    const listedRaw = await listedRes.text();
    assert.doesNotMatch(listedRaw, /tokenHash/);
    assert.doesNotMatch(listedRaw, /refreshTokens/);
    const listed = JSON.parse(listedRaw) as {
      clients: { clientId: string; clientName: string; redirectUris: string[]; firstParty: boolean; blocked: boolean }[];
    };
    const row = listed.clients.find((c) => c.clientId === clientId);
    assert.deepEqual(
      {
        clientId: row?.clientId,
        clientName: row?.clientName,
        redirectUris: row?.redirectUris,
        firstParty: row?.firstParty,
        blocked: row?.blocked,
      },
      {
        clientId,
        clientName: 'Cursor Connector',
        redirectUris: [redirect],
        firstParty: false,
        blocked: false,
      },
    );

    // 6. Partial PATCH & PUT preserve redirectUris and clientName while toggling firstParty / blocked.
    const patchFirstParty = await request('/api/v1/oauth/clients', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: BASE },
      body: JSON.stringify({ clientId, firstParty: true }),
    });
    assert.equal(patchFirstParty.status, 200, await patchFirstParty.clone().text());
    const afterPatch = (await patchFirstParty.json()) as {
      client: { clientId: string; clientName: string; redirectUris: string[]; firstParty: boolean; blocked: boolean };
    };
    assert.equal(afterPatch.client.firstParty, true);
    assert.equal(afterPatch.client.blocked, false);
    assert.equal(afterPatch.client.clientName, 'Cursor Connector');
    assert.deepEqual(afterPatch.client.redirectUris, [redirect]);

    const putUnsetFirstParty = await request('/api/v1/oauth/clients', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: BASE },
      body: JSON.stringify({ clientId, firstParty: false }),
    });
    assert.equal(putUnsetFirstParty.status, 200, await putUnsetFirstParty.clone().text());
    const afterPut = (await putUnsetFirstParty.json()) as {
      client: { clientName: string; redirectUris: string[]; firstParty: boolean; blocked: boolean };
    };
    assert.equal(afterPut.client.firstParty, false);
    assert.equal(afterPut.client.clientName, 'Cursor Connector');
    assert.deepEqual(afterPut.client.redirectUris, [redirect]);

    // 7. PATCH blocking revokes active refresh tokens while keeping redirectUris; unknown PATCH -> 404; new PUT without URIs -> 400.
    const patchBlock = await request('/api/v1/oauth/clients', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: BASE },
      body: JSON.stringify({ clientId, blocked: true }),
    });
    assert.equal(patchBlock.status, 200);
    const blockedBody = (await patchBlock.json()) as {
      client: { clientName: string; redirectUris: string[]; blocked: boolean };
    };
    assert.equal(blockedBody.client.blocked, true);
    assert.deepEqual(blockedBody.client.redirectUris, [redirect]);

    const refresh = await postForm('/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token! });
    assert.equal(refresh.status, 400);

    const unknownPatch = await request('/api/v1/oauth/clients', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: BASE },
      body: JSON.stringify({ clientId: 'missing-client', firstParty: true }),
    });
    assert.equal(unknownPatch.status, 404);

    const newPutNoUris = await request('/api/v1/oauth/clients', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin: BASE },
      body: JSON.stringify({ clientId: 'brand-new-client', firstParty: true }),
    });
    assert.equal(newPutNoUris.status, 400);
  });

  it('#595: an admin delete removes the client, its consents and refresh families, and the access token fails the revocation set', async () => {
    const adminCookie = cookieFor('stephanie@example.com');
    const redirect = 'http://127.0.0.1:9201/callback';
    const clientId = await register('Delete Me', redirect);
    const auth = await authorize({ cookie: adminCookie, clientId, redirect, scope: 'mcp' });
    const nonce = auth.html.match(/name="consent_nonce"\s+value="([^"]+)"/)?.[1] ?? '';
    const csrf = auth.html.match(/name="csrf_token"\s+value="([^"]+)"/)?.[1] ?? '';
    const approve = await postForm('/authorize', { consent_nonce: nonce, decision: 'approve', csrf_token: csrf }, { cookie: adminCookie, origin: BASE });
    const tokens = await exchange(clientId, redirect, approve.headers.get('location') ?? '', verifierOf(auth.html));
    assert.equal((await toolNames(tokens.access_token!)).includes('list_agents'), true);
    const before = (await (await get('/api/v1/account/refresh-families', { cookie: adminCookie })).json()) as {
      refreshFamilies: { familyId: string; clientId: string }[];
    };
    const familyId = before.refreshFamilies.find((row) => row.clientId === clientId)?.familyId;
    assert.ok(familyId);

    const deleted = await request(`/api/v1/oauth/clients?clientId=${encodeURIComponent(clientId)}`, {
      method: 'DELETE',
      headers: { cookie: adminCookie, origin: BASE },
    });
    assert.equal(deleted.status, 200, await deleted.clone().text());
    assert.deepEqual(await deleted.json(), { deleted: true });
    assert.equal(state.mcpOAuthStore!.getClient(clientId), undefined);
    const consents = (await (await get('/api/v1/oauth/consents', { cookie: adminCookie })).json()) as { consents: { clientId: string }[] };
    assert.equal(consents.consents.some((row) => row.clientId === clientId), false);
    const families = (await (await get('/api/v1/account/refresh-families', { cookie: adminCookie })).json()) as {
      refreshFamilies: { clientId: string }[];
    };
    assert.equal(families.refreshFamilies.some((row) => row.clientId === clientId), false);
    assert.equal(state.revocations!.has(familyId), true, 'the refresh family is in the revocation set');
    const after = await request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.access_token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(after.status, 401);
    const refresh = await postForm('/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token! });
    assert.equal(refresh.status, 400);
    const ledgerRow = state.ledger.query().find((row) => row.action === `OAUTH_CLIENT_DELETED:${clientId}`);
    assert.ok(ledgerRow);
    assert.equal(JSON.stringify(ledgerRow).includes(tokens.refresh_token!), false);
    assert.equal(JSON.stringify(ledgerRow).includes(tokens.access_token!), false);

    const again = await register('Delete Me', redirect);
    assert.notEqual(again, clientId, 'DCR re-registration is a new client id');
    const consent = await authorize({ cookie: adminCookie, clientId: again, redirect, scope: 'mcp' });
    assert.equal(consent.status, 200, 'the new client shows the consent screen');
    assert.match(consent.html, /to use your Agent Factory account\?/);
  });

  it('#595: a deleted CIMD client registers again and the user sees the consent screen', async () => {
    const adminCookie = cookieFor('stephanie@example.com');
    const cimdUrl = 'https://cimd-delete.example.com/oauth/client-metadata.json';
    const redirect = 'https://cimd-delete.example.com/oauth/callback';
    state.oauthFetch = (async () => new Response(JSON.stringify({
      client_id: cimdUrl,
      client_name: 'CIMD Again',
      redirect_uris: [redirect],
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    try {
      const first = await authorize({ cookie: adminCookie, clientId: cimdUrl, redirect, scope: 'mcp' });
      assert.equal(first.status, 200);
      const createdAt = state.mcpOAuthStore!.getClient(cimdUrl)?.createdAt;
      assert.ok(createdAt);
      const nonce = first.html.match(/name="consent_nonce"\s+value="([^"]+)"/)?.[1] ?? '';
      const csrf = first.html.match(/name="csrf_token"\s+value="([^"]+)"/)?.[1] ?? '';
      const approve = await postForm('/authorize', { consent_nonce: nonce, decision: 'approve', csrf_token: csrf }, { cookie: adminCookie, origin: BASE });
      assert.equal(approve.status, 302);
      const deleted = await request(`/api/v1/oauth/clients?clientId=${encodeURIComponent(cimdUrl)}`, {
        method: 'DELETE',
        headers: { cookie: adminCookie, origin: BASE },
      });
      assert.equal(deleted.status, 200, await deleted.clone().text());
      assert.equal(state.mcpOAuthStore!.getClient(cimdUrl), undefined);
      const second = await authorize({ cookie: adminCookie, clientId: cimdUrl, redirect, scope: 'mcp' });
      assert.equal(second.status, 200, 're-registration shows the consent screen again');
      assert.match(second.html, /to use your Agent Factory account\?/);
      const next = state.mcpOAuthStore!.getClient(cimdUrl);
      assert.equal(next?.isCimd, true);
      assert.equal(next?.firstParty, false);
      assert.notEqual(next?.createdAt, createdAt);
    } finally {
      delete state.oauthFetch;
    }
  });

  it('#595: seeded first-party heads are 409, unknown ids are 404, and non-admins are 403', async () => {
    const adminCookie = cookieFor('stephanie@example.com');
    const viewerCookie = cookieFor('ada@example.com');
    await state.mcpOAuthStore!.ensureFirstPartyHeads('https://factory.example');
    const seeded = await request('/api/v1/oauth/clients?clientId=factory-console', {
      method: 'DELETE',
      headers: { cookie: adminCookie, origin: BASE },
    });
    assert.equal(seeded.status, 409, await seeded.clone().text());
    assert.equal(((await seeded.json()) as { error: string }).error, 'first_party_seeded');
    assert.equal(state.mcpOAuthStore!.getClient('factory-console')?.seededFromOrigin, true);

    const missing = await request('/api/v1/oauth/clients?clientId=missing-client', {
      method: 'DELETE',
      headers: { cookie: adminCookie, origin: BASE },
    });
    assert.equal(missing.status, 404);

    const redirect = 'http://127.0.0.1:9202/callback';
    const clientId = await register('Keep For Viewer', redirect);
    const forbidden = await request(`/api/v1/oauth/clients?clientId=${encodeURIComponent(clientId)}`, {
      method: 'DELETE',
      headers: { cookie: viewerCookie, origin: BASE },
    });
    assert.equal(forbidden.status, 403);
    const anon = await request(`/api/v1/oauth/clients?clientId=${encodeURIComponent(clientId)}`, { method: 'DELETE' });
    assert.equal(anon.status, 401);
    assert.ok(state.mcpOAuthStore!.getClient(clientId));

    const specRes = await get('/api/v1/openapi.json', { cookie: adminCookie });
    assert.equal(specRes.status, 200);
    const spec = (await specRes.json()) as {
      paths: Record<string, { delete?: { operationId?: string; 'x-mcp-exposure'?: string; 'x-route-exception'?: string; parameters?: { name: string; in: string; required?: boolean }[] } }>;
    };
    const op = spec.paths['/api/v1/oauth/clients']?.delete;
    assert.equal(op?.operationId, 'delete_oauth_client');
    assert.equal(op?.['x-mcp-exposure'], 'internal');
    assert.equal(op?.['x-route-exception'], 'oauth-client-admin-delete');
    assert.equal(op?.parameters?.some((p) => p.name === 'clientId' && p.in === 'query' && p.required === true), true);
    const catalogRes = await get('/api/v1/mcp/schema.json', { cookie: adminCookie });
    const catalog = (await catalogRes.json()) as { tools: { name: string }[] };
    assert.equal(catalog.tools.some((tool) => tool.name === 'delete_oauth_client' || tool.name === 'list_oauth_clients'), false);
  });
});
