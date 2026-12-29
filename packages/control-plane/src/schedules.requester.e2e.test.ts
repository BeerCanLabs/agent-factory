// TSK-177 (DESIGN_AUTHORITY.md E12, GAP-131, GitHub issue #139): a scheduled run carries the authority of whoever requested
// it, never more. The factory records the requester itself, and when the schedule fires it re-resolves that person's
// current roles and attaches a verified badge, or does not start the run.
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
import { ApprovalStore, FileDocBackend, GrantStore, PrincipalStore, type GrantsDoc, type PrincipalsDoc } from '@beercanlabs/factory-bouncer';
import { FileConfigBackend, VersionedConfigStore } from '@beercanlabs/factory-registrar';
import { ScheduleStore, type ScheduledAction } from '@beercanlabs/factory-timekeeper';
import { createFactoryServer, type FactoryState } from './app.js';
import { createRun, MemoryRunStore, noopRuntime, SYSTEM } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { IdentityLinkStore } from './identity-links.js';
import { fireScheduledAction, requesterOfRun, scheduleRunOptions } from './schedules.js';

const ADMIN = 'admin-sched-requester'; // secret-scan:allow (test fixture)
const OPERATOR = 'operator-sched-requester'; // secret-scan:allow (test fixture)
const SHA = '3'.repeat(40);

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('no port');
  return a.port;
}

