import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { createGatekeeperIngress, fakeDiscordClient } from './index.js';
import { createGatekeeperIngressHttp } from './http.js';
import {
  SLACK_PROVIDER,
  createSlackAdapter,
  createSlackWakePathStub,
  slackRequester,
  verifySlackSignature,
  type WakePath,
} from './slack.js';
import { UnauthorizedCallerError, WakeRefusedError } from './wake.js';

const TEST_SIGNING_KEY = ['unit', 'test', 'hmac', 'key'].join('-');
const TEST_BOT_AUTH = ['unit', 'test', 'bot', 'auth'].join('-');
const FIXED_NOW = 1_730_000_000;

function sign(rawBody: string, timestamp = FIXED_NOW, secret = TEST_SIGNING_KEY): Record<string, string> {
  const ts = String(timestamp);
  const sig = `v0=${crypto.createHmac('sha256', secret).update(`v0:${ts}:${rawBody}`).digest('hex')}`;
  return {
    'x-slack-request-timestamp': ts,
    'x-slack-signature': sig,
  };
}

function slackMention(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'event_callback',
    event: {
      type: 'app_mention',
      user: 'U_DALE_01',
      channel: 'C_OPS_01',
      ts: '1730000000.000100',
      text: '<@U_BOT> status report',
      ...overrides,
    },
  });
}

function slackDm(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'event_callback',
    event: {
      type: 'message',
      channel_type: 'im',
      user: 'U_DALE_01',
      channel: 'D_DM_01',
      ts: '1730000001.000200',
      text: 'hello agent',
      ...overrides,
    },
  });
}

describe('Slack signature verification & replay protection', () => {
  it('accepts a valid HMAC-SHA256 signature within the 5-minute replay window', () => {
    const raw = slackMention();
    const hdrs = sign(raw, FIXED_NOW - 120);
    const res = verifySlackSignature({
      signingSecret: TEST_SIGNING_KEY,
      rawBody: raw,
      timestampHeader: hdrs['x-slack-request-timestamp'],
      signatureHeader: hdrs['x-slack-signature'],
      nowSeconds: FIXED_NOW,
    });
    assert.deepEqual(res, { ok: true });
  });

  it('rejects tampered body, wrong secret, missing headers, and malformed signature', () => {
    const raw = slackMention();
    const hdrs = sign(raw);
    assert.equal(
      verifySlackSignature({
        signingSecret: TEST_SIGNING_KEY,
        rawBody: `${raw} `,
        timestampHeader: hdrs['x-slack-request-timestamp'],
        signatureHeader: hdrs['x-slack-signature'],
        nowSeconds: FIXED_NOW,
      }).ok,
      false,
    );
    assert.equal(
      verifySlackSignature({
        signingSecret: 'wrong-secret',
        rawBody: raw,
        timestampHeader: hdrs['x-slack-request-timestamp'],
        signatureHeader: hdrs['x-slack-signature'],
        nowSeconds: FIXED_NOW,
      }).ok,
      false,
    );
    assert.equal(
      verifySlackSignature({
        signingSecret: TEST_SIGNING_KEY,
        rawBody: raw,
        nowSeconds: FIXED_NOW,
      }).ok,
      false,
    );
    assert.equal(
      verifySlackSignature({
        signingSecret: TEST_SIGNING_KEY,
        rawBody: raw,
        timestampHeader: String(FIXED_NOW),
        signatureHeader: 'v1=deadbeef',
        nowSeconds: FIXED_NOW,
      }).ok,
      false,
    );
  });

  it('rejects stale or future timestamps outside the 5-minute replay window and non-numeric timestamps', () => {
    const raw = slackMention();
    for (const ts of [FIXED_NOW - 301, FIXED_NOW + 301]) {
      const hdrs = sign(raw, ts);
      const res = verifySlackSignature({
        signingSecret: TEST_SIGNING_KEY,
        rawBody: raw,
        timestampHeader: hdrs['x-slack-request-timestamp'],
        signatureHeader: hdrs['x-slack-signature'],
        nowSeconds: FIXED_NOW,
      });
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.reason, 'timestamp_out_of_window');
    }
    const badTs = verifySlackSignature({
      signingSecret: TEST_SIGNING_KEY,
      rawBody: raw,
      timestampHeader: 'not-a-number',
      signatureHeader: 'v0=abc',
      nowSeconds: FIXED_NOW,
    });
    assert.equal(badTs.ok, false);
    if (!badTs.ok) assert.equal(badTs.reason, 'invalid_timestamp');
  });
});

