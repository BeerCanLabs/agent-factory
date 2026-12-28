// #783 (AM2, S1, E7, §6.15): surfaces declare `private_dm`; a run DMs its caller or owner through any surface that has it.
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
import { createFactoryServer, type FactoryState } from './app.js';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { FileConfigBackend, VersionedConfigStore } from '@beercanlabs/factory-registrar';
import { IdentityLinkStore } from './identity-links.js';
import { DmSurfaceRegistry, discordDmAdapter } from './dm-surfaces.js';

const ADMIN = 'admin-dm';
const OPERATOR = 'operator-dm';
const SHA = '1'.repeat(40);
const OPERATOR_DISCORD = '4242424242424242';
const ALICE_DISCORD = '5151515151515151';
const BOT_VALUE = ['dm', 'test', 'bot', 'value', '0123456789'].join('-');

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('no port');
  return a.port;
}

describe('private_dm capability and the generic DM route (#783)', { concurrency: false }, () => {
  let cp: http.Server;
  let discordApi: http.Server;
  let dir: string;
  let state: FactoryState;
  let base: string;
  let runId: string;
  let token: string;
  const discordCalls: { url: string; auth: string | undefined; body: any }[] = [];
  const smsSent: { actor: string; agentId: string; content: string }[] = [];
  let api: (path: string, method?: string, token?: string, body?: unknown) => Promise<{ status: number; body: any }>;
  const dm = (body: unknown, t = token) => api(`/api/v1/runs/${runId}/dm`, 'POST', t, body);
  const surfaces = (q = '') => api(`/api/v1/runs/${runId}/dm-surfaces${q}`, 'GET', token);

  let nextDiscordChannelType: number | undefined = 1;
  let forceMissingDiscordChannelType = false;

  before(async () => {
    discordApi = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        discordCalls.push({ url: req.url ?? '', auth: req.headers.authorization, body: raw ? JSON.parse(raw) : undefined });
        res.setHeader('content-type', 'application/json');
        const dmOpenPayload = forceMissingDiscordChannelType ? { id: '777000111222333' } : { id: '777000111222333', type: nextDiscordChannelType };
        res.end(JSON.stringify(req.url === '/users/@me/channels' ? dmOpenPayload : { id: '1' }));
      });
    });
    const discordPort = await listen(discordApi);
    dir = mkdtempSync(join(tmpdir(), 'cp-dm-'));
    state = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger: new MemoryLedger(),
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'operator', token: OPERATOR, roles: ['operator'] },
      ]),
      version: '0.1.0',
      providers: [envProvider({ ADA_DISCORD_BOT_TOKEN: BOT_VALUE })],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('dm-e2e-run-token-key-0123456789abcdef'),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      resolveCommit: async () => SHA,
      secretValues: new Set(),
      idleMs: 0,
      defaultModel: 'test-model',
      idleTimers: new Map(),
      identityLinks: new IdentityLinkStore(join(dir, 'links')),
      discordApiBase: `http://127.0.0.1:${discordPort}`,
    } as unknown as FactoryState;
    state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
    cp = createFactoryServer(state);
    const port = await listen(cp);
    base = `http://127.0.0.1:${port}`;
    api = async (path, method = 'GET', t, body) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...(t ? { authorization: `Bearer ${t}` } : {}) },
        body: body === undefined || method === 'GET' ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    };
    const reg = await api('/api/v1/registry/agents', 'POST', ADMIN, { repo: 'https://github.com/beercanlabs/SM-ada', commit: SHA, cartridge: { memory: { archetype: 'personal-assistant' }, id: 'ada', name: 'ada' } });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    assert.equal((await api('/api/v1/agents/ada/owners', 'PUT', ADMIN, { owners: ['token:alice'] })).status, 200);
    state.identityLinks!.link('discord', OPERATOR_DISCORD, 'token:operator', 'admin', { name: 'Operator' });
    state.identityLinks!.link('discord', ALICE_DISCORD, 'token:alice', 'admin', { name: 'Alice' });
    const woke = await api('/api/v1/agents/ada/wake', 'POST', OPERATOR, { input: { messageId: 'dm-1', content: 'hi' } });
    assert.equal(woke.status, 202, JSON.stringify(woke.body));
    runId = woke.body.runId;
    token = await state.runTokens.mint({ runId, agentId: 'ada' });
  });

  after(() => {
    cp.close();
    discordApi.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('AC1/AC2 a run DMs its verified caller through Discord, ledgers DM_SENT with no content', async () => {
    const r = await dm({ surface: 'discord', content: 'Your follow-up is ready.' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.delivered, 'discord');
    assert.equal(discordCalls[0].url, '/users/@me/channels');
    assert.equal(discordCalls[0].auth, `Bot ${BOT_VALUE}`);
    assert.deepEqual(discordCalls[0].body, { recipient_id: OPERATOR_DISCORD });
    assert.equal(discordCalls[1].url, '/channels/777000111222333/messages');
    assert.equal(discordCalls[1].body.content, 'Your follow-up is ready.');
    const rows = state.ledger.query({ agent: 'ada' }).filter((x) => x.action === 'DM_SENT');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].surface, 'discord');
    assert.ok(!JSON.stringify(rows[0]).includes('follow-up'), 'no content in the ledger (E3)');
  });

  it('AC2 no surface named: the first reachable DM surface; the owner is an allowed recipient', async () => {
    const before = discordCalls.length;
    assert.equal((await dm({ content: 'default surface' })).status, 200);
    assert.equal(discordCalls[before].body.recipient_id, OPERATOR_DISCORD);
    const owner = await dm({ surface: 'discord', content: 'for the owner', to: 'token:alice' });
    assert.equal(owner.status, 200, JSON.stringify(owner.body));
    assert.equal(discordCalls.at(-2)!.body.recipient_id, ALICE_DISCORD);

    // #777: Buzz is registered between Discord and Console, and refuses pubkey `to` targets.
    const buzzHex = '7e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e';
    const beforeBuzz = (await surfaces()).body.surfaces.map((s: any) => s.surface);
    assert.deepEqual(beforeBuzz, ['discord', 'console']);
    state.identityLinks!.link('buzz', buzzHex, 'token:operator', 'admin', { name: 'Operator' });
    const withBuzz = (await surfaces()).body.surfaces.map((s: any) => s.surface);
    assert.deepEqual(withBuzz, ['discord', 'buzz', 'console']);
    assert.equal((await api(`/api/v1/runs/${runId}/buzz-dm-target?to=${buzzHex}`, 'GET', token)).status, 403);
    assert.equal((await dm({ surface: 'buzz', content: 'no', to: buzzHex })).status, 403);
    state.identityLinks!.unlink('buzz', buzzHex);
  });

  it('AC2 the preferred DM (#778 hook) wins when it is reachable', async () => {
    state.dmSurfaces = new DmSurfaceRegistry().register(discordDmAdapter).register({
      id: 'fake-sms',
      capabilities: { private_dm: true },
      reachable: () => true,
      deliverDm: async (actor, agentId, content) => void smsSent.push({ actor, agentId, content }),
    });
    state.preferredDmOf = () => 'fake-sms';
    const r = await dm({ content: 'preferred' });
    assert.equal(r.body.delivered, 'fake-sms');
    state.preferredDmOf = undefined;
  });

  it('AC3/AC4 the list is the declared, reachable surfaces; a new fake-sms surface appears and is usable with no other change', async () => {
    const list = await surfaces();
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.surfaces.map((s: any) => s.surface), ['discord', 'fake-sms']);
    const sent = await dm({ surface: 'fake-sms', content: 'hello by sms' });
    assert.equal(sent.status, 200);
    assert.deepEqual(smsSent.at(-1), { actor: 'token:operator', agentId: 'ada', content: 'hello by sms' });
    const owner = await surfaces('?to=token:alice');
    assert.deepEqual(owner.body.surfaces.map((s: any) => s.surface), ['discord', 'fake-sms']);
  });

  it('AC3 a person with no linked identity is not offered Discord and is refused with surface_not_linked', async () => {
    state.identityLinks!.unlink('discord', OPERATOR_DISCORD);
    const names = (await surfaces()).body.surfaces.map((s: any) => s.surface);
    assert.deepEqual(names, ['fake-sms']);
    const r = await dm({ surface: 'discord', content: 'x' });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'surface_not_linked');
    state.identityLinks!.link('discord', OPERATOR_DISCORD, 'token:operator', 'admin', { name: 'Operator' });
  });

  it('AC5 not declared, or declared false: never listed, refused with surface_not_private', async () => {
    state.dmSurfaces!.register({ id: 'no-dm', capabilities: { private_dm: false }, reachable: () => true, deliverDm: async () => void smsSent.push({ actor: 'x', agentId: 'x', content: 'leak' }) });
    state.dmSurfaces!.register({ id: 'undeclared', reachable: () => true, deliverDm: async () => undefined } as any);
    const names = (await surfaces()).body.surfaces.map((s: any) => s.surface);
    assert.ok(!names.includes('no-dm') && !names.includes('undeclared'));
    for (const surface of ['no-dm', 'undeclared', 'buzz', 'nonsense']) {
      const r = await dm({ surface, content: 'x' });
      assert.equal(r.status, 400, surface);
      assert.equal(r.body.error, 'surface_not_private');
    }
    assert.ok(!smsSent.some((m) => m.content === 'leak'));
  });

  it('AC6 anyone but the verified caller or the owner is refused, and nothing is delivered', async () => {
    const before = discordCalls.length;
    const r = await dm({ surface: 'discord', content: 'x', to: 'token:mallory' });
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'recipient_not_allowed');
    assert.equal(discordCalls.length, before);
    assert.equal((await dm({ surface: 'discord', content: 'x' }, 'not-a-token')).status, 401);
    assert.equal((await surfaces('?to=token:mallory')).status, 403);
  });

  it('AC6 a helper or smoke run never DMs', async () => {
    const saved = state.runs.get(runId)!.trigger;
    state.runs.update(runId, { trigger: 'smoke' });
    assert.equal((await dm({ surface: 'discord', content: 'x' })).status, 403);
    state.runs.update(runId, { trigger: saved });
    state.runs.update(runId, { parentRunId: 'parent-run' });
    assert.equal((await dm({ surface: 'discord', content: 'x' })).status, 403, 'a helper run');
    state.runs.update(runId, { parentRunId: undefined });
  });

  it('AC8 a conversation that has had a third participant is refused with conversation_not_private', async () => {
    state.dmSurfaces!.register({
      id: 'shared-room',
      capabilities: { private_dm: true },
      reachable: () => true,
      deliverDm: async () => void smsSent.push({ actor: 'x', agentId: 'x', content: 'leak2' }),
      conversationOf: (actor, agentId) => ({ current: [actor, agentId], everJoined: [actor, agentId, 'someone-else'] }),
    });
    const r = await dm({ surface: 'shared-room', content: 'private?' });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'conversation_not_private');
    assert.ok(!smsSent.some((m) => m.content === 'leak2'));
  });

  it('AC8 a Discord channel that is not explicitly type 1 (e.g. group DM or missing type) is refused', async () => {
    const before = discordCalls.length;
    nextDiscordChannelType = 3;
    try {
      const groupDm = await dm({ surface: 'discord', content: 'should not send' });
      assert.equal(groupDm.status, 409);
      assert.equal(groupDm.body.error, 'conversation_not_private');
      forceMissingDiscordChannelType = true;
      const missingType = await dm({ surface: 'discord', content: 'should not send' });
      assert.equal(missingType.status, 409);
      assert.equal(missingType.body.error, 'conversation_not_private');
      assert.ok(!discordCalls.slice(before).some((c) => c.url.includes('/messages')));
    } finally {
      nextDiscordChannelType = 1;
      forceMissingDiscordChannelType = false;
    }
  });

  it('secrets are redacted from the DM and content is validated', async () => {
    state.secretValues.add('super-secret-value-123');
    const before = discordCalls.length;
    assert.equal((await dm({ surface: 'discord', content: 'the key is super-secret-value-123' })).status, 200);
    assert.ok(!JSON.stringify(discordCalls.slice(before)).includes('super-secret-value-123'));
    assert.equal((await dm({ surface: 'discord', content: '   ' })).status, 400);
  });

  it('#772 AC4/AC8: unreachable preferredDmOf fails rather than falling back, and failed handoffRetry records PA_DM_HANDOFF_FAILED with no content', async () => {
    const beforeFailures = state.ledger.query({ agent: 'ada' }).filter((x) => x.action === 'PA_DM_HANDOFF_FAILED').length;

    // 1. Unreachable preferred surface (e.g. discord unlinked while fake-sms is reachable) must refuse surface_not_linked and log PA_DM_HANDOFF_FAILED on retry.
    state.identityLinks!.unlink('discord', OPERATOR_DISCORD);
    state.preferredDmOf = () => 'discord';
    try {
      const first = await dm({ content: 'secret calendar details for retry 1' });
      assert.equal(first.status, 400);
      assert.equal(first.body.error, 'surface_not_linked');
      assert.equal(
        state.ledger.query({ agent: 'ada' }).filter((x) => x.action === 'PA_DM_HANDOFF_FAILED').length,
        beforeFailures,
        'first attempt does not record PA_DM_HANDOFF_FAILED yet',
      );
      const retry = await dm({ content: 'secret calendar details for retry 2', handoffRetry: true });
      assert.equal(retry.status, 400);
      assert.equal(retry.body.error, 'surface_not_linked');
    } finally {
      state.preferredDmOf = undefined;
      state.identityLinks!.link('discord', OPERATOR_DISCORD, 'token:operator', 'admin', { name: 'Operator' });
    }

    // 2. Non-private shared room on retry (AC8) -> 409 conversation_not_private + PA_DM_HANDOFF_FAILED.
    const nonPrivateRetry = await dm({ surface: 'shared-room', content: 'private details not for shared room', handoffRetry: true });
    assert.equal(nonPrivateRetry.status, 409);
    assert.equal(nonPrivateRetry.body.error, 'conversation_not_private');

    // 3. Adapter delivery throws -> 502 dm_failed + PA_DM_HANDOFF_FAILED.
    state.dmSurfaces!.register({
      id: 'flaky-dm',
      capabilities: { private_dm: true },
      reachable: () => true,
      deliverDm: async () => {
        throw new Error('upstream down');
      },
    });
    const deliveryErrRetry = await dm({ surface: 'flaky-dm', content: 'do not log me anywhere', handoffRetry: true });
    assert.equal(deliveryErrRetry.status, 502);
    assert.equal(deliveryErrRetry.body.error, 'dm_failed');

    const failureRows = state.ledger.query({ agent: 'ada' }).filter((x) => x.action === 'PA_DM_HANDOFF_FAILED');
    assert.equal(failureRows.length, beforeFailures + 3);
    assert.deepEqual(
      failureRows.slice(beforeFailures).map((r) => ({ surface: r.surface, reason: r.reason })),
      [
        { surface: 'discord', reason: 'surface_not_linked' },
        { surface: 'shared-room', reason: 'conversation_not_private' },
        { surface: 'flaky-dm', reason: 'dm_failed' },
      ],
    );
    const dumped = JSON.stringify(failureRows);
    assert.ok(!dumped.includes('secret calendar details'));
    assert.ok(!dumped.includes('private details'));
    assert.ok(!dumped.includes('do not log me'));
  });
});
