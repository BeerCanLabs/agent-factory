// DESIGN_AUTHORITY.md §6.18 RT9: a job belongs to a team the factory checked, uses that team's memory and no other, and an
// agent that serves teams runs its jobs side by side.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { MemoryRunStore, noopRuntime, reconcileRuns, RunTokens, type Run } from '@beercanlabs/factory-property-manager';
import { GroupStore, TeamStore, type AgentRecord } from '@beercanlabs/factory-registrar';
import { ScheduleStore } from '@beercanlabs/factory-timekeeper';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { createFactoryServer, type FactoryState } from './app.js';
import { IdentityLinkStore } from './identity-links.js';
import { fireScheduledAction } from './schedules.js';

type Reply = { status: number; body: any };
const agentRecord = (id: string): AgentRecord =>
  ({ id, name: id, role: 'Worker', state: 'SLEEPING', provider: 'local', artifact: '', requires: [], triggers: [], memoryPrefix: `${id}-mind`, dir: '/tmp', warmDownSeconds: 600 }) as unknown as AgentRecord;

/** `coder` serves alpha and beta, `helper` serves alpha, `solo` serves no team. ann is in alpha, bob in beta, cat in both, dan in none. */
async function factory() {
  const dir = mkdtempSync(join(tmpdir(), 'cp-teams-'));
  const groups = await GroupStore.open(join(dir, 'groups'));
  groups.createGroup({ id: 'beta-people', name: 'Beta people', members: ['user:bob', 'service:build'] } as never);
  const teams = new TeamStore(join(dir, 'teams'));
  const ledger = new MemoryLedger();
  const runtime = noopRuntime();
  const roles: Record<string, string[]> = { 'user:root': ['admin'], 'service:ingress': ['gatekeeper-ingress', 'operator'] };
  const state = {
    agents: new Map([agentRecord('coder'), agentRecord('helper'), agentRecord('solo')].map((a) => [a.id, a])),
    registryDir: join(dir, 'registry'),
    ledger,
    auth: {
      name: 'named',
      verify: async (authorization?: string) => {
        const who = authorization?.startsWith('Who ') ? authorization.slice(4) : '';
        return who ? { ok: true, principal: { actor: who, roles: roles[who] ?? ['operator'] } } : { ok: false, reason: 'nobody' };
      },
    },
    version: 'test', providers: [envProvider({})], runtime, runs: new MemoryRunStore(), runTokens: new RunTokens('teams-e2e-run-token-key-0123456789'),
    callbacks: { allowedProtocols: ['http:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
    approvals: new ApprovalStore(), policies: new PolicyStore(), spend: new SpendTracker(), schedules: new ScheduleStore(),
    secretValues: new Set(), idleMs: 0, idleTimers: new Map(), identityLinks: new IdentityLinkStore(join(dir, 'links')), groups, teams,
  } as unknown as FactoryState;
  const server = createFactoryServer(state);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const call = async (who: string, method: string, path: string, body?: unknown): Promise<Reply> => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: who.startsWith('Bearer ') ? who : `Who ${who}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  for (const [id, members, channels] of [['alpha', ['user:ann', 'user:cat', 'service:build'], ['discord:111']], ['beta', ['group:beta-people', 'user:cat'], []]] as const) {
    const made = await call('user:root', 'POST', '/teams', { id, name: id.toUpperCase(), members, channels });
    assert.equal(made.status, 201, JSON.stringify(made.body));
  }
  state.policies.set('coder', { routes: [], teams: ['alpha', 'beta'] });
  state.policies.set('helper', { routes: [], teams: ['alpha'] });
  state.policies.set('solo', { routes: [] });
  const links = state.identityLinks!;
  for (const [id, who] of [['1', 'ann'], ['2', 'bob'], ['3', 'cat']]) links.link('discord', id, `user:${who}`, 'admin', { roles: ['operator'] } as never);
  const token = async (run: { runId: string; agentId: string }) => `Bearer ${await state.runTokens.mint(run)}`;
  const finish = async (runId: string, status = 'succeeded') => call(await token(state.runs.get(runId)!), 'POST', `/runs/${runId}/result`, { status });
  const say = (who: string, channelId: string, text: string, messageId = Math.random().toString(36).slice(2), extra: object = {}) =>
    call('service:ingress', 'POST', '/agents/coder/conversation', { input: { content: text, channelId, messageId, ...extra }, requestedBy: { provider: 'discord', id: who } });
  const close = () => {
    for (const t of state.idleTimers.values()) clearTimeout(t);
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  };
  return { state, ledger, runtime, call, token, finish, say, close, dir };
}

let f: Awaited<ReturnType<typeof factory>>;
afterEach(() => f?.close());
const envOf = (runId: string) => f.runtime.started.find((s) => s.runEnv.FACTORY_RUN_ID === runId)!.runEnv;
const live = (agentId = 'coder') => f.state.runs.list({ agentId, active: true });

describe('RT9 the team of a job', () => {
  it('a caller names a team it may act for; the run, its rows and its memory are that team’s', async () => {
    f = await factory();
    const r = await f.call('user:ann', 'POST', '/agents/coder/wake', { teamId: 'alpha', input: { text: 'hi' } });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.equal(r.body.teamId, 'alpha');
    assert.equal(envOf(r.body.runId).MEMORY_PREFIX, '.teams/coder-mind/alpha');
    assert.equal(envOf(r.body.runId).FACTORY_MEMORY_ACCESS, 'run');
    assert.equal(envOf(r.body.runId).FACTORY_TEAM_ID, 'alpha');
    await f.finish(r.body.runId);
    const rows = f.ledger.query().filter((e) => e.runId === r.body.runId);
    assert.ok(rows.length >= 3);
    assert.deepEqual(rows.filter((e) => (e as { teamId?: string }).teamId !== 'alpha'), [], 'every row of the job names its team');
  });

  it('memory access is limited to the run’s own team folder', async () => {
    f = await factory();
    const asked: unknown[] = [];
    f.state.memoryAccess = (async (agentId: string, teamId: string | undefined) => (asked.push([agentId, teamId]), { prefix: `p/${teamId}` })) as never;
    const r = await f.call('user:bob', 'POST', '/agents/coder/wake', { teamId: 'beta' });
    const got = await f.call(await f.token(r.body), 'GET', `/runs/${r.body.runId}/memory-access?teamId=alpha`);
    assert.deepEqual([got.status, got.body.prefix, asked], [200, 'p/beta', [['coder', 'beta']]]);
  });

  it('a caller who may not act for the team is refused before a run exists', async () => {
    f = await factory();
    for (const [who, teamId, error] of [['user:bob', 'alpha', 'team_not_allowed'], ['user:dan', 'alpha', 'team_not_allowed'], ['user:root', 'alpha', 'team_not_allowed'], ['user:ann', 'nowhere', 'team_not_allowed'], ['user:ann', ['alpha'], 'team_not_allowed']] as const) {
      const r = await f.call(who, 'POST', '/agents/coder/wake', { teamId });
      assert.deepEqual([r.status, r.body.error], [403, error], `${who} ${String(teamId)}`);
    }
    assert.equal((await f.call('user:bob', 'POST', '/agents/helper/wake', { teamId: 'beta' })).body.error, 'agent_does_not_serve_team');
    assert.equal((await f.call('user:ann', 'POST', '/agents/solo/wake', { teamId: 'alpha' })).status, 403);
    assert.equal(f.state.runs.list().length, 0);
    assert.ok(f.ledger.query().some((e) => e.action === 'TEAM_REFUSED'));
  });

  it('a team named in the message or the input is not used', async () => {
    f = await factory();
    const one = await f.call('user:bob', 'POST', '/agents/coder/wake', { input: { teamId: 'alpha', text: 'team alpha please' } });
    assert.equal(one.body.teamId, 'beta', 'bob’s own team');
    const two = await f.say('2', '999', 'for team alpha', undefined, { teamId: 'alpha' });
    assert.equal(f.state.runs.get(two.body.runId)!.teamId, 'beta');
  });

  it('a service needs the team by name: a group it is in does not count', async () => {
    f = await factory();
    assert.equal((await f.call('service:build', 'POST', '/agents/coder/wake', { teamId: 'beta' })).status, 403);
    assert.equal((await f.call('service:build', 'POST', '/agents/coder/wake', { teamId: 'alpha' })).status, 202);
  });

  it('a person in two of the agent’s teams is asked which; a person in none works with the agent’s own memory', async () => {
    f = await factory();
    const r = await f.call('user:cat', 'POST', '/agents/coder/wake', {});
    assert.deepEqual([r.status, r.body.error, r.body.teams], [409, 'team_required', [{ id: 'alpha', name: 'ALPHA' }, { id: 'beta', name: 'BETA' }]]);
    const none = await f.call('user:dan', 'POST', '/agents/coder/wake', {});
    assert.equal(none.body.teamId, undefined);
    assert.equal(envOf(none.body.runId).MEMORY_PREFIX, undefined);
  });

  it('a channel an admin gave to a team decides, for those in the team only', async () => {
    f = await factory();
    const r = await f.say('3', '111', 'hello');
    assert.equal(f.state.runs.get(r.body.runId)?.teamId, 'alpha', 'cat is in both; the channel says alpha');
    assert.deepEqual([(await f.say('2', '111', 'hello')).body.error], ['team_not_allowed']);
    assert.deepEqual([(await f.say('3', '222', 'hello')).body.error], ['team_required']);
    // A person’s own call cannot say it came from a channel.
    const own = await f.call('user:cat', 'POST', '/agents/coder/wake', { input: { channelId: '111', replyTo: { channel: 'discord', channelId: '111' } } });
    assert.equal(own.body.error, 'team_required');
  });

  it('a run starts work for its own team only, and only with an agent that serves it', async () => {
    f = await factory();
    f.state.policies.set('coder', { routes: [], teams: ['alpha', 'beta'], wakeAgents: ['helper', 'solo'] });
    f.state.policies.set('solo', { routes: [], wakeAgents: ['coder'] });
    const a = (await f.call('user:ann', 'POST', '/agents/coder/wake', {})).body as Run;
    const b = (await f.call('user:bob', 'POST', '/agents/coder/wake', {})).body as Run;
    const woke = await f.call(await f.token(a), 'POST', `/runs/${a.runId}/wake/helper`, { input: {} });
    assert.deepEqual([woke.status, woke.body.teamId], [202, 'alpha'], 'inherited');
    assert.equal((await f.call(await f.token(a), 'POST', `/runs/${a.runId}/wake/helper`, { teamId: 'beta' })).status, 403);
    assert.equal((await f.call(await f.token(b), 'POST', `/runs/${b.runId}/wake/helper`, {})).body.error, 'agent_does_not_serve_team');
    assert.equal((await f.call(await f.token(a), 'POST', `/runs/${a.runId}/wake/solo`, {})).status, 403, 'nothing of alpha’s goes into a memory everyone shares');
    // A run that is for no team needs its agent named on the team.
    const s = (await f.call('user:dan', 'POST', '/agents/solo/wake', {})).body as Run;
    assert.equal((await f.call(await f.token(s), 'POST', `/runs/${s.runId}/wake/coder`, { teamId: 'alpha' })).status, 403);
    await f.call('user:root', 'PUT', '/teams/alpha', { members: ['agent:solo'] });
    assert.equal((await f.call(await f.token(s), 'POST', `/runs/${s.runId}/wake/coder`, { teamId: 'alpha' })).body.teamId, 'alpha');
  });

  it('work a run starts for its own team stays in the run’s project, and goes to no other team', async () => {
    f = await factory();
    f.state.policies.set('coder', { routes: [], teams: ['alpha', 'beta'], wakeAgents: ['helper', 'solo'] });
    const start = async (who: string, input: object) => (await f.call(who, 'POST', '/agents/coder/wake', { input })).body as Run;
    const wake = async (run: Run, body: object, target = 'helper') => f.call(await f.token(run), 'POST', `/runs/${run.runId}/wake/${target}`, body);
    const inputOf = async (run: Run, body: object) => f.state.runs.get((await wake(run, body)).body.runId)?.input;
    const a = await start('user:ann', { message: 'x', project_id: 'shop' });
    assert.deepEqual(await inputOf(a, { input: { message: 'go' } }), { message: 'go', project_id: 'shop' });
    assert.deepEqual(await inputOf(a, {}), { project_id: 'shop' });
    assert.deepEqual(await inputOf(a, { input: { message: 'go', project_id: 'desk' } }), { message: 'go', project_id: 'desk' }, 'it names one');
    assert.deepEqual(await inputOf(a, { input: { message: 'go' }, project_id: 'desk' }), { message: 'go', project_id: 'desk' }, 'the turn it is in now');
    assert.equal((await wake(a, { teamId: 'beta', input: {} })).status, 403);
    assert.equal((await wake(a, { input: {} }, 'solo')).status, 403);
    // Without a team there is nothing to stay in: the target may work for another one, or for everybody.
    const d = await start('user:dan', { message: 'x', project_id: 'shop' });
    assert.equal(d.teamId, undefined);
    const free = await wake(d, { input: { message: 'go' }, project_id: 'shop' });
    assert.deepEqual(f.state.runs.get(free.body.runId)?.input, { message: 'go' });
    const n = await start('user:ann', { message: 'x' });
    assert.deepEqual(await inputOf(n, { input: { message: 'go' } }), { message: 'go' });
  });

  it('a schedule keeps its team, is checked again when it fires, and is another team’s secret', async () => {
    f = await factory();
    const made = await f.call('user:ann', 'POST', '/schedules', { agentId: 'coder', cron: '0 6 * * *', prompt: 'report', teamId: 'alpha' });
    assert.deepEqual([made.status, made.body.schedule.teamId], [200, 'alpha'], JSON.stringify(made.body));
    assert.equal((await f.call('user:ann', 'POST', '/schedules', { agentId: 'coder', cron: '0 6 * * *', prompt: 'x', teamId: 'beta' })).status, 403);
    const fired = await fireScheduledAction(f.state, f.state.schedules!.get(made.body.schedule.id)!);
    assert.equal((fired!.body as Run).teamId, 'alpha');
    const b = (await f.call('user:bob', 'POST', '/agents/coder/wake', {})).body as Run;
    assert.deepEqual((await f.call(await f.token(b), 'GET', '/schedules')).body.schedules, []);
    assert.equal((await f.call(await f.token(b), 'DELETE', `/schedules/${made.body.schedule.id}`)).status, 404);
    await f.call('user:root', 'PUT', '/teams/alpha', { members: ['user:cat'] });
    assert.equal(await fireScheduledAction(f.state, f.state.schedules!.get(made.body.schedule.id)!), undefined);
  });

  it('teams are an admin’s to keep; adding one makes no agent; a used id is not used again', async () => {
    f = await factory();
    const agents = f.state.agents.size;
    assert.equal((await f.call('user:ann', 'POST', '/teams', { id: 'x', name: 'X' })).status, 403);
    assert.equal((await f.call('user:ann', 'GET', '/teams')).status, 403);
    assert.equal((await f.call('user:root', 'POST', '/teams', { id: 'gamma', name: 'G', channels: ['discord:111'] })).body.error, 'channel_taken');
    assert.equal((await f.call('user:root', 'POST', '/teams', { id: '../up', name: 'G' })).status, 400);
    assert.equal((await f.call('user:root', 'POST', '/teams', { id: 'gamma', name: 'G' })).status, 201);
    assert.equal(f.state.agents.size, agents);
    assert.deepEqual((await f.call('user:root', 'DELETE', '/teams/alpha')).body.agents, ['coder', 'helper']);
    assert.equal((await f.call('user:root', 'DELETE', '/teams/gamma')).status, 200);
    assert.equal((await f.call('user:root', 'POST', '/teams', { id: 'gamma', name: 'G2' })).body.error, 'team_id_used');
    assert.deepEqual(new TeamStore(join(f.dir, 'teams')).list().map((t) => t.id), ['alpha', 'beta']);
    assert.equal((await f.call('user:root', 'PUT', '/agents/coder/policy', { routes: [], teams: ['nowhere'] })).body.error, 'unknown_team');
    assert.equal((await f.call('user:root', 'PUT', '/policies/budget', { routes: [], teams: ['alpha'] })).status, 400);
  });

  it('a run waiting for a team the agent no longer serves does not start', async () => {
    f = await factory();
    const one = await f.say('1', '5', 'first');
    f.state.runs.update(one.body.runId, { state: 'BLOCKED_FOR_HUMAN' });
    const run = f.state.runs.get(one.body.runId)!;
    const queued = f.state.runs.create({ agentId: 'coder', state: 'QUEUED', actor: 'user:ann', trigger: 'conversation', teamId: 'alpha', lane: run.lane } as never);
    f.state.policies.set('coder', { routes: [], teams: ['beta'] });
    await f.finish(one.body.runId);
    assert.equal(f.state.runs.get(queued.runId)!.state, 'FAILED');
    assert.equal(f.runtime.started.length, 1);
  });
});

describe('RT9 an agent that serves teams runs its jobs side by side', () => {
  it('another team’s job starts at once while one team runs twenty', async () => {
    f = await factory();
    for (let i = 0; i < 20; i++) assert.equal((await f.call('user:ann', 'POST', '/agents/coder/wake', {})).body.state, 'WORKING');
    const b = await f.call('user:bob', 'POST', '/agents/coder/wake', {});
    assert.equal(b.body.state, 'WORKING');
    const shown = (await f.call('user:root', 'GET', '/agents')).body.find((a: { id: string }) => a.id === 'coder');
    assert.deepEqual(shown.jobs, [{ teamId: 'alpha', running: 20, waiting: 0 }, { teamId: 'beta', running: 1, waiting: 0 }]);
  });

  it('thirty jobs from ten teams run at once, each with its own team’s memory', async () => {
    f = await factory();
    const ids = Array.from({ length: 10 }, (_, i) => `t${i}`);
    for (const id of ids) await f.call('user:root', 'POST', '/teams', { id, name: id, members: [`user:${id}`] });
    f.state.policies.set('coder', { routes: [], teams: ids });
    const got = await Promise.all(Array.from({ length: 30 }, (_, i) => f.call(`user:t${i % 10}`, 'POST', '/agents/coder/wake', {})));
    assert.deepEqual(new Set(got.map((r) => r.body.state)), new Set(['WORKING']));
    for (const r of got) assert.equal(envOf(r.body.runId).MEMORY_PREFIX, `.teams/coder-mind/${r.body.teamId}`);
    assert.equal(f.state.agents.size, 3);
  });

  it('RT10 two coding jobs of one team on one repository each get a container with a workspace of their own', async () => {
    f = await factory();
    Object.assign(f.state.agents.get('coder')!, { createdFrom: 'configuration', deployedWorkspace: 'workspace:1' });
    f.state.policies.set('coder', { routes: [], teams: ['alpha'], workspace: { repositories: ['acme/app'] } });
    const started: Array<{ runId: string; workspace?: boolean }> = [];
    const start = f.runtime.start.bind(f.runtime);
    f.runtime.start = async (agent, spec, ctx) => (started.push({ runId: ctx.runEnv.FACTORY_RUN_ID, workspace: ctx.workspace }), start(agent, spec, ctx));
    const [one, two] = await Promise.all([1, 2].map(() => f.call('user:ann', 'POST', '/agents/coder/wake', { input: { text: 'fix it' } })));
    assert.deepEqual([one.body.state, two.body.state, one.body.teamId, two.body.teamId], ['WORKING', 'WORKING', 'alpha', 'alpha']);
    assert.notEqual(one.body.runId, two.body.runId);
    assert.deepEqual(started.map((s) => s.runId).sort(), [one.body.runId, two.body.runId].sort(), 'one container for each job');
    assert.ok(started.every((s) => s.workspace === true));
    assert.equal(live().length, 2);
  });

  it('one conversation has one live run: later messages go to it, in order, and another channel has its own', async () => {
    f = await factory();
    const one = await f.say('1', '5', 'm1');
    const two = await f.say('1', '5', 'm2');
    const three = await f.say('1', '5', 'm3');
    const other = await f.say('1', '6', 'elsewhere');
    assert.equal(two.body.runId, one.body.runId);
    assert.notEqual(other.body.runId, one.body.runId);
    assert.equal(live().length, 2);
    const t = await f.token(f.state.runs.get(one.body.runId)!);
    const next = async () => (await f.call(t, 'GET', `/runs/${one.body.runId}/mailbox?timeout=0`)).body.message;
    assert.equal(three.status, 202);
    assert.deepEqual([(await next()).payload.content, (await next()).payload.content, await next()], ['m2', 'm3', null]);
  });

  it('a conversation started by a wake is the same conversation', async () => {
    f = await factory();
    const woke = await f.call('service:ingress', 'POST', '/agents/coder/wake', { input: { content: 'm1', channelId: '5', messageId: 'a' }, requestedBy: { provider: 'discord', id: '1' } });
    assert.equal(f.state.runs.get(woke.body.runId)?.job, undefined, "GAP-575: a person's message the ingress passes on is a chat turn");
    const two = await f.say('1', '5', 'm2');
    assert.equal(two.body.runId, woke.body.runId);
  });

  it('a message nobody read is given to a new run of the same team and conversation', async () => {
    f = await factory();
    const one = await f.say('1', '5', 'm1');
    await f.say('1', '5', 'm2');
    await f.finish(one.body.runId);
    const [again] = live();
    assert.deepEqual([again.teamId, again.lane, (again.input as { content: string }).content], ['alpha', f.state.runs.get(one.body.runId)!.lane, 'm2']);
  });

  it('one job ending leaves the others, and the agent, at work', async () => {
    f = await factory();
    const a = (await f.call('user:ann', 'POST', '/agents/coder/wake', {})).body as Run;
    const b = (await f.call('user:bob', 'POST', '/agents/coder/wake', {})).body as Run;
    await f.finish(a.runId, 'failed');
    assert.equal(f.state.runs.get(b.runId)!.state, 'WORKING');
    assert.equal(f.state.agents.get('coder')!.state, 'WORKING');
    assert.equal(f.runtime.running('coder'), true);
    await f.finish(b.runId);
    assert.equal(f.state.agents.get('coder')!.state, 'SLEEPING');
    assert.equal(f.runtime.running('coder'), false);
  });

  it('a pause holds back every job, and a reset or a retirement ends every one', async () => {
    f = await factory();
    for (const who of ['user:ann', 'user:ann', 'user:bob']) await f.call(who, 'POST', '/agents/coder/wake', {});
    await f.call('user:root', 'POST', '/agents/coder/pause');
    assert.equal((await f.call('user:ann', 'POST', '/agents/coder/wake', {})).status, 409);
    await f.call('user:root', 'POST', '/agents/coder/resume');
    assert.equal(live().length, 3);
    assert.equal((await f.call('user:root', 'POST', '/agents/coder/reset')).status, 200);
    assert.deepEqual([live().length, f.runtime.running('coder')], [0, false]);
    for (const who of ['user:ann', 'user:bob']) await f.call(who, 'POST', '/agents/coder/wake', {});
    assert.equal((await f.call('user:root', 'POST', '/registry/agents/coder/retire')).status, 200);
    assert.deepEqual([live().length, f.runtime.running('coder'), f.state.agents.get('coder')!.state], [0, false, 'RETIRED_PENDING_PURGE']);
  });

  it('the reconciler judges each job by its own task', async () => {
    f = await factory();
    const a = (await f.call('user:ann', 'POST', '/agents/coder/wake', {})).body as Run;
    const b = (await f.call('user:bob', 'POST', '/agents/coder/wake', {})).body as Run;
    f.state.runtime.status = async (h) => (h.endsWith(a.runId) ? { state: 'stopped', exitCode: 1 } : { state: 'running' });
    await reconcileRuns(f.state);
    assert.deepEqual([f.state.runs.get(a.runId)!.state, f.state.runs.get(b.runId)!.state], ['FAILED', 'WORKING']);
  });

  it('an agent that serves no team still does one job at a time', async () => {
    f = await factory();
    const one = await f.call('user:ann', 'POST', '/agents/solo/wake', {});
    const two = await f.call('user:bob', 'POST', '/agents/solo/wake', {});
    assert.deepEqual([one.body.state, two.body.state, one.body.lane], ['WORKING', 'QUEUED', undefined]);
    await f.finish(one.body.runId);
    assert.equal(f.state.runs.get(two.body.runId)!.state, 'WORKING');
    assert.equal(envOf(two.body.runId).MEMORY_PREFIX, undefined);
  });
});

describe('RT9 an admin is warned before the account’s or a model provider’s limit', () => {
  const capacity = async () => (await f.call('user:root', 'GET', '/teams')).body.capacity;

  it('at 80% of the account’s limit, once, and no job is held back', async () => {
    f = await factory();
    f.state.cloudTaskLimit = 5;
    for (let i = 0; i < 3; i++) await f.call('user:ann', 'POST', '/agents/coder/wake', {});
    assert.deepEqual(await capacity(), { running: 3, waiting: 0, accountLimit: 5, warnings: [] });
    for (let i = 0; i < 4; i++) assert.equal((await f.call('user:ann', 'POST', '/agents/coder/wake', {})).body.state, 'WORKING');
    const now = await capacity();
    assert.equal(now.running, 7);
    assert.deepEqual(now.warnings.map((w: { kind: string }) => w.kind), ['cloud_tasks_near_limit']);
    assert.equal(f.ledger.query().filter((r) => r.action === 'CLOUD_TASK_LIMIT_NEAR').length, 1);
    const shown = (await f.call('user:root', 'GET', '/triage')).body;
    assert.ok(shown.some((i: { category: string; severity: string }) => i.category === 'CAPACITY' && i.severity === 'WARNING'));
  });

  it('when the cloud had no room or a model provider was too busy, each provider once', async () => {
    f = await factory();
    const start = f.state.runtime.start;
    f.state.runtime.start = async (agent, secrets, ctx) => {
      ctx.noRoom?.();
      ctx.noRoom?.();
      return start.call(f.state.runtime, agent, secrets, ctx);
    };
    const run = (await f.call('user:ann', 'POST', '/agents/coder/wake', {})).body as Run;
    assert.equal(run.state, 'WORKING');
    assert.equal(f.ledger.query().filter((r) => r.action === 'START_FOUND_NO_ROOM').length, 1);
    const row = (over: object) => f.state.ledger.append({ timestamp: new Date().toISOString(), agentId: 'coder', runId: run.runId, type: 'action', ...over } as never);
    row({ action: 'MODEL_BUSY_RETRY', provider: 'first', status: 429 });
    row({ action: 'MODEL_BUSY_RETRY', provider: 'first', status: 429 });
    row({ action: 'MODEL_BUSY_RETRY', provider: 'second', status: 503 });
    row({ action: 'EGRESS_DENIED_THROTTLED', provider: 'third', status: 429 });
    const kinds = (await capacity()).warnings.map((w: { kind: string; provider?: string }) => [w.kind, w.provider]).sort();
    assert.deepEqual(kinds, [['cloud_tasks_refused', undefined], ['model_provider_busy', 'first']]);
  });
});
