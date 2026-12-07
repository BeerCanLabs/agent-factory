/**
 * Multi-fleet Buzz NIP-29 / NIP-42 A2A End-to-End Proof (#710, TSK-390, GAP-304).
 *
 * Exercises the real BuzzSigner, IdentityLinkStore, MemoryLedger, RunTokens, createBuzzHead,
 * createGatekeeperEgress (+ handleBuzzRoute), and external self-held agent helpers (scripts/buzz-agent.mjs)
 * in-process with zero network dependencies or hardcoded secrets.
 */
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { WebSocket, WebSocketServer, type WebSocket as WS } from 'ws';
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { RunTokens, bearerAuth, type Principal } from '@beercanlabs/factory-auth';
import { IdentityLinkStore, normalizeBuzzPubkey } from '@beercanlabs/factory-bouncer';
import { BUZZ_SIGNER_ROLES, BuzzSigner } from '@beercanlabs/factory-keymaster';
import { MemoryLedger, payloadHash } from '@beercanlabs/factory-ledger';
import type { SecretProvider } from '@beercanlabs/factory-secrets-bind';
import { parseA2ATag } from '@beercanlabs/factory-contract';
import { createBuzzExchangeClient, type NostrEvent } from './buzz-exchange.js';
import {
  BUZZ_GROUP_MESSAGE_KIND,
  BUZZ_GROUP_METADATA_KIND,
  BUZZ_MEMBER_ADDED_KIND,
  BUZZ_PRESENCE_KIND,
  createBuzzHead,
  nostrEventId,
  verifyNostrEvent,
} from './ingress/buzz.js';
import { createWakePath } from './ingress/wake.js';
import { createGatekeeperEgress, type ControlClient, type Policy, type RunContext } from './egress/gatekeeper-egress.js';

const GROUP_ID = 'room-e2e';
const INVITE_CODE = 'E2E-INVITE-CODE';
const MAX_HOPS = 3;

const ADMIN_TOKEN = randomBytes(16).toString('hex');
const INGRESS_TOKEN = randomBytes(16).toString('hex');
const EGRESS_TOKEN = randomBytes(16).toString('hex');
const RUN_TOKEN_KEY = randomBytes(24).toString('hex');

type BuzzAgentHelpers = {
  generateIdentity: () => { pubkey: string; npub: string; nsec: string; secretHex: string };
  claimInvite: (opts: { relayHttpUrl: string; code: string; secretKey: string }) => Promise<{ ok: boolean; pubkey: string; npub: string }>;
  joinGroup: (opts: { relayWsUrl: string; groupId: string; secretKey: string }) => Promise<{ ok: boolean; pubkey: string }>;
  publishGroupMessage: (opts: {
    relayWsUrl: string;
    groupId: string;
    content: string;
    secretKey: string;
    replyTo?: string;
    threadId?: string;
    mentions?: string[];
    hop?: number;
    senderKind?: 'human' | 'agent';
  }) => Promise<{ ok: boolean; id: string; pubkey: string; event: NostrEvent }>;
  listenGroup: (opts: {
    relayWsUrl: string;
    groupId: string;
    secretKey: string;
    once?: boolean;
    since?: number;
    onEvent?: (ev: NostrEvent) => void;
  }) => Promise<NostrEvent[]>;
};

async function loadBuzzAgentHelpers(): Promise<BuzzAgentHelpers> {
  const relPath = '../../../scripts/buzz-agent.mjs';
  return (await import(relPath)) as BuzzAgentHelpers;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(cond: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
    await sleep(10);
  }
}

/**
 * In-process closed NIP-42 / NIP-29 / NIP-98 mock relay:
 * - Enforces NIP-98 `POST /api/invites/claim` membership admission
 * - Challenges WebSocket clients with NIP-42 `AUTH`
 * - Enforces relay membership + room join (`kind: 9021`) before accepting/delivering `kind: 9`
 * - Records all `kind: 9`, `kind: 9021`, and `kind: 20001` events
 */
