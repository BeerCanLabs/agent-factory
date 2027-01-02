import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { StoredModel } from '../api/types.js';
import { capabilityLabels, capabilityText, filterModels, nextSort, sortModels } from './models-catalog-model.js';

const row = ( partial: Partial<StoredModel> & Pick<StoredModel, 'name' | 'provider' | 'id'>): StoredModel => ({
  admittedAt: '2026-10-17T00:00:00.000Z',
  ...partial,
});

const catalog: StoredModel[] = [
  row({ name: 'gemini-3.1-pro-preview', provider: 'gemini', id: 'gemini-3.1-pro-preview', vendorId: 'gemini', price: { inputPerMTok: 2, outputPerMTok: 12 }, capabilities: { known: true, capabilities: ['text', 'vision', 'reasoning', 'tools'] } }),
  row({ name: 'gemini-3-pro-image', provider: 'gemini', id: 'gemini-3-pro-image', vendorId: 'gemini', price: { inputPerMTok: 2, outputPerMTok: 120 }, capabilities: { known: true, capabilities: ['images'] } }),
  row({ name: 'grok-imagine-image-2.0-grok-sub', provider: 'xai', id: 'grok-imagine-image', vendorId: 'xai', credentialMode: 'subscription', subscription: true, connection: 'sub_xai', connectionName: "Dale's Grok Subscription", price: { inputPerMTok: 0, outputPerMTok: 0 }, capabilities: { known: true, capabilities: ['images'] } }),
  row({ name: 'grok-4.7', provider: 'xai', id: 'grok-4.7', vendorId: 'xai', price: { inputPerMTok: 3, outputPerMTok: 15 }, capabilities: { known: true, capabilities: ['text', 'vision', 'reasoning', 'tools'] } }),
  row({ name: 'some-custom-model', provider: 'custom', id: 'some-custom-model', vendorId: 'custom', price: { inputPerMTok: 1, outputPerMTok: 3 }, capabilities: { known: false, capabilities: [] } }),
];

describe('AI models sorting and capability filter', () => {
  it('shows unknown when the factory cannot tell', () => {
    assert.deepEqual(capabilityLabels(catalog[4]), ['unknown']);
    assert.deepEqual(capabilityLabels(catalog[0]), ['text', 'vision', 'reasoning', 'tools']);
    assert.match(capabilityText(catalog[1]), /Makes images/);
  });

  it('sorts by provider across the full table and keeps a subscription beside the same provider', () => {
    const names = sortModels(catalog, 'provider', 'asc').map((m) => m.name);
    const xai = names.filter((n) => n.startsWith('grok'));
    assert.deepEqual(xai, ['grok-4.7', 'grok-imagine-image-2.0-grok-sub']);
    assert.ok(names.indexOf('gemini-3.1-pro-preview') < names.indexOf('grok-4.7'));
  });

  it('reverses when the same heading is chosen again', () => {
    assert.deepEqual(nextSort('provider', 'asc', 'provider'), { key: 'provider', dir: 'desc' });
    const desc = sortModels(catalog, 'provider', 'desc').map((m) => m.vendorId);
    assert.equal(desc[0], 'xai');
  });

  it('sorts by input price then output price, with $0 subscription rows together', () => {
    const names = sortModels(catalog, 'price', 'asc').map((m) => m.name);
    assert.equal(names[0], 'grok-imagine-image-2.0-grok-sub');
    assert.ok(names.indexOf('some-custom-model') < names.indexOf('gemini-3.1-pro-preview'));
    assert.ok(names.indexOf('gemini-3.1-pro-preview') < names.indexOf('gemini-3-pro-image'));
  });

  it('sorts by capabilities and puts unknown last', () => {
    const names = sortModels(catalog, 'capabilities', 'asc').map((m) => m.name);
    assert.equal(names.at(-1), 'some-custom-model');
  });

  it('filters to one capability and keeps search working with that filter', () => {
    const images = filterModels(catalog, '', 'images').map((m) => m.name).sort();
    assert.deepEqual(images, ['gemini-3-pro-image', 'grok-imagine-image-2.0-grok-sub']);
    const searched = filterModels(catalog, 'grok', 'images').map((m) => m.name);
    assert.deepEqual(searched, ['grok-imagine-image-2.0-grok-sub']);
    const tools = filterModels(catalog, 'gemini', 'tools').map((m) => m.name);
    assert.deepEqual(tools, ['gemini-3.1-pro-preview']);
  });
});
