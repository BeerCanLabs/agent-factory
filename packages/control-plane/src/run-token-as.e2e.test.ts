import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { SignJWT } from 'jose';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { RunTokens, RUN_TOKEN_AUDIENCE, RUN_TOKEN_TTL_SEC, RUN_TOKEN_TYP, loadAsKeySet, type AsKeySet } from '@beercanlabs/factory-auth';
import { createFactoryServer, type FactoryState } from './app.js';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { generateKeyPairSync } from 'node:crypto';

const KEY = 'run-token-as-e2e-key-0123456789abcdef';
const ISSUER = 'https://auth.example';

function pem(): string {
  return generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return address.port;
}

async function call(port: number, path: string, method = 'GET', token?: string, body?: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

function boot(runTokens: RunTokens): { state: FactoryState; server: http.Server } {
  const state = {
    agents: new Map(),
    ledger: new MemoryLedger(),
    auth: { name: 'test', async verify() { return { ok: false, reason: 'none' }; } },
    version: '0.1.0-test',
    providers: [],
    runtime: noopRuntime(),
    runs: new MemoryRunStore(),
    runTokens,
    callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
    policies: new PolicyStore(),
    spend: new SpendTracker(),
    approvals: new ApprovalStore(),
    idleMs: 0,
    idleTimers: new Map(),
    secretValues: new Set<string>(),
  } as FactoryState;
  return { state, server: createFactoryServer(state) };
}

describe('AS-signed run tokens on the control plane (#601)', { concurrency: false }, () => {
  let server: http.Server;
  let port = 0;
  let state: FactoryState;
  let keys: AsKeySet;
  let tokens: RunTokens;

  before(async () => {
    keys = await loadAsKeySet({
      currentMaterial: pem(),
      currentKid: 'current',
      previousMaterial: pem(),
      previousKid: 'previous',
    });
    tokens = new RunTokens(KEY, { alg: 'ES256', asKeys: keys, issuer: ISSUER });
    const booted = boot(tokens);
    state = booted.state;
    server = booted.server;
    port = await listen(server);
  });

  after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const live = (agentId: string) => state.runs.create({ agentId, state: 'WORKING', actor: 'test', trigger: 'test' });

  async function signed(opts: {
    kid?: string;
    key?: AsKeySet['current'];
    aud?: string;
    iss?: string;
    sub?: string;
    agent?: string;
    exp?: number;
    iat?: number;
  }) {
    const now = Math.floor(Date.now() / 1000);
    const key = opts.key ?? keys.current;
    return new SignJWT({ agent: opts.agent ?? 'donna' })
      .setProtectedHeader({ alg: 'ES256', kid: opts.kid ?? key.kid, typ: RUN_TOKEN_TYP })
      .setSubject(opts.sub ?? 'run')
      .setIssuer(opts.iss ?? ISSUER)
      .setAudience(opts.aud ?? RUN_TOKEN_AUDIENCE)
      .setIssuedAt(opts.iat ?? now)
      .setExpirationTime(opts.exp ?? now + RUN_TOKEN_TTL_SEC)
      .sign(key.privateKey);
  }

  it('accepts an AS-signed token on a run-token route and on POST /mcp/run, including a rotated key', async () => {
    const run = live('donna');
    const token = await tokens.mint({ runId: run.runId, agentId: 'donna' });
    const input = await call(port, `/api/v1/runs/${run.runId}/input`, 'GET', token);
    assert.equal(input.status, 200, JSON.stringify(input.body));
    const mcp = await call(port, '/mcp/run', 'POST', token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(mcp.status, 200, JSON.stringify(mcp.body));
    assert.ok(Array.isArray(mcp.body.result.tools));

    const rotatedRun = live('finley');
    const rotated = await signed({
      kid: keys.previous!.kid,
      key: keys.previous!,
      sub: rotatedRun.runId,
      agent: 'finley',
    });
    assert.equal((await call(port, `/api/v1/runs/${rotatedRun.runId}/input`, 'GET', rotated)).status, 200);
    assert.equal((await call(port, '/mcp/run', 'POST', rotated, { jsonrpc: '2.0', id: 2, method: 'ping' })).status, 200);

    state.runs.update(run.runId, { state: 'DONE' });
    assert.equal((await call(port, `/api/v1/runs/${run.runId}/input`, 'GET', token)).status, 401);
    assert.equal((await call(port, '/mcp/run', 'POST', token, { jsonrpc: '2.0', id: 3, method: 'ping' })).status, 401);
  });

  it('rejects a wrong audience, an expired token, and an unknown kid with 401', async () => {
    const run = live('donna');
    const now = Math.floor(Date.now() / 1000);
    const stranger = await loadAsKeySet({ currentMaterial: pem(), currentKid: 'stranger' });
    const cases = [
      await signed({ sub: run.runId, aud: 'agent-factory:api' }),
      await signed({ sub: run.runId, iat: now - 120, exp: now - 30 }),
      await signed({ sub: run.runId, kid: 'stranger', key: stranger.current }),
    ];
    for (const token of cases) {
      const input = await call(port, `/api/v1/runs/${run.runId}/input`, 'GET', token);
      const mcp = await call(port, '/mcp/run', 'POST', token, { jsonrpc: '2.0', id: 4, method: 'ping' });
      assert.equal(input.status, 401, JSON.stringify(input.body));
      assert.equal(input.body.error, 'invalid_run_token');
      assert.equal(mcp.status, 401, JSON.stringify(mcp.body));
      assert.equal(mcp.body.error, 'invalid_run_token');
    }
  });

  it('still accepts an HS256 token from before the switch', async () => {
    const run = live('donna');
    const legacy = await new RunTokens(KEY).mint({ runId: run.runId, agentId: 'donna' });
    assert.equal((await call(port, `/api/v1/runs/${run.runId}/input`, 'GET', legacy)).status, 200);
    const mcp = await call(port, '/mcp/run', 'POST', legacy, { jsonrpc: '2.0', id: 5, method: 'tools/list' });
    assert.equal(mcp.status, 200, JSON.stringify(mcp.body));
  });
});

describe('run tokens with FACTORY_RUN_TOKEN_ALG off (#601)', { concurrency: false }, () => {
  let server: http.Server;
  let port = 0;
  let state: FactoryState;
  let keys: AsKeySet;

  before(async () => {
    keys = await loadAsKeySet({ currentMaterial: pem(), currentKid: 'current' });
    const booted = boot(new RunTokens(KEY));
    state = booted.state;
    server = booted.server;
    port = await listen(server);
  });

  after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('keeps HS256 and does not accept an AS-signed token', async () => {
    const run = state.runs.create({ agentId: 'donna', state: 'WORKING', actor: 'test', trigger: 'test' });
    const hs = await new RunTokens(KEY).mint({ runId: run.runId, agentId: 'donna' });
    assert.equal((await call(port, `/api/v1/runs/${run.runId}/input`, 'GET', hs)).status, 200);
    const es = await new RunTokens(KEY, { alg: 'ES256', asKeys: keys, issuer: ISSUER }).mint({ runId: run.runId, agentId: 'donna' });
    const refused = await call(port, `/api/v1/runs/${run.runId}/input`, 'GET', es);
    assert.equal(refused.status, 401);
    assert.equal(refused.body.error, 'invalid_run_token');
    assert.equal((await call(port, '/mcp/run', 'POST', es, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  });
});
