import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { requirementsFor, hostsForProvider, redirectUriFor, allRequirements } from './provider-requirements.js';

describe('provider requirements (E3-S5)', () => {
  it('entra: redirect URI, scopes and tenant admin consent', () => {
    const r = requirementsFor('entra')!;
    assert.equal(redirectUriFor('entra', 'https://factory.example.com/'), 'https://factory.example.com/api/v1/auth/entra/callback');
    assert.ok(r.scopes.includes('openid'));
    assert.equal(r.adminConsent.required, true);
  });
  it('generic OIDC issuer yields the issuer host once (discovery and token)', () => {
    assert.deepEqual(hostsForProvider({ id: 'oidc', issuer: 'https://idp.example.com' }), ['idp.example.com']);
  });
  it('fixed hosts for entra, google, github', () => {
    assert.ok(hostsForProvider({ id: 'entra', tenant: 't.example.com' }).includes('login.microsoftonline.com'));
    assert.ok(hostsForProvider({ id: 'google' }).includes('oauth2.googleapis.com'));
    assert.ok(hostsForProvider({ id: 'github' }).includes('api.github.com'));
  });
  it('unknown type: empty, no error', () => {
    assert.equal(requirementsFor('nope'), undefined);
    assert.equal(requirementsFor('constructor'), undefined);
    assert.deepEqual(hostsForProvider({ id: 'nope', issuer: 'https://x.example.com' }), []);
  });
  it('meta and cloudflare have requirements; cloudflare hosts include the team domain', () => {
    assert.equal(requirementsFor('meta')!.redirectPath, '/api/v1/auth/meta/callback');
    assert.ok(hostsForProvider({ id: 'meta' }).includes('graph.facebook.com'));
    assert.equal(requirementsFor('cloudflare')!.redirectPath, '/api/v1/auth/cloudflare/callback');
    assert.deepEqual(hostsForProvider({ id: 'cloudflare', issuer: 'https://team.example.com' }), ['team.example.com']);
  });
  it('carries no secret', () => {
    assert.ok(!/secret|password|private/i.test(Object.keys(allRequirements()[0]).join(' ')));
    assert.ok(!/client_?secret|BEGIN /i.test(JSON.stringify(allRequirements().map((r) => ({ ...r, adminConsent: r.adminConsent.required })))));
  });
});
