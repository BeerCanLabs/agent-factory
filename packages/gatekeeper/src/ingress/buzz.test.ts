// TSK-387 (#708): the Buzz head against an in-process mock NIP-42 / NIP-29 relay. No network, no real keys outside the test.
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocketServer, type WebSocket as WS } from 'ws';
import { schnorr } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { createGatekeeperIngress } from './index.js';
import { createGatekeeperIngressHttp } from './http.js';
import {
  BUZZ_GROUP_MESSAGE_KIND,
  BUZZ_GROUP_METADATA_KIND,
  BUZZ_MEMBER_ADDED_KIND,
  BUZZ_MEMBER_REMOVED_KIND,
  BUZZ_MESSAGE_EDIT_KIND,
  BUZZ_PRESENCE_KIND,
  BUZZ_TYPING_KIND,
  buzzConfigFromEnv,
  buzzPresenceOf,
  createBuzzHead,
  defaultBuzzArbitration,
  nostrEventId,
  verifyNostrEvent,
  type BuzzAddressed,
  type BuzzArbitration,
  type BuzzHead,
} from './buzz.js';
import type { BuzzExchange, NostrEvent, NostrEventTemplate } from '../buzz-exchange.js';
import type { WakePath, WakeRequester } from './wake.js';
import { UnauthorizedCallerError, WakeRefusedError } from './wake.js';

const GROUP = 'room-ops';
const nowSec = () => Math.floor(Date.now() / 1000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

type Key = { sk: Uint8Array; pk: string };
const newKey = (): Key => {
  const sk = schnorr.utils.randomSecretKey();
  return { sk, pk: bytesToHex(schnorr.getPublicKey(sk)) };
};
function signWith(key: Key, t: Partial<NostrEventTemplate> & { kind: number }): NostrEvent {
  const base = { kind: t.kind, created_at: t.created_at ?? nowSec(), tags: t.tags ?? [], content: t.content ?? '', pubkey: key.pk };
  const id = nostrEventId(base);
  return { ...base, id, sig: bytesToHex(schnorr.sign(Buffer.from(id, 'hex'), key.sk)) };
}
const chat = (from: Key, to: Key[], content = 'status please', extra: Partial<NostrEventTemplate> = {}) =>
  signWith(from, { kind: 9, tags: [['h', GROUP], ...to.map((k) => ['p', k.pk])], content, ...extra });

/** The control plane's exchange, in process: hosted keys live here only, as in the Keymaster; the head never sees them. */
function fakeExchange(hosted: Record<string, Key>, linked: Set<string>): BuzzExchange & { signed: NostrEvent[]; linkLookups: string[] } {
  const signed: NostrEvent[] = [];
  const linkLookups: string[] = [];
  return {
    signed,
    linkLookups,
    async pubkey(agentId) {
      return hosted[agentId]?.pk;
    },
    async sign(agentId, template) {
      const key = hosted[agentId];
      if (!key) throw new Error('agent has no hosted Buzz key');
      const ev = signWith(key, template);
      signed.push(ev);
      return ev;
    },
    async link(pubkey) {
      linkLookups.push(pubkey);
      return linked.has(pubkey) ? { linked: true, actor: `user:${pubkey.slice(0, 6)}` } : { linked: false };
    },
  };
}

type WakeCall = { agentId: string; msg: Record<string, unknown>; requester?: WakeRequester; asleep: boolean };
function fakeWake(): WakePath & { calls: WakeCall[]; fail?: Error } {
  const calls: WakeCall[] = [];
  const w = {
    calls,
    fail: undefined as Error | undefined,
    async wake() {},
    async handoff() {},
    async deliver(agentId: string, msg: unknown, requester: WakeRequester | undefined, state: { asleep: boolean }) {
      calls.push({ agentId, msg: msg as Record<string, unknown>, requester, asleep: state.asleep });
      if (w.fail) throw w.fail;
    },
  };
  return w as unknown as WakePath & { calls: WakeCall[]; fail?: Error };
}

/** A relay that challenges (NIP-42), refuses REQ until authenticated (NIP-29 rooms are private), and records what it gets. */
async function mockRelay() {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => wss.on('listening', r));
  const port = (wss.address() as { port: number }).port;
  const url = `ws://127.0.0.1:${port}/`;
  const state = {
    url,
    challenge: 'chal-1',
    connections: 0,
    authed: new Set<string>(),
    rejectedAuth: 0,
    reqs: [] as Array<{ since?: number; kinds?: number[]; '#h'?: string[] }>,
    published: [] as NostrEvent[],
    sockets: new Set<WS>(),
    push(ev: unknown) {
      for (const s of state.sockets) s.send(JSON.stringify(['EVENT', 'buzz-head', ev]));
    },
    dropAll() {
      for (const s of [...state.sockets]) s.terminate();
    },
    close: () => new Promise<void>((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()); }),
  };
  wss.on('connection', (s) => {
    state.connections += 1;
    state.sockets.add(s);
    const mine = new Set<string>();
    s.on('close', () => state.sockets.delete(s));
    s.send(JSON.stringify(['AUTH', state.challenge]));
    s.on('message', (d) => {
      const f = JSON.parse(d.toString()) as unknown[];
      if (f[0] === 'AUTH') {
        const ev = f[1] as NostrEvent;
        const ok =
          ev.kind === 22242 &&
          verifyNostrEvent(ev) &&
          ev.tags.some((t) => t[0] === 'challenge' && t[1] === state.challenge) &&
          ev.tags.some((t) => t[0] === 'relay' && t[1] === url);
        if (ok) {
          mine.add(ev.pubkey);
          state.authed.add(ev.pubkey);
        } else state.rejectedAuth += 1;
        s.send(JSON.stringify(['OK', ev.id, ok, ok ? '' : 'invalid: bad auth']));
      } else if (f[0] === 'REQ') {
        if (mine.size === 0) return void s.send(JSON.stringify(['CLOSED', f[1], 'auth-required: authenticate first']));
        state.reqs.push(f[2] as never);
        s.send(JSON.stringify(['EOSE', f[1]]));
      } else if (f[0] === 'EVENT') {
        const ev = f[1] as NostrEvent;
        if (mine.has(ev.pubkey) && verifyNostrEvent(ev)) state.published.push(ev);
        s.send(JSON.stringify(['OK', ev.id, mine.has(ev.pubkey), '']));
      }
    });
  });
  return state;
}

