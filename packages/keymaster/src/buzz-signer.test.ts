import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import type { Principal } from '@beercanlabs/factory-auth';
import { IdentityLinkStore } from '@beercanlabs/factory-bouncer';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import type { SecretProvider } from '@beercanlabs/factory-secrets-bind';
import { BuzzSigner, BuzzSignerDenied, buzzSecretName } from './buzz-signer.js';

const memoryStore = () => {
  const m = new Map<string, string>();
  const p: SecretProvider = { name: 'mem', get: async (n) => m.get(n), put: async (n, v) => void m.set(n, v) };
  return { m, p };
};
const ingress: Principal = { actor: 'service:gatekeeper-ingress', roles: ['gatekeeper-ingress'] };
const egress: Principal = { actor: 'service:gatekeeper-egress', roles: ['gatekeeper-egress'] };
const template = { kind: 9, created_at: 1700000000, tags: [['h', 'room']], content: 'hello buzz' };

describe('Buzz signer (S1: nsec stays in the Keymaster)', () => {
  it('provisions a hosted key once; only the pubkey is returned and the nsec is only in the secret store', async () => {
    const { m, p } = memoryStore();
    const ledger = new MemoryLedger();
    const signer = new BuzzSigner({ providers: [p], ledger });
    const a = await signer.provisionHosted(ingress, 'echo-1');
    assert.equal(a.created, true);
    assert.match(a.pubkey, /^[0-9a-f]{64}$/);
    assert.match(a.npub, /^npub1/);
    const b = await signer.provisionHosted(egress, 'echo-1');
    assert.deepEqual([b.created, b.pubkey], [false, a.pubkey]);
    const nsec = m.get(buzzSecretName('echo-1'))!;
    assert.match(nsec, /^nsec1/);
    assert.ok(!JSON.stringify([a, b]).includes(nsec));
    await signer.signNostrEvent(ingress, 'echo-1', template);
    const rows = JSON.stringify(ledger.events);
    assert.ok(!rows.includes(nsec) && !rows.includes(nsec.slice(5)) && !rows.includes(template.content));
    assert.deepEqual(ledger.events.map((e) => e.action), ['BUZZ_KEY_PROVISIONED', 'BUZZ_EVENT_SIGNED']);
  });

  it('signs a verifiable BIP-340 NIP-01 event for the hosted pubkey', async () => {
    const { p } = memoryStore();
    const signer = new BuzzSigner({ providers: [p] });
    const { pubkey } = await signer.provisionHosted(ingress, 'echo-1');
    assert.deepEqual((await signer.getBuzzPubkey(egress, 'echo-1'))?.pubkey, pubkey);
    const ev = await signer.signNostrEvent(egress, 'echo-1', template);
    const id = Buffer.from(sha256(new TextEncoder().encode(JSON.stringify([0, pubkey, template.created_at, 9, template.tags, template.content])))).toString('hex');
    assert.equal(ev.id, id);
    assert.equal(ev.pubkey, pubkey);
    assert.ok(schnorr.verify(Buffer.from(ev.sig, 'hex'), Buffer.from(ev.id, 'hex'), Buffer.from(pubkey, 'hex')));
  });

  it('rejects every caller except gatekeeper-ingress and gatekeeper-egress (cartridge run token, admin, operator, none)', async () => {
    const { p } = memoryStore();
    const signer = new BuzzSigner({ providers: [p] });
    await signer.provisionHosted(ingress, 'echo-1');
    const cartridge = { runId: 'run-1', agentId: 'echo-1' } as unknown as Principal; // a run token is not a Principal and has no roles
    for (const caller of [cartridge, { actor: 'token:admin', roles: ['admin'] } as Principal, { actor: 'token:op', roles: ['operator', 'viewer'] } as Principal, undefined as unknown as Principal]) {
      await assert.rejects(signer.signNostrEvent(caller, 'echo-1', template), BuzzSignerDenied);
      await assert.rejects(signer.getBuzzPubkey(caller, 'echo-1'), BuzzSignerDenied);
      await assert.rejects(signer.provisionHosted(caller, 'other'), BuzzSignerDenied);
    }
  });

  it('a self-held agent has no hosted key and cannot be signed for; its npub link resolves like a hosted one', async () => {
    const { p } = memoryStore();
    const signer = new BuzzSigner({ providers: [p] });
    const hosted = await signer.provisionHosted(ingress, 'echo-1');
    const selfHeldHex = Buffer.from(schnorr.getPublicKey(schnorr.utils.randomSecretKey())).toString('hex');
    assert.equal(await signer.getBuzzPubkey(ingress, 'agy'), undefined);
    await assert.rejects(signer.signNostrEvent(ingress, 'agy', template), /no hosted Buzz key/);
    const links = new IdentityLinkStore();
    links.link('buzz', hosted.npub, 'user:echo', 'admin');
    links.link('buzz', selfHeldHex, 'user:agy', 'admin');
    assert.equal(links.resolve('buzz', hosted.pubkey), 'user:echo');
    assert.equal(links.resolve('buzz', selfHeldHex), 'user:agy');
    assert.deepEqual(Object.keys(links.resolveLink('buzz', hosted.pubkey)!).sort(), Object.keys(links.resolveLink('buzz', selfHeldHex)!).sort());
  });

  it('refuses an invalid agent id and a malformed template', async () => {
    const { p } = memoryStore();
    const signer = new BuzzSigner({ providers: [p] });
    await assert.rejects(signer.provisionHosted(ingress, '../x'), /invalid agent id/);
    await signer.provisionHosted(ingress, 'echo-1');
    await assert.rejects(signer.signNostrEvent(ingress, 'echo-1', { ...template, kind: 1.5 }), /invalid nostr event template/);
  });
});
