import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { CloudModel, CloudProviderInfo } from '../api/types.js';
import {
  accessBadge,
  accessCounts,
  cloudAdmitName,
  cloudModelAlreadyAdmitted,
  cloudAdmitRequest,
  cloudProviderIdOf,
  cloudVendorKey,
  initialCloudSelection,
  isCloudModelSelectable,
  recommendedCloudProvider,
} from './cloud-onboarding-model.js';

const bedrock: CloudProviderInfo = { id: 'bedrock', name: 'AWS Bedrock', cloud: 'aws', native: false, configured: false, reason: 'no AWS identity' };
const vertex: CloudProviderInfo = { id: 'vertex', name: 'Google Vertex AI', cloud: 'gcp', native: true, configured: true, region: 'us-east1', project: 'p' };

function model(over: Partial<CloudModel>): CloudModel {
  return { id: 'x', name: 'x', provider: 'bedrock-converse', vendor: 'Amazon', region: 'us-east-1', access: 'available', suggestedFriendlyName: 'x', ...over };
}

describe('cloud onboarding: provider choice', () => {
  it('round-trips the modal selector key', () => {
    assert.equal(cloudProviderIdOf(cloudVendorKey('vertex')), 'vertex');
    assert.equal(cloudProviderIdOf('openai'), undefined);
    assert.equal(cloudProviderIdOf('cloud:azure'), undefined);
  });

  it('recommends the configured provider of the cloud the factory runs on', () => {
    assert.equal(recommendedCloudProvider([bedrock, vertex])?.id, 'vertex');
    assert.equal(recommendedCloudProvider([{ ...vertex, native: false }, { ...bedrock, configured: true }])?.id, 'vertex');
    assert.equal(recommendedCloudProvider([bedrock]), undefined);
  });
});

describe('cloud onboarding: access', () => {
  it('lets the admin pick usable and unverifiable models, never ones that need access', () => {
    assert.equal(isCloudModelSelectable({ access: 'available' }), true);
    assert.equal(isCloudModelSelectable({ access: 'unknown' }), true);
    assert.equal(isCloudModelSelectable({ access: 'needs_access' }), false);
    assert.equal(isCloudModelSelectable({ access: 'unavailable' }), false);
    assert.equal(accessBadge('needs_access').tone, 'blocked');
    assert.deepEqual(accessCounts([{ access: 'available' }, { access: 'needs_access' }, { access: 'needs_access' }]), { available: 1, unknown: 0, needs_access: 2, unavailable: 0 });
  });

  it('pre-selects at most three ready, priced models', () => {
    const price = { inputPerMTok: 1, outputPerMTok: 2 };
    const ms = [
      model({ id: 'a', suggestedPrice: price }),
      model({ id: 'b', access: 'needs_access', suggestedPrice: price }),
      model({ id: 'c' }),
      model({ id: 'd', suggestedPrice: price }),
      model({ id: 'e', suggestedPrice: price }),
      model({ id: 'f', suggestedPrice: price }),
    ];
    assert.deepEqual([...initialCloudSelection(ms)], ['a', 'd', 'e']);
  });
});

describe('cloud onboarding: admission', () => {
  it('avoids catalog name collisions with a provider suffix', () => {
    const m = model({ id: 'us.anthropic.claude-haiku-4-5-20251001-v1:0', suggestedFriendlyName: 'claude-haiku-4-5' });
    assert.equal(cloudAdmitName(m, new Set()), 'claude-haiku-4-5');
    assert.equal(cloudAdmitName(m, new Set(['claude-haiku-4-5'])), 'claude-haiku-4-5-bedrock');
    assert.equal(cloudAdmitName(m, new Set(['claude-haiku-4-5', 'claude-haiku-4-5-bedrock'])), 'us.anthropic.claude-haiku-4-5-20251001-v1:0');
    assert.equal(
      cloudAdmitName(m, new Set(['claude-haiku-4-5', 'claude-haiku-4-5-bedrock', 'us.anthropic.claude-haiku-4-5-20251001-v1:0'])),
      'claude-haiku-4-5-bedrock-2',
    );
    assert.equal(cloudAdmitName(model({ provider: 'vertex-gemini', suggestedFriendlyName: 'gemini-2.5-pro' }), new Set(['gemini-2.5-pro'])), 'gemini-2.5-pro-vertex');
  });

  it('admits by provider and region with no vendor or key', () => {
    const req = cloudAdmitRequest(model({ id: 'gemini-2.5-flash', provider: 'vertex-gemini', region: 'us-east1' }), 'gemini-2.5-flash', { input: 0.3, output: 2.5 });
    assert.deepEqual(req, { name: 'gemini-2.5-flash', id: 'gemini-2.5-flash', provider: 'vertex-gemini', region: 'us-east1', price: { inputPerMTok: 0.3, outputPerMTok: 2.5 } });
    assert.equal('vendorId' in req, false);
  });
});

describe('cloudModelAlreadyAdmitted (GAP-461)', () => {
  const m = { id: 'us.anthropic.claude-sonnet-5-5', provider: 'bedrock-converse' as const, region: 'us-east-1' };
  it('is true when the catalog has the same provider, model id and region under any name', () => {
    assert.equal(cloudModelAlreadyAdmitted(m, [{ id: m.id, provider: m.provider, region: m.region, credentialMode: 'api-key' }]), true);
  });
  it('is false for another region, another provider, or a subscription entry', () => {
    assert.equal(cloudModelAlreadyAdmitted(m, [{ id: m.id, provider: m.provider, region: 'us-west-2' }]), false);
    assert.equal(cloudModelAlreadyAdmitted(m, [{ id: m.id, provider: 'vertex-anthropic', region: m.region }]), false);
    assert.equal(cloudModelAlreadyAdmitted(m, [{ id: m.id, provider: m.provider, region: m.region, credentialMode: 'subscription' }]), false);
  });
});