describe('Buzz head (TSK-387)', { concurrency: false }, () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function rig(opts: { arbitrate?: BuzzArbitration; presenceRefreshMs?: number; agents?: string[]; groups?: string[] } = {}) {
    const relay = await mockRelay();
    cleanups.push(() => relay.close());
    const echo = newKey();
    const ops = newKey();
    const hosted: Record<string, Key> = { 'echo-1': echo, 'ops-1': ops };
    const user = newKey(); // a self-held participant (AGY, Grok, Claude...): the factory knows only the pubkey
    const stranger = newKey();
    const linked = new Set([user.pk, echo.pk, ops.pk]);
    const exchange = fakeExchange(hosted, linked);
    const wake = fakeWake();
    const logs: string[] = [];
    const head = createBuzzHead({
      relayUrl: relay.url,
      groups: opts.groups ?? [GROUP],
      exchange,
      wake,
      arbitrate: opts.arbitrate,
      backoff: { initialMs: 10, maxMs: 40 },
      presenceRefreshMs: opts.presenceRefreshMs,
      log: (l) => logs.push(l),
    });
    cleanups.push(() => head.stop());
    const ids = opts.agents ?? ['echo-1'];
    const list = (presence: 'offline' | 'starting' | 'available' = 'offline') => ids.map((agentId) => ({ agentId, presence }));
    return { relay, echo, ops, user, stranger, linked, exchange, wake, logs, head, list };
  }
  const ready = async (r: Awaited<ReturnType<typeof rig>>, presence: 'offline' | 'starting' | 'available' = 'offline') => {
    await r.head.reconcile(r.list(presence));
    await until(() => r.head.status().buzz === 'awake' && r.relay.reqs.length >= 1, 'awake and subscribed');
  };

  it('is sleeping on /healthz when BUZZ_RELAY_URL is unset and never fails boot; with no adapter it also reads sleeping', async () => {
    const cfg = buzzConfigFromEnv({});
    assert.deepEqual(cfg, { relayUrl: undefined, groups: [] });
    const head = createBuzzHead({ ...cfg, exchange: fakeExchange({}, new Set()), wake: fakeWake() });
    await head.reconcile([{ agentId: 'echo-1' }]); // nothing to connect to
    const door = createGatekeeperIngress({ providers: [], wake: async () => {}, handoff: async () => {} });
    for (const adapters of [{ buzz: head }, undefined]) {
      const server = createGatekeeperIngressHttp(door, bearerAuth([]), adapters);
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const res = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/healthz`);
      const body = (await res.json()) as { status: string; buzz: string; discord: string };
      assert.deepEqual([res.status, body.status, body.buzz, body.discord], [200, 'ok', 'sleeping', 'idle']);
      await new Promise((r) => server.close(r));
    }
  });

  it('config: ws/wss only, group allowlist parsed, invalid values leave the head sleeping', () => {
    assert.deepEqual(buzzConfigFromEnv({ BUZZ_RELAY_URL: 'wss://buzz.example.com', BUZZ_GROUPS: ' a, b ,a,,bad group' }), { relayUrl: 'wss://buzz.example.com/', groups: ['a', 'b'] });
    assert.equal(buzzConfigFromEnv({ BUZZ_RELAY_URL: 'https://x', BUZZ_GROUPS: 'a' }).relayUrl, undefined);
    assert.equal(buzzConfigFromEnv({ BUZZ_RELAY_URL: 'not a url' }).relayUrl, undefined);
  });

  it('with a relay but no group allowlist the head stays sleeping (closed by default)', async () => {
    const relay = await mockRelay();
    cleanups.push(() => relay.close());
    const head = createBuzzHead({ relayUrl: relay.url, groups: [], exchange: fakeExchange({ 'echo-1': newKey() }, new Set()), wake: fakeWake() });
    cleanups.push(() => head.stop());
    await head.reconcile([{ agentId: 'echo-1' }]);
    await sleep(60);
    assert.deepEqual([relay.connections, head.status().buzz], [0, 'sleeping']);
  });

  it('NIP-42: signs AUTH for the hosted agent through the exchange, then subscribes to the allowlisted NIP-29 groups', async () => {
    const r = await rig({ groups: [GROUP, 'room-two'] });
    assert.equal(r.head.status().buzz, 'sleeping');
    await ready(r);
    assert.ok(r.relay.authed.has(r.echo.pk));
    assert.equal(r.relay.rejectedAuth, 0);
    assert.deepEqual(r.relay.reqs.at(-1)?.kinds, [BUZZ_GROUP_MESSAGE_KIND]);
    assert.deepEqual(r.relay.reqs.at(-1)?.['#h'], [GROUP, 'room-two']);
    assert.ok((r.relay.reqs.at(-1)?.since ?? 0) > 0);
    // the AUTH event was signed by the exchange (the head holds no key) and carries the relay and challenge
    const auth = r.exchange.signed.find((e) => e.kind === 22242)!;
    assert.deepEqual(auth.tags, [['relay', r.relay.url], ['challenge', 'chal-1']]);
  });

  it('a signed message from an identity-linked user addressing a hosted agent wakes it through the wake path with the verified requester', async () => {
    const r = await rig();
    await ready(r);
    const ev = chat(r.user, [r.echo], 'please summarise the ledger');
    r.relay.push(ev);
    await until(() => r.wake.calls.length === 1, 'wake');
    const call = r.wake.calls[0];
    assert.equal(call.agentId, 'echo-1');
    assert.deepEqual(call.requester, { provider: 'buzz', id: r.user.pk });
    assert.equal(call.asleep, true);
    assert.deepEqual([call.msg.channelId, call.msg.messageId, call.msg.authorId, call.msg.content], [GROUP, ev.id, r.user.pk, 'please summarise the ledger']);
  });

  it('an awake agent gets a hand-off, not a second wake (presence drives the choice)', async () => {
    const r = await rig();
    await ready(r, 'available');
    r.relay.push(chat(r.user, [r.echo]));
    await until(() => r.wake.calls.length === 1, 'delivery');
    assert.equal(r.wake.calls[0].asleep, false);
  });

  it('drops an event with an invalid signature or a tampered body before anything else sees it (no link lookup, no wake, no content in logs)', async () => {
    const r = await rig();
    await ready(r);
    const good = chat(r.user, [r.echo], 'tampered-body-xyz');
    const badSig = { ...good, sig: 'a'.repeat(128) };
    const tampered = { ...good, content: 'something else entirely' };
    const forged = signWith(r.stranger, { kind: 9, tags: [['h', GROUP], ['p', r.echo.pk]], content: 'forged' });
    forged.pubkey = r.user.pk; // claims to be a linked user, signed by someone else
    for (const bad of [badSig, tampered, forged, { ...good, id: 'zz' }, 'junk']) r.relay.push(bad);
    await sleep(100);
    assert.equal(r.wake.calls.length, 0);
    assert.deepEqual(r.exchange.linkLookups, []);
    assert.ok(r.logs.filter((l) => l.includes('invalid_event_or_signature')).length >= 4);
    assert.ok(!r.logs.join('\n').includes('tampered-body-xyz') && !r.logs.join('\n').includes('something else'));
    assert.equal(verifyNostrEvent(good), true);
  });

  it('closed policy: an unlinked pubkey is dropped and logged, and never reaches the wake path', async () => {
    const r = await rig();
    await ready(r);
    r.relay.push(chat(r.stranger, [r.echo], 'let me in'));
    await until(() => r.logs.some((l) => l.includes('unlinked_sender')), 'drop log');
    assert.equal(r.wake.calls.length, 0);
    assert.ok(!r.logs.join('\n').includes('let me in'));
  });

  it('a failed link lookup fails closed', async () => {
    const r = await rig();
    r.exchange.link = async () => {
      throw new Error('factory answered 503');
    };
    await ready(r);
    r.relay.push(chat(r.user, [r.echo]));
    await until(() => r.logs.some((l) => l.includes('link lookup failed')), 'log');
    assert.equal(r.wake.calls.length, 0);
  });

  it('only addressed events in allowlisted groups for hosted agents are acted on', async () => {
    const r = await rig();
    await ready(r);
    r.relay.push(chat(r.user, [])); // addressed to no one (observed for !stop/reset, never wakes)
    r.relay.push(chat(r.user, [r.stranger])); // addressed to someone who is not a hosted agent
    r.relay.push(signWith(r.user, { kind: 9, tags: [['h', 'other-room'], ['p', r.echo.pk]], content: 'x' })); // room not allowlisted
    r.relay.push(signWith(r.user, { kind: 1, tags: [['h', GROUP], ['p', r.echo.pk]], content: 'x' })); // not a group message
    await sleep(100);
    assert.equal(r.wake.calls.length, 0);
    assert.equal(r.exchange.linkLookups.length, 2, 'only the 2 allowlisted kind:9 events are observed');
  });

  it('default arbitration: allow addressed events, ignore self-echo; hosted and self-held senders take the same path', async () => {
    const r = await rig({ agents: ['echo-1', 'ops-1'] });
    await ready(r);
    r.relay.push(chat(r.echo, [r.echo], 'talking to myself'));
    await until(() => r.logs.some((l) => l.includes('self_echo')), 'self-echo ignored');
    assert.equal(r.wake.calls.length, 0);
    // a hosted agent addressing another hosted agent is resolved by pubkey like any user (hop caps are #709's hook)
    r.relay.push(chat(r.echo, [r.ops]));
    r.relay.push(chat(r.user, [r.ops]));
    await until(() => r.wake.calls.length === 2, 'two deliveries');
    assert.deepEqual(r.wake.calls.map((c) => c.requester), [{ provider: 'buzz', id: r.echo.pk }, { provider: 'buzz', id: r.user.pk }]);
    assert.deepEqual(defaultBuzzArbitration({ senderPubkey: 'a', agentPubkey: 'a' } as BuzzAddressed), { allow: false, reason: 'self_echo' });
  });

  it('the arbitration hook gets the verified context, can veto, and a throwing hook fails closed', async () => {
    const seen: BuzzAddressed[] = [];
    let mode: 'deny' | 'throw' = 'deny';
    const r = await rig({
      arbitrate: (ctx) => {
        seen.push(ctx);
        if (mode === 'throw') throw new Error('boom');
        return { allow: false, reason: 'hop_cap' };
      },
    });
    await ready(r);
    const ev = chat(r.user, [r.echo]);
    r.relay.push(ev);
    await until(() => r.logs.some((l) => l.includes('hop_cap')), 'veto');
    mode = 'throw';
    r.relay.push(chat(r.user, [r.echo], 'second'));
    await until(() => r.logs.some((l) => l.includes('arbitration_error')), 'throw');
    assert.equal(r.wake.calls.length, 0);
    assert.deepEqual([seen[0].agentId, seen[0].agentPubkey, seen[0].senderPubkey, seen[0].groupId, seen[0].event.id, seen[0].senderActor], ['echo-1', r.echo.pk, r.user.pk, GROUP, ev.id, `user:${r.user.pk.slice(0, 6)}`]);
  });

  it('a refused wake (budget) is logged without the message and does not break the head', async () => {
    const r = await rig();
    r.wake.fail = new WakeRefusedError('perDay');
    await ready(r);
    r.relay.push(chat(r.user, [r.echo], 'secret-ish prompt'));
    await until(() => r.logs.some((l) => l.includes('budget_exceeded')), 'log');
    assert.ok(!r.logs.join('\n').includes('secret-ish prompt'));
    r.wake.fail = undefined;
    r.relay.push(chat(r.user, [r.echo], 'again'));
    await until(() => r.wake.calls.length === 2, 'next delivery');
    assert.equal(r.head.status().buzz, 'awake');
  });

  it('reconnects with exponential backoff, resumes from the since cursor and dedupes an event the relay redelivers', async () => {
    const r = await rig();
    await ready(r);
    const ev = chat(r.user, [r.echo], 'once only');
    r.relay.push(ev);
    await until(() => r.wake.calls.length === 1, 'first delivery');
    r.relay.dropAll();
    await until(() => r.head.status().buzz === 'sleeping', 'asleep while disconnected');
    await until(() => r.relay.connections === 2 && r.head.status().buzz === 'awake' && r.relay.reqs.length >= 2, 're-awake and resubscribed');
    assert.ok((r.relay.reqs.at(-1)?.since ?? 0) >= ev.created_at, 'resumes from the cursor, not from the beginning');
    r.relay.push(ev); // relay redelivers it from `since`
    r.relay.push(chat(r.user, [r.echo], 'a new one'));
    await until(() => r.wake.calls.length === 2, 'new message delivered');
    await sleep(50);
    assert.equal(r.wake.calls.length, 2, 'the redelivered event woke nothing twice');
  });

  it('stays asleep, without failing or spinning, while the relay is down (attempts back off)', async () => {
    const r = await rig();
    await ready(r);
    await r.relay.close();
    await until(() => r.head.status().buzz === 'sleeping', 'asleep');
    await sleep(120); // several failed attempts at 10..40 ms
    assert.equal(r.head.status().buzz, 'sleeping');
  });

  describe('presence (hosted agents only, kind 20001)', () => {
    const status = (r: Awaited<ReturnType<typeof rig>>) => r.relay.published.filter((e) => e.kind === BUZZ_PRESENCE_KIND).map((e) => e.content);

    it('maps Discord states to Buzz: starting away, available online, asleep offline', () => {
      assert.deepEqual((['offline', 'starting', 'available'] as const).map(buzzPresenceOf), ['offline', 'away', 'online']);
    });

    it('a sleeping hosted agent reads offline once authenticated; starting is away; the first heartbeat is online; run end is offline', async () => {
      const r = await rig();
      await ready(r, 'offline');
      await until(() => status(r).length === 1, 'initial offline');
      assert.deepEqual(status(r), ['offline']);
      await r.head.onAgentStarting('echo-1');
      await until(() => status(r).length === 2, 'away');
      assert.equal(status(r)[1], 'away', 'never online before the run is ready');
      await r.head.onAgentWorking('echo-1');
      await until(() => status(r).length === 3, 'online');
      await r.head.onAgentIdle('echo-1');
      await until(() => status(r).length === 4, 'offline');
      assert.deepEqual(status(r), ['offline', 'away', 'online', 'offline']);
      // signed by the agent's own key, through the exchange
      assert.ok(r.relay.published.every((e) => e.pubkey === r.echo.pk && verifyNostrEvent(e)));
    });

    it('a wake from a message publishes away at once (not online)', async () => {
      const r = await rig();
      await ready(r, 'offline');
      await until(() => status(r).length === 1, 'initial');
      r.relay.push(chat(r.user, [r.echo]));
      await until(() => status(r).includes('away'), 'away on wake');
      assert.ok(!status(r).includes('online'));
    });

    it('a late starting notice never downgrades a ready agent; repeated notices publish once', async () => {
      const r = await rig();
      await ready(r, 'available');
      await until(() => status(r).length === 1, 'initial online');
      await r.head.onAgentStarting('echo-1');
      await r.head.onAgentWorking('echo-1');
      await sleep(40);
      assert.deepEqual(status(r), ['online']);
    });

    it('refreshes online about every refresh interval while it holds, and not when offline', async () => {
      const r = await rig({ presenceRefreshMs: 40 });
      await ready(r, 'available');
      await until(() => status(r).filter((s) => s === 'online').length >= 3, 'refreshes');
      await r.head.onAgentIdle('echo-1');
      await until(() => status(r).at(-1) === 'offline', 'offline');
      const n = status(r).length;
      await sleep(120);
      assert.equal(status(r).length, n, 'no refresh while offline');
    });

    it('republishes from the agent list after a restart/reconnect', async () => {
      const r = await rig();
      await ready(r, 'available');
      await until(() => status(r).length === 1, 'online');
      r.relay.dropAll();
      await until(() => r.relay.connections === 2 && r.head.status().buzz === 'awake', 'reconnected');
      await until(() => status(r).length === 2, 'republished');
      assert.deepEqual(status(r), ['online', 'online']);
      // a fresh head (process restart) publishes from the agent list too
      const head2 = createBuzzHead({ relayUrl: r.relay.url, groups: [GROUP], exchange: r.exchange, wake: r.wake, log: () => {} });
      cleanups.push(() => head2.stop());
      await head2.reconcile([{ agentId: 'echo-1', presence: 'starting' }]);
      await until(() => status(r).includes('away'), 'away from the list');
    });

    it('publishes offline on stop', async () => {
      const r = await rig();
      await ready(r, 'available');
      await until(() => status(r).length === 1, 'online');
      await r.head.stop();
      await until(() => status(r).at(-1) === 'offline', 'offline on stop');
    });

    it('carries only the status: no tags, no prompt bodies, no keys', async () => {
      const r = await rig({ presenceRefreshMs: 30 });
      await ready(r, 'available');
      r.relay.push(chat(r.user, [r.echo], 'PROMPT-BODY-123'));
      await until(() => r.wake.calls.length === 1 && status(r).length >= 2, 'traffic');
      for (const e of r.relay.published.filter((ev) => ev.kind === BUZZ_PRESENCE_KIND)) {
        assert.deepEqual(e.tags, []);
        assert.ok(['online', 'away', 'offline'].includes(e.content));
      }
      const wire = JSON.stringify(r.relay.published) + r.logs.join('\n');
      assert.ok(!wire.includes('PROMPT-BODY-123') && !wire.includes(bytesToHex(r.echo.sk)) && !/nsec1/.test(wire));
    });

    it('publishes nothing for an agent with no hosted key (self-held agents publish their own presence)', async () => {
      const r = await rig({ agents: ['echo-1', 'self-held-agent'] });
      await ready(r, 'available');
      await until(() => status(r).length === 1, 'hosted only');
      await sleep(40);
      assert.equal(status(r).length, 1);
      assert.ok(r.relay.published.every((e) => e.pubkey === r.echo.pk));
    });

    it('publishes NIP-01 kind 0 friendly profile metadata on connect and when name/about changes', async () => {
      const relay = await mockRelay();
      cleanups.push(() => relay.close());
      const echo = newKey();
      const head = createBuzzHead({
        relayUrl: relay.url,
        groups: [GROUP],
        exchange: fakeExchange({ donna: echo }, new Set([echo.pk])),
        wake: fakeWake(),
        log: () => {},
      });
      cleanups.push(() => head.stop());
      await head.reconcile([{ agentId: 'donna', name: 'Donna', about: 'Chief of Staff', presence: 'offline' }]);
      await until(() => relay.published.some((e) => e.kind === 0), 'initial kind 0 profile');
      const p1 = relay.published.filter((e) => e.kind === 0);
      assert.equal(p1.length, 1);
      assert.deepEqual(JSON.parse(p1[0].content), { name: 'donna', display_name: 'Donna', about: 'Chief of Staff' });

      // Same profile does not republish on next reconcile
      await head.reconcile([{ agentId: 'donna', name: 'Donna', about: 'Chief of Staff', presence: 'offline' }]);
      await sleep(30);
      assert.equal(relay.published.filter((e) => e.kind === 0).length, 1);

      // Updated name republishes cleanly
      await head.reconcile([{ agentId: 'donna', name: 'Donna Paulsen', about: 'Executive Assistant', presence: 'offline' }]);
      await until(() => relay.published.filter((e) => e.kind === 0).length === 2, 'updated kind 0 profile');
      assert.deepEqual(JSON.parse(relay.published.filter((e) => e.kind === 0)[1].content), {
        name: 'donna',
        display_name: 'Donna Paulsen',
        about: 'Executive Assistant',
      });
    });

    it('opens one NIP-42 WebSocket per hosted agent, skips .helper. pubkey lookups, avoids duplicate wakes, and fails over subscriptions', async () => {
      const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
      await new Promise<void>((r) => wss.on('listening', r));
      const port = (wss.address() as { port: number }).port;
      const url = `ws://127.0.0.1:${port}/`;
      const pubBySock = new Map<WS, string>();
      const published: NostrEvent[] = [];
      const subs = new Map<WS, string>();
      let rejectedAuth = 0;

      wss.on('connection', (s) => {
        s.on('close', () => {
          pubBySock.delete(s);
          subs.delete(s);
        });
        const chal = `chal-${Math.random().toString(36).slice(2, 8)}`;
        s.send(JSON.stringify(['AUTH', chal]));
        s.on('message', (d) => {
          const f = JSON.parse(d.toString()) as unknown[];
          if (f[0] === 'AUTH') {
            const ev = f[1] as NostrEvent;
            const existing = pubBySock.get(s);
            const ok =
              (!existing || existing === ev.pubkey) &&
              ev.kind === 22242 &&
              verifyNostrEvent(ev) &&
              ev.tags.some((t) => t[0] === 'challenge' && t[1] === chal) &&
              ev.tags.some((t) => t[0] === 'relay' && t[1] === url);
            if (ok) pubBySock.set(s, ev.pubkey);
            else rejectedAuth += 1;
            s.send(JSON.stringify(['OK', ev.id, ok, ok ? '' : 'one-pubkey-per-socket']));
          } else if (f[0] === 'REQ') {
            if (!pubBySock.has(s)) return void s.send(JSON.stringify(['CLOSED', f[1], 'auth-required: authenticate first']));
            if (f[1] === 'buzz-head') subs.set(s, String(f[1]));
            s.send(JSON.stringify(['EOSE', f[1]]));
          } else if (f[0] === 'EVENT') {
            const ev = f[1] as NostrEvent;
            const ok = pubBySock.get(s) === ev.pubkey && verifyNostrEvent(ev);
            if (ok) published.push(ev);
            s.send(JSON.stringify(['OK', ev.id, ok, ok ? '' : 'wrong-socket-pubkey']));
          }
        });
      });
      cleanups.push(() => new Promise<void>((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()); }));

      const donna = newKey();
      const skippy = newKey();
      const user = newKey();
      const lookupIds: string[] = [];
      const baseEx = fakeExchange({ donna, skippy }, new Set([donna.pk, skippy.pk, user.pk]));
      const exchange: BuzzExchange = {
        async pubkey(agentId) {
          lookupIds.push(agentId);
          return baseEx.pubkey(agentId);
        },
        sign: baseEx.sign,
        link: baseEx.link,
      };
      const wake = fakeWake();
      const head = createBuzzHead({
        relayUrl: url,
        groups: [GROUP],
        exchange,
        wake,
        backoff: { initialMs: 200, maxMs: 500 },
        log: () => {},
      });
      cleanups.push(() => head.stop());

      await head.reconcile([
        { agentId: 'donna', name: 'Donna', presence: 'offline' },
        { agentId: 'skippy', name: 'Skippy the Magnificent', presence: 'offline' },
        { agentId: 'beercanlabs-juror.helper.abc123', presence: 'offline' },
      ]);

      await until(
        () =>
          published.filter((e) => e.kind === 0).length === 2 &&
          published.filter((e) => e.kind === BUZZ_PRESENCE_KIND && e.content === 'offline').length === 2,
        'both agents publish kind:0 and initial offline presence',
      );
      assert.equal(rejectedAuth, 0);
      assert.deepEqual(lookupIds.sort(), ['donna', 'skippy']);
      assert.equal(subs.size, 1, 'only one connection holds the active REQ subscription');

      // Transition both agents -> starting (away) and working (online)
      await Promise.all([head.onAgentStarting('donna'), head.onAgentStarting('skippy')]);
      await until(() => published.filter((e) => e.kind === BUZZ_PRESENCE_KIND && e.content === 'away').length === 2, 'both away');
      await Promise.all([head.onAgentWorking('donna'), head.onAgentWorking('skippy')]);
      await until(() => published.filter((e) => e.kind === BUZZ_PRESENCE_KIND && e.content === 'online').length === 2, 'both online');

      // Push inbound message to subscriber -> wakes Donna once
      const broadcast = (ev: NostrEvent) => {
        for (const [sock, subId] of subs) sock.send(JSON.stringify(['EVENT', subId, ev]));
      };
      broadcast(chat(user, [donna], 'hello donna'));
      await until(() => wake.calls.length === 1, 'donna wake');
      await sleep(30);
      assert.equal(wake.calls.length, 1);

      // Drop the active subscriber socket -> fails over subscription to the surviving agent socket immediately
      const subSock = [...subs.keys()][0]!;
      const survivingSock = [...pubBySock.keys()].find((s) => s !== subSock)!;
      subSock.terminate();
      await until(() => subs.has(survivingSock), 'subscription failed over to surviving agent socket');
      broadcast(chat(user, [skippy], 'hello skippy'));
      await until(() => wake.calls.length === 2, 'skippy wake after failover');
      assert.equal(wake.calls[1].agentId, 'skippy');
    });

    it('handles CLOSED after AUTH without a REQ spin loop and supports uppercase hosted agentIds', async () => {
      const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
      await new Promise<void>((r) => wss.on('listening', r));
      const port = (wss.address() as { port: number }).port;
      const url = `ws://127.0.0.1:${port}/`;
      const pubBySock = new Map<WS, string>();
      const reqCounts = new Map<string, number>();
      const subs = new Map<WS, string>();

      const alpha = newKey();
      const beta = newKey();
      const user = newKey();

      wss.on('connection', (s) => {
        s.on('close', () => {
          pubBySock.delete(s);
          subs.delete(s);
        });
        const chal = `chal-${Math.random().toString(36).slice(2, 8)}`;
        s.send(JSON.stringify(['AUTH', chal]));
        s.on('message', (d) => {
          const f = JSON.parse(d.toString()) as unknown[];
          if (f[0] === 'AUTH') {
            const ev = f[1] as NostrEvent;
            const ok =
              !pubBySock.has(s) &&
              ev.kind === 22242 &&
              verifyNostrEvent(ev) &&
              ev.tags.some((t) => t[0] === 'challenge' && t[1] === chal) &&
              ev.tags.some((t) => t[0] === 'relay' && t[1] === url);
            if (ok) pubBySock.set(s, ev.pubkey);
            s.send(JSON.stringify(['OK', ev.id, ok, ok ? '' : 'one-pubkey-per-socket']));
          } else if (f[0] === 'REQ') {
            const pk = pubBySock.get(s);
            if (!pk) return void s.send(JSON.stringify(['CLOSED', f[1], 'auth-required: authenticate first']));
            if (f[1] === 'buzz-head') {
              reqCounts.set(pk, (reqCounts.get(pk) ?? 0) + 1);
              if (pk === alpha.pk) {
                // First authenticated socket has group subscription rejected -> must fail over to beta without spinning.
                return void s.send(JSON.stringify(['CLOSED', f[1], 'restricted: not in group']));
              }
              subs.set(s, String(f[1]));
            }
            s.send(JSON.stringify(['EOSE', f[1]]));
          } else if (f[0] === 'EVENT') {
            const ev = f[1] as NostrEvent;
            const ok = pubBySock.get(s) === ev.pubkey && verifyNostrEvent(ev);
            s.send(JSON.stringify(['OK', ev.id, ok, '']));
          }
        });
      });
      cleanups.push(() => new Promise<void>((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()); }));

      const wake = fakeWake();
      const head = createBuzzHead({
        relayUrl: url,
        groups: [GROUP],
        exchange: fakeExchange({ 'Agent-Alpha': alpha, 'Agent-Beta': beta }, new Set([alpha.pk, beta.pk, user.pk])),
        wake,
        log: () => {},
      });
      cleanups.push(() => head.stop());

      await head.reconcile([
        { agentId: 'Agent-Alpha', name: 'Agent Alpha', presence: 'offline' },
        { agentId: 'Agent-Beta', name: 'Agent Beta', presence: 'offline' },
      ]);

      await until(() => subs.size === 1, 'subscription failed over from rejected Agent-Alpha to Agent-Beta');
      await sleep(50);
      assert.ok((reqCounts.get(alpha.pk) ?? 0) <= 2, 'Agent-Alpha REQ did not spin after CLOSED');
      assert.equal(reqCounts.get(beta.pk), 1);

      const betaSock = [...subs.keys()][0]!;
      assert.equal(pubBySock.get(betaSock), beta.pk);
      betaSock.send(JSON.stringify(['EVENT', subs.get(betaSock), chat(user, [alpha], 'ping uppercase agent')]));
      await until(() => wake.calls.length === 1, 'uppercase Agent-Alpha woken via Beta subscription');
      assert.equal(wake.calls[0].agentId, 'Agent-Alpha');
    });

    it('serializes rapid starting -> working transitions so stale away never overwrites online', async () => {
      const r = await rig();
      await ready(r, 'offline');
      await until(() => status(r).length === 1, 'initial offline');
      const origSign = r.exchange.sign.bind(r.exchange);
      r.exchange.sign = async (agentId, event) => {
        if (event.kind === BUZZ_PRESENCE_KIND && event.content === 'away') await sleep(35);
        return origSign(agentId, event);
      };
      const p1 = r.head.onAgentStarting('echo-1');
      const p2 = r.head.onAgentWorking('echo-1');
      await Promise.all([p1, p2]);
      await until(() => status(r).at(-1) === 'online', 'online wins');
      await sleep(30);
      assert.deepEqual(status(r), ['offline', 'online']);
    });
  });

  it('does not hold or ask for any nsec: the head only ever calls pubkey, sign and link on the exchange', async () => {
    const calls: string[] = [];
    const r = await rig();
    const wrapped = new Proxy(r.exchange, { get: (t, p) => (calls.push(String(p)), (t as never)[p as never]) });
    const head: BuzzHead = createBuzzHead({ relayUrl: r.relay.url, groups: [GROUP], exchange: wrapped, wake: r.wake, log: () => {} });
    cleanups.push(() => head.stop());
    await head.reconcile([{ agentId: 'echo-1' }]);
    await until(() => head.status().buzz === 'awake', 'awake');
    assert.ok(calls.every((c) => ['pubkey', 'sign', 'link'].includes(c)), calls.join(','));
  });

  describe('A2A arbitration, handle mentions, !stop, hop caps, and invite claiming (TSK-388)', () => {
    it('buzzConfigFromEnv parses BUZZ_INVITE_CODE and MAX_A2A_HOPS', () => {
      assert.deepEqual(
        buzzConfigFromEnv({
          BUZZ_RELAY_URL: 'wss://buzz.example.com',
          BUZZ_GROUPS: 'room-ops',
          BUZZ_INVITE_CODE: 'inv-123',
          MAX_A2A_HOPS: '4',
        }),
        {
          relayUrl: 'wss://buzz.example.com/',
          groups: ['room-ops'],
          inviteCode: 'inv-123',
          maxA2aHops: 4,
        },
      );
      assert.equal(
        buzzConfigFromEnv({ BUZZ_RELAY_URL: 'wss://buzz.example.com', BUZZ_GROUPS: 'room-ops', MAX_A2A_HOPS: 'bad' }).maxA2aHops,
        undefined,
      );
    });

    it('routes @handle mentions, enforces MAX_A2A_HOPS with one stop notice, ignores system-notice, and resets on human turn', async () => {
      const relay = await mockRelay();
      cleanups.push(() => relay.close());
      const echo = newKey();
      const ops = newKey();
      const user = newKey();
      const hosted: Record<string, Key> = { 'echo-1': echo, 'ops-1': ops };
      const linked = new Set([echo.pk, ops.pk, user.pk]);
      const exchange: BuzzExchange & { signed: NostrEvent[] } = {
        signed: [],
        async pubkey(id) {
          return hosted[id]?.pk;
        },
        async sign(id, tpl) {
          const ev = signWith(hosted[id], tpl);
          this.signed.push(ev);
          return ev;
        },
        async link(pk) {
          if (pk === echo.pk) return { linked: true, actor: 'agent:echo-1' };
          if (pk === ops.pk) return { linked: true, actor: 'agent:ops-1' };
          if (pk === user.pk) return { linked: true, actor: 'user:dale' };
          return { linked: false };
        },
      };
      const wake = fakeWake();
      const head = createBuzzHead({
        relayUrl: relay.url,
        groups: [GROUP],
        exchange,
        wake,
        maxA2aHops: 2,
        log: () => {},
      });
      cleanups.push(() => head.stop());
      await head.reconcile([
        { agentId: 'echo-1', presence: 'available' },
        { agentId: 'ops-1', presence: 'available' },
      ]);
      await until(() => head.status().buzz === 'awake' && relay.reqs.length >= 1, 'awake');

      // Human triggers echo-1 via @handle (no p-tag needed)
      const rootEv = signWith(user, { kind: 9, tags: [['h', GROUP]], content: 'Hey @echo-1 check this' });
      relay.push(rootEv);
      await until(() => wake.calls.length === 1, 'human wake echo-1');
      assert.equal(wake.calls[0].agentId, 'echo-1');
      assert.equal(wake.calls[0].msg.threadId, rootEv.id);
      assert.equal(wake.calls[0].msg.replyTo, rootEv.id);
      assert.equal(wake.calls[0].msg.hop, 0);
      assert.equal(wake.calls[0].msg.senderKind, 'human');
      assert.equal(wake.calls[0].msg.senderActor, 'user:dale');

      // Agent hop 1: echo-1 -> @ops-1
      const hop1 = signWith(echo, {
        kind: 9,
        tags: [['h', GROUP], ['e', rootEv.id, '', 'root'], ['a2a', 'v1', 'agent', '1']],
        content: '@ops-1 please inspect',
      });
      relay.push(hop1);
      await until(() => wake.calls.length === 2, 'hop 1 wake ops-1');
      assert.equal(wake.calls[1].agentId, 'ops-1');
      assert.equal(wake.calls[1].msg.hop, 1);
      assert.equal(wake.calls[1].msg.senderKind, 'agent');

      // Agent hop 2 (forging hop=0 in tag, verifiedHop is 2)
      const hop2 = signWith(ops, {
        kind: 9,
        tags: [['h', GROUP], ['e', rootEv.id, '', 'root'], ['a2a', 'v1', 'human', '0']],
        content: '@echo-1 back to you',
      });
      relay.push(hop2);
      await until(() => wake.calls.length === 3, 'hop 2 wake echo-1');
      assert.equal(wake.calls[2].agentId, 'echo-1');
      assert.equal(wake.calls[2].msg.hop, 2);
      assert.equal(wake.calls[2].msg.senderKind, 'agent');

      // Agent hop 3 exceeds maxA2aHops=2 -> denied, ONE system-notice posted
      const hop3 = signWith(echo, {
        kind: 9,
        tags: [['h', GROUP], ['e', rootEv.id, '', 'root'], ['p', ops.pk]],
        content: '@ops-1 loop',
      });
      relay.push(hop3);
      await until(() => relay.published.some((e) => e.kind === 9), 'stop notice published');
      await sleep(40);
      assert.equal(wake.calls.length, 3);
      const notices = relay.published.filter(
        (e) => e.kind === 9 && e.tags.some((t) => t[0] === 'a2a' && t[2] === 'system-notice' && t[3] === 'cap'),
      );
      assert.equal(notices.length, 1);
      assert.deepEqual(notices[0].tags, [
        ['h', GROUP],
        ['e', rootEv.id, '', 'reply'],
        ['a2a', 'v1', 'system-notice', 'cap'],
      ]);
      assert.match(notices[0].content, /2 hops/);

      // Relay delivers the stop-notice back -> exempt (no wake, no second notice)
      relay.push(notices[0]);
      await sleep(40);
      assert.equal(wake.calls.length, 3);

      // Human !stop pauses room; subsequent agent/human message does not wake until non-stop human message
      const stopEv = signWith(user, { kind: 9, tags: [['h', GROUP]], content: '!stop' });
      relay.push(stopEv);
      await sleep(40);
      relay.push(signWith(echo, { kind: 9, tags: [['h', GROUP], ['p', ops.pk]], content: 'still going?' }));
      await sleep(40);
      assert.equal(wake.calls.length, 3);

      const resumeEv = signWith(user, { kind: 9, tags: [['h', GROUP], ['p', echo.pk]], content: 'ok @echo-1 resume' });
      relay.push(resumeEv);
      await until(() => wake.calls.length === 4, 'human resume');
      assert.equal(wake.calls[3].msg.hop, 0);
    });

    it('claims BUZZ_INVITE_CODE via NIP-98 POST /api/invites/claim and sends kind 9021 join after AUTH OK', async () => {
      const relay = await mockRelay();
      cleanups.push(() => relay.close());
      const echo = newKey();
      const claims: Array<{ url: string; auth: string; body: string }> = [];
      const exchange = fakeExchange({ 'echo-1': echo }, new Set([echo.pk]));
      const head = createBuzzHead({
        relayUrl: relay.url,
        groups: [GROUP, 'room-two'],
        inviteCode: 'secret-invite',
        exchange,
        wake: fakeWake(),
        log: () => {},
        fetch: (async (url: string | URL, init?: RequestInit) => {
          claims.push({
            url: String(url),
            auth: (init?.headers as Record<string, string>).Authorization ?? '',
            body: String(init?.body ?? ''),
          });
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as typeof fetch,
      });
      cleanups.push(() => head.stop());
      await head.reconcile([{ agentId: 'echo-1', presence: 'offline' }]);
      await until(() => relay.published.filter((e) => e.kind === 9021).length === 2, 'kind 9021 joins');

      assert.equal(claims.length, 1);
      assert.equal(claims[0].url, `${relay.url.replace('ws://', 'http://').replace(/\/$/, '')}/api/invites/claim`);
      assert.equal(claims[0].body, JSON.stringify({ code: 'secret-invite' }));
      assert.ok(claims[0].auth.startsWith('Nostr '));
      const nip98 = JSON.parse(Buffer.from(claims[0].auth.slice(6), 'base64').toString('utf8')) as NostrEvent;
      assert.equal(nip98.kind, 27235);
      assert.equal(verifyNostrEvent(nip98), true);
      assert.deepEqual(
        relay.published.filter((e) => e.kind === 9021).map((e) => e.tags),
        [[['h', GROUP]], [['h', 'room-two']]],
      );
    });

    it('retries BUZZ_INVITE_CODE claim and kind 9021 join on subsequent reconcile after a 503 failure', async () => {
      const relay = await mockRelay();
      cleanups.push(() => relay.close());
      const echo = newKey();
      let attempts = 0;
      const head = createBuzzHead({
        relayUrl: relay.url,
        groups: [GROUP],
        inviteCode: 'retry-invite',
        exchange: fakeExchange({ 'echo-1': echo }, new Set([echo.pk])),
        wake: fakeWake(),
        log: () => {},
        fetch: (async () => {
          attempts += 1;
          return attempts <= 2
            ? new Response('unavailable', { status: 503 })
            : new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as typeof fetch,
      });
      cleanups.push(() => head.stop());
      await head.reconcile([{ agentId: 'echo-1', presence: 'offline' }]);
      await until(() => head.status().buzz === 'awake', 'awake');
      await sleep(40);
      assert.equal(relay.published.filter((e) => e.kind === 9021).length, 0);

      await head.reconcile([{ agentId: 'echo-1', presence: 'offline' }]);
      await until(() => relay.published.filter((e) => e.kind === 9021).length === 1, 'joined on retry');
    });
  });

  describe('Direct Messages (TSK-394, #730)', () => {
    async function dmRelayHarness() {
      const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
      await new Promise<void>((r) => wss.on('listening', r));
      const port = (wss.address() as { port: number }).port;
      const url = `ws://127.0.0.1:${port}/`;
      const relayKey = newKey();
      const storedMeta: NostrEvent[] = [];
      const storedChat = new Map<string, NostrEvent[]>();
      const sockSubs = new Map<WS, Map<string, Record<string, unknown>>>();
      const sockPubkey = new Map<WS, string>();
      const published: NostrEvent[] = [];

      const matchesFilter = (ev: NostrEvent, filter: Record<string, unknown>, pk?: string): boolean => {
        const kinds = filter.kinds as number[] | undefined;
        if (kinds && !kinds.includes(ev.kind)) return false;
        const since = typeof filter.since === 'number' ? filter.since : undefined;
        if (since !== undefined && ev.created_at < since) return false;
        const hList = filter['#h'] as string[] | undefined;
        if (hList) {
          const h = ev.tags.find((t) => t[0] === 'h')?.[1];
          if (!h || !hList.includes(h)) return false;
        }
        const dList = filter['#d'] as string[] | undefined;
        if (dList) {
          const d = ev.tags.find((t) => t[0] === 'd')?.[1];
          if (!d || !dList.includes(d)) return false;
        }
        const tList = filter['#t'] as string[] | undefined;
        if (tList) {
          const t = ev.tags.find((tg) => tg[0] === 't')?.[1];
          if (!t || !tList.includes(t)) return false;
        }
        const pList = filter['#p'] as string[] | undefined;
        if (pList) {
          if (!ev.tags.some((tg) => tg[0] === 'p' && pList.includes(tg[1] ?? ''))) return false;
          if (ev.kind === BUZZ_MEMBER_ADDED_KIND || ev.kind === BUZZ_MEMBER_REMOVED_KIND) {
            if (!pk || !pList.includes(pk)) return false;
          }
        }
        return true;
      };

      const deliverToMatchingSubs = (ev: NostrEvent) => {
        for (const [sock, subs] of sockSubs) {
          if (sock.readyState !== 1) continue;
          const pk = sockPubkey.get(sock);
          if (!pk) continue;
          for (const [subId, filter] of subs) {
            if (matchesFilter(ev, filter, pk)) {
              sock.send(JSON.stringify(['EVENT', subId, ev]));
            }
          }
        }
      };

      wss.on('connection', (s) => {
        sockSubs.set(s, new Map());
        const chal = `dm-chal-${Math.random().toString(36).slice(2, 8)}`;
        s.send(JSON.stringify(['AUTH', chal]));
        s.on('close', () => {
          sockSubs.delete(s);
          sockPubkey.delete(s);
        });
        s.on('message', (d) => {
          const f = JSON.parse(d.toString()) as unknown[];
          if (f[0] === 'AUTH') {
            const ev = f[1] as NostrEvent;
            const ok =
              !sockPubkey.has(s) &&
              ev.kind === 22242 &&
              verifyNostrEvent(ev) &&
              ev.tags.some((t) => t[0] === 'challenge' && t[1] === chal) &&
              ev.tags.some((t) => t[0] === 'relay' && t[1] === url);
            if (ok) sockPubkey.set(s, ev.pubkey);
            s.send(JSON.stringify(['OK', ev.id, ok, ok ? '' : 'invalid auth']));
          } else if (f[0] === 'REQ') {
            const subId = String(f[1]);
            const filter = (f[2] ?? {}) as Record<string, unknown>;
            const pk = sockPubkey.get(s);
            if (!pk) return void s.send(JSON.stringify(['CLOSED', subId, 'auth-required: authenticate first']));
            sockSubs.get(s)!.set(subId, filter);
            const allStored = [...storedMeta, ...[...storedChat.values()].flat()];
            for (const ev of allStored) {
              if (matchesFilter(ev, filter, pk)) {
                s.send(JSON.stringify(['EVENT', subId, ev]));
              }
            }
            s.send(JSON.stringify(['EOSE', subId]));
          } else if (f[0] === 'CLOSE') {
            sockSubs.get(s)?.delete(String(f[1]));
          } else if (f[0] === 'EVENT') {
            const ev = f[1] as NostrEvent;
            const ok = sockPubkey.get(s) === ev.pubkey && verifyNostrEvent(ev);
            if (ok) published.push(ev);
            s.send(JSON.stringify(['OK', ev.id, ok, '']));
          }
        });
      });

      cleanups.push(() => new Promise<void>((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()); }));

      return {
        url,
        relayKey,
        published,
        sockSubs,
        addRawMeta(ev: NostrEvent) {
          storedMeta.push(ev);
          deliverToMatchingSubs(ev);
          return ev;
        },
        emitRaw(ev: NostrEvent) {
          deliverToMatchingSubs(ev);
          return ev;
        },
        addMeta(dmId: string, participants: Key[], extraTags: string[][] = [], createdAt = nowSec()) {
          const ev = signWith(relayKey, {
            kind: BUZZ_GROUP_METADATA_KIND,
            created_at: createdAt,
            tags: [['d', dmId], ['t', 'dm'], ['private'], ...extraTags, ...participants.map((p) => ['p', p.pk])],
            content: '',
          });
          storedMeta.push(ev);
          deliverToMatchingSubs(ev);
          return ev;
        },
        notifyMembership(kind: number, chId: string, target: Key, createdAt = nowSec()) {
          const ev = signWith(relayKey, {
            kind,
            created_at: createdAt,
            tags: [['h', chId], ['p', target.pk]],
            content: '',
          });
          deliverToMatchingSubs(ev);
          return ev;
        },
        postChat(ev: NostrEvent) {
          const ch = ev.tags.find((t) => t[0] === 'h')?.[1] ?? '';
          const arr = storedChat.get(ch) ?? [];
          arr.push(ev);
          storedChat.set(ch, arr);
          deliverToMatchingSubs(ev);
          return ev;
        },
      };
    }

    it('discovers existing 1:1 DMs, wakes on unmentioned human messages with inline DM framing, and drops archived or unlinked DMs', async () => {
      const relay = await dmRelayHarness();
      const donna = newKey();
      const human = newKey();
      const stranger = newKey();
      const activeDm = '11111111-1111-4111-8111-111111111111';
      const archivedDm = '22222222-2222-4222-8222-222222222222';
      const exchange = fakeExchange({ donna }, new Set([donna.pk, human.pk]));
      const wake = fakeWake();

      // Seed existing active DM and an archived DM before connecting
      relay.addMeta(activeDm, [human, donna]);
      relay.addMeta(archivedDm, [human, donna], [['archived', 'true']]);

      const head = createBuzzHead({
        relayUrl: relay.url,
        groups: [GROUP],
        exchange,
        wake,
        backoff: { initialMs: 10, maxMs: 40 },
        log: () => {},
      });
      cleanups.push(() => head.stop());
      await head.reconcile([{ agentId: 'donna', name: 'Donna', presence: 'offline' }]);
      await until(
        () => [...relay.sockSubs.values()].some((subs) => subs.has('buzz-dm-msgs')),
        'subscribed to discovered DM channel',
      );

      // 1. Plain unmentioned 1:1 DM wakes Donna with direct: true and inline reply framing (no threadId)
      const dmEv = signWith(human, { kind: 9, tags: [['h', activeDm]], content: 'hey donna, status check' });
      relay.postChat(dmEv);
      await until(() => wake.calls.length === 1, 'unmentioned 1:1 DM wakes donna');
      assert.equal(wake.calls[0].agentId, 'donna');
      assert.equal(wake.calls[0].msg.direct, true);
      assert.equal(wake.calls[0].msg.audienceKind, 'direct', '#769: a two-member DM is direct');
      assert.equal(wake.calls[0].msg.audienceComplete, true, '#786: DM roster resolved from NIP-29 metadata');
      assert.deepEqual(wake.calls[0].msg.audienceParticipants, [human.pk], '#786: 1:1 DM excludes self pubkey');
      assert.equal(wake.calls[0].msg.channelId, activeDm);
      assert.equal(wake.calls[0].msg.messageId, `dm:${dmEv.id}`);
      assert.equal(wake.calls[0].msg.threadId, undefined);
      assert.equal(wake.calls[0].msg.content, 'hey donna, status check');

      // 2. Threaded reply inside the DM preserves threadId and raw messageId
      const rootId = 'c'.repeat(64);
      const threadedEv = signWith(human, {
        kind: 9,
        tags: [['h', activeDm], ['e', rootId, '', 'reply']],
        content: 'follow-up on that thread',
      });
      relay.postChat(threadedEv);
      await until(() => wake.calls.length === 2, 'threaded DM wakes donna');
      assert.equal(wake.calls[1].msg.direct, true);
      assert.equal(wake.calls[1].msg.messageId, threadedEv.id);
      assert.equal(wake.calls[1].msg.threadId, rootId);

      // 3. Unlinked sender, self-echo, and archived DM never wake
      relay.postChat(signWith(stranger, { kind: 9, tags: [['h', activeDm]], content: 'unlinked' }));
      relay.postChat(signWith(donna, { kind: 9, tags: [['h', activeDm]], content: 'self echo' }));
      relay.postChat(signWith(human, { kind: 9, tags: [['h', archivedDm]], content: 'archived room' }));
      await sleep(50);
      assert.equal(wake.calls.length, 2);
    });

    it('subscribes live via kind:44100, replays initial DM message, ignores non-DM private rooms, and stops on kind:44101', async () => {
      const relay = await dmRelayHarness();
      const donna = newKey();
      const human = newKey();
      const liveDm = '33333333-3333-4333-8333-333333333333';
      const privateRoom = '44444444-4444-4444-8444-444444444444';
      const exchange = fakeExchange({ donna }, new Set([donna.pk, human.pk]));
      const wake = fakeWake();

      const head = createBuzzHead({
        relayUrl: relay.url,
        groups: [GROUP],
        exchange,
        wake,
        log: () => {},
      });
      cleanups.push(() => head.stop());
      await head.reconcile([{ agentId: 'donna', name: 'Donna', presence: 'available' }]);
      await until(
        () => [...relay.sockSubs.values()].some((subs) => subs.has('buzz-dm-notif')),
        'subscribed to DM membership notifications',
      );

      // Non-DM private channel kind:44100 does NOT auto-subscribe without BUZZ_GROUPS
      relay.notifyMembership(BUZZ_MEMBER_ADDED_KIND, privateRoom, donna);
      relay.postChat(signWith(human, { kind: 9, tags: [['h', privateRoom]], content: 'private room msg' }));
      await sleep(50);
      assert.equal(wake.calls.length, 0);

      // Open a live DM and post the first message right away; kind:44100 + kind:39000 triggers replay from DM creation
      const t0 = nowSec();
      const firstMsg = signWith(human, { kind: 9, tags: [['h', liveDm]], content: 'first DM message', created_at: t0 });
      relay.addMeta(liveDm, [human, donna], [], t0);
      relay.postChat(firstMsg);
      relay.notifyMembership(BUZZ_MEMBER_ADDED_KIND, liveDm, donna, t0);

      await until(() => wake.calls.length === 1, 'live DM first message replayed and woken');
      assert.equal(wake.calls[0].msg.channelId, liveDm);
      assert.equal(wake.calls[0].msg.direct, true);

      // Removing Donna from the DM stops further deliveries
      relay.notifyMembership(BUZZ_MEMBER_REMOVED_KIND, liveDm, donna);
      await until(
        () => [...relay.sockSubs.values()].every((subs) => !subs.has('buzz-dm-msgs')),
        'unsubscribed after kind:44101 removal',
      );
      relay.postChat(signWith(human, { kind: 9, tags: [['h', liveDm]], content: 'after removal' }));
      await sleep(50);
      assert.equal(wake.calls.length, 1);
    });

    it('requires mentions in multi-party group DMs and enforces MAX_A2A_HOPS', async () => {
      const relay = await dmRelayHarness();
      const donna = newKey();
      const skippy = newKey();
      const human = newKey();
      const groupDm = '55555555-5555-4555-8555-555555555555';
      const exchange = fakeExchange({ donna, skippy }, new Set([donna.pk, skippy.pk, human.pk]));
      const wake = fakeWake();

      relay.addMeta(groupDm, [human, donna, skippy]);
      const head = createBuzzHead({
        relayUrl: relay.url,
        groups: [GROUP],
        maxA2aHops: 1,
        exchange,
        wake,
        log: () => {},
      });
      cleanups.push(() => head.stop());
      await head.reconcile([
        { agentId: 'donna', name: 'Donna', presence: 'available' },
        { agentId: 'skippy', name: 'Skippy', presence: 'available' },
      ]);
      await until(
        () => [...relay.sockSubs.values()].filter((subs) => subs.has('buzz-dm-msgs')).length === 2,
        'both agents subscribed to multi-party group DM',
      );

      // Unmentioned human message in 3-participant DM must NOT wake both agents
      relay.postChat(signWith(human, { kind: 9, tags: [['h', groupDm]], content: 'general chatter in group DM' }));
      await sleep(50);
      assert.equal(wake.calls.length, 0);

      // Explicit @donna mention wakes only Donna
      const rootEv = signWith(human, { kind: 9, tags: [['h', groupDm]], content: '@donna take this' });
      relay.postChat(rootEv);
      await until(() => wake.calls.length === 1, 'only donna woken on explicit mention');
      assert.equal(wake.calls[0].agentId, 'donna');
      assert.equal(wake.calls[0].msg.direct, true);
      assert.equal(wake.calls[0].msg.audienceKind, 'group', '#769: a multi-party DM is a group');
      assert.equal(wake.calls[0].msg.audienceComplete, true, '#786: group DM roster complete from NIP-29 metadata');
      assert.deepEqual(
        [...(wake.calls[0].msg.audienceParticipants as string[])].sort(),
        [human.pk, skippy.pk].sort(),
        '#786: group DM lists human + other participants excluding self',
      );

      // Bot-to-bot hop 1 is allowed; hop 2 exceeds maxA2aHops=1 and posts stop notice
      relay.postChat(
        signWith(donna, {
          kind: 9,
          tags: [['h', groupDm], ['e', rootEv.id, '', 'root'], ['a2a', 'v1', 'agent', '1']],
          content: '@skippy verify',
        }),
      );
      await until(() => wake.calls.length === 2 && wake.calls[1].agentId === 'skippy', 'hop 1 allowed in group DM');

      relay.postChat(
        signWith(skippy, {
          kind: 9,
          tags: [['h', groupDm], ['e', rootEv.id, '', 'root'], ['a2a', 'v1', 'agent', '2']],
          content: '@donna exceeding cap',
        }),
      );
      await until(
        () => relay.published.some((e) => e.kind === 9 && e.tags.some((t) => t[0] === 'a2a' && t[3] === 'cap')),
        'hop cap stop notice posted in group DM',
      );
      assert.equal(wake.calls.length, 2);
    });

    it('#769: once a Buzz DM sees >2 participants, it stays audienceKind group even after the third member leaves', async () => {
      const relay = await dmRelayHarness();
      const donna = newKey();
      const skippy = newKey();
      const human = newKey();
      const dmId = '99999999-9999-4999-8999-999999999999';
      const exchange = fakeExchange({ donna }, new Set([donna.pk, human.pk]));
      const wake = fakeWake();
      const t0 = nowSec();
      relay.addMeta(dmId, [human, donna], [], t0);

      const head = createBuzzHead({
        relayUrl: relay.url,
        groups: [GROUP],
        exchange,
        wake,
        backoff: { initialMs: 10, maxMs: 40 },
        log: () => {},
      });
      cleanups.push(() => head.stop());
      await head.reconcile([{ agentId: 'donna', name: 'Donna', presence: 'available' }]);
      await until(
        () => [...relay.sockSubs.values()].some((subs) => subs.has('buzz-dm-msgs')),
        'subscribed to DM channel',
      );

      relay.postChat(signWith(human, { kind: 9, tags: [['h', dmId]], content: 'first', created_at: t0 }));
      await until(() => wake.calls.length === 1, 'first 1:1 DM message delivered');
      assert.equal(wake.calls[0].msg.audienceKind, 'direct');

      // Third member joins then leaves before the next turn arrives
      relay.addMeta(dmId, [human, donna, skippy], [], t0 + 1);
      relay.addMeta(dmId, [human, donna], [], t0 + 2);
      await sleep(50);

      relay.postChat(signWith(human, { kind: 9, tags: [['h', dmId]], content: 'after third member left', created_at: t0 + 3 }));
      await until(() => wake.calls.length === 2, 'subsequent DM message delivered');
      assert.equal(wake.calls[1].msg.audienceKind, 'group');
    });

    it('rejects forged/non-private DM metadata, enforces created_at monotonicity & issuer pinning, counts uppercase p tags, and drops non-participant senders', async () => {
      const donna = newKey();
      const skippy = newKey();
      const human = newKey();
      const outsider = newKey();
      const attacker = newKey();

      assert.equal(
        buzzConfigFromEnv({ BUZZ_RELAY_URL: 'wss://buzz.example.com', BUZZ_GROUPS: 'g1', BUZZ_RELAY_PUBKEY: ` ${donna.pk.toUpperCase()} ` }).relayPubkey,
        donna.pk,
      );
      assert.equal(
        buzzConfigFromEnv({ BUZZ_RELAY_URL: 'wss://buzz.example.com', BUZZ_GROUPS: 'g1', BUZZ_RELAY_PUBKEY: 'not-hex' }).relayPubkey,
        undefined,
      );

      const relay = await dmRelayHarness();
      const t0 = nowSec();
      const hiddenNoType = '66666666-6666-4666-8666-666666666666';
      const nonPrivateDm = '77777777-7777-4777-8777-777777777777';
      const groupDm = '88888888-8888-4888-8888-888888888888';

      // 1. hidden without t=dm AND t=dm with public (without private) must both be ignored
      relay.addRawMeta(
        signWith(relay.relayKey, {
          kind: BUZZ_GROUP_METADATA_KIND,
          created_at: t0,
          tags: [['d', hiddenNoType], ['hidden'], ['private'], ['p', human.pk], ['p', donna.pk]],
          content: '',
        }),
      );
      relay.addRawMeta(
        signWith(relay.relayKey, {
          kind: BUZZ_GROUP_METADATA_KIND,
          created_at: t0,
          tags: [['d', nonPrivateDm], ['t', 'dm'], ['public'], ['p', human.pk], ['p', donna.pk]],
          content: '',
        }),
      );

      // 2. Valid 3-party DM including an uppercase hex p tag must keep participants.size === 3 (mention-scoped!)
      relay.addRawMeta(
        signWith(relay.relayKey, {
          kind: BUZZ_GROUP_METADATA_KIND,
          created_at: t0,
          tags: [['d', groupDm], ['t', 'dm'], ['private'], ['p', human.pk], ['p', donna.pk], ['p', skippy.pk.toUpperCase()]],
          content: '',
        }),
      );

      const exchange = fakeExchange({ donna, skippy }, new Set([donna.pk, skippy.pk, human.pk, outsider.pk]));
      const wake = fakeWake();
      const head = createBuzzHead({
        relayUrl: relay.url,
        groups: [GROUP],
        relayPubkey: relay.relayKey.pk,
        exchange,
        wake,
        log: () => {},
      });
      cleanups.push(() => head.stop());
      await head.reconcile([{ agentId: 'donna', name: 'Donna', presence: 'available' }]);

      await until(
        () => [...relay.sockSubs.values()].some((subs) => subs.has('buzz-dm-msgs')),
        'donna subscribed only to valid private groupDm',
      );

      // Verify hidden-without-t=dm and non-private DMs do not wake Donna
      relay.postChat(signWith(human, { kind: 9, tags: [['h', hiddenNoType]], content: 'hidden channel' }));
      relay.postChat(signWith(human, { kind: 9, tags: [['h', nonPrivateDm]], content: 'public t=dm' }));
      // Unmentioned message in 3-party groupDm (uppercase 3rd p tag) must NOT wake without mention
      relay.postChat(signWith(human, { kind: 9, tags: [['h', groupDm]], content: 'unmentioned 3-party msg' }));
      await sleep(50);
      assert.equal(wake.calls.length, 0);

      // 3. Attacker forging 2-party kind:39000 (wrong issuer / relayPubkey) AND stale t0-10 kind:39000 cannot downgrade groupDm to 1:1
      relay.addRawMeta(
        signWith(attacker, {
          kind: BUZZ_GROUP_METADATA_KIND,
          created_at: t0 + 100,
          tags: [['d', groupDm], ['t', 'dm'], ['private'], ['p', human.pk], ['p', donna.pk]],
          content: '',
        }),
      );
      relay.addRawMeta(
        signWith(relay.relayKey, {
          kind: BUZZ_GROUP_METADATA_KIND,
          created_at: t0 - 10,
          tags: [['d', groupDm], ['t', 'dm'], ['private'], ['p', human.pk], ['p', donna.pk]],
          content: '',
        }),
      );
      // Attacker forging kind:44101 cannot DoS-evict groupDm either
      relay.emitRaw(
        signWith(attacker, {
          kind: BUZZ_MEMBER_REMOVED_KIND,
          created_at: t0 + 100,
          tags: [['h', groupDm], ['p', donna.pk]],
          content: '',
        }),
      );
      await sleep(30);
      relay.postChat(signWith(human, { kind: 9, tags: [['h', groupDm]], content: 'still mention-scoped' }));
      // Non-participant linked human (outsider) even with @donna must be dropped
      relay.postChat(signWith(outsider, { kind: 9, tags: [['h', groupDm]], content: '@donna outsider spoof' }));
      await sleep(50);
      assert.equal(wake.calls.length, 0);

      // Explicit @donna from actual participant (human) still works (forged 44101 did not evict subscription)
      relay.postChat(signWith(human, { kind: 9, tags: [['h', groupDm]], content: '@donna still here' }));
      await until(() => wake.calls.length === 1, 'real participant mention wakes donna');

      // 4. Legitimate newer archive tombstone at t0+5 cannot be resurrected by stale t0 event
      relay.addRawMeta(
        signWith(relay.relayKey, {
          kind: BUZZ_GROUP_METADATA_KIND,
          created_at: t0 + 5,
          tags: [['d', groupDm], ['t', 'dm'], ['private'], ['archived', 'true'], ['p', human.pk], ['p', donna.pk]],
          content: '',
        }),
      );
      await until(
        () => [...relay.sockSubs.values()].every((subs) => !subs.has('buzz-dm-msgs')),
        'unsubscribed after archive',
      );
      relay.addRawMeta(
        signWith(relay.relayKey, {
          kind: BUZZ_GROUP_METADATA_KIND,
          created_at: t0 + 5,
          tags: [['d', groupDm], ['t', 'dm'], ['private'], ['p', human.pk], ['p', donna.pk]],
          content: '',
        }),
      );
      await sleep(40);
      assert.equal([...relay.sockSubs.values()].every((subs) => !subs.has('buzz-dm-msgs')), true);
    });

    it('TSK-397 (#741) publishes typing (kind 20002), ⏳ Working…, live kind 40003 progress edits, and final ✓ Thought summary on DM reply without self-echo loop', async () => {
      const relay = await dmRelayHarness();
      const donna = newKey();
      const human = newKey();
      const dmId = '33333333-3333-4333-8333-333333333333';
      relay.addMeta(dmId, [human, donna]);
      const wake = fakeWake();
      (wake as any).deliver = async (agentId: string, msg: any, requester: any, state: any) => {
        wake.calls.push({ agentId, msg, requester, asleep: state.asleep });
        return { runId: 'run-status-1', woke: false };
      };
      const head = createBuzzHead({
        relayUrl: relay.url,
        groups: [GROUP],
        exchange: fakeExchange({ donna }, new Set([human.pk])),
        wake,
        backoff: { initialMs: 10, maxMs: 20 },
        log: () => {},
      });
      cleanups.push(() => head.stop());

      await head.reconcile([{ agentId: 'donna', name: 'Donna', presence: 'available' }]);
      await head.onAgentWorking('donna');
      await until(
        () => [...relay.sockSubs.values()].some((subs) => subs.has('buzz-dm-msgs')),
        'dm subscribed',
      );

      const prompt = signWith(human, { kind: 9, tags: [['h', dmId]], content: 'hello Donna' });
      relay.postChat(prompt);
      await until(() => wake.calls.length === 1, 'wake delivered');

      await until(
        () =>
          relay.published.some((e) => e.kind === BUZZ_TYPING_KIND && e.pubkey === donna.pk) &&
          relay.published.some((e) => e.kind === 9 && e.pubkey === donna.pk && e.content === '⏳ Working…'),
        'typing 20002 and Working status card published',
      );
      const workingCard = relay.published.find((e) => e.kind === 9 && e.pubkey === donna.pk && e.content === '⏳ Working…')!;
      // 1:1 top-level DM status card is inline (no e tags), tagged system-notice status
      assert.ok(!workingCard.tags.some((t) => t[0] === 'e'));
      assert.ok(workingCard.tags.some((t) => t[0] === 'a2a' && t[2] === 'system-notice' && t[3] === '0' && t[4] === 'status'));

      // Own status card echoed back over the relay must NOT wake donna or finalize the turn prematurely
      relay.postChat(workingCard);
      await sleep(30);
      assert.equal(wake.calls.length, 1);
      assert.equal(relay.published.some((e) => e.kind === BUZZ_MESSAGE_EDIT_KIND && e.content.startsWith('✓')), false);

      // Stream model & tool activity; ignore background trigger and messaging route
      await head.onAgentActivity?.('donna', { runId: 'run-status-1', trigger: 'smoke', route: 'models', model: 'grok-fast', kind: 'call.end', durationMs: 999 });
      await head.onAgentActivity?.('donna', { runId: 'run-status-1', trigger: 'conversation', route: 'models', model: 'claude-sonnet', kind: 'call.start' });
      await head.onAgentActivity?.('donna', { runId: 'run-status-1', trigger: 'conversation', route: 'models', model: 'claude-sonnet', kind: 'call.end', durationMs: 1400, inputTokens: 1200, outputTokens: 180 });
      await head.onAgentActivity?.('donna', { runId: 'run-status-1', trigger: 'conversation', route: 'google', kind: 'call.start' });
      await head.onAgentActivity?.('donna', { runId: 'run-status-1', trigger: 'conversation', route: 'google', kind: 'call.end', durationMs: 300 });
      await head.onAgentActivity?.('donna', { runId: 'run-status-1', trigger: 'conversation', route: 'buzz', kind: 'call.end', durationMs: 150 });

      await until(
        () => relay.published.some((e) => e.kind === BUZZ_MESSAGE_EDIT_KIND && e.content.includes('🧠 claude-sonnet ✓') && e.content.includes('🔧 google ✓')),
        'kind 40003 progress edit',
      );
      assert.equal(
        relay.published.some((e) => e.kind === BUZZ_MESSAGE_EDIT_KIND && e.content.includes('grok-fast')),
        false,
        'background smoke trigger ignored',
      );
      assert.equal(
        relay.published.some((e) => e.kind === BUZZ_MESSAGE_EDIT_KIND && e.content.includes('buzz')),
        false,
        'messaging route buzz ignored in progress lines',
      );

      // Agent publishes real reply kind:9 in DM -> finalizes status card via kind:40003
      const realReply = signWith(donna, { kind: 9, tags: [['h', dmId]], content: 'Here is your answer!' });
      relay.postChat(realReply);
      await until(
        () =>
          relay.published.some(
            (e) =>
              e.kind === BUZZ_MESSAGE_EDIT_KIND &&
              e.tags.some((t) => t[0] === 'e' && t[1] === workingCard.id) &&
              e.content === '✓ Thought for 1.4s, called 1 tool, spent 1,200 input tokens and 180 output tokens',
          ),
        'finalized kind 40003 summary',
      );
    });
  });

  describe('TSK-397 (#741): Discord-parity status indicators on Buzz groups', () => {
    it('posts cold-wake Standby status, updates at warn/fail timers, and edits standby with WakeRefusedError on 402', async () => {
      const relay = await mockRelay();
      cleanups.push(() => relay.close());
      const skippy = newKey();
      const human = newKey();
      const wake = fakeWake();
      const head = createBuzzHead({
        relayUrl: relay.url,
        groups: [GROUP],
        exchange: fakeExchange({ skippy }, new Set([human.pk])),
        wake,
        typingIntervalMs: 40,
        standbyWarnMs: 50,
        standbyFailMs: 250,
        backoff: { initialMs: 10, maxMs: 20 },
        log: () => {},
      });
      cleanups.push(() => head.stop());

      await head.reconcile([{ agentId: 'skippy', name: 'Skippy', presence: 'offline' }]);
      await until(() => relay.reqs.length >= 1, 'subscribed to #general');

      // Group message mentioning @skippy while offline triggers threaded Standby card
      const q = signWith(human, { kind: 9, tags: [['h', GROUP], ['p', skippy.pk]], content: '@skippy wake up' });
      relay.push(q);
      await until(
        () => relay.published.some((e) => e.kind === 9 && e.pubkey === skippy.pk && e.content.includes('Standby while I get Skippy')),
        'standby card posted in group thread',
      );
      const standbyCard = relay.published.find((e) => e.kind === 9 && e.pubkey === skippy.pk && e.content.includes('Standby'))!;
      assert.ok(standbyCard.tags.some((t) => t[0] === 'e' && t[1] === q.id));
      await until(
        () => relay.published.some((e) => e.kind === BUZZ_MESSAGE_EDIT_KIND && e.content.includes('taking longer than expected')),
        'warn timer edit',
      );

      // Now test 402 WakeRefusedError editing status card cleanly
      wake.fail = new WakeRefusedError('perDay', 'wake');
      const q2 = signWith(human, { kind: 9, tags: [['h', GROUP], ['p', skippy.pk]], content: '@skippy budget check' });
      relay.push(q2);
      await until(
        () =>
          relay.published.some(
            (e) => e.kind === BUZZ_MESSAGE_EDIT_KIND && e.content.includes('over its daily budget (perDay)'),
          ),
        '402 budget refusal edit',
      );
    });

    it('isolates 403 unauthorized callers without clobbering live turns, leaks no timers on 503, clears standby on activity, and finalizes on onAgentIdle with monotonic 40003 created_at', async () => {
      const relay = await mockRelay();
      cleanups.push(() => relay.close());
      const skippy = newKey();
      const owner = newKey();
      const intruder = newKey();
      let deliverImpl: (agentId: string, msg: any, req: any, st: any) => Promise<any> = async () => ({
        runId: 'run-owner-1',
        woke: true,
      });
      const wake: WakePath = {
        wake: async (id, m, r) => deliverImpl(id, m, r, { asleep: true }),
        handoff: async (id, m, r) => deliverImpl(id, m, r, { asleep: false }),
        deliver: async (id, m, r, st) => deliverImpl(id, m, r, st),
      };
      const head = createBuzzHead({
        relayUrl: relay.url,
        groups: [GROUP],
        exchange: fakeExchange({ skippy }, new Set([owner.pk, intruder.pk])),
        wake,
        typingIntervalMs: 40,
        standbyWarnMs: 80,
        standbyFailMs: 160,
        backoff: { initialMs: 10, maxMs: 20 },
        log: () => {},
      });
      cleanups.push(() => head.stop());

      await head.reconcile([{ agentId: 'skippy', name: 'Skippy', presence: 'offline' }]);
      await until(() => relay.reqs.length >= 1, 'subscribed');

      // 1. Generic 503 failure before cold wake starts zero standby cards or typing pulses
      deliverImpl = async () => {
        throw new Error('factory answered 503');
      };
      relay.push(signWith(owner, { kind: 9, tags: [['h', GROUP], ['p', skippy.pk]], content: '@skippy fail 503' }));
      await sleep(60);
      assert.equal(relay.published.some((e) => e.kind === BUZZ_TYPING_KIND), false);
      assert.equal(relay.published.some((e) => e.kind === 9 && e.pubkey === skippy.pk), false);

      // 2. Authorized owner wakes Skippy; cold-wake Standby card is posted
      deliverImpl = async (_id, _m, r) => {
        if (r?.id === intruder.pk) throw new UnauthorizedCallerError('not allowed');
        return { runId: 'run-owner-1', woke: false };
      };
      const qOwner = signWith(owner, { kind: 9, tags: [['h', GROUP], ['p', skippy.pk]], content: '@skippy check status' });
      relay.push(qOwner);
      await until(
        () => relay.published.some((e) => e.kind === 9 && e.pubkey === skippy.pk && e.content.includes('Standby')),
        'owner standby card posted',
      );
      const ownerCard = relay.published.find((e) => e.kind === 9 && e.pubkey === skippy.pk && e.content.includes('Standby'))!;

      // 3. Unauthorized intruder spams twice within 15s: gets at most 1 standalone refusal, never edits/cancels ownerCard
      relay.push(signWith(intruder, { kind: 9, tags: [['h', GROUP], ['p', skippy.pk]], content: '@skippy hijack 1' }));
      relay.push(signWith(intruder, { kind: 9, tags: [['h', GROUP], ['p', skippy.pk]], content: '@skippy hijack 2' }));
      await until(
        () => relay.published.some((e) => e.kind === 9 && e.content.includes('not authorized')),
        'intruder standalone refusal posted',
      );
      await sleep(30);
      assert.equal(relay.published.filter((e) => e.kind === 9 && e.content.includes('not authorized')).length, 1);
      assert.equal(
        relay.published.some((e) => e.kind === BUZZ_MESSAGE_EDIT_KIND && e.tags.some((t) => t[0] === 'e' && t[1] === ownerCard.id) && e.content.includes('not authorized')),
        false,
        'intruder 403 must never overwrite owner status card',
      );

      // 4. Activity arrives for run-owner-1 -> clears standby timers so 80ms/160ms warn/fail never overwrite Working card
      await head.onAgentWorking('skippy');
      await head.onAgentActivity?.('skippy', { runId: 'run-owner-1', trigger: 'conversation', route: 'models', model: 'claude-sonnet', kind: 'call.start' });
      await head.onAgentActivity?.('skippy', { runId: 'run-owner-1', trigger: 'conversation', route: 'models', model: 'claude-sonnet', kind: 'call.end', durationMs: 800, inputTokens: 500, outputTokens: 90 });
      await until(
        () => relay.published.some((e) => e.kind === BUZZ_MESSAGE_EDIT_KIND && e.content.includes('🧠 claude-sonnet ✓')),
        'progress edit on ownerCard',
      );
      await sleep(190);
      assert.equal(
        relay.published.some((e) => e.kind === BUZZ_MESSAGE_EDIT_KIND && e.content.includes('Failed to wake')),
        false,
        'cleared standby failTimer must not fire after activity began',
      );

      // 5. Silent completion via onAgentIdle finalizes ownerCard cleanly with strictly monotonic created_at
      await head.onAgentIdle('skippy');
      await until(
        () => relay.published.some((e) => e.kind === BUZZ_MESSAGE_EDIT_KIND && e.content.startsWith('✓ Thought for 0.8s')),
        'onAgentIdle finalized status card',
      );
      const editsForOwner = relay.published.filter(
        (e) => e.kind === BUZZ_MESSAGE_EDIT_KIND && e.tags.some((t) => t[0] === 'e' && t[1] === ownerCard.id),
      );
      assert.ok(editsForOwner.length >= 2);
      for (let i = 1; i < editsForOwner.length; i += 1) {
        assert.ok(editsForOwner[i].created_at > editsForOwner[i - 1].created_at, 'monotonic kind 40003 created_at');
      }
    });

    it('#786 AC2/AC6: sends fresh room and DM participant pubkeys and complete flag per turn as membership changes', async () => {
      const r = await rig();
      const issuer = newKey();
      const alice = r.user;
      const bob = newKey();
      const carol = newKey();
      r.linked.add(bob.pk);
      await ready(r);

      // Turn 1 before kind:39002 roster arrives -> incomplete (only sender included), fails closed.
      r.relay.push(chat(alice, [r.echo], 'before roster'));
      await until(() => r.wake.calls.length === 1, 'turn 1');
      assert.equal(r.wake.calls[0].msg.audienceComplete, false);
      assert.deepEqual(r.wake.calls[0].msg.audienceParticipants, [alice.pk]);

      // Relay sends kind:39002 current room membership: alice + echo + bob (private group).
      const t1 = nowSec();
      const meta1 = signWith(issuer, {
        kind: 39002,
        created_at: t1,
        tags: [['d', GROUP], ['p', alice.pk], ['p', r.echo.pk], ['p', bob.pk]],
      });
      r.relay.push(meta1);
      await sleep(20);
      r.relay.push(chat(alice, [r.echo], 'with complete roster'));
      await until(() => r.wake.calls.length === 2, 'turn 2');
      assert.equal(r.wake.calls[1].msg.audienceComplete, true);
      assert.deepEqual(
        [...(r.wake.calls[1].msg.audienceParticipants as string[])].sort(),
        [alice.pk, bob.pk].sort(),
        'excludes self agent pubkey while listing all human/other room members',
      );

      // Carol joins between turns (live kind:44100 or updated kind:39002) -> turn 3 reflects Carol immediately!
      const joinEv = signWith(issuer, {
        kind: BUZZ_MEMBER_ADDED_KIND,
        created_at: t1 + 1,
        tags: [['h', GROUP], ['p', carol.pk]],
      });
      r.relay.push(joinEv);
      await sleep(20);
      r.relay.push(chat(alice, [r.echo], 'after carol joined'));
      await until(() => r.wake.calls.length === 3, 'turn 3');
      assert.equal(r.wake.calls[2].msg.audienceComplete, true);
      assert.deepEqual(
        [...(r.wake.calls[2].msg.audienceParticipants as string[])].sort(),
        [alice.pk, bob.pk, carol.pk].sort(),
      );

      // Open/public room metadata (`['public']`) -> audienceComplete fails closed to false.
      r.relay.push(signWith(issuer, { kind: BUZZ_GROUP_METADATA_KIND, created_at: t1 + 2, tags: [['d', GROUP], ['public']] }));
      await sleep(20);
      r.relay.push(chat(alice, [r.echo], 'public open room'));
      await until(() => r.wake.calls.length === 4, 'turn 4');
      assert.equal(r.wake.calls[3].msg.audienceComplete, false);
    });
  });
});
