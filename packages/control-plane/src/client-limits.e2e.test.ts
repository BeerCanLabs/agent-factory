// TSK-683 (GAP-523, A2): sign-in and registration limits count by the address the factory's own proxies report.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type http from 'node:http';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from './app.js';
import { McpOAuthStore } from './mcp-oauth.js';

const REDIRECT = 'https://app.example/callback';

describe('A2 client address limits (TSK-683)', { concurrency: false }, () => {
  let server: http.Server | undefined;
  let port = 0;
  let store: McpOAuthStore;
  let fetched = 0;

  async function start(proxies?: string) {
    if (proxies === undefined) delete process.env.FACTORY_TRUSTED_PROXY_COUNT;
    else process.env.FACTORY_TRUSTED_PROXY_COUNT = proxies;
    store = await McpOAuthStore.open();
    fetched = 0;
    server = createFactoryServer({
      agents: new Map(), ledger: new MemoryLedger(), auth: bearerAuth([]), version: 'test', providers: [], runtime: noopRuntime(), runs: new MemoryRunStore(),
      runTokens: new RunTokens('client-limits-run-token-key-0123456789'), callbacks: { allowedProtocols: [], allowedHostnames: [], allowPrivateIps: false },
      policies: new PolicyStore(), spend: new SpendTracker(), approvals: new ApprovalStore(), idleMs: 0, idleTimers: new Map(), secretValues: new Set(), mcpOAuthStore: store,
      oauthFetch: async (uri: string) => { fetched++; return Response.json({ client_id: String(uri), redirect_uris: [REDIRECT] }); },
    } as unknown as FactoryState);
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    port = (server.address() as { port: number }).port;
  }
  afterEach(() => { delete process.env.FACTORY_TRUSTED_PROXY_COUNT; server?.closeAllConnections(); server?.close(); });

  const register = async (xff: string) => (await fetch(`http://127.0.0.1:${port}/api/v1/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': xff }, body: JSON.stringify({ redirect_uris: [REDIRECT] }) })).status;
  const authorize = async (clientId: string, xff: string) => {
    const u = new URL(`http://127.0.0.1:${port}/authorize`);
    u.search = new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT, response_type: 'code', code_challenge: 'c'.repeat(43), code_challenge_method: 'S256' }).toString();
    return fetch(u, { redirect: 'manual', headers: { 'x-forwarded-for': xff } });
  };
  const many = async (n: number, f: (i: number) => Promise<number>) => {
    const out: Record<number, number> = {};
    for (let i = 0; i < n; i++) { const s = await f(i); out[s] = (out[s] ?? 0) + 1; }
    return out;
  };

  it('d4.1: a changed header does not reset the limit, behind one proxy, behind two, and behind none', async () => {
    for (const [proxies, tail] of [[undefined, '203.0.113.9'], ['2', '203.0.113.9, 172.70.0.1'], ['0', '203.0.113.9']] as const) {
      await start(proxies);
      assert.deepEqual(await many(30, (i) => register(`10.0.${i}.1, ${tail}`)), { 201: 20, 429: 10 }, `${proxies ?? 'default'} proxies`);
      if (proxies !== '0') assert.equal(await register(tail.replace('203.0.113.9', '198.51.100.7')), 201, 'another client still registers');
      server!.close();
    }
  });

  it('registration has a factory-wide limit', async () => {
    await start();
    assert.deepEqual(await many(130, (i) => register(`198.51.${i}.1`)), { 201: 120, 429: 10 });
  });

  it('a new app known by its web address counts as a registration; a known one does not', async () => {
    await start();
    const out = await many(25, async (i) => (await authorize(`https://app${i}.example/client.json`, `10.0.0.${i}, 203.0.113.9`)).status);
    assert.deepEqual([out, fetched], [{ 302: 20, 429: 5 }, 20]);
    assert.equal((await authorize('https://app1.example/client.json', '203.0.113.9')).status, 302);
  });

  it('a busy client does not push out another person\'s sign-in, or the app they are connecting', async () => {
    await start();
    const reg = await fetch(`http://127.0.0.1:${port}/api/v1/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.7' }, body: JSON.stringify({ redirect_uris: [REDIRECT] }) });
    const clientId = ((await reg.json()) as { client_id: string }).client_id;
    const mine = new URL((await authorize(clientId, '198.51.100.7')).headers.get('location')!, 'http://x').searchParams.get('oauth_req')!;
    for (let i = 0; i < 300; i++) store.storePendingRequest({ clientId, redirectUri: REDIRECT, responseType: 'code', codeChallenge: 'c', codeChallengeMethod: 'S256' } as never, '203.0.113.9');
    for (let i = 0; i < 1005; i++) await store.registerClient({ clientId: `c${i}`, clientName: 'c', redirectUris: [REDIRECT], tokenEndpointAuthMethod: 'none', createdAt: '' } as never, 'x');
    assert.ok(store.getClient(clientId), 'the app being connected is kept');
    assert.equal(store.takePendingRequest(mine)?.clientId, clientId);
  });

  it('a malformed proxy count stops start-up', async () => {
    await assert.rejects(start('two'), /FACTORY_TRUSTED_PROXY_COUNT/);
  });
});
