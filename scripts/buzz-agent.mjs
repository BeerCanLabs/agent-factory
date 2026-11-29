#!/usr/bin/env node
/**
 * Provider-neutral Buzz (NIP-29 / NIP-42 / NIP-98) CLI & ESM helpers for self-held external agents (#710, TSK-390).
 *
 * Any tool-capable assistant can use this script (or import its helpers) to generate a Nostr keypair,
 * claim a closed-relay invite via NIP-98, join a NIP-29 group, post A2A-tagged messages, and stream
 * signature-verified group messages. Zero vendor-specific code paths; private keys stay with the caller.
 */

import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { bech32 } from '@scure/base';
import { WebSocket } from 'ws';

const HEX64 = /^[0-9a-f]{64}$/;
const HEX64_ANYCASE = /^[0-9a-f]{64}$/i;
const HEX128 = /^[0-9a-f]{128}$/;
const GROUP_ID = /^[\w.'-]{1,128}$/;
const DEFAULT_TIMEOUT_MS = 10_000;
const AUTH_GRACE_MS = 150;
const MAX_SEEN = 5000;

/** Computes the canonical NIP-01 event id (sha256 of serialized `[0, pubkey, created_at, kind, tags, content]`). */
export function nostrEventId(event) {
  const payload = JSON.stringify([0, event.pubkey, event.created_at, event.kind, event.tags, event.content]);
  return bytesToHex(sha256(new TextEncoder().encode(payload)));
}

/** Encodes a 32-byte key as NIP-19 `npub1...` or `nsec1...`. */
export function encodeKey(hrp, bytes) {
  if (hrp !== 'npub' && hrp !== 'nsec') throw new Error(`unsupported hrp: ${hrp}`);
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) throw new Error('key must be 32 bytes');
  return bech32.encode(hrp, bech32.toWords(bytes), 1000);
}

/** Generates a fresh secp256k1 BIP-340 Nostr keypair without writing anything to disk. */
export function generateIdentity() {
  const secretKey = schnorr.utils.randomSecretKey();
  const pubBytes = schnorr.getPublicKey(secretKey);
  return {
    pubkey: bytesToHex(pubBytes),
    npub: encodeKey('npub', pubBytes),
    nsec: encodeKey('nsec', secretKey),
    secretHex: bytesToHex(secretKey),
  };
}

/** Decodes an `nsec1...` or 64-char hex secret key into `{ secretKey, pubkey, npub }`. */
export function decodeKey(input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new Error('secret key is required (set BUZZ_AGENT_NSEC to an nsec1... or 64-hex key)');
  }
  const s = input.trim();
  let secretKey;
  if (HEX64_ANYCASE.test(s)) {
    secretKey = hexToBytes(s.toLowerCase());
  } else if (/^nsec1/i.test(s)) {
    if (s !== s.toLowerCase() && s !== s.toUpperCase()) {
      throw new Error('mixed-case bech32 nsec is invalid');
    }
    const decoded = bech32.decodeUnsafe(s.toLowerCase(), 1000);
    if (!decoded || decoded.prefix !== 'nsec') {
      throw new Error('invalid nsec key');
    }
    const raw = Uint8Array.from(bech32.fromWords(decoded.words));
    if (raw.length !== 32) {
      throw new Error('decoded nsec must be 32 bytes');
    }
    secretKey = raw;
  } else {
    throw new Error('secret key must be nsec1... or 64 hex characters');
  }
  const pubBytes = schnorr.getPublicKey(secretKey);
  return {
    secretKey,
    pubkey: bytesToHex(pubBytes),
    npub: encodeKey('npub', pubBytes),
  };
}

