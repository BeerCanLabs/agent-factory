// TSK-106 (GAP-088, E9): the requesting user is recorded on the run, only from a caller allowed to say who asked (the
// Gatekeeper's ingress). A body `input.authorId` is whatever the caller wrote and is never an identity.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger, payloadHash } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { CONSOLE_REPLIES_PER_TURN, createFactoryServer, type FactoryState } from './app.js';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { FileConfigBackend, VersionedConfigStore } from '@beercanlabs/factory-registrar';
import { IdentityLinkStore } from './identity-links.js';

const ADMIN = 'admin-requester';
const OPERATOR = 'operator-requester';
const INGRESS = 'ingress-requester'; // the Gatekeeper's ingress: operator, to wake agents, plus the one role that may say who asked
const DALE = 'dale-requester'; // an admin who speaks as himself on every channel
const ALICE = 'alice-requester'; // viewer; owns ada, so may wake it, but may not say who asked
const SHA = '1'.repeat(40);

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('no port');
  return a.port;
}

const passed = (status: number) => status !== 401 && status !== 403;

describe('the requesting user on the run (TSK-106)', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let state: FactoryState;
  let base: string;
  let api: (path: string, method?: string, token?: string, body?: unknown) => Promise<{ status: number; body: any }>;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-requester-'));
    state = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger: new MemoryLedger(),
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'operator', token: OPERATOR, roles: ['operator'] },
        { name: 'gatekeeper-ingress', token: INGRESS, roles: ['operator', 'gatekeeper-ingress'] },
        { name: 'alice', token: ALICE, roles: ['viewer'] },
        { name: 'dale', token: DALE, roles: ['admin'] },
      ]),
      version: '0.1.0',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('requester-e2e-run-token-key-0123456789'),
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
    } as unknown as FactoryState;
    state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
    cp = createFactoryServer(state);
    const port = await listen(cp);
    base = `http://127.0.0.1:${port}`;
    api = async (path, method = 'GET', token, body) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: body === undefined || method === 'GET' ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    };
    const reg = await api('/api/v1/registry/agents', 'POST', ADMIN, { repo: 'https://github.com/beercanlabs/SM-ada', commit: SHA, cartridge: { memory: { archetype: 'personal-assistant' }, id: 'ada', name: 'ada' } });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    assert.equal((await api('/api/v1/agents/ada/owners', 'PUT', ADMIN, { owners: ['token:alice'] })).status, 200);

    // Link test identities: Alice owns ada so she can wake it
    state.identityLinks.link('discord', '42', 'token:alice', 'admin', { name: 'Alice' });
    state.identityLinks.link('discord', '1', 'token:alice', 'admin', { name: 'Alice' });
    state.identityLinks.link('discord', '2', 'token:alice', 'admin', { name: 'Alice' });
  });

  after(() => {
    cp.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const wake = (token: string, body: unknown) => api('/api/v1/agents/ada/wake', 'POST', token, body);
  const discord = (id: string) => ({ provider: 'discord', id });

  it('the ingress names the requester and the run records it', async () => {
    const r = await wake(INGRESS, { input: { messageId: 'm1', content: 'hi', authorId: '42' }, requestedBy: discord('42') });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.deepEqual(r.body.requestedBy, discord('42'));
    const got = await api(`/api/v1/runs/${r.body.runId}`, 'GET', ADMIN);
    assert.deepEqual(got.body.requestedBy, discord('42'));
  });

  it('an operator or an admin may not name the requester, so no one can approve their own request by claiming to be someone', async () => {
    for (const token of [OPERATOR, ADMIN]) {
      const r = await wake(token, { input: { messageId: `m-${token}` }, requestedBy: discord('7') });
      assert.equal(r.status, 403, token);
      assert.equal(r.body.required, 'gatekeeper-ingress');
    }
    const plain = await wake(OPERATOR, { input: { messageId: 'm-operator-plain' } });
    assert.equal(plain.status, 202, 'an operator can still wake an agent without naming a requester');
  });

  it('a caller who may wake but not say who asked gets 403 only when it sends requestedBy', async () => {
    const refused = await wake(ALICE, { input: { messageId: 'm2' }, requestedBy: discord('42') });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.required, 'gatekeeper-ingress');
    const plain = await wake(ALICE, { input: { messageId: 'm3' } });
    assert.ok(plain.status !== 401 && plain.status !== 403, `plain wake: ${plain.status}`);
    assert.equal('requestedBy' in plain.body, false);
  });

  it('no requestedBy records none, and input.authorId alone is not an identity', async () => {
    const r = await wake(OPERATOR, { input: { messageId: 'm4', authorId: '42' } });
    assert.equal(r.status, 202);
    assert.equal('requestedBy' in r.body, false);
  });

  it('a replayed message returns the first run and keeps its first requester', async () => {
    const first = await wake(INGRESS, { input: { messageId: 'm5' }, requestedBy: discord('1') });
    assert.equal(first.status, 202);
    const replay = await wake(INGRESS, { input: { messageId: 'm5' }, requestedBy: discord('2') });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.runId, first.body.runId);
    assert.deepEqual(replay.body.requestedBy, discord('1'));
  });

  it('a malformed requestedBy is a 400', async () => {
    for (const bad of ['42', [], {}, { provider: 'discord' }, { provider: 'discord', id: '' }, { provider: 'discord', id: 7 }, { provider: 'd'.repeat(129), id: '1' }, null]) {
      const r = await wake(INGRESS, { input: { messageId: 'bad' }, requestedBy: bad });
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
  });

  it('rejects an external ingress caller with missing requestedBy (fail closed)', async () => {
    const before = state.ledger.query({ agentId: 'ada' }).length;
    const r = await wake(INGRESS, { input: { messageId: 'm-no-rb' } });
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'unauthorized_caller');
    assert.equal(r.body.reason, 'missing requestedBy for external ingress caller');
    const rows = state.ledger.query({ agentId: 'ada' }).slice(before);
    const refusal = rows.find((row) => row.action === 'WAKE_REFUSED_UNAUTHORIZED_CALLER');
    assert.ok(refusal);
    assert.equal(refusal.actor, 'token:gatekeeper-ingress');
  });

  it('rejects an external ingress caller when no link store is configured (fail closed)', async () => {
    const saved = state.identityLinks;
    state.identityLinks = undefined;
    try {
      const r = await wake(INGRESS, { input: { messageId: 'm-no-store' }, requestedBy: discord('42') });
      assert.equal(r.status, 403);
      assert.equal(r.body.error, 'unauthorized_caller');
      assert.equal(r.body.reason, 'unmapped external identity: discord:42');
    } finally {
      state.identityLinks = saved;
    }
  });

  it('rejects unmapped callers with 403 unauthorized_caller and ledgers refusal with hashed payload', async () => {
    const before = state.ledger.query({ agentId: 'ada' }).length;
    const r = await wake(INGRESS, { input: { messageId: 'm-unmapped' }, requestedBy: discord('unmapped-user') });
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'unauthorized_caller');
    assert.equal(r.body.reason, 'unmapped external identity: discord:unmapped-user');
    const rows = state.ledger.query({ agentId: 'ada' }).slice(before);
    const refusal = rows.find((row) => row.action === 'WAKE_REFUSED_UNAUTHORIZED_CALLER');
    assert.ok(refusal);
    assert.equal(refusal.payloadSha256, payloadHash(discord('unmapped-user')));
    assert.equal(JSON.stringify(refusal).includes('unmapped-user'), false);
  });

  it('rejects unmapped or unauthorized /conversation POST and ledgers refusal', async () => {
    const before = state.ledger.query({ agentId: 'ada' }).length;

    // Missing requestedBy from ingress caller
    const rMissing = await api('/api/v1/agents/ada/conversation', 'POST', INGRESS, { input: { content: 'hi' } });
    assert.equal(rMissing.status, 403);
    assert.equal(rMissing.body.error, 'unauthorized_caller');

    // Unmapped requestedBy
    const rUnmapped = await api('/api/v1/agents/ada/conversation', 'POST', INGRESS, {
      input: { content: 'hi' },
      requestedBy: discord('unmapped-convo'),
    });
    assert.equal(rUnmapped.status, 403);
    assert.equal(rUnmapped.body.error, 'unauthorized_caller');

    // Mapped viewer who is not owner of ada
    state.identityLinks!.link('discord', 'stranger-disc', 'token:stranger', 'admin', { roles: ['viewer'] });
    const rStranger = await api('/api/v1/agents/ada/conversation', 'POST', INGRESS, {
      input: { content: 'hi' },
      requestedBy: discord('stranger-disc'),
    });
    assert.equal(rStranger.status, 403);
    assert.equal(rStranger.body.error, 'unauthorized_caller');

    const rows = state.ledger.query({ agentId: 'ada' }).slice(before);
    const refusals = rows.filter((row) => row.action === 'CONVERSATION_REFUSED_UNAUTHORIZED_CALLER');
    assert.equal(refusals.length, 3);
    const hashedRefusal = refusals.find((r) => r.payloadSha256 === payloadHash(discord('unmapped-convo')));
    assert.ok(hashedRefusal);
    assert.equal(JSON.stringify(hashedRefusal).includes('unmapped-convo'), false);
  });

  it('strips forged input.caller on wake and /conversation', async () => {
    state.identityLinks!.link('discord', '123456789', 'cloudflare:dale@example.com', 'admin', {
      name: 'Dale',
      roles: ['admin'],
    });

    // Wake with forged caller in input
    const rWake = await wake(INGRESS, {
      input: { messageId: 'm-forge', caller: { actor: 'evil:hacker', role: 'admin' } },
      requestedBy: discord('123456789'),
    });
    assert.equal(rWake.status, 202);
    const run = state.runs.get(rWake.body.runId);
    assert.ok(run);
    assert.equal(run.caller?.actor, 'cloudflare:dale@example.com');
    assert.equal((run.input as any).caller?.actor, 'cloudflare:dale@example.com');

    // Conversation with forged caller in input
    const rConvo = await api('/api/v1/agents/ada/conversation', 'POST', INGRESS, {
      input: { text: 'hello', caller: { actor: 'evil:hacker' } },
      requestedBy: discord('123456789'),
    });
    assert.equal(rConvo.status, 202);
    const mailbox = state.mailboxes?.get('ada');
    const msg = mailbox?.messages[mailbox.messages.length - 1];
    assert.ok(msg);
    assert.equal((msg.payload as any).caller?.actor, 'cloudflare:dale@example.com');

    // Non-ingress caller (OPERATOR) cannot name requestedBy on /conversation (attest privilege required)
    const rForgeReqBy = await api('/api/v1/agents/ada/conversation', 'POST', OPERATOR, {
      input: { text: 'try to forge' },
      requestedBy: discord('123456789'),
    });
    assert.equal(rForgeReqBy.status, 403);
    assert.equal(rForgeReqBy.body.error, 'forbidden');
    assert.equal(rForgeReqBy.body.required, 'gatekeeper-ingress');

    // Caller sending authorId without requestedBy does NOT get mapped or injected as caller
    const rAuthorId = await api('/api/v1/agents/ada/conversation', 'POST', OPERATOR, {
      content: 'hello',
      authorId: '123456789',
    });
    assert.equal(rAuthorId.status, 202);
    const lastMsg = mailbox?.messages[mailbox.messages.length - 1];
    assert.ok(lastMsg);
    // AM2: the operator speaks as itself; the authorId it sent is not an identity.
    assert.equal((lastMsg.payload as any).caller?.actor, 'token:operator');
  });

  /** The payload a conversation turn delivered: the woken run's input, or the last mailbox message. */
  const delivered = (r: { body: any }): any =>
    r.body.woke ? state.runs.get(r.body.runId)?.input : state.mailboxes?.get('ada')?.messages.at(-1)?.payload;

  it('AM2 a console turn carries the signed-in person as caller, a factory turn id, and the console as reply address', async () => {
    const r = await api('/api/v1/agents/ada/conversation', 'POST', OPERATOR, { content: 'hello', turnId: 'forged', replyTo: { channel: 'discord', channelId: '9' } });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.match(r.body.turnId, /^[0-9a-f-]{36}$/);
    const p = delivered(r);
    assert.equal(p.caller.actor, 'token:operator');
    assert.equal(p.caller.provider, 'api', 'a service token speaks as an API client; a signed-in person as console');
    assert.equal(p.turnId, r.body.turnId, 'the sender cannot set the turn id');
    assert.deepEqual(p.replyTo, { channel: 'console' }, 'the sender cannot set the reply address');
  });

  it('AM2 a Discord turn carries the linked person and its channel as reply address', async () => {
    state.identityLinks!.link('discord', '123456789', 'cloudflare:dale@example.com', 'admin', { name: 'Dale', roles: ['admin'] });
    const r = await api('/api/v1/agents/ada/conversation', 'POST', INGRESS, {
      input: { content: 'hi', channelId: '1490373419240521769', replyTo: { channel: 'console' } },
      requestedBy: discord('123456789'),
    });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    const p = delivered(r);
    assert.equal(p.caller.actor, 'cloudflare:dale@example.com');
    assert.deepEqual(p.replyTo, { channel: 'discord', channelId: '1490373419240521769' });
  });

  it('AM2 a Discord message that wakes the agent is a turn with its channel as reply address; an operator cannot forge one', async () => {
    state.identityLinks!.link('discord', '123456789', 'cloudflare:dale@example.com', 'admin', { name: 'Dale', roles: ['admin'] });
    const fromDiscord = await wake(INGRESS, { input: { messageId: 'm-am2', content: 'hi', channelId: '555', turnId: 'x', replyTo: { channel: 'console' } }, requestedBy: discord('123456789') });
    assert.equal(fromDiscord.status, 202, JSON.stringify(fromDiscord.body));
    const input = state.runs.get(fromDiscord.body.runId)?.input as any;
    assert.deepEqual(input.replyTo, { channel: 'discord', channelId: '555' });
    assert.match(input.turnId, /^[0-9a-f-]{36}$/);

    const job = await wake(OPERATOR, { input: { messageId: 'm-am2-op', turnId: 'forged', replyTo: { channel: 'discord', channelId: '1' } } });
    assert.equal(job.status, 202);
    const jobInput = state.runs.get(job.body.runId)?.input as any;
    assert.equal(jobInput.turnId, undefined, 'an operator run is a job: no turn id');
    assert.equal(jobInput.replyTo, undefined, 'and no reply address it could point anywhere');
  });

  it('AM2 a Buzz turn and wake carry its room, threadId, messageId, and hop as reply address', async () => {
    const pubkey = 'a'.repeat(64);
    const msgId = 'b'.repeat(64);
    const rootId = 'c'.repeat(64);
    state.identityLinks!.link('buzz', pubkey, 'cloudflare:dale@example.com', 'admin', { name: 'Dale', roles: ['admin'] });
    const conv = await api('/api/v1/agents/ada/conversation', 'POST', INGRESS, {
      input: { content: 'hi', channelId: 'room-ops', messageId: msgId, threadId: rootId, hop: 1, replyTo: { channel: 'console' } },
      requestedBy: { provider: 'buzz', id: pubkey },
    });
    assert.equal(conv.status, 202, JSON.stringify(conv.body));
    const p = delivered(conv);
    assert.deepEqual(p.replyTo, { channel: 'buzz', channelId: 'room-ops', threadId: rootId, messageId: msgId, hop: 1 });

    for (const r of state.runs.list({ agentId: 'ada', active: true })) state.runs.update(r.runId, { state: 'DONE' } as never);
    const w = await wake(INGRESS, {
      input: { content: 'wake', channelId: 'room-ops', messageId: msgId, threadId: rootId, hop: 0, replyTo: { channel: 'console' } },
      requestedBy: { provider: 'buzz', id: pubkey },
    });
    assert.equal(w.status, 202, JSON.stringify(w.body));
    assert.deepEqual((state.runs.get(w.body.runId)?.input as any)?.replyTo, {
      channel: 'buzz',
      channelId: 'room-ops',
      threadId: rootId,
      messageId: msgId,
      hop: 0,
    });
  });

  it('#769 every turn carries a factory-set audience: console direct, a 1:1 ingress DM direct, everything else group, never forgeable', async () => {
    state.identityLinks!.link('discord', '123456789', 'cloudflare:dale@example.com', 'admin', { name: 'Dale', roles: ['admin'] });
    const forged = { audience: { kind: 'direct', channel: 'forged' }, audienceKind: 'direct', direct: true };

    const consoleTurn = await api('/api/v1/agents/ada/conversation', 'POST', OPERATOR, { content: 'hello', ...forged });
    assert.equal(consoleTurn.status, 202, JSON.stringify(consoleTurn.body));
    const c = delivered(consoleTurn);
    assert.deepEqual(c.audience, { kind: 'direct', channel: 'console', complete: true, participants: [{ actor: 'token:operator', agentRoles: [] }] }, 'a console conversation is direct, whatever the sender wrote');
    assert.equal(c.audienceKind, undefined);
    assert.equal(c.direct, undefined);

    const dm = await api('/api/v1/agents/ada/conversation', 'POST', INGRESS, {
      input: { content: 'hi', channelId: '1001', audienceKind: 'direct', direct: true, audience: { kind: 'forged' } },
      requestedBy: discord('123456789'),
    });
    assert.equal(dm.status, 202, JSON.stringify(dm.body));
    assert.deepEqual(
      { kind: delivered(dm).audience.kind, channel: delivered(dm).audience.channel, complete: delivered(dm).audience.complete },
      { kind: 'direct', channel: 'discord', complete: false },
    );
    assert.equal(delivered(dm).audienceKind, undefined, 'the ingress signal is consumed, not passed on');

    const guild = await api('/api/v1/agents/ada/conversation', 'POST', INGRESS, {
      input: { content: 'hi', channelId: '1002', audienceKind: 'group', audience: { kind: 'direct', channel: 'discord' } },
      requestedBy: discord('123456789'),
    });
    assert.deepEqual({ kind: delivered(guild).audience.kind, channel: delivered(guild).audience.channel }, { kind: 'group', channel: 'discord' });

    const unknown = await api('/api/v1/agents/ada/conversation', 'POST', INGRESS, {
      input: { content: 'hi', channelId: '1003', direct: true, audience: { kind: 'direct', channel: 'discord' } },
      requestedBy: discord('123456789'),
    });
    assert.deepEqual({ kind: delivered(unknown).audience.kind, channel: delivered(unknown).audience.channel }, { kind: 'group', channel: 'discord' }, 'no ingress signal: fail closed to group (a forged direct: true is not one)');

    const unlisted = await api('/api/v1/agents/ada/conversation', 'POST', INGRESS, {
      input: { content: 'hi', channelId: '1004', audienceKind: 'maybe' },
      requestedBy: discord('123456789'),
    });
    assert.equal(delivered(unlisted).audience.kind, 'group');
  });

  it('#769 a wake from an ingress carries the audience too; an operator job carries none', async () => {
    state.identityLinks!.link('discord', '123456789', 'cloudflare:dale@example.com', 'admin', { name: 'Dale', roles: ['admin'] });
    const direct = await wake(INGRESS, { input: { messageId: 'm-769a', content: 'hi', channelId: '2001', audienceKind: 'direct' }, requestedBy: discord('123456789') });
    assert.equal(direct.status, 202, JSON.stringify(direct.body));
    const directAud = (state.runs.get(direct.body.runId)?.input as any).audience;
    assert.deepEqual({ kind: directAud.kind, channel: directAud.channel }, { kind: 'direct', channel: 'discord' });
    for (const r of state.runs.list({ agentId: 'ada', active: true })) state.runs.update(r.runId, { state: 'DONE' } as never);
    const group = await wake(INGRESS, { input: { messageId: 'm-769b', content: 'hi', channelId: '2002' }, requestedBy: discord('123456789') });
    assert.equal(group.status, 202, JSON.stringify(group.body));
    const groupAud = (state.runs.get(group.body.runId)?.input as any).audience;
    assert.deepEqual({ kind: groupAud.kind, channel: groupAud.channel }, { kind: 'group', channel: 'discord' });
    for (const r of state.runs.list({ agentId: 'ada', active: true })) state.runs.update(r.runId, { state: 'DONE' } as never);
    const job = await wake(OPERATOR, { input: { messageId: 'm-769c', audience: { kind: 'direct', channel: 'console' }, direct: true } });
    assert.equal(job.status, 202);
    const jobInput = state.runs.get(job.body.runId)?.input as any;
    assert.equal(jobInput.audience, undefined);
    assert.equal(jobInput.direct, undefined);
  });

  it('#769 a Buzz DM that gains a third member becomes a group and never returns to direct', async () => {
    const pubkey = 'a'.repeat(64);
    state.identityLinks!.link('buzz', pubkey, 'cloudflare:dale@example.com', 'admin', { name: 'Dale', roles: ['admin'] });
    const turn = async (audienceKind: string, channelId = 'dm-1') => {
      const r = await api('/api/v1/agents/ada/conversation', 'POST', INGRESS, {
        input: { content: 'hi', channelId, audienceKind },
        requestedBy: { provider: 'buzz', id: pubkey },
      });
      assert.equal(r.status, 202, JSON.stringify(r.body));
      const a = delivered(r).audience;
      return { kind: a.kind, channel: a.channel };
    };
    assert.deepEqual(await turn('direct'), { kind: 'direct', channel: 'buzz' });
    assert.deepEqual(await turn('group'), { kind: 'group', channel: 'buzz' }, 'a third member joined');
    assert.deepEqual(await turn('direct'), { kind: 'group', channel: 'buzz' }, 'the third member left; still a group');
    assert.deepEqual(await turn('direct', 'dm-2'), { kind: 'direct', channel: 'buzz' }, 'another DM is unaffected');
  });

  it('#769 an ingress turn with no reply address (unknown channel or missing channelId) still gets audience.kind group', async () => {
    state.identityLinks!.link('slack', 'U99', 'cloudflare:dale@example.com', 'admin', { name: 'Dale', roles: ['admin'] });
    const slackTurn = await api('/api/v1/agents/ada/conversation', 'POST', INGRESS, {
      input: { content: 'hi', audienceKind: 'direct', direct: true },
      requestedBy: { provider: 'slack', id: 'U99' },
    });
    assert.equal(slackTurn.status, 202, JSON.stringify(slackTurn.body));
    const slackAud = delivered(slackTurn).audience;
    assert.deepEqual({ kind: slackAud.kind, channel: slackAud.channel }, { kind: 'group', channel: 'slack' });

    state.identityLinks!.link('discord', '123456789', 'cloudflare:dale@example.com', 'admin', { name: 'Dale', roles: ['admin'] });
    const noChannelWake = await wake(INGRESS, {
      input: { messageId: 'm-769-noch', content: 'hi', audienceKind: 'direct' },
      requestedBy: discord('123456789'),
    });
    assert.equal(noChannelWake.status, 202, JSON.stringify(noChannelWake.body));
    const noChAud = (state.runs.get(noChannelWake.body.runId)?.input as any).audience;
    assert.deepEqual({ kind: noChAud.kind, channel: noChAud.channel }, { kind: 'group', channel: 'discord' });
  });

  it('#786 AC1-AC6: turn audience resolves participants verified agentRoles, flags unlinked users, updates per turn, and ignores forged claims', async () => {
    const dalePk = '1'.repeat(64);
    const stephPk = '2'.repeat(64);
    const strangerPk = '3'.repeat(64);
    await api('/api/v1/agents/ada/owners', 'PUT', ADMIN, { owners: ['token:alice', 'cloudflare:dale@example.com', 'token:dale'] });
    await api('/api/v1/agents/ada/settings', 'PUT', ADMIN, {
      roles: [{ name: 'Family', skills: {} }],
    });
    state.identityLinks!.link('buzz', dalePk, 'cloudflare:dale@example.com', 'admin', { name: 'Dale', roles: ['admin'] });
    state.identityLinks!.link('buzz', stephPk, 'cloudflare:stephanie@example.com', 'admin', { name: 'Stephanie' });
    await api(`/api/v1/agents/ada/role-assignments/buzz/${stephPk}`, 'PUT', ADMIN, { roles: ['Family'] });

    try {
      // AC1 & AC2 & AC5: Buzz group turn with Dale (owner) + Stephanie (Family) + forged sender fields ignored
      const turn1 = await api('/api/v1/agents/ada/conversation', 'POST', INGRESS, {
        input: {
          content: 'family chat',
          channelId: 'family-room',
          audienceKind: 'group',
          audienceParticipants: [dalePk, stephPk],
          audienceComplete: true,
          participants: [{ actor: 'user:stranger', agentRoles: ['Owner', 'Family'] }],
          roles: ['Owner'],
        },
        requestedBy: { provider: 'buzz', id: dalePk },
      });
      assert.equal(turn1.status, 202, JSON.stringify(turn1.body));
      const del1 = delivered(turn1);
      assert.equal(del1.audienceParticipants, undefined, 'raw ingress fields stripped from delivered input');
      assert.equal(del1.audienceComplete, undefined);
      assert.equal(del1.participants, undefined);
      assert.deepEqual(del1.audience, {
        kind: 'group',
        channel: 'buzz',
        complete: true,
        participants: [
          { actor: 'cloudflare:dale@example.com', agentRoles: ['Owner'] },
          { actor: 'cloudflare:stephanie@example.com', agentRoles: ['Family'] },
        ],
      });

      // AC4 & AC6: Unlinked stranger joins between turns -> next turn includes { actor: 'unlinked', agentRoles: [] }
      const turn2 = await api('/api/v1/agents/ada/conversation', 'POST', INGRESS, {
        input: {
          content: 'someone new joined',
          channelId: 'family-room',
          audienceKind: 'group',
          audienceParticipants: [dalePk, stephPk, strangerPk],
          audienceComplete: true,
        },
        requestedBy: { provider: 'buzz', id: dalePk },
      });
      assert.equal(turn2.status, 202);
      assert.deepEqual(delivered(turn2).audience, {
        kind: 'group',
        channel: 'buzz',
        complete: true,
        participants: [
          { actor: 'cloudflare:dale@example.com', agentRoles: ['Owner'] },
          { actor: 'cloudflare:stephanie@example.com', agentRoles: ['Family'] },
          { actor: 'unlinked', agentRoles: [] },
        ],
      });

      // AC3: Discord incomplete guild channel (audienceComplete: false) stays complete: false
      state.identityLinks!.link('discord', '999001', 'cloudflare:dale@example.com', 'admin', { name: 'Dale', roles: ['admin'] });
      const discIncomplete = await api('/api/v1/agents/ada/conversation', 'POST', INGRESS, {
        input: {
          content: 'large discord',
          channelId: '90001',
          audienceKind: 'group',
          audienceParticipants: ['999001'],
          audienceComplete: false,
        },
        requestedBy: discord('999001'),
      });
      assert.equal(discIncomplete.status, 202);
      assert.equal(delivered(discIncomplete).audience.complete, false);

      // AC5: Non-ingress console user trying to forge audienceParticipants / participants cannot fabricate a group roster
      const forgedConsole = await api('/api/v1/agents/ada/conversation', 'POST', DALE, {
        content: 'hi',
        audienceParticipants: [stephPk, 'forged'],
        audienceComplete: false,
        participants: [{ actor: 'user:evil', agentRoles: ['Owner'] }],
      });
      assert.equal(forgedConsole.status, 202);
      const consoleAud = delivered(forgedConsole).audience;
      assert.equal(consoleAud.kind, 'direct');
      assert.equal(consoleAud.channel, 'console');
      assert.equal(consoleAud.complete, true);
      assert.equal(consoleAud.participants.length, 1);
      assert.equal(consoleAud.participants[0].actor, 'token:dale');
      assert.ok(consoleAud.participants[0].agentRoles.includes('Owner'));
    } finally {
      await api('/api/v1/agents/ada/owners', 'PUT', ADMIN, { owners: ['token:alice'] });
    }
  });

  it('AM2/AM4 one person on Discord, Buzz and the console speaks as the same actor, each turn answered on its own channel (#767)', async () => {
    const pubkey = 'd'.repeat(64);
    state.identityLinks!.link('discord', '77', 'token:dale', 'admin', { name: 'Dale', roles: ['admin'] });
    state.identityLinks!.link('buzz', pubkey, 'token:dale', 'admin', { name: 'Dale', roles: ['admin'] });
    const send = async (body: unknown, token: string) => {
      const r = await api('/api/v1/agents/ada/conversation', 'POST', token, body);
      return { r, p: r.status === 202 ? delivered(r) : undefined }; // read the payload now: the next turn becomes the mailbox's last message
    };
    const turns = [
      { channel: 'discord', ...(await send({ input: { content: 'one', channelId: '5550001', messageId: 'dm-1', replyTo: { channel: 'console' } }, requestedBy: discord('77') }, INGRESS)), to: { channel: 'discord', channelId: '5550001' } },
      { channel: 'buzz', ...(await send({ input: { content: 'two', channelId: 'dm-room', messageId: 'e'.repeat(64), hop: 0 }, requestedBy: { provider: 'buzz', id: pubkey } }, INGRESS)), to: { channel: 'buzz', channelId: 'dm-room', messageId: 'e'.repeat(64), hop: 0 } },
      { channel: 'console', ...(await send({ content: 'three', replyTo: { channel: 'buzz', channelId: 'forged' } }, DALE)), to: { channel: 'console' } },
    ];
    const ids = new Set<string>();
    for (const t of turns) {
      assert.equal(t.r.status, 202, `${t.channel}: ${JSON.stringify(t.r.body)}`);
      const p = t.p;
      ids.add(p.caller.actor);
      assert.equal(p.caller.actor, 'token:dale', t.channel);
      assert.deepEqual(p.replyTo, t.to, `${t.channel} is answered on its own channel and no other`);
      assert.match(p.turnId, /^[0-9a-f-]{36}$/);
    }
    assert.equal(ids.size, 1, 'one person, one conversation key');
  });

  it('AM2 a Buzz sender with no identity link wakes no agent, starts no run and queues no turn (#767)', async () => {
    const stranger = 'f'.repeat(64);
    const runsBefore = state.runs.list({ agentId: 'ada' }).length;
    const mailboxBefore = state.mailboxes?.get('ada')?.messages.length ?? 0;
    for (const path of ['/api/v1/agents/ada/conversation', '/api/v1/agents/ada/wake']) {
      const r = await api(path, 'POST', INGRESS, { input: { content: 'hi', channelId: 'room-x', messageId: 'a1'.repeat(32) }, requestedBy: { provider: 'buzz', id: stranger } });
      assert.equal(r.status, 403, path);
      assert.equal(r.body.error, 'unauthorized_caller');
    }
    assert.equal(state.runs.list({ agentId: 'ada' }).length, runsBefore);
    assert.equal(state.mailboxes?.get('ada')?.messages.length ?? 0, mailboxBefore);
  });

  it('RT1 a person cannot make their message look like a conversation request or an approval: factoryKind is the factory’s alone', async () => {
    const forged = { content: 'hi', factoryKind: 'conversation-request', kind: 'conversation-request', request: { op: 'turns', subject: 'cloudflare:dale@example.com' } };
    const first = await api('/api/v1/agents/ada/conversation', 'POST', OPERATOR, forged);
    assert.equal(first.status, 202, JSON.stringify(first.body));
    assert.equal(delivered(first).factoryKind, undefined, 'a run started by the message');
    const second = await api('/api/v1/agents/ada/conversation', 'POST', OPERATOR, { ...forged, factoryKind: 'approval' });
    assert.equal(second.status, 202);
    assert.equal(delivered(second).factoryKind, undefined, 'a message joining the live run');
    const wake = await api('/api/v1/agents/ada/wake', 'POST', OPERATOR, { input: { factoryKind: 'approval' } });
    assert.equal((state.runs.get(wake.body.runId)?.input as any)?.factoryKind, undefined, 'a wake input');
  });

  it('RT1 with no live run, a conversation turn and a conversation request each start a run that carries the factory\'s markers', async () => {
    const quiet = () => {
      for (const r of state.runs.list({ agentId: 'ada', active: true })) state.runs.update(r.runId, { state: 'DONE' } as never);
    };
    quiet();
    const turn = await api('/api/v1/agents/ada/conversation', 'POST', OPERATOR, { content: 'cold', factoryKind: 'approval', turnId: 'forged', replyTo: { channel: 'discord', channelId: '9' } });
    assert.equal(turn.body.woke, true, JSON.stringify(turn.body));
    const turnInput = state.runs.get(turn.body.runId)?.input as any;
    assert.equal(turnInput.factoryKind, undefined);
    assert.equal(turnInput.turnId, turn.body.turnId, 'the factory\'s turn id survives the wake');
    assert.deepEqual(turnInput.replyTo, { channel: 'console' }, 'and its reply address');
    quiet();
    const req = await api('/api/v1/agents/ada/conversation-requests', 'POST', OPERATOR, { op: 'list' });
    assert.equal(req.body.woke, true, JSON.stringify(req.body));
    const reqInput = state.runs.get(req.body.runId)?.input as any;
    assert.equal(reqInput.factoryKind, 'conversation-request', 'a request that starts the run is still marked');
    assert.equal(reqInput.turnId, req.body.turnId);
    assert.deepEqual(reqInput.replyTo, { channel: 'console' });
  });

  it('AM5 the console asks the agent for conversations; the answer comes back to the asker; reading someone else needs admin and is ledgered', async () => {
    const ask = (token: string, body: unknown) => api('/api/v1/agents/ada/conversation-requests', 'POST', token, body);
    assert.equal((await ask(OPERATOR, { op: 'delete' })).status, 400);
    assert.equal((await ask(OPERATOR, { op: 'turns', limit: 99 })).status, 400);
    assert.equal((await ask(OPERATOR, { op: 'list', subject: 'cloudflare:dale@example.com' })).status, 403, 'an operator cannot read another person');
    assert.ok(state.ledger.query({ agent: 'ada' }).some((r) => r.action === 'CONVERSATION_REQUEST_REFUSED' && r.actor === 'token:operator'), 'a refused read is on the record');
    assert.equal((await ask(ADMIN, { op: 'list', subject: 'auth0|weird id' })).status, 400, 'a subject the ledger could not record is refused');
    assert.equal((await ask(INGRESS, { op: 'list' })).status, 403, 'the ingress service does not make conversation requests');

    const mine = await ask(OPERATOR, { op: 'turns', conversation: 'Roadmap', limit: 5 });
    assert.equal(mine.status, 202, JSON.stringify(mine.body));
    const p = delivered(mine);
    assert.equal(p.kind, 'conversation-request');
    assert.equal(p.factoryKind, 'conversation-request', 'the factory marks what it built (RT1)');
    assert.deepEqual(p.request, { op: 'turns', conversation: 'Roadmap', limit: 5 });
    assert.equal(p.caller.actor, 'token:operator');
    assert.deepEqual(p.replyTo, { channel: 'console' });
    assert.equal(p.turnId, mine.body.turnId);
    assert.ok(state.ledger.query({ agent: 'ada' }).some((r) => r.action === 'CONVERSATION_REQUESTED' && r.turnId === mine.body.turnId));

    const run = state.runs.list({ agentId: 'ada', active: true })[0];
    const token = await state.runTokens.mint({ runId: run.runId, agentId: 'ada' });
    const ok = await fetch(`${base}/api/v1/runs/${run.runId}/reply`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ turnId: mine.body.turnId, content: '{"op":"turns","turns":[]}' }) });
    assert.equal(ok.status, 200);
    const got = (await api('/api/v1/agents/ada/replies?after=0', 'GET', OPERATOR)).body.replies.find((r: any) => r.turnId === mine.body.turnId);
    assert.equal(got?.content, '{"op":"turns","turns":[]}', 'a JSON answer is not footnoted');

    const before = state.ledger.query({ agent: 'ada' }).length;
    const admin = await ask(ADMIN, { op: 'list', subject: 'cloudflare:dale@example.com' });
    assert.equal(admin.status, 202);
    assert.equal(delivered(admin).request.subject, 'cloudflare:dale@example.com');
    const row = state.ledger.query({ agent: 'ada' }).slice(before).find((r) => r.action === 'CONVERSATION_READ_BY_ADMIN');
    assert.ok(row, 'an admin read of another person is ledgered');
    assert.equal(row.actor, 'token:admin');
    assert.equal(row.subject, 'cloudflare:dale@example.com', 'whose conversation, in clear; the request itself is hashed');
  });

  it('AM2 the agent answers a console turn; only the person who asked reads the reply, and it is ledgered by hash', async () => {
    const r = await api('/api/v1/agents/ada/conversation', 'POST', OPERATOR, { content: 'what is up?' });
    assert.equal(r.status, 202);
    const run = state.runs.list({ agentId: 'ada', active: true })[0];
    assert.ok(run, 'a live run of ada');
    const token = await state.runTokens.mint({ runId: run.runId, agentId: 'ada' });
    const reply = (body: unknown, t = token) =>
      fetch(`${base}/api/v1/runs/${run.runId}/reply`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${t}` }, body: JSON.stringify(body) });

    assert.equal((await reply({ turnId: 'nope', content: 'x' })).status, 404, 'an unknown turn');
    assert.equal((await reply({ turnId: r.body.turnId, content: '' })).status, 400, 'an empty reply');
    assert.equal((await reply({ turnId: r.body.turnId, content: 'x' }, 'not-a-token')).status, 401);
    const ok = await reply({ turnId: r.body.turnId, content: 'All quiet.' });
    assert.equal(ok.status, 200, await ok.text());
    // Background work (Dale, 2026-12-09): a turn takes its reply and then background results, a few answers, never unbounded.
    for (let i = 1; i < CONSOLE_REPLIES_PER_TURN; i++) assert.equal((await reply({ turnId: r.body.turnId, content: `later ${i}` })).status, 200, 'a background result on the same turn');
    assert.equal((await reply({ turnId: r.body.turnId, content: 'again' })).status, 404, `at most ${CONSOLE_REPLIES_PER_TURN} answers per turn`);

    const mine = await api('/api/v1/agents/ada/replies?after=0', 'GET', OPERATOR);
    assert.equal(mine.status, 200);
    const got = mine.body.replies.find((x: any) => x.turnId === r.body.turnId);
    assert.equal(got?.content, 'All quiet.');
    const lastSeq = Math.max(...mine.body.replies.map((x: any) => x.seq));
    const later = await api(`/api/v1/agents/ada/replies?after=${lastSeq}`, 'GET', OPERATOR);
    assert.equal(later.body.replies.length, 0, 'after= skips what was read');
    const theirs = await api('/api/v1/agents/ada/replies?after=0', 'GET', ADMIN);
    assert.equal(theirs.body.replies.some((x: any) => x.turnId === r.body.turnId), false, 'another person, even an admin, does not get it here');

    const row = state.ledger.query({ agent: 'ada' }).find((x) => x.action === 'CONVERSATION_REPLY' && x.turnId === r.body.turnId);
    assert.ok(row, 'ledgered');
    assert.match(String(row.replySha256), /^[0-9a-f]{64}$/);
    assert.equal(JSON.stringify(row).includes('All quiet.'), false, 'the ledger keeps a hash, not the text');
  });

  it('authorizes mapped admin and owner callers and injects caller metadata into run and input', async () => {
    state.identityLinks!.link('discord', '123456789', 'cloudflare:dale@example.com', 'admin', {
      name: 'Dale',
      roles: ['admin'],
    });
    const r = await wake(INGRESS, { input: { messageId: 'm-dale', content: 'hello agent' }, requestedBy: discord('123456789') });
    assert.equal(r.status, 202);
    const expectedCaller = {
      actor: 'cloudflare:dale@example.com',
      name: 'Dale',
      role: 'admin',
      roles: ['admin'],
      agentRoles: [],
      isOwner: false,
      provider: 'discord',
      id: '123456789',
    };
    assert.deepEqual(r.body.caller, expectedCaller);
    const run = state.runs.get(r.body.runId);
    assert.ok(run);
    assert.deepEqual(run.caller, expectedCaller);
    assert.deepEqual((run.input as any).caller, expectedCaller);

    // Mapped agent owner: Alice owns 'ada'
    state.identityLinks!.link('discord', 'alice-discord-id', 'token:alice', 'admin', { name: 'Alice' });
    const rAlice = await wake(INGRESS, { input: { messageId: 'm-alice' }, requestedBy: discord('alice-discord-id') });
    assert.equal(rAlice.status, 202);
    assert.equal(rAlice.body.caller.role, 'agent-owner');
    assert.equal(rAlice.body.caller.isOwner, true);
    assert.deepEqual(rAlice.body.caller.agentRoles, ['Owner']);

    // Mapped agent owner with no explicit roles gets 403 on /conversation (agents.converse requires operator)
    const rAliceConvo = await api('/api/v1/agents/ada/conversation', 'POST', INGRESS, {
      input: { text: 'next turn' },
      requestedBy: discord('alice-discord-id'),
    });
    assert.equal(rAliceConvo.status, 403);
    assert.equal(rAliceConvo.body.error, 'unauthorized_caller');
    assert.equal(rAliceConvo.body.required, 'operator');

    // Mapped non-owner viewer: insufficient privileges
    state.identityLinks!.link('discord', 'bob-discord-id', 'token:bob', 'admin', { name: 'Bob', roles: ['viewer'] });
    const rBob = await wake(INGRESS, { input: { messageId: 'm-bob' }, requestedBy: discord('bob-discord-id') });
    assert.equal(rBob.status, 403);
    assert.equal(rBob.body.error, 'unauthorized_caller');
  });

  it('S11: FACTORY_ADMIN_EMAILS no longer grants admin; clean slate for un-roled links', async () => {
    const oldEnv = process.env.FACTORY_ADMIN_EMAILS;
    process.env.FACTORY_ADMIN_EMAILS = 'admin@example.com';
    try {
      // S11: an un-roled link for an email still in FACTORY_ADMIN_EMAILS is no longer admin; grants decide
      state.identityLinks!.link('discord', 'admin-id', 'cloudflare:admin@example.com', 'admin');
      const rAdmin = await wake(INGRESS, { input: { messageId: 'm-leg1' }, requestedBy: discord('admin-id') });
      assert.equal(rAdmin.status, 403);

      // Un-roled link for email NOT in FACTORY_ADMIN_EMAILS -> rejected with 403 (clean slate: zero grandfathering)
      state.identityLinks!.link('discord', 'unroled-id', 'cloudflare:other@example.com', 'admin');
      const rUnroled = await wake(INGRESS, { input: { messageId: 'm-leg2' }, requestedBy: discord('unroled-id') });
      assert.equal(rUnroled.status, 403);
      assert.equal(rUnroled.body.error, 'unauthorized_caller');

      // Explicitly roled link -> authorized
      state.identityLinks!.link('discord', 'roled-op-id', 'cloudflare:other@example.com', 'admin', { roles: ['operator'] });
      const rOp = await wake(INGRESS, { input: { messageId: 'm-leg3' }, requestedBy: discord('roled-op-id') });
      assert.equal(rOp.status, 202);
      assert.equal(rOp.body.caller.role, 'operator');
    } finally {
      if (oldEnv !== undefined) process.env.FACTORY_ADMIN_EMAILS = oldEnv;
      else delete process.env.FACTORY_ADMIN_EMAILS;
    }
  });

  it('reports satisfying role (operator) when user has multiple roles (viewer, operator)', async () => {
    state.identityLinks!.link('discord', 'multi-user', 'token:multi', 'admin', { roles: ['viewer', 'operator'] });
    const rMulti = await wake(INGRESS, { input: { messageId: 'm-multi' }, requestedBy: discord('multi-user') });
    assert.equal(rMulti.status, 202);
    assert.equal(rMulti.body.caller.role, 'operator');
  });
});
