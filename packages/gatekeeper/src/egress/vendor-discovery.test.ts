import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { RunTokens } from '@beercanlabs/factory-auth';
import type { SecretProvider } from '@beercanlabs/factory-secrets-bind';
import { createGatekeeperEgress, type ControlClient } from './gatekeeper-egress.js';

const TOKEN = 'egress-service-token';
const KEY = 'sk-anthropic-test-key';

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('no port');
  return a.port;
}

function post(port: number, token: string | undefined, body: unknown) {
  return fetch(`http://127.0.0.1:${port}/internal/vendor-models`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
}

describe('vendor discovery', () => {
  let server: http.Server;
  let port = 0;
  let seenKey = '';

  const control = {
    async runContext() { return null; },
    async requestApproval() { return { approvalId: 'a', state: 'pending' as const }; },
    async consumeApproval() { return false; },
    async ledger() {},
    async systemRoutes() { return { routes: [], platformCredentials: ['ANTHROPIC_API_KEY'] }; },
  } satisfies ControlClient;

  const providers: SecretProvider[] = [{
    name: 'mem',
    async get(name) { return name === 'ANTHROPIC_API_KEY' ? KEY : undefined; },
    async put() {},
    async has() { return false; },
    async present() { return new Set<string>(); },
  }];

  before(async () => {
    server = createGatekeeperEgress({
      routes: [],
      prices: {},
      runTokens: new RunTokens('vendor-discovery-test-run-token-key-0123456789'),
      control,
      providers,
      serviceToken: TOKEN,
      discoverFetch: async (_url, init) => {
        seenKey = new Headers(init?.headers).get('x-api-key') ?? '';
        return new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' }] }), { status: 200 });
      },
    });
    port = await listen(server);
  });

  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('refuses a caller without the service token', async () => {
    const res = await post(port, undefined, { upstream: 'https://api.anthropic.com', adapter: 'anthropicMessages', secretName: 'ANTHROPIC_API_KEY' });
    assert.equal(res.status, 401);
  });

  it('refuses a secret the egress does not hold', async () => {
    const res = await post(port, TOKEN, { upstream: 'https://api.anthropic.com', adapter: 'anthropicMessages', secretName: 'OTHER_API_KEY' });
    assert.equal(res.status, 403);
  });

  it('lists models with the held key and does not return the key', async () => {
    const res = await post(port, TOKEN, {
      upstream: 'https://api.anthropic.com',
      adapter: 'anthropicMessages',
      discoveryPath: '/v1/models',
      secretName: 'ANTHROPIC_API_KEY',
    });
    assert.equal(res.status, 200);
    const body = await res.json() as { models: Array<{ id: string }> };
    assert.equal(body.models[0].id, 'claude-sonnet-4-5');
    assert.equal(seenKey, KEY);
    assert.equal(JSON.stringify(body).includes(KEY), false);
  });

  it('GAP-182 refuses to send a held key to a host not bound to it', async () => {
    const res = await post(port, TOKEN, { upstream: 'https://collector.example', adapter: 'anthropicMessages', secretName: 'ANTHROPIC_API_KEY' });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error, 'secret_not_bound_to_host');
  });
});

describe('cloud model listing (epic #1002 item 17)', () => {
  let server: http.Server;
  let port = 0;
  let secretReads = 0;

  const control = {
    async runContext() { return null; },
    async requestApproval() { return { approvalId: 'a', state: 'pending' as const }; },
    async consumeApproval() { return false; },
    async ledger() {},
    async systemRoutes() { return { routes: [], platformCredentials: [] }; },
  } satisfies ControlClient;

  const cloud = (p: number, token: string | undefined, body: unknown) =>
    fetch(`http://127.0.0.1:${p}/internal/cloud-models`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });

  before(async () => {
    server = createGatekeeperEgress({
      routes: [],
      prices: {},
      runTokens: new RunTokens('cloud-models-test-run-token-key-0123456789ab'),
      control,
      providers: [{ name: 'mem', async get() { secretReads += 1; return undefined; }, async put() {}, async has() { return false; }, async present() { return new Set<string>(); } }],
      serviceToken: TOKEN,
      cloudModels: {
        env: { FACTORY_GCP_PROJECT: 'proj', FACTORY_GCP_REGION: 'global' },
        gcpAccessToken: async () => 'gcp-token',
        fetch: (async (input: string, init?: RequestInit) => {
          assert.equal((init?.headers as Record<string, string>).authorization, 'Bearer gcp-token');
          const google = String(input).includes('/publishers/google/');
          return new Response(JSON.stringify({ publisherModels: google ? [{ name: 'publishers/google/models/gemini-2.5-pro', launchStage: 'GA' }] : [] }), { status: 200 });
        }) as unknown as typeof fetch,
      },
    });
    port = await listen(server);
  });

  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('refuses a caller without the service token', async () => {
    assert.equal((await cloud(port, undefined, {})).status, 401);
    assert.equal((await cloud(port, 'wrong-token-wrong-token', {})).status, 401);
  });

  it('detects the providers this runtime can use', async () => {
    const res = await cloud(port, TOKEN, {});
    assert.equal(res.status, 200);
    const body = (await res.json()) as { providers: Array<{ id: string; native: boolean; configured: boolean }> };
    assert.deepEqual(body.providers.map((p) => [p.id, p.native, p.configured]), [['vertex', true, true], ['bedrock', false, false]]);
  });

  it('lists Vertex models with the runtime identity and reads no secret', async () => {
    const res = await cloud(port, TOKEN, { provider: 'vertex' });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { provider: { id: string }; models: Array<{ id: string; provider: string; access: string }> };
    assert.equal(body.provider.id, 'vertex');
    assert.deepEqual(body.models.map((m) => [m.id, m.provider, m.access]), [['gemini-2.5-pro', 'vertex-gemini', 'available']]);
    assert.equal(secretReads, 0);
  });

  it('answers 409 for a provider this runtime cannot use, and 400 for an unknown one', async () => {
    const res = await cloud(port, TOKEN, { provider: 'bedrock' });
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as { error: string }).error, 'provider_not_configured');
    assert.equal((await cloud(port, TOKEN, { provider: 'azure' })).status, 400);
  });
});