async function startClosedMockRelay() {
  const members = new Set<string>();
  const roomMembers = new Map<string, Set<string>>();
  const chatEvents: NostrEvent[] = [];
  const presenceEvents: NostrEvent[] = [];
  const joinEvents: NostrEvent[] = [];
  const subscribers = new Map<WS, { subId: string; since: number }>();

  const wss = new WebSocketServer({ noServer: true });
  const httpServer = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/invites/claim') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const auth = req.headers.authorization;
        if (!auth?.startsWith('Nostr ')) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'missing_nip98' }));
          return;
        }
        let ev: NostrEvent;
        try {
          ev = JSON.parse(Buffer.from(auth.slice('Nostr '.length), 'base64').toString('utf8')) as NostrEvent;
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'malformed_nip98' }));
          return;
        }
        const expectedPayload = bytesToHex(sha256(new TextEncoder().encode(body)));
        const valid =
          ev.kind === 27235 &&
          verifyNostrEvent(ev) &&
          ev.tags.some((t) => t[0] === 'method' && t[1] === 'POST') &&
          ev.tags.some((t) => t[0] === 'u' && new URL(t[1]).pathname === '/api/invites/claim') &&
          ev.tags.some((t) => t[0] === 'payload' && t[1] === expectedPayload);
        const parsed = JSON.parse(body || '{}') as { code?: string };
        if (!valid || parsed.code !== INVITE_CODE) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_invite_or_auth' }));
          return;
        }
        members.add(ev.pubkey);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, admitted: ev.pubkey }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address() as { port: number };
  const httpOrigin = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/`;
  const challenge = 'e2e-relay-challenge';

  httpServer.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (sock) => {
    const sockAuthed = new Set<string>();
    sock.on('close', () => subscribers.delete(sock));
    sock.send(JSON.stringify(['AUTH', challenge]));

    sock.on('message', (raw) => {
      const frame = JSON.parse(raw.toString('utf8')) as unknown[];
      if (frame[0] === 'AUTH') {
        const ev = frame[1] as NostrEvent;
        const ok =
          ev?.kind === 22242 &&
          verifyNostrEvent(ev) &&
          ev.tags.some((t) => t[0] === 'challenge' && t[1] === challenge) &&
          ev.tags.some((t) => t[0] === 'relay' && t[1] === wsUrl) &&
          members.has(ev.pubkey);
        if (ok) sockAuthed.add(ev.pubkey);
        sock.send(JSON.stringify(['OK', ev?.id ?? '', ok, ok ? '' : 'restricted: not a relay member']));
        return;
      }

      if (frame[0] === 'REQ') {
        const subId = String(frame[1] ?? '');
        const filter = (frame[2] ?? {}) as { since?: number };
        if (sockAuthed.size === 0) {
          sock.send(JSON.stringify(['CLOSED', subId, 'auth-required: authenticate first']));
          return;
        }
        subscribers.set(sock, { subId, since: typeof filter.since === 'number' ? filter.since : 0 });
        sock.send(JSON.stringify(['EOSE', subId]));
        return;
      }

      if (frame[0] === 'CLOSE') {
        subscribers.delete(sock);
        return;
      }

      if (frame[0] === 'EVENT') {
        const ev = frame[1] as NostrEvent;
        if (!ev || !verifyNostrEvent(ev)) {
          sock.send(JSON.stringify(['OK', ev?.id ?? '', false, 'invalid: signature']));
          return;
        }
        if (!sockAuthed.has(ev.pubkey)) {
          sock.send(JSON.stringify(['OK', ev.id, false, 'auth-required: authenticate first']));
          return;
        }
        if (ev.kind === 9021) {
          const g = ev.tags.find((t) => t[0] === 'h')?.[1];
          if (!g) {
            sock.send(JSON.stringify(['OK', ev.id, false, 'invalid: missing group']));
            return;
          }
          if (!roomMembers.has(g)) roomMembers.set(g, new Set());
          roomMembers.get(g)!.add(ev.pubkey);
          joinEvents.push(ev);
          sock.send(JSON.stringify(['OK', ev.id, true, '']));
          return;
        }
        if (ev.kind === BUZZ_PRESENCE_KIND) {
          presenceEvents.push(ev);
          sock.send(JSON.stringify(['OK', ev.id, true, '']));
          return;
        }
        if (ev.kind === BUZZ_GROUP_MESSAGE_KIND) {
          const g = ev.tags.find((t) => t[0] === 'h')?.[1];
          if (!g || !roomMembers.get(g)?.has(ev.pubkey)) {
            sock.send(JSON.stringify(['OK', ev.id, false, 'restricted: not a room member']));
            return;
          }
          chatEvents.push(ev);
          sock.send(JSON.stringify(['OK', ev.id, true, '']));
          for (const [peer, sub] of subscribers) {
            if (peer.readyState === 1) {
              peer.send(JSON.stringify(['EVENT', sub.subId, ev]));
            }
          }
          return;
        }
        sock.send(JSON.stringify(['OK', ev.id, true, '']));
      }
    });
  });

  return {
    httpOrigin,
    wsUrl,
    members,
    roomMembers,
    subscribers,
    chatEvents,
    presenceEvents,
    joinEvents,
    admitToRoom(pubkey: string, groupId = GROUP_ID) {
      members.add(pubkey);
      if (!roomMembers.has(groupId)) roomMembers.set(groupId, new Set());
      roomMembers.get(groupId)!.add(pubkey);
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => httpServer.close(() => resolve()));
      }),
  };
}

describe('Multi-fleet Buzz A2A End-to-End (#710 / TSK-390)', { concurrency: false }, () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it('proves human + 2 hosted cartridges + 1 self-held external agent A2A flow, hop cap, human reset, and zero-secret ledger', async () => {
    const buzzCli = await loadBuzzAgentHelpers();
    const relay = await startClosedMockRelay();
    cleanups.push(() => relay.close());

    // Real Keymaster secret store, IdentityLinkStore, MemoryLedger, RunTokens, and Auth
    const secretMap = new Map<string, string>();
    const secretStore: SecretProvider = {
      name: 'e2e-mem',
      get: async (k) => secretMap.get(k),
      put: async (k, v) => void secretMap.set(k, v),
      has: async (k) => secretMap.has(k),
    };
    const ledger = new MemoryLedger();
    const identityLinks = new IdentityLinkStore();
    const runTokens = new RunTokens(RUN_TOKEN_KEY);
    const signer = new BuzzSigner({ providers: [secretStore], ledger });
    const auth = bearerAuth([
      { name: 'admin', token: ADMIN_TOKEN, roles: ['admin'] },
      { name: 'ingress', token: INGRESS_TOKEN, roles: ['gatekeeper-ingress', 'operator'] },
      { name: 'egress', token: EGRESS_TOKEN, roles: ['gatekeeper-egress'] },
    ]);

    type WakeRecord = {
      agentId: string;
      runId: string;
      runToken: string;
      mode: 'wake' | 'conversation';
      input: {
        provider: string;
        channelId: string;
        messageId: string;
        content: string;
        authorId: string;
        threadId: string;
        replyTo: string;
        hop: number;
        senderKind: 'human' | 'agent';
        senderActor?: string;
      };
      requestedBy?: { provider: string; id: string };
    };
    const wakes: WakeRecord[] = [];
    const activeRuns = new Map<string, RunContext>();
    let runSeq = 0;
    let headRef: ReturnType<typeof createBuzzHead> | undefined;

    // In-process Control Plane HTTP server implementing Buzz exchange, provision, and wake routes
    const cpServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const path = url.pathname;
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

      const authRes = await auth.verify(req.headers.authorization);
      if (!authRes.ok) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      const principal: Principal = authRes.principal;
      const sendJson = (status: number, data: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(data));
      };

      const provMatch = path.match(/^\/api\/v1\/agents\/([^/]+)\/buzz\/provision$/);
      if (provMatch && req.method === 'POST') {
        if (!principal.roles.includes('admin')) return sendJson(403, { error: 'forbidden' });
        const agentId = decodeURIComponent(provMatch[1]);
        const key = await signer.provisionHosted({ actor: principal.actor, roles: [BUZZ_SIGNER_ROLES[0]] }, agentId);
        const actor = `agent:${agentId}`;
        identityLinks.link('buzz', key.pubkey, actor, principal.actor, { name: agentId });
        ledger.append({
          timestamp: new Date().toISOString(),
          agentId,
          type: 'action',
          action: 'IDENTITY_LINKED',
          actor: principal.actor,
          payloadSha256: payloadHash({ provider: 'buzz', id: key.pubkey, actor }),
        });
        return sendJson(200, { agentId, pubkey: key.pubkey, npub: key.npub, created: key.created, linked: true, actor });
      }

      const pubMatch = path.match(/^\/api\/v1\/gatekeeper\/buzz\/pubkey\/([^/]+)$/);
      if (pubMatch && req.method === 'GET') {
        if (!BUZZ_SIGNER_ROLES.some((r) => principal.roles.includes(r))) return sendJson(403, { error: 'forbidden' });
        const agentId = decodeURIComponent(pubMatch[1]);
        const k = await signer.getBuzzPubkey(principal, agentId);
        return k ? sendJson(200, { agentId, pubkey: k.pubkey, npub: k.npub }) : sendJson(404, { error: 'no_hosted_key' });
      }

      const linkMatch = path.match(/^\/api\/v1\/gatekeeper\/buzz\/links\/([^/]+)$/);
      if (linkMatch && req.method === 'GET') {
        if (!BUZZ_SIGNER_ROLES.some((r) => principal.roles.includes(r))) return sendJson(403, { error: 'forbidden' });
        const hex = normalizeBuzzPubkey(decodeURIComponent(linkMatch[1]));
        if (!hex) return sendJson(400, { error: 'invalid_buzz_pubkey' });
        const link = identityLinks.resolveLink('buzz', hex);
        return sendJson(200, link ? { linked: true, actor: link.actor } : { linked: false });
      }

      if (path === '/api/v1/gatekeeper/buzz/sign' && req.method === 'POST') {
        if (!BUZZ_SIGNER_ROLES.some((r) => principal.roles.includes(r))) return sendJson(403, { error: 'forbidden' });
        const signed = await signer.signNostrEvent(
          principal,
          String(body.agentId),
          body.event as Parameters<BuzzSigner['signNostrEvent']>[2],
        );
        return sendJson(200, signed);
      }

      const wakeMatch = path.match(/^\/api\/v1\/agents\/([^/]+)\/(wake|conversation)$/);
      if (wakeMatch && req.method === 'POST') {
        if (!principal.roles.includes('gatekeeper-ingress')) return sendJson(403, { error: 'forbidden' });
        const agentId = decodeURIComponent(wakeMatch[1]);
        const mode = wakeMatch[2] as 'wake' | 'conversation';
        const requestedBy = body.requestedBy as { provider: string; id: string } | undefined;
        const resolvedActor = requestedBy ? identityLinks.resolve(requestedBy.provider, requestedBy.id) : undefined;
        if (requestedBy && !resolvedActor) {
          return sendJson(403, { error: 'unauthorized_caller', reason: 'unlinked_requester' });
        }
        runSeq += 1;
        const runId = `run-${agentId}-${runSeq}`;
        const runToken = await runTokens.mint({ runId, agentId });
        activeRuns.set(runId, {
          run: { runId, agentId, state: 'RUNNING', live: true },
          agentState: 'RUNNING',
          policySet: true,
          policy: { routes: ['buzz'] } as Policy,
          spend: { run: 0, day: 0, month: 0 },
        });
        ledger.append({
          timestamp: new Date().toISOString(),
          agentId,
          runId,
          type: 'action',
          action: mode === 'wake' ? 'RUN_QUEUED' : 'CONVERSATION_HANDOFF',
          actor: resolvedActor ?? principal.actor,
          payloadSha256: payloadHash({ mode, requestedBy }),
        });
        if (mode === 'wake') {
          ledger.append({
            timestamp: new Date().toISOString(),
            agentId,
            runId,
            type: 'action',
            action: 'RUN_STARTED',
            actor: resolvedActor ?? principal.actor,
            payloadSha256: payloadHash({ runId, agentId }),
          });
          await headRef?.onAgentStarting(agentId);
          await headRef?.onAgentWorking(agentId);
          ledger.append({
            timestamp: new Date().toISOString(),
            agentId,
            runId,
            type: 'action',
            action: 'RUN_READY',
            actor: 'service:control-plane',
            payloadSha256: payloadHash({ runId, agentId }),
          });
        }
        wakes.push({
          agentId,
          runId,
          runToken,
          mode,
          input: body.input as WakeRecord['input'],
          requestedBy,
        });
        return sendJson(200, { runId });
      }

      return sendJson(404, { error: 'not_found' });
    });

    await new Promise<void>((resolve) => cpServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => cpServer.close(() => resolve())));
    const cpPort = (cpServer.address() as { port: number }).port;
    const factoryUrl = `http://127.0.0.1:${cpPort}`;

    // 1. Provision 2 hosted Factory agents via admin control-plane API (S1: nsec stays in Keymaster secretStore)
    const provisionAgent = async (agentId: string) => {
      const r = await fetch(`${factoryUrl}/api/v1/agents/${agentId}/buzz/provision`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(r.status, 200);
      return (await r.json()) as { agentId: string; pubkey: string; npub: string };
    };
    const agentA = await provisionAgent('agent-a');
    const agentB = await provisionAgent('agent-b');
    const nsecAgentA = secretMap.get('BUZZ_NSEC_AGENT_A');
    const nsecAgentB = secretMap.get('BUZZ_NSEC_AGENT_B');
    assert.ok(nsecAgentA?.startsWith('nsec1'));
    assert.ok(nsecAgentB?.startsWith('nsec1'));

    // 2. Link human (user:dale) and 1 self-held external agent (agent:ext-peer) using scripts/buzz-agent.mjs helpers
    const humanDale = buzzCli.generateIdentity();
    const extPeer = buzzCli.generateIdentity();
    identityLinks.link('buzz', humanDale.npub, 'user:dale', 'admin', { name: 'Dale' });
    identityLinks.link('buzz', extPeer.npub, 'agent:ext-peer', 'admin', { name: 'ext-peer' });
    // Verify self-held keys were NOT placed in Keymaster secret store
    assert.equal(secretMap.has('BUZZ_NSEC_EXT_PEER'), false);

    // Admit human owner directly; external self-held agent claims invite via NIP-98 & joins via kind:9021
    relay.admitToRoom(humanDale.pubkey, GROUP_ID);
    const claimed = await buzzCli.claimInvite({ relayHttpUrl: relay.httpOrigin, code: INVITE_CODE, secretKey: extPeer.nsec });
    assert.equal(claimed.ok, true);
    const joined = await buzzCli.joinGroup({ relayWsUrl: relay.wsUrl, groupId: GROUP_ID, secretKey: extPeer.nsec });
    assert.equal(joined.ok, true);

    // 3. Start real gatekeeper-egress with buzz route
    const egressControl: ControlClient = {
      async runContext(runId) {
        return activeRuns.get(runId) ?? null;
      },
      async requestApproval() {
        throw new Error('unexpected approval');
      },
      async consumeApproval() {
        return false;
      },
      async ledger(ev) {
        ledger.append({ timestamp: new Date().toISOString(), ...ev });
      },
    };
    const egressServer = createGatekeeperEgress({
      routes: [{ id: 'buzz', kind: 'buzz', upstream: relay.httpOrigin }],
      prices: {},
      runTokens,
      control: egressControl,
      providers: [],
      allowHttpSystems: true,
      buzzExchange: createBuzzExchangeClient({ factoryUrl, token: EGRESS_TOKEN }),
      maxA2aHops: MAX_HOPS,
    });
    await new Promise<void>((resolve) => egressServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => egressServer.close(() => resolve())));
    const egressPort = (egressServer.address() as { port: number }).port;

    const callEgressBuzz = async (runToken: string, payload: Record<string, unknown>) => {
      const res = await fetch(`http://127.0.0.1:${egressPort}/buzz/publish`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${runToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    // 4. Start real gatekeeper-ingress Buzz head
    const headLogs: string[] = [];
    const head = createBuzzHead({
      relayUrl: relay.wsUrl,
      groups: [GROUP_ID],
      inviteCode: INVITE_CODE,
      maxA2aHops: MAX_HOPS,
      exchange: createBuzzExchangeClient({ factoryUrl, token: INGRESS_TOKEN }),
      wake: createWakePath({ factoryUrl, token: INGRESS_TOKEN }),
      log: (line) => headLogs.push(line),
    });
    headRef = head;
    cleanups.push(() => head.stop());

    await head.reconcile([
      { agentId: 'agent-a', presence: 'offline' },
      { agentId: 'agent-b', presence: 'offline' },
    ]);
    await waitFor(
      () =>
        head.status().buzz === 'awake' &&
        (relay.roomMembers.get(GROUP_ID)?.has(agentA.pubkey) ?? false) &&
        (relay.roomMembers.get(GROUP_ID)?.has(agentB.pubkey) ?? false) &&
        relay.presenceEvents.some((e) => e.pubkey === agentA.pubkey && e.content === 'offline') &&
        relay.presenceEvents.some((e) => e.pubkey === agentB.pubkey && e.content === 'offline'),
      'Buzz head awake, hosted agents joined room, and initial offline presence published',
    );

    // 5. Flow 1: Human sends kind:9 addressing @agent-a -> agent-a wakes (hop=0), replies via egress (hop=1) -> agent-b wakes -> replies (hop=2) mentioning ext-peer
    const humanPromptSecret = 'HUMAN_SECRET_PROMPT_ALPHA_1';
    const agentAReplySecret = 'AGENT_A_SECRET_REPLY_BETA_2';
    const agentBReplySecret = 'AGENT_B_SECRET_REPLY_GAMMA_3';
    const extPeerMsgSecret = 'EXT_PEER_SECRET_PING_DELTA_4';
    const humanResetSecret = 'HUMAN_SECRET_RESET_OMEGA_5';

    const humanPost = await buzzCli.publishGroupMessage({
      relayWsUrl: relay.wsUrl,
      groupId: GROUP_ID,
      content: `Hello @agent-a please coordinate with the team: ${humanPromptSecret}`,
      secretKey: humanDale.nsec,
      mentions: [agentA.npub],
      hop: 0,
      senderKind: 'human',
    });
    const rootThreadId = humanPost.id;

    await waitFor(() => wakes.length === 1, 'agent-a wake from human message');
    const wake1 = wakes[0];
    assert.equal(wake1.agentId, 'agent-a');
    assert.equal(wake1.mode, 'wake');
    assert.equal(wake1.input.hop, 0);
    assert.equal(wake1.input.senderKind, 'human');
    assert.equal(wake1.input.senderActor, 'user:dale');
    assert.equal(wake1.input.threadId, rootThreadId);
    assert.deepEqual(wake1.requestedBy, { provider: 'buzz', id: humanDale.pubkey });

    await waitFor(
      () =>
        relay.presenceEvents.some((e) => e.pubkey === agentA.pubkey && e.content === 'away') &&
        relay.presenceEvents.some((e) => e.pubkey === agentA.pubkey && e.content === 'online'),
      'agent-a presence transitions offline -> away -> online',
    );

    // agent-a replies in-thread via gatekeeper-egress (hop=1), mentioning agent-b
    const egress1 = await callEgressBuzz(wake1.runToken, {
      groupId: GROUP_ID,
      content: `@agent-b checking in: ${agentAReplySecret}`,
      threadId: rootThreadId,
      replyTo: humanPost.id,
      hop: 1,
      mentions: [agentB.npub],
    });
    assert.equal(egress1.status, 200, JSON.stringify(egress1.body));
    const agentAReplyId = String(egress1.body.id);

    await waitFor(() => wakes.length === 2, 'agent-b wake from agent-a reply');
    const wake2 = wakes[1];
    assert.equal(wake2.agentId, 'agent-b');
    assert.equal(wake2.mode, 'wake');
    assert.equal(wake2.input.hop, 1);
    assert.equal(wake2.input.senderKind, 'agent');
    assert.equal(wake2.input.senderActor, 'agent:agent-a');
    assert.equal(wake2.input.threadId, rootThreadId);

    // Start external self-held peer listener before agent-b replies so ext-peer receives it live
    const extReceived = buzzCli.listenGroup({
      relayWsUrl: relay.wsUrl,
      groupId: GROUP_ID,
      secretKey: extPeer.nsec,
      once: true,
    });
    await waitFor(() => relay.subscribers.size >= 2, 'ext-peer REQ subscribed');

    // agent-b replies via gatekeeper-egress (hop=2) mentioning ext-peer
    const egress2 = await callEgressBuzz(wake2.runToken, {
      groupId: GROUP_ID,
      content: `Handing to external peer: ${agentBReplySecret}`,
      threadId: rootThreadId,
      replyTo: agentAReplyId,
      hop: 2,
      mentions: [extPeer.npub],
    });
    assert.equal(egress2.status, 200, JSON.stringify(egress2.body));
    const agentBReplyId = String(egress2.body.id);

    const extEvents = await extReceived;
    assert.equal(extEvents.length, 1);
    assert.equal(extEvents[0].id, agentBReplyId);

    // Transition hosted agents back to idle -> offline presence
    await head.onAgentIdle('agent-a');
    await head.onAgentIdle('agent-b');
    await waitFor(
      () => relay.presenceEvents.filter((e) => e.pubkey === agentA.pubkey && e.content === 'offline').length >= 2,
      'agent-a returns to offline presence',
    );

    // 6. Flow 2: Self-held external agent ext-peer posts directly to relay addressing @agent-a -> wakes agent-a
    const extPost = await buzzCli.publishGroupMessage({
      relayWsUrl: relay.wsUrl,
      groupId: GROUP_ID,
      content: `@agent-a please acknowledge external peer: ${extPeerMsgSecret}`,
      secretKey: extPeer.nsec,
      threadId: rootThreadId,
      replyTo: agentBReplyId,
      mentions: [agentA.npub],
      hop: 3,
      senderKind: 'agent',
    });
    assert.equal(extPost.ok, true);

    await waitFor(() => wakes.length === 3, 'agent-a wake from self-held external agent');
    const wake3 = wakes[2];
    assert.equal(wake3.agentId, 'agent-a');
    assert.equal(wake3.mode, 'wake');
    assert.equal(wake3.input.hop, 3);
    assert.equal(wake3.input.senderKind, 'agent');
    assert.equal(wake3.input.senderActor, 'agent:ext-peer');
    assert.deepEqual(wake3.requestedBy, { provider: 'buzz', id: extPeer.pubkey });

    // 7. Flow 3: Hop cap (MAX_A2A_HOPS = 3) -> hop 4 refused at egress AND ingress + single system-notice + human reset
    const egressOverCap = await callEgressBuzz(wake3.runToken, {
      groupId: GROUP_ID,
      content: 'over cap via egress',
      threadId: rootThreadId,
      replyTo: extPost.id,
      hop: 4,
      mentions: [agentB.npub],
    });
    assert.equal(egressOverCap.status, 429);
    assert.equal(egressOverCap.body.error, 'a2a_hop_cap_exceeded');

    // External bot attempts another hop in the same thread addressing @agent-b
    const capLogBase1 = headLogs.length;
    await buzzCli.publishGroupMessage({
      relayWsUrl: relay.wsUrl,
      groupId: GROUP_ID,
      content: '@agent-b hop 4 should trigger loop cap',
      secretKey: extPeer.nsec,
      threadId: rootThreadId,
      replyTo: extPost.id,
      mentions: [agentB.npub],
      hop: 4,
      senderKind: 'agent',
    });

    await waitFor(
      () =>
        relay.chatEvents.some((ev) => parseA2ATag(ev.tags)?.senderKind === 'system-notice') &&
        headLogs.slice(capLogBase1).some((l) => l.includes('a2a_hop_cap_reached')),
      'single system-notice loop-cap message posted and logged',
    );
    assert.equal(wakes.length, 3, 'hop 4 and system-notice must not wake any agent');

    // Another bot message in the same capped thread must not emit a second system-notice or wake
    const capLogBase2 = headLogs.length;
    await buzzCli.publishGroupMessage({
      relayWsUrl: relay.wsUrl,
      groupId: GROUP_ID,
      content: '@agent-a still over cap',
      secretKey: extPeer.nsec,
      threadId: rootThreadId,
      replyTo: extPost.id,
      mentions: [agentA.npub],
      hop: 5,
      senderKind: 'agent',
    });
    await waitFor(
      () => headLogs.slice(capLogBase2).some((l) => l.includes('a2a_hop_cap_reached')),
      'second over-cap message evaluated and ignored',
    );
    const notices = relay.chatEvents.filter((ev) => {
      const a2a = parseA2ATag(ev.tags);
      return a2a?.senderKind === 'system-notice' && a2a.taskRef !== 'status';
    });
    assert.equal(notices.length, 1, 'only ONE system-notice cap message per capped thread');
    assert.equal(wakes.length, 3);

    // Human message in the capped thread resets hop chain back to 0 and wakes agent-a
    await buzzCli.publishGroupMessage({
      relayWsUrl: relay.wsUrl,
      groupId: GROUP_ID,
      content: `@agent-a resuming thread: ${humanResetSecret}`,
      secretKey: humanDale.nsec,
      threadId: rootThreadId,
      replyTo: extPost.id,
      mentions: [agentA.npub],
      hop: 0,
      senderKind: 'human',
    });

    await waitFor(() => wakes.length === 4, 'agent-a wakes again after human reset');
    const wake4 = wakes[3];
    assert.equal(wake4.agentId, 'agent-a');
    assert.equal(wake4.input.hop, 0);
    assert.equal(wake4.input.senderKind, 'human');
    assert.equal(wake4.input.senderActor, 'user:dale');

    // Unlinked relay member cannot wake any Factory agent (closed identity-link allowlist)
    const unlinkedPeer = buzzCli.generateIdentity();
    relay.admitToRoom(unlinkedPeer.pubkey, GROUP_ID);
    const unlinkedLogBase = headLogs.length;
    await buzzCli.publishGroupMessage({
      relayWsUrl: relay.wsUrl,
      groupId: GROUP_ID,
      content: '@agent-a unlinked sender should be dropped',
      secretKey: unlinkedPeer.nsec,
      threadId: rootThreadId,
      mentions: [agentA.npub],
      hop: 0,
      senderKind: 'agent',
    });
    await waitFor(
      () => headLogs.slice(unlinkedLogBase).some((l) => l.includes('unlinked_sender')),
      'unlinked sender dropped by head',
    );
    assert.equal(wakes.length, 4, 'unlinked sender must not wake any agent');

    // Human !stop pauses the thread so subsequent agent messages are ignored until a human resumes
    const stopLogBase = headLogs.length;
    await buzzCli.publishGroupMessage({
      relayWsUrl: relay.wsUrl,
      groupId: GROUP_ID,
      content: '!stop @agent-a',
      secretKey: humanDale.nsec,
      threadId: rootThreadId,
      mentions: [agentA.npub],
      hop: 0,
      senderKind: 'human',
    });
    await waitFor(
      () => headLogs.slice(stopLogBase).some((l) => l.includes('human stop command')),
      'head observed !stop command',
    );
    const pausedLogBase = headLogs.length;
    await buzzCli.publishGroupMessage({
      relayWsUrl: relay.wsUrl,
      groupId: GROUP_ID,
      content: '@agent-a should remain paused after !stop',
      secretKey: extPeer.nsec,
      threadId: rootThreadId,
      mentions: [agentA.npub],
      hop: 1,
      senderKind: 'agent',
    });
    await waitFor(
      () => headLogs.slice(pausedLogBase).some((l) => l.includes('human_stopped')),
      'post-!stop message ignored due to human_stopped',
    );
    assert.equal(wakes.length, 4, 'thread remains paused after !stop');

    // 8. Flow 4: Full ledger & log security audit (S1 + E3)
    const rows = ledger.query();
    const actions = new Set(rows.map((r) => r.action));
    for (const expected of [
      'BUZZ_KEY_PROVISIONED',
      'IDENTITY_LINKED',
      'BUZZ_EVENT_SIGNED',
      'RUN_STARTED',
      'RUN_QUEUED',
      'RUN_READY',
      'EGRESS_BUZZ_PUBLISH',
    ]) {
      assert.ok(actions.has(expected), `expected ledger action ${expected}`);
    }
    assert.equal(ledger.verify().ok, true);

    const ledgerDump = JSON.stringify(rows);
    const logDump = headLogs.join('\n');
    const combinedAudit = `${ledgerDump}\n${logDump}`;

    const forbiddenValues = [
      nsecAgentA,
      nsecAgentB,
      humanDale.nsec,
      humanDale.secretHex,
      extPeer.nsec,
      extPeer.secretHex,
      ADMIN_TOKEN,
      INGRESS_TOKEN,
      EGRESS_TOKEN,
      RUN_TOKEN_KEY,
      ...wakes.map((w) => w.runToken),
      humanPromptSecret,
      agentAReplySecret,
      agentBReplySecret,
      extPeerMsgSecret,
      humanResetSecret,
    ];
    for (const secretOrPrompt of forbiddenValues) {
      assert.ok(!combinedAudit.includes(secretOrPrompt), `audit leak detected (${secretOrPrompt.slice(0, 12)}...)`);
    }
    assert.ok(!/nsec1[02-9ac-hj-np-z]{20,}/i.test(combinedAudit), 'no nsec1 value may appear in ledger or logs');
  });

  it('#777 AC2/AC3: agent creates DM via 41010, ingress discovers it automatically, human reply wakes as audienceKind direct, and agent replies in same DM', async () => {
    const buzzCli = await loadBuzzAgentHelpers();
    const relaySk = schnorr.utils.randomSecretKey();
    const relayPk = bytesToHex(schnorr.getPublicKey(relaySk));
    const signRelay = (tpl: Omit<NostrEvent, 'id' | 'sig' | 'pubkey'>): NostrEvent => {
      const base = { ...tpl, pubkey: relayPk };
      const id = nostrEventId(base);
      return { ...base, id, sig: bytesToHex(schnorr.sign(Buffer.from(id, 'hex'), relaySk)) };
    };

    const subs = new Map<WS, Map<string, Record<string, unknown>>>();
    const storedMeta = new Map<string, NostrEvent>();
    const dmChannels = new Map<string, string>();
    const dmChats: NostrEvent[] = [];
    let dmMsgSubReady = false;
    let dmSeq = 0;

    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss.on('listening', r));
    const relayPort = (wss.address() as { port: number }).port;
    const relayOrigin = `http://127.0.0.1:${relayPort}`;
    const relayWsUrl = `ws://127.0.0.1:${relayPort}/`;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const c of wss.clients) c.terminate();
          wss.close(() => resolve());
        }),
    );

    const matchesFilter = (ev: NostrEvent, f: Record<string, unknown>): boolean => {
      if (Array.isArray(f.kinds) && !f.kinds.includes(ev.kind)) return false;
      for (const key of Object.keys(f)) {
        if (!key.startsWith('#')) continue;
        const tag = key.slice(1);
        const wanted = f[key];
        if (Array.isArray(wanted)) {
          const vals = ev.tags.filter((t) => t[0] === tag && typeof t[1] === 'string').map((t) => t[1].toLowerCase());
          if (!wanted.some((w) => vals.includes(String(w).toLowerCase()))) return false;
        }
      }
      return true;
    };

    const fanOut = (ev: NostrEvent) => {
      for (const [peer, peerSubs] of subs) {
        if (peer.readyState !== 1) continue;
        for (const [subId, f] of peerSubs) {
          if (matchesFilter(ev, f)) peer.send(JSON.stringify(['EVENT', subId, ev]));
        }
      }
    };

    wss.on('connection', (sock) => {
      const authed = new Set<string>();
      subs.set(sock, new Map());
      sock.on('close', () => subs.delete(sock));
      sock.send(JSON.stringify(['AUTH', 'dm-e2e-chal']));
      sock.on('message', (d) => {
        const frame = JSON.parse(d.toString('utf8')) as unknown[];
        if (frame[0] === 'AUTH') {
          const ev = frame[1] as NostrEvent;
          const ok = ev?.kind === 22242 && verifyNostrEvent(ev) && ev.tags.some((t) => t[0] === 'challenge' && t[1] === 'dm-e2e-chal');
          if (ok) authed.add(ev.pubkey);
          sock.send(JSON.stringify(['OK', ev?.id ?? '', ok, ok ? '' : 'bad auth']));
          return;
        }
        if (frame[0] === 'REQ') {
          const subId = String(frame[1] ?? '');
          const filter = (frame[2] ?? {}) as Record<string, unknown>;
          if (authed.size === 0) {
            sock.send(JSON.stringify(['CLOSED', subId, 'auth-required']));
            return;
          }
          subs.get(sock)?.set(subId, filter);
          if (subId === 'buzz-dm-msgs' && Array.isArray(filter['#h']) && filter['#h'].includes('dm-auto-1')) {
            dmMsgSubReady = true;
          }
          for (const ev of storedMeta.values()) {
            if (matchesFilter(ev, filter)) sock.send(JSON.stringify(['EVENT', subId, ev]));
          }
          sock.send(JSON.stringify(['EOSE', subId]));
          return;
        }
        if (frame[0] === 'CLOSE') {
          subs.get(sock)?.delete(String(frame[1] ?? ''));
          return;
        }
        if (frame[0] === 'EVENT') {
          const ev = frame[1] as NostrEvent;
          if (!authed.has(ev.pubkey) || !verifyNostrEvent(ev)) {
            sock.send(JSON.stringify(['OK', ev?.id ?? '', false, 'auth-required']));
            return;
          }
          if (ev.kind === 41010) {
            const peerPk = ev.tags.find((t) => t[0] === 'p')?.[1] ?? '';
            const pairKey = [ev.pubkey, peerPk].sort().join(':');
            let channelId = dmChannels.get(pairKey);
            const created = !channelId;
            if (!channelId) {
              channelId = `dm-auto-${++dmSeq}`;
              dmChannels.set(pairKey, channelId);
              const now = Math.floor(Date.now() / 1000);
              const metaEv = signRelay({
                kind: BUZZ_GROUP_METADATA_KIND,
                created_at: now,
                tags: [
                  ['d', channelId],
                  ['t', 'dm'],
                  ['private'],
                  ['p', ev.pubkey],
                  ['p', peerPk],
                ],
                content: '',
              });
              const notifEv = signRelay({
                kind: BUZZ_MEMBER_ADDED_KIND,
                created_at: now,
                tags: [
                  ['h', channelId],
                  ['p', ev.pubkey],
                ],
                content: '',
              });
              storedMeta.set(metaEv.id, metaEv);
              fanOut(notifEv);
              fanOut(metaEv);
            }
            sock.send(JSON.stringify(['OK', ev.id, true, `response:${JSON.stringify({ channel_id: channelId, created })}`]));
            return;
          }
          if (ev.kind === BUZZ_GROUP_MESSAGE_KIND) {
            dmChats.push(ev);
            sock.send(JSON.stringify(['OK', ev.id, true, '']));
            fanOut(ev);
            return;
          }
          sock.send(JSON.stringify(['OK', ev.id, true, '']));
        }
      });
    });

    const secretMap = new Map<string, string>();
    const secretStore: SecretProvider = {
      name: 'dm-mem',
      get: async (k) => secretMap.get(k),
      put: async (k, v) => void secretMap.set(k, v),
      has: async (k) => secretMap.has(k),
    };
    const ledger = new MemoryLedger();
    const signer = new BuzzSigner({ providers: [secretStore], ledger });
    const dale = buzzCli.generateIdentity();
    const hosted = await signer.provisionHosted({ actor: 'admin', roles: ['gatekeeper-egress'] }, 'echo-dm');
    const runTokens = new RunTokens(RUN_TOKEN_KEY);

    const run1Id = 'run-echo-dm-initial';
    const run1Token = await runTokens.mint({ runId: run1Id, agentId: 'echo-dm' });
    const runs = new Map<string, RunContext>([
      [
        run1Id,
        {
          run: { runId: run1Id, agentId: 'echo-dm', state: 'RUNNING', live: true },
          agentState: 'RUNNING',
          policySet: true,
          policy: { routes: ['buzz'] } as Policy,
          spend: { run: 0, day: 0, month: 0 },
        },
      ],
    ]);

    const wakes: Array<{ agentId: string; runId: string; runToken: string; input: Record<string, unknown> }> = [];
    const exchange: BuzzExchange = {
      async pubkey(agentId) {
        return agentId === 'echo-dm' ? hosted.pubkey : undefined;
      },
      async sign(agentId, tpl) {
        if (agentId !== 'echo-dm') throw new Error('unknown agent');
        return await signer.signNostrEvent({ actor: 'egress', roles: ['gatekeeper-egress'] }, agentId, tpl);
      },
      async link(pk) {
        return normalizeBuzzPubkey(pk) === dale.pubkey ? { linked: true, actor: 'user:alice' } : { linked: false };
      },
    };

    const egressServer = createGatekeeperEgress({
      routes: [{ id: 'buzz', kind: 'buzz', upstream: relayOrigin }],
      prices: {},
      runTokens,
      allowHttpSystems: true,
      buzzExchange: exchange,
      control: {
        async runContext(id) {
          return runs.get(id) ?? null;
        },
        async requestApproval() {
          throw new Error('unexpected approval');
        },
        async consumeApproval() {
          return false;
        },
        async buzzDmTarget({ runId }) {
          if (!runs.has(runId)) return { ok: false, status: 403, error: 'recipient_not_allowed' };
          return { ok: true, actor: 'user:alice', pubkey: dale.pubkey, npub: dale.npub };
        },
        async ledger(ev) {
          ledger.append({ timestamp: new Date().toISOString(), agentId: String(ev.agentId ?? 'echo-dm'), ...ev });
        },
      },
    });
    await new Promise<void>((r) => egressServer.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => egressServer.close(() => r())));
    const egressPort = (egressServer.address() as { port: number }).port;

    const wakePath: WakePath = {
      async wake() {},
      async handoff() {},
      async deliver(agentId, msg) {
        const m = msg as Record<string, unknown>;
        const rId = `run-${agentId}-${wakes.length + 2}`;
        const rTok = await runTokens.mint({ runId: rId, agentId });
        runs.set(rId, {
          run: { runId: rId, agentId, state: 'RUNNING', live: true },
          agentState: 'RUNNING',
          policySet: true,
          policy: { routes: ['buzz'] } as Policy,
          spend: { run: 0, day: 0, month: 0 },
        });
        wakes.push({
          agentId,
          runId: rId,
          runToken: rTok,
          input: {
            ...m,
            replyTo: { channel: 'buzz', channelId: m.channelId, messageId: m.messageId },
            audience: { kind: m.audienceKind, channel: 'buzz', complete: true },
          },
        });
      },
    };

    const head = createBuzzHead({
      relayUrl: relayWsUrl,
      groups: ['room-ops'],
      relayPubkey: relayPk,
      exchange,
      wake: wakePath,
    });
    cleanups.push(() => head.stop());
    await head.reconcile([{ agentId: 'echo-dm', name: 'Echo DM', presence: 'available' }]);
    await waitFor(() => head.status().buzz === 'awake', 'buzz head awake');

    // Agent sends first DM (no prior DM room exists) -> 41010 creates dm-auto-1 + delivers kind:9
    const dmRes = await fetch(`http://127.0.0.1:${egressPort}/buzz/dm`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${run1Token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Hi Alice, proactive Buzz DM with no setup!' }),
    });
    const dmRaw = await dmRes.text();
    assert.equal(dmRes.status, 200, dmRaw);
    const dmBody = JSON.parse(dmRaw) as { channelId: string; created: boolean };
    assert.equal(dmBody.channelId, 'dm-auto-1');
    assert.equal(dmBody.created, true);

    await waitFor(() => dmMsgSubReady, 'gatekeeper-ingress auto-discovered dm-auto-1 and subscribed');

    // Human answers inside dm-auto-1 (no @mention needed in 1:1 DM)
    const humanReply = await new Promise<NostrEvent>((resolve, reject) => {
      const ws = new WebSocket(relayWsUrl);
      const timer = setTimeout(() => reject(new Error('human reply timeout')), 3000);
      const sk = Buffer.from(dale.secretHex, 'hex');
      let authedDone = false;
      const msgTpl = { kind: 9, created_at: Math.floor(Date.now() / 1000), tags: [['h', 'dm-auto-1']], content: 'Thanks Echo, replying right here!' };
      const msgEv: NostrEvent = {
        ...msgTpl,
        pubkey: dale.pubkey,
        id: nostrEventId({ ...msgTpl, pubkey: dale.pubkey }),
        sig: '',
      };
      msgEv.sig = bytesToHex(schnorr.sign(Buffer.from(msgEv.id, 'hex'), sk));
      ws.on('message', (raw) => {
        const f = JSON.parse(raw.toString()) as unknown[];
        if (f[0] === 'AUTH' && typeof f[1] === 'string') {
          const aTpl = { kind: 22242, created_at: Math.floor(Date.now() / 1000), tags: [['relay', relayWsUrl], ['challenge', f[1]]], content: '' };
          const aEv: NostrEvent = { ...aTpl, pubkey: dale.pubkey, id: nostrEventId({ ...aTpl, pubkey: dale.pubkey }), sig: '' };
          aEv.sig = bytesToHex(schnorr.sign(Buffer.from(aEv.id, 'hex'), sk));
          ws.send(JSON.stringify(['AUTH', aEv]));
        } else if (f[0] === 'OK' && !authedDone) {
          authedDone = true;
          ws.send(JSON.stringify(['EVENT', msgEv]));
        } else if (f[0] === 'OK' && f[1] === msgEv.id) {
          clearTimeout(timer);
          ws.close();
          resolve(msgEv);
        }
      });
    });

    await waitFor(() => wakes.length === 1, 'ingress wakes agent on human DM reply');
    assert.equal(wakes[0].input.direct, true);
    assert.equal((wakes[0].input.audience as any)?.kind, 'direct');
    assert.equal(wakes[0].input.channelId, 'dm-auto-1');

    // Agent replies in the exact same DM channel
    const replyRes = await fetch(`http://127.0.0.1:${egressPort}/buzz/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${wakes[0].runToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        groupId: (wakes[0].input.replyTo as any).channelId,
        replyTo: humanReply.id,
        content: 'Received your direct DM reply!',
      }),
    });
    assert.equal(replyRes.status, 200, await replyRes.text());
    const channelMsgs = dmChats.filter((e) => e.tags.some((t) => t[0] === 'h' && t[1] === 'dm-auto-1'));
    assert.ok(channelMsgs.some((e) => e.pubkey === hosted.pubkey && e.content === 'Hi Alice, proactive Buzz DM with no setup!'));
    assert.ok(channelMsgs.some((e) => e.pubkey === dale.pubkey && e.content === 'Thanks Echo, replying right here!'));
    assert.ok(channelMsgs.some((e) => e.pubkey === hosted.pubkey && e.content === 'Received your direct DM reply!'));
  });
});
