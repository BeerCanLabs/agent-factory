// TSK-388 (GAP-304): gatekeeper-egress `kind: 'buzz'` route tests (E1, E3, E7, S1, hop caps, NIP-42/NIP-29 publish).
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { WebSocketServer } from 'ws';
import { schnorr } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { RunTokens } from '@beercanlabs/factory-auth';
import { buzzNpub } from '@beercanlabs/factory-bouncer';
import { createGatekeeperEgress, type ControlClient, type Policy, type RunContext } from './gatekeeper-egress.js';
import type { BuzzExchange, NostrEvent, NostrEventTemplate } from '../buzz-exchange.js';
import { nostrEventId, verifyNostrEvent } from '../ingress/buzz.js';

const tokens = new RunTokens('gatekeeper-egress-buzz-test-token-key-0123456789');

type Key = { sk: Uint8Array; pk: string };
const newKey = (): Key => {
  const sk = schnorr.utils.randomSecretKey();
  return { sk, pk: bytesToHex(schnorr.getPublicKey(sk)) };
};
function signWith(key: Key, t: NostrEventTemplate): NostrEvent {
  const base = { kind: t.kind, created_at: t.created_at, tags: t.tags, content: t.content, pubkey: key.pk };
  const id = nostrEventId(base);
  return { ...base, id, sig: bytesToHex(schnorr.sign(Buffer.from(id, 'hex'), key.sk)) };
}

async function mockRelay(opts: { rejectReason?: string; rejectDmOpen?: string; rejectDmKind9?: string } = {}) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => wss.on('listening', r));
  const port = (wss.address() as { port: number }).port;
  const url = `ws://127.0.0.1:${port}/`;
  const published: NostrEvent[] = [];
  const authed = new Set<string>();
  const dmChannels = new Map<string, string>();
  let dmSeq = 0;
  wss.on('connection', (s) => {
    const mine = new Set<string>();
    s.send(JSON.stringify(['AUTH', 'egress-chal']));
    s.on('message', (d) => {
      const f = JSON.parse(d.toString()) as unknown[];
      if (f[0] === 'AUTH') {
        const ev = f[1] as NostrEvent;
        const ok = ev.kind === 22242 && verifyNostrEvent(ev) && ev.tags.some((t) => t[0] === 'challenge' && t[1] === 'egress-chal');
        if (ok) {
          mine.add(ev.pubkey);
          authed.add(ev.pubkey);
        }
        s.send(JSON.stringify(['OK', ev.id, ok, ok ? '' : 'bad auth']));
      } else if (f[0] === 'EVENT') {
        const ev = f[1] as NostrEvent;
        if (!mine.has(ev.pubkey)) {
          s.send(JSON.stringify(['OK', ev.id, false, 'auth-required: authenticate first']));
          return;
        }
        if (ev.kind === 41010) {
          if (opts.rejectDmOpen) {
            s.send(JSON.stringify(['OK', ev.id, false, opts.rejectDmOpen]));
            return;
          }
          const peer = ev.tags.find((t) => t[0] === 'p')?.[1] ?? '';
          if (!verifyNostrEvent(ev) || !/^[0-9a-f]{64}$/.test(peer)) {
            s.send(JSON.stringify(['OK', ev.id, false, 'invalid dm open event']));
            return;
          }
          published.push(ev);
          const pairKey = [ev.pubkey, peer].sort().join(':');
          let channelId = dmChannels.get(pairKey);
          const created = !channelId;
          if (!channelId) {
            channelId = `dm-${++dmSeq}`;
            dmChannels.set(pairKey, channelId);
          }
          s.send(JSON.stringify(['OK', ev.id, true, `response:${JSON.stringify({ channel_id: channelId, created })}`]));
          return;
        }
        if (opts.rejectReason) {
          s.send(JSON.stringify(['OK', ev.id, false, opts.rejectReason]));
          return;
        }
        if (opts.rejectDmKind9 && ev.tags.some((t) => t[0] === 'h' && String(t[1]).startsWith('dm-'))) {
          s.send(JSON.stringify(['OK', ev.id, false, opts.rejectDmKind9]));
          return;
        }
        if (verifyNostrEvent(ev)) published.push(ev);
        s.send(JSON.stringify(['OK', ev.id, true, '']));
      }
    });
  });
  return {
    port,
    httpOrigin: `http://127.0.0.1:${port}`,
    url,
    published,
    authed,
    close: () =>
      new Promise<void>((r) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => r());
      }),
  };
}

