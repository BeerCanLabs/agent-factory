import { ApiError } from '../api/client.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { GroupMapping } from '../api/client.js';
import { NO_EXTRA_REQUIREMENTS, entraConsentRequest, needsEntraConsent, requirementsView, emptyForm, formFor, providerFromForm, redirectUri, withoutProvider, withMapping, saveMappings } from './sign-in-providers-model.js';

describe('#944 sign-in providers model', () => {
  it('builds each kind and catches the obvious', () => {
    assert.deepEqual(providerFromForm({ ...emptyForm('google'), clientId: ' cid ', allowedDomains: 'Example.com, example.com other.org' }), { ok: true, provider: { id: 'google', clientId: 'cid', allowedDomains: ['example.com', 'other.org'] } });
    assert.equal(providerFromForm(emptyForm('google')).ok, false);
    assert.equal(providerFromForm({ ...emptyForm('oidc'), clientId: 'c', issuer: 'http://idp' }).ok, false);
    assert.deepEqual(providerFromForm({ ...emptyForm('entra'), clientId: 'c', tenant: 'contoso.com' }), { ok: true, provider: { id: 'entra', clientId: 'c', tenant: 'contoso.com' } });
    assert.equal(providerFromForm({ ...emptyForm('entra'), clientId: 'c' }).ok, false);
  });

  it('edits a live provider without its secret reference, removes by id, and shows the callback', () => {
    const live = { id: 'oidc' as const, clientId: 'c', issuer: 'https://idp', clientSecretRef: 'IDP_OIDC_CLIENT_SECRET', allowedDomains: ['a.com'] };
    assert.deepEqual(formFor(live), { kind: 'oidc', clientId: 'c', issuer: 'https://idp', tenant: '', allowedDomains: 'a.com' });
    assert.deepEqual(withoutProvider([live, { id: 'google', clientId: 'g' }], 'oidc'), [{ id: 'google', clientId: 'g' }]);
    assert.equal(redirectUri('https://auth.example.com/', 'google'), 'https://auth.example.com/api/v1/auth/google/callback');
    assert.deepEqual(
      requirementsView('google', ['https://auth.example.com', 'https://factory.example.com']).redirectUris,
      ['https://auth.example.com/api/v1/auth/google/callback', 'https://factory.example.com/api/v1/auth/google/callback'],
    );
  });
});

describe('E2-S4 group mappings', () => {
  it('adds g1 as admin and saves through the mapping route, then lists it', async () => {
    const next = withMapping([], ' g1 ', 'admin');
    assert.deepEqual(next, { ok: true, mappings: [{ group: 'g1', role: 'admin' }] });
    const calls: unknown[] = [];
    const out = await saveMappings(async (p, m) => { calls.push([p, m]); return { mappings: m }; }, 'oidc', (next as { ok: true; mappings: GroupMapping[] }).mappings);
    assert.deepEqual(calls, [['oidc', [{ group: 'g1', role: 'admin' }]]]);
    assert.deepEqual(out, { ok: true, mappings: [{ group: 'g1', role: 'admin' }] });
  });
  it('a 403 becomes the error message to show', async () => {
    const out = await saveMappings(async () => { throw new ApiError('forbidden', 403, { error: 'forbidden' }); }, 'oidc', []);
    assert.deepEqual(out, { ok: false, error: "Couldn't save the group mappings. You don't have permission to do this. Ask an admin for access." });
  });
  it('needs a group name', () => assert.equal(withMapping([], ' ', 'viewer').ok, false));
});

describe('E3-S6 requirements and Entra consent', () => {
  it('the Entra form lists redirect URI, scopes and hosts to allow', () => {
    const r = requirementsView('entra', 'https://auth.example.com/', undefined);
    assert.equal(r.redirectUri, 'https://auth.example.com/api/v1/auth/entra/callback');
    assert.deepEqual(r.scopes, ['openid', 'email', 'profile']);
    assert.deepEqual(r.hosts, ['login.microsoftonline.com', 'graph.microsoft.com']);
  });
  it('an issuer-based provider adds the issuer host', () => {
    assert.deepEqual(requirementsView('oidc', '', 'https://idp.example.com/x').hosts, ['idp.example.com']);
  });
  it('consent_needed for Entra gives the permission and request text', () => {
    assert.equal(needsEntraConsent('entra', 'consent_needed'), true);
    assert.equal(needsEntraConsent('google', 'consent_needed'), false);
    assert.equal(needsEntraConsent('entra', 'token_exchange_failed'), false);
    const c = entraConsentRequest('app-1', 'example.com');
    assert.match(c.permission, /openid, email, profile/);
    assert.match(c.text, /app-1/);
    assert.match(c.text, /example\.com/);
  });
  it('a provider with no extra requirements says so', () => {
    assert.deepEqual(requirementsView('google', '').extra, []);
    assert.equal(NO_EXTRA_REQUIREMENTS, 'No extra requirements.');
  });
});
