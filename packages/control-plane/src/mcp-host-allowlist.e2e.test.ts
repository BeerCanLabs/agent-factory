import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { createFactoryServer, type FactoryState } from './app.js';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelStore } from './models.js';
import { IdentityLinkStore } from './identity-links.js';
import { FileConfigBackend, VersionedConfigStore } from '@beercanlabs/factory-registrar';

// Regression (dashboard-404): with FACTORY_ALLOWED_HOSTS set, MCP tool calls run the REST route in process with no
// Host header and were answered {"error":"not found"} by the Host allowlist. In-process requests must skip it, while
// requests off a socket for an unknown Host stay rejected.
const ADMIN = 'admin-token';

function request(port: number, path: string, host: string, body?: unknown): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      { host: '127.0.0.1', port, path, method: payload ? 'POST' : 'GET', headers: { host, authorization: `Bearer ${ADMIN}`, ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}) } },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null }));
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('MCP tool calls under FACTORY_ALLOWED_HOSTS', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  let tmp = '';
  let saved: string | undefined;

  before(async () => {
    saved = process.env.FACTORY_ALLOWED_HOSTS;
    process.env.FACTORY_ALLOWED_HOSTS = 'api.example.com';
    tmp = mkdtempSync(join(tmpdir(), 'mcp-host-e2e-'));
    const state = {
      agents: new Map(),
      modelStore: new ModelStore(join(tmp, 'catalog.json'), {
        'claude-haiku': { provider: 'bedrockConverse', id: 'haiku-id', price: { inputPerMTok: 1, outputPerMTok: 5 } },
      }),
      defaultModel: 'claude-haiku',
      identityLinks: new IdentityLinkStore(join(tmp, 'identity')),
      ledger: new MemoryLedger(),
      auth: bearerAuth([{ name: 'admin', token: ADMIN, roles: ['admin'] }]),
      version: '0.1.0',
      providers: [],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('mcp-host-run-token-key-0123456789abcd'),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
    } as unknown as FactoryState;
    state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(tmp, 'configs')));
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
  });
  after(async () => {
    if (saved === undefined) delete process.env.FACTORY_ALLOWED_HOSTS;
    else process.env.FACTORY_ALLOWED_HOSTS = saved;
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(tmp, { recursive: true, force: true });
  });

  it('an MCP tool call on a named host is answered, not 404 "not found"', async () => {
    const r = await request(port, '/mcp', 'api.example.com', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } });
    assert.equal(r.status, 200);
    assert.notEqual(r.body?.result?.content?.[0]?.text, '{"error":"not found"}');
    assert.equal(r.body?.result?.isError ?? false, false, JSON.stringify(r.body));
  });

  it('a request for an unknown Host is still rejected before routing', async () => {
    const r = await request(port, '/api/v1/health', 'evil.example.com');
    assert.equal(r.status, 404);
    assert.deepEqual(r.body, { error: 'not found' });
    const m = await request(port, '/mcp', 'evil.example.com', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } });
    assert.equal(m.status, 404);
  });
});
