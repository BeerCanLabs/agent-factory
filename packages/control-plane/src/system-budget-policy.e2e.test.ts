// #589: read back the system budget policy (GET /api/v1/policies/budget, MCP get_system_budget_policy).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore, type AgentPolicy } from '@beercanlabs/factory-gatekeeper/policy';
import { MemoryRunStore, noopRuntime, RunTokens } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { createFactoryServer, type FactoryState } from './app.js';

const ADMIN = 'admin-system-budget-token';
const VIEWER = 'viewer-system-budget-token';

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return address.port;
}

async function close(server: http.Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function stateFor(policies: PolicyStore): FactoryState {
  return {
    agents: new Map(),
    ledger: new MemoryLedger(),
    auth: bearerAuth([
      { name: 'admin', token: ADMIN, roles: ['admin'] },
      { name: 'viewer', token: VIEWER, roles: ['viewer'] },
    ]),
    version: '0.1.0',
    providers: [envProvider({})],
    runtime: noopRuntime(),
    runs: new MemoryRunStore(),
    approvals: new ApprovalStore(),
    policies,
    spend: new SpendTracker(),
    secretValues: new Set(),
    runTokens: new RunTokens('system-budget-policy-run-token-key-0123456789'),
    callbacks: { allowedProtocols: ['https:'], allowedHostnames: [], allowPrivateIps: false },
    idleMs: 0,
    idleTimers: new Map(),
  };
}

async function start(policies = new PolicyStore()) {
  const state = stateFor(policies);
  const server = createFactoryServer(state);
  const port = await listen(server);
  return { port, server, state, policies };
}

async function call(port: number, path: string, method = 'GET', body?: unknown, token = ADMIN) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

describe('system budget policy read (#589)', () => {
  const stored: AgentPolicy = { routes: ['openai'], budgetUsd: { perDay: 7, perMonth: 40 } };

  it('AC1: a stored system policy is returned in the shape PUT returns', async () => {
    const { port, server, policies } = await start();
    try {
      policies.set('__global__', stored);
      const put = await call(port, '/api/v1/policies/budget', 'PUT', stored);
      assert.equal(put.status, 200);
      const got = await call(port, '/api/v1/policies/budget', 'GET');
      assert.equal(got.status, 200);
      assert.deepEqual(got.body, put.body);
      assert.equal(Object.hasOwn(got.body, 'configured'), false);
      const denied = await call(port, '/api/v1/policies/budget', 'GET', undefined, VIEWER);
      assert.equal(denied.status, 403);
      assert.equal(denied.body.error, 'forbidden');
    } finally {
      await close(server);
    }
  });

  it('AC2: an unset policy returns the effective defaults and configured false', async () => {
    const empty = await start();
    try {
      const got = await call(empty.port, '/api/v1/policies/budget', 'GET');
      assert.equal(got.status, 200);
      assert.deepEqual(got.body, { ...empty.policies.get('__global__'), configured: false });
      assert.equal(got.body.configured, false);
    } finally {
      await close(empty.server);
    }

    const fallback: AgentPolicy = { routes: ['anthropic'], budgetUsd: { perRun: 0.25 } };
    const custom = await start(new PolicyStore(undefined, fallback));
    try {
      assert.equal(custom.policies.has('__global__'), false);
      const got = await call(custom.port, '/api/v1/policies/budget', 'GET');
      assert.equal(got.status, 200);
      assert.deepEqual(got.body, { ...fallback, configured: false });
    } finally {
      await close(custom.server);
    }
  });

  it('AC3: a PUT followed by GET returns the same body', async () => {
    const { port, server } = await start();
    try {
      const put = await call(port, '/api/v1/policies/budget', 'PUT', stored);
      assert.equal(put.status, 200);
      const got = await call(port, '/api/v1/policies/budget', 'GET');
      assert.equal(got.status, 200);
      assert.deepEqual(got.body, put.body);
    } finally {
      await close(server);
    }
  });

  it('AC5: MCP get_system_budget_policy in the spend toolset returns the same body', async () => {
    const { port, server } = await start();
    try {
      const put = await call(port, '/api/v1/policies/budget', 'PUT', stored);
      const list = await call(port, '/mcp/x/spend', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      assert.equal(list.status, 200);
      const tool = list.body.result.tools.find((t: { name: string }) => t.name === 'get_system_budget_policy');
      assert.ok(tool, 'spend toolset lists get_system_budget_policy');
      assert.equal(tool.annotations.readOnlyHint, true);

      const called = await call(port, '/mcp/x/spend', 'POST', {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'get_system_budget_policy', arguments: {} },
      });
      assert.equal(called.status, 200);
      assert.equal(called.body.result.isError, undefined);
      assert.deepEqual(called.body.result.structuredContent, put.body);
      assert.deepEqual(JSON.parse(called.body.result.content[0].text), put.body);
    } finally {
      await close(server);
    }
  });

  it('AC7: generated OpenAPI and MCP schema list the read operation and tool', async () => {
    const { port, server } = await start();
    try {
      const openapi = await call(port, '/api/v1/openapi.json');
      assert.equal(openapi.status, 200);
      const get = openapi.body.paths['/api/v1/policies/budget'].get;
      assert.equal(get.operationId, 'get_system_budget_policy');
      assert.equal(get['x-mcp-tool-name'], 'get_system_budget_policy');
      assert.equal(get['x-mcp-toolset'], 'spend');
      assert.equal(get['x-bouncer-privilege'], 'policy.budget.read');

      const schema = await call(port, '/api/v1/mcp/schema.json');
      assert.equal(schema.status, 200);
      const tool = schema.body.tools.find((t: { name: string }) => t.name === 'get_system_budget_policy');
      assert.ok(tool);
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.equal(tool._meta.toolset, 'spend');
    } finally {
      await close(server);
    }
  });
});