describe('Slack identity mapping & adapter unit tests', () => {
  it('maps verified Slack user id to { provider: "slack", id } and rejects oversized ids', () => {
    assert.deepEqual(slackRequester('U12345'), { provider: SLACK_PROVIDER, id: 'U12345' });
    assert.equal(slackRequester(''), undefined);
    assert.equal(slackRequester(undefined), undefined);
    assert.throws(() => slackRequester('U'.repeat(129)), TypeError);
  });

  it('fails closed (503) when an agent has no bound signing secret', async () => {
    const wakePath: WakePath = {
      wake: async () => {
        throw new Error('must not wake');
      },
      handoff: async () => {
        throw new Error('must not handoff');
      },
      deliver: async () => {
        throw new Error('must not deliver');
      },
    };
    const slack = createSlackAdapter({
      wakePath,
      providers: [envProvider({})],
      nowSeconds: () => FIXED_NOW,
    });
    await slack.reconcile([{ agentId: 'donna', signingSecretRef: 'SLACK_TEST_SIGNING_KEY' }]);
    assert.deepEqual(slack.configuredAgents(), []);

    const raw = slackMention();
    const res = await slack.handleSignedRequest({ agentId: 'donna', rawBody: raw, headers: sign(raw) });
    assert.equal(res.status, 503);
    assert.equal(res.body.error, 'slack_not_configured');
  });

  it('answers url_verification challenge only after signature verification', async () => {
    const wakePath: WakePath = {
      wake: async () => undefined,
      handoff: async () => undefined,
      deliver: async () => undefined,
    };
    const slack = createSlackAdapter({
      wakePath,
      providers: [envProvider({ SLACK_TEST_SIGNING_KEY: TEST_SIGNING_KEY })],
      nowSeconds: () => FIXED_NOW,
    });
    await slack.reconcile([{ agentId: 'donna', signingSecretRef: 'SLACK_TEST_SIGNING_KEY' }]);

    const raw = JSON.stringify({ type: 'url_verification', challenge: 'chal-xyz-123' });
    const bad = await slack.handleSignedRequest({ agentId: 'donna', rawBody: raw, headers: {} });
    assert.equal(bad.status, 401);

    const good = await slack.handleSignedRequest({ agentId: 'donna', rawBody: raw, headers: sign(raw) });
    assert.equal(good.status, 200);
    assert.deepEqual(good.body, { challenge: 'chal-xyz-123' });
  });

  it('wakes an asleep agent on @mention, hands off on subsequent DM while running, and ignores bot loops', async () => {
    const calls: Array<{ kind: 'wake' | 'handoff'; agentId: string; requester: unknown; msg: unknown }> = [];
    const wakePath: WakePath = {
      async wake(agentId, msg, requester) {
        calls.push({ kind: 'wake', agentId, requester, msg });
        return { runId: 'run-1', woke: true };
      },
      async handoff(agentId, msg, requester) {
        calls.push({ kind: 'handoff', agentId, requester, msg });
        return { runId: 'run-1', woke: false };
      },
      deliver(agentId, msg, requester, state) {
        return state.asleep ? this.wake(agentId, msg, requester) : this.handoff(agentId, msg, requester);
      },
    };
    const slack = createSlackAdapter({
      wakePath,
      providers: [envProvider({ SLACK_TEST_SIGNING_KEY: TEST_SIGNING_KEY })],
      nowSeconds: () => FIXED_NOW,
    });
    await slack.reconcile([{ agentId: 'donna', name: 'Donna', signingSecretRef: 'SLACK_TEST_SIGNING_KEY' }]);

    // 1. Asleep -> wakes
    const raw1 = slackMention();
    const r1 = await slack.handleSignedRequest({ agentId: 'donna', rawBody: raw1, headers: sign(raw1) });
    assert.equal(r1.status, 200);
    assert.deepEqual(r1.body, { ok: true, action: 'woke', runId: 'run-1' });
    assert.equal(slack.presence('donna'), 'starting');

    // 2. Running -> hands off, does NOT wake a second run
    await slack.onAgentWorking('donna');
    assert.equal(slack.presence('donna'), 'available');
    const raw2 = slackDm();
    const r2 = await slack.handleSignedRequest({ agentId: 'donna', rawBody: raw2, headers: sign(raw2) });
    assert.equal(r2.status, 200);
    assert.deepEqual(r2.body, { ok: true, action: 'handoff', runId: 'run-1' });

    assert.equal(calls.length, 2);
    assert.equal(calls[0].kind, 'wake');
    assert.deepEqual(calls[0].requester, { provider: 'slack', id: 'U_DALE_01' });
    assert.equal(calls[1].kind, 'handoff');
    assert.deepEqual(calls[1].requester, { provider: 'slack', id: 'U_DALE_01' });

    // 3. Bot messages & subtypes & non-IM channel messages are ignored
    for (const ignoredRaw of [
      slackMention({ bot_id: 'B_SELF' }),
      slackDm({ subtype: 'message_changed' }),
      JSON.stringify({
        type: 'event_callback',
        event: { type: 'message', channel_type: 'channel', user: 'U_DALE_01', channel: 'C1', ts: '1.2', text: 'ambient chatter' },
      }),
    ]) {
      const r = await slack.handleSignedRequest({ agentId: 'donna', rawBody: ignoredRaw, headers: sign(ignoredRaw) });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { ok: true, ignored: true });
    }
    assert.equal(calls.length, 2);
  });

  it('refuses unauthorized callers (403) and over-budget wakes (402), reverts presence, and posts refusal reply', async () => {
    const replies: Array<{ channelId: string; text: string; threadTs?: string }> = [];
    let mode: 'unauth' | 'budget' = 'unauth';
    const wakePath: WakePath = {
      async wake() {
        if (mode === 'unauth') throw new UnauthorizedCallerError('unmapped_identity');
        throw new WakeRefusedError('perDay', 'wake');
      },
      async handoff() {
        return undefined;
      },
      deliver(agentId, msg, requester, state) {
        return state.asleep ? this.wake(agentId, msg, requester) : this.handoff(agentId, msg, requester);
      },
    };
    const slack = createSlackAdapter({
      wakePath,
      providers: [envProvider({ SLACK_TEST_SIGNING_KEY: TEST_SIGNING_KEY, SLACK_TEST_BOT_AUTH: TEST_BOT_AUTH })],
      postReply: async ({ channelId, text, threadTs }) => {
        replies.push({ channelId, text, threadTs });
      },
      nowSeconds: () => FIXED_NOW,
    });
    await slack.reconcile([
      { agentId: 'donna', name: 'Donna', signingSecretRef: 'SLACK_TEST_SIGNING_KEY', botTokenRef: 'SLACK_TEST_BOT_AUTH' },
    ]);

    const rawUnauth = slackMention({ user: 'U_STRANGER', ts: '1730000000.000100' });
    const rUnauth = await slack.handleSignedRequest({ agentId: 'donna', rawBody: rawUnauth, headers: sign(rawUnauth) });
    assert.equal(rUnauth.status, 200);
    assert.deepEqual(rUnauth.body, { ok: false, refused: 'unauthorized_caller' });
    assert.equal(slack.presence('donna'), 'offline');
    assert.equal(replies.length, 1);
    assert.match(replies[0].text, /not authorized/i);

    mode = 'budget';
    const rawBudget = slackMention({ user: 'U_STRANGER', ts: '1730000000.000101' });
    const rBudget = await slack.handleSignedRequest({ agentId: 'donna', rawBody: rawBudget, headers: sign(rawBudget) });
    assert.equal(rBudget.status, 200);
    assert.deepEqual(rBudget.body, { ok: false, refused: 'budget_exceeded', window: 'perDay' });
    assert.equal(slack.presence('donna'), 'offline');
    assert.equal(replies.length, 2);
    assert.match(replies[1].text, /daily budget/i);
  });

  it('deduplicates Slack retries (event_id) during an in-flight wake and dual app_mention + message.im deliveries', async () => {
    let wakeCalls = 0;
    let releaseWake!: () => void;
    const wakeGate = new Promise<void>((r) => {
      releaseWake = r;
    });
    const wakePath: WakePath = {
      async wake() {
        wakeCalls += 1;
        await wakeGate;
        return { runId: 'run-dedupe', woke: true };
      },
      async handoff() {
        throw new Error('duplicate must not hand off');
      },
      deliver(agentId, msg, requester, state) {
        return state.asleep ? this.wake(agentId, msg, requester) : this.handoff(agentId, msg, requester);
      },
    };
    const slack = createSlackAdapter({
      wakePath,
      providers: [envProvider({ SLACK_TEST_SIGNING_KEY: TEST_SIGNING_KEY })],
      nowSeconds: () => FIXED_NOW,
    });
    await slack.reconcile([{ agentId: 'donna', name: 'Donna', signingSecretRef: 'SLACK_TEST_SIGNING_KEY' }]);

    // 1. In-flight Slack 3s retry with the same event_id
    const firstRaw = JSON.stringify({
      type: 'event_callback',
      event_id: 'Ev_RETRY_1',
      event: { type: 'app_mention', user: 'U_DALE_01', channel: 'D_DM_01', ts: '1730000005.000100', text: '<@U_BOT> hi' },
    });
    const p1 = slack.handleSignedRequest({ agentId: 'donna', rawBody: firstRaw, headers: sign(firstRaw) });
    const rRetry = await slack.handleSignedRequest({ agentId: 'donna', rawBody: firstRaw, headers: sign(firstRaw) });
    assert.equal(rRetry.status, 200);
    assert.deepEqual(rRetry.body, { ok: true, duplicate: true });

    // 2. Dual delivery: message.im with a different event_id but same channel + ts
    const dualRaw = JSON.stringify({
      type: 'event_callback',
      event_id: 'Ev_DUAL_2',
      event: { type: 'message', channel_type: 'im', user: 'U_DALE_01', channel: 'D_DM_01', ts: '1730000005.000100', text: '<@U_BOT> hi' },
    });
    const rDual = await slack.handleSignedRequest({ agentId: 'donna', rawBody: dualRaw, headers: sign(dualRaw) });
    assert.equal(rDual.status, 200);
    assert.deepEqual(rDual.body, { ok: true, duplicate: true });

    releaseWake();
    const rFirst = await p1;
    assert.equal(rFirst.status, 200);
    assert.deepEqual(rFirst.body, { ok: true, action: 'woke', runId: 'run-dedupe' });
    assert.equal(wakeCalls, 1);
  });

  it('evicts dedupe keys on retryable 502 wake failure so Slack retry can succeed', async () => {
    let attempt = 0;
    const wakePath: WakePath = {
      async wake() {
        attempt += 1;
        if (attempt === 1) throw new Error('transient network error');
        return { runId: 'run-retry-ok', woke: true };
      },
      async handoff() {
        return undefined;
      },
      deliver(agentId, msg, requester, state) {
        return state.asleep ? this.wake(agentId, msg, requester) : this.handoff(agentId, msg, requester);
      },
    };
    const slack = createSlackAdapter({
      wakePath,
      providers: [envProvider({ SLACK_TEST_SIGNING_KEY: TEST_SIGNING_KEY })],
      nowSeconds: () => FIXED_NOW,
    });
    await slack.reconcile([{ agentId: 'donna', name: 'Donna', signingSecretRef: 'SLACK_TEST_SIGNING_KEY' }]);

    const raw = JSON.stringify({
      type: 'event_callback',
      event_id: 'Ev_TRANSIENT_1',
      event: { type: 'app_mention', user: 'U_DALE_01', channel: 'C_OPS_01', ts: '1730000006.000100', text: '<@U_BOT> ping' },
    });
    const r1 = await slack.handleSignedRequest({ agentId: 'donna', rawBody: raw, headers: sign(raw) });
    assert.equal(r1.status, 502);
    assert.equal(slack.presence('donna'), 'offline');

    const r2 = await slack.handleSignedRequest({ agentId: 'donna', rawBody: raw, headers: sign(raw) });
    assert.equal(r2.status, 200);
    assert.deepEqual(r2.body, { ok: true, action: 'woke', runId: 'run-retry-ok' });
    assert.equal(attempt, 2);
  });
});

