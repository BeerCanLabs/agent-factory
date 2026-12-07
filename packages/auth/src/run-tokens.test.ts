import { generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decodeJwt, decodeProtectedHeader, SignJWT } from 'jose';
import { loadAsKeySet, publicJwksOf } from './as-keys.js';
import {
  RUN_TOKEN_AUDIENCE,
  RUN_TOKEN_TTL_SEC,
  RUN_TOKEN_TYP,
  RunTokens,
  runTokenAlgFromEnv,
  runTokensFromEnv,
} from './index.js';

const HS_SECRET = 'run-token-test-key-0123456789abcdef'; // secret-scan:allow (test fixture)

async function keySet() {
  return loadAsKeySet({
    currentMaterial: pem(),
    currentKid: 'current',
    previousMaterial: pem(),
    previousKid: 'previous',
  });
}

function pem(): string {
  return generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

describe('run token algorithm flag', () => {
  it('defaults to HS256 when FACTORY_RUN_TOKEN_ALG is unset or HS256', () => {
    assert.equal(runTokenAlgFromEnv({}), 'HS256');
    assert.equal(runTokenAlgFromEnv({ FACTORY_RUN_TOKEN_ALG: '' }), 'HS256');
    assert.equal(runTokenAlgFromEnv({ FACTORY_RUN_TOKEN_ALG: 'HS256' }), 'HS256');
  });

  it('accepts ES256 and rejects anything else', () => {
    assert.equal(runTokenAlgFromEnv({ FACTORY_RUN_TOKEN_ALG: 'ES256' }), 'ES256');
    assert.throws(() => runTokenAlgFromEnv({ FACTORY_RUN_TOKEN_ALG: 'RS256' }), /FACTORY_RUN_TOKEN_ALG/);
  });

  it('runTokensFromEnv leaves the flag off unless ES256 is set', async () => {
    const off = runTokensFromEnv({ FACTORY_RUN_TOKEN_KEY: HS_SECRET });
    assert.equal(off.alg, 'HS256');
    const token = await off.mint({ runId: 'run-1', agentId: 'donna' });
    assert.equal(decodeProtectedHeader(token).alg, 'HS256');
    assert.equal((await off.verify(token))?.agentId, 'donna');
  });
});

describe('ES256 run tokens (FACTORY_RUN_TOKEN_ALG=ES256)', () => {
  it('mints with the active AS key: kid, iss, aud, sub = run id, and a 6-hour expiry', async () => {
    const keys = await keySet();
    const tokens = new RunTokens(HS_SECRET, { alg: 'ES256', asKeys: keys, issuer: 'https://auth.example' });
    const token = await tokens.mint({ runId: 'run-9', agentId: 'donna' });
    const header = decodeProtectedHeader(token);
    const payload = decodeJwt(token);
    assert.equal(header.alg, 'ES256');
    assert.equal(header.kid, 'current');
    assert.equal(header.typ, RUN_TOKEN_TYP);
    assert.equal(payload.iss, 'https://auth.example');
    assert.equal(payload.aud, RUN_TOKEN_AUDIENCE);
    assert.equal(payload.sub, 'run-9');
    assert.equal(payload.agent, 'donna');
    assert.equal(payload.exp! - payload.iat!, RUN_TOKEN_TTL_SEC);
    assert.equal(publicJwksOf(keys).keys.some((key) => 'd' in key), false);
    assert.equal(token.includes('BEGIN PRIVATE KEY'), false);
    assert.deepEqual(await tokens.verify(token), { runId: 'run-9', agentId: 'donna' });
  });

  it('verifies a rotated-out key that is still in the JWKS', async () => {
    const keys = await keySet();
    const tokens = new RunTokens(HS_SECRET, { alg: 'ES256', asKeys: keys, issuer: 'https://auth.example' });
    const rotated = await new SignJWT({ agent: 'donna' })
      .setProtectedHeader({ alg: 'ES256', kid: keys.previous!.kid, typ: RUN_TOKEN_TYP })
      .setSubject('run-old')
      .setIssuer('https://auth.example')
      .setAudience(RUN_TOKEN_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(`${RUN_TOKEN_TTL_SEC}s`)
      .sign(keys.previous!.privateKey);
    assert.deepEqual(await tokens.verify(rotated), { runId: 'run-old', agentId: 'donna' });
  });

  it('rejects a wrong audience, an expired token, and an unknown kid', async () => {
    const keys = await keySet();
    const tokens = new RunTokens(HS_SECRET, { alg: 'ES256', asKeys: keys, issuer: 'https://auth.example' });
    const now = Math.floor(Date.now() / 1000);
    const wrongAud = await new SignJWT({ agent: 'donna' })
      .setProtectedHeader({ alg: 'ES256', kid: 'current', typ: RUN_TOKEN_TYP })
      .setSubject('run-9')
      .setIssuer('https://auth.example')
      .setAudience('agent-factory:api')
      .setIssuedAt(now)
      .setExpirationTime(now + 60)
      .sign(keys.current.privateKey);
    const expired = await new SignJWT({ agent: 'donna' })
      .setProtectedHeader({ alg: 'ES256', kid: 'current', typ: RUN_TOKEN_TYP })
      .setSubject('run-9')
      .setIssuer('https://auth.example')
      .setAudience(RUN_TOKEN_AUDIENCE)
      .setIssuedAt(now - 120)
      .setExpirationTime(now - 60)
      .sign(keys.current.privateKey);
    const stranger = await loadAsKeySet({ currentMaterial: pem(), currentKid: 'stranger' });
    const unknownKid = await new SignJWT({ agent: 'donna' })
      .setProtectedHeader({ alg: 'ES256', kid: 'stranger', typ: RUN_TOKEN_TYP })
      .setSubject('run-9')
      .setIssuer('https://auth.example')
      .setAudience(RUN_TOKEN_AUDIENCE)
      .setIssuedAt(now)
      .setExpirationTime(now + 60)
      .sign(stranger.current.privateKey);
    assert.equal(await tokens.verify(wrongAud), null);
    assert.equal(await tokens.verify(expired), null);
    assert.equal(await tokens.verify(unknownKid), null);
  });

  it('accepts an issuer alias and rejects a foreign issuer', async () => {
    const keys = await keySet();
    const tokens = new RunTokens(HS_SECRET, {
      alg: 'ES256',
      asKeys: keys,
      issuer: 'https://auth.example',
      issuerAliases: ['https://alias.example'],
    });
    const now = Math.floor(Date.now() / 1000);
    const sign = (iss: string) =>
      new SignJWT({ agent: 'donna' })
        .setProtectedHeader({ alg: 'ES256', kid: 'current', typ: RUN_TOKEN_TYP })
        .setSubject('run-9')
        .setIssuer(iss)
        .setAudience(RUN_TOKEN_AUDIENCE)
        .setIssuedAt(now)
        .setExpirationTime(now + 60)
        .sign(keys.current.privateKey);
    assert.equal((await tokens.verify(await sign('https://alias.example')))?.runId, 'run-9');
    assert.equal(await tokens.verify(await sign('https://evil.example')), null);
  });

  it('still accepts an HS256 token minted before the switch', async () => {
    const keys = await keySet();
    const hs = new RunTokens(HS_SECRET);
    const es = new RunTokens(HS_SECRET, { alg: 'ES256', asKeys: keys, issuer: 'https://auth.example' });
    const legacy = await hs.mint({ runId: 'run-hs', agentId: 'finley' });
    assert.equal(decodeProtectedHeader(legacy).alg, 'HS256');
    assert.deepEqual(await es.verify(legacy), { runId: 'run-hs', agentId: 'finley' });
  });

  it('with the flag off, an ES256 token is not a run token and mint stays HS256', async () => {
    const keys = await keySet();
    const es = new RunTokens(HS_SECRET, { alg: 'ES256', asKeys: keys, issuer: 'https://auth.example' });
    const off = new RunTokens(HS_SECRET);
    const minted = await es.mint({ runId: 'run-es', agentId: 'donna' });
    assert.equal(await off.verify(minted), null);
    const hs = await off.mint({ runId: 'run-hs', agentId: 'donna' });
    assert.equal(decodeProtectedHeader(hs).alg, 'HS256');
    assert.equal(decodeJwt(hs).sub, 'donna');
    assert.equal(decodeJwt(hs).run, 'run-hs');
  });

  it('does not treat an access token signed by the same AS key as a run token', async () => {
    const keys = await keySet();
    const tokens = new RunTokens(HS_SECRET, { alg: 'ES256', asKeys: keys, issuer: 'https://auth.example' });
    const now = Math.floor(Date.now() / 1000);
    const access = await new SignJWT({ agent: 'donna' })
      .setProtectedHeader({ alg: 'ES256', kid: 'current', typ: 'at+jwt' })
      .setSubject('run-9')
      .setIssuer('https://auth.example')
      .setAudience(RUN_TOKEN_AUDIENCE)
      .setIssuedAt(now)
      .setExpirationTime(now + 60)
      .sign(keys.current.privateKey);
    assert.equal(await tokens.verify(access), null);
  });

  it('refuses to mint ES256 without an AS key set', () => {
    assert.throws(() => new RunTokens(HS_SECRET, { alg: 'ES256' }), /AS signing key set/);
    assert.throws(() => runTokensFromEnv({ FACTORY_RUN_TOKEN_ALG: 'ES256', FACTORY_RUN_TOKEN_KEY: HS_SECRET }), /AS signing key set/);
  });

  it('runTokensFromEnv uses the AS issuer and key set only when the flag is ES256', async () => {
    const keys = await keySet();
    const tokens = runTokensFromEnv(
      {
        FACTORY_RUN_TOKEN_ALG: 'ES256',
        FACTORY_RUN_TOKEN_KEY: HS_SECRET,
        FACTORY_AS_ISSUER: 'https://auth.example/',
        FACTORY_AS_ISSUER_ALIASES: 'https://alias.example',
      },
      keys,
    );
    assert.equal(tokens.alg, 'ES256');
    const token = await tokens.mint({ runId: 'run-env', agentId: 'donna' });
    assert.equal(decodeJwt(token).iss, 'https://auth.example');
    assert.equal(decodeProtectedHeader(token).kid, 'current');
    assert.deepEqual(await tokens.verify(token), { runId: 'run-env', agentId: 'donna' });
  });
});
