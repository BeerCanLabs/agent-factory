import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { hashApiKey, sameHash } from '@beercanlabs/factory-auth';
import { ApiKeyStore, ApiKeyStoreError, MemoryDocBackend, type ApiKeysDoc } from './index.js';

describe('S5 ApiKeyStore', () => {
  it('stores only the hash, compares in constant time, and honours expiry', async () => {
    let now = new Date('2026-11-01T00:00:00Z');
    const backend = new MemoryDocBackend<ApiKeysDoc>();
    const store = await ApiKeyStore.open(backend, { now: () => now });
    const { record, plaintext } = await store.create({ owner: 'user:s', deviceFamily: 'tesla', expiresAt: '2026-11-02T00:00:00Z', by: 'user:admin' });
    assert.equal(record.hash, hashApiKey(plaintext));
    assert.ok(!JSON.stringify(await backend.loadLatest()).includes(plaintext));
    assert.ok(sameHash(record.hash, hashApiKey(plaintext)) && !sameHash(record.hash, hashApiKey(plaintext + 'x')));
    assert.equal(store.verify(plaintext)?.id, record.id);
    now = new Date('2026-11-03T00:00:00Z');
    assert.equal(store.verify(plaintext), undefined, 'expired');
    const again = await store.create({ owner: 'user:s', deviceFamily: 'tesla', by: 'user:admin' });
    assert.equal(again.record.expiresAt, null, 'non-expiring allowed; expired key frees the device family');
  });

  it('grace window ends, revocation is immediate, bad input is refused, and an unhealthy store refuses everything', async () => {
    let now = new Date('2026-11-01T00:00:00Z');
    const store = await ApiKeyStore.open(new MemoryDocBackend<ApiKeysDoc>(), { now: () => now });
    const a = await store.create({ owner: 'service:ingest', roles: ['ingest'], by: 'user:admin' });
    const r = await store.rotate(a.record.id, { graceSeconds: 30, by: 'user:admin' });
    assert.ok(store.verify(a.plaintext) && store.verify(r.plaintext));
    now = new Date('2026-11-01T00:00:31Z');
    assert.equal(store.verify(a.plaintext), undefined);
    await store.revoke(a.record.id, { by: 'user:admin' });
    assert.equal(store.verify(r.plaintext), undefined);
    await assert.rejects(store.create({ owner: 'bob', by: 'x' }), ApiKeyStoreError);
    await assert.rejects(store.create({ owner: 'user:s', by: 'x' }), /deviceFamily/);
    await assert.rejects(store.create({ owner: 'user:s', deviceFamily: 'x', roles: ['admin'], by: 'x' }), /live grants/);
    const broken = await ApiKeyStore.open({ description: 'x', loadLatest: async () => { throw new Error('down'); }, write: async () => {} });
    assert.equal(broken.healthy, false);
    assert.equal(broken.verify('fk_anything'), undefined);
  });

  it('a beforeCommit failure leaves the stored key unchanged and issues nothing', async () => {
    const store = await ApiKeyStore.open(new MemoryDocBackend<ApiKeysDoc>());
    const a = await store.create({ owner: 'service:break-glass', roles: ['admin'], by: 'user:admin' });
    let sawOld = false;
    await assert.rejects(
      store.rotate(a.record.id, {
        by: 'user:admin',
        beforeCommit: async (plaintext) => {
          sawOld = store.verify(a.plaintext)?.id === a.record.id;
          assert.notEqual(plaintext, a.plaintext);
          throw new Error('vault_write_failed');
        },
      }),
      /vault_write_failed/,
    );
    assert.equal(sawOld, true, 'the old key still verifies while the write is attempted');
    assert.equal(store.verify(a.plaintext)?.hash, a.record.hash);
    assert.equal(store.list({ owner: 'service:break-glass' }).length, 1);
  });

  it('beforeCommit runs before the old secret stops verifying', async () => {
    const store = await ApiKeyStore.open(new MemoryDocBackend<ApiKeysDoc>());
    const a = await store.create({ owner: 'service:ingest', roles: ['ingest'], by: 'user:admin' });
    let during = false;
    const r = await store.rotate(a.record.id, {
      by: 'user:admin',
      beforeCommit: async () => {
        during = store.verify(a.plaintext)?.id === a.record.id;
      },
    });
    assert.equal(during, true);
    assert.equal(store.verify(a.plaintext), undefined);
    assert.equal(store.verify(r.plaintext)?.id, a.record.id);
  });

  it('accepts agent:<id> owners with admin-set roles, like service keys', async () => {
    const store = await ApiKeyStore.open(new MemoryDocBackend<ApiKeysDoc>());
    const a = await store.create({ owner: 'agent:rosie', roles: ['operator'], by: 'user:admin' });
    assert.equal(a.record.owner, 'agent:rosie');
    assert.deepEqual(a.record.roles, ['operator']);
    assert.match(a.plaintext, /^fk_/);
    assert.equal(store.verify(a.plaintext)?.owner, 'agent:rosie');
    await assert.rejects(store.create({ owner: 'agent:Rosie!', by: 'user:admin' }), ApiKeyStoreError);
  });

  it('importMachineKey registers an externally generated service key by hash only, idempotently, and never revives a revoked one', async () => {
    const backend = new MemoryDocBackend<ApiKeysDoc>();
    const store = await ApiKeyStore.open(backend);
    const plaintext = 'fk_' + 'a1B2'.repeat(11); // secret-scan:allow (test fixture)
    assert.equal(await store.importMachineKey({ owner: 'service:gatekeeper-ingress', roles: ['operator', 'gatekeeper-ingress'], plaintext, by: 'installer:seed' }), 'created');
    const rec = store.verify(plaintext);
    assert.equal(rec?.owner, 'service:gatekeeper-ingress');
    assert.deepEqual(rec?.roles, ['operator', 'gatekeeper-ingress']);
    assert.equal(rec?.expiresAt, null);
    assert.equal(rec?.hash, hashApiKey(plaintext));
    assert.ok(!JSON.stringify(await backend.loadLatest()).includes(plaintext), 'plaintext never stored');
    assert.equal(await store.importMachineKey({ owner: 'service:gatekeeper-ingress', roles: ['gatekeeper-ingress'], plaintext, by: 'installer:seed' }), 'present');
    assert.equal(store.list({ owner: 'service:gatekeeper-ingress' }).length, 1);
    await store.revoke(rec!.id, { by: 'user:admin' });
    assert.equal(await store.importMachineKey({ owner: 'service:gatekeeper-ingress', roles: ['gatekeeper-ingress'], plaintext, by: 'installer:seed' }), 'revoked');
    assert.equal(store.verify(plaintext), undefined);
    await assert.rejects(store.importMachineKey({ owner: 'user:s', roles: ['admin'], plaintext: 'fk_' + 'z'.repeat(40), by: 'x' }), /service:<name>/);
    await assert.rejects(store.importMachineKey({ owner: 'service:x', roles: [], plaintext: 'fk_' + 'z'.repeat(40), by: 'x' }), /role/);
    await assert.rejects(store.importMachineKey({ owner: 'service:x', roles: ['ingest'], plaintext: 'short', by: 'x' }), /fk_/);
  });

});