/** Normalizes an `npub1...` or 64-char hex public key to lowercase 64-char hex. */
export function normalizePubkey(input) {
  if (typeof input !== 'string') throw new Error('pubkey must be a string');
  const s = input.trim();
  if (HEX64_ANYCASE.test(s)) return s.toLowerCase();
  if (/^npub1/i.test(s)) {
    if (s !== s.toLowerCase() && s !== s.toUpperCase()) {
      throw new Error('mixed-case bech32 npub is invalid');
    }
    const decoded = bech32.decodeUnsafe(s.toLowerCase(), 1000);
    if (!decoded || decoded.prefix !== 'npub') {
      throw new Error(`invalid npub: ${input}`);
    }
    const bytes = bech32.fromWords(decoded.words);
    if (bytes.length !== 32) throw new Error('decoded npub must be 32 bytes');
    return Buffer.from(bytes).toString('hex');
  }
  throw new Error(`invalid pubkey (expected npub1... or 64-hex): ${input}`);
}

/** Signs a NIP-01 event template using BIP-340 Schnorr. Accepts raw `Uint8Array` or `nsec`/hex string. */
export function signEvent(template, keyOrSecret) {
  const { secretKey, pubkey } =
    keyOrSecret instanceof Uint8Array
      ? { secretKey: keyOrSecret, pubkey: bytesToHex(schnorr.getPublicKey(keyOrSecret)) }
      : decodeKey(keyOrSecret);

  const kind = template.kind;
  const created_at = template.created_at ?? Math.floor(Date.now() / 1000);
  const tags = template.tags ?? [];
  const content = template.content ?? '';

  if (!Number.isInteger(kind) || !Number.isInteger(created_at) || !Array.isArray(tags) || typeof content !== 'string') {
    throw new Error('invalid Nostr event template');
  }
  const base = { pubkey, created_at, kind, tags, content };
  const id = nostrEventId(base);
  const sig = bytesToHex(schnorr.sign(hexToBytes(id), secretKey));
  return { id, pubkey, sig, kind, created_at, tags, content };
}

/** Verifies NIP-01 id hash and BIP-340 Schnorr signature. Never throws. */
export function verifyNostrEvent(ev) {
  try {
    if (!ev || typeof ev !== 'object') return false;
    if (typeof ev.id !== 'string' || !HEX64.test(ev.id)) return false;
    if (typeof ev.pubkey !== 'string' || !HEX64.test(ev.pubkey)) return false;
    if (typeof ev.sig !== 'string' || !HEX128.test(ev.sig)) return false;
    if (!Number.isSafeInteger(ev.kind) || !Number.isSafeInteger(ev.created_at) || typeof ev.content !== 'string') {
      return false;
    }
    if (!Array.isArray(ev.tags) || !ev.tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === 'string'))) {
      return false;
    }
    if (nostrEventId(ev) !== ev.id) return false;
    return schnorr.verify(hexToBytes(ev.sig), hexToBytes(ev.id), hexToBytes(ev.pubkey));
  } catch {
    return false;
  }
}

/** Builds a NIP-98 (`kind: 27235`) `Authorization: Nostr <base64>` header value. */
export function buildNip98Header({ url, method = 'POST', body, secretKey, createdAt }) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`NIP-98 URL must be http(s): ${url}`);
  }
  const tags = [
    ['u', parsed.toString()],
    ['method', String(method).toUpperCase()],
  ];
  if (body !== undefined && body !== '') {
    const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
    tags.push(['payload', bytesToHex(sha256(bytes))]);
  }
  const signed = signEvent(
    {
      kind: 27235,
      created_at: createdAt ?? Math.floor(Date.now() / 1000),
      tags,
      content: '',
    },
    secretKey,
  );
  return `Nostr ${Buffer.from(JSON.stringify(signed), 'utf8').toString('base64')}`;
}

