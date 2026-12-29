import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { addonActionIssue, addonDeclarationSchema, addonGrantsIssue, addonOAuthClientId, addonOfRoute, addonRoute, addonUrlVariable, isAddonHost, validateAddon } from './addon.js';
import { estimateFactoryEcsHeadroomBytes } from './ecs-env-budget.js';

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

describe('§6.20 AS6 an agent\'s grant at an add-on (GAP-540)', () => {
  const ok = { method: 'POST', path: '/api/reviews/{id}', hold: false };

  it('a route names one add-on, and never a reserved or malformed one', () => {
    assert.equal(addonRoute('fleet'), 'addon:fleet');
    assert.equal(addonOfRoute('addon:fleet'), 'fleet');
    for (const r of ['fleet', 'addon:', 'addon:api', 'addon:Fleet', 'addon:../x', 'addon:fleet/x', 'Addon:fleet']) assert.equal(addonOfRoute(r), undefined, r);
  });

  it('an action is a method and a path of plain segments; no wildcard, query, encoding or dot segment', () => {
    for (const path of ['/', '/api', '/api/products/{id}/reviews', '/a.b/c_d~e-f']) assert.equal(addonActionIssue('GET', path), undefined, path);
    for (const path of ['', 'api', '/api/', '//api', '/api/*', '/api/**', '/api?x=1', '/api#x', '/api/%2e', '/api/..', '/./api', '/api/v{id}', '/api/{}', '/api\\x', '/api/{a b}', `/${'x'.repeat(512)}`]) {
      assert.ok(addonActionIssue('GET', path), path);
    }
    for (const method of ['get', 'CONNECT', 'TRACE', '*', '', undefined]) assert.ok(addonActionIssue(method, '/api'), String(method));
  });

  it('a grant says whether a person approves each action, and lists each once', () => {
    assert.equal(addonGrantsIssue({}), undefined);
    assert.equal(addonGrantsIssue({ fleet: { actions: [ok] } }), undefined);
    const bad: unknown[] = [
      null, [], 'fleet',
      { api: { actions: [ok] } },
      { fleet: [ok] },
      { fleet: { actions: [] } },
      { fleet: { actions: [ok], hosts: ['x'] } },
      { fleet: { actions: [{ method: 'POST', path: '/api' }] } },
      { fleet: { actions: [{ ...ok, hold: 'no' }] } },
      { fleet: { actions: [{ ...ok, note: 'x' }] } },
      { fleet: { actions: [{ ...ok, path: '/api/*' }] } },
      { fleet: { actions: [ok, { ...ok, path: '/api/reviews/{review}', hold: true }] } },
      { fleet: { actions: Array.from({ length: 201 }, (_, i) => ({ ...ok, path: `/a${i}` })) } },
    ];
    for (const b of bad) assert.ok(addonGrantsIssue(b), JSON.stringify(b)?.slice(0, 80));
  });

  it('a cartridge declares actions; one it leaves unmarked is not held by the declaration', () => {
    const d = addonDeclarationSchema.safeParse({ fleet: { actions: [{ method: 'GET', path: '/api' }] } });
    assert.deepEqual(d.success && d.data, { fleet: { actions: [{ method: 'GET', path: '/api', hold: false }] } });
    for (const b of [{ api: { actions: [ok] } }, { fleet: { actions: [] } }, { fleet: { actions: [{ ...ok, path: '/*' }] } }, { fleet: { actions: [ok], hosts: [] } }]) assert.equal(addonDeclarationSchema.safeParse(b).success, false, JSON.stringify(b));
  });

  it('knows an add-on\'s own address in every form it is written', () => {
    for (const h of ['factory-addon-fleet', 'FACTORY-ADDON-fleet.factory.internal', '*.factory-addon-fleet', ' factory-addon-x ', 'factory-dev-addon-fleet-123.us-central1.run.app', 'Factory-Dev-addon-fleet-x1-uc.a.run.app.']) assert.equal(isAddonHost(h), true, h);
    for (const h of ['factory.example', 'my-factory-addon-fleet.example', 'addon', 'factory-dev-cp-123.us-central1.run.app', 'x-addon-fleet.us-central1.run.app.example']) assert.equal(isAddonHost(h), false, h);
  });

  it('names the address variable, which counts towards the run\'s environment limit', () => {
    assert.equal(addonUrlVariable('fleet-portal'), 'FACTORY_ADDON_FLEET_PORTAL_URL');
    assert.ok(estimateFactoryEcsHeadroomBytes({ addons: ['fleet'] }) > estimateFactoryEcsHeadroomBytes({}) + 'FACTORY_ADDON_FLEET_URL'.length);
  });
});
