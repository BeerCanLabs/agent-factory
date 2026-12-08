import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ApiKeyStore, MemoryDocBackend, type ApiKeysDoc } from '@beercanlabs/factory-bouncer';
import { seedServiceKeys } from './service-key-seed.js';

const INGRESS = 'fk_' + 'In9'.repeat(15); // secret-scan:allow (test fixture)
const EGRESS = 'fk_' + 'Eg7'.repeat(15); // secret-scan:allow (test fixture)

describe('fresh-install gatekeeper service keys (S10, #376)', () => {
  it('registers both seeded keys with their least roles, then is a no-op on restart', async () => {
    const backend = new MemoryDocBackend<ApiKeysDoc>();
    const keys = await ApiKeyStore.open(backend);
    const env = { FACTORY_SEED_KEY_GATEKEEPER_INGRESS: INGRESS, FACTORY_SEED_KEY_GATEKEEPER_EGRESS: EGRESS };
    const first = await seedServiceKeys(keys, env);
    assert.deepEqual(first.map((r) => [r.owner, r.outcome]), [['service:gatekeeper-ingress', 'created'], ['service:gatekeeper-egress', 'created']]);
    assert.deepEqual(keys.verify(INGRESS)?.roles, ['operator', 'gatekeeper-ingress']);
    assert.deepEqual(keys.verify(EGRESS)?.roles, ['gatekeeper-egress']);
    assert.equal(keys.verify(INGRESS)?.createdBy, 'installer:seed');
    const doc = JSON.stringify(await backend.loadLatest());
    assert.ok(!doc.includes(INGRESS) && !doc.includes(EGRESS), 'only hashes are stored');
    const restarted = await ApiKeyStore.open(backend);
    const again = await seedServiceKeys(restarted, env);
    assert.deepEqual(again.map((r) => r.outcome), ['present', 'present']);
    assert.equal(restarted.list().length, 2);
  });

  it('does nothing without the variables, so an existing deployment is unchanged', async () => {
    const backend = new MemoryDocBackend<ApiKeysDoc>();
    const keys = await ApiKeyStore.open(backend);
    const existing = await keys.create({ owner: 'service:gatekeeper-ingress', roles: ['operator', 'gatekeeper-ingress'], by: 'user:admin' });
    assert.deepEqual(await seedServiceKeys(keys, {}), []);
    assert.equal(keys.list().length, 1);
    assert.equal(keys.verify(existing.plaintext)?.id, existing.record.id);
  });

  it('reports a bad value without throwing or echoing it', async () => {
    const keys = await ApiKeyStore.open(new MemoryDocBackend<ApiKeysDoc>());
    const r = await seedServiceKeys(keys, { FACTORY_SEED_KEY_GATEKEEPER_EGRESS: 'not-a-key' });
    assert.equal(r[0].outcome, 'failed');
    assert.ok(!(r[0].error ?? '').includes('not-a-key'));
  });
});