function call(
  port: number,
  path: string,
  opts: { token?: string; method?: string; body?: unknown } = {},
): Promise<{ status: number; text: string; json: () => any }> {
  return new Promise((resolve, reject) => {
    const data = opts.body === undefined ? undefined : typeof opts.body === 'string' ? Buffer.from(opts.body) : Buffer.from(JSON.stringify(opts.body));
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    const req = http.request({ host: '127.0.0.1', port, path, method: opts.method ?? 'POST', headers }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text, json: () => JSON.parse(text) }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

describe('gatekeeper-egress kind: buzz route (TSK-388)', { concurrency: false }, () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setup(
    opts: {
      policyRoutes?: string[];
      rejectReason?: string;
      rejectDmOpen?: string;
      rejectDmKind9?: string;
      allowHttpSystems?: boolean;
      maxA2aHops?: number;
      omitExchange?: boolean;
      linkedByActor?: Record<string, string | undefined>;
    } = {},
  ) {
    const relay = await mockRelay({
      rejectReason: opts.rejectReason,
      rejectDmOpen: opts.rejectDmOpen,
      rejectDmKind9: opts.rejectDmKind9,
    });
    cleanups.push(() => relay.close());
    const echoKey = newKey();
    const otherKey = newKey();
    const aliceKey = newKey();
    const hosted: Record<string, Key> = { 'echo-1': echoKey };
    const ledger: Array<Record<string, unknown>> = [];
    const dmTargetCalls: Array<{ runId: string; to?: string }> = [];
    const linkedByActor: Record<string, string | undefined> = opts.linkedByActor ?? {
      'user:alice': aliceKey.pk,
    };

    let currentAgent = 'echo-1';
    const ctxFor = (agentId: string): RunContext => ({
      run: { runId: `run-${agentId}`, agentId, state: 'RUNNING', live: true },
      agentState: 'RUNNING',
      policySet: true,
      policy: { routes: opts.policyRoutes ?? ['buzz'] } as Policy,
      spend: { run: 0, day: 0, month: 0 },
    });

    const control: ControlClient = {
      async runContext(runId) {
        const agentId = runId.replace(/^run-/, '');
        return ctxFor(agentId);
      },
      async requestApproval() {
        throw new Error('unexpected approval');
      },
      async consumeApproval() {
        return false;
      },
      async buzzDmTarget({ runId, to }) {
        dmTargetCalls.push({ runId, ...(to ? { to } : {}) });
        const actor = to ?? 'user:alice';
        if (actor !== 'user:alice' && actor !== 'user:owner') {
          return { ok: false, status: 403, error: 'recipient_not_allowed' };
        }
        const pk = linkedByActor[actor];
        if (!pk) return { ok: false, status: 400, error: 'buzz_not_linked' };
        return { ok: true, actor, pubkey: pk, npub: buzzNpub(pk) };
      },
      async ledger(ev) {
        ledger.push(ev);
      },
    };

    const buzzExchange: BuzzExchange = {
      async pubkey(agentId) {
        return hosted[agentId]?.pk;
      },
      async sign(agentId, tpl) {
        const k = hosted[agentId];
        if (!k) throw new Error('unbound');
        return signWith(k, tpl);
      },
      async link() {
        return { linked: false };
      },
    };

    const server = createGatekeeperEgress({
      routes: [{ id: 'buzz', kind: 'buzz', upstream: relay.httpOrigin }],
      prices: {},
      runTokens: tokens,
      control,
      providers: [],
      allowHttpSystems: opts.allowHttpSystems ?? true,
      buzzExchange: opts.omitExchange ? undefined : buzzExchange,
      maxA2aHops: opts.maxA2aHops,
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as { port: number }).port;
    const token = await tokens.mint({ runId: `run-${currentAgent}`, agentId: currentAgent });
    const unboundToken = await tokens.mint({ runId: 'run-self-held', agentId: 'self-held' });
    return { relay, echoKey, otherKey, aliceKey, ledger, dmTargetCalls, port, token, unboundToken };
  }

  it('signs NIP-42 AUTH + kind:9 with A2A tag via buzzExchange, publishes to relay, and writes metadata-only E3 ledger row', async () => {
    const rig = await setup();
    const replyTo = 'c'.repeat(64);
    const res = await call(rig.port, '/buzz/publish', {
      token: rig.token,
      body: {
        groupId: 'room-ops',
        content: 'SECRET-MESSAGE-BODY hello @ops',
        replyTo,
        mentions: [buzzNpub(rig.otherKey.pk), rig.otherKey.pk],
        hop: 2,
        taskRef: 'TSK-388',
        pubkey: buzzNpub(rig.echoKey.pk),
      },
    });
    assert.equal(res.status, 200, res.text);
    const body = res.json();
    assert.equal(body.ok, true);
    assert.equal(body.pubkey, rig.echoKey.pk);
    assert.equal(body.groupId, 'room-ops');
    assert.equal(body.hop, 2);

    assert.equal(rig.relay.published.length, 1);
    const ev = rig.relay.published[0];
    assert.equal(ev.id, body.id);
    assert.equal(ev.kind, 9);
    assert.equal(ev.pubkey, rig.echoKey.pk);
    assert.equal(verifyNostrEvent(ev), true);
    assert.deepEqual(ev.tags, [
      ['h', 'room-ops'],
      ['e', replyTo, '', 'reply'],
      ['p', rig.otherKey.pk],
      ['a2a', 'v1', 'agent', '2', 'TSK-388'],
    ]);

    // E3: ledger records EGRESS_BUZZ_PUBLISH with payloadSha256 and never contains content or secrets
    const pubRow = rig.ledger.find((e) => e.action === 'EGRESS_BUZZ_PUBLISH');
    assert.ok(pubRow);
    assert.match(String(pubRow.payloadSha256), /^[0-9a-f]{64}$/);
    const serialized = JSON.stringify(rig.ledger);
    assert.ok(!serialized.includes('SECRET-MESSAGE-BODY'));
    assert.ok(!serialized.includes(bytesToHex(rig.echoKey.sk)));
  });

  it('RT3 the same post sent again with the same time is the same event, and a relay that has it already is a success', async () => {
    const rig = await setup();
    const createdAt = Math.floor(Date.now() / 1000) - 200;
    const post = (over: Record<string, unknown> = {}) => call(rig.port, '/buzz/publish', { token: rig.token, body: { groupId: 'room-ops', content: 'hello', createdAt, ...over } });
    const [first, again] = [await post(), await post()];
    assert.equal(first.status, 200, first.text);
    assert.equal(again.json().id, first.json().id);
    assert.notEqual((await post({ createdAt: createdAt + 1 })).json().id, first.json().id);
    for (const bad of [createdAt - 86_400, createdAt + 86_400, 1.5, 'now']) assert.equal((await post({ createdAt: bad })).json().error, 'invalid_created_at', String(bad));
    const has = await setup({ rejectReason: 'duplicate: already have this event' });
    assert.equal((await call(has.port, '/buzz/publish', { token: has.token, body: { groupId: 'room-ops', content: 'hello', createdAt } })).status, 200);
  });

  it('S1: refuses pubkey spoofing with 403 pubkey_spoof_denied and unbound agents with 412', async () => {
    const rig = await setup();
    const spoof = await call(rig.port, '/buzz/publish', {
      token: rig.token,
      body: { groupId: 'room-ops', content: 'hi', pubkey: rig.otherKey.pk },
    });
    assert.equal(spoof.status, 403);
    assert.equal(spoof.json().error, 'pubkey_spoof_denied');
    assert.equal(rig.relay.published.length, 0);

    const unbound = await call(rig.port, '/buzz/publish', {
      token: rig.unboundToken,
      body: { groupId: 'room-ops', content: 'hi' },
    });
    assert.equal(unbound.status, 412);
    assert.equal(unbound.json().error, 'buzz_identity_unbound');
  });

  it('enforces A2A hop cap (429), method/path checks (405/404), input validation (400), and relay rejection (502)', async () => {
    const rig = await setup({ maxA2aHops: 3 });

    const capped = await call(rig.port, '/buzz/publish', {
      token: rig.token,
      body: { groupId: 'room-ops', content: 'too deep', hop: 4 },
    });
    assert.equal(capped.status, 429);
    assert.equal(capped.json().error, 'a2a_hop_cap_exceeded');

    assert.equal((await call(rig.port, '/buzz/other', { token: rig.token, body: {} })).status, 404);
    assert.equal((await call(rig.port, '/buzz/publish', { token: rig.token, method: 'GET' })).status, 405);
    assert.equal((await call(rig.port, '/buzz/publish', { token: rig.token, body: { groupId: 'bad group!', content: 'x' } })).status, 400);
    assert.equal((await call(rig.port, '/buzz/publish', { token: rig.token, body: { groupId: 'room-ops', content: '   ' } })).status, 400);
    assert.equal((await call(rig.port, '/buzz/publish', { token: rig.token, body: { groupId: 'room-ops', content: 'x', mentions: ['not-a-pubkey'] } })).status, 400);

    const rigReject = await setup({ rejectReason: 'not-a-member' });
    const rejected = await call(rigReject.port, '/buzz/publish', {
      token: rigReject.token,
      body: { groupId: 'room-ops', content: 'hello' },
    });
    assert.equal(rejected.status, 502);
    assert.equal(rejected.json().error, 'relay_rejected');
    assert.equal(rejected.json().message, 'not-a-member');
  });

  it('E7: denies access when buzz route is not granted in policy', async () => {
    const rig = await setup({ policyRoutes: [] });
    const res = await call(rig.port, '/buzz/publish', {
      token: rig.token,
      body: { groupId: 'room-ops', content: 'hello' },
    });
    assert.equal(res.status, 403);
    assert.equal(res.json().error, 'route_not_allowed');
  });

  it('E1: blocks raw CONNECT tunnels and forward HTTP proxy requests to the buzz relay host even when buzz route is granted', async () => {
    const rig = await setup({ policyRoutes: ['buzz'] });

    // Forward HTTP proxy attempt
    const fwd = await call(rig.port, `${rig.relay.httpOrigin}/`, { token: rig.token, method: 'GET' });
    assert.equal(fwd.status, 403);
    assert.equal(fwd.json().error, 'host_not_allowed');

    // Raw CONNECT tunnel attempt
    const connectStatus = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(rig.port, '127.0.0.1', () => {
        sock.write(`CONNECT 127.0.0.1:${rig.relay.port} HTTP/1.1\r\nHost: 127.0.0.1:${rig.relay.port}\r\nProxy-Authorization: Bearer ${rig.token}\r\n\r\n`);
      });
      let buf = '';
      sock.on('data', (c) => {
        buf += c.toString('utf8');
        if (buf.includes('\r\n\r\n')) {
          sock.destroy();
          resolve(buf.split('\r\n')[0]);
        }
      });
      sock.on('error', reject);
    });
    assert.match(connectStatus, /^HTTP\/1\.1 403 Forbidden/);
  });

  it('refuses http:// buzz upstream when allowHttpSystems is false', async () => {
    const rig = await setup({ allowHttpSystems: false });
    const res = await call(rig.port, '/buzz/publish', {
      token: rig.token,
      body: { groupId: 'room-ops', content: 'hello' },
    });
    assert.equal(res.status, 400);
    assert.equal(res.json().error, 'invalid_upstream');
  });

  it('preserves threadId as NIP-10 root tag alongside replyTo across multi-hop replies', async () => {
    const rig = await setup({ policyRoutes: ['buzz'] });
    const rootId = '11'.repeat(32);
    const parentId = '22'.repeat(32);
    const res = await call(rig.port, '/buzz/publish', {
      token: rig.token,
      body: { groupId: 'room-ops', content: 'hop 2', threadId: rootId, replyTo: parentId, hop: 2 },
    });
    assert.equal(res.status, 200);
    assert.equal(rig.relay.published.length, 1);
    const ev = rig.relay.published[0];
    assert.ok(ev.tags.some((t) => t[0] === 'e' && t[1] === rootId && t[3] === 'root'));
    assert.ok(ev.tags.some((t) => t[0] === 'e' && t[1] === parentId && t[3] === 'reply'));
  });

  it('#777 AC1/AC2: first /buzz/dm creates kind:41010 channel, signs kind:9 by Keymaster, ledgers EGRESS_BUZZ_PUBLISH with no content, and second DM reuses channel', async () => {
    const rig = await setup();

    const first = await call(rig.port, '/buzz/dm', {
      token: rig.token,
      body: { content: 'SECRET-DM-BODY first hello' },
    });
    assert.equal(first.status, 200, first.text);
    const firstBody = first.json();
    assert.equal(firstBody.ok, true);
    assert.equal(firstBody.delivered, 'buzz');
    assert.equal(firstBody.created, true);
    assert.equal(firstBody.channelId, 'dm-1');
    assert.equal(firstBody.pubkey, rig.echoKey.pk);
    assert.equal(firstBody.recipientPubkey, rig.aliceKey.pk);

    assert.equal(rig.relay.published.length, 2);
    const openEv = rig.relay.published[0];
    assert.equal(openEv.kind, 41010);
    assert.equal(openEv.pubkey, rig.echoKey.pk);
    assert.equal(openEv.content, '');
    assert.equal(openEv.tags.find((t) => t[0] === 'p')?.[1], rig.aliceKey.pk);
    assert.equal(verifyNostrEvent(openEv), true);

    const msg1 = rig.relay.published[1];
    assert.equal(msg1.kind, 9);
    assert.equal(msg1.pubkey, rig.echoKey.pk);
    assert.equal(msg1.content, 'SECRET-DM-BODY first hello');
    assert.deepEqual(msg1.tags, [
      ['h', 'dm-1'],
      ['p', rig.aliceKey.pk],
      ['a2a', 'v1', 'agent', '1'],
    ]);

    const second = await call(rig.port, '/buzz/dm', {
      token: rig.token,
      body: { content: 'second dm reuses channel' },
    });
    assert.equal(second.status, 200, second.text);
    assert.equal(second.json().channelId, 'dm-1');
    assert.equal(second.json().created, false);
    // Only one more event published (kind:9; no second kind:41010)
    assert.equal(rig.relay.published.length, 3);
    assert.equal(rig.relay.published[2].kind, 9);
    assert.equal(rig.relay.published[2].tags.find((t) => t[0] === 'h')?.[1], 'dm-1');

    const pubRows = rig.ledger.filter((e) => e.action === 'EGRESS_BUZZ_PUBLISH');
    assert.equal(pubRows.length, 2);
    assert.match(String(pubRows[0].payloadSha256), /^[0-9a-f]{64}$/);
    const serialized = JSON.stringify(rig.ledger);
    assert.ok(!serialized.includes('SECRET-DM-BODY'));
    assert.ok(!serialized.includes('second dm reuses channel'));
    assert.ok(!serialized.includes(bytesToHex(rig.echoKey.sk)));
  });

  it('#777 AC4: reports buzz_not_linked and buzz_dm_failed clearly with nothing published to any group', async () => {
    const unlinked = await setup({ linkedByActor: {} });
    const resUnlinked = await call(unlinked.port, '/buzz/dm', {
      token: unlinked.token,
      body: { content: 'hi?' },
    });
    assert.equal(resUnlinked.status, 400);
    assert.equal(resUnlinked.json().error, 'buzz_not_linked');
    assert.equal(unlinked.relay.published.length, 0);

    const openRefused = await setup({ rejectDmOpen: 'dm_create_denied' });
    const resOpenRefused = await call(openRefused.port, '/buzz/dm', {
      token: openRefused.token,
      body: { content: 'SECRET-FAIL-BODY' },
    });
    assert.equal(resOpenRefused.status, 502);
    assert.equal(resOpenRefused.json().error, 'buzz_dm_failed');
    assert.equal(resOpenRefused.json().reason, 'relay_rejected');
    assert.equal(openRefused.relay.published.length, 0);
    assert.ok(!JSON.stringify(openRefused.ledger).includes('SECRET-FAIL-BODY'));

    const msgRefused = await setup({ rejectDmKind9: 'dm_post_denied' });
    const resMsgRefused = await call(msgRefused.port, '/buzz/dm', {
      token: msgRefused.token,
      body: { content: 'SECRET-FAIL-9' },
    });
    assert.equal(resMsgRefused.status, 502);
    assert.equal(resMsgRefused.json().error, 'buzz_dm_failed');
    assert.ok(!msgRefused.relay.published.some((e) => e.kind === 9));
    assert.ok(msgRefused.ledger.some((e) => e.action === 'EGRESS_BUZZ_REJECTED'));
  });

  it('#777 AC5 / E7 / S1: refuses wrong recipient, raw pubkeys/npubs/channelIds, unbound agents, and ungranted policy routes', async () => {
    const rig = await setup();

    const wrong = await call(rig.port, '/buzz/dm', {
      token: rig.token,
      body: { content: 'no', to: 'user:mallory' },
    });
    assert.equal(wrong.status, 403);
    assert.equal(wrong.json().error, 'recipient_not_allowed');

    for (const badBody of [
      { content: 'no', to: rig.aliceKey.pk },
      { content: 'no', to: buzzNpub(rig.aliceKey.pk) },
      { content: 'no', pubkey: rig.aliceKey.pk },
      { content: 'no', npub: buzzNpub(rig.aliceKey.pk) },
      { content: 'no', channelId: 'dm-1' },
      { content: 'no', groupId: 'room-ops' },
    ]) {
      const beforeTargetCalls = rig.dmTargetCalls.length;
      const spoof = await call(rig.port, '/buzz/dm', { token: rig.token, body: badBody });
      assert.equal(spoof.status, 403, JSON.stringify(badBody));
      assert.equal(spoof.json().error, 'recipient_not_allowed');
      assert.equal(rig.dmTargetCalls.length, beforeTargetCalls);
    }
    assert.equal(rig.relay.published.length, 0);

    const unbound = await call(rig.port, '/buzz/dm', { token: rig.unboundToken, body: { content: 'hi' } });
    assert.equal(unbound.status, 412);
    assert.equal(unbound.json().error, 'buzz_identity_unbound');

    const noRoute = await setup({ policyRoutes: [] });
    const denied = await call(noRoute.port, '/buzz/dm', { token: noRoute.token, body: { content: 'hi' } });
    assert.equal(denied.status, 403);
    assert.equal(denied.json().error, 'route_not_allowed');
  });
});
