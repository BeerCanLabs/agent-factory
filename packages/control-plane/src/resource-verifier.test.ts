import { describe, it } from 'node:test';
import { RevocationSet } from './revocation-set.js';
import assert from 'node:assert/strict';
import type http from 'node:http';
import { canonicalAccessResource, generateEphemeralAsKey, signAccessToken } from '@beercanlabs/factory-auth';
import { ApiKeyStore, GrantStore, PrincipalStore, type EffectiveGrant } from '@beercanlabs/factory-bouncer';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { extractMcpClientId, type FactoryState } from './app.js';
import { requestAccessJwt } from './auth-method.js';
import { McpOAuthStore } from './mcp-oauth.js';
import { intersectTokenScopesWithLiveGrants, resourceAudiences, verifyResourceRequest } from './resource-verifier.js';

const g = (kind: 'agent' | 'skill', id: string, role: string, readOnly = false): EffectiveGrant => ({
  source: 'direct', readOnly,
  grant: { id: `${kind}:${id}:${role}`, subject: 'user:ada', scope: { kind, id }, role, state: readOnly ? 'pending-revoked' : 'active', expiresAt: null, version: 1, createdAt: '2026-11-28T00:00:00.000Z', createdBy: 'user:admin', updatedAt: '2026-11-28T00:00:00.000Z', updatedBy: 'user:admin' },
});
const chk = (actor: string, roles: ('operator' | 'admin')[], privs: string[] | undefined, grants: EffectiveGrant[], agentKind?: (id: string) => 'personal' | 'team' | undefined) =>
  intersectTokenScopesWithLiveGrants({ actor, roles }, privs ? { privileges: privs } : undefined, grants, agentKind ? { agentKind } : undefined)?.privileges;