/** Claims a closed-relay invite code via NIP-98 `POST /api/invites/claim`. */
export async function claimInvite({ relayHttpUrl, code, secretKey, fetch: fetchImpl = fetch }) {
  if (typeof code !== 'string' || !code.trim()) {
    throw new Error('invite code is required');
  }
  const originUrl = new URL(relayHttpUrl);
  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
    throw new Error(`relay-http-url must be http:// or https:// (got ${originUrl.protocol})`);
  }
  const claimUrl = new URL('/api/invites/claim', originUrl).toString();
  const body = JSON.stringify({ code: code.trim() });
  const keyInfo = secretKey instanceof Uint8Array
    ? { secretKey, pubkey: bytesToHex(schnorr.getPublicKey(secretKey)), npub: encodeKey('npub', schnorr.getPublicKey(secretKey)) }
    : decodeKey(secretKey);

  const authHeader = buildNip98Header({
    url: claimUrl,
    method: 'POST',
    body,
    secretKey: keyInfo.secretKey,
  });

  const res = await fetchImpl(claimUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: authHeader },
    body,
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`invite claim failed (${res.status}): ${typeof parsed?.error === 'string' ? parsed.error : text || res.statusText}`);
  }
  return { ok: true, status: res.status, pubkey: keyInfo.pubkey, npub: keyInfo.npub, body: parsed };
}

function normalizeWsUrl(raw) {
  const u = new URL(raw);
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') {
    throw new Error(`relay-ws-url must be ws:// or wss:// (got ${u.protocol})`);
  }
  return u.toString();
}

function assertGroupId(groupId) {
  if (typeof groupId !== 'string' || !GROUP_ID.test(groupId)) {
    throw new Error(`invalid group id: ${String(groupId)}`);
  }
}

/**
 * Connects to a Buzz relay, satisfies NIP-42 AUTH if challenged, sends a signed event,
 * waits for its `OK` frame, and closes cleanly.
 */
