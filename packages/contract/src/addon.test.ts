import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { addonOAuthClientId, validateAddon } from './addon.js';

const image = `ghcr.io/example/portal@sha256:${'a'.repeat(64)}`;

describe('§6.20 AS2, AS4 add-on spec: pinned image, plain settings, no secret', () => {
  it('an add-on with a pinned image and plain settings is valid, with defaults', () => {
    const v = validateAddon('fleet', { image, settings: { PORTAL_TITLE: 'Fleet' } });
    assert.equal(v.ok, true);
    if (v.ok) {
      assert.equal(v.value.port, 8080);
      assert.deepEqual(v.value.egress, { routes: [] });
      assert.equal(v.value.healthPath, '/healthz');
    }
  });

  it('a mutable tag is refused', () => {
    const v = validateAddon('fleet', { image: 'ghcr.io/example/portal:latest' });
    assert.equal(v.ok, false);
    if (!v.ok) assert.equal(v.errors[0].field, 'image');
  });

  it('reserved and malformed names are refused', () => {
    for (const name of ['api', 'ui', 'bff', 'lens', 'login', 'mcp', 'Fleet', 'f', 'fleet-', '../x']) {
      const v = validateAddon(name, { image });
      assert.equal(v.ok, false, name);
      if (!v.ok) assert.ok(v.errors.some((e) => e.field === 'name'), name);
    }
  });

  it('a setting may not hold a secret or set a factory variable', () => {
    const cases: Array<Record<string, string>> = [
      { GITHUB_TOKEN: 'x' },
      { API_KEY: 'x' },
      { NOTE: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789' }, // secret-scan:allow (test fixture)
      { NOTE: 'fk_live_123' },
      { NOTE: '-----BEGIN RSA PRIVATE KEY-----\nabc' }, // secret-scan:allow (test fixture)
      { FACTORY_URL: 'http://evil' },
      { ADDON_OAUTH_CLIENT_ID: 'mcp-claude' }, // AS5: the factory sets the add-on's client id
      { HTTPS_PROXY: 'http://evil' },
      { DATABASE_URL: 'postgres://u:pw@db:5432/x' },
      { FLEET_KEY: 'opaque' },
      { no_proxy: '*' },
      { ALL_PROXY: 'http://evil' },
      { 'bad-name': 'x' },
    ];
    for (const settings of cases) assert.equal(validateAddon('fleet', { image, settings }).ok, false, JSON.stringify(settings));
  });

  it('AS5: a setting cannot name the add-on\'s sign-in client, which the factory sets as addon-<name>', () => {
    assert.equal(validateAddon('fleet', { image, settings: { ADDON_OAUTH_CLIENT_ID: 'mcp-claude' } }).ok, false);
    assert.equal(addonOAuthClientId('fleet'), 'addon-fleet');
  });

  it('unknown fields are refused', () => {
    assert.equal(validateAddon('fleet', { image, secrets: ['x'] }).ok, false);
  });
});