describe('resource-server verifier (Slice 5)', () => {
  it('accepts api/mcp audiences for primary issuer and Phase 3 alias', () => {
    const p = 'https://auth.example.test', a = 'https://factory-dashboard.example.test';
    assert.deepEqual(resourceAudiences([p, a], 'api'), [canonicalAccessResource(p, 'api'), canonicalAccessResource(a, 'api')]);
    assert.deepEqual(resourceAudiences([p], 'mcp'), [canonicalAccessResource(p, 'mcp')]);
  });

  it('intersects token scopes with live grants across fleet, agent, and skill grants', () => {
    assert.deepEqual(chk('user:nora', ['operator'], ['agents.read', 'grants.manage'], []), ['agents.read']);
    assert.deepEqual(chk('user:nora', [], ['agents.read', 'grants.manage'], []), []);
    assert.equal(chk('user:nora', ['operator'], undefined, []), undefined);
    assert.deepEqual(chk('user:ada', [], ['agents.converse', 'agents.read', 'agents.wake'], [g('agent', 'ada-agent', 'content-owner')]), ['agents.converse', 'agents.wake']);
    assert.deepEqual(chk('user:ada', [], ['agents.converse'], []), []);
    assert.deepEqual(chk('user:ada', [], ['agents.converse'], [g('agent', 'ada-agent', 'content-owner', true)]), []);
    assert.deepEqual(chk('user:sam', [], ['agents.converse', 'approvals.decide', 'agents.pause'], [g('agent', 'crew', 'member')], () => 'team'), ['agents.converse', 'approvals.decide']);
    assert.deepEqual(chk('user:sam', [], ['agents.converse'], [], () => 'team'), []);
    assert.deepEqual(chk('user:ada', [], ['skills.version.add', 'skills.retire', 'grants.manage'], [g('skill', 'notebook', 'content-owner')]), ['skills.version.add', 'skills.retire']);
    assert.deepEqual(chk('user:ada', [], ['skills.version.add'], []), []);
  });

  it('reloads keys & principals and fails closed with 503 when stores throw or are unhealthy', async () => {
    const asKeys = { current: await generateEphemeralAsKey('rv-unit'), ephemeral: false };
    const issuer = 'https://auth.example.test';
    const aud = canonicalAccessResource(issuer, 'api');
    const makeRes = () => {
      let status = 0;
      let body: Record<string, unknown> = {};
      const res = {
        setHeader() {},
        writeHead(s: number) { status = s; return res; },
        end(chunk?: string) { body = chunk ? JSON.parse(chunk) : {}; },
      } as unknown as http.ServerResponse;
      return { res, out: () => ({ status, body }) };
    };
    const makeReq = (token: string) => ({ url: '/api/v1/agents', headers: { authorization: `Bearer ${token}`, host: 'auth.example.test' } }) as unknown as http.IncomingMessage;

    const setup = async () => {
      const principals = await PrincipalStore.open();
      await principals.create({ id: 'user:ada', displayName: 'Ada', emails: ['ada@example.com'], by: 'user:admin' });
      const grants = await GrantStore.open(undefined, { principals });
      const keys = await ApiKeyStore.open();
      const anchor = await keys.create({ owner: 'user:ada', deviceFamily: 'mcp:c1', by: 'user:ada', expiresAt: null, secretPrefix: 'fk_at_', audience: aud, oauthClientId: 'c1' });
      const mcpOAuthStore = await McpOAuthStore.open();
      const { token } = await signAccessToken(asKeys, { issuer, subject: 'user:ada', audiences: [aud], clientId: 'c1', sid: anchor.record.id, scope: 'mcp' });
      const state = { asIssuer: issuer, asKeys, principals, grants, keys, mcpOAuthStore, ledger: new MemoryLedger() } as unknown as FactoryState;
      return { state, principals, keys, mcpOAuthStore, token };
    };

    // 1. keys.reload() throws -> 503 auth_store_unavailable
    {
      const { state, keys, token } = await setup();
      keys.reload = async () => { throw new Error('keys backend down'); };
      const { res, out } = makeRes();
      assert.equal(await verifyResourceRequest(state, makeReq(token), res), false);
      assert.equal(out().status, 503);
      assert.equal(out().body.error, 'auth_store_unavailable');
    }

    // 2. principals.reload() throws -> 503 auth_store_unavailable
    {
      const { state, principals, token } = await setup();
      principals.reload = async () => { throw new Error('principals backend down'); };
      const { res, out } = makeRes();
      assert.equal(await verifyResourceRequest(state, makeReq(token), res), false);
      assert.equal(out().status, 503);
      assert.equal(out().body.error, 'auth_store_unavailable');
    }

    // 3. !keys.healthy when key lookup is needed (no fam) -> 503 auth_store_unavailable
    {
      const { state, keys, token } = await setup();
      keys.reload = async () => {};
      Object.defineProperty(keys, 'healthy', { get: () => false });
      const { res, out } = makeRes();
      assert.equal(await verifyResourceRequest(state, makeReq(token), res), false);
      assert.equal(out().status, 503);
      assert.equal(out().body.error, 'auth_store_unavailable');
    }

    // 4. !keys.healthy when fam exists without keyId -> succeeds (key lookup not needed)
    {
      const { state, keys, mcpOAuthStore } = await setup();
      const nowIso = new Date().toISOString();
      await mcpOAuthStore.saveRefreshToken({
        tokenHash: 'hash_fam_no_key',
        familyId: 'fam_no_key',
        generation: 1,
        principalId: 'user:ada',
        clientId: 'c1',
        clientName: 'C1',
        deviceFamily: 'mcp:c1',
        keyId: '',
        scope: 'mcp',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        createdAt: nowIso,
      });
      const { token } = await signAccessToken(asKeys, { issuer, subject: 'user:ada', audiences: [aud], clientId: 'c1', sid: 'fam_no_key', scope: 'mcp' });
      keys.reload = async () => {};
      Object.defineProperty(keys, 'healthy', { get: () => false });
      const { res } = makeRes();
      assert.equal(await verifyResourceRequest(state, makeReq(token), res), true);
    }

    // 5. !principals.healthy when sub starts with user: -> 503 auth_store_unavailable
    {
      const { state, principals, token } = await setup();
      principals.reload = async () => {};
      principals.markUnhealthy(new Error('corrupt'));
      const { res, out } = makeRes();
      assert.equal(await verifyResourceRequest(state, makeReq(token), res), false);
      assert.equal(out().status, 503);
      assert.equal(out().body.error, 'auth_store_unavailable');
    }
  });

  it('reads the five stores side by side, once for all that wait, and a revocation is refused on the next request', async () => {
    const asKeys = { current: await generateEphemeralAsKey('rv-unit'), ephemeral: false };
    const issuer = 'https://auth.example.test';
    const aud = canonicalAccessResource(issuer, 'api');
    const principals = await PrincipalStore.open();
    await principals.create({ id: 'user:ada', displayName: 'Ada', emails: ['ada@example.com'], by: 'user:admin' });
    const [grants, keys, mcpOAuthStore, revocations] = [await GrantStore.open(undefined, { principals }), await ApiKeyStore.open(), await McpOAuthStore.open(), await RevocationSet.open()];
    const anchor = await keys.create({ owner: 'user:ada', deviceFamily: 'mcp:c1', by: 'user:ada', expiresAt: null, secretPrefix: 'fk_at_', audience: aud, oauthClientId: 'c1' });
    const { token } = await signAccessToken(asKeys, { issuer, subject: 'user:ada', audiences: [aud], clientId: 'c1', sid: anchor.record.id, scope: 'mcp' });
    const state = { asIssuer: issuer, asKeys, principals, grants, keys, mcpOAuthStore, revocations, ledger: new MemoryLedger() } as unknown as FactoryState;
    let reads = 0;
    let now = 0;
    let most = 0;
    for (const store of [principals, grants, keys, mcpOAuthStore, revocations]) {
      const real = store.reload.bind(store);
      store.reload = async () => {
        reads += 1;
        most = Math.max(most, ++now);
        await new Promise((r) => setTimeout(r, 20));
        await real();
        now -= 1;
      };
    }
    const ask = () => {
      const res = { setHeader() {}, writeHead: () => res, end() {} } as unknown as http.ServerResponse;
      return verifyResourceRequest(state, { url: '/api/v1/agents', headers: { authorization: `Bearer ${token}`, host: 'auth.example.test' } } as unknown as http.IncomingMessage, res);
    };
    assert.equal(await ask(), true);
    assert.deepEqual([reads, most], [5, 5]);
    reads = 0;
    assert.deepEqual(await Promise.all(Array.from({ length: 20 }, ask)), Array(20).fill(true));
    assert.ok(reads <= 20, `those that arrive together share a read (${reads / 5} reads for 20 requests)`);

    // Revoked elsewhere while a read is under way: a request that arrives after it is refused.
    const early = ask();
    await new Promise((r) => setTimeout(r, 5));
    await keys.revoke(anchor.record.id, 'user:admin');
    assert.equal(await ask(), false);
    await early;
  });

  it('extractMcpClientId prefers verified access JWT clientId over unverified headers', () => {
    const req = { headers: { 'x-mcp-client-id': 'spoofed-header' } } as unknown as http.IncomingMessage;
    assert.equal(extractMcpClientId(req), 'spoofed-header');
    requestAccessJwt.set(req, { sub: 'user:ada', clientId: 'verified-oauth-client', sid: 's1', jti: 'j1' });
    assert.equal(extractMcpClientId(req), 'verified-oauth-client');
  });
});
