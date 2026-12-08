// TSK-387 (GAP-304, S1): the gatekeeper-side Buzz exchange. Only the gatekeeper roles may sign or look up a hosted
// agent's key; a cartridge run token, an admin and an operator all get 403. The nsec never appears in a response or the ledger.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { schnorr } from '@noble/curves/secp256k1.js';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore, IdentityLinkStore } from '@beercanlabs/factory-bouncer';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import type { SecretProvider } from '@beercanlabs/factory-secrets-bind';
import { createFactoryServer, type FactoryState } from './app.js';

const T = { admin: 'adm-buzz', operator: 'op-buzz', ingress: 'ing-buzz', egress: 'egr-buzz', run: 'run-token-not-a-principal' };
const tpl = { kind: 22242, created_at: 1700000000, tags: [['relay', 'wss://r'], ['challenge', 'c1']], content: '' };

describe('Buzz exchange routes (TSK-387)', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  let ledger: MemoryLedger;
  let state: FactoryState;
  const secrets = new Map<string, string>();
  const call = (path: string, method = 'GET', token?: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined || method === 'GET' ? undefined : JSON.stringify(body),
    }).then(async (res) => {
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    });

  before(async () => {
    ledger = new MemoryLedger();
    const store: SecretProvider = { name: 'mem', get: async (n) => secrets.get(n), put: async (n, v) => void secrets.set(n, v) };
    state = {
      agents: new Map([['echo-1', { id: 'echo-1', name: 'echo-1' }]]),
      ledger,
      auth: bearerAuth([
        { name: 'admin', token: T.admin, roles: ['admin'] },
        { name: 'operator', token: T.operator, roles: ['operator'] },
        { name: 'ingress', token: T.ingress, roles: ['gatekeeper-ingress', 'operator'] },
        { name: 'egress', token: T.egress, roles: ['gatekeeper-egress'] },
      ]),
      version: '0.1.0',
      providers: [store],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      identityLinks: new IdentityLinkStore(),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
    } as unknown as FactoryState;
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
  });
  after(() => cp.close());

  it('admin provisions a hosted key: pubkey returned, nsec stored only in the secret store, pubkey linked to agent:<id>', async () => {
    const r = await call('/api/v1/agents/echo-1/buzz/provision', 'POST', T.admin, {});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(r.body.pubkey, /^[0-9a-f]{64}$/);
    assert.equal(r.body.created, true);
    assert.equal(state.identityLinks!.resolve('buzz', r.body.pubkey), 'agent:echo-1');
    assert.deepEqual(state.identityLinks!.resolveLink('buzz', r.body.pubkey)?.roles, ['operator']);
    const nsec = secrets.get('BUZZ_NSEC_ECHO_1')!;
    assert.match(nsec, /^nsec1/);
    assert.ok(!JSON.stringify([r.body, ledger.events]).includes(nsec));
    const again = await call('/api/v1/agents/echo-1/buzz/provision', 'POST', T.admin, {});
    assert.deepEqual([again.body.created, again.body.pubkey], [false, r.body.pubkey]);
    // Custom roles on an existing link are preserved on idempotent re-provision
    state.identityLinks!.link('buzz', r.body.pubkey, 'agent:echo-1', 'admin', { name: 'echo-1', roles: ['viewer', 'operator'] });
    const third = await call('/api/v1/agents/echo-1/buzz/provision', 'POST', T.admin, {});
    assert.equal(third.status, 200);
    assert.deepEqual(state.identityLinks!.resolveLink('buzz', r.body.pubkey)?.roles, ['viewer', 'operator']);
    state.identityLinks!.link('buzz', r.body.pubkey, 'agent:echo-1', 'admin', { name: 'echo-1', roles: ['operator'] });
  });

  it('provisioning is admin only (operator, ingress, egress, run token: 403); unknown agent 404', async () => {
    for (const t of [T.operator, T.ingress, T.egress, T.run]) {
      assert.equal((await call('/api/v1/agents/echo-1/buzz/provision', 'POST', t, {})).status, t === T.run ? 401 : 403, t);
    }
    assert.equal((await call('/api/v1/agents/nope/buzz/provision', 'POST', T.admin, {})).status, 404);
  });

  it('ingress and egress get the pubkey and a verifiable signature; the ledger holds the event id and pubkey, never content', async () => {
    for (const t of [T.ingress, T.egress]) {
      const k = await call('/api/v1/gatekeeper/buzz/pubkey/echo-1', 'GET', t);
      assert.equal(k.status, 200);
      const s = await call('/api/v1/gatekeeper/buzz/sign', 'POST', t, { agentId: 'echo-1', event: { ...tpl, kind: 9, content: 'secret prompt body' } });
      assert.equal(s.status, 200, JSON.stringify(s.body));
      assert.equal(s.body.pubkey, k.body.pubkey);
      assert.ok(schnorr.verify(Buffer.from(s.body.sig, 'hex'), Buffer.from(s.body.id, 'hex'), Buffer.from(s.body.pubkey, 'hex')));
    }
    assert.ok(!JSON.stringify(ledger.events).includes('secret prompt body'));
    assert.ok(ledger.events.some((e) => e.action === 'BUZZ_EVENT_SIGNED'));
  });

  it('a cartridge run token, an admin and an operator get 403 (or 401 for a non-principal) on every exchange route', async () => {
    const routes: Array<[string, string, unknown?]> = [
      ['GET', '/api/v1/gatekeeper/buzz/pubkey/echo-1'],
      ['POST', '/api/v1/gatekeeper/buzz/sign', { agentId: 'echo-1', event: tpl }],
      ['GET', `/api/v1/gatekeeper/buzz/links/${'a'.repeat(64)}`],
    ];
    for (const [m, p, b] of routes) {
      assert.equal((await call(p, m, T.admin, b)).status, 403, `admin ${p}`);
      assert.equal((await call(p, m, T.operator, b)).status, 403, `operator ${p}`);
      assert.ok([401, 403].includes((await call(p, m, T.run, b)).status), `run token ${p}`);
      assert.equal((await call(p, m, undefined, b)).status, 401, `anonymous ${p}`);
    }
  });

  it('refuses to sign kinds outside the allowlist, a self-held agent (404) and malformed bodies', async () => {
    assert.equal((await call('/api/v1/gatekeeper/buzz/sign', 'POST', T.ingress, { agentId: 'echo-1', event: { ...tpl, kind: 1 } })).status, 400);
    assert.equal((await call('/api/v1/gatekeeper/buzz/sign', 'POST', T.ingress, { agentId: 'self-held', event: tpl })).status, 404);
    assert.equal((await call('/api/v1/gatekeeper/buzz/pubkey/self-held', 'GET', T.ingress)).status, 404);
    assert.equal((await call('/api/v1/gatekeeper/buzz/sign', 'POST', T.ingress, { event: tpl })).status, 400);
  });

  it('TSK-393 signs NIP-01 kind 0 profile metadata strictly for name/display_name/about with empty tags', async () => {
    const okProfile = await call('/api/v1/gatekeeper/buzz/sign', 'POST', T.ingress, {
      agentId: 'echo-1',
      event: {
        kind: 0,
        created_at: 1700000003,
        tags: [],
        content: JSON.stringify({ name: 'echo-1', display_name: 'Echo Agent', about: 'Diagnostic Echo' }),
      },
    });
    assert.equal(okProfile.status, 200, JSON.stringify(okProfile.body));
    assert.equal(okProfile.body.kind, 0);
    assert.ok(schnorr.verify(Buffer.from(okProfile.body.sig, 'hex'), Buffer.from(okProfile.body.id, 'hex'), Buffer.from(okProfile.body.pubkey, 'hex')));

    const badProfiles = [
      { kind: 0, created_at: 1700000003, tags: [['p', 'a'.repeat(64)]], content: JSON.stringify({ name: 'echo-1' }) },
      { kind: 0, created_at: 1700000003, tags: [], content: 'not json' },
      { kind: 0, created_at: 1700000003, tags: [], content: JSON.stringify(['echo-1']) },
      { kind: 0, created_at: 1700000003, tags: [], content: JSON.stringify({ display_name: 'Echo Agent' }) },
      { kind: 0, created_at: 1700000003, tags: [], content: JSON.stringify({ name: '   ' }) },
      { kind: 0, created_at: 1700000003, tags: [], content: JSON.stringify({ name: 'echo-1', display_name: 123 }) },
      { kind: 0, created_at: 1700000003, tags: [], content: JSON.stringify({ name: 'echo-1', website: 'https://evil.example' }) },
      { kind: 0, created_at: 1700000003, tags: [], content: JSON.stringify({ name: 'x'.repeat(257) }) },
    ];
    for (const bad of badProfiles) {
      assert.equal((await call('/api/v1/gatekeeper/buzz/sign', 'POST', T.ingress, { agentId: 'echo-1', event: bad })).status, 400);
    }
  });

  it('resolves a sender link: linked (with actor), unlinked, and an invalid key', async () => {
    const pubkey = (await call('/api/v1/gatekeeper/buzz/pubkey/echo-1', 'GET', T.ingress)).body.pubkey as string;
    const hit = await call(`/api/v1/gatekeeper/buzz/links/${pubkey}`, 'GET', T.ingress);
    assert.deepEqual(hit.body, { linked: true, actor: 'agent:echo-1' });
    assert.deepEqual((await call(`/api/v1/gatekeeper/buzz/links/${'b'.repeat(64)}`, 'GET', T.ingress)).body, { linked: false });
    assert.equal((await call('/api/v1/gatekeeper/buzz/links/not-a-key', 'GET', T.ingress)).status, 400);
    assert.equal((await call('/api/v1/gatekeeper/buzz/links/%ZZ', 'GET', T.ingress)).status, 400);
    assert.equal((await call('/api/v1/gatekeeper/buzz/pubkey/%ZZ', 'GET', T.ingress)).status, 400);
  });

  it('TSK-388 signs kind 9021 join requests and NIP-98 kind 27235 strictly for POST /api/invites/claim', async () => {
    const join = await call('/api/v1/gatekeeper/buzz/sign', 'POST', T.ingress, {
      agentId: 'echo-1',
      event: { kind: 9021, created_at: 1700000001, tags: [['h', 'room-ops']], content: '' },
    });
    assert.equal(join.status, 200, JSON.stringify(join.body));
    assert.equal(join.body.kind, 9021);

    const claim = await call('/api/v1/gatekeeper/buzz/sign', 'POST', T.ingress, {
      agentId: 'echo-1',
      event: {
        kind: 27235,
        created_at: 1700000002,
        tags: [
          ['u', 'https://buzz.example.com/api/invites/claim'],
          ['method', 'POST'],
          ['payload', 'a'.repeat(64)],
        ],
        content: '',
      },
    });
    assert.equal(claim.status, 200, JSON.stringify(claim.body));
    assert.equal(claim.body.kind, 27235);
    assert.ok(schnorr.verify(Buffer.from(claim.body.sig, 'hex'), Buffer.from(claim.body.id, 'hex'), Buffer.from(claim.body.pubkey, 'hex')));

    const badTemplates = [
      // wrong path
      { kind: 27235, created_at: 1700000002, tags: [['u', 'https://buzz.example.com/api/other'], ['method', 'POST']], content: '' },
      // wrong method
      { kind: 27235, created_at: 1700000002, tags: [['u', 'https://buzz.example.com/api/invites/claim'], ['method', 'GET']], content: '' },
      // missing method
      { kind: 27235, created_at: 1700000002, tags: [['u', 'https://buzz.example.com/api/invites/claim']], content: '' },
      // non-http(s) url
      { kind: 27235, created_at: 1700000002, tags: [['u', 'wss://buzz.example.com/api/invites/claim'], ['method', 'POST']], content: '' },
      // duplicate u tags
      {
        kind: 27235,
        created_at: 1700000002,
        tags: [
          ['u', 'https://buzz.example.com/api/invites/claim'],
          ['u', 'https://evil.example.com/steal'],
          ['method', 'POST'],
        ],
        content: '',
      },
      // prefix path / query / non-empty content
      { kind: 27235, created_at: 1700000002, tags: [['u', 'https://buzz.example.com/prefix/api/invites/claim'], ['method', 'POST']], content: '' },
      { kind: 27235, created_at: 1700000002, tags: [['u', 'https://buzz.example.com/api/invites/claim?x=1'], ['method', 'POST']], content: '' },
      { kind: 27235, created_at: 1700000002, tags: [['u', 'https://buzz.example.com/api/invites/claim'], ['method', 'POST']], content: 'non-empty' },
    ];
    for (const bad of badTemplates) {
      assert.equal((await call('/api/v1/gatekeeper/buzz/sign', 'POST', T.ingress, { agentId: 'echo-1', event: bad })).status, 400);
    }
  });

  it('TSK-397 signs kind 20002 typing indicators and kind 40003 status edits with strict tag/content validation', async () => {
    const targetId = 'c'.repeat(64);
    const rootId = 'd'.repeat(64);

    const typing = await call('/api/v1/gatekeeper/buzz/sign', 'POST', T.ingress, {
      agentId: 'echo-1',
      event: {
        kind: 20002,
        created_at: 1700000010,
        tags: [
          ['h', 'room-ops'],
          ['e', rootId, '', 'root'],
        ],
        content: '',
      },
    });
    assert.equal(typing.status, 200, JSON.stringify(typing.body));
    assert.equal(typing.body.kind, 20002);
    assert.ok(schnorr.verify(Buffer.from(typing.body.sig, 'hex'), Buffer.from(typing.body.id, 'hex'), Buffer.from(typing.body.pubkey, 'hex')));

    const edit = await call('/api/v1/gatekeeper/buzz/sign', 'POST', T.ingress, {
      agentId: 'echo-1',
      event: {
        kind: 40003,
        created_at: 1700000011,
        tags: [
          ['h', 'room-ops'],
          ['e', targetId],
        ],
        content: '✓ Done in 1.2s',
      },
    });
    assert.equal(edit.status, 200, JSON.stringify(edit.body));
    assert.equal(edit.body.kind, 40003);
    assert.ok(schnorr.verify(Buffer.from(edit.body.sig, 'hex'), Buffer.from(edit.body.id, 'hex'), Buffer.from(edit.body.pubkey, 'hex')));

    const rejected = [
      // 20002 with non-empty content or missing h or disallowed p tag
      { kind: 20002, created_at: 1700000010, tags: [['h', 'room-ops']], content: 'hi' },
      { kind: 20002, created_at: 1700000010, tags: [], content: '' },
      { kind: 20002, created_at: 1700000010, tags: [['h', 'room-ops'], ['p', targetId]], content: '' },
      // 40003 with empty content, missing e, bad e hex, or p tag mention
      { kind: 40003, created_at: 1700000011, tags: [['h', 'room-ops'], ['e', targetId]], content: '   ' },
      { kind: 40003, created_at: 1700000011, tags: [['h', 'room-ops']], content: 'edited' },
      { kind: 40003, created_at: 1700000011, tags: [['h', 'room-ops'], ['e', 'not-hex']], content: 'edited' },
      { kind: 40003, created_at: 1700000011, tags: [['h', 'room-ops'], ['e', targetId], ['p', targetId]], content: 'edited' },
    ];
    for (const bad of rejected) {
      assert.equal((await call('/api/v1/gatekeeper/buzz/sign', 'POST', T.ingress, { agentId: 'echo-1', event: bad })).status, 400);
    }
  });

  it('#777 signs kind 41010 1:1 DM open/resolve templates with strict p/client validation', async () => {
    const peer = 'f'.repeat(64);
    const open = await call('/api/v1/gatekeeper/buzz/sign', 'POST', T.egress, {
      agentId: 'echo-1',
      event: {
        kind: 41010,
        created_at: 1700000020,
        tags: [
          ['p', peer],
          ['client', 'dm-open-1'],
        ],
        content: '',
      },
    });
    assert.equal(open.status, 200, JSON.stringify(open.body));
    assert.equal(open.body.kind, 41010);
    assert.ok(schnorr.verify(Buffer.from(open.body.sig, 'hex'), Buffer.from(open.body.id, 'hex'), Buffer.from(open.body.pubkey, 'hex')));

    const invalid = [
      { kind: 41010, created_at: 1700000020, tags: [['p', peer]], content: 'non-empty' },
      { kind: 41010, created_at: 1700000020, tags: [], content: '' },
      { kind: 41010, created_at: 1700000020, tags: [['p', peer], ['p', 'e'.repeat(64)]], content: '' },
      { kind: 41010, created_at: 1700000020, tags: [['p', 'not-hex']], content: '' },
      { kind: 41010, created_at: 1700000020, tags: [['p', peer], ['history', 'include']], content: '' },
      { kind: 41010, created_at: 1700000020, tags: [['p', peer], ['client', '   ']], content: '' },
    ];
    for (const bad of invalid) {
      assert.equal((await call('/api/v1/gatekeeper/buzz/sign', 'POST', T.egress, { agentId: 'echo-1', event: bad })).status, 400);
    }
  });
});
