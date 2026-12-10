import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { emptyForm, formFor, providerFromForm, redirectUri, withoutProvider } from './sign-in-providers-model.js';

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
  });
});
