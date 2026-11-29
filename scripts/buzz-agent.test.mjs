import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import {
  buildNip98Header,
  claimInvite,
  decodeKey,
  generateIdentity,
  joinGroup,
  listenGroup,
  normalizePubkey,
  publishGroupMessage,
  publishProfile,
  signEvent,
  verifyNostrEvent,
} from './buzz-agent.mjs';

const execFileAsync = promisify(execFile);
const CLI_PATH = fileURLToPath(new URL('./buzz-agent.mjs', import.meta.url));

async function startMockNip42Relay() {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => wss.on('listening', resolve));
  const { port } = wss.address();
  const wsUrl = `ws://127.0.0.1:${port}/`;
  const challenge = 'mock-nip42-challenge';
  const received = [];
  const authed = new Set();
  const subscribers = new Map();

  wss.on('connection', (sock) => {
    const sockAuthed = new Set();
    sock.on('close', () => subscribers.delete(sock));
    sock.send(JSON.stringify(['AUTH', challenge]));

    sock.on('message', (buf) => {
      const frame = JSON.parse(buf.toString('utf8'));
      if (frame[0] === 'AUTH') {
        const ev = frame[1];
        const ok =
          ev?.kind === 22242 &&
          verifyNostrEvent(ev) &&
          ev.tags.some((t) => t[0] === 'challenge' && t[1] === challenge) &&
          ev.tags.some((t) => t[0] === 'relay' && t[1] === wsUrl);
        if (ok) {
          sockAuthed.add(ev.pubkey);
          authed.add(ev.pubkey);
        }
        sock.send(JSON.stringify(['OK', ev?.id ?? '', ok, ok ? '' : 'invalid auth']));
        return;
      }

      if (frame[0] === 'REQ') {
        const id = frame[1];
        if (sockAuthed.size === 0) {
          sock.send(JSON.stringify(['CLOSED', id, 'auth-required: authenticate first']));
          return;
        }
        subscribers.set(sock, id);
        sock.send(JSON.stringify(['EOSE', id]));
        return;
      }

      if (frame[0] === 'EVENT') {
        const ev = frame[1];
        if (!sockAuthed.has(ev?.pubkey)) {
          sock.send(JSON.stringify(['OK', ev?.id ?? '', false, 'auth-required: authenticate first']));
          return;
        }
        if (!verifyNostrEvent(ev)) {
          sock.send(JSON.stringify(['OK', ev?.id ?? '', false, 'invalid: signature']));
          return;
        }
        received.push(ev);
        sock.send(JSON.stringify(['OK', ev.id, true, '']));
        if (ev.kind === 9) {
          for (const [peer, peerSubId] of subscribers) {
            if (peer.readyState === 1) {
              peer.send(JSON.stringify(['EVENT', peerSubId, ev]));
            }
          }
        }
      }
    });
  });

  return {
    wsUrl,
    received,
    authed,
    subscribers,
    pushToSubscribers(subName, ev) {
      for (const [s, peerSubId] of subscribers) {
        if (s.readyState === 1) s.send(JSON.stringify(['EVENT', subName ?? peerSubId, ev]));
      }
    },
    forceCloseSubscribers() {
      for (const s of [...subscribers.keys()]) {
        s.close();
      }
    },
    close: () =>
      new Promise((resolve) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => resolve());
      }),
  };
}

