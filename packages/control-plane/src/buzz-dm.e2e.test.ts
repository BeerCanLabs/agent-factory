// #777 (GAP-373 / TSK-463; AM2, S1, E7, E3, GAP-304): agents DM users on Buzz with no setup by the user.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { schnorr } from '@noble/curves/secp256k1.js';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { ApprovalStore, IdentityLinkStore, buzzNpub } from '@beercanlabs/factory-bouncer';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { createGatekeeperEgress, type ControlClient, type Policy } from '@beercanlabs/factory-gatekeeper';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { FileConfigBackend, VersionedConfigStore } from '@beercanlabs/factory-registrar';
import type { SecretProvider } from '@beercanlabs/factory-secrets-bind';
import { createFactoryServer, type FactoryState } from './app.js';

const ADMIN = 'adm-buzz-dm';
const EGRESS = 'egr-buzz-dm';
const INGRESS = 'ing-buzz-dm';
const ALICE = 'alice-buzz-dm';
const BOB = 'bob-buzz-dm';
const SHA = '7'.repeat(40);
const SECRET_LEAK = ['buzz', 'dm', 'secret', '0123456789'].join('-');

type NostrEv = { id: string; pubkey: string; created_at: number; kind: number; tags: string[][]; content: string; sig: string };
type Key = { sk: Uint8Array; pk: string };

function newKey(): Key {
  const sk = schnorr.utils.randomSecretKey();
  return { sk, pk: Buffer.from(schnorr.getPublicKey(sk)).toString('hex') };
}

function eventId(ev: Omit<NostrEv, 'id' | 'sig'>): string {
  return createHash('sha256')
    .update(JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content]))
    .digest('hex');
}

function verifyEv(ev: NostrEv): boolean {
  try {
    if (eventId(ev) !== ev.id) return false;
    return schnorr.verify(Buffer.from(ev.sig, 'hex'), Buffer.from(ev.id, 'hex'), Buffer.from(ev.pubkey, 'hex'));
  } catch {
    return false;
  }
}

function signAuth(key: Key, ev: Omit<NostrEv, 'id' | 'sig' | 'pubkey'>): NostrEv {
  const base = { ...ev, pubkey: key.pk };
  const id = eventId(base);
  return { ...base, id, sig: Buffer.from(schnorr.sign(Buffer.from(id, 'hex'), key.sk)).toString('hex') };
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no port');
  return addr.port;
}

