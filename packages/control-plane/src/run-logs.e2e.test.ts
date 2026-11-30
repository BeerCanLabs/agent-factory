// GAP-320 / TSK-409 (#587): an operator reads one run's container logs over REST and MCP.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { MemoryRunStore, RunLogsUnavailableError, noopRuntime, type DeployProvider, type RunLogPage } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from './app.js';

const VIEWER = 'viewer-run-logs-e2e';
const INGEST = 'ingest-run-logs-e2e';
const SECRET = 'super-secret-value-bound-to-the-run';
const RUN_TOKEN = 'factory-run-token-abcdefghijklmnopqrstuvwxyz012345'; // secret-scan:allow fixture, not a credential

type Read = { agentId: string; taskHandle: string; limit: number; cursor?: string };

describe('run container logs (GAP-320)', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  let state: FactoryState;
  const reads: Read[] = [];
  let page: RunLogPage = { lines: [] };
  let fail: Error | undefined;

  const provider = {
    async buildImage() { return 'img'; },
    async provisionIdentity() { return { identity: 'task-role' }; },
    async registerCompute() {},
    async readRunLogs(agentId: string, taskHandle: string, opts: { cursor?: string; limit: number }) {
      reads.push({ agentId, taskHandle, limit: opts.limit, cursor: opts.cursor });
      if (fail) throw fail;
      return page;
    },
  } as DeployProvider;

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
    state = {
      agents: new Map(),
      ledger: new MemoryLedger(),
      auth: bearerAuth([
        { name: 'viewer', token: VIEWER, roles: ['viewer'] },
        { name: 'ingest', token: INGEST, roles: ['ingest'] },
      ]),
      version: '0.1.0-test',
      providers: [],
      runtime: noopRuntime(),
      deployProvider: provider,
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('run-logs-e2e-run-token-key-0123456789abcdef'),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      approvals: new ApprovalStore(),
      idleMs: 0,
      idleTimers: new Map(),
      secretValues: new Set<string>([SECRET, RUN_TOKEN]),
    } as unknown as FactoryState;
    cp = createFactoryServer(state);
    await new Promise<void>((resolve) => cp.listen(0, '127.0.0.1', () => resolve()));
    const addr = cp.address();
    if (!addr || typeof addr === 'string') throw new Error('no port');
    port = addr.port;
  });

  after(async () => {
    cp.closeAllConnections?.();
    await new Promise<void>((resolve) => cp.close(() => resolve()));
  });

  it('returns a run\'s lines in time order, with limit default 200, cap 1000, and a cursor', async () => {
    const run = state.runs.create({ agentId: 'echo', state: 'WORKING', actor: 't', trigger: 'test', taskHandle: 'arn:aws:ecs:us-east-1:1:task/factory/abc' });
    page = {
      lines: [
        { ts: '2026-11-30T00:00:02.000Z', message: 'later' },
        { ts: '2026-11-30T00:00:01.000Z', message: 'earlier' },
      ],
      nextCursor: 'page-2',
    };
    reads.length = 0;
    const res = await call('GET', `/api/v1/runs/${run.runId}/logs`, VIEWER);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.lines, [
      { ts: '2026-11-30T00:00:01.000Z', message: 'earlier' },
      { ts: '2026-11-30T00:00:02.000Z', message: 'later' },
    ]);
    assert.equal(res.body.nextCursor, 'page-2');
    assert.equal(reads[0].agentId, 'echo');
    assert.equal(reads[0].taskHandle, run.taskHandle);
    assert.equal(reads[0].limit, 200);

    await call('GET', `/api/v1/runs/${run.runId}/logs?limit=5000&cursor=page-2`, VIEWER);
    assert.equal(reads[1].limit, 1000);
    assert.equal(reads[1].cursor, 'page-2');
    await call('GET', `/api/v1/runs/${run.runId}/logs?limit=10`, VIEWER);
    assert.equal(reads[2].limit, 10);
  });

  it('redacts a secret bound to the run and a run token', async () => {
    const run = state.runs.create({ agentId: 'echo', state: 'DONE', actor: 't', trigger: 'test', taskHandle: 'task-1' });
    page = { lines: [{ ts: '2026-11-30T00:00:03.000Z', message: `leaked ${SECRET} and ${RUN_TOKEN}` }] };
    const res = await call('GET', `/api/v1/runs/${run.runId}/logs?limit=1`, VIEWER);
    assert.equal(res.status, 200);
    assert.equal(res.body.lines[0].message, 'leaked [REDACTED] and [REDACTED]');
    assert.equal(res.text.includes(SECRET), false);
    assert.equal(res.text.includes(RUN_TOKEN), false);
  });

  it('refuses a caller without runs.read, and answers not_found, no_logs, unsupported, and unavailable', async () => {
    const started = state.runs.create({ agentId: 'echo', state: 'WORKING', actor: 't', trigger: 'test', taskHandle: 'task-2' });
    const idle = state.runs.create({ agentId: 'echo', state: 'QUEUED', actor: 't', trigger: 'test' });
    assert.equal((await call('GET', `/api/v1/runs/${started.runId}/logs`)).status, 401);
    assert.equal((await call('GET', `/api/v1/runs/${started.runId}/logs`, INGEST)).status, 403);
    assert.deepEqual((await call('GET', '/api/v1/runs/missing/logs', VIEWER)).body, { error: 'not_found' });
    assert.equal((await call('GET', '/api/v1/runs/missing/logs', VIEWER)).status, 404);
    assert.deepEqual((await call('GET', `/api/v1/runs/${idle.runId}/logs`, VIEWER)).body, { error: 'no_logs' });

    const saved = state.deployProvider;
    state.deployProvider = { ...provider, readRunLogs: undefined } as DeployProvider;
    assert.deepEqual((await call('GET', `/api/v1/runs/${started.runId}/logs`, VIEWER)).body, { error: 'logs_unsupported' });
    assert.equal((await call('GET', `/api/v1/runs/${started.runId}/logs`, VIEWER)).status, 501);
    state.deployProvider = saved;

    fail = new RunLogsUnavailableError();
    const denied = await call('GET', `/api/v1/runs/${started.runId}/logs`, VIEWER);
    assert.equal(denied.status, 502);
    assert.deepEqual(denied.body, { error: 'logs_unavailable' });
    fail = new Error('User arn:aws:iam::123456789012:role/factory-control-plane is not authorized on arn:aws:logs:us-east-1:123456789012:log-group:/ecs/factory');
    const leaked = await call('GET', `/api/v1/runs/${started.runId}/logs`, VIEWER);
    assert.equal(leaked.status, 502);
    assert.equal(leaked.text.includes('arn:'), false);
    assert.deepEqual(leaked.body, { error: 'logs_unavailable' });
    fail = undefined;
  });

  it('MCP get_run_logs is in the runs toolset, read-only, and returns the REST payload', async () => {
    const run = state.runs.create({ agentId: 'echo', state: 'WORKING', actor: 't', trigger: 'test', taskHandle: 'task-3' });
    page = { lines: [{ ts: '2026-11-30T00:00:04.000Z', message: `boot ${SECRET}` }] };
    const listed = await call('POST', '/mcp/x/runs', VIEWER, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(listed.status, 200);
    const tool = listed.body.result.tools.find((t: { name: string }) => t.name === 'get_run_logs');
    assert.ok(tool, 'get_run_logs is listed on the runs toolset');
    assert.equal(tool.annotations.readOnlyHint, true);

    const called = await call('POST', '/mcp/x/runs', VIEWER, {
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_run_logs', arguments: { id: run.runId, limit: 5 } },
    });
    assert.equal(called.status, 200);
    assert.equal(called.body.result.isError, undefined);
    const rest = await call('GET', `/api/v1/runs/${run.runId}/logs?limit=5`, VIEWER);
    assert.deepEqual(called.body.result.structuredContent, rest.body);
    assert.equal(called.text.includes(SECRET), false);

    const openapi = await call('GET', '/api/v1/openapi.json', VIEWER);
    const get = openapi.body.paths['/api/v1/runs/{id}/logs'].get;
    assert.equal(get.operationId, 'get_run_logs');
    assert.equal(get['x-mcp-tool-name'], 'get_run_logs');
    assert.equal(get['x-mcp-toolset'], 'runs');
    assert.equal(get['x-bouncer-privilege'], 'runs.read');
    const schema = await call('GET', '/api/v1/mcp/schema.json', VIEWER);
    const catalogued = schema.body.tools.find((t: { name: string }) => t.name === 'get_run_logs');
    assert.equal(catalogued.annotations.readOnlyHint, true);
    assert.equal(catalogued._meta.toolset, 'runs');
  });
});
