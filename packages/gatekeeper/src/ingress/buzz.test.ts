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
  BUZZ_PRESENCE_KIND,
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
import { WakeRefusedError } from './wake.js';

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
    r.relay.push(chat(r.user, [])); // addressed to no one
    r.relay.push(chat(r.user, [r.stranger])); // addressed to someone who is not a hosted agent
    r.relay.push(signWith(r.user, { kind: 9, tags: [['h', 'other-room'], ['p', r.echo.pk]], content: 'x' })); // room not allowlisted
    r.relay.push(signWith(r.user, { kind: 1, tags: [['h', GROUP], ['p', r.echo.pk]], content: 'x' })); // not a group message
    await sleep(100);
    assert.equal(r.wake.calls.length, 0);
    assert.deepEqual(r.exchange.linkLookups, []);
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
      for (const e of r.relay.published) {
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
      assert.equal(r.relay.published.length, 1);
      assert.equal(r.relay.published[0].pubkey, r.echo.pk);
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
});