describe('a scheduled run carries its requester’s authority, never more (E12, TSK-177)', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let state: FactoryState;
  let ledger: MemoryLedger;
  let api: (path: string, method?: string, token?: string, body?: unknown) => Promise<{ status: number; body: any }>;
  const tokens = new RunTokens('sched-requester-run-token-key-0123456789');
  const discord = (id: string) => ({ provider: 'discord', id });

  const sched = (over: Partial<ScheduledAction> = {}): ScheduledAction => ({
    id: `s-${Math.random().toString(36).slice(2)}`, agentId: 'donna', name: 'Morning debrief', cron: '0 6 * * *', timezone: 'America/Los_Angeles',
    prompt: 'summarize the emails', enabled: true, createdAt: new Date().toISOString(), ...over,
  });
  // A live run for an agent, as a given kind of caller started it; its run token is what an agent uses to create a schedule.
  const liveRun = async (agentId: string, over: Record<string, unknown> = {}) => {
    const run = state.runs.create({ agentId, state: 'WORKING', actor: 'factory:test', trigger: 'api', ...over } as never);
    return { run, token: await tokens.mint({ runId: run.runId, agentId }) };
  };
  const create = (token: string, body: Record<string, unknown> = {}) =>
    api('/api/v1/schedules', 'POST', token, { cron: '0 6 * * *', prompt: 'do the thing', ...body });
  const skipped = () => ledger.query().filter((e) => (e as { action?: string }).action === 'SCHEDULE_SKIPPED_UNAUTHORIZED');

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-sched-requester-'));
    ledger = new MemoryLedger();
    state = {
      agents: new Map(), registryDir: join(dir, 'registry'), ledger,
      auth: bearerAuth([{ name: 'admin', token: ADMIN, roles: ['admin'] }, { name: 'operator', token: OPERATOR, roles: ['operator'] }]),
      version: '0.1.0', defaultModel: 'test-model', providers: [envProvider({})], runtime: noopRuntime(), runs: new MemoryRunStore(), runTokens: tokens,
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      approvals: new ApprovalStore(), policies: new PolicyStore(), spend: new SpendTracker(), resolveCommit: async () => SHA,
      secretValues: new Set(), idleMs: 0, idleTimers: new Map(), identityLinks: new IdentityLinkStore(join(dir, 'links')), schedules: new ScheduleStore(),
    } as unknown as FactoryState;
    state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
    cp = createFactoryServer(state);
    const port = await listen(cp);
    api = async (path, method = 'GET', token, body) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: body === undefined || method === 'GET' ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    };
    const reg = await api('/api/v1/registry/agents', 'POST', ADMIN, { repo: 'https://github.com/beercanlabs/SM-donna', commit: SHA, cartridge: { memory: { archetype: 'personal-assistant' }, id: 'donna', name: 'donna' } });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    assert.equal((await api('/api/v1/agents/donna/owners', 'PUT', ADMIN, { owners: ['cloudflare:dale@example.com'] })).status, 200);
    const links = state.identityLinks!;
    links.link('discord', '100', 'cloudflare:dale@example.com', 'admin', { name: 'Dale' });
    links.link('discord', '201', 'cloudflare:aiden@example.com', 'admin', { name: 'Aiden', agentRoles: { donna: ['Family'] } });
    links.link('discord', '202', 'cloudflare:stranger@example.com', 'admin', { name: 'Stranger' });
    links.link('discord', '300', 'cloudflare:boss@example.com', 'admin', { name: 'Boss', roles: ['admin'] });
  });

  after(() => {
    cp.close();
    rmSync(dir, { recursive: true, force: true });
  });

  describe('recording who a schedule is for', () => {
    it('records an operator’s direct call as that principal, created through the api', async () => {
      const r = await api('/api/v1/schedules', 'POST', OPERATOR, { agentId: 'donna', cron: '0 6 * * *', prompt: 'x' });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.schedule.createdVia, 'api');
      assert.equal(r.body.schedule.requestedBy.kind, 'principal');
      assert.match(r.body.schedule.requestedBy.actor, /operator/);
    });

    it('records the person a run is for when an agent creates it, whatever the request says', async () => {
      const { token } = await liveRun('donna', { requestedBy: discord('201'), actor: 'factory:ingress' });
      const r = await create(token, { requestedBy: { kind: 'system' }, createdVia: 'api', actor: 'cloudflare:dale@example.com' });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(r.body.schedule.requestedBy, { kind: 'identity', provider: 'discord', id: '201' }, 'Aiden, not what the body claimed');
      assert.equal(r.body.schedule.createdVia, 'agent');
      assert.deepEqual({ ...state.schedules!.get(r.body.schedule.id)!.requestedBy }, { kind: 'identity', provider: 'discord', id: '201' });
    });

    it('records a principal who woke the agent, and the agent’s own cron as the system', async () => {
      const woke = await liveRun('donna', { actor: 'cloudflare:dale@example.com' });
      assert.deepEqual((await create(woke.token)).body.schedule.requestedBy, { kind: 'principal', actor: 'cloudflare:dale@example.com' });
      const cron = await liveRun('donna', { trigger: 'cron', actor: 'factory:scheduler' });
      assert.deepEqual((await create(cron.token)).body.schedule.requestedBy, { kind: 'system' });
    });

    it('refuses to create a schedule when the factory cannot tell whose authority it would carry', async () => {
      const { token } = await liveRun('donna', { actor: 'factory:event-router' });
      const r = await create(token);
      assert.equal(r.status, 403, JSON.stringify(r.body));
      assert.match(r.body.reason, /cannot tell whose authority/);
    });

    it('a scheduled run that schedules passes on its own requester, and cannot when that schedule is gone', async () => {
      const parent = sched({ requestedBy: { kind: 'identity', provider: 'discord', id: '201' } });
      state.schedules!.save(parent);
      const child = await liveRun('donna', { trigger: 'schedule', actor: 'factory:scheduler', input: { scheduleId: parent.id } });
      assert.deepEqual((await create(child.token)).body.schedule.requestedBy, { kind: 'identity', provider: 'discord', id: '201' }, 'Aiden’s, not the owner’s');
      state.schedules!.delete(parent.id);
      assert.equal((await create(child.token)).status, 403, 'nobody to pass on');
      const legacy = sched();
      state.schedules!.save(legacy);
      const old = await liveRun('donna', { trigger: 'schedule', actor: 'factory:scheduler', input: { scheduleId: legacy.id } });
      assert.deepEqual((await create(old.token)).body.schedule.requestedBy, { kind: 'system' }, 'a schedule with no requester reads as the system');
    });

    it('reads a run’s requester from the factory’s record only', () => {
      const r = (over: Record<string, unknown>) => requesterOfRun(state, { runId: 'r', agentId: 'donna', state: 'WORKING', actor: 'x', trigger: 'api', ...over } as never);
      assert.deepEqual(r({ requestedBy: discord('1'), input: { requestedBy: { kind: 'system' } } }), { kind: 'identity', provider: 'discord', id: '1' });
      assert.equal(r({ actor: 'factory:anything' }), undefined);
      assert.equal(r({ trigger: 'schedule', input: { scheduleId: 7 } }), undefined);
    });

    it('refuses to overwrite another person’s schedule by ID on POST and preserves requestedBy on admin update', async () => {
      state.schedules!.save(sched({ id: 'sched-dale-debrief', createdVia: 'api', requestedBy: { kind: 'principal', actor: 'cloudflare:dale@example.com' } }));
      const res = await api('/api/v1/schedules', 'POST', OPERATOR, { agentId: 'donna', id: 'sched-dale-debrief', cron: '0 8 * * *', prompt: 'hijacked' });
      assert.equal(res.status, 403);
      assert.match(res.body.reason, /cannot modify a schedule created by another requester/);

      const adminRes = await api('/api/v1/schedules', 'POST', ADMIN, { agentId: 'donna', id: 'sched-dale-debrief', cron: '0 8 * * *', prompt: 'admin update' });
      assert.equal(adminRes.status, 200);
      const updated = state.schedules!.get('sched-dale-debrief')!;
      assert.equal(updated.prompt, 'admin update');
      assert.deepEqual(updated.requestedBy, { kind: 'principal', actor: 'cloudflare:dale@example.com' }, 'requestedBy is preserved on update');
      assert.equal(updated.createdVia, 'api', 'createdVia is preserved on update');
    });

    it('guards DELETE so an operator cannot delete another person’s schedule', async () => {
      state.schedules!.save(sched({ id: 'sched-to-delete', createdVia: 'api', requestedBy: { kind: 'principal', actor: 'cloudflare:dale@example.com' } }));
      const delOp = await api('/api/v1/schedules/sched-to-delete', 'DELETE', OPERATOR);
      assert.equal(delOp.status, 403);
      assert.match(delOp.body.reason, /cannot delete a schedule created by another requester/);

      const delAdmin = await api('/api/v1/schedules/sched-to-delete', 'DELETE', ADMIN);
      assert.equal(delAdmin.status, 200);
      assert.equal(delAdmin.body.deleted, true);
    });

    it('an admin’s API token manages another person’s schedule when roles come from grants too; an operator’s does not', async () => {
      const principals = await PrincipalStore.open(new FileDocBackend<PrincipalsDoc>(join(dir, 'principals.json')));
      state.grants = await GrantStore.open(new FileDocBackend<GrantsDoc>(join(dir, 'grants.json')), { principals });
      try {
        state.schedules!.save(sched({ id: 'sched-granted', createdVia: 'api', requestedBy: { kind: 'principal', actor: 'cloudflare:dale@example.com' } }));
        assert.equal((await api('/api/v1/schedules/sched-granted', 'PATCH', OPERATOR, { enabled: false })).status, 403);
        const paused = await api('/api/v1/schedules/sched-granted', 'PATCH', ADMIN, { enabled: false });
        assert.equal(paused.status, 200, JSON.stringify(paused.body));
        assert.equal(state.schedules!.get('sched-granted')!.enabled, false);
      } finally {
        delete state.grants;
      }
    });

    it('refuses non-principal actors like agent: or webhook:', () => {
      const r = (over: Record<string, unknown>) => requesterOfRun(state, { runId: 'r', agentId: 'donna', state: 'WORKING', trigger: 'api', ...over } as never);
      assert.equal(r({ actor: 'agent:donna' }), undefined);
      assert.equal(r({ actor: 'webhook:stripe' }), undefined);
      assert.deepEqual(r({ actor: 'token:operator' }), { kind: 'principal', actor: 'token:operator' });
      assert.deepEqual(r({ actor: 'cloudflare:dale@example.com' }), { kind: 'principal', actor: 'cloudflare:dale@example.com' });
    });

    it('a speak-as device run is for the enrolled principal on its caller (#537)', () => {
      const r = (over: Record<string, unknown>) => requesterOfRun(state, { runId: 'r', agentId: 'rosie', state: 'WORKING', trigger: 'conversation', ...over } as never);
      const caller = (actor: string) => ({ actor, role: 'agent-member', roles: [], verified: true, via: 'agent:rosie' });
      assert.deepEqual(r({ actor: 'agent:rosie', caller: caller('user:alyssa.sackrider') }), { kind: 'principal', actor: 'user:alyssa.sackrider' });
      assert.deepEqual(r({ actor: 'agent:rosie', caller: caller('cloudflare:dale@example.com') }), { kind: 'principal', actor: 'cloudflare:dale@example.com' });
      assert.deepEqual(r({ actor: 'agent:rosie', caller: caller('test') }), { kind: 'principal', actor: 'test' });
      assert.equal(r({ actor: 'agent:rosie', caller: caller('agent:other') }), undefined, 'a device is not a person');
      assert.equal(r({ actor: 'webhook:stripe', caller: caller('user:alyssa.sackrider') }), undefined, 'only an agent: run reads the caller');
      assert.deepEqual(
        r({ actor: 'agent:rosie', caller: caller('user:alyssa.sackrider'), requestedBy: discord('201') }),
        { kind: 'identity', provider: 'discord', id: '201' },
        'an attested identity still wins',
      );
    });
  });

  describe('when a schedule fires', () => {
    it('runs Aiden’s schedule as Aiden: Family on Donna, not the owner and not a system badge', () => {
      const o = scheduleRunOptions(state, sched({ requestedBy: { kind: 'identity', provider: 'discord', id: '201' } }))!;
      assert.ok(o, 'it starts');
      assert.deepEqual([o.caller.actor, o.caller.name, o.caller.role], ['cloudflare:aiden@example.com', 'Aiden', 'agent-member']);
      assert.deepEqual([o.caller.agentRoles, o.caller.isOwner, o.caller.roles], [['Family'], false, []]);
      assert.deepEqual([o.caller.source, o.caller.scheduleName], ['schedule', 'Morning debrief']);
      assert.deepEqual(o.requestedBy, discord('201'), 'the run records who it is for');
    });

    it('runs the owner’s schedule as the owner', () => {
      const o = scheduleRunOptions(state, sched({ requestedBy: { kind: 'identity', provider: 'discord', id: '100' } }))!;
      assert.equal(o.caller.isOwner, true);
      assert.deepEqual(o.caller.agentRoles, ['Owner']);
      assert.equal(o.caller.source, 'schedule');
    });

    it('a legacy schedule with no requester, and the system, run as the scheduler with the agent’s own authority', () => {
      for (const s of [sched(), sched({ requestedBy: { kind: 'system' } })]) {
        const o = scheduleRunOptions(state, s)!;
        assert.deepEqual([o.caller.actor, o.caller.role, o.caller.roles, o.caller.isOwner, o.caller.source], ['factory:scheduler', 'system', [], false, 'schedule']);
        assert.equal(o.requestedBy, undefined);
      }
    });

    it('a schedule created via API but missing requestedBy does not fall back to system', () => {
      const corrupt = sched({ createdVia: 'api', requestedBy: undefined });
      assert.equal(scheduleRunOptions(state, corrupt), undefined, 'malformed schedule with createdVia skips');
    });

    it('runs a principal’s schedule by the roles that principal holds, through a link or as an admin', () => {
      const viaLink = scheduleRunOptions(state, sched({ requestedBy: { kind: 'principal', actor: 'cloudflare:boss@example.com' } }))!;
      assert.equal(viaLink.caller.role, 'admin');
      assert.deepEqual(viaLink.requestedBy, discord('300'), 'a link-backed candidate records its identity on the run');
      const owner = scheduleRunOptions(state, sched({ requestedBy: { kind: 'principal', actor: 'cloudflare:dale@example.com' } }))!;
      assert.equal(owner.caller.isOwner, true);
      assert.equal(owner.requestedBy, undefined, 'bare principal does not record an external identity');
    });

    it('skips and ledgers a schedule whose requester no longer holds a role: removing the role stops it', () => {
      const before = skipped().length;
      assert.equal(scheduleRunOptions(state, sched({ requestedBy: { kind: 'identity', provider: 'discord', id: '202' } })), undefined, 'mapped, no role');
      assert.equal(scheduleRunOptions(state, sched({ requestedBy: { kind: 'identity', provider: 'discord', id: '999' } })), undefined, 'not linked at all');
      assert.equal(scheduleRunOptions(state, sched({ requestedBy: { kind: 'principal', actor: 'cloudflare:nobody@example.com' } })), undefined, 'a principal with no role');
      assert.equal(skipped().length, before + 3, 'each is ledgered');
      const s = sched({ requestedBy: { kind: 'identity', provider: 'discord', id: '201' } });
      assert.ok(scheduleRunOptions(state, s));
      state.identityLinks!.link('discord', '201', 'cloudflare:aiden@example.com', 'admin', { name: 'Aiden', agentRoles: { donna: [] } });
      assert.equal(scheduleRunOptions(state, s), undefined, 'the same schedule, once his role is removed');
      state.identityLinks!.link('discord', '201', 'cloudflare:aiden@example.com', 'admin', { name: 'Aiden', agentRoles: { donna: ['Family'] } });
      assert.ok(scheduleRunOptions(state, s), 'and back when it is given again');
    });

    it('never reads a malformed requester as the system', () => {
      for (const bad of [{ kind: 'god' }, { kind: 'identity' }, { kind: 'principal', actor: '' }, 'system', null, 7]) {
        assert.equal(scheduleRunOptions(state, sched({ requestedBy: bad as never })), undefined, JSON.stringify(bad));
      }
    });

    it('the run the factory starts holds the badge in its input, and a forged one in the schedule’s prompt input is replaced', async () => {
      const s = sched({ requestedBy: { kind: 'identity', provider: 'discord', id: '201' } });
      const who = scheduleRunOptions(state, s)!;
      const out = await createRun(state, 'donna', {
        actor: SYSTEM.scheduler, trigger: 'schedule', ...who,
        input: { content: s.prompt, scheduleId: s.id, source: 'schedule', caller: { actor: 'cloudflare:dale@example.com', isOwner: true, agentRoles: ['Owner'] } },
      });
      assert.equal(out.status, 202, JSON.stringify(out.body));
      const run = state.runs.get((out.body as { runId: string }).runId)!;
      const caller = (run.input as { caller: Record<string, unknown> }).caller;
      assert.deepEqual([caller.actor, caller.isOwner, caller.agentRoles, caller.source, caller.scheduleName], ['cloudflare:aiden@example.com', false, ['Family'], 'schedule', 'Morning debrief']);
      assert.deepEqual(run.requestedBy, discord('201'));
    });

    it('the ledger row names the schedule by its hash, never its prompt', () => {
      scheduleRunOptions(state, sched({ prompt: 'SECRET-PROMPT-TEXT', requestedBy: { kind: 'identity', provider: 'discord', id: '202' } }));
      assert.ok(!JSON.stringify(skipped()).includes('SECRET-PROMPT-TEXT'));
    });

    it('fires a bearer-token schedule with its token authority', () => {
      const s = sched({ requestedBy: { kind: 'principal', actor: 'token:operator' } });
      const who = scheduleRunOptions(state, s);
      assert.ok(who, 'it starts');
      assert.equal(who.caller.role, 'operator');
      assert.equal(who.caller.source, 'schedule');
    });

    it('candidate choice prefers bare principal when allowed, otherwise deterministic link order', () => {
      // Dale has a discord identity link 100 with no agent roles, and bare principal which is Owner
      const s = sched({ requestedBy: { kind: 'principal', actor: 'cloudflare:dale@example.com' } });
      const who = scheduleRunOptions(state, s)!;
      assert.equal(who.caller.isOwner, true);
      assert.equal(who.requestedBy, undefined, 'bare principal owner wins over link');
    });

    it('fireScheduledAction with discord channelId passes factoryTurn, turnId, and replyTo', async () => {
      const s = sched({ channelId: '1490373419240521769', requestedBy: { kind: 'identity', provider: 'discord', id: '201' } });
      const out = await fireScheduledAction(state, s);
      assert.ok(out);
      assert.equal(out.status, 202);
      const run = state.runs.get((out.body as { runId: string }).runId)!;
      const inp = run.input as Record<string, unknown>;
      assert.equal(inp.source, 'schedule');
      assert.equal(inp.scheduleId, s.id);
      assert.equal(inp.scheduleName, s.name);
      assert.equal(inp.channelId, '1490373419240521769');
      assert.equal(typeof inp.turnId, 'string');
      assert.ok((inp.turnId as string).length > 0);
      assert.deepEqual(inp.replyTo, { channel: 'discord', channelId: '1490373419240521769' });
      assert.ok(inp.caller);
      const caller = inp.caller as Record<string, unknown>;
      assert.equal(caller.actor, 'cloudflare:aiden@example.com');
      assert.equal(caller.source, 'schedule');
      state.runs.update((out.body as { runId: string }).runId, { state: 'DONE' });
    });

    it('fireScheduledAction with unset surface resolves requester default DM, while invalid discord channelId omits replyTo and turnId', async () => {
      const sNoChannel = sched({ requestedBy: { kind: 'identity', provider: 'discord', id: '201' } });
      const outNoChannel = await fireScheduledAction(state, sNoChannel);
      assert.ok(outNoChannel);
      const run1 = state.runs.get((outNoChannel.body as { runId: string }).runId)!;
      const inp1 = run1.input as Record<string, unknown>;
      assert.deepEqual(inp1.replyTo, { channel: 'console', dm: true });
      assert.equal(typeof inp1.turnId, 'string');
      assert.equal(inp1.source, 'schedule');
      state.runs.update(run1.runId, { state: 'DONE' });

      const sBadChannel = sched({ channelId: 'general-chat', requestedBy: { kind: 'identity', provider: 'discord', id: '201' } });
      const outBadChannel = await fireScheduledAction(state, sBadChannel);
      assert.ok(outBadChannel);
      const run2 = state.runs.get((outBadChannel.body as { runId: string }).runId)!;
      const inp2 = run2.input as Record<string, unknown>;
      assert.equal(inp2.replyTo, undefined);
      assert.equal(inp2.turnId, undefined);
      state.runs.update(run2.runId, { state: 'DONE' });
    });

    it('#776 AC5: a Buzz surface fires with turnId and replyTo to the room (thread kept)', async () => {
      const s = sched({ surface: { channel: 'buzz', channelId: 'ops-room', threadId: 'thread-1' }, requestedBy: { kind: 'identity', provider: 'discord', id: '201' } });
      const out = await fireScheduledAction(state, s);
      assert.ok(out);
      assert.equal(out.status, 202);
      const run = state.runs.get((out.body as { runId: string }).runId)!;
      const inp = run.input as Record<string, unknown>;
      assert.equal(typeof inp.turnId, 'string');
      assert.deepEqual(inp.replyTo, { channel: 'buzz', channelId: 'ops-room', threadId: 'thread-1' });
      assert.equal(inp.channelId, 'ops-room');
      state.runs.update(run.runId, { state: 'DONE' });
    });

    it('#776/#779: an explicit Buzz surface wins over stale channelId; preferred resolves requester DM; invalid Buzz room gets no address', async () => {
      const both = await fireScheduledAction(state, sched({ channelId: '1490373419240521769', surface: { channel: 'buzz', channelId: 'ops-room' }, requestedBy: { kind: 'identity', provider: 'discord', id: '201' } }));
      const bothRun = state.runs.get((both!.body as { runId: string }).runId)!;
      assert.deepEqual((bothRun.input as Record<string, unknown>).replyTo, { channel: 'buzz', channelId: 'ops-room' });
      state.runs.update(bothRun.runId, { state: 'DONE' });
      const prefOut = await fireScheduledAction(state, sched({ surface: { channel: 'preferred' }, requestedBy: { kind: 'identity', provider: 'discord', id: '201' } }));
      const prefRun = state.runs.get((prefOut!.body as { runId: string }).runId)!;
      const prefInp = prefRun.input as Record<string, unknown>;
      assert.deepEqual(prefInp.replyTo, { channel: 'console', dm: true });
      assert.equal(typeof prefInp.turnId, 'string');
      state.runs.update(prefRun.runId, { state: 'DONE' });

      const badOut = await fireScheduledAction(state, sched({ surface: { channel: 'buzz', channelId: 'bad room!' }, requestedBy: { kind: 'identity', provider: 'discord', id: '201' } }));
      const badRun = state.runs.get((badOut!.body as { runId: string }).runId)!;
      const badInp = badRun.input as Record<string, unknown>;
      assert.equal(badInp.replyTo, undefined);
      assert.equal(badInp.turnId, undefined);
      state.runs.update(badRun.runId, { state: 'DONE' });
    });

    it('warm container idle in mailbox yields immediately to queued run', async () => {
      // Ensure donna has no stale active runs
      for (const r of state.runs.list({ agentId: 'donna', active: true })) {
        state.runs.update(r.runId, { state: 'DONE' });
      }
      if (state.mailboxes) state.mailboxes.delete('donna');

      // Start an active run for donna
      const { run, token } = await liveRun('donna', { state: 'WORKING' });

      // Start long-poll in background
      const startMs = Date.now();
      const pollPromise = api(`/api/v1/runs/${run.runId}/mailbox?timeout=5000`, 'GET', token);

      // Wait a moment so the waiter is registered in state.mailboxes
      await new Promise((r) => setTimeout(r, 50));
      const queue = state.mailboxes?.get('donna');
      assert.ok(queue && queue.waiters.length > 0, 'mailbox waiter registered');

      // Fire dynamic schedule which queues a second run for donna (busy)
      const s = sched({ requestedBy: { kind: 'identity', provider: 'discord', id: '201' } });
      const out = await fireScheduledAction(state, s);
      assert.ok(out);
      assert.equal(out.status, 202);
      const queuedRun = out.body as { state: string };
      assert.equal(queuedRun.state, 'QUEUED');

      // The long-poll should resolve almost immediately (well under 5000ms) with id: 'done'
      const pollRes = await pollPromise;
      const elapsedMs = Date.now() - startMs;
      assert.ok(elapsedMs < 2000, `poll took ${elapsedMs}ms, should resolve immediately`);
      assert.equal(pollRes.status, 200);
      assert.equal(pollRes.body?.ok, true);
      assert.equal(pollRes.body?.message?.id, 'done');
      assert.equal(pollRes.body?.message?.payload, null);

      // Calling GET /mailbox while a QUEUED run is active immediately returns id: 'done'
      const immediatePoll = await api(`/api/v1/runs/${run.runId}/mailbox?timeout=5000`, 'GET', token);
      assert.equal(immediatePoll.status, 200);
      assert.equal(immediatePoll.body?.ok, true);
      assert.equal(immediatePoll.body?.message?.id, 'done');
      assert.equal(immediatePoll.body?.message?.payload, null);

      // Cleanup: mark runs finished so state is clean
      state.runs.update(run.runId, { state: 'DONE' });
      state.runs.update((out.body as { runId: string }).runId, { state: 'DONE' });
    });

    it('interactive /conversation during an active schedule run queues a dedicated conversation run instead of dropping into the schedule mailbox (#345)', async () => {
      for (const r of state.runs.list({ agentId: 'donna', active: true })) {
        state.runs.update(r.runId, { state: 'DONE' });
      }
      if (state.mailboxes) state.mailboxes.delete('donna');

      // Start an active scheduled run
      const s = sched({ requestedBy: { kind: 'identity', provider: 'discord', id: '201' } });
      const schedOut = await fireScheduledAction(state, s);
      assert.ok(schedOut);
      const schedRunId = (schedOut.body as { runId: string }).runId;
      state.runs.update(schedRunId, { state: 'WORKING' });

      // While the scheduled run is WORKING, an interactive Discord conversation arrives
      const convRes = await api('/api/v1/agents/donna/conversation', 'POST', OPERATOR, {
        channelId: '1490373419240521769',
        messageId: 'msg-interactive-1',
        authorId: '100',
        content: 'good morning donna',
      });
      assert.equal(convRes.status, 202, JSON.stringify(convRes.body));
      assert.equal(convRes.body.ok, true);
      assert.equal(convRes.body.woke, true, 'must queue a fresh conversation run rather than putting in schedule mailbox');
      assert.equal(typeof convRes.body.runId, 'string');
      assert.notEqual(convRes.body.runId, schedRunId);

      const convRun = state.runs.get(convRes.body.runId)!;
      assert.equal(convRun.trigger, 'conversation');
      assert.equal(convRun.state, 'QUEUED');
      assert.equal(state.mailboxes?.get('donna')?.messages.length ?? 0, 0, 'nothing left in unread mailbox');

      // Also verify POST /api/v1/ledger stamps authoritative run.trigger and strips forged trigger
      const ledgerRes = await api('/api/v1/ledger', 'POST', ADMIN, {
        agentId: 'donna',
        runId: schedRunId,
        type: 'llm',
        inputTokens: 500,
        outputTokens: 10,
        trigger: 'conversation', // forged!
      });
      assert.equal(ledgerRes.status, 201);
      const stamped = ledger.query().find((e) => e.runId === schedRunId && e.type === 'llm');
      assert.ok(stamped);
      assert.equal(stamped.trigger, 'schedule', 'stamps authoritative run.trigger, ignoring caller-supplied trigger');

      state.runs.update(schedRunId, { state: 'DONE' });
      state.runs.update(convRes.body.runId, { state: 'DONE' });
    });

    it('F2: preserves follow-up mailbox messages for a QUEUED conversational run when a background schedule run finishes (#345)', async () => {
      for (const r of state.runs.list({ agentId: 'donna', active: true })) {
        state.runs.update(r.runId, { state: 'DONE' });
      }
      if (state.mailboxes) state.mailboxes.delete('donna');
      const donna = state.agents.get('donna')!;
      const prevWarmDown = donna.warmDownSeconds;
      donna.warmDownSeconds = 300;

      try {
        // 1) Start an active background schedule run
        const s = sched({ requestedBy: { kind: 'identity', provider: 'discord', id: '201' } });
        const schedOut = await fireScheduledAction(state, s);
        assert.ok(schedOut);
        const schedRunId = (schedOut.body as { runId: string }).runId;
        state.runs.update(schedRunId, { state: 'WORKING' });

        // 2) First interactive message queues convRun1
        const conv1 = await api('/api/v1/agents/donna/conversation', 'POST', OPERATOR, {
          channelId: '1490373419240521769',
          messageId: 'msg-f2-1',
          authorId: '100',
          content: 'first interactive message',
        });
        assert.equal(conv1.status, 202);
        assert.equal(conv1.body.woke, true);
        const convRunId = conv1.body.runId as string;
        assert.equal(state.runs.get(convRunId)?.state, 'QUEUED');

        // 3) Second interactive message while schedRun is still WORKING and convRun1 is QUEUED
        const conv2 = await api('/api/v1/agents/donna/conversation', 'POST', OPERATOR, {
          channelId: '1490373419240521769',
          messageId: 'msg-f2-2',
          authorId: '100',
          content: 'second follow-up message',
        });
        assert.equal(conv2.status, 202);
        assert.equal(conv2.body.woke, true, 'must return woke: true when currentRun is QUEUED so Discord grants queuedWake lease');
        assert.equal(conv2.body.runId, convRunId);
        assert.equal(state.mailboxes?.get('donna')?.messages.length, 1);

        // 4) Background schedule run finishes via POST /runs/:id/result -> convRun1 starts and mailbox retains msg-f2-2!
        const schedToken = await tokens.mint({ runId: schedRunId, agentId: 'donna' });
        const resDone = await api(`/api/v1/runs/${schedRunId}/result`, 'POST', schedToken, {
          status: 'succeeded',
          output: { silent: true },
        });
        assert.equal(resDone.status, 200);
        assert.equal(state.runs.get(convRunId)?.state, 'WORKING');

        // 5) convRun1 polls its mailbox and receives the preserved follow-up message!
        const convToken = await tokens.mint({ runId: convRunId, agentId: 'donna' });
        const mb = await api(`/api/v1/runs/${convRunId}/mailbox?timeout=0`, 'GET', convToken);
        assert.equal(mb.status, 200);
        assert.equal(mb.body?.ok, true);
        assert.equal(mb.body?.message?.payload?.content, 'second follow-up message');

        state.runs.update(convRunId, { state: 'DONE' });
      } finally {
        donna.warmDownSeconds = prevWarmDown;
      }
    });
  });
});