describe('buzz-agent CLI & helpers (#710)', { concurrency: false }, () => {
  const cleanups = [];
  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()();
    }
  });

  it('generateIdentity and decodeKey support nsec1 and 64-hex identically', () => {
    const id = generateIdentity();
    assert.match(id.pubkey, /^[0-9a-f]{64}$/);
    assert.match(id.npub, /^npub1[02-9ac-hj-np-z]+$/);
    assert.match(id.nsec, /^nsec1[02-9ac-hj-np-z]+$/);
    assert.match(id.secretHex, /^[0-9a-f]{64}$/);

    const fromNsec = decodeKey(id.nsec);
    const fromHex = decodeKey(id.secretHex.toUpperCase());
    assert.equal(fromNsec.pubkey, id.pubkey);
    assert.equal(fromNsec.npub, id.npub);
    assert.equal(fromHex.pubkey, id.pubkey);
    assert.equal(fromHex.npub, id.npub);
    assert.equal(normalizePubkey(id.npub), id.pubkey);
    assert.equal(normalizePubkey(id.pubkey.toUpperCase()), id.pubkey);

    assert.throws(() => decodeKey('not-a-key'));
    assert.throws(() => decodeKey(''));
  });

  it('signEvent produces BIP-340 verifiable events and rejects tampering', () => {
    const id = generateIdentity();
    const ev = signEvent(
      {
        kind: 9,
        created_at: 1700000000,
        tags: [['h', 'room-ops'], ['a2a', 'v1', 'agent', '0']],
        content: 'hello world',
      },
      id.nsec,
    );
    assert.equal(ev.pubkey, id.pubkey);
    assert.equal(verifyNostrEvent(ev), true);

    assert.equal(verifyNostrEvent({ ...ev, content: 'tampered' }), false);
    assert.equal(verifyNostrEvent({ ...ev, sig: '0'.repeat(128) }), false);
  });

  it('claimInvite sends a valid NIP-98 kind:27235 POST /api/invites/claim request', async () => {
    const id = generateIdentity();
    const requests = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ admitted: true, pubkey: id.pubkey }));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
    const { port } = server.address();

    const header = buildNip98Header({
      url: `http://127.0.0.1:${port}/api/invites/claim`,
      method: 'POST',
      body: '{"code":"INV-1"}',
      secretKey: id.nsec,
    });
    assert.match(header, /^Nostr [A-Za-z0-9+/=]+$/);

    const res = await claimInvite({
      relayHttpUrl: `http://127.0.0.1:${port}`,
      code: 'INV-123',
      secretKey: id.nsec,
    });
    assert.equal(res.ok, true);
    assert.equal(res.pubkey, id.pubkey);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].url, '/api/invites/claim');
    assert.deepEqual(JSON.parse(requests[0].body), { code: 'INV-123' });

    const authEv = JSON.parse(Buffer.from(requests[0].auth.slice('Nostr '.length), 'base64').toString('utf8'));
    assert.equal(authEv.kind, 27235);
    assert.equal(verifyNostrEvent(authEv), true);
    assert.equal(authEv.pubkey, id.pubkey);
    const payloadTag = authEv.tags.find((t) => t[0] === 'payload')?.[1];
    assert.equal(payloadTag, bytesToHex(sha256(new TextEncoder().encode(requests[0].body))));
  });

  it('joinGroup, publishGroupMessage, and listenGroup (--once) work over NIP-42 against a mock relay', async () => {
    const relay = await startMockNip42Relay();
    cleanups.push(() => relay.close());

    const agent = generateIdentity();
    const peer = generateIdentity();

    const joined = await joinGroup({
      relayWsUrl: relay.wsUrl,
      groupId: 'room-ops',
      secretKey: agent.nsec,
    });
    assert.equal(joined.ok, true);
    assert.equal(relay.authed.has(agent.pubkey), true);
    const joinEv = relay.received.find((e) => e.kind === 9021);
    assert.ok(joinEv);
    assert.deepEqual(joinEv.tags, [['h', 'room-ops']]);

    const rootId = 'a'.repeat(64);
    const replyTo = 'b'.repeat(64);
    const published = await publishGroupMessage({
      relayWsUrl: relay.wsUrl,
      groupId: 'room-ops',
      content: 'pinging peer',
      secretKey: agent.nsec,
      threadId: rootId,
      replyTo,
      mentions: [peer.npub, peer.pubkey],
      hop: 2,
    });
    assert.equal(published.ok, true);
    assert.deepEqual(published.event.tags, [
      ['h', 'room-ops'],
      ['e', rootId, '', 'root'],
      ['e', replyTo, '', 'reply'],
      ['p', peer.pubkey],
      ['a2a', 'v1', 'agent', '2'],
    ]);

    const ac = new AbortController();
    const received = [];
    const listening = listenGroup({
      relayWsUrl: relay.wsUrl,
      groupId: 'room-ops',
      secretKey: peer.nsec,
      once: true,
      signal: ac.signal,
      onEvent: (ev) => received.push(ev),
    });

    // Wait until peer has authed and subscribed, then publish a message
    while (!relay.authed.has(peer.pubkey) || relay.subscribers.size < 1) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // Tampered event should be ignored by listenGroup; valid event resolves --once
    const bad = signEvent({ kind: 9, tags: [['h', 'room-ops']], content: 'bad' }, agent.nsec);
    relay.pushToSubscribers('ignored', { ...bad, content: 'forged' });
    await publishGroupMessage({
      relayWsUrl: relay.wsUrl,
      groupId: 'room-ops',
      content: 'hello peer',
      secretKey: agent.nsec,
      mentions: [peer.npub],
      hop: 1,
    });

    const list = await listening;
    assert.equal(list.length, 1);
    assert.equal(received.length, 1);
    assert.equal(received[0].content, 'hello peer');
    assert.equal(verifyNostrEvent(received[0]), true);
  });

  it('CLI supports keygen, claim-invite, join, say, and listen --once', async () => {
    const relay = await startMockNip42Relay();
    cleanups.push(() => relay.close());

    const keygen = await execFileAsync(process.execPath, [CLI_PATH, 'keygen']);
    const pubJson = JSON.parse(keygen.stdout.trim());
    assert.match(pubJson.pubkey, /^[0-9a-f]{64}$/);
    assert.match(pubJson.npub, /^npub1/);
    const nsecLine = keygen.stderr.trim().split('\n').find((l) => l.startsWith('BUZZ_AGENT_NSEC='));
    assert.ok(nsecLine);
    const nsec = nsecLine.slice('BUZZ_AGENT_NSEC='.length);

    const env = { ...process.env, BUZZ_AGENT_NSEC: nsec };
    const joinRes = await execFileAsync(process.execPath, [CLI_PATH, 'join', relay.wsUrl, 'room-cli'], { env });
    assert.equal(JSON.parse(joinRes.stdout).ok, true);

    const peer = generateIdentity();
    const listenChild = execFileAsync(
      process.execPath,
      [CLI_PATH, 'listen', relay.wsUrl, 'room-cli', '--once'],
      { env: { ...process.env, BUZZ_AGENT_NSEC: peer.nsec } },
    );

    while (!relay.authed.has(peer.pubkey) || relay.subscribers.size < 1) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const sayRes = await execFileAsync(
      process.execPath,
      [CLI_PATH, 'say', relay.wsUrl, 'room-cli', 'hello from cli', '--mention', peer.npub, '--hop', '1'],
      { env },
    );
    assert.equal(JSON.parse(sayRes.stdout).ok, true);

    const listened = await listenChild;
    const ev = JSON.parse(listened.stdout.trim());
    assert.equal(ev.content, 'hello from cli');
    assert.equal(ev.pubkey, pubJson.pubkey);
  });

  it('CLI supports claim-invite, keygen --out (0600, no stderr leak), and flag validation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'buzz-cli-test-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const outFile = join(dir, 'agent.env');

    const keygenOut = await execFileAsync(process.execPath, [CLI_PATH, 'keygen', '--out', outFile]);
    const pub = JSON.parse(keygenOut.stdout.trim());
    assert.match(pub.pubkey, /^[0-9a-f]{64}$/);
    assert.equal(keygenOut.stderr.trim(), '', 'keygen --out must not print nsec to stderr');
    const st = await stat(outFile);
    assert.equal(st.mode & 0o777, 0o600, 'keygen --out file must have 0600 permissions');
    const envContent = await readFile(outFile, 'utf8');
    const nsecMatch = envContent.match(/^BUZZ_AGENT_NSEC=(nsec1[02-9ac-hj-np-z]+)\n$/);
    assert.ok(nsecMatch);
    const nsec = nsecMatch[1];

    const requests = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
    const { port } = server.address();

    const claimRes = await execFileAsync(
      process.execPath,
      [CLI_PATH, 'claim-invite', `http://127.0.0.1:${port}`, 'INV-CLI-1'],
      { env: { ...process.env, BUZZ_AGENT_NSEC: nsec } },
    );
    assert.equal(JSON.parse(claimRes.stdout).ok, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/api/invites/claim');
    assert.deepEqual(JSON.parse(requests[0].body), { code: 'INV-CLI-1' });

    await assert.rejects(
      execFileAsync(process.execPath, [CLI_PATH, 'keygen', '--out']),
      (err) => err.code === 1 && !/nsec1/i.test(`${err.stdout}${err.stderr}`),
    );
    await assert.rejects(
      execFileAsync(process.execPath, [CLI_PATH, 'listen', 'ws://127.0.0.1:1', 'room-cli', '--since', 'abc'], {
        env: { ...process.env, BUZZ_AGENT_NSEC: nsec },
      }),
      (err) => err.code === 1 && /since must be a non-negative integer/.test(err.stderr),
    );
  });

  it('listenGroup handles pre-aborted AbortSignal and rejects on premature relay close with --once', async () => {
    const id = generateIdentity();
    const ac = new AbortController();
    ac.abort();
    const aborted = await listenGroup({
      relayWsUrl: 'ws://127.0.0.1:1',
      groupId: 'room-abort',
      secretKey: id.nsec,
      signal: ac.signal,
    });
    assert.deepEqual(aborted, []);

    const relay = await startMockNip42Relay();
    cleanups.push(() => relay.close());
    const listenPromise = listenGroup({
      relayWsUrl: relay.wsUrl,
      groupId: 'room-close',
      secretKey: id.nsec,
      once: true,
    });
    while (!relay.authed.has(id.pubkey) || relay.subscribers.size < 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    relay.forceCloseSubscribers();
    await assert.rejects(listenPromise, /relay closed connection before delivering events/);
  });

  it('publishProfile and CLI set-profile publish verified kind:0 profile metadata and validate inputs', async () => {
    const relay = await startMockNip42Relay();
    cleanups.push(() => relay.close());
    const id = generateIdentity();

    await assert.rejects(
      publishProfile({ relayWsUrl: relay.wsUrl, name: '   ', secretKey: id.nsec }),
      /profile name is required/,
    );

    const direct = await publishProfile({
      relayWsUrl: relay.wsUrl,
      name: 'agy-peer',
      displayName: '   ',
      secretKey: id.nsec,
    });
    assert.equal(direct.ok, true);
    assert.equal(direct.display_name, 'agy-peer');

    const cliRes = await execFileAsync(
      process.execPath,
      [
        CLI_PATH,
        'set-profile',
        relay.wsUrl,
        'agy-peer',
        '--display-name',
        'AGY Peer',
        '--about',
        'Factory external peer agent',
      ],
      { env: { ...process.env, BUZZ_AGENT_NSEC: id.nsec } },
    );
    const parsedOut = JSON.parse(cliRes.stdout);
    assert.equal(parsedOut.ok, true);
    assert.equal(parsedOut.display_name, 'AGY Peer');

    const profileEvents = relay.received.filter((e) => e.kind === 0);
    assert.equal(profileEvents.length, 2);
    assert.equal(verifyNostrEvent(profileEvents[1]), true);
    assert.deepEqual(profileEvents[1].tags, []);
    assert.deepEqual(JSON.parse(profileEvents[1].content), {
      name: 'agy-peer',
      display_name: 'AGY Peer',
      about: 'Factory external peer agent',
    });

    await assert.rejects(
      execFileAsync(process.execPath, [CLI_PATH, 'set-profile', relay.wsUrl, 'agy-peer', '--display-name', ''], {
        env: { ...process.env, BUZZ_AGENT_NSEC: id.nsec },
      }),
      (err) => err.code === 1 && /missing value for --display-name/.test(err.stderr),
    );
  });
});
