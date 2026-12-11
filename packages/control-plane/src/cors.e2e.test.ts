// GAP-327 / TSK-416: browser heads on factory. call the neck (api.) cross-origin with a Bearer token.
// The preflight must succeed for the factory's own hosts only, and never allow credentials.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore, ApiKeyStore, FileDocBackend, GrantStore, PrincipalStore, type GrantsDoc, type PrincipalsDoc } from '@beercanlabs/factory-bouncer';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { corsAllowedOrigin, createFactoryServer, type FactoryState } from './app.js';
import { parseLoginAllowedOrigins } from './login.js';

const FACTORY = 'https://factory.example.test';

describe('CORS for Lens heads calling the neck (GAP-327)', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let state: FactoryState;
  let port = 0;
  const req = (path: string, method: string, headers: Record<string, string>) =>
    fetch(`http://127.0.0.1:${port}${path}`, { method, headers, redirect: 'manual' });
  const preflight = (path: string, origin: string, method = 'GET') =>
    req(path, 'OPTIONS', { origin, 'access-control-request-method': method, 'access-control-request-headers': 'authorization,content-type' });

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cors-'));
    const principals = await PrincipalStore.open(new FileDocBackend<PrincipalsDoc>(join(dir, 'principals.json')));
    const grants = await GrantStore.open(new FileDocBackend<GrantsDoc>(join(dir, 'grants.json')), { principals });
    state = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger: new MemoryLedger(),
      auth: { name: 'none', verify: async () => ({ ok: false, reason: 'no bearer' }) },
      principals,
      grants,
      version: '0.1.0',
      providers: [],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('cors-run-token-key-0123456789abcdef0123'), // secret-scan:allow (test fixture)
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
      publicBaseUrl: 'https://api.example.test',
      loginAllowedOrigins: [FACTORY, 'https://auth.example.test', 'https://legacy.example.test'],
      corsDeniedOrigins: ['https://legacy.example.test'],
    } as unknown as FactoryState;
    state.keys = await ApiKeyStore.open();
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
  });
  after(async () => {
    cp.closeAllConnections?.();
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('answers the Overworld preflight from factory. with 204, Bearer headers allowed and no credentials', async () => {
    for (const [path, method] of [['/api/v1/topology', 'GET'], ['/api/v1/agents', 'GET'], ['/api/v1/agents/skippy/wake', 'POST'], ['/api/v1/approvals/HLD-1', 'POST']] as const) {
      const res = await preflight(path, FACTORY, method);
      assert.equal(res.status, 204, path);
      assert.equal(res.headers.get('access-control-allow-origin'), FACTORY);
      assert.match(res.headers.get('access-control-allow-methods') ?? '', new RegExp(method));
      assert.match(res.headers.get('access-control-allow-headers') ?? '', /authorization/);
      assert.match(res.headers.get('access-control-allow-headers') ?? '', /content-type/);
      assert.equal(res.headers.get('access-control-allow-credentials'), null, 'the session cookie never crosses origins');
      assert.match(res.headers.get('vary') ?? '', /Origin/);
    }
  });

  it('lets the head read a 401 from the neck so it can show the session-expired overlay', async () => {
    const res = await req('/api/v1/agents', 'GET', { origin: FACTORY, authorization: 'Bearer not-a-real-token' });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('access-control-allow-origin'), FACTORY);
  });

  it('gives other origins, a configured denied origin, and plain http no CORS grant', async () => {
    for (const origin of ['https://evil.example', 'https://legacy.example.test', 'http://factory.example.test']) {
      const res = await preflight('/api/v1/agents', origin);
      assert.notEqual(res.status, 204, origin);
      assert.equal(res.headers.get('access-control-allow-origin'), null, origin);
    }
    const noOrigin = await req('/api/v1/agents', 'GET', {});
    assert.equal(noOrigin.headers.get('access-control-allow-origin'), null);
  });

  it('has no built-in denied host: only FACTORY_CORS_DENIED_ORIGINS removes an allowed origin', () => {
    const fake = (origin: string) => ({ headers: { origin } }) as unknown as import('node:http').IncomingMessage;
    const o = 'https://factory-dashboard.example.test';
    const open = { loginAllowedOrigins: [o] } as unknown as FactoryState;
    assert.equal(corsAllowedOrigin(open, fake(o)), o);
    const denied = { loginAllowedOrigins: [o], corsDeniedOrigins: parseLoginAllowedOrigins(` ${o}, http://nope.example.test `) } as unknown as FactoryState;
    assert.deepEqual(denied.corsDeniedOrigins, [o]);
    assert.equal(corsAllowedOrigin(denied, fake(o)), undefined);
  });

  it('only covers /api/v1/*', async () => {
    const res = await preflight('/login', FACTORY);
    assert.equal(res.headers.get('access-control-allow-origin'), null);
  });
});
