// #776 (AM2, §6.6): a schedule has a delivery surface (Discord, Buzz or the requester's preferred DM) that an agent's
// run, or an operator, can rebind in place without losing the schedule's id, created time or history.
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { createFactoryServer, type FactoryState } from './app.js';
import { type AgentRecord } from '@beercanlabs/factory-registrar';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { ScheduleStore, scheduleSurfaceOf, type ScheduledAction } from '@beercanlabs/factory-timekeeper';

const KEY = 'schedules-surface-e2e-run-token-key-0123456789abcdef';
const OPERATOR = 'operator-schedules-surface-e2e'; // secret-scan:allow (test fixture)
const VIEWER = 'viewer-schedules-surface-e2e'; // secret-scan:allow (test fixture)
const PROMPT = 'Send Dale the daily finance report with the overnight spend';

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('no port');
  return a.port;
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

function agent(id: string): AgentRecord {
  return {
    id,
    name: id,
    role: 'test agent',
    state: 'SLEEPING',
    provider: 'cloud',
    artifact: 'test:latest',
    requires: [],
    ungated: [],
    gated: [],
    triggers: [{ type: 'http', path: '/wake' }],
    dir: `/app/agents/${id}`,
  };
}


const ROOM = 'ops-room';
const SNOWFLAKE = '1490373419240521769';

