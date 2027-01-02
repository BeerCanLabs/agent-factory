// #781 (AM2, AM5, S1, E3, GAP-345): durable unprompted console DMs, unread counts, restart persistence, privacy, and `private_dm` capability.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore, MemoryDocBackend, PrincipalStore, type PrincipalsDoc } from '@beercanlabs/factory-bouncer';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { FileConfigBackend, VersionedConfigStore } from '@beercanlabs/factory-registrar';
import { createFactoryServer, type FactoryState } from './app.js';
import { ConsoleDmStore } from './console-dm.js';
import { IdentityLinkStore } from './identity-links.js';

const ADMIN = 'admin-console-dm';
const OPERATOR = 'operator-console-dm';
const ALICE = 'alice-console-dm';
const BOB = 'bob-console-dm';
const VIEWER = 'viewer-console-dm';
const SHA = '2'.repeat(40);
const SECRET_VALUE = ['console', 'dm', 'secret', '9876543210'].join('-');

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no port');
  return addr.port;
}

async function reqJson(base: string, path: string, method = 'GET', token?: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined || method === 'GET' ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

describe('console DM durability, unread counts, privacy, and capability (#781)', { concurrency: false }, () => {
  let dir: string;
  let dmFile: string;
  let cp: http.Server;
  let state: FactoryState;
  let base: string;
  let adaRunId: string;
  let adaRunToken: string;
  let echoRunId: string;
  let echoRunToken: string;

  async function bootServer(existingConfigs?: VersionedConfigStore, existingLedger?: MemoryLedger): Promise<{ server: http.Server; st: FactoryState; url: string }> {
    const principals = await PrincipalStore.open(new MemoryDocBackend<PrincipalsDoc>());
    await principals.create({ id: 'user:alice', displayName: 'Alice', emails: ['alice@example.com'], by: 'test' });
    const st = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger: existingLedger ?? new MemoryLedger(),
      auth: {
        name: 'composite-test',
        async verify(authorization?: string) {
          if (authorization === `Bearer ${ALICE}`) {
            return { ok: true, principal: { actor: 'user:alice', roles: ['operator'] } };
          }
          if (authorization === 'Bearer alice-cloudflare') {
            return { ok: true, principal: { actor: 'cloudflare:alice@example.com', roles: ['operator'] } };
          }
          return bearerAuth([
            { name: 'admin', token: ADMIN, roles: ['admin'] },
            { name: 'operator', token: OPERATOR, roles: ['operator'] },
            { name: 'bob', token: BOB, roles: ['operator'] },
            { name: 'viewer', token: VIEWER, roles: ['viewer'] },
          ]).verify(authorization);
        },
      },
      version: '0.1.0',
      providers: [],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('console-dm-e2e-run-token-key-0123456789abcdef'),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      resolveCommit: async () => SHA,
      secretValues: new Set([SECRET_VALUE]),
      idleMs: 0,
      defaultModel: 'gemini-2.0-flash',
      idleTimers: new Map(),
      principals,
      identityLinks: new IdentityLinkStore(join(dir, 'links')),
      consoleDms: new ConsoleDmStore(dmFile),
    } as unknown as FactoryState;
    st.configs = existingConfigs ?? (await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config'))));
    const server = createFactoryServer(st);
    const port = await listen(server);
    return { server, st, url: `http://127.0.0.1:${port}` };
  }

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-console-dm-'));
    dmFile = join(dir, 'console-dms.json');
    const booted = await bootServer();
    cp = booted.server;
    state = booted.st;
    base = booted.url;

    const regAda = await reqJson(base, '/api/v1/registry/agents', 'POST', ADMIN, {
      repo: 'https://github.com/beercanlabs/SM-ada',
      commit: SHA,
      cartridge: { memory: { archetype: 'personal-assistant' }, id: 'ada', name: 'Ada' },
    });
    assert.equal(regAda.status, 201, JSON.stringify(regAda.body));
    assert.equal((await reqJson(base, '/api/v1/agents/ada/owners', 'PUT', ADMIN, { owners: ['user:alice'] })).status, 200);

    const regEcho = await reqJson(base, '/api/v1/registry/agents', 'POST', ADMIN, {
      repo: 'https://github.com/beercanlabs/SM-echo',
      commit: SHA,
      cartridge: { memory: { archetype: 'purpose-built' }, id: 'echo', name: 'Echo' },
    });
    assert.equal(regEcho.status, 201, JSON.stringify(regEcho.body));

    const wakeAda = await reqJson(base, '/api/v1/agents/ada/wake', 'POST', OPERATOR, { input: { messageId: 'dm-1', content: 'hi ada' } });
    assert.equal(wakeAda.status, 202, JSON.stringify(wakeAda.body));
    adaRunId = wakeAda.body.runId;
    adaRunToken = await state.runTokens.mint({ runId: adaRunId, agentId: 'ada' });

    const wakeEcho = await reqJson(base, '/api/v1/agents/echo/wake', 'POST', OPERATOR, { input: { messageId: 'dm-2', content: 'hi echo' } });
    assert.equal(wakeEcho.status, 202, JSON.stringify(wakeEcho.body));
    echoRunId = wakeEcho.body.runId;
    echoRunToken = await state.runTokens.mint({ runId: echoRunId, agentId: 'echo' });
  });

  after(() => {
    cp?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('AC1/AC3 sends a console DM, stores required fields, applies redaction + provenance, and ledgers CONSOLE_DM_SENT with no content', async () => {
    // Seed an LLM model-api call in ledger without calling tools so AP3 footnote triggers consistently with replies.
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: 'ada',
      runId: adaRunId,
      type: 'llm',
      route: 'models',
      actor: `run:ada:${adaRunId}`,
    });

    const res = await reqJson(base, `/api/v1/runs/${adaRunId}/console-dm`, 'POST', adaRunToken, {
      content: `Follow-up ready with key ${SECRET_VALUE}. Posted at https://x.com/ada/status/1234567890.`,
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.ok, true);
    assert.equal(res.body.delivered, 'console');
    assert.equal(typeof res.body.seq, 'number');

    const stored = state.consoleDms!.snapshot();
    assert.equal(stored.length, 1);
    const dm = stored[0];
    assert.equal(dm.agentId, 'ada');
    assert.equal(dm.actor, 'token:operator');
    assert.equal(dm.kind, 'dm');
    assert.equal(dm.unread, true);
    assert.equal(dm.seq, res.body.seq);
    assert.ok(!dm.content.includes(SECRET_VALUE), 'secret must be redacted from console DM');
    assert.ok(dm.content.includes('Action unverified'), 'unverified action claim banner added');
    assert.equal(dm.footnote, '[no model or tools used]', 'same provenance footnote as console replies');

    const ledgerRows = state.ledger.query({ agent: 'ada' }).filter((r) => r.action === 'CONSOLE_DM_SENT');
    assert.equal(ledgerRows.length, 1);
    assert.equal(ledgerRows[0].surface, 'console');
    assert.ok(!JSON.stringify(ledgerRows[0]).includes('Follow-up'), 'ledger row must not contain DM content (E3)');
    assert.match(String(ledgerRows[0].replySha256), /^[0-9a-f]{64}$/);
    const unverifiedRows = state.ledger.query({ agent: 'ada' }).filter((r) => r.action === 'UNVERIFIED_ACTION_CLAIM');
    assert.equal(unverifiedRows.length, 1, 'AP1 provenance check logs unverified action claim');

    // Sending to agent owner (`user:alice`, or cloudflare email alias) also succeeds.
    const toOwner = await reqJson(base, `/api/v1/runs/${adaRunId}/console-dm`, 'POST', adaRunToken, {
      content: 'Owner-only status update.',
      to: 'cloudflare:alice@example.com',
    });
    assert.equal(toOwner.status, 200, JSON.stringify(toOwner.body));
  });

  it('AC2 refuses non-caller/non-owner recipients, smoke runs, helper runs, bad tokens, and empty content', async () => {
    const beforeCount = state.consoleDms!.snapshot().length;

    const mallory = await reqJson(base, `/api/v1/runs/${adaRunId}/console-dm`, 'POST', adaRunToken, {
      content: 'leak attempt',
      to: 'token:mallory',
    });
    assert.equal(mallory.status, 403);
    assert.equal(mallory.body.error, 'recipient_not_allowed');

    const badAuth = await reqJson(base, `/api/v1/runs/${adaRunId}/console-dm`, 'POST', 'not-a-run-token', {
      content: 'unauth',
    });
    assert.equal(badAuth.status, 401);

    const blank = await reqJson(base, `/api/v1/runs/${adaRunId}/console-dm`, 'POST', adaRunToken, { content: '   ' });
    assert.equal(blank.status, 400);

    const savedTrigger = state.runs.get(adaRunId)!.trigger;
    state.runs.update(adaRunId, { trigger: 'smoke' });
    const smoke = await reqJson(base, `/api/v1/runs/${adaRunId}/console-dm`, 'POST', adaRunToken, { content: 'smoke dm' });
    assert.equal(smoke.status, 403);
    assert.equal(smoke.body.error, 'recipient_not_allowed');
    state.runs.update(adaRunId, { trigger: savedTrigger });

    state.runs.update(adaRunId, { parentRunId: 'parent-run-1' });
    const helper = await reqJson(base, `/api/v1/runs/${adaRunId}/console-dm`, 'POST', adaRunToken, { content: 'helper dm' });
    assert.equal(helper.status, 403);
    assert.equal(helper.body.error, 'recipient_not_allowed');
    state.runs.update(adaRunId, { parentRunId: undefined });

    assert.equal(state.consoleDms!.snapshot().length, beforeCount, 'refused requests must store nothing');
  });

  it('AC9 console declares private_dm: true in default dmRegistry, appears in /dm-surfaces, and delivers via POST /dm', async () => {
    // Operator has no Discord link yet -> console is still offered automatically.
    const listBefore = await reqJson(base, `/api/v1/runs/${adaRunId}/dm-surfaces`, 'GET', adaRunToken);
    assert.equal(listBefore.status, 200);
    assert.deepEqual(listBefore.body.surfaces, [{ surface: 'console', private_dm: true }]);

    // Link Discord for Operator -> both discord and console appear.
    state.identityLinks!.link('discord', '999888777666555', 'token:operator', 'admin', { name: 'Operator' });
    const listBoth = await reqJson(base, `/api/v1/runs/${adaRunId}/dm-surfaces`, 'GET', adaRunToken);
    assert.equal(listBoth.status, 200);
    assert.deepEqual(
      listBoth.body.surfaces.map((s: any) => s.surface),
      ['discord', 'console'],
    );
    state.identityLinks!.unlink('discord', '999888777666555');

    const viaGeneric = await reqJson(base, `/api/v1/runs/${adaRunId}/dm`, 'POST', adaRunToken, {
      surface: 'console',
      content: 'Delivered through generic /dm console adapter.',
    });
    assert.equal(viaGeneric.status, 200, JSON.stringify(viaGeneric.body));
    assert.equal(viaGeneric.body.delivered, 'console');
  });

  it('AC4/AC5/AC6/AC7 unread counts, restart survival, ordered replies, mark read on open, and privacy isolation', async () => {
    // Also send a DM from echo and a regular turn reply from ada so ordering is exercised.
    assert.equal(
      (await reqJson(base, `/api/v1/runs/${echoRunId}/console-dm`, 'POST', echoRunToken, { content: 'Echo ping.' })).status,
      200,
    );
    const turn = await reqJson(base, '/api/v1/agents/ada/conversation', 'POST', OPERATOR, { content: 'status?' });
    assert.equal(turn.status, 202);
    const liveAda = state.runs.list({ agentId: 'ada', active: true })[0]!;
    const liveAdaToken = await state.runTokens.mint({ runId: liveAda.runId, agentId: 'ada' });
    assert.equal(
      (await reqJson(base, `/api/v1/runs/${liveAda.runId}/reply`, 'POST', liveAdaToken, { turnId: turn.body.turnId, content: 'Inline reply.' })).status,
      200,
    );
    assert.equal(
      (await reqJson(base, `/api/v1/runs/${liveAda.runId}/console-dm`, 'POST', liveAdaToken, { content: 'Second DM after reply.' })).status,
      200,
    );

    // Confirm mixed [console DMs + turn reply] ordering for Alice/Operator before restart clears in-memory consoleReplies.
    // Use Alice here so Operator's 4 unread DMs stay unread across the simulated restart below!
    const aliceTurn = await reqJson(base, '/api/v1/agents/ada/conversation', 'POST', ALICE, { content: 'hi ada as alice' });
    assert.equal(aliceTurn.status, 202);
    assert.equal(
      (await reqJson(base, `/api/v1/runs/${liveAda.runId}/reply`, 'POST', liveAdaToken, { turnId: aliceTurn.body.turnId, content: 'Alice inline reply.' })).status,
      200,
    );
    assert.equal(
      (await reqJson(base, `/api/v1/runs/${liveAda.runId}/console-dm`, 'POST', liveAdaToken, { content: 'Alice follow-up DM.', to: 'user:alice' })).status,
      200,
    );

    // AC6 before restart: Operator has 3 unread on ada + 1 unread on echo; Alice (owner) has 2 unread on ada.
    const opUnreadBefore = await reqJson(base, '/api/v1/me/unread', 'GET', OPERATOR);
    assert.equal(opUnreadBefore.status, 200);
    assert.deepEqual(opUnreadBefore.body, { total: 4, byAgent: { ada: 3, echo: 1 } });

    const aliceUnread = await reqJson(base, '/api/v1/me/unread', 'GET', ALICE);
    assert.equal(aliceUnread.status, 200);
    assert.deepEqual(aliceUnread.body, { total: 2, byAgent: { ada: 2 } });
    // Alias continuity: Alice reading unread via her mapped cloudflare email sees the same count.
    assert.deepEqual((await reqJson(base, '/api/v1/me/unread', 'GET', 'alice-cloudflare')).body, { total: 2, byAgent: { ada: 2 } });

    // Alice opens her conversation -> sees [Owner DM (unprompted), Inline reply (turnId), Follow-up DM (unprompted)] in seq order.
    const aliceReplies = await reqJson(base, '/api/v1/agents/ada/replies?after=0', 'GET', ALICE);
    assert.equal(aliceReplies.status, 200);
    assert.deepEqual(
      aliceReplies.body.replies.map((x: any) => ({ content: x.content, kind: x.kind ?? 'reply', unprompted: Boolean(x.unprompted), hasTurnId: Boolean(x.turnId) })),
      [
        { content: 'Owner-only status update.', kind: 'dm', unprompted: true, hasTurnId: false },
        { content: 'Alice inline reply.', kind: 'reply', unprompted: false, hasTurnId: true },
        { content: 'Alice follow-up DM.', kind: 'dm', unprompted: true, hasTurnId: false },
      ],
    );
    assert.deepEqual((await reqJson(base, '/api/v1/me/unread', 'GET', ALICE)).body, { total: 0, byAgent: {} });

    // Also leave 1 fresh unread DM for Alice across restart to assert post-restart per-user unread independence.
    assert.equal(
      (await reqJson(base, `/api/v1/runs/${liveAda.runId}/console-dm`, 'POST', liveAdaToken, { content: 'Alice unread before restart.', to: 'user:alice' })).status,
      200,
    );

    // AC7 privacy before reading: Bob, Viewer (even with ?actor=), and Admin see 0 unread and cannot read Operator's DMs.
    assert.deepEqual((await reqJson(base, '/api/v1/me/unread', 'GET', BOB)).body, { total: 0, byAgent: {} });
    assert.deepEqual((await reqJson(base, '/api/v1/me/unread?actor=token:operator', 'GET', VIEWER)).body, { total: 0, byAgent: {} });
    assert.deepEqual((await reqJson(base, '/api/v1/me/unread', 'GET', ADMIN)).body, { total: 0, byAgent: {} });
    assert.equal((await reqJson(base, '/api/v1/agents/ada/replies?after=0', 'GET', VIEWER)).status, 403);
    assert.deepEqual((await reqJson(base, '/api/v1/agents/ada/replies?after=0', 'GET', BOB)).body.replies, []);
    assert.deepEqual((await reqJson(base, '/api/v1/agents/ada/replies?after=0', 'GET', ADMIN)).body.replies, []);

    // Reading conversationId sub-stream does NOT return or clear general unprompted DMs.
    const voiceOnly = await reqJson(base, '/api/v1/agents/ada/replies?after=0&conversationId=voice-99', 'GET', OPERATOR);
    assert.equal(voiceOnly.status, 200);
    assert.deepEqual(voiceOnly.body.replies, []);
    assert.deepEqual((await reqJson(base, '/api/v1/me/unread', 'GET', OPERATOR)).body, { total: 4, byAgent: { ada: 3, echo: 1 } });

    // AC4 simulate control-plane restart: stop cp, start cp2 reading persisted console-dms.json.
    cp.close();
    const restarted = await bootServer(state.configs, state.ledger);
    cp = restarted.server;
    state = restarted.st;
    base = restarted.url;
    await reqJson(base, '/api/v1/registry/agents', 'POST', ADMIN, {
      repo: 'https://github.com/beercanlabs/SM-ada',
      commit: SHA,
      cartridge: { memory: { archetype: 'personal-assistant' }, id: 'ada', name: 'Ada' },
    });
    await reqJson(base, '/api/v1/registry/agents', 'POST', ADMIN, {
      repo: 'https://github.com/beercanlabs/SM-echo',
      commit: SHA,
      cartridge: { memory: { archetype: 'purpose-built' }, id: 'echo', name: 'Echo' },
    });

    // Unread counts survive restart intact.
    assert.deepEqual((await reqJson(base, '/api/v1/me/unread', 'GET', OPERATOR)).body, { total: 4, byAgent: { ada: 3, echo: 1 } });
    assert.deepEqual((await reqJson(base, '/api/v1/me/unread', 'GET', ALICE)).body, { total: 1, byAgent: { ada: 1 } });

    // AC5/AC6 Opening Ada conversation shows DMs in seq order marked unprompted, and clears Ada unread count only.
    const adaReplies = await reqJson(base, '/api/v1/agents/ada/replies?after=0', 'GET', OPERATOR);
    assert.equal(adaReplies.status, 200);
    const list = adaReplies.body.replies as Array<any>;
    assert.equal(list.length, 3, 'all 3 console DMs for ada survived restart');
    assert.ok(list.every((r) => r.kind === 'dm' && r.unprompted === true && r.unread === false));
    assert.ok(list[0].seq < list[1].seq && list[1].seq < list[2].seq, 'sorted in ascending seq order');
    assert.match(list[0].content, /Action unverified/);
    assert.equal(list[1].content, 'Delivered through generic /dm console adapter.');
    assert.equal(list[2].content, 'Second DM after reply.');

    // Cursor `after=` skips already-fetched DMs and keeps order across replies.
    const incremental = await reqJson(base, `/api/v1/agents/ada/replies?after=${list[1].seq}`, 'GET', OPERATOR);
    assert.equal(incremental.body.replies.length, 1);
    assert.equal(incremental.body.replies[0].content, 'Second DM after reply.');

    assert.deepEqual((await reqJson(base, '/api/v1/me/unread', 'GET', OPERATOR)).body, { total: 1, byAgent: { echo: 1 } });
    assert.deepEqual((await reqJson(base, '/api/v1/me/unread', 'GET', ALICE)).body, { total: 1, byAgent: { ada: 1 } }, 'reading as operator must not clear alice unread');

    // Restart again: cleared unread stays cleared on disk, while read DMs stay readable in history.
    cp.close();
    const restarted2 = await bootServer(state.configs, state.ledger);
    cp = restarted2.server;
    state = restarted2.st;
    base = restarted2.url;
    await reqJson(base, '/api/v1/registry/agents', 'POST', ADMIN, {
      repo: 'https://github.com/beercanlabs/SM-ada',
      commit: SHA,
      cartridge: { memory: { archetype: 'personal-assistant' }, id: 'ada', name: 'Ada' },
    });
    assert.deepEqual((await reqJson(base, '/api/v1/me/unread', 'GET', OPERATOR)).body, { total: 1, byAgent: { echo: 1 } });
    const adaHistory = await reqJson(base, '/api/v1/agents/ada/replies?after=0', 'GET', OPERATOR);
    assert.equal(adaHistory.body.replies.length, 3, 'read DMs stay retained for >=30 days after restart');
  });

  it('AC4 retains unread DMs indefinitely until read and read DMs for at least 30 days', () => {
    let clock = Date.parse('2026-11-01T00:00:00.000Z');
    const storePath = join(dir, 'retention.json');
    const s1 = new ConsoleDmStore(storePath, { now: () => clock });
    s1.append({ agentId: 'ada', actor: 'token:operator', runId: 'r1', content: 'stay-until-read' });
    s1.append({ agentId: 'ada', actor: 'token:bob', runId: 'r2', content: 'keep-30-days' });
    s1.readForAgent('ada', new Set(['token:bob']), 0); // marks bob's DM read at day 0

    // Day 29 + reload -> both kept.
    clock += 29 * 24 * 60 * 60 * 1000;
    const s2 = new ConsoleDmStore(storePath, { now: () => clock });
    assert.equal(s2.snapshot().length, 2, 'read DM kept for at least 30 days');

    // Day 45 + reload -> expired read DM pruned, unread DM STILL kept!
    clock += 16 * 24 * 60 * 60 * 1000;
    const s3 = new ConsoleDmStore(storePath, { now: () => clock });
    assert.deepEqual(
      s3.snapshot().map((d) => d.content),
      ['stay-until-read'],
      'unread DM stays until read even past 30 days',
    );
  });
  // E5-S2 (#1161): when no reply can arrive, the factory names the cause.
  describe('E5-S2 console reply cause', { concurrency: false }, () => {
    async function registerAgent(id: string): Promise<void> {
      const reg = await reqJson(base, '/api/v1/registry/agents', 'POST', ADMIN, {
        repo: `https://github.com/beercanlabs/SM-${id}`,
        commit: SHA,
        cartridge: { memory: { archetype: 'purpose-built' }, id, name: id },
      });
      assert.equal(reg.status, 201, JSON.stringify(reg.body));
      (state.agents.get(id) as { state: string }).state = 'SLEEPING';
    }

    before(() => {
      // Registered agents use the cartridge's default model; the healthy fixture offers it.
      state.modelCatalog = { 'gemini-2.0-flash': { provider: 'google', id: 'gemini-2.0-flash' } as never };
    });

    it('AC a: no agent running names no_agent_running', async () => {
      await registerAgent('parked');
      (state.agents.get('parked') as { state: string }).state = 'PENDING_DEPLOY';
      const out = await reqJson(base, '/api/v1/agents/parked/conversation', 'POST', OPERATOR, { content: 'anyone there?' });
      assert.equal(out.body.cause, 'no_agent_running', JSON.stringify(out.body));
    });

    it('AC b: no model route names no_model_route', async () => {
      await registerAgent('unrouted');
      const saved = state.modelCatalog;
      state.modelCatalog = {};
      try {
        const out = await reqJson(base, '/api/v1/agents/unrouted/conversation', 'POST', OPERATOR, { content: 'hello?' });
        assert.equal(out.body.cause, 'no_model_route', JSON.stringify(out.body));
      } finally {
        state.modelCatalog = saved;
      }
    });

    it('AC c: a turn the agent does not answer in time names agent_unreachable on the replies feed', async () => {
      (state.agents.get('ada') as { state: string }).state = 'SLEEPING';
      const out = await reqJson(base, '/api/v1/agents/ada/conversation', 'POST', OPERATOR, { content: 'are you there?' });
      assert.equal(out.status, 202, JSON.stringify(out.body));
      assert.equal(out.body.cause, undefined);
      const fresh = await reqJson(base, '/api/v1/agents/ada/replies?after=0', 'GET', OPERATOR);
      assert.equal(fresh.body.cause, undefined, 'not yet overdue');
      const turn = state.consoleTurns!.get(out.body.turnId)!;
      turn.at -= 5 * 60 * 1000;
      const late = await reqJson(base, '/api/v1/agents/ada/replies?after=0', 'GET', OPERATOR);
      assert.equal(late.body.cause, 'agent_unreachable', JSON.stringify(late.body));
      // Another person's feed never carries this person's cause.
      assert.equal((await reqJson(base, '/api/v1/agents/ada/replies?after=0', 'GET', BOB)).body.cause, undefined);
    });

    it('F1: a stale unanswered turn followed by an answered one returns no cause', async () => {
      const stale = await reqJson(base, '/api/v1/agents/ada/conversation', 'POST', OPERATOR, { content: 'old question' });
      state.consoleTurns!.get(stale.body.turnId)!.at -= 10 * 60 * 1000;
      const next = await reqJson(base, '/api/v1/agents/ada/conversation', 'POST', OPERATOR, { content: 'new question' });
      const run = state.runs.list({ agentId: 'ada', active: true })[0]!;
      const token = await state.runTokens.mint({ runId: run.runId, agentId: 'ada' });
      assert.equal((await reqJson(base, `/api/v1/runs/${run.runId}/reply`, 'POST', token, { turnId: next.body.turnId, content: 'answer' })).status, 200);
      const feed = await reqJson(base, '/api/v1/agents/ada/replies?after=0', 'GET', OPERATOR);
      assert.equal(feed.body.cause, undefined, JSON.stringify(feed.body));
    });

    it('N1: a pruned reply entry on an answered turn still gives no cause', async () => {
      const sent = await reqJson(base, '/api/v1/agents/ada/conversation', 'POST', OPERATOR, { content: 'prune me' });
      const run = state.runs.list({ agentId: 'ada', active: true })[0]!;
      const token = await state.runTokens.mint({ runId: run.runId, agentId: 'ada' });
      assert.equal((await reqJson(base, `/api/v1/runs/${run.runId}/reply`, 'POST', token, { turnId: sent.body.turnId, content: 'done' })).status, 200);
      state.consoleTurns!.get(sent.body.turnId)!.at -= 10 * 60 * 1000;
      state.consoleReplies = [];
      const feed = await reqJson(base, '/api/v1/agents/ada/replies?after=0', 'GET', OPERATOR);
      assert.equal(feed.body.cause, undefined, JSON.stringify(feed.body));
    });

    it('AC d: a healthy fixture sends with no cause', async () => {
      await registerAgent('healthy');
      const out = await reqJson(base, '/api/v1/agents/healthy/conversation', 'POST', OPERATOR, { content: 'hi' });
      assert.equal(out.status, 202, JSON.stringify(out.body));
      assert.equal('cause' in out.body, false);
      const feed = await reqJson(base, '/api/v1/agents/healthy/replies?after=0', 'GET', OPERATOR);
      assert.equal('cause' in feed.body, false);
    });

    it('a Bedrock agent whose policy names the catalog model is not reported as having no model route', async () => {
      await registerAgent('ga-owner-check');
      const agent = state.agents.get('ga-owner-check') as { model?: string; state: string };
      agent.model = 'us.anthropic.claude-sonnet-4-6';
      agent.state = 'SLEEPING';
      state.policies.set('ga-owner-check', { routes: ['models'], models: ['claude-sonnet-4-6'] });
      const saved = state.modelCatalog;
      state.modelCatalog = {
        ...(saved ?? {}),
        'claude-sonnet-4-6': { provider: 'bedrock-converse', id: 'us.anthropic.claude-sonnet-4-6' } as never,
      };
      try {
        const out = await reqJson(base, '/api/v1/agents/ga-owner-check/conversation', 'POST', OPERATOR, {
          content: 'Reply with exactly: owner check ok',
        });
        assert.equal(out.status, 202, JSON.stringify(out.body));
        assert.equal('cause' in out.body, false, JSON.stringify(out.body));
        const feed = await reqJson(base, '/api/v1/agents/ga-owner-check/replies?after=0', 'GET', OPERATOR);
        assert.equal('cause' in feed.body, false, JSON.stringify(feed.body));
        const turn = state.consoleTurns!.get(out.body.turnId)!;
        turn.at -= 5 * 60 * 1000;
        const late = await reqJson(base, '/api/v1/agents/ga-owner-check/replies?after=0', 'GET', OPERATOR);
        assert.equal(late.body.cause, 'agent_unreachable', JSON.stringify(late.body));
      } finally {
        state.modelCatalog = saved;
      }
    });

    it('a genuinely unrouted agent still names no_model_route', async () => {
      await registerAgent('still-unrouted');
      const agent = state.agents.get('still-unrouted') as { model?: string; state: string };
      agent.model = 'us.anthropic.claude-sonnet-4-6';
      agent.state = 'SLEEPING';
      state.policies.set('still-unrouted', { routes: ['models'], models: ['not-offered'] });
      const saved = state.modelCatalog;
      state.modelCatalog = {
        'claude-sonnet-4-6': { provider: 'bedrock-converse', id: 'us.anthropic.claude-sonnet-4-6' } as never,
      };
      try {
        const out = await reqJson(base, '/api/v1/agents/still-unrouted/conversation', 'POST', OPERATOR, { content: 'hello?' });
        assert.equal(out.body.cause, 'no_model_route', JSON.stringify(out.body));
        const turn = state.consoleTurns!.get(out.body.turnId)!;
        turn.at -= 5 * 60 * 1000;
        const late = await reqJson(base, '/api/v1/agents/still-unrouted/replies?after=0', 'GET', OPERATOR);
        assert.equal(late.body.cause, 'no_model_route', JSON.stringify(late.body));
      } finally {
        state.modelCatalog = saved;
      }
    });
  });
});
