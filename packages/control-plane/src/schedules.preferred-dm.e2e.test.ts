// #779 (GAP-378 / TSK-468; §6.6 AM2, §6.10 E3, schedules): a scheduled job with no delivery surface (unset or
// `preferred`) resolves the requester's preferred DM channel at firing time (Discord DM, Buzz DM, Console DM, or
// custom private_dm surface), follows subsequent preference changes without editing the schedule, records
// SCHEDULE_DELIVERY_UNAVAILABLE without posting to any group when no target exists, and lets explicit surfaces win.
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { ApprovalStore, FileDocBackend, GrantStore, IdentityLinkStore, PrincipalStore, type GrantsDoc, type PrincipalsDoc } from '@beercanlabs/factory-bouncer';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { FileConfigBackend, VersionedConfigStore } from '@beercanlabs/factory-registrar';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { ScheduleStore, type ScheduledAction } from '@beercanlabs/factory-timekeeper';
import { createFactoryServer, type FactoryState } from './app.js';
import { DmSurfaceRegistry, buzzDmAdapter, consoleDmAdapter, discordDmAdapter } from './dm-surfaces.js';
import { fireScheduledAction } from './schedules.js';

const ADMIN = 'admin-sched-pref-dm';
const DALE_TOKEN = 'dale-sched-pref-dm';
const SHA = '9'.repeat(40);
const DISCORD_USER_DALE = '470400107028938752';
const DISCORD_GROUP_CHANNEL = '1490373419240521769';
const BUZZ_PK_DALE = '7e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e';
const BUZZ_GROUP_ROOM = 'ops-room';
const BOT_VALUE = ['sched', 'pref', 'dm', 'token', '0123456789'].join('-');
const SECRET_PROMPT = 'Check Dale private balance and overnight spend';

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('no port');
  return a.port;
}