describe('Slack engagement head HTTP integration (signed webhook -> shared wake path -> fake control plane)', () => {
  let factoryServer: http.Server;
  let ingressServer: http.Server;
  let ingressPort = 0;
  const factoryHits: Array<{ path: string; auth?: string; body: Record<string, unknown> }> = [];

  before(async () => {
    factoryServer = http.createServer(async (req, res) => {
      let body = '';
      for await (const c of req) body += c;
      const parsed = JSON.parse(body || '{}') as Record<string, unknown>;
      const path = (req.url ?? '/').split('?')[0];
      factoryHits.push({ path, auth: req.headers.authorization, body: parsed });

      const requester = parsed.requestedBy as { provider?: string; id?: string } | undefined;
      if (!requester || requester.provider !== 'slack' || requester.id !== 'U_DALE_01') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized_caller', reason: 'unmapped_identity' }));
        return;
      }
      if (path.endsWith('/wake')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ runId: 'run-slack-01' }));
        return;
      }
      if (path.endsWith('/conversation')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ runId: 'run-slack-01', woke: false }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => factoryServer.listen(0, '127.0.0.1', r));
    const fAddr = factoryServer.address();
    if (!fAddr || typeof fAddr === 'string') throw new Error('no factory port');

    const wakePath = createSlackWakePathStub({
      factoryUrl: `http://127.0.0.1:${fAddr.port}`,
      token: 'ingress-factory-token',
    });
    const slack = createSlackAdapter({
      wakePath,
      providers: [envProvider({ SLACK_TEST_SIGNING_KEY: TEST_SIGNING_KEY })],
      nowSeconds: () => FIXED_NOW,
    });
    await slack.reconcile([{ agentId: 'donna', name: 'Donna', signingSecretRef: 'SLACK_TEST_SIGNING_KEY' }]);

    const door = createGatekeeperIngress({
      discord: fakeDiscordClient(),
      providers: [envProvider({})],
      wake: async () => undefined,
      handoff: async () => undefined,
    });
    ingressServer = createGatekeeperIngressHttp(
      door,
      bearerAuth([{ name: 'control-plane', token: 'presence-token', roles: ['operator'] }]),
      { slack },
    );
    await new Promise<void>((r) => ingressServer.listen(0, '127.0.0.1', r));
    const iAddr = ingressServer.address();
    if (!iAddr || typeof iAddr === 'string') throw new Error('no ingress port');
    ingressPort = iAddr.port;
  });

  after(async () => {
    await new Promise<void>((r) => ingressServer.close(() => r()));
    await new Promise<void>((r) => factoryServer.close(() => r()));
  });

  it('wakes asleep agent, hands off while running, refuses unauthorized Slack user, and rejects bad signatures', async () => {
    // 1. Unauthorized Slack user -> factory returns 403, nothing started, agent remains offline
    const unauthRaw = slackMention({ user: 'U_UNMAPPED' });
    const unauthRes = await fetch(`http://127.0.0.1:${ingressPort}/api/v1/slack/events/donna`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...sign(unauthRaw) },
      body: unauthRaw,
    });
    assert.equal(unauthRes.status, 200);
    assert.deepEqual(await unauthRes.json(), { ok: false, refused: 'unauthorized_caller' });
    assert.equal(factoryHits.length, 1);
    assert.equal(factoryHits[0].path, '/api/v1/agents/donna/wake');
    assert.equal(factoryHits[0].auth, 'Bearer ingress-factory-token');
    assert.deepEqual(factoryHits[0].body.requestedBy, { provider: 'slack', id: 'U_UNMAPPED' });

    // 2. Authorized Slack user -> wakes asleep agent via /wake
    const wakeRaw = slackMention({ user: 'U_DALE_01', ts: '1730000000.000101' });
    const wakeRes = await fetch(`http://127.0.0.1:${ingressPort}/api/v1/slack/events/donna`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...sign(wakeRaw) },
      body: wakeRaw,
    });
    assert.equal(wakeRes.status, 200);
    assert.deepEqual(await wakeRes.json(), { ok: true, action: 'woke', runId: 'run-slack-01' });
    assert.equal(factoryHits.length, 2);
    assert.equal(factoryHits[1].path, '/api/v1/agents/donna/wake');
    assert.deepEqual(factoryHits[1].body.requestedBy, { provider: 'slack', id: 'U_DALE_01' });

    // 3. Control plane reports agent available; follow-up DM hands off to /conversation (no second wake)
    const presRes = await fetch(`http://127.0.0.1:${ingressPort}/api/v1/presence`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer presence-token' },
      body: JSON.stringify({ agentId: 'donna', presence: 'available' }),
    });
    assert.equal(presRes.status, 200);

    const dmRaw = slackDm({ user: 'U_DALE_01' });
    const dmRes = await fetch(`http://127.0.0.1:${ingressPort}/api/v1/slack/events/donna`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...sign(dmRaw) },
      body: dmRaw,
    });
    assert.equal(dmRes.status, 200);
    assert.deepEqual(await dmRes.json(), { ok: true, action: 'handoff', runId: 'run-slack-01' });
    assert.equal(factoryHits.length, 3);
    assert.equal(factoryHits[2].path, '/api/v1/agents/donna/conversation');
    assert.deepEqual(factoryHits[2].body.requestedBy, { provider: 'slack', id: 'U_DALE_01' });

    // 4. Bad signature -> HTTP 401 before touching control plane
    const badRes = await fetch(`http://127.0.0.1:${ingressPort}/api/v1/slack/events/donna`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-slack-request-timestamp': String(FIXED_NOW), 'x-slack-signature': 'v0=bad' },
      body: dmRaw,
    });
    assert.equal(badRes.status, 401);
    assert.equal(factoryHits.length, 3);

    // 5. Oversized payload (>256 KB) -> HTTP 413 before touching control plane
    const oversizedRaw = slackMention({ user: 'U_DALE_01', ts: '1730000009.000100', text: 'x'.repeat(270 * 1024) });
    const bigRes = await fetch(`http://127.0.0.1:${ingressPort}/api/v1/slack/events/donna`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...sign(oversizedRaw) },
      body: oversizedRaw,
    });
    assert.equal(bigRes.status, 413);
    assert.equal(factoryHits.length, 3);
  });
});
