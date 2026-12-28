// #778 (GAP-376 / TSK-466; AM2, S1, identity/Bouncer): principal preferred DM storage, APIs, order, cross-agent reuse, and refusals.
import { describe, it, before, after } from 'node:test';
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
import { createFactoryServer, type FactoryState } from './app.js';
import { DmSurfaceRegistry, buzzDmAdapter, consoleDmAdapter, discordDmAdapter } from './dm-surfaces.js';
import { ownerContactsFor } from './owner-contacts.js';

const ADMIN = 'admin-pref-dm';
const DALE_TOKEN = 'dale-pref-dm';
const DALE_CF = 'dale-cf-pref-dm';
const ALICE_TOKEN = 'alice-pref-dm';
const SHA = '8'.repeat(40);
const DISCORD_ID_DALE = '470400107028938752';
const BUZZ_PK_DALE = '7e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e';
const BOT_VALUE = ['pref', 'dm', 'discord', 'token', '0123456789'].join('-');

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('no port');
  return a.port;
}

describe('Preferred DM principal record, API, order, cross-agent reuse, and refusals (#778)', { concurrency: false }, () => {
  let dir: string;
  let discordApi: http.Server;
  let discordPort = 0;
  let cp: http.Server;
  let base = '';
  let state: FactoryState;
  let runTokens: RunTokens;
  const discordCalls: Array<{ url: string; body: any }> = [];
  const fakeSmsSent: Array<{ actor: string; agentId: string; content: string }> = [];

  const api = async (path: string, method = 'GET', token?: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined || method === 'GET' ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  async function bootServer(existing?: {
    agents?: FactoryState['agents'];
    policies?: PolicyStore;
    configs?: VersionedConfigStore;
    ledger?: MemoryLedger;
    links?: IdentityLinkStore;
  }): Promise<{ server: http.Server; st: FactoryState; url: string }> {
    const principals = await PrincipalStore.open(new FileDocBackend<PrincipalsDoc>(join(dir, 'principals')));
    if (!principals.get('user:dale')) {
      await principals.create({ id: 'user:dale', displayName: 'Dale', emails: ['dale@example.com'], by: 'test' });
    }
    if (!principals.get('user:alice')) {
      await principals.create({ id: 'user:alice', displayName: 'Alice', emails: ['alice@example.com'], by: 'test' });
    }
    const grants = await GrantStore.open(new FileDocBackend<GrantsDoc>(join(dir, 'grants')));
    if (!grants.list({ scopeKind: 'agent', scopeId: 'ada' }).length) {
      await grants.grant({ subject: 'user:dale', scope: { kind: 'agent', id: 'ada' }, role: 'content-owner', by: 'test', granterIsAdmin: true });
    }

    const st = {
      agents: existing?.agents ?? new Map(),
      registryDir: join(dir, 'registry'),
      ledger: existing?.ledger ?? new MemoryLedger(),
      auth: {
        name: 'composite-pref-dm',
        async verify(authorization?: string) {
          if (authorization === `Bearer ${DALE_TOKEN}`) return { ok: true, principal: { actor: 'user:dale', roles: ['admin', 'operator'] } };
          if (authorization === `Bearer ${DALE_CF}`) return { ok: true, principal: { actor: 'cloudflare:dale@example.com', roles: ['operator'] } };
          if (authorization === `Bearer ${ALICE_TOKEN}`) return { ok: true, principal: { actor: 'user:alice', roles: ['operator'] } };
          return bearerAuth([{ name: 'admin', token: ADMIN, roles: ['admin'] }]).verify(authorization);
        },
      },
      version: '0.1.0',
      providers: [envProvider({ ADA_DISCORD_BOT_TOKEN: BOT_VALUE, ECHO_DISCORD_BOT_TOKEN: BOT_VALUE })],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens,
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      approvals: new ApprovalStore(),
      policies: existing?.policies ?? new PolicyStore(),
      spend: new SpendTracker(),
      resolveCommit: async () => SHA,
      secretValues: new Set(),
      idleMs: 0,
      defaultModel: 'test-model',
      idleTimers: new Map(),
      principals,
      grants,
      identityLinks: existing?.links ?? new IdentityLinkStore(join(dir, 'links')),
      discordApiBase: `http://127.0.0.1:${discordPort}`,
    } as unknown as FactoryState;
    st.configs = existing?.configs ?? (await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config'))));
    const server = createFactoryServer(st);
    const port = await listen(server);
    return { server, st, url: `http://127.0.0.1:${port}` };
  }

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-pref-dm-'));
    runTokens = new RunTokens('pref-dm-e2e-run-token-key-0123456789abcdef');
    discordApi = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        discordCalls.push({ url: req.url ?? '', body: raw ? JSON.parse(raw) : undefined });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(req.url === '/users/@me/channels' ? { id: '777000111222334', type: 1 } : { id: '99' }));
      });
    });
    discordPort = await listen(discordApi);
    const booted = await bootServer();
    cp = booted.server;
    state = booted.st;
    base = booted.url;

    const regAda = await api('/api/v1/registry/agents', 'POST', ADMIN, {
      repo: 'https://github.com/beercanlabs/SM-ada',
      commit: SHA,
      cartridge: { memory: { archetype: 'personal-assistant' }, id: 'ada', name: 'Ada' },
    });
    assert.equal(regAda.status, 201, JSON.stringify(regAda.body));

    const regEcho = await api('/api/v1/registry/agents', 'POST', ADMIN, {
      repo: 'https://github.com/beercanlabs/SM-echo',
      commit: SHA,
      cartridge: { memory: { archetype: 'purpose-built' }, id: 'echo', name: 'Echo' },
    });
    assert.equal(regEcho.status, 201, JSON.stringify(regEcho.body));
    assert.equal((await api('/api/v1/agents/echo/owners', 'PUT', ADMIN, { owners: ['user:dale'] })).status, 200);
    assert.equal((await api('/api/v1/agents/ada/policy', 'PUT', ADMIN, { routes: ['models'], budgetUsd: { perDay: 10 } })).status, 200);
    assert.equal((await api('/api/v1/agents/echo/policy', 'PUT', ADMIN, { routes: ['models'], budgetUsd: { perDay: 10 } })).status, 200);
  });

  after(() => {
    cp.close();
    discordApi.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function wakeRun(agentId: string, token: string, input: Record<string, unknown> = { messageId: 'm1', content: 'hi' }) {
    const existing = state.runs.list?.().filter((r) => r.agentId === agentId && r.state !== 'SUCCEEDED' && r.state !== 'FAILED') ?? [];
    for (const r of existing) state.runs.update(r.runId, { state: 'SUCCEEDED' });
    const ag = state.agents.get(agentId);
    if (ag) ag.state = 'SLEEPING';
    const r = await api(`/api/v1/agents/${agentId}/wake`, 'POST', token, { input });
    assert.ok(r.status === 202 || r.status === 200, JSON.stringify(r.body));
    const runId = r.body.runId as string;
    const runToken = await runTokens.mint({ runId, agentId });
    return { runId, runToken };
  }

  it('AC7: when nothing is stored, default follows fixed factory order (discord, buzz, console, custom), or none when zero surfaces are reachable', async () => {
    const run = await wakeRun('ada', DALE_TOKEN);

    // No links yet -> only console reachable
    const onlyConsole = await api(`/api/v1/runs/${run.runId}/preferred-dm`, 'GET', run.runToken);
    assert.equal(onlyConsole.status, 200);
    assert.equal(onlyConsole.body.stored, null);
    assert.equal(onlyConsole.body.default, 'console');
    assert.equal(onlyConsole.body.effective, 'console');
    assert.deepEqual(onlyConsole.body.available, ['console']);

    // Link Buzz -> Buzz before Console
    state.identityLinks!.link('buzz', BUZZ_PK_DALE, 'user:dale', 'admin', { name: 'Dale' });
    const withBuzz = await api(`/api/v1/runs/${run.runId}/preferred-dm`, 'GET', run.runToken);
    assert.deepEqual(withBuzz.body.available, ['buzz', 'console']);
    assert.equal(withBuzz.body.default, 'buzz');
    assert.equal(withBuzz.body.effective, 'buzz');

    // Link Discord -> Discord before Buzz before Console
    state.identityLinks!.link('discord', DISCORD_ID_DALE, 'cloudflare:dale@example.com', 'admin', { name: 'Dale' });
    const withDiscord = await api(`/api/v1/runs/${run.runId}/preferred-dm`, 'GET', run.runToken);
    assert.deepEqual(withDiscord.body.available, ['discord', 'buzz', 'console']);
    assert.equal(withDiscord.body.default, 'discord');
    assert.equal(withDiscord.body.effective, 'discord');

    // Empty registry (zero reachable DM-capable surfaces) -> default & effective are `none`
    const savedReg = state.dmSurfaces;
    state.dmSurfaces = new DmSurfaceRegistry();
    try {
      const noneRes = await api(`/api/v1/runs/${run.runId}/preferred-dm`, 'GET', run.runToken);
      assert.equal(noneRes.status, 200);
      assert.equal(noneRes.body.default, 'none');
      assert.equal(noneRes.body.effective, 'none');
      assert.deepEqual(noneRes.body.available, []);
    } finally {
      state.dmSurfaces = savedReg;
    }
  });

  it('AC1/AC2/AC5/AC6: saves preferredDm on principal record (via email alias too), overwrites old value, writes PREFERRED_DM_SET, persists across restart, and shares across agents', async () => {
    const runCf = await wakeRun('ada', DALE_CF, {
      messageId: 'm-set-1',
      content: 'DM me on Buzz',
      replyTo: { channel: 'console' },
    });

    // Rejects person/to/actor parameter on PUT (AC 2: verified caller only)
    for (const key of ['to', 'actor', 'person', 'principalId', 'user']) {
      const bad = await api(`/api/v1/runs/${runCf.runId}/preferred-dm`, 'PUT', runCf.runToken, { surface: 'buzz', [key]: 'user:alice' });
      assert.equal(bad.status, 400, key);
      assert.equal(bad.body.error, 'person_parameter_forbidden');
    }

    // Save `buzz` (even mixed-case) -> stored canonically as `buzz` on `user:dale`, ledgers PREFERRED_DM_SET with no content
    const setBuzz = await api(`/api/v1/runs/${runCf.runId}/preferred-dm`, 'PUT', runCf.runToken, { surface: 'Buzz' });
    assert.equal(setBuzz.status, 200, JSON.stringify(setBuzz.body));
    assert.equal(setBuzz.body.stored?.surface, 'buzz');
    assert.equal(setBuzz.body.stored?.setVia, 'console');
    assert.ok(Date.parse(setBuzz.body.stored?.setAt) > 0);
    assert.equal(setBuzz.body.effective, 'buzz');
    assert.equal(state.principals!.get('user:dale')?.preferredDm?.surface, 'buzz');

    // Another agent (`echo`) sees the exact same saved `preferredDm` via GET and ownerContactsFor (AC 6)
    const echoRun = await wakeRun('echo', DALE_TOKEN);
    const echoGet = await api(`/api/v1/runs/${echoRun.runId}/preferred-dm`, 'GET', echoRun.runToken);
    assert.equal(echoGet.status, 200);
    assert.equal(echoGet.body.stored?.surface, 'buzz');
    assert.equal(echoGet.body.effective, 'buzz');
    assert.equal(ownerContactsFor(state, 'echo')[0]?.preferredDm, 'buzz');

    // Overwrite `buzz` -> `discord` (AC 5); second agent delivers via Discord automatically
    const overwrite = await api(`/api/v1/runs/${runCf.runId}/preferred-dm`, 'PUT', runCf.runToken, { surface: 'discord' });
    assert.equal(overwrite.status, 200);
    assert.equal(overwrite.body.stored?.surface, 'discord');
    assert.equal(state.principals!.get('user:dale')?.preferredDm?.surface, 'discord');

    const beforeDiscord = discordCalls.length;
    const dmViaEcho = await api(`/api/v1/runs/${echoRun.runId}/dm`, 'POST', echoRun.runToken, { content: 'cross-agent follow-up' });
    assert.equal(dmViaEcho.status, 200, JSON.stringify(dmViaEcho.body));
    assert.equal(dmViaEcho.body.delivered, 'discord');
    assert.equal(discordCalls[beforeDiscord].body.recipient_id, DISCORD_ID_DALE);

    // Check ledger has two PREFERRED_DM_SET rows and zero prompt/DM content
    const rows = state.ledger.query({ agent: 'ada' }).filter((e) => e.action === 'PREFERRED_DM_SET');
    assert.equal(rows.length, 2);
    assert.deepEqual(
      rows.map((r) => ({ principalId: r.principalId, surface: r.surface, provider: r.provider })),
      [
        { principalId: 'user:dale', surface: 'buzz', provider: 'console' },
        { principalId: 'user:dale', surface: 'discord', provider: 'console' },
      ],
    );
    const ledgerDump = JSON.stringify(state.ledger.query({ agent: 'ada' }));
    assert.ok(!ledgerDump.includes('DM me on Buzz'));
    assert.ok(!ledgerDump.includes('cross-agent follow-up'));

    // Restart control plane: persisted preferredDm survives reload on PrincipalStore (AC 1 / AC 6)
    const oldAgents = state.agents;
    const oldPolicies = state.policies;
    const oldConfigs = state.configs;
    const oldLedger = state.ledger as MemoryLedger;
    const oldLinks = state.identityLinks;
    cp.close();
    const rebooted = await bootServer({
      agents: oldAgents,
      policies: oldPolicies,
      configs: oldConfigs,
      ledger: oldLedger,
      links: oldLinks,
    });
    cp = rebooted.server;
    state = rebooted.st;
    base = rebooted.url;
    assert.equal(state.principals!.get('user:dale')?.preferredDm?.surface, 'discord');
    const afterBootEcho = await wakeRun('echo', DALE_TOKEN);
    const afterGet = await api(`/api/v1/runs/${afterBootEcho.runId}/preferred-dm`, 'GET', afterBootEcho.runToken);
    assert.equal(afterGet.body.stored?.surface, 'discord');
    assert.equal(afterGet.body.effective, 'discord');
  });

  it('AC8/AC10: allows newly declared private_dm surface immediately; refuses non-private, unlinked, joinable, or 3rd-party surfaces', async () => {
    const run = await wakeRun('ada', DALE_TOKEN);
    state.dmSurfaces = new DmSurfaceRegistry()
      .register(discordDmAdapter)
      .register(buzzDmAdapter)
      .register(consoleDmAdapter)
      .register({
        id: 'fake-sms',
        capabilities: { private_dm: true },
        reachable: () => true,
        deliverDm: async (actor, agentId, content) => void fakeSmsSent.push({ actor, agentId, content }),
      })
      .register({
        id: 'public-forum',
        capabilities: { private_dm: false },
        reachable: () => true,
        deliverDm: async () => undefined,
      })
      .register({
        id: 'joinable-room',
        capabilities: { private_dm: true, joinable: true },
        reachable: () => true,
        deliverDm: async () => undefined,
      })
      .register({
        id: 'third-party-chat',
        capabilities: { private_dm: true },
        reachable: () => true,
        conversationOf: (actor, agentId) => ({ current: [actor, agentId, 'user:mallory'], everJoined: [actor, agentId, 'user:mallory'] }),
        deliverDm: async () => undefined,
      });

    // AC 10: joinable & 3rd-party surfaces are NOT offered in preferred-dm `available` or /dm-surfaces
    const listed = await api(`/api/v1/runs/${run.runId}/dm-surfaces`, 'GET', run.runToken);
    assert.deepEqual(listed.body.surfaces.map((s: any) => s.surface), ['discord', 'buzz', 'console', 'fake-sms']);

    const prefState = await api(`/api/v1/runs/${run.runId}/preferred-dm`, 'GET', run.runToken);
    assert.deepEqual(prefState.body.available, ['discord', 'buzz', 'console', 'fake-sms']);

    // Refuses non-private and joinable surfaces without mutating stored value
    const prev = state.principals!.get('user:dale')?.preferredDm?.surface;
    const nonPrivate = await api(`/api/v1/runs/${run.runId}/preferred-dm`, 'PUT', run.runToken, { surface: 'public-forum' });
    assert.equal(nonPrivate.status, 400);
    assert.equal(nonPrivate.body.error, 'surface_not_private');
    assert.deepEqual(nonPrivate.body.available, ['discord', 'buzz', 'console', 'fake-sms']);

    const joinable = await api(`/api/v1/runs/${run.runId}/preferred-dm`, 'PUT', run.runToken, { surface: 'joinable-room' });
    assert.equal(joinable.status, 400);
    assert.equal(joinable.body.error, 'surface_not_private');

    const thirdParty = await api(`/api/v1/runs/${run.runId}/preferred-dm`, 'PUT', run.runToken, { surface: 'third-party-chat' });
    assert.equal(thirdParty.status, 409);
    assert.equal(thirdParty.body.error, 'conversation_not_private');
    assert.equal(state.principals!.get('user:dale')?.preferredDm?.surface, prev);

    // Unlinked private_dm surface -> 400 surface_not_linked
    state.identityLinks!.unlink('buzz', BUZZ_PK_DALE);
    const unlinked = await api(`/api/v1/runs/${run.runId}/preferred-dm`, 'PUT', run.runToken, { surface: 'buzz' });
    assert.equal(unlinked.status, 400);
    assert.equal(unlinked.body.error, 'surface_not_linked');
    assert.deepEqual(unlinked.body.available, ['discord', 'console', 'fake-sms']);

    // AC 8: newly declared private_dm surface (`fake-sms`) works immediately with zero code changes
    const savedCustom = await api(`/api/v1/runs/${run.runId}/preferred-dm`, 'PUT', run.runToken, { surface: 'fake-sms' });
    assert.equal(savedCustom.status, 200);
    assert.equal(savedCustom.body.stored?.surface, 'fake-sms');

    const sentCustom = await api(`/api/v1/runs/${run.runId}/dm`, 'POST', run.runToken, { content: 'sms test' });
    assert.equal(sentCustom.status, 200);
    assert.equal(sentCustom.body.delivered, 'fake-sms');
    assert.equal(fakeSmsSent.at(-1)?.content, 'sms test');
  });

  it('AC9: refuses set_preferred_dm for non-owner, system caller, scheduled run, smoke run, and helper run', async () => {
    const beforeDale = state.principals!.get('user:dale')?.preferredDm;

    // 1. Non-owner (`user:alice` on Dale's personal agent `ada`) -> 403 owner_required, Alice's own GET only sees Alice
    const aliceRun = await wakeRun('ada', ALICE_TOKEN);
    const aliceSet = await api(`/api/v1/runs/${aliceRun.runId}/preferred-dm`, 'PUT', aliceRun.runToken, { surface: 'console' });
    assert.equal(aliceSet.status, 403);
    assert.equal(aliceSet.body.error, 'owner_required');
    assert.equal(state.principals!.get('user:alice')?.preferredDm, undefined);
    const aliceGet = await api(`/api/v1/runs/${aliceRun.runId}/preferred-dm`, 'GET', aliceRun.runToken);
    assert.equal(aliceGet.status, 200);
    assert.equal(aliceGet.body.actor, 'user:alice');
    assert.equal(aliceGet.body.stored, null);

    // 2. Scheduled run (`trigger: 'schedule'` or `caller.source: 'schedule'`) -> 403 scheduled_run_forbidden even if caller was owner
    const schedRun = await wakeRun('ada', DALE_TOKEN, { kind: 'schedule', message: 'cron check' });
    state.runs.update(schedRun.runId, { trigger: 'schedule' });
    const schedSet = await api(`/api/v1/runs/${schedRun.runId}/preferred-dm`, 'PUT', schedRun.runToken, { surface: 'console' });
    assert.equal(schedSet.status, 403);
    assert.equal(schedSet.body.error, 'scheduled_run_forbidden');

    const schedSourceRun = state.runs.create({
      agentId: 'ada',
      trigger: 'api',
      input: { source: 'schedule', message: 'cron check' },
      caller: { actor: 'user:dale', source: 'schedule' } as any,
    });
    const schedSourceToken = await runTokens.mint({ runId: schedSourceRun.runId, agentId: 'ada' });
    const schedSourceSet = await api(`/api/v1/runs/${schedSourceRun.runId}/preferred-dm`, 'PUT', schedSourceToken, { surface: 'console' });
    assert.equal(schedSourceSet.status, 403);
    assert.equal(schedSourceSet.body.error, 'scheduled_run_forbidden');

    // Scheduled run CAN still GET owner's preferred DM for delivery routing (#779)
    const schedGet = await api(`/api/v1/runs/${schedRun.runId}/preferred-dm`, 'GET', schedRun.runToken);
    assert.equal(schedGet.status, 200);
    assert.equal(schedGet.body.effective, beforeDale?.surface);

    // 3. System caller -> 403 caller_not_allowed
    const sysRun = state.runs.create({
      agentId: 'ada',
      trigger: 'api',
      input: { message: 'sys' },
      caller: { actor: 'system', role: 'admin' },
    });
    const sysToken = await runTokens.mint({ runId: sysRun.runId, agentId: 'ada' });
    const sysSet = await api(`/api/v1/runs/${sysRun.runId}/preferred-dm`, 'PUT', sysToken, { surface: 'console' });
    assert.equal(sysSet.status, 403);
    assert.equal(sysSet.body.error, 'caller_not_allowed');

    // 4. Smoke & helper runs -> 403 recipient_not_allowed
    const normalRun = await wakeRun('ada', DALE_TOKEN);
    state.runs.update(normalRun.runId, { parentRunId: 'parent-1' });
    assert.equal((await api(`/api/v1/runs/${normalRun.runId}/preferred-dm`, 'PUT', normalRun.runToken, { surface: 'console' })).status, 403);
    assert.equal((await api(`/api/v1/runs/${normalRun.runId}/preferred-dm`, 'GET', normalRun.runToken)).status, 403);
    state.runs.update(normalRun.runId, { parentRunId: undefined, trigger: 'smoke' });
    assert.equal((await api(`/api/v1/runs/${normalRun.runId}/preferred-dm`, 'PUT', normalRun.runToken, { surface: 'console' })).status, 403);

    assert.deepEqual(state.principals!.get('user:dale')?.preferredDm, beforeDale);
  });
});