describe('#779 scheduled jobs with unset/preferred surface deliver to user preferred DM', { concurrency: false }, () => {
  let dir: string;
  let discordApi: http.Server;
  let egressApi: http.Server;
  let cp: http.Server;
  let base = '';
  let egressBase = '';
  let discordPort = 0;
  let state: FactoryState;
  const runTokens = new RunTokens('sched-pref-dm-e2e-run-token-key-0123456789abcdef');
  const discordCalls: Array<{ url: string; body: any }> = [];
  const buzzDmCalls: Array<{ path: string; body: any }> = [];
  const buzzGroupPosts: Array<{ path: string; body: any }> = [];

  const api = async (path: string, method = 'GET', token?: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined || method === 'GET' ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-sched-pref-dm-'));

    discordApi = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        discordCalls.push({ url: req.url ?? '', body: raw ? JSON.parse(raw) : undefined });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(req.url === '/users/@me/channels' ? { id: '888000111222333', type: 1 } : { id: 'dm-msg-1' }));
      });
    });
    discordPort = await listen(discordApi);

    egressApi = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const body = raw ? JSON.parse(raw) : undefined;
        if (req.url === '/buzz/dm') buzzDmCalls.push({ path: req.url, body });
        else buzzGroupPosts.push({ path: req.url ?? '', body });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, id: 'buzz-dm-ev-1', channelId: 'dm-room-1' }));
      });
    });
    const egressPort = await listen(egressApi);
    egressBase = `http://127.0.0.1:${egressPort}`;

    const principals = await PrincipalStore.open(new FileDocBackend<PrincipalsDoc>(join(dir, 'principals')));
    await principals.create({ id: 'user:dale', displayName: 'Dale', emails: ['dale@example.com'], by: 'test' });
    const grants = await GrantStore.open(new FileDocBackend<GrantsDoc>(join(dir, 'grants')));
    await grants.grant({ subject: 'user:dale', scope: { kind: 'agent', id: 'ada' }, role: 'content-owner', by: 'test', granterIsAdmin: true });

    state = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger: new MemoryLedger(),
      auth: {
        name: 'composite-sched-pref-dm',
        async verify(authorization?: string) {
          if (authorization === `Bearer ${DALE_TOKEN}`) return { ok: true, principal: { actor: 'user:dale', roles: ['admin', 'operator'] } };
          return bearerAuth([{ name: 'admin', token: ADMIN, roles: ['admin'] }]).verify(authorization);
        },
      },
      version: '0.1.0',
      providers: [envProvider({ ADA_DISCORD_BOT_TOKEN: BOT_VALUE })],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens,
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      resolveCommit: async () => SHA,
      secretValues: new Set(),
      idleMs: 0,
      defaultModel: 'test-model',
      idleTimers: new Map(),
      principals,
      grants,
      identityLinks: new IdentityLinkStore(join(dir, 'links')),
      schedules: new ScheduleStore(),
      discordApiBase: `http://127.0.0.1:${discordPort}`,
      gatekeeperEgressUrl: egressBase,
    } as unknown as FactoryState;
    state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
    cp = createFactoryServer(state);
    const port = await listen(cp);
    base = `http://127.0.0.1:${port}`;

    const reg = await api('/api/v1/registry/agents', 'POST', ADMIN, {
      repo: 'https://github.com/beercanlabs/SM-ada',
      commit: SHA,
      cartridge: { memory: { archetype: 'personal-assistant' }, id: 'ada', name: 'Ada' },
    });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    assert.equal((await api('/api/v1/agents/ada/policy', 'PUT', ADMIN, { routes: ['models', 'buzz'], budgetUsd: { perDay: 10 } })).status, 200);
  });

  beforeEach(async () => {
    for (const r of state.runs.list({ agentId: 'ada', active: true })) {
      state.runs.update(r.runId, { state: 'SUCCEEDED' });
    }
    state.mailboxes?.delete('ada');
    state.schedules = new ScheduleStore();
    state.ledger = new MemoryLedger();
    state.dmSurfaces = undefined;
    discordCalls.length = 0;
    buzzDmCalls.length = 0;
    buzzGroupPosts.length = 0;
    // Reset links for user:dale to both Discord and Buzz
    for (const l of state.identityLinks!.list()) {
      state.identityLinks!.unlink(l.provider, l.id);
    }
    state.identityLinks!.link('discord', DISCORD_USER_DALE, 'user:dale', 'admin', { name: 'Dale' });
    state.identityLinks!.link('buzz', BUZZ_PK_DALE, 'user:dale', 'admin', { name: 'Dale' });
  });

  after(() => {
    cp.close();
    discordApi.close();
    egressApi.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function setPreferredViaWake(surface: string) {
    for (const r of state.runs.list({ agentId: 'ada', active: true })) {
      state.runs.update(r.runId, { state: 'SUCCEEDED' });
    }
    state.mailboxes?.delete('ada');
    const ag = state.agents.get('ada');
    if (ag) ag.state = 'SLEEPING';
    const woke = await api('/api/v1/agents/ada/wake', 'POST', DALE_TOKEN, {
      input: { messageId: `pref-${surface}`, content: `DM me on ${surface}`, replyTo: { channel: 'console' } },
    });
    assert.ok(woke.status === 202 || woke.status === 200, JSON.stringify(woke.body));
    const runId = woke.body.runId as string;
    const tok = await runTokens.mint({ runId, agentId: 'ada' });
    const put = await api(`/api/v1/runs/${runId}/preferred-dm`, 'PUT', tok, { surface });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    state.runs.update(runId, { state: 'SUCCEEDED' });
  }

  async function deliverRunReply(runId: string, replyText: string) {
    const run = state.runs.get(runId)!;
    const inp = run.input as { replyTo?: { channel?: string; dm?: boolean } };
    assert.ok(inp.replyTo?.dm === true, 'expected DM replyTo');
    const tok = await runTokens.mint({ runId, agentId: 'ada' });
    const dmRes = await api(`/api/v1/runs/${runId}/dm`, 'POST', tok, {
      surface: inp.replyTo.channel,
      content: replyText,
    });
    state.runs.update(runId, { state: 'SUCCEEDED' });
    return dmRes;
  }

  it('AC1 & AC2: unset/preferred schedule delivers to stored preferred DM (Discord -> Buzz -> Console) and follows preference changes without editing schedule', async () => {
    // 1. Set preferred DM to Discord (#778)
    await setPreferredViaWake('discord');

    // Create a schedule with NO surface (defaults to preferred)
    const created = await api('/api/v1/schedules', 'POST', DALE_TOKEN, {
      agentId: 'ada',
      name: 'Morning briefing',
      cron: '0 6 * * *',
      prompt: SECRET_PROMPT,
    });
    assert.equal(created.status, 200);
    const sched = created.body.schedule as ScheduledAction;
    assert.deepEqual(sched.surface, { channel: 'preferred' });

    // Fire 1: delivers to Dale's Discord DM (type 1), zero group posts
    const fire1 = await fireScheduledAction(state, sched);
    assert.ok(fire1 && fire1.status === 202);
    const run1Id = (fire1.body as { runId: string }).runId;
    const inp1 = state.runs.get(run1Id)!.input as Record<string, any>;
    assert.equal(typeof inp1.turnId, 'string');
    assert.deepEqual(inp1.replyTo, { channel: 'discord', dm: true });
    assert.equal(inp1.channelId, undefined);

    const dm1 = await deliverRunReply(run1Id, 'Discord DM briefing');
    assert.equal(dm1.status, 200);
    assert.equal(dm1.body.delivered, 'discord');
    assert.equal(discordCalls[0].url, '/users/@me/channels');
    assert.equal(discordCalls[0].body.recipient_id, DISCORD_USER_DALE);
    assert.equal(discordCalls[1].url, '/channels/888000111222333/messages');
    assert.equal(discordCalls[1].body.content, 'Discord DM briefing');
    assert.equal(buzzGroupPosts.length, 0);

    // 2. AC2: User changes preferred DM to Buzz (#777) — schedule itself is NEVER touched
    await setPreferredViaWake('buzz');
    const savedBefore = JSON.stringify(state.schedules!.get(sched.id));

    const fire2 = await fireScheduledAction(state, state.schedules!.get(sched.id)!);
    assert.ok(fire2 && fire2.status === 202);
    const run2Id = (fire2.body as { runId: string }).runId;
    const inp2 = state.runs.get(run2Id)!.input as Record<string, any>;
    assert.deepEqual(inp2.replyTo, { channel: 'buzz', dm: true });

    const dm2 = await deliverRunReply(run2Id, 'Buzz DM briefing');
    assert.equal(dm2.status, 200);
    assert.equal(dm2.body.delivered, 'buzz');
    assert.equal(buzzDmCalls.length, 1);
    assert.equal(buzzDmCalls[0].body.content, 'Buzz DM briefing');
    assert.equal(buzzGroupPosts.length, 0, 'never posts to a Buzz group');
    assert.equal(JSON.stringify(state.schedules!.get(sched.id)), savedBefore, 'schedule record untouched');

    // 3. AC2: User changes preferred DM to Console (#781) — next firing goes to Console DM
    await setPreferredViaWake('console');
    const fire3 = await fireScheduledAction(state, state.schedules!.get(sched.id)!);
    assert.ok(fire3 && fire3.status === 202);
    const run3Id = (fire3.body as { runId: string }).runId;
    assert.deepEqual((state.runs.get(run3Id)!.input as Record<string, any>).replyTo, { channel: 'console', dm: true });

    const dm3 = await deliverRunReply(run3Id, 'Console DM briefing');
    assert.equal(dm3.status, 200);
    assert.equal(dm3.body.delivered, 'console');
    const unread = await api('/api/v1/me/unread', 'GET', DALE_TOKEN);
    assert.equal(unread.status, 200);
    assert.equal(unread.body.total, 1);

    const dmSentRows = state.ledger.query({ agent: 'ada' }).filter((e) => e.action === 'DM_SENT');
    assert.deepEqual(
      dmSentRows.map((r) => r.surface),
      ['discord', 'buzz', 'console'],
    );
  });

  it('AC3: with no stored preference and no default target (or unreachable preference), run executes with no group post and ledgers SCHEDULE_DELIVERY_UNAVAILABLE', async () => {
    // 1. No preference stored and zero reachable DM surfaces
    const dale = state.principals!.get('user:dale')!;
    delete dale.preferredDm;
    state.dmSurfaces = new DmSurfaceRegistry();

    const sched: ScheduledAction = {
      id: 'sched-no-target',
      agentId: 'ada',
      name: 'Silent check',
      cron: '0 7 * * *',
      prompt: SECRET_PROMPT,
      enabled: true,
      surface: { channel: 'preferred' },
      createdAt: new Date().toISOString(),
      requestedBy: { kind: 'principal', actor: 'user:dale' },
    };
    state.schedules!.save(sched);

    const fired = await fireScheduledAction(state, sched);
    assert.ok(fired && fired.status === 202, 'run still executes');
    const runId = (fired.body as { runId: string }).runId;
    const inp = state.runs.get(runId)!.input as Record<string, any>;
    assert.equal(inp.replyTo, undefined, 'nothing posted to any group');
    assert.equal(inp.turnId, undefined);
    assert.equal(discordCalls.length, 0);
    assert.equal(buzzDmCalls.length, 0);
    assert.equal(buzzGroupPosts.length, 0);

    const unavail = state.ledger.query({ agent: 'ada' }).filter((e) => e.action === 'SCHEDULE_DELIVERY_UNAVAILABLE');
    assert.equal(unavail.length, 1);
    assert.ok(!JSON.stringify(unavail).includes(SECRET_PROMPT), 'never logs prompt text');
    state.runs.update(runId, { state: 'SUCCEEDED' });

    // 2. Stored preference is unlinked/unreachable -> does NOT fall back to another surface or group, ledgers SCHEDULE_DELIVERY_UNAVAILABLE
    state.dmSurfaces = undefined;
    await setPreferredViaWake('buzz');
    state.identityLinks!.unlink('buzz', BUZZ_PK_DALE);

    const firedUnlinked = await fireScheduledAction(state, sched);
    assert.ok(firedUnlinked && firedUnlinked.status === 202);
    const run2Id = (firedUnlinked.body as { runId: string }).runId;
    const inp2 = state.runs.get(run2Id)!.input as Record<string, any>;
    assert.equal(inp2.replyTo, undefined);
    assert.equal(inp2.turnId, undefined);
    assert.equal(state.ledger.query({ agent: 'ada' }).filter((e) => e.action === 'SCHEDULE_DELIVERY_UNAVAILABLE').length, 2);
    state.runs.update(run2Id, { state: 'SUCCEEDED' });
  });

  it('AC4: explicit Discord or Buzz surface ignores the user preferred DM', async () => {
    await setPreferredViaWake('console');

    const explicitDiscord: ScheduledAction = {
      id: 'sched-explicit-discord',
      agentId: 'ada',
      name: 'Channel post',
      cron: '0 8 * * *',
      prompt: 'Post to channel',
      enabled: true,
      surface: { channel: 'discord', channelId: DISCORD_GROUP_CHANNEL },
      createdAt: new Date().toISOString(),
      requestedBy: { kind: 'principal', actor: 'user:dale' },
    };
    const outDiscord = await fireScheduledAction(state, explicitDiscord);
    assert.ok(outDiscord && outDiscord.status === 202);
    const runD = state.runs.get((outDiscord.body as { runId: string }).runId)!;
    assert.deepEqual((runD.input as Record<string, any>).replyTo, { channel: 'discord', channelId: DISCORD_GROUP_CHANNEL });
    state.runs.update(runD.runId, { state: 'SUCCEEDED' });

    const explicitBuzz: ScheduledAction = {
      id: 'sched-explicit-buzz',
      agentId: 'ada',
      name: 'Buzz room post',
      cron: '0 9 * * *',
      prompt: 'Post to Buzz room',
      enabled: true,
      surface: { channel: 'buzz', channelId: BUZZ_GROUP_ROOM },
      createdAt: new Date().toISOString(),
      requestedBy: { kind: 'principal', actor: 'user:dale' },
    };
    const outBuzz = await fireScheduledAction(state, explicitBuzz);
    assert.ok(outBuzz && outBuzz.status === 202);
    const runB = state.runs.get((outBuzz.body as { runId: string }).runId)!;
    assert.deepEqual((runB.input as Record<string, any>).replyTo, { channel: 'buzz', channelId: BUZZ_GROUP_ROOM });
    state.runs.update(runB.runId, { state: 'SUCCEEDED' });

    assert.equal(state.ledger.query({ agent: 'ada' }).filter((e) => e.action === 'SCHEDULE_DELIVERY_UNAVAILABLE').length, 0);
  });
});
