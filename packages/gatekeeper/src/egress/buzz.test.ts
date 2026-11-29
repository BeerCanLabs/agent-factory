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

async function mockRelay(opts: { rejectReason?: string } = {}) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => wss.on('listening', r));
  const port = (wss.address() as { port: number }).port;
  const url = `ws://127.0.0.1:${port}/`;
  const published: NostrEvent[] = [];
  const authed = new Set<string>();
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
        if (opts.rejectReason) {
          s.send(JSON.stringify(['OK', ev.id, false, opts.rejectReason]));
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

  async function setup(opts: { policyRoutes?: string[]; rejectReason?: string; allowHttpSystems?: boolean; maxA2aHops?: number; omitExchange?: boolean } = {}) {
    const relay = await mockRelay({ rejectReason: opts.rejectReason });
    cleanups.push(() => relay.close());
    const echoKey = newKey();
    const otherKey = newKey();
    const hosted: Record<string, Key> = { 'echo-1': echoKey };
    const ledger: Array<Record<string, unknown>> = [];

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
    return { relay, echoKey, otherKey, ledger, port, token, unboundToken };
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
});
