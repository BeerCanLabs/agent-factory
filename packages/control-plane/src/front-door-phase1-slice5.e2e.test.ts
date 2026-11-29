// Front-door auth Phase 1 Slice 5 (#566, D-5): unified verifier for /api/v1 and /mcp.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { decodeJwt } from 'jose';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { canonicalAccessResource, generateEphemeralAsKey, signAccessToken, type AsKeySet } from '@beercanlabs/factory-auth';
import { ApiKeyStore, ApprovalStore, GrantStore, PrincipalStore } from '@beercanlabs/factory-bouncer';
import { MemoryRunStore, noopRuntime, RunTokens } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from './app.js';
import { SessionStore } from './login.js';
import { McpOAuthStore } from './mcp-oauth.js';
import { RevocationSet } from './revocation-set.js';

const ISS = 'https://auth.example.test', ALIAS = 'https://factory-dashboard.example.test', REDIR = 'http://127.0.0.1:9/callback';
const API = canonicalAccessResource(ISS, 'api'), MCP = canonicalAccessResource(ISS, 'mcp'), ALIAS_API = canonicalAccessResource(ALIAS, 'api');

describe('front-door Phase 1 Slice 5: unified resource verifier', { concurrency: false }, () => {
  let server: http.Server, port = 0, state: FactoryState, keys: AsKeySet, noraG = '';
  const grant = (sub: string, scope: { kind: 'fleet' } | { kind: 'agent'; id: string }, role: string) =>
    state.grants!.grant({ subject: sub, scope, role, by: 'user:stephanie', granterIsAdmin: true });

  before(async () => {
    keys = { current: await generateEphemeralAsKey('slice5'), ephemeral: false };
    const principals = await PrincipalStore.open(), grants = await GrantStore.open(undefined, { principals });
    for (const [id, name] of [['user:stephanie', 'Stephanie'], ['user:nora', 'Nora'], ['user:ada', 'Ada'], ['user:sam', 'Sam']]) {
      await principals.create({ id, displayName: name, emails: [`${name.toLowerCase()}@example.com`], by: 'user:admin' });
    }
    state = {
      agents: new Map(), ledger: new MemoryLedger(), auth: { name: 's5', verify: async () => ({ ok: false, reason: 'no' }) },
      principals, grants, version: 'test', providers: [envProvider({})], runtime: noopRuntime(), runs: new MemoryRunStore(),
      runTokens: new RunTokens('slice5-run-token-secret-0123456789'), // secret-scan:allow (test fixture)
      approvals: new ApprovalStore(), policies: new PolicyStore(), spend: new SpendTracker(), secretValues: new Set(), idleMs: 0, idleTimers: new Map(),
      asIssuer: ISS, asIssuerAliases: [ALIAS], asKeys: keys, keys: await ApiKeyStore.open(), mcpOAuthStore: await McpOAuthStore.open(), sessions: new SessionStore(), revocations: await RevocationSet.open(),
    } as unknown as FactoryState;
    await grant('user:stephanie', { kind: 'fleet' }, 'admin');
    noraG = (await grant('user:nora', { kind: 'fleet' }, 'admin')).id;
    server = createFactoryServer(state);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as { port: number }).port;
  });

  after(() => server.close());

  async function call(path: string, token: string, method = 'GET', body?: unknown) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual',
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as Record<string, any>, headers: res.headers };
  }

  async function issue(principalId: string, scope: string, resource: string) {
    const v = `v_${randomBytes(8).toString('hex')}`, c = createHash('sha256').update(v).digest('base64url'), cid = `c_${randomBytes(4).toString('hex')}`;
    const code = state.mcpOAuthStore!.storeAuthCode({ clientId: cid, principalId, redirectUri: REDIR, codeChallenge: c, codeChallengeMethod: 'S256', scope, resource, amr: ['oidc'] });
    const res = await fetch(`http://127.0.0.1:${port}/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: cid, redirect_uri: REDIR, code_verifier: v, resource }),
    });
    const body = (await res.json()) as Record<string, any>;
    assert.equal(res.status, 200);
    return String(body.access_token);
  }

  const mcp = (t: string, name: string, args: Record<string, unknown> = {}) =>
    call('/mcp', t, 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const mcpOk = async (t: string, n: string, a: Record<string, unknown> = {}) => assert.notEqual((await mcp(t, n, a)).body.result?.isError, true);
  const mcpNo = async (t: string, n: string, a: Record<string, unknown> = {}) => {
    const r = await mcp(t, n, a);
    assert.equal(r.status === 403 || r.body.result?.isError === true || r.body.result?.structuredContent?.error === 'forbidden', true);
  };
  const expectStatus = async (p: string, t: string, code: number) => assert.equal((await call(p, t)).status, code);

  it('verifies JWT on REST & MCP, accepts Phase 3 alias, and rejects unknown kid', async () => {
    const both = await issue('user:nora', 'admin', `${API} ${MCP}`);
    assert.equal(decodeJwt(both).iss, ISS);
    await expectStatus('/api/v1/agents', both, 200);
    await mcpOk(both, 'list_agents');
    const a = await state.keys!.create({ owner: 'user:nora', deviceFamily: 'mcp:a', by: 'user:nora', expiresAt: new Date(Date.now() + 86_400_000).toISOString(), secretPrefix: 'fk_at_', audience: ALIAS_API, oauthClientId: 'a' });
    const aliasJwt = await signAccessToken(keys, { issuer: ALIAS, subject: 'user:nora', audiences: [ALIAS_API], clientId: 'a', sid: a.record.id, scope: 'admin' });
    await expectStatus('/api/v1/agents', aliasJwt.token, 200);
    const bad = await signAccessToken({ current: await generateEphemeralAsKey('bad'), ephemeral: false }, { issuer: ISS, subject: 'user:nora', audiences: [API], clientId: 'a', sid: a.record.id });
    await expectStatus('/api/v1/agents', bad.token, 401);
  });

  it('revoking grant or jti denies next call, sets whoami to no-access, and narrowed scope blocks admin', async () => {
    const tok = await issue('user:nora', 'admin', `${API} ${MCP}`);
    await expectStatus('/api/v1/agents', tok, 200);
    await state.grants!.revoke(noraG, { by: 'user:stephanie' });
    const after = await call('/api/v1/agents', tok);
    assert.equal(after.status, 403);
    assert.equal(after.headers.get('x-factory-grants-stale'), '1');
    await mcpNo(tok, 'list_agents');
    const who = await call('/api/v1/whoami', tok);
    assert.deepEqual([who.body.roles, who.body.grants, who.body.privileges.fleet], [[], [], []]);
    assert.equal(who.headers.get('x-factory-grants-stale'), '1');

    await grant('user:nora', { kind: 'fleet' }, 'admin');
    const tok2 = await issue('user:nora', 'admin', API);
    await state.revocations!.revoke({ id: String(decodeJwt(tok2).jti), kind: 'jti', expiresAt: Date.now() + 600_000, reason: 'test' });
    await expectStatus('/api/v1/agents', tok2, 401);

    const narrowed = await issue('user:stephanie', 'agents:read', API);
    await expectStatus('/api/v1/agents', narrowed, 200);
    await expectStatus('/api/v1/setup/idp', narrowed, 403);
  });

  it('content-owner and team member without fleet role keep converse until revoked', async () => {
    state.agents.set('ada-a', { id: 'ada-a', kind: 'personal', name: 'Ada', role: 'assistant', state: 'SLEEPING' } as never);
    state.agents.set('crew', { id: 'crew', kind: 'team', name: 'Crew', role: 'team', state: 'SLEEPING' } as never);
    const adaG = await grant('user:ada', { kind: 'agent', id: 'ada-a' }, 'content-owner');
    const samG = await grant('user:sam', { kind: 'agent', id: 'crew' }, 'member');

    const ada = await issue('user:ada', 'agents:converse', `${API} ${MCP}`);
    await expectStatus('/api/v1/agents/ada-a/replies', ada, 200);
    await expectStatus('/api/v1/setup/idp', ada, 403);
    await mcpOk(ada, 'poll_conversation_replies', { id: 'ada-a' });
    const sam = await issue('user:sam', 'mcp', `${API} ${MCP}`);
    await expectStatus('/api/v1/agents/crew/replies', sam, 200);
    await mcpOk(sam, 'poll_conversation_replies', { id: 'crew' });

    await state.grants!.revoke(adaG.id, { by: 'user:stephanie' });
    await state.grants!.revoke(samG.id, { by: 'user:stephanie' });
    await expectStatus('/api/v1/agents/ada-a/replies', ada, 403);
    await mcpNo(ada, 'poll_conversation_replies', { id: 'ada-a' });
    await expectStatus('/api/v1/agents/crew/replies', sam, 403);
    await mcpNo(sam, 'poll_conversation_replies', { id: 'crew' });
  });
});
