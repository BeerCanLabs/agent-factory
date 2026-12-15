// E3-S1: cause mapping for a failed test sign-in.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { causeSentence, classifyCallbackError, classifyProviderResponse, failure, safeHost, SIGN_IN_CAUSES } from './sign-in-causes.js';

describe('sign-in causes', () => {
  it('has five causes, each with its own plain sentence', () => {
    assert.equal(SIGN_IN_CAUSES.length, 5);
    const sentences = SIGN_IN_CAUSES.map((c) => causeSentence(c, 'example.com'));
    assert.equal(new Set(sentences).size, 5);
  });

  it('names the refused host, and only a valid host', () => {
    assert.match(failure('provider_host_refused', 'example.com').message, /example\.com/);
    assert.equal(failure('provider_host_refused', 'example.com').host, 'example.com');
    assert.equal(failure('provider_host_refused', 'https://evil/?token=abc').host, undefined);
    assert.equal(safeHost('a b'), undefined);
    assert.equal(failure('consent_needed', 'example.com').host, undefined);
  });

  it('maps an egress refusal to provider_host_refused with the host', () => {
    const f = classifyProviderResponse(403, { ok: false, error: 'host_not_allowed', host: 'example.com' });
    assert.deepEqual([f?.cause, f?.host], ['provider_host_refused', 'example.com']);
  });

  it('maps Entra consent responses to consent_needed', () => {
    assert.equal(classifyProviderResponse(400, { error: 'consent_required' })?.cause, 'consent_needed');
    assert.equal(classifyProviderResponse(400, { error: 'invalid_grant', error_description: 'AADSTS65001: The user has not consented' })?.cause, 'consent_needed');
    assert.equal(classifyCallbackError('access_denied', 'AADSTS65001: consent').cause, 'consent_needed');
  });

  it('maps other failed exchanges to token_exchange_failed, and good responses to nothing', () => {
    assert.equal(classifyProviderResponse(400, { error: 'invalid_grant' })?.cause, 'token_exchange_failed');
    assert.equal(classifyCallbackError('server_error').cause, 'token_exchange_failed');
    assert.equal(classifyProviderResponse(200, { access_token: 'x' }), undefined);
    assert.equal(classifyProviderResponse(404, {}, 'discovery'), undefined);
  });

  it('never copies a response body into the result', () => {
    const f = classifyProviderResponse(400, { error: 'invalid_grant', access_token: 'SECRETVALUE', error_description: 'code=SECRETCODE' });
    assert.ok(!JSON.stringify(f).includes('SECRET'));
  });
});
