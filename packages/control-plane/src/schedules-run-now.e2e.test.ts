// DESIGN_AUTHORITY.md GAP-326, TSK-415 (#588): POST /api/v1/schedules/:id/run and MCP run_schedule_now
// fire a schedule once through the timer path, ledger the actor and schedule id, and leave the next fire alone.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { createFactoryServer, type FactoryState } from './app.js';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { ScheduleStore, type ScheduledAction } from '@beercanlabs/factory-timekeeper';
import { FleetStateStore } from './fleet-state.js';
import { scheduleLedgerHash } from './schedules.js';

const OPERATOR = 'operator-run-now'; // secret-scan:allow (test fixture)
const VIEWER = 'viewer-run-now'; // secret-scan:allow (test fixture)
const PROMPT = 'Send Dale the overnight digest, including the unsent draft';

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

function boot() {
  const runtime = noopRuntime();
  const runTokens = new RunTokens('schedule-run-now-token-key-0123456789abcdef');
  const state = {
    agents: new Map([
      ['donna', {
        id: 'donna',
        name: 'Donna',
        role: 'assistant',
        state: 'SLEEPING',
        kind: 'team',
        category: 'user',
        isBuiltin: false,
        provider: 'local',
        artifact: '',
        requires: [],
        ungated: [],
        gated: [],
        triggers: [],
        memoryPrefix: 'donna',
        warmDownSeconds: 0,
        dir: '/tmp/donna',
        model: 'deterministic',
        requestedModels: [],
        approvedModels: [],
      }],
    ]),
    ledger: new MemoryLedger(),
    auth: bearerAuth([
      { name: 'operator', token: OPERATOR, roles: ['operator', 'viewer'] },
      { name: 'viewer', token: VIEWER, roles: ['viewer'] },
    ]),
    version: '0.1.0-test',
    providers: [],
    runtime,
    runs: new MemoryRunStore(),
    runTokens,
    callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
    policies: new PolicyStore(),
    spend: new SpendTracker(),
    approvals: new ApprovalStore(),
    schedules: new ScheduleStore(),
    fleetState: new FleetStateStore(),
    idleMs: 0,
    idleTimers: new Map(),
    secretValues: new Set<string>(),
  } as unknown as FactoryState;
  state.fleetState!.set({ status: 'running', coder_app_ready: false, reason: null });
  const server = createFactoryServer(state);
  return { state, runtime, runTokens, server };
}

function seed(state: FactoryState, extra: Partial<ScheduledAction> = {}): ScheduledAction {
  const schedule: ScheduledAction = {
    id: 'sched-digest',
    agentId: 'donna',
    name: 'Overnight digest',
    cron: '* * * * *',
    timezone: 'America/Los_Angeles',
    prompt: PROMPT,
    enabled: true,
    createdAt: '2026-11-01T00:00:00.000Z',
    lastRunAt: '2026-11-01T07:00:00.000Z',
    lastRunMinute: '1999-1-1 0:0',
    ...extra,
  };
  state.schedules!.save(schedule);
  return schedule;
}