describe('Buzz 1:1 DM delivery end-to-end (#777)', { concurrency: false }, () => {
  let dir: string;
  let cp: http.Server;
  let egress: http.Server;
  let relayWss: WebSocketServer;
  let state: FactoryState;
  let cpBase = '';
  let egressBase = '';
  let relayOrigin = '';
  let runId = '';
  let runToken = '';
  const secrets = new Map<string, string>();
  const relayPublished: NostrEv[] = [];
  const relayDmChannels = new Map<string, string>();
  let relayDmSeq = 0;
  let relayRejectKind9: string | undefined;
  let relayRejectOpen: string | undefined;

  const api = async (base: string, path: string, method = 'GET', token?: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined || method === 'GET' ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-buzz-dm-'));
    relayWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => relayWss.on('listening', r));
    const relayPort = (relayWss.address() as { port: number }).port;
    relayOrigin = `http://127.0.0.1:${relayPort}`;

    relayWss.on('connection', (sock) => {
      const authed = new Set<string>();
      sock.send(JSON.stringify(['AUTH', 'cp-dm-chal']));
      sock.on('message', (d) => {
        const frame = JSON.parse(d.toString()) as unknown[];
        if (frame[0] === 'AUTH') {
          const ev = frame[1] as NostrEv;
          const ok = ev.kind === 22242 && verifyEv(ev) && ev.tags.some((t) => t[0] === 'challenge' && t[1] === 'cp-dm-chal');
          if (ok) authed.add(ev.pubkey);
          sock.send(JSON.stringify(['OK', ev.id, ok, ok ? '' : 'bad auth']));
        } else if (frame[0] === 'EVENT') {
          const ev = frame[1] as NostrEv;
          if (!authed.has(ev.pubkey)) {
            sock.send(JSON.stringify(['OK', ev.id, false, 'auth-required: auth first']));
            return;
          }
          if (ev.kind === 41010) {
            if (relayRejectOpen) {
              sock.send(JSON.stringify(['OK', ev.id, false, relayRejectOpen]));
              return;
            }
            const peer = ev.tags.find((t) => t[0] === 'p')?.[1] ?? '';
            if (!verifyEv(ev) || !/^[0-9a-f]{64}$/.test(peer)) {
              sock.send(JSON.stringify(['OK', ev.id, false, 'bad 41010']));
              return;
            }
            relayPublished.push(ev);
            const pairKey = [ev.pubkey, peer].sort().join(':');
            let channelId = relayDmChannels.get(pairKey);
            const created = !channelId;
            if (!channelId) {
              channelId = `dm-buzz-${++relayDmSeq}`;
              relayDmChannels.set(pairKey, channelId);
            }
            sock.send(JSON.stringify(['OK', ev.id, true, `response:${JSON.stringify({ channel_id: channelId, created })}`]));
            return;
          }
          if (relayRejectKind9) {
            sock.send(JSON.stringify(['OK', ev.id, false, relayRejectKind9]));
            return;
          }
          if (verifyEv(ev)) relayPublished.push(ev);
          sock.send(JSON.stringify(['OK', ev.id, true, '']));
        }
      });
    });

    const provider: SecretProvider = { name: 'mem', get: async (n) => secrets.get(n), put: async (n, v) => void secrets.set(n, v) };
    const runTokens = new RunTokens('cp-buzz-dm-run-token-key-0123456789abcdef');
    state = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger: new MemoryLedger(),
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'egress', token: EGRESS, roles: ['gatekeeper-egress'] },
        { name: 'ingress', token: INGRESS, roles: ['gatekeeper-ingress'] },
        { name: 'alice', token: ALICE, roles: ['operator'] },
        { name: 'bob', token: BOB, roles: ['operator'] },
      ]),
      version: '0.1.0',
      providers: [provider],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens,
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      resolveCommit: async () => SHA,
      secretValues: new Set([SECRET_LEAK]),
      idleMs: 0,
      defaultModel: 'test-model',
      idleTimers: new Map(),
      identityLinks: new IdentityLinkStore(join(dir, 'links')),
    } as unknown as FactoryState;
    state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
    cp = createFactoryServer(state);
    cpBase = `http://127.0.0.1:${await listen(cp)}`;

    const controlClient: ControlClient = {
      async runContext(id) {
        const r = await api(cpBase, `/api/v1/gatekeeper-egress/runs/${encodeURIComponent(id)}`, 'GET', EGRESS);
        return r.status === 200 ? r.body : null;
      },
      async requestApproval() {
        throw new Error('unexpected approval');
      },
      async consumeApproval() {
        return false;
      },
      async buzzDmTarget({ runId: rId, runToken: rTok, to }) {
        const qs = to ? `?to=${encodeURIComponent(to)}` : '';
        const r = await api(cpBase, `/api/v1/runs/${encodeURIComponent(rId)}/buzz-dm-target${qs}`, 'GET', rTok);
        if (r.status === 200) return { ok: true, actor: r.body.actor, pubkey: r.body.pubkey, npub: r.body.npub };
        return { ok: false, status: r.status, error: r.body?.error ?? `status_${r.status}` };
      },
      async ledger(ev) {
        await api(cpBase, '/api/v1/ledger', 'POST', EGRESS, ev);
      },
    };

    const buzzExchange = {
      async pubkey(agentId: string) {
        const r = await api(cpBase, `/api/v1/gatekeeper/buzz/pubkey/${encodeURIComponent(agentId)}`, 'GET', EGRESS);
        return r.status === 200 ? r.body.pubkey : undefined;
      },
      async sign(agentId: string, event: { kind: number; created_at: number; tags: string[][]; content: string }) {
        const r = await api(cpBase, '/api/v1/gatekeeper/buzz/sign', 'POST', EGRESS, { agentId, event });
        if (r.status !== 200) throw new Error(`sign failed ${r.status}`);
        return r.body;
      },
      async link() {
        return { linked: false };
      },
    };

    egress = createGatekeeperEgress({
      routes: [{ id: 'buzz', kind: 'buzz', upstream: relayOrigin }],
      prices: {},
      runTokens,
      control: controlClient,
      providers: [provider],
      allowHttpSystems: true,
      buzzExchange,
    });
    egressBase = `http://127.0.0.1:${await listen(egress)}`;
    state.gatekeeperEgressUrl = egressBase;

    const reg = await api(cpBase, '/api/v1/registry/agents', 'POST', ADMIN, {
      repo: 'https://github.com/beercanlabs/SM-ada',
      commit: SHA,
      cartridge: { memory: { archetype: 'personal-assistant' }, id: 'ada', name: 'Ada' },
    });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    assert.equal((await api(cpBase, '/api/v1/agents/ada/owners', 'PUT', ADMIN, { owners: ['token:owner'] })).status, 200);
    assert.equal((await api(cpBase, '/api/v1/agents/ada/policy', 'PUT', ADMIN, { routes: ['buzz'] } as Policy)).status, 200);
    const prov = await api(cpBase, '/api/v1/agents/ada/buzz/provision', 'POST', ADMIN, {});
    assert.equal(prov.status, 200, JSON.stringify(prov.body));

    const woke = await api(cpBase, '/api/v1/agents/ada/wake', 'POST', ALICE, { input: { messageId: 'buzz-m1', content: 'hi' } });
    assert.equal(woke.status, 202, JSON.stringify(woke.body));
    runId = woke.body.runId;
    runToken = await runTokens.mint({ runId, agentId: 'ada' });
  });

  after(() => {
    egress.close();
    cp.close();
    for (const c of relayWss.clients) c.terminate();
    relayWss.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('AC1/AC2/AC6: Buzz appears in dm-surfaces once linked; first DM creates channel via 41010, second reuses it, owner DMs work, and ledger records metadata only', async () => {
    const aliceBuzz = newKey();
    const ownerBuzz = newKey();
    const agentPk = (await api(cpBase, '/api/v1/gatekeeper/buzz/pubkey/ada', 'GET', EGRESS)).body.pubkey as string;

    // Before Alice links Buzz: only console is offered.
    const beforeSurfaces = await api(cpBase, `/api/v1/runs/${runId}/dm-surfaces`, 'GET', runToken);
    assert.equal(beforeSurfaces.status, 200);
    assert.deepEqual(beforeSurfaces.body.surfaces.map((s: any) => s.surface), ['console']);

    // Link Alice & Owner on Buzz.
    state.identityLinks!.link('buzz', aliceBuzz.pk, 'token:alice', 'admin', { name: 'Alice' });
    state.identityLinks!.link('buzz', ownerBuzz.pk, 'token:owner', 'admin', { name: 'Owner' });

    const withBuzz = await api(cpBase, `/api/v1/runs/${runId}/dm-surfaces`, 'GET', runToken);
    assert.deepEqual(withBuzz.body.surfaces.map((s: any) => s.surface), ['buzz', 'console']);

    // Generic DM (#783) picks Buzz automatically (first reachable) and redacts secrets.
    const dm1 = await api(cpBase, `/api/v1/runs/${runId}/dm`, 'POST', runToken, {
      content: `Hello Alice with ${SECRET_LEAK}`,
    });
    assert.equal(dm1.status, 200, JSON.stringify(dm1.body));
    assert.equal(dm1.body.delivered, 'buzz');

    assert.equal(relayPublished.length, 2);
    assert.equal(relayPublished[0].kind, 41010);
    assert.equal(relayPublished[0].pubkey, agentPk);
    assert.equal(relayPublished[0].tags.find((t) => t[0] === 'p')?.[1], aliceBuzz.pk);

    assert.equal(relayPublished[1].kind, 9);
    assert.equal(relayPublished[1].pubkey, agentPk);
    const channelId = relayPublished[1].tags.find((t) => t[0] === 'h')?.[1];
    assert.ok(channelId && channelId.startsWith('dm-buzz-'));
    assert.ok(!relayPublished[1].content.includes(SECRET_LEAK));

    // Direct egress call (`Factory.send_buzz_dm`) reuses the same DM channel without creating a second one.
    const dm2 = await api(egressBase, '/buzz/dm', 'POST', runToken, { content: 'Follow-up via send_buzz_dm' });
    assert.equal(dm2.status, 200, JSON.stringify(dm2.body));
    assert.equal(dm2.body.channelId, channelId);
    assert.equal(dm2.body.created, false);
    assert.equal(relayPublished.length, 3);
    assert.equal(relayPublished[2].kind, 9);
    assert.equal(relayPublished[2].tags.find((t) => t[0] === 'h')?.[1], channelId);

    // Owner is also an allowed recipient with its own separate 1:1 DM channel.
    const ownerDm = await api(egressBase, '/buzz/dm', 'POST', runToken, { content: 'Owner alert', to: 'token:owner' });
    assert.equal(ownerDm.status, 200, JSON.stringify(ownerDm.body));
    assert.equal(ownerDm.body.created, true);
    assert.notEqual(ownerDm.body.channelId, channelId);
    assert.equal(ownerDm.body.recipientPubkey, ownerBuzz.pk);

    const deadline = Date.now() + 2000;
    while (
      state.ledger.query({ agent: 'ada' }).filter((e) => e.action === 'EGRESS_BUZZ_PUBLISH').length < 3 &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const ledgerEvents = state.ledger.query({ agent: 'ada' });
    const egressPubs = ledgerEvents.filter((e) => e.action === 'EGRESS_BUZZ_PUBLISH');
    assert.equal(egressPubs.length, 3);
    const serialized = JSON.stringify(ledgerEvents);
    assert.ok(!serialized.includes('Hello Alice'));
    assert.ok(!serialized.includes('Follow-up via send_buzz_dm'));
    assert.ok(!serialized.includes('Owner alert'));
    assert.ok(!serialized.includes(SECRET_LEAK));

    // Confirm sign() never leaks the nsec into ledger or response.
    const nsec = secrets.get('BUZZ_NSEC_ADA')!;
    assert.ok(!serialized.includes(nsec));
    // Verify human signature helper matches (keep unused warning clean if any).
    assert.equal(signAuth(aliceBuzz, { kind: 9, created_at: 1700000000, tags: [], content: 'x' }).pubkey, aliceBuzz.pk);
  });

  it('AC4: unlinked target returns buzz_not_linked; relay refusal returns buzz_dm_failed and #772 retry writes PA_DM_HANDOFF_FAILED', async () => {
    const beforeGroups = relayPublished.filter((e) => e.kind === 9 && !String(e.tags.find((t) => t[0] === 'h')?.[1]).startsWith('dm-buzz-')).length;
    const { body: unlinked } = { body: await api(cpBase, `/api/v1/runs/${runId}/dm-surfaces?to=token:owner`, 'GET', runToken) };
    assert.ok(unlinked.body.surfaces.some((s: any) => s.surface === 'buzz'));

    // Unlink Bob's fallback/unlinked state by waking a run as Bob who has no Buzz link and asking to DM Bob.
    const bobWoke = await api(cpBase, '/api/v1/agents/ada/wake', 'POST', BOB, { input: { messageId: 'bob-m1', content: 'hi' } });
    assert.equal(bobWoke.status, 202);
    const bobToken = await state.runTokens.mint({ runId: bobWoke.body.runId, agentId: 'ada' });

    const targetRes = await api(cpBase, `/api/v1/runs/${bobWoke.body.runId}/buzz-dm-target`, 'GET', bobToken);
    assert.equal(targetRes.status, 400);
    assert.equal(targetRes.body.error, 'buzz_not_linked');

    const egressUnlinked = await api(egressBase, '/buzz/dm', 'POST', bobToken, { content: 'nobody home' });
    assert.equal(egressUnlinked.status, 400);
    assert.equal(egressUnlinked.body.error, 'buzz_not_linked');

    // Relay refuses DM -> /buzz/dm fails 502 buzz_dm_failed, and #772 retry on /dm records PA_DM_HANDOFF_FAILED with surface buzz and no content.
    relayRejectKind9 = 'relay_dm_blocked';
    try {
      const dmFail = await api(egressBase, '/buzz/dm', 'POST', runToken, { content: 'CANARY-DM-SECRET-1' });
      assert.equal(dmFail.status, 502);
      assert.equal(dmFail.body.error, 'buzz_dm_failed');

      const handoff1 = await api(cpBase, `/api/v1/runs/${runId}/dm`, 'POST', runToken, {
        surface: 'buzz',
        content: 'CANARY-DM-SECRET-2',
      });
      assert.equal(handoff1.status, 502);
      assert.equal(handoff1.body.error, 'dm_failed');

      const handoffRetry = await api(cpBase, `/api/v1/runs/${runId}/dm`, 'POST', runToken, {
        surface: 'buzz',
        content: 'CANARY-DM-SECRET-3',
        handoffRetry: true,
      });
      assert.equal(handoffRetry.status, 502);
      assert.equal(handoffRetry.body.error, 'dm_failed');

      const failRows = state.ledger.query({ agent: 'ada' }).filter((e) => e.action === 'PA_DM_HANDOFF_FAILED');
      assert.equal(failRows.length, 1);
      assert.equal(failRows[0].surface, 'buzz');
      assert.equal(failRows[0].reason, 'dm_failed');
      const serialized = JSON.stringify(state.ledger.query({ agent: 'ada' }));
      assert.ok(!serialized.includes('CANARY-DM-SECRET'));
    } finally {
      relayRejectKind9 = undefined;
    }
    const afterGroups = relayPublished.filter((e) => e.kind === 9 && !String(e.tags.find((t) => t[0] === 'h')?.[1]).startsWith('dm-buzz-')).length;
    assert.equal(afterGroups, beforeGroups);
  });

  it('AC5: refuses anyone except verified caller or owner, rejects raw pubkeys/npubs, and blocks helper/smoke runs', async () => {
    const stranger = newKey();
    state.identityLinks!.link('buzz', stranger.pk, 'token:bob', 'admin', { name: 'Bob' });
    const countBefore = relayPublished.length;

    assert.equal((await api(cpBase, `/api/v1/runs/${runId}/buzz-dm-target?to=token:bob`, 'GET', runToken)).status, 403);
    assert.equal((await api(egressBase, '/buzz/dm', 'POST', runToken, { content: 'nope', to: 'token:bob' })).status, 403);
    assert.equal((await api(egressBase, '/buzz/dm', 'POST', runToken, { content: 'nope', to: stranger.pk })).status, 403);
    assert.equal((await api(egressBase, '/buzz/dm', 'POST', runToken, { content: 'nope', to: buzzNpub(stranger.pk) })).status, 403);
    assert.equal((await api(cpBase, `/api/v1/runs/${runId}/buzz-dm-target?to=${buzzNpub(stranger.pk)}`, 'GET', runToken)).status, 403);

    // Helper run refused.
    state.runs.update(runId, { parentRunId: 'parent-1' });
    assert.equal((await api(cpBase, `/api/v1/runs/${runId}/buzz-dm-target`, 'GET', runToken)).status, 403);
    state.runs.update(runId, { parentRunId: undefined });

    // Smoke run refused.
    const prevTrigger = state.runs.get(runId)!.trigger;
    state.runs.update(runId, { trigger: 'smoke' });
    assert.equal((await api(cpBase, `/api/v1/runs/${runId}/buzz-dm-target`, 'GET', runToken)).status, 403);
    state.runs.update(runId, { trigger: prevTrigger });

    assert.equal(relayPublished.length, countBefore);
  });
});
