// KPF F3 (#604; DESIGN_AUTHORITY.md §6.8 L3/L4, §6.11 K5.7, §6.3.2 S1, §6.17 CL6/CL11):
// Inspect image build status and logs for an agent deploy over REST and MCP.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { FileConfigBackend, VersionedConfigStore } from '@beercanlabs/factory-registrar';
import {
  AdmissionRefusedError,
  BuildStatusUnavailableError,
  MemoryRunStore,
  imageTagFor,
  noopRuntime,
  type BuildDetail,
  type DeployProvider,
} from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from './app.js';

const ADMIN = 'admin-builds-e2e';
const VIEWER = 'viewer-builds-e2e';
const INGEST = 'ingest-builds-e2e';
const SECRET = 'bound-secret-77';
const RUN_TOKEN = 'run-token-77';
const SHA = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

describe('agent image build status and logs (KPF F3, #604)', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let state: FactoryState;
  let port = 0;
  let seq = 0;
  let failBuildRead: Error | undefined;
  let refuseBuild = false;
  const liveDetails = new Map<string, BuildDetail>();
  const readCalls: Array<{ agentId: string; buildId: string; limit?: number }> = [];

  const provider: DeployProvider = {
    async buildImage(agentId, source, skills, opts) {
      seq++;
      const buildId = `factory-agent-builder:build-${seq}`;
      const startedAt = new Date(1_700_000_000_000 + seq * 1000).toISOString();
      opts?.onBuild?.({ buildId, startedAt, status: 'IN_PROGRESS', phase: 'BUILD' });
      const endedAt = new Date(1_700_000_000_000 + seq * 1000 + 500).toISOString();
      if (refuseBuild) {
        opts?.onBuild?.({ buildId, startedAt, endedAt, status: 'FAILED', phase: 'PRE_BUILD' });
        liveDetails.set(buildId, {
          buildId,
          status: 'FAILED',
          phase: 'PRE_BUILD',
          startedAt,
          endedAt,
          lines: [{ ts: endedAt, message: 'test failed' }],
        });
        throw new AdmissionRefusedError('tests_failed', 'tests failed', 'PRE_BUILD');
      }
      opts?.onBuild?.({ buildId, startedAt, endedAt, status: 'SUCCEEDED', phase: 'COMPLETED' });
      liveDetails.set(buildId, {
        buildId,
        status: 'SUCCEEDED',
        phase: 'COMPLETED',
        startedAt,
        endedAt,
        lines: [{ ts: endedAt, message: `built ${agentId}@${source.commit}` }],
      });
      return `111111111111.dkr.ecr.us-east-1.amazonaws.com/agents:${imageTagFor(agentId, source.commit, skills ?? [])}`;
    },
    async buildSkillsImage(agentId, base, skills, opts) {
      seq++;
      const buildId = `factory-skills-builder:build-${seq}`;
      const startedAt = new Date(1_700_000_000_000 + seq * 1000).toISOString();
      const endedAt = new Date(1_700_000_000_000 + seq * 1000 + 500).toISOString();
      opts?.onBuild?.({ buildId, startedAt, endedAt, status: 'SUCCEEDED', phase: 'COMPLETED' });
      return `111111111111.dkr.ecr.us-east-1.amazonaws.com/agents:${imageTagFor(agentId, base.commit, skills)}`;
    },
    async provisionIdentity() {
      return { identity: 'task-role', executionIdentity: 'exec-role' };
    },
    async registerCompute() {},
    async readBuild(agentId, buildId, opts) {
      readCalls.push({ agentId, buildId, limit: opts?.limit });
      if (failBuildRead) throw failBuildRead;
      return liveDetails.get(buildId) ?? { buildId, status: 'IN_PROGRESS', lines: [] };
    },
  };

  const call = async (method: string, path: string, token?: string, body?: unknown): Promise<{ status: number; text: string; body: Json }> => {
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

  async function settleAgent(id: string) {
    for (let i = 0; i < 200; i++) {
      const a = state.agents.get(id);
      if (a && a.state !== 'DEPLOYING') return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`${id} did not settle`);
  }

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-agent-builds-'));
    const ledger = new MemoryLedger();
    state = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger,
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'viewer', token: VIEWER, roles: ['viewer'] },
        { name: 'ingest', token: INGEST, roles: ['ingest'] },
      ]),
      version: '0.1.0-test',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      deployProvider: provider,
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('agent-builds-e2e-run-token-key-0123456789'),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      resolveCommit: async () => SHA,
      secretValues: new Set([SECRET, RUN_TOKEN]),
      idleMs: 0,
      defaultModel: 'test-model',
      idleTimers: new Map(),
    } as unknown as FactoryState;
    state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;

    for (const id of ['ada', 'bea']) {
      const reg = await call('POST', '/api/v1/registry/agents', ADMIN, {
        repo: `https://github.com/beercanlabs/SM-${id}`,
        commit: SHA,
        cartridge: { id, name: id, memory: { archetype: 'personal-assistant' } },
      });
      assert.equal(reg.status, 201, reg.text);
      assert.equal((await call('PUT', `/api/v1/agents/${id}/policy`, ADMIN, { routes: ['anthropic'] })).status, 200);
    }
  });

  after(async () => {
    cp.closeAllConnections?.();
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('AC1 & AC2: records builds on deploy (capped at 10) and lists them newest first for viewer', async () => {
    for (let i = 0; i < 12; i++) {
      const commit = i % 2 === 0 ? SHA : SHA2;
      const dep = await call('POST', '/api/v1/registry/agents/ada/deploy', ADMIN, { commit });
      assert.equal(dep.status, 202, dep.text);
      await settleAgent('ada');
    }

    const list = await call('GET', '/api/v1/registry/agents/ada/builds', VIEWER);
    assert.equal(list.status, 200, list.text);
    assert.equal(list.body.agentId, 'ada');
    assert.equal(list.body.builds.length, 10, 'keeps only the last 10 builds');
    assert.equal(list.body.builds[0].buildId, 'factory-agent-builder:build-12');
    assert.equal(list.body.builds[9].buildId, 'factory-agent-builder:build-3');
    assert.equal(list.body.builds[0].status, 'SUCCEEDED');
    assert.equal(list.body.builds[0].phase, 'COMPLETED');
    assert.ok(list.body.builds[0].startedAt && list.body.builds[0].endedAt);

    // Failed admission build is also recorded on the agent.
    refuseBuild = true;
    const failedDep = await call('POST', '/api/v1/registry/agents/bea/deploy', ADMIN, { commit: SHA });
    assert.equal(failedDep.status, 202, failedDep.text);
    await settleAgent('bea');
    refuseBuild = false;

    const beaList = await call('GET', '/api/v1/registry/agents/bea/builds', VIEWER);
    assert.equal(beaList.status, 200);
    assert.equal(beaList.body.builds.length, 1);
    assert.equal(beaList.body.builds[0].status, 'FAILED');
    assert.equal(beaList.body.builds[0].phase, 'PRE_BUILD');
  });

  it('AC3: GET .../builds/:buildId returns live status and last 200 redacted log lines, or 501 when unsupported', async () => {
    const buildId = 'factory-agent-builder:build-12';
    const apiKeyLike = `sk-${'a'.repeat(24)}`;
    const manyLines = Array.from({ length: 250 }, (_, idx) => ({
      ts: new Date(1_700_001_000_000 + idx * 1000).toISOString(),
      message: idx === 249 ? `push failed ${SECRET} token=${RUN_TOKEN} ${apiKeyLike}` : `step ${idx + 1}`,
    }));
    liveDetails.set(buildId, {
      buildId,
      status: 'IN_PROGRESS',
      phase: 'POST_BUILD',
      startedAt: '2026-12-01T10:00:00.000Z',
      lines: manyLines,
    });

    readCalls.length = 0;
    const res = await call('GET', `/api/v1/registry/agents/ada/builds/${encodeURIComponent(buildId)}`, VIEWER);
    assert.equal(res.status, 200, res.text);
    assert.equal(readCalls[0].limit, 200);
    assert.equal(res.body.buildId, buildId);
    assert.equal(res.body.status, 'IN_PROGRESS');
    assert.equal(res.body.phase, 'POST_BUILD');
    assert.equal(res.body.lines.length, 200);
    assert.equal(res.body.lines[0].message, 'step 51');
    assert.equal(res.body.lines[199].message, 'push failed [REDACTED] token=[REDACTED] [REDACTED]');
    assert.equal(res.text.includes(SECRET), false);
    assert.equal(res.text.includes(RUN_TOKEN), false);
    assert.equal(res.text.includes(apiKeyLike), false);

    // ?limit=5 tails the last 5 lines
    const tailed = await call('GET', `/api/v1/registry/agents/ada/builds/${encodeURIComponent(buildId)}?limit=5`, VIEWER);
    assert.equal(tailed.status, 200);
    assert.equal(readCalls[1].limit, 5);
    assert.equal(tailed.body.lines.length, 5);
    assert.equal(tailed.body.lines[0].message, 'step 246');

    // 501 when provider lacks readBuild
    const saved = state.deployProvider;
    state.deployProvider = { ...provider, readBuild: undefined };
    const unsupported = await call('GET', `/api/v1/registry/agents/ada/builds/${encodeURIComponent(buildId)}`, VIEWER);
    assert.equal(unsupported.status, 501);
    assert.deepEqual(unsupported.body, { error: 'builds_unsupported' });
    state.deployProvider = saved;

    // 502 without leaking ARNs when provider fails
    failBuildRead = new BuildStatusUnavailableError();
    assert.equal((await call('GET', `/api/v1/registry/agents/ada/builds/${encodeURIComponent(buildId)}`, VIEWER)).status, 502);
    failBuildRead = new Error('AccessDenied on arn:aws:codebuild:us-east-1:123456789012:project/x');
    const leaked = await call('GET', `/api/v1/registry/agents/ada/builds/${encodeURIComponent(buildId)}`, VIEWER);
    assert.equal(leaked.status, 502);
    assert.equal(leaked.text.includes('arn:'), false);
    failBuildRead = undefined;
  });

  it('AC4: returns 404 for unknown agent or buildId not belonging to that agent, and 401/403 without privilege', async () => {
    assert.equal((await call('GET', '/api/v1/registry/agents/ada/builds')).status, 401);
    assert.equal((await call('GET', '/api/v1/registry/agents/ada/builds', INGEST)).status, 403);
    assert.equal((await call('GET', '/api/v1/registry/agents/ada/builds/factory-agent-builder:build-12', INGEST)).status, 403);
    assert.equal((await call('GET', '/api/v1/registry/agents/nope/builds', VIEWER)).status, 404);
    assert.equal((await call('GET', '/api/v1/registry/agents/ada/builds/does-not-exist', VIEWER)).status, 404);
    // Build belonging to bea is 404 on ada!
    const beaBuilds = (await call('GET', '/api/v1/registry/agents/bea/builds', VIEWER)).body.builds;
    assert.equal((await call('GET', `/api/v1/registry/agents/ada/builds/${encodeURIComponent(beaBuilds[0].buildId)}`, VIEWER)).status, 404);
  });

  it('AC5 & AC7: MCP list_agent_builds and get_agent_build are read-only in agents toolset and match REST/OpenAPI', async () => {
    const listed = await call('POST', '/mcp/x/agents', VIEWER, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(listed.status, 200, listed.text);
    const listTool = listed.body.result.tools.find((t: Json) => t.name === 'list_agent_builds');
    const getTool = listed.body.result.tools.find((t: Json) => t.name === 'get_agent_build');
    assert.ok(listTool && getTool, 'both MCP tools listed in agents toolset');
    assert.equal(listTool.annotations.readOnlyHint, true);
    assert.equal(getTool.annotations.readOnlyHint, true);

    const mcpList = await call('POST', '/mcp/x/agents', VIEWER, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'list_agent_builds', arguments: { id: 'ada' } },
    });
    assert.equal(mcpList.status, 200);
    assert.ok(!mcpList.body.result.isError, mcpList.text);
    const restList = await call('GET', '/api/v1/registry/agents/ada/builds', VIEWER);
    assert.deepEqual(mcpList.body.result.structuredContent, restList.body);

    const buildId = restList.body.builds[0].buildId;
    const mcpGet = await call('POST', '/mcp/x/agents', VIEWER, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'get_agent_build', arguments: { id: 'ada', buildId } },
    });
    assert.equal(mcpGet.status, 200);
    assert.ok(!mcpGet.body.result.isError, mcpGet.text);
    const restGet = await call('GET', `/api/v1/registry/agents/ada/builds/${encodeURIComponent(buildId)}`, VIEWER);
    assert.deepEqual(mcpGet.body.result.structuredContent, restGet.body);

    const openapi = await call('GET', '/api/v1/openapi.json', VIEWER);
    assert.equal(openapi.body.paths['/api/v1/registry/agents/{id}/builds'].get.operationId, 'list_agent_builds');
    assert.equal(openapi.body.paths['/api/v1/registry/agents/{id}/builds/{buildId}'].get.operationId, 'get_agent_build');
    const schema = await call('GET', '/api/v1/mcp/schema.json', VIEWER);
    for (const name of ['list_agent_builds', 'get_agent_build']) {
      const t = schema.body.tools.find((x: Json) => x.name === name);
      assert.equal(t._meta.toolset, 'agents');
      assert.equal(t.annotations.readOnlyHint, true);
    }
  });
});