function rows(state: FactoryState, action: string) {
  return state.ledger.query().filter((e) => e.action === action);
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

describe('GAP-326 run a schedule now', { concurrency: false }, () => {
  it('AC1: fires once, ledgers the actor and schedule id, and leaves the next timer fire unchanged', async () => {
    const { state, runtime, server } = boot();
    const port = await listen(server);
    try {
      const schedule = seed(state);
      const before = structuredClone(state.schedules!.get(schedule.id));
      const res = await call(port, `/api/v1/schedules/${schedule.id}/run`, 'POST', OPERATOR);
      assert.equal(res.status, 202);
      assert.equal(typeof res.body.runId, 'string');
      assert.deepEqual(Object.keys(res.body), ['runId']);

      const run = state.runs.get(res.body.runId);
      assert.ok(run);
      assert.equal(run.agentId, 'donna');
      assert.equal(run.trigger, 'schedule');
      const input = run.input as { scheduleId?: string; source?: string; content?: string };
      assert.equal(input.scheduleId, schedule.id);
      assert.equal(input.source, 'schedule');
      assert.equal(input.content, PROMPT);
      assert.equal(runtime.started.length, 1);
      assert.equal(runtime.started[0].agentId, 'donna');

      const ledger = rows(state, 'SCHEDULE_RUN_NOW');
      assert.equal(ledger.length, 1);
      assert.equal(ledger[0].actor, 'token:operator');
      assert.equal(ledger[0].agentId, 'donna');
      assert.equal(ledger[0].payloadSha256, scheduleLedgerHash(schedule));
      assert.ok(!JSON.stringify(ledger[0]).includes(PROMPT), 'the prompt text must never reach the ledger');

      assert.deepEqual(state.schedules!.get(schedule.id), before);
      const due = state.schedules!.checkDue(new Date());
      assert.equal(due.length, 1);
      assert.equal(due[0].id, schedule.id);
    } finally {
      await close(server);
    }
  });

  it('AC2: a paused fleet returns 409 and creates no run', async () => {
    const { state, runtime, server } = boot();
    const port = await listen(server);
    try {
      const schedule = seed(state);
      state.fleetState!.set({ ...state.fleetState!.get(), status: 'paused', reason: 'holiday' });
      const res = await call(port, `/api/v1/schedules/${schedule.id}/run`, 'POST', OPERATOR);
      assert.equal(res.status, 409);
      assert.equal(res.body.error, 'fleet_paused');
      assert.equal(res.body.reason, 'fleet_paused');
      assert.equal(state.runs.list({ agentId: 'donna' }).length, 0);
      assert.equal(runtime.started.length, 0);
      assert.equal(rows(state, 'SCHEDULE_RUN_NOW').length, 0);
      assert.equal(state.schedules!.get(schedule.id)?.lastRunMinute, '1999-1-1 0:0');
    } finally {
      await close(server);
    }
  });

  it('AC2: a paused agent returns 409 and creates no run', async () => {
    const { state, runtime, server } = boot();
    const port = await listen(server);
    try {
      const schedule = seed(state);
      state.agents.get('donna')!.state = 'PAUSED';
      const res = await call(port, `/api/v1/schedules/${schedule.id}/run`, 'POST', OPERATOR);
      assert.equal(res.status, 409);
      assert.equal(res.body.error, 'agent_paused');
      assert.equal(res.body.reason, 'agent_paused');
      assert.equal(state.runs.list({ agentId: 'donna' }).length, 0);
      assert.equal(runtime.started.length, 0);
      assert.equal(rows(state, 'SCHEDULE_RUN_NOW').length, 0);
    } finally {
      await close(server);
    }
  });

  it('AC2: an exhausted budget returns 409 and creates no run', async () => {
    const { state, runtime, server } = boot();
    const port = await listen(server);
    try {
      const schedule = seed(state);
      state.policies.set('donna', { routes: [], budgetUsd: { perDay: 1, perMonth: 100 } });
      state.spend.add('donna', 'prior-run', 5, new Date().toISOString());
      const res = await call(port, `/api/v1/schedules/${schedule.id}/run`, 'POST', OPERATOR);
      assert.equal(res.status, 409);
      assert.equal(res.body.error, 'budget_exceeded');
      assert.equal(res.body.reason, 'perDay');
      assert.equal(res.body.window, 'perDay');
      assert.equal(state.runs.list({ agentId: 'donna' }).length, 0);
      assert.equal(runtime.started.length, 0);
      assert.equal(rows(state, 'SCHEDULE_RUN_NOW').length, 0);
    } finally {
      await close(server);
    }
  });

  it('AC3: an unknown schedule is 404 and a caller without update rights is 403', async () => {
    const { state, server } = boot();
    const port = await listen(server);
    try {
      const schedule = seed(state, { requestedBy: { kind: 'principal', actor: 'user:someone-else' } });
      const missing = await call(port, '/api/v1/schedules/sched-missing/run', 'POST', OPERATOR);
      assert.equal(missing.status, 404);
      assert.equal(missing.body.error, 'not_found');

      const viewer = await call(port, `/api/v1/schedules/${schedule.id}/run`, 'POST', VIEWER);
      assert.equal(viewer.status, 403);
      assert.equal(viewer.body.error, 'forbidden');

      const other = await call(port, `/api/v1/schedules/${schedule.id}/run`, 'POST', OPERATOR);
      assert.equal(other.status, 403);
      assert.equal(other.body.error, 'forbidden');
      assert.match(other.body.reason, /cannot modify a schedule created by another requester/);

      const anon = await call(port, `/api/v1/schedules/${schedule.id}/run`, 'POST');
      assert.equal(anon.status, 401);
      assert.equal(state.runs.list({ agentId: 'donna' }).length, 0);
      assert.equal(rows(state, 'SCHEDULE_RUN_NOW').length, 0);
    } finally {
      await close(server);
    }
  });

  it('AC3: a run token for another agent gets the same 404 as a missing schedule', async () => {
    const { state, runTokens, server } = boot();
    const port = await listen(server);
    try {
      state.agents.set('finley', { ...state.agents.get('donna')!, id: 'finley', name: 'Finley' });
      const schedule = seed(state);
      const run = state.runs.create({ agentId: 'finley', state: 'WORKING', actor: 'test', trigger: 'test' });
      const token = await runTokens.mint({ runId: run.runId, agentId: 'finley' });
      const foreign = await call(port, `/api/v1/schedules/${schedule.id}/run`, 'POST', token);
      const missing = await call(port, '/api/v1/schedules/sched-missing/run', 'POST', token);
      assert.equal(foreign.status, 404);
      assert.deepEqual(foreign.body, missing.body);
      assert.equal(state.schedules!.get(schedule.id)?.prompt, PROMPT);
    } finally {
      await close(server);
    }
  });

  it('AC4: MCP run_schedule_now in the schedules toolset behaves like REST', async () => {
    const { state, server } = boot();
    const port = await listen(server);
    try {
      const schedule = seed(state);
      const list = await call(port, '/mcp/x/schedules', 'POST', OPERATOR, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      assert.equal(list.status, 200);
      const tool = list.body.result.tools.find((t: { name: string }) => t.name === 'run_schedule_now');
      assert.ok(tool, 'schedules toolset lists run_schedule_now');
      assert.equal(tool.annotations.readOnlyHint, false);
      assert.equal(tool.annotations.destructiveHint, true);
      assert.deepEqual(tool.inputSchema.required, ['id']);

      const called = await call(port, '/mcp/x/schedules', 'POST', OPERATOR, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'run_schedule_now', arguments: { id: schedule.id } },
      });
      assert.equal(called.status, 200);
      assert.equal(called.body.result.isError, undefined);
      assert.equal(typeof called.body.result.structuredContent.runId, 'string');
      assert.equal(state.runs.get(called.body.result.structuredContent.runId)?.trigger, 'schedule');
      assert.equal(rows(state, 'SCHEDULE_RUN_NOW').length, 1);

      const denied = await call(port, '/mcp/x/schedules', 'POST', VIEWER, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'run_schedule_now', arguments: { id: schedule.id } },
      });
      assert.equal(denied.body.result.isError, true);
      assert.equal(denied.body.result.structuredContent.error, 'forbidden');

      const missing = await call(port, '/mcp/x/schedules', 'POST', OPERATOR, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'run_schedule_now', arguments: { id: 'sched-missing' } },
      });
      assert.equal(missing.body.result.isError, true);
      assert.equal(missing.body.result.structuredContent.error, 'not_found');
    } finally {
      await close(server);
    }
  });

  it('AC5: generated OpenAPI and MCP schema list the operation with no hand edits', async () => {
    const { server } = boot();
    const port = await listen(server);
    try {
      const openapi = await call(port, '/api/v1/openapi.json', 'GET', OPERATOR);
      assert.equal(openapi.status, 200);
      const post = openapi.body.paths['/api/v1/schedules/{id}/run'].post;
      assert.equal(post.operationId, 'run_schedule_now');
      assert.equal(post['x-mcp-tool-name'], 'run_schedule_now');
      assert.equal(post['x-mcp-toolset'], 'schedules');
      assert.equal(post['x-mcp-exposure'], 'tool-confirm');
      assert.equal(post['x-bouncer-privilege'], 'schedules.write');
      assert.equal(post.responses['202'].content['application/json'].schema.properties.runId.type, 'string');
      assert.ok(post.responses['409']);

      const schema = await call(port, '/api/v1/mcp/schema.json', 'GET', OPERATOR);
      assert.equal(schema.status, 200);
      const tool = schema.body.tools.find((t: { name: string }) => t.name === 'run_schedule_now');
      assert.ok(tool);
      assert.equal(tool._meta.operationId, 'run_schedule_now');
      assert.equal(tool._meta.toolset, 'schedules');
      assert.equal(tool._meta.exposure, 'tool-confirm');
      assert.equal(tool._meta.privilege, 'schedules.write');
      assert.equal(tool.annotations.destructiveHint, true);
    } finally {
      await close(server);
    }
  });
});
