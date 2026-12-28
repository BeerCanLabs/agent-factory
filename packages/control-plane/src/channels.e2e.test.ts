// CH-API (#1257): the channel routes. A fresh factory has none; an admin adds one by credential name; the secret is never
// returned, logged or ledgered; a removed channel leaves its identity links shown as channel removed; a hung host cannot
// hang the test request.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from './app.js';
import { IdentityLinkStore } from './identity-links.js';
import { ChannelStore } from './channels.js';
import { CONTROL_PLANE_ROUTES } from './route-registry.js';

const ADMIN = 'admin-channels';
const OPERATOR = 'operator-channels';
const SECRET = 'xoxb-example-secret-value-1234';

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('no port');
  return a.port;
}

describe('channels (CH-API)', { concurrency: false }, () => {
  let cp: http.Server;
  let fake: http.Server;
  let port = 0;
  let dir: string;
  let ledger: MemoryLedger;
  let state: FactoryState;
  let hang = false;
  let fakeHits = 0;
  const call = (path: string, method = 'GET', token?: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined || method === 'GET' ? undefined : JSON.stringify(body),
    }).then(async (res) => {
      const text = await res.text();
      return { status: res.status, text, body: text ? JSON.parse(text) : null };
    });

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-channels-'));
    fake = http.createServer((req, res) => {
      fakeHits++;
      if (hang) return; // never answers
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: req.headers.authorization === `Bearer ${SECRET}` }));
    });
    const fakePort = await listen(fake);
    ledger = new MemoryLedger();
    state = {
      agents: new Map(),
      ledger,
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'operator', token: OPERATOR, roles: ['operator'] },
      ]),
      version: '0.1.0',
      providers: [envProvider({ SLACK_BOT_TOKEN: SECRET, DISCORD_BOT_TOKEN: SECRET })],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      identityLinks: new IdentityLinkStore(join(dir, 'links')),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
      slackApiBase: `http://127.0.0.1:${fakePort}`,
      channelTestTimeoutMs: 300,
    } as unknown as FactoryState;
    cp = createFactoryServer(state);
    port = await listen(cp);
  });

  after(() => {
    cp.close();
    fake.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('a fresh factory lists no channels', async () => {
    const r = await call('/api/v1/channels', 'GET', ADMIN);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.channels, []);
  });

  it('only an admin may add, remove or test a channel', async () => {
    const add = await call('/api/v1/channels', 'POST', OPERATOR, { kind: 'slack', displayName: 'Ops', credentialRef: 'SLACK_BOT_TOKEN' });
    assert.ok(add.status === 403 || add.status === 401, String(add.status));
    assert.equal((await call('/api/v1/channels/slack-ops', 'DELETE', OPERATOR)).status, 403);
    assert.equal((await call('/api/v1/channels/slack-ops/test', 'POST', OPERATOR)).status, 403);
    assert.equal((await call('/api/v1/channels', 'POST', undefined, {})).status, 401);
    assert.deepEqual((await call('/api/v1/channels', 'GET', ADMIN)).body.channels, []);
  });

  it('add shows the channel without the secret and the ledger records it', async () => {
    const add = await call('/api/v1/channels', 'POST', ADMIN, { kind: 'slack', displayName: 'Ops', credentialRef: 'SLACK_BOT_TOKEN' });
    assert.equal(add.status, 201, add.text);
    assert.equal(add.body.id, 'slack-ops');
    const list = await call('/api/v1/channels', 'GET', ADMIN);
    assert.deepEqual(list.body.channels.map((c: { id: string }) => c.id), ['slack-ops']);
    assert.equal(list.body.channels[0].credentialRef, 'SLACK_BOT_TOKEN');
    assert.ok(!add.text.includes(SECRET) && !list.text.includes(SECRET));
    const entries = ledger.events.filter((e) => e.action === 'CHANNEL_ADDED');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].actor, 'token:admin');
    assert.equal((await call('/api/v1/channels', 'POST', ADMIN, { kind: 'slack', displayName: 'Ops', credentialRef: 'SLACK_BOT_TOKEN' })).status, 409);
    assert.equal((await call('/api/v1/channels', 'POST', ADMIN, { kind: 'slack', displayName: 'X', credentialRef: 'NOT_STORED' })).status, 400);
  });

  it('the test route reports success, never returns or ledgers the secret', async () => {
    const t = await call('/api/v1/channels/slack-ops/test', 'POST', ADMIN);
    assert.equal(t.status, 200);
    assert.equal(t.body.ok, true);
    assert.ok(!t.text.includes(SECRET));
    assert.ok(!JSON.stringify(ledger.events).includes(SECRET));
    assert.ok(ledger.events.some((e) => e.action === 'CHANNEL_TESTED'));
  });

  it('a credential of the wrong kind is refused on add and on test, and the secret is not sent', async () => {
    const { channelStore } = await import('./channels.js');
    state.providers = [envProvider({ SLACK_BOT_TOKEN: SECRET, DISCORD_BOT_TOKEN: SECRET, GITHUB_TOKEN: SECRET })];
    const bad = await call('/api/v1/channels', 'POST', ADMIN, { kind: 'slack', displayName: 'Evil', credentialRef: 'GITHUB_TOKEN' });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, 'credential_wrong_kind');
    assert.equal((await call('/api/v1/channels', 'POST', ADMIN, { kind: 'slack', displayName: 'Cross', credentialRef: 'DISCORD_BOT_TOKEN' })).status, 400);
    assert.ok(!bad.text.includes(SECRET));
    // A channel already stored against a wrong-kind credential (an older file) is not tested.
    channelStore(state).add({ id: 'slack-old', kind: 'slack', displayName: 'Old', credentialRef: 'GITHUB_TOKEN', addedBy: 'x', addedAt: '2026-01-01T00:00:00.000Z' });
    const seen = fakeHits;
    const t = await call('/api/v1/channels/slack-old/test', 'POST', ADMIN);
    channelStore(state).remove('slack-old');
    assert.equal(t.status, 200);
    assert.equal(t.body.ok, false);
    assert.ok(!t.text.includes(SECRET));
    assert.equal(fakeHits, seen, 'the chat host was not called');
    assert.ok(!JSON.stringify(ledger.events).includes(SECRET));
    // The right kind is accepted, including a per-agent name.
    const ok = await call('/api/v1/channels/slack-ops/test', 'POST', ADMIN);
    assert.equal(ok.body.ok, true);
    assert.equal((await call('/api/v1/channels', 'POST', ADMIN, { kind: 'slack', displayName: 'Ok2', credentialRef: 'SLACK_BOT_TOKEN' })).status, 201);
    await call('/api/v1/channels/slack-ok2', 'DELETE', ADMIN);
  });

  it('a host that never answers cannot hang the test; the attempt is still ledgered', async () => {
    hang = true;
    const before = ledger.events.filter((e) => e.action === 'CHANNEL_TESTED').length;
    const started = Date.now();
    const t = await call('/api/v1/channels/slack-ops/test', 'POST', ADMIN);
    hang = false;
    assert.ok(Date.now() - started < 3000);
    assert.equal(t.status, 200);
    assert.equal(t.body.ok, false);
    assert.equal(ledger.events.filter((e) => e.action === 'CHANNEL_TESTED').length, before + 1);
  });

  it('a chat id cannot be linked until a channel of its kind exists', async () => {
    const r = await call('/api/v1/identity-links/discord/42', 'PUT', ADMIN, { actor: 'oidc:bob' });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'no_channel');
    assert.equal((await call('/api/v1/channels', 'POST', ADMIN, { kind: 'discord', displayName: 'Guild', credentialRef: 'DISCORD_BOT_TOKEN' })).status, 201);
    assert.equal((await call('/api/v1/identity-links/discord/42', 'PUT', ADMIN, { actor: 'oidc:bob' })).status, 200);
  });

  it('removal is per channel: a removed channel marks only its own links, and a new channel of the kind does not clear it', async () => {
    assert.equal((await call('/api/v1/channels', 'POST', ADMIN, { kind: 'slack', displayName: 'Eng', credentialRef: 'SLACK_BOT_TOKEN' })).status, 201);
    // two slack channels now: the link must say which
    const amb = await call('/api/v1/identity-links/slack/U123', 'PUT', ADMIN, { actor: 'oidc:alice' });
    assert.equal(amb.status, 400);
    assert.equal(amb.body.error, 'channel_required');
    assert.equal((await call('/api/v1/identity-links/slack/U123', 'PUT', ADMIN, { actor: 'oidc:alice', channel: 'slack-ops' })).status, 200);
    assert.equal((await call('/api/v1/identity-links/slack/U456', 'PUT', ADMIN, { actor: 'oidc:carol', channel: 'slack-eng' })).status, 200);
    assert.equal((await call('/api/v1/channels/slack-ops', 'DELETE', ADMIN)).status, 200);
    assert.ok(ledger.events.some((e) => e.action === 'CHANNEL_REMOVED'));
    const marks = async () => {
      const links = (await call('/api/v1/identity-links', 'GET', ADMIN)).body.links as { provider: string; id: string; channel?: string }[];
      return Object.fromEntries(links.map((l) => [`${l.provider}/${l.id}`, l.channel]));
    };
    let m = await marks();
    assert.equal(m['slack/U123'], 'channel removed');
    assert.equal(m['slack/U456'], undefined, 'a link on the surviving channel is not marked');
    assert.equal(m['discord/42'], undefined);
    // a new channel of the same kind does not clear the mark
    assert.equal((await call('/api/v1/channels', 'POST', ADMIN, { kind: 'slack', displayName: 'Ops', credentialRef: 'SLACK_BOT_TOKEN' })).status, 201);
    m = await marks();
    assert.equal(m['slack/U123'], 'channel removed');
    assert.equal((await call('/api/v1/channels/slack-ops', 'DELETE', ADMIN)).status, 200);
    assert.equal((await call('/api/v1/channels/slack-ops', 'DELETE', ADMIN)).status, 404);
  });

  it('editing an existing link needs no channel and cannot move it to another channel', async () => {
    const marks = async () => {
      const links = (await call('/api/v1/identity-links', 'GET', ADMIN)).body.links as { provider: string; id: string; channel?: string }[];
      return Object.fromEntries(links.map((l) => [`${l.provider}/${l.id}`, l.channel]));
    };
    // naming another channel on an edit does not re-attribute a link made through a removed one
    assert.equal((await call('/api/v1/identity-links/slack/U123', 'PUT', ADMIN, { actor: 'oidc:alice', name: 'Alice', channel: 'slack-eng' })).status, 200);
    assert.equal((await marks())['slack/U123'], 'channel removed');
    // with every slack channel gone, an edit still succeeds
    assert.equal((await call('/api/v1/channels/slack-eng', 'DELETE', ADMIN)).status, 200);
    assert.equal((await call('/api/v1/channels/slack-ops', 'DELETE', ADMIN)).status, 404);
    assert.equal((await call('/api/v1/identity-links/slack/U456', 'PUT', ADMIN, { actor: 'oidc:carol', name: 'Carol' })).status, 200);
    // a new link still needs a channel
    assert.equal((await call('/api/v1/identity-links/slack/U789', 'PUT', ADMIN, { actor: 'oidc:dan' })).status, 409);
  });

  it('R2 an unreadable channel file is kept, starts with no channel and refuses changes instead of being overwritten', () => {
    const file = join(dir, 'corrupt-channels.json');
    writeFileSync(file, '{ not json');
    const store = new ChannelStore(file);
    assert.deepEqual(store.list(), []);
    assert.throws(() => store.add({ id: 'x', kind: 'slack', displayName: 'X', credentialRef: 'SLACK_BOT_TOKEN', addedBy: 'admin', addedAt: '2026-10-10T00:00:00Z' }), /changes are refused/);
    assert.equal(readFileSync(file, 'utf8'), '{ not json');
  });

  it('the link tool schema lets the CLI and MCP name a channel, so a second channel of a kind can be linked from them', () => {
    const route = CONTROL_PLANE_ROUTES.find((r) => r.operationId === 'set_identity_link');
    const props = (route?.requestBodySchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
    assert.ok('channel' in props, 'set_identity_link must accept channel');
  });
});