async function publishWithNip42({ relayWsUrl, eventTemplate, secretKey, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const wsUrl = normalizeWsUrl(relayWsUrl);
  const { secretKey: sk } = secretKey instanceof Uint8Array ? { secretKey } : decodeKey(secretKey);
  const event = signEvent(eventTemplate, sk);

  return new Promise((resolve, reject) => {
    const sock = new WebSocket(wsUrl, { handshakeTimeout: timeoutMs });
    let settled = false;
    let authSeen = false;
    let authCompleted = false;
    let pendingAuthId;
    let eventSent = false;
    let authGrace;

    const cleanup = () => {
      clearTimeout(timer);
      if (authGrace) clearTimeout(authGrace);
      try {
        if (sock.readyState === WebSocket.OPEN) {
          sock.close();
        } else if (sock.readyState === WebSocket.CONNECTING) {
          sock.terminate();
        }
      } catch {
        sock.terminate();
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const succeed = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const sendEvent = () => {
      if (settled || eventSent || sock.readyState !== WebSocket.OPEN) return;
      eventSent = true;
      sock.send(JSON.stringify(['EVENT', event]));
    };

    const timer = setTimeout(() => {
      sock.terminate();
      fail(new Error(`timed out after ${timeoutMs}ms waiting for relay acknowledgement`));
    }, timeoutMs);
    timer.unref?.();

    sock.on('open', () => {
      authGrace = setTimeout(() => {
        if (!authSeen) sendEvent();
      }, AUTH_GRACE_MS);
      authGrace.unref?.();
    });

    sock.on('message', (data) => {
      if (settled) return;
      let frame;
      try {
        frame = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!Array.isArray(frame)) return;

      if (frame[0] === 'AUTH' && typeof frame[1] === 'string') {
        authSeen = true;
        if (authGrace) {
          clearTimeout(authGrace);
          authGrace = undefined;
        }
        const authEv = signEvent(
          {
            kind: 22242,
            created_at: Math.floor(Date.now() / 1000),
            tags: [
              ['relay', wsUrl],
              ['challenge', frame[1]],
            ],
            content: '',
          },
          sk,
        );
        pendingAuthId = authEv.id;
        sock.send(JSON.stringify(['AUTH', authEv]));
        return;
      }

      if (frame[0] === 'OK' && typeof frame[1] === 'string') {
        const id = frame[1];
        const ok = frame[2] === true;
        const message = typeof frame[3] === 'string' ? frame[3] : '';
        if (id === pendingAuthId) {
          pendingAuthId = undefined;
          if (!ok) {
            fail(new Error(`NIP-42 AUTH rejected: ${message || 'unauthorized'}`));
            return;
          }
          authCompleted = true;
          sendEvent();
          return;
        }
        if (id === event.id) {
          if (ok) {
            succeed({ ok: true, id: event.id, pubkey: event.pubkey, event, message });
          } else if (message.startsWith('auth-required') && !authCompleted) {
            eventSent = false;
          } else {
            fail(new Error(`relay rejected event: ${message || 'rejected'}`));
          }
        }
      }
    });

    sock.on('error', (err) => fail(err));
    sock.on('close', () => {
      if (!settled) fail(new Error('relay closed connection before acknowledgement'));
    });
  });
}

/** Publishes a NIP-01 `kind: 0` friendly profile (`name`, `display_name`, optional `about`) after NIP-42 AUTH. */
export async function publishProfile({ relayWsUrl, name, displayName, about, secretKey, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error('profile name is required');
  }
  const cleanName = name.trim().slice(0, 128);
  const cleanDisplay = typeof displayName === 'string' && displayName.trim() ? displayName.trim().slice(0, 128) : cleanName;
  const cleanAbout = typeof about === 'string' && about.trim() ? about.trim().slice(0, 200) : undefined;
  const res = await publishWithNip42({
    relayWsUrl,
    secretKey,
    timeoutMs,
    eventTemplate: {
      kind: 0,
      created_at: Math.floor(Date.now() / 1000),
      tags: [],
      content: JSON.stringify({
        name: cleanName,
        display_name: cleanDisplay,
        ...(cleanAbout ? { about: cleanAbout } : {}),
      }),
    },
  });
  return { ok: true, id: res.id, pubkey: res.pubkey, name: cleanName, display_name: cleanDisplay };
}

/** Sends a NIP-29 `kind: 9021` join request for `groupId` after NIP-42 AUTH. */
export async function joinGroup({ relayWsUrl, groupId, secretKey, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  assertGroupId(groupId);
  const res = await publishWithNip42({
    relayWsUrl,
    secretKey,
    timeoutMs,
    eventTemplate: {
      kind: 9021,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['h', groupId]],
      content: '',
    },
  });
  return { ok: true, id: res.id, pubkey: res.pubkey, groupId, message: res.message };
}

/** Publishes a NIP-29 `kind: 9` message with NIP-10 reply/thread tags, `p` mentions, and `a2a` envelope tag. */
export async function publishGroupMessage({
  relayWsUrl,
  groupId,
  content,
  secretKey,
  replyTo,
  threadId,
  mentions = [],
  hop = 0,
  senderKind = 'agent',
  taskRef,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  assertGroupId(groupId);
  if (typeof content !== 'string' || content.trim().length === 0) {
    throw new Error('message text must be non-empty');
  }
  if (!Number.isInteger(hop) || hop < 0) {
    throw new Error(`hop must be a non-negative integer (got ${String(hop)})`);
  }
  if (!['human', 'agent'].includes(senderKind)) {
    throw new Error(`invalid senderKind: ${String(senderKind)}`);
  }

  const tags = [['h', groupId]];
  if (threadId) tags.push(['e', threadId, '', 'root']);
  if (replyTo && replyTo !== threadId) tags.push(['e', replyTo, '', 'reply']);

  const seenMentions = new Set();
  for (const m of mentions) {
    const hex = normalizePubkey(m);
    if (!seenMentions.has(hex)) {
      seenMentions.add(hex);
      tags.push(['p', hex]);
    }
  }

  const a2aTag = ['a2a', 'v1', senderKind, String(hop)];
  if (typeof taskRef === 'string' && taskRef.trim().length > 0) {
    a2aTag.push(taskRef.trim());
  }
  tags.push(a2aTag);

  const res = await publishWithNip42({
    relayWsUrl,
    secretKey,
    timeoutMs,
    eventTemplate: {
      kind: 9,
      created_at: Math.floor(Date.now() / 1000),
      tags,
      content,
    },
  });
  return { ok: true, id: res.id, pubkey: res.pubkey, groupId, hop, event: res.event };
}

/**
 * Connects over NIP-42 AUTH, subscribes to `{ kinds: [9], '#h': [groupId], since }`,
 * invokes `onEvent` for each verified event, and exits cleanly on `once` or `signal`.
 */
export async function listenGroup({
  relayWsUrl,
  groupId,
  secretKey,
  since,
  once = false,
  onEvent,
  signal,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  assertGroupId(groupId);
  if (since !== undefined && (!Number.isInteger(since) || since < 0)) {
    throw new Error(`since must be a non-negative integer (got ${String(since)})`);
  }
  const wsUrl = normalizeWsUrl(relayWsUrl);
  const { secretKey: sk } = secretKey instanceof Uint8Array ? { secretKey } : decodeKey(secretKey);
  if (signal?.aborted) return [];
  const subId = `buzz-agent-${Math.random().toString(36).slice(2, 10)}`;
  const effectiveSince = since ?? Math.floor(Date.now() / 1000) - 60;

  return new Promise((resolve, reject) => {
    const sock = new WebSocket(wsUrl, { handshakeTimeout: timeoutMs });
    const received = [];
    const seen = new Set();
    let settled = false;
    let authSeen = false;
    let authCompleted = false;
    let pendingAuthId;
    let subscribed = false;
    let authGrace;
    let authTimer;

    const cleanup = () => {
      if (authGrace) clearTimeout(authGrace);
      if (authTimer) clearTimeout(authTimer);
      signal?.removeEventListener('abort', onAbort);
      try {
        if (sock.readyState === WebSocket.OPEN) {
          sock.send(JSON.stringify(['CLOSE', subId]));
          sock.close();
        } else if (sock.readyState === WebSocket.CONNECTING) {
          sock.terminate();
        }
      } catch {
        sock.terminate();
      }
    };

    const finish = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(received);
    };

    const onAbort = () => finish();
    signal?.addEventListener('abort', onAbort, { once: true });

    const sendReq = () => {
      if (settled || subscribed || sock.readyState !== WebSocket.OPEN) return;
      subscribed = true;
      sock.send(JSON.stringify(['REQ', subId, { kinds: [9], '#h': [groupId], since: effectiveSince }]));
    };

    authTimer = setTimeout(() => {
      if (!subscribed) {
        sock.terminate();
        finish(new Error(`timed out after ${timeoutMs}ms waiting to subscribe`));
      }
    }, timeoutMs);
    authTimer.unref?.();

    sock.on('open', () => {
      authGrace = setTimeout(() => {
        if (!authSeen) sendReq();
      }, AUTH_GRACE_MS);
      authGrace.unref?.();
    });

    sock.on('message', (data) => {
      if (settled) return;
      let frame;
      try {
        frame = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!Array.isArray(frame)) return;

      if (frame[0] === 'AUTH' && typeof frame[1] === 'string') {
        authSeen = true;
        if (authGrace) {
          clearTimeout(authGrace);
          authGrace = undefined;
        }
        const authEv = signEvent(
          {
            kind: 22242,
            created_at: Math.floor(Date.now() / 1000),
            tags: [
              ['relay', wsUrl],
              ['challenge', frame[1]],
            ],
            content: '',
          },
          sk,
        );
        pendingAuthId = authEv.id;
        sock.send(JSON.stringify(['AUTH', authEv]));
        return;
      }

      if (frame[0] === 'OK' && typeof frame[1] === 'string' && frame[1] === pendingAuthId) {
        pendingAuthId = undefined;
        if (frame[2] !== true) {
          finish(new Error(`NIP-42 AUTH rejected: ${typeof frame[3] === 'string' ? frame[3] : 'unauthorized'}`));
          return;
        }
        authCompleted = true;
        sendReq();
        return;
      }

      if (frame[0] === 'CLOSED' && frame[1] === subId) {
        const msg = typeof frame[2] === 'string' ? frame[2] : 'subscription closed';
        if (msg.startsWith('auth-required') && !authCompleted) {
          subscribed = false;
          return;
        }
        finish(new Error(`subscription closed: ${msg}`));
        return;
      }

      if (frame[0] === 'EVENT' && frame[1] === subId) {
        const ev = frame[2];
        if (!verifyNostrEvent(ev)) return;
        if (ev.kind !== 9) return;
        const h = ev.tags.find((t) => t[0] === 'h')?.[1];
        if (h !== groupId) return;
        if (seen.has(ev.id)) return;
        seen.add(ev.id);
        if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value);
        if (once || !onEvent) received.push(ev);
        onEvent?.(ev);
        if (once) finish();
      }
    });

    sock.on('error', (err) => finish(err));
    sock.on('close', () => {
      if (settled) return;
      if (signal?.aborted || (subscribed && !once)) {
        finish();
      } else {
        finish(new Error('relay closed connection before delivering events'));
      }
    });
  });
}

function parseFlags(args) {
  const positionals = [];
  const flags = { mentions: [] };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    const nextVal = () => {
      if (i + 1 >= args.length || args[i + 1].startsWith('--') || args[i + 1] === '') {
        throw new Error(`missing value for ${a}`);
      }
      i += 1;
      return args[i];
    };
    if (a === '--once') flags.once = true;
    else if (a === '--show-nsec') flags.showNsec = true;
    else if (a === '--env') flags.env = true;
    else if (a === '--out') flags.out = nextVal();
    else if (a === '--reply') flags.reply = nextVal();
    else if (a === '--thread') flags.thread = nextVal();
    else if (a === '--hop') flags.hop = nextVal();
    else if (a === '--task') flags.task = nextVal();
    else if (a === '--since') flags.since = nextVal();
    else if (a === '--display-name') flags.displayName = nextVal();
    else if (a === '--about') flags.about = nextVal();
    else if (a === '--mention') {
      const val = nextVal();
      flags.mentions.push(...val.split(',').map((s) => s.trim()).filter(Boolean));
    } else if (a === '--help' || a === '-h') {
      flags.help = true;
    } else if (a.startsWith('--')) {
      throw new Error(`unknown flag: ${a}`);
    } else {
      positionals.push(a);
    }
  }
  return { positionals, flags };
}

function usage() {
  return [
    'Usage: node scripts/buzz-agent.mjs <command> [args]',
    '',
    'Commands:',
    '  keygen [--show-nsec] [--env] [--out <file>]',
    '  claim-invite <relay-http-url> <code>',
    '  set-profile <relay-ws-url> <name> [--display-name <text>] [--about <text>]',
    '  join <relay-ws-url> <group-id>',
    '  say <relay-ws-url> <group-id> <text> [--reply <id>] [--thread <rootId>] [--mention <npubOrHex>] [--hop <n>] [--task <ref>]',
    '  listen <relay-ws-url> <group-id> [--once] [--since <unixSec>]',
    '',
    'Environment:',
    '  BUZZ_AGENT_NSEC   Required for claim-invite, set-profile, join, say, and listen (nsec1... or 64-hex).',
  ].join('\n');
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log(usage());
    return;
  }

  const { positionals, flags } = parseFlags(rest);
  if (flags.help) {
    console.log(usage());
    return;
  }

  if (cmd === 'keygen') {
    const id = generateIdentity();
    if (flags.out) {
      writeFileSync(flags.out, `BUZZ_AGENT_NSEC=${id.nsec}\n`, { mode: 0o600 });
    }
    if (flags.env) {
      console.log(`BUZZ_AGENT_NPUB=${id.npub}`);
      console.log(`BUZZ_AGENT_PUBKEY=${id.pubkey}`);
      console.log(`BUZZ_AGENT_NSEC=${id.nsec}`);
      return;
    }
    console.log(JSON.stringify({ pubkey: id.pubkey, npub: id.npub }));
    if (!flags.out || flags.showNsec) {
      console.error(`BUZZ_AGENT_NSEC=${id.nsec}`);
    }
    return;
  }

  const nsec = env.BUZZ_AGENT_NSEC;
  if (!nsec) {
    throw new Error('BUZZ_AGENT_NSEC environment variable is required');
  }

  if (cmd === 'claim-invite') {
    const [relayHttpUrl, code] = positionals;
    if (!relayHttpUrl || !code) throw new Error('usage: claim-invite <relay-http-url> <code>');
    const out = await claimInvite({ relayHttpUrl, code, secretKey: nsec });
    console.log(JSON.stringify(out));
    return;
  }

  if (cmd === 'set-profile') {
    const [relayWsUrl, name] = positionals;
    if (!relayWsUrl || !name) throw new Error('usage: set-profile <relay-ws-url> <name> [--display-name <text>] [--about <text>]');
    const out = await publishProfile({
      relayWsUrl,
      name,
      displayName: flags.displayName,
      about: flags.about,
      secretKey: nsec,
    });
    console.log(JSON.stringify(out));
    return;
  }

  if (cmd === 'join') {
    const [relayWsUrl, groupId] = positionals;
    if (!relayWsUrl || !groupId) throw new Error('usage: join <relay-ws-url> <group-id>');
    const out = await joinGroup({ relayWsUrl, groupId, secretKey: nsec });
    console.log(JSON.stringify(out));
    return;
  }

  if (cmd === 'say') {
    const [relayWsUrl, groupId, ...textParts] = positionals;
    const text = textParts.join(' ');
    if (!relayWsUrl || !groupId || !text) {
      throw new Error('usage: say <relay-ws-url> <group-id> <text> [--reply <id>] [--thread <rootId>] [--mention <npubOrHex>] [--hop <n>]');
    }
    if (flags.hop !== undefined && !/^\d+$/.test(flags.hop)) {
      throw new Error(`hop must be a non-negative integer (got ${flags.hop})`);
    }
    const hop = flags.hop !== undefined ? Number(flags.hop) : 0;
    const out = await publishGroupMessage({
      relayWsUrl,
      groupId,
      content: text,
      secretKey: nsec,
      replyTo: flags.reply,
      threadId: flags.thread,
      mentions: flags.mentions,
      hop,
      taskRef: flags.task,
    });
    console.log(JSON.stringify({ ok: out.ok, id: out.id, pubkey: out.pubkey, groupId: out.groupId, hop: out.hop }));
    return;
  }

  if (cmd === 'listen') {
    const [relayWsUrl, groupId] = positionals;
    if (!relayWsUrl || !groupId) throw new Error('usage: listen <relay-ws-url> <group-id> [--once]');
    if (flags.since !== undefined && !/^\d+$/.test(flags.since)) {
      throw new Error(`since must be a non-negative integer (got ${flags.since})`);
    }
    const since = flags.since !== undefined ? Number(flags.since) : undefined;
    const ac = new AbortController();
    const onSigint = () => ac.abort();
    process.once('SIGINT', onSigint);
    try {
      await listenGroup({
        relayWsUrl,
        groupId,
        secretKey: nsec,
        since,
        once: Boolean(flags.once),
        signal: ac.signal,
        onEvent: (ev) => console.log(JSON.stringify(ev)),
      });
    } finally {
      process.removeListener('SIGINT', onSigint);
    }
    return;
  }

  throw new Error(`unknown command: ${cmd}\n${usage()}`);
}

const isEntry = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntry) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
