import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import type http from 'node:http';
import { loadAsKeySet } from '@beercanlabs/factory-auth';
import {
  EPHEMERAL_AS_KEY_WARNING,
  allowedIssuerOrigins,
  DEVICE_AUTHORIZATION_GRANT,
  buildAsMetadata,
  logAsKeyStartupNotice,
  resolveAsIssuer,
} from './as-discovery.js';

function req(host: string, proto = 'https'): http.IncomingMessage {
  return { headers: { host, 'x-forwarded-proto': proto } } as http.IncomingMessage;
}

describe('resolveAsIssuer and AS metadata (front-door Phase 1 Slice 1)', () => {
  it('uses the request origin when it is the primary issuer or an alias', () => {
    const state = {
      asIssuer: 'https://auth.example.com',
      asIssuerAliases: ['https://factory-dashboard.example.com'],
      loginBaseUrl: 'https://login-should-not-win.example.com',
      publicBaseUrl: 'https://public-should-not-win.example.com',
    };
    assert.equal(resolveAsIssuer(state, req('auth.example.com')), 'https://auth.example.com');
    assert.equal(resolveAsIssuer(state, req('factory-dashboard.example.com')), 'https://factory-dashboard.example.com');
    assert.equal(resolveAsIssuer(state, req('other.example.com')), 'https://auth.example.com');
    assert.deepEqual(allowedIssuerOrigins(state), [
      'https://auth.example.com',
      'https://factory-dashboard.example.com',
    ]);
  });

  it('falls back to loginBaseUrl, then publicBaseUrl, then the request host, then localhost', () => {
    assert.equal(resolveAsIssuer({ loginBaseUrl: 'https://login.example.com/' }), 'https://login.example.com');
    assert.equal(resolveAsIssuer({ publicBaseUrl: 'https://factory.test/' }), 'https://factory.test');
    assert.equal(resolveAsIssuer({}, req('127.0.0.1:8080', 'http')), 'http://127.0.0.1:8080');
    assert.equal(resolveAsIssuer({}), 'http://localhost');
  });

  it('buildAsMetadata is internally consistent and advertises ES256 + jwks_uri', () => {
    const meta = buildAsMetadata('https://auth.example.com/');
    assert.equal(meta.issuer, 'https://auth.example.com');
    assert.equal(meta.jwks_uri, 'https://auth.example.com/jwks');
    assert.equal(meta.authorization_endpoint, 'https://auth.example.com/authorize');
    assert.equal(meta.device_authorization_endpoint, 'https://auth.example.com/device_authorization');
    assert.equal(meta.token_endpoint, 'https://auth.example.com/token');
    assert.deepEqual(meta.grant_types_supported, ['authorization_code', 'refresh_token', DEVICE_AUTHORIZATION_GRANT]);
    assert.deepEqual(meta.id_token_signing_alg_values_supported, ['ES256']);
    assert.deepEqual(meta.subject_types_supported, ['public']);
    assert.deepEqual(meta.code_challenge_methods_supported, ['S256']);
  });

  it('logAsKeyStartupNotice logs error without duplicate warning in prod, warning only outside prod, and nothing when durable', async () => {
    const ephemeral = await loadAsKeySet({ allowEphemeral: true });

    const prodCalls: { warns: string[]; errors: string[] } = { warns: [], errors: [] };
    logAsKeyStartupNotice(
      { FACTORY_SECRETS_AWS_PREFIX: 'factory/prod/' },
      ephemeral,
      { warn: (m) => prodCalls.warns.push(m), error: (m) => prodCalls.errors.push(m) },
    );
    assert.equal(prodCalls.warns.length, 0);
    assert.equal(prodCalls.errors.length, 1);
    assert.match(prodCalls.errors[0]!, /^\[control-plane\] FACTORY_AS_SIGNING_KEY is unset in prod/);
    assert.match(prodCalls.errors[0]!, /Set FACTORY_AS_SIGNING_KEY_SECRET to FACTORY_AS_SIGNING_KEY\./);

    const devCalls: { warns: string[]; errors: string[] } = { warns: [], errors: [] };
    logAsKeyStartupNotice(
      { FACTORY_SECRETS_AWS_PREFIX: 'factory/dev/' },
      ephemeral,
      { warn: (m) => devCalls.warns.push(m), error: (m) => devCalls.errors.push(m) },
    );
    assert.deepEqual(devCalls.warns, [EPHEMERAL_AS_KEY_WARNING]);
    assert.equal(devCalls.errors.length, 0);

    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const durable = await loadAsKeySet({ currentMaterial: pem, currentKid: 'durable' });
    const durableCalls: { warns: string[]; errors: string[] } = { warns: [], errors: [] };
    logAsKeyStartupNotice(
      { FACTORY_SECRETS_AWS_PREFIX: 'factory/prod/' },
      durable,
      { warn: (m) => durableCalls.warns.push(m), error: (m) => durableCalls.errors.push(m) },
    );
    assert.equal(durableCalls.warns.length, 0);
    assert.equal(durableCalls.errors.length, 0);
  });
});
