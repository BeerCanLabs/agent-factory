import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import {
  MemoryRunStore,
  noopRuntime,
  type AgentIdentityStatus,
  type DeployProvider,
} from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { VersionedConfigStore, FileConfigBackend } from '@beercanlabs/factory-registrar';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from './app.js';

const ADMIN = 'admin-identity-token';
const VIEWER = 'viewer-identity-token';
const OPERATOR = 'operator-identity-token';
const INGEST = 'ingest-identity-token';
const SHA = 'a'.repeat(40);

type Json = Record<string, any>;

describe('agent cloud IAM identity read & reconcile (KPF F6, #607)', { concurrency: false }, () => {
  let dir = '';
  let cp: http.Server;
  let port = 0;
  let state: FactoryState;

  let readStatus: AgentIdentityStatus = {
    identity: 'arn:aws:iam::123456789012:role/AgentTaskRole-ada',
    exists: true,
    boundaryAttached: false,
    expectedPolicyMatches: false,
    directModelPolicies: ['BedrockConverseAccess'],
    detail: 'missing boundary; BedrockConverseAccess attached',
  };
  let readShouldThrow = false;
  let reconcileShouldThrow = false;
  let reconcileResult = {
    role: 'AgentTaskRole-ada',
    outcome: 'updated' as const,
    revoked: ['BedrockConverseAccess'],
  };
  const readCalls: Array<{ agentId: string; memoryPrefix?: string }> = [];
  const reconcileCalls: Array<{ agentId: string; memoryPrefix?: string; narrow?: boolean }> = [];

  const fakeProvider: DeployProvider = {
    async buildImage(_id, src) {
      return `ecr.example/agent:${src.commit.slice(0, 12)}`;
    },
    async provisionIdentity(agentId) {
      return { identity: `arn:aws:iam::123456789012:role/AgentTaskRole-${agentId}` };
    },
    async registerCompute() {},
    async readIdentity(agentId, opts) {
      readCalls.push({ agentId, memoryPrefix: opts?.memoryPrefix });
      if (readShouldThrow) throw new Error('AccessDenied reading arn:aws:iam::123456789012:role/SecretRole');
      return { ...readStatus };
    },
    async reconcileIdentity(agentId, opts) {
      reconcileCalls.push({ agentId, memoryPrefix: opts.memoryPrefix, narrow: opts.narrow });
      if (reconcileShouldThrow) throw new Error('AccessDenied updating arn:aws:iam::123456789012:role/SecretRole');
      if (opts.narrow !== false) {
        readStatus = {
          identity: `arn:aws:iam::123456789012:role/AgentTaskRole-${agentId}`,
          exists: true,
          boundaryAttached: true,
          expectedPolicyMatches: true,
        };
      }
      return { ...reconcileResult };
    },
  };

  const call = async (method: string, path: string, token?: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, body: text ? JSON.parse(text) : null };
  };

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-agent-identity-'));
    state = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger: new MemoryLedger(),
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'viewer', token: VIEWER, roles: ['viewer'] },
        { name: 'operator', token: OPERATOR, roles: ['operator'] },
        { name: 'ingest', token: INGEST, roles: ['ingest'] },
      ]),
      version: '0.1.0-test',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      deployProvider: fakeProvider,
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('agent-identity-e2e-run-token-key-0123456789'),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      resolveCommit: async () => SHA,
      secretValues: new Set(),
      idleMs: 0,
      defaultModel: 'test-model',
      idleTimers: new Map(),
    } as unknown as FactoryState;
    state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;

    const reg = await call('POST', '/api/v1/registry/agents', ADMIN, {
      repo: 'https://github.com/beercanlabs/SM-ada',
      commit: SHA,
      cartridge: { id: 'ada', name: 'Ada', memory: { archetype: 'personal-assistant', prefix: 'ada-mind' } },
    });
    assert.equal(reg.status, 201, reg.text);

    const regBea = await call('POST', '/api/v1/registry/agents', ADMIN, {
      repo: 'https://github.com/beercanlabs/SM-bea',
      commit: SHA,
      cartridge: { id: 'bea', name: 'Bea', memory: { archetype: 'personal-assistant' } },
    });
    assert.equal(regBea.status, 201, regBea.text);
  });

  after(async () => {
    cp.closeAllConnections?.();
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('AC1: viewer reads provider-neutral identity drift status for an agent', async () => {
    readCalls.length = 0;
    const r = await call('GET', '/api/v1/registry/agents/ada/identity', VIEWER);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.identity, 'arn:aws:iam::123456789012:role/AgentTaskRole-ada');
    assert.equal(r.body.exists, true);
    assert.equal(r.body.boundaryAttached, false);
    assert.equal(r.body.expectedPolicyMatches, false);
    assert.deepEqual(r.body.directModelPolicies, ['BedrockConverseAccess']);
    assert.deepEqual(readCalls, [{ agentId: 'ada', memoryPrefix: 'ada-mind' }]);
  });

  it('AC2: admin reconciles identity drift (default narrow: true) and ledgers AGENT_IDENTITY_RECONCILED', async () => {
    reconcileCalls.length = 0;
    const beforeRows = state.ledger.query({ agent: 'ada' }).filter((e) => e.action === 'AGENT_IDENTITY_RECONCILED').length;

    const rec = await call('POST', '/api/v1/registry/agents/ada/identity/reconcile', ADMIN);
    assert.equal(rec.status, 200, rec.text);
    assert.equal(rec.body.outcome, 'updated');
    assert.deepEqual(rec.body.revoked, ['BedrockConverseAccess']);
    assert.deepEqual(reconcileCalls, [{ agentId: 'ada', memoryPrefix: 'ada-mind', narrow: true }]);

    const afterRows = state.ledger.query({ agent: 'ada' }).filter((e) => e.action === 'AGENT_IDENTITY_RECONCILED');
    assert.equal(afterRows.length, beforeRows + 1);
    assert.equal(afterRows.at(-1)?.actor, 'token:admin');
    assert.ok(afterRows.at(-1)?.payloadSha256);

    const check = await call('GET', '/api/v1/registry/agents/ada/identity', VIEWER);
    assert.equal(check.status, 200, check.text);
    assert.equal(check.body.boundaryAttached, true);
    assert.equal(check.body.expectedPolicyMatches, true);

    reconcileCalls.length = 0;
    const recNoNarrow = await call('POST', '/api/v1/registry/agents/ada/identity/reconcile', ADMIN, { narrow: false });
    assert.equal(recNoNarrow.status, 200, recNoNarrow.text);
    assert.deepEqual(reconcileCalls, [{ agentId: 'ada', memoryPrefix: 'ada-mind', narrow: false }]);
  });

  it('AC2 safety: never narrows onto a shared memory prefix even on manual reconcile', async () => {
    reconcileCalls.length = 0;
    const bea = state.agents.get('bea')!;
    const savedPrefix = bea.memoryPrefix;
    bea.memoryPrefix = 'ada-mind';
    try {
      const readShared = await call('GET', '/api/v1/registry/agents/bea/identity', VIEWER);
      assert.equal(readShared.status, 200, readShared.text);
      assert.equal(readShared.body.expectedPolicyMatches, false);

      const rec = await call('POST', '/api/v1/registry/agents/bea/identity/reconcile', ADMIN, { narrow: true });
      assert.equal(rec.status, 200, rec.text);
      assert.deepEqual(reconcileCalls, [{ agentId: 'bea', memoryPrefix: 'ada-mind', narrow: false }]);
      assert.match(rec.body.detail ?? '', /ada-mind/);
    } finally {
      bea.memoryPrefix = savedPrefix;
    }
  });

  it('AC3: enforces 401/403 privileges, 404 unknown agent, 400 invalid body, 502 ARN-safe errors, and 501 unsupported', async () => {
    assert.equal((await call('GET', '/api/v1/registry/agents/ada/identity')).status, 401);
    assert.equal((await call('GET', '/api/v1/registry/agents/ada/identity', INGEST)).status, 403);
    assert.equal((await call('POST', '/api/v1/registry/agents/ada/identity/reconcile', VIEWER)).status, 403);
    assert.equal((await call('POST', '/api/v1/registry/agents/ada/identity/reconcile', OPERATOR)).status, 403);

    assert.equal((await call('GET', '/api/v1/registry/agents/missing-agent/identity', VIEWER)).status, 404);
    assert.equal((await call('POST', '/api/v1/registry/agents/missing-agent/identity/reconcile', ADMIN)).status, 404);
    assert.equal((await call('POST', '/api/v1/registry/agents/ada/identity/reconcile', ADMIN, { narrow: 'yes' })).status, 400);

    readShouldThrow = true;
    try {
      const errRead = await call('GET', '/api/v1/registry/agents/ada/identity', VIEWER);
      assert.equal(errRead.status, 502);
      assert.equal(errRead.body.error, 'identity_unavailable');
      assert.doesNotMatch(errRead.text, /arn:aws:/);
    } finally {
      readShouldThrow = false;
    }

    reconcileShouldThrow = true;
    try {
      const errRec = await call('POST', '/api/v1/registry/agents/ada/identity/reconcile', ADMIN);
      assert.equal(errRec.status, 502);
      assert.equal(errRec.body.error, 'identity_reconcile_failed');
      assert.doesNotMatch(errRec.text, /arn:aws:/);
    } finally {
      reconcileShouldThrow = false;
    }

    const prevProvider = state.deployProvider;
    state.deployProvider = {
      async buildImage(_id, src) {
        return `local/agent:${src.commit.slice(0, 12)}`;
      },
      async provisionIdentity(agentId) {
        return { identity: `local:${agentId}` };
      },
      async registerCompute() {},
    };
    try {
      const r501 = await call('GET', '/api/v1/registry/agents/ada/identity', VIEWER);
      assert.equal(r501.status, 501);
      assert.equal(r501.body.error, 'identity_unsupported');

      const p501 = await call('POST', '/api/v1/registry/agents/ada/identity/reconcile', ADMIN);
      assert.equal(p501.status, 501);
      assert.equal(p501.body.error, 'identity_unsupported');
    } finally {
      state.deployProvider = prevProvider;
    }
  });

  it('AC4 & AC5: MCP get_agent_identity (readOnly) and reconcile_agent_identity (tool-confirm) in agents toolset match OpenAPI/schema', async () => {
    const listed = await call('POST', '/mcp/x/agents', ADMIN, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(listed.status, 200, listed.text);
    const getTool = listed.body.result.tools.find((t: Json) => t.name === 'get_agent_identity');
    const recTool = listed.body.result.tools.find((t: Json) => t.name === 'reconcile_agent_identity');
    assert.ok(getTool, 'get_agent_identity exposed in agents toolset');
    assert.ok(recTool, 'reconcile_agent_identity exposed in agents toolset');
    assert.equal(getTool.annotations?.readOnlyHint, true);
    assert.equal(getTool.annotations?.destructiveHint, false);
    assert.equal(recTool.annotations?.readOnlyHint, false);
    assert.equal(recTool.annotations?.destructiveHint, true);

    const mcpRead = await call('POST', '/mcp', VIEWER, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'get_agent_identity', arguments: { id: 'ada' } },
    });
    assert.equal(mcpRead.status, 200, mcpRead.text);
    assert.equal(mcpRead.body.result.isError, undefined, mcpRead.text);
    assert.equal(mcpRead.body.result.structuredContent.exists, true);

    const mcpViewerRec = await call('POST', '/mcp', VIEWER, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'reconcile_agent_identity', arguments: { id: 'ada' } },
    });
    assert.equal(mcpViewerRec.status, 200);
    assert.equal(mcpViewerRec.body.result.isError, true);

    reconcileCalls.length = 0;
    const mcpAdminRec = await call('POST', '/mcp', ADMIN, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'reconcile_agent_identity', arguments: { id: 'ada', narrow: true } },
    });
    assert.equal(mcpAdminRec.status, 200, mcpAdminRec.text);
    assert.equal(mcpAdminRec.body.result.isError, undefined, mcpAdminRec.text);
    assert.equal(mcpAdminRec.body.result.structuredContent.outcome, 'updated');
    assert.deepEqual(reconcileCalls, [{ agentId: 'ada', memoryPrefix: 'ada-mind', narrow: true }]);
    const latestLedger = state.ledger.query({ agent: 'ada' }).filter((e) => e.action === 'AGENT_IDENTITY_RECONCILED').at(-1);
    assert.match(String(latestLedger?.via ?? ''), /^mcp:/);

    const openapi = await call('GET', '/api/v1/openapi.json', ADMIN);
    assert.equal(openapi.status, 200);
    assert.equal(openapi.body.paths['/api/v1/registry/agents/{id}/identity'].get.operationId, 'get_agent_identity');
    assert.equal(openapi.body.paths['/api/v1/registry/agents/{id}/identity/reconcile'].post.operationId, 'reconcile_agent_identity');
    assert.equal(openapi.body.paths['/api/v1/registry/agents/{id}/identity/reconcile'].post['x-mcp-exposure'], 'tool-confirm');

    const schema = await call('GET', '/api/v1/mcp/schema.json', ADMIN);
    assert.equal(schema.status, 200);
    const schemaGet = schema.body.tools.find((t: Json) => t.name === 'get_agent_identity');
    const schemaRec = schema.body.tools.find((t: Json) => t.name === 'reconcile_agent_identity');
    assert.equal(schemaGet?._meta?.toolset, 'agents');
    assert.equal(schemaGet?._meta?.exposure, 'tool');
    assert.equal(schemaRec?._meta?.toolset, 'agents');
    assert.equal(schemaRec?._meta?.exposure, 'tool-confirm');
  });
});
