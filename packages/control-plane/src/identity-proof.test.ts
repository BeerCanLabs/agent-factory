// E6-S1: the proof-flow registry. A channel without a proof flow is refused; webui proves with the signed-in session.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PROVIDERS } from '@beercanlabs/factory-bouncer';
import { CHANNEL_PROOF_FLOWS, proveChannel } from './identity-proof.js';

const ME = 'user:alice@example.com';
const NO_PROOF = PROVIDERS.filter((p) => p !== 'webui');

describe('channel proof registry (E6-S1)', () => {
  it('has an entry for every provider; only webui has a flow', () => {
    assert.deepEqual(Object.keys(CHANNEL_PROOF_FLOWS).sort(), [...PROVIDERS].sort());
    for (const p of NO_PROOF) assert.equal(CHANNEL_PROOF_FLOWS[p], null, p);
    assert.equal(CHANNEL_PROOF_FLOWS.webui, 'session');
  });

  for (const channel of ['discord', 'slack', 'teams', 'github', 'buzz', 'cli'] as const) {
    it(`refuses ${channel} with channel_proof_unavailable, even for the person's own principal`, () => {
      const r = proveChannel({ channel, subject: ME, externalId: ME, session: { actor: ME } });
      assert.equal(r.ok, false);
      if (!r.ok) {
        assert.equal(r.status, 403);
        assert.equal(r.error, 'channel_proof_unavailable');
      }
    });
  }

  it('webui passes for the signed-in person own principal', () => {
    assert.deepEqual(proveChannel({ channel: 'webui', subject: ME, externalId: ME, session: { actor: ME } }), { ok: true, flow: 'session' });
    assert.equal(proveChannel({ channel: 'webui', subject: ME, externalId: ME, session: { actor: 'USER:Alice@Example.com' } }).ok, true);
  });

  it('webui refuses a proof for another person principal', () => {
    const r = proveChannel({ channel: 'webui', subject: 'user:bob@example.com', externalId: 'user:bob@example.com', session: { actor: ME } });
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.status, 403);
      assert.equal(r.error, 'channel_proof_mismatch');
    }
  });

  it('webui refuses an externalId that is not the signed-in principal', () => {
    const r = proveChannel({ channel: 'webui', subject: ME, externalId: 'user:bob@example.com', session: { actor: ME } });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.error, 'channel_proof_mismatch');
  });

  it('webui without a session is refused', () => {
    const r = proveChannel({ channel: 'webui', subject: ME, externalId: ME });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.status, 403);
  });
});