describe('#776 schedule delivery surface', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  let state: FactoryState;
  const runTokens = new RunTokens(KEY);

  const liveRun = async (agentId: string) => {
    const run = state.runs.create({ agentId, state: 'WORKING', actor: 'test', trigger: 'test' });
    return { run, token: await runTokens.mint({ runId: run.runId, agentId }) };
  };
  const create = async (token: string, extra: Record<string, unknown> = {}) =>
    call(port, '/api/v1/schedules', 'POST', token, { name: 'Daily report', cron: '0 6 * * *', prompt: PROMPT, ...extra });
  const rows = (action: string) => state.ledger.query().filter((e) => (e as { action?: string }).action === action) as Array<Record<string, unknown>>;
  before(async () => {
    state = {
      agents: new Map(['finley', 'donna'].map((id) => [id, agent(id)])),
      ledger: new MemoryLedger(),
      auth: bearerAuth([
        { name: 'operator', token: OPERATOR, roles: ['operator', 'viewer'] },
        { name: 'viewer', token: VIEWER, roles: ['viewer'] },
      ]),
      version: '0.1.0-test',
      providers: [],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens,
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      approvals: new ApprovalStore(),
      schedules: new ScheduleStore(),
      idleMs: 0,
      idleTimers: new Map(),
      secretValues: new Set<string>(),
    } as unknown as FactoryState;
    cp = createFactoryServer(state);
    port = await listen(cp);
  });

  beforeEach(() => {
    state.schedules = new ScheduleStore();
    state.ledger = new MemoryLedger();
  });

  after(async () => {
    cp.closeAllConnections?.();
    await new Promise<void>((r) => cp.close(() => r()));
  });

  it('AC1: a legacy channelId-only schedule reads as Discord with no migration; neither reads as preferred', () => {
    assert.deepEqual(scheduleSurfaceOf({ channelId: SNOWFLAKE }), { channel: 'discord', channelId: SNOWFLAKE });
    assert.deepEqual(scheduleSurfaceOf({}), { channel: 'preferred' });
  });

  it('AC1/AC6: listing shows each schedule\'s surface, including a legacy one saved without it', async () => {
    const { token } = await liveRun('finley');
    state.schedules!.save({ id: 'legacy', agentId: 'finley', name: 'old', cron: '0 6 * * *', prompt: 'p', enabled: true, createdAt: new Date().toISOString(), channelId: SNOWFLAKE });
    await create(token, { surface: { channel: 'buzz', channelId: ROOM } });
    const list = (await call(port, '/api/v1/schedules', 'GET', token)).body.schedules as Array<{ id: string; surface: unknown }>;
    assert.deepEqual(list.find((s) => s.id === 'legacy')!.surface, { channel: 'discord', channelId: SNOWFLAKE });
    assert.ok(list.some((s) => JSON.stringify(s.surface) === JSON.stringify({ channel: 'buzz', channelId: ROOM })));
    assert.equal((state.schedules!.get('legacy') as ScheduledAction).surface, undefined, 'reading does not rewrite the store');
  });

  it('AC2: create with a surface validates and stores it', async () => {
    const { token } = await liveRun('finley');
    const buzz = await create(token, { surface: { channel: 'buzz', channelId: ROOM, threadId: 'thread-1' } });
    assert.equal(buzz.status, 200);
    assert.deepEqual(buzz.body.schedule.surface, { channel: 'buzz', channelId: ROOM, threadId: 'thread-1' });
    assert.equal(buzz.body.schedule.channelId, undefined);
    const discord = await create(token, { surface: { channel: 'discord', channelId: SNOWFLAKE } });
    assert.deepEqual(discord.body.schedule.surface, { channel: 'discord', channelId: SNOWFLAKE });
    assert.equal(discord.body.schedule.channelId, SNOWFLAKE);
    for (const bad of [
      'buzz', [], { channel: 'slack', channelId: 'x' }, { channel: 'discord', channelId: 'general' }, { channel: 'discord' },
      { channel: 'buzz', channelId: 'bad room!' }, { channel: 'buzz' }, { channel: 'buzz', channelId: ROOM, threadId: 5 },
      { channel: 'preferred', channelId: ROOM }, { channel: 'discord', channelId: SNOWFLAKE, threadId: 'abc' },
    ]) {
      const r = await create(token, { surface: bad });
      assert.equal(r.status, 400, `accepted ${JSON.stringify(bad)}`);
      assert.equal(r.body.error, 'invalid_field');
    }
    assert.equal(state.schedules!.list().length, 2);
  });

  it('AC8: no surface (or preferred) is stored as preferred; a bare legacy channelId stays Discord', async () => {
    const { token } = await liveRun('finley');
    assert.deepEqual((await create(token)).body.schedule.surface, { channel: 'preferred' });
    assert.deepEqual((await create(token, { surface: { channel: 'preferred' } })).body.schedule.surface, { channel: 'preferred' });
    assert.deepEqual((await create(token, { channelId: SNOWFLAKE })).body.schedule.surface, { channel: 'discord', channelId: SNOWFLAKE });
  });

  it('AC3/AC4: a run rebinds Discord to Buzz in place, with time and content changed in one update', async () => {
    const { token } = await liveRun('donna');
    const created = (await create(token, { name: 'Weekly Goal Review', channelId: SNOWFLAKE })).body.schedule as ScheduledAction;
    state.schedules!.save({ ...created, lastRunAt: '2026-11-30T14:00:00.000Z', lastRunMinute: '2026-11-30T14:00' });
    const patched = await call(port, `/api/v1/schedules/${created.id}`, 'PATCH', token, {
      surface: { channel: 'buzz', channelId: ROOM }, cron: '30 7 * * 1', timezone: 'America/New_York', prompt: 'new prompt', name: 'Renamed',
    });
    assert.equal(patched.status, 200);
    const s = patched.body.schedule as ScheduledAction;
    assert.equal(s.id, created.id);
    assert.equal(s.createdAt, created.createdAt);
    assert.equal(s.lastRunAt, '2026-11-30T14:00:00.000Z', 'run history is kept');
    assert.deepEqual(s.surface, { channel: 'buzz', channelId: ROOM });
    assert.equal(s.channelId, undefined, 'the old Discord channel is gone');
    assert.deepEqual([s.cron, s.timezone, s.prompt, s.name], ['30 7 * * 1', 'America/New_York', 'new prompt', 'Renamed']);
    assert.equal(state.schedules!.list().length, 1);
    assert.equal(rows('SCHEDULE_UPDATED').length, 1);
  });

  it('AC3: rebinding alone keeps cron, prompt and name; an invalid surface changes nothing', async () => {
    const { token } = await liveRun('donna');
    const created = (await create(token, { surface: { channel: 'buzz', channelId: ROOM } })).body.schedule as ScheduledAction;
    const bad = await call(port, `/api/v1/schedules/${created.id}`, 'PATCH', token, { surface: { channel: 'discord', channelId: 'nope' } });
    assert.equal(bad.status, 400);
    assert.deepEqual(state.schedules!.get(created.id)!.surface, { channel: 'buzz', channelId: ROOM });
    const back = await call(port, `/api/v1/schedules/${created.id}`, 'PATCH', token, { surface: { channel: 'discord', channelId: SNOWFLAKE } });
    assert.equal(back.body.schedule.channelId, SNOWFLAKE);
    assert.deepEqual([back.body.schedule.cron, back.body.schedule.prompt, back.body.schedule.name], [created.cron, created.prompt, created.name]);
    const pref = await call(port, `/api/v1/schedules/${created.id}`, 'PATCH', token, { surface: { channel: 'preferred' } });
    assert.deepEqual(pref.body.schedule.surface, { channel: 'preferred' });
    assert.equal(pref.body.schedule.channelId, undefined);
    const legacyClear = await call(port, `/api/v1/schedules/${created.id}`, 'PATCH', token, { channelId: SNOWFLAKE });
    assert.deepEqual(legacyClear.body.schedule.surface, { channel: 'discord', channelId: SNOWFLAKE });
  });

  it('AC3: an operator can rebind too', async () => {
    const created = (await call(port, '/api/v1/schedules', 'POST', OPERATOR, { agentId: 'donna', cron: '0 6 * * *', prompt: PROMPT, channelId: SNOWFLAKE })).body.schedule as ScheduledAction;
    const patched = await call(port, `/api/v1/schedules/${created.id}`, 'PATCH', OPERATOR, { surface: { channel: 'buzz', channelId: ROOM } });
    assert.equal(patched.status, 200);
    assert.deepEqual(patched.body.schedule.surface, { channel: 'buzz', channelId: ROOM });
  });

  it('AC7: a run of another agent gets 404 to read, update or rebind and nothing changes; an unknown id looks the same', async () => {
    const donna = await liveRun('donna');
    const finley = await liveRun('finley');
    const mine = (await create(donna.token, { channelId: SNOWFLAKE })).body.schedule as ScheduledAction;
    const before = JSON.stringify(state.schedules!.get(mine.id));
    const theirs = await call(port, `/api/v1/schedules/${mine.id}`, 'PATCH', finley.token, { surface: { channel: 'buzz', channelId: ROOM } });
    const missing = await call(port, '/api/v1/schedules/sched-nope', 'PATCH', finley.token, { surface: { channel: 'buzz', channelId: ROOM } });
    assert.equal(theirs.status, 404);
    assert.deepEqual(theirs.body, missing.body);
    assert.equal(JSON.stringify(state.schedules!.get(mine.id)), before);
    const list = (await call(port, '/api/v1/schedules', 'GET', finley.token)).body.schedules as unknown[];
    assert.equal(list.length, 0);
    assert.equal(rows('SCHEDULE_UPDATED').length, 0);
  });

  it('a viewer cannot rebind a schedule', async () => {
    const { token } = await liveRun('donna');
    const mine = (await create(token, { channelId: SNOWFLAKE })).body.schedule as ScheduledAction;
    const r = await call(port, `/api/v1/schedules/${mine.id}`, 'PATCH', VIEWER, { surface: { channel: 'buzz', channelId: ROOM } });
    assert.equal(r.status, 403);
    assert.equal(state.schedules!.get(mine.id)!.channelId, SNOWFLAKE);
  });
});
