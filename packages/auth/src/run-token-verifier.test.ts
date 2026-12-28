// DESIGN_AUTHORITY.md §6.12 A2, §6.3.2 S1 (GAP-524): a service that only checks run tokens holds no key that can make one.
import { generateKeyPairSync } from 'node:crypto';
import http from 'node:http';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT } from 'jose';
import { loadAsKeySet, publicJwksOf } from './as-keys.js';
import { JWKS_FRESH_MS, JWKS_RETRY_MS, PublicRunTokenVerifier, RUN_TOKEN_AUDIENCE, RUN_TOKEN_TYP, RunTokens, publicRunTokenVerifier, runTokenVerifierFromEnv, runTokensFromEnv } from './index.js';

const SHARED = 'run-token-verifier-shared-key-0123456789'; // secret-scan:allow (test fixture)
const pem = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const run = { runId: 'run-1', agentId: 'donna' };
const es = (asKeys: Awaited<ReturnType<typeof loadAsKeySet>>) => new RunTokens(undefined, { alg: 'ES256', asKeys, issuer: 'https://auth.example' });

describe('A2 S1: run tokens checked with the public key alone', () => {
  it('d5.1: verifies a token with only the published key set, and has nothing to make one with', async () => {
    const keys = await loadAsKeySet({ currentMaterial: pem(), currentKid: 'k1' });
    const published = publicJwksOf(keys);
    assert.ok(published.keys.every((k) => !('d' in k)));
    const v = new PublicRunTokenVerifier({ fetchJwks: async () => published });
    assert.deepEqual(await v.verify(await es(keys).mint(run)), run);
    assert.equal('mint' in v, false);
    assert.equal(await v.verify(await new RunTokens(SHARED).mint(run)), null, 'the older kind is refused');
    // What a holder of the public key could try: use it as if it were a shared one.
    const forged = await new SignJWT({ run: 'run-1' }).setProtectedHeader({ alg: 'HS256', typ: RUN_TOKEN_TYP, kid: 'k1' }).setSubject('donna').setIssuer('agent-factory').setAudience(RUN_TOKEN_AUDIENCE).setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode(JSON.stringify(published.keys[0])));
    assert.equal(await v.verify(forged), null);
  });

  it('refuses other token types, audiences, strangers and nonsense', async () => {
    const keys = await loadAsKeySet({ currentMaterial: pem(), currentKid: 'k1' });
    const v = new PublicRunTokenVerifier({ fetchJwks: async () => publicJwksOf(keys) });
    const sign = (over: { typ?: string; aud?: string; exp?: string; kid?: string }) =>
      new SignJWT({ agent: 'donna' }).setProtectedHeader({ alg: 'ES256', kid: over.kid ?? 'k1', typ: over.typ ?? RUN_TOKEN_TYP }).setSubject('run-1').setAudience(over.aud ?? RUN_TOKEN_AUDIENCE).setIssuedAt().setExpirationTime(over.exp ?? '1h').sign(keys.current.privateKey);
    assert.deepEqual(await v.verify(await sign({})), run);
    for (const bad of [{ typ: 'at+jwt' }, { aud: 'agent-factory:api' }, { exp: '-1m' }, { kid: 'k2' }]) assert.equal(await v.verify(await sign(bad)), null, JSON.stringify(bad));
    const stranger = await loadAsKeySet({ currentMaterial: pem(), currentKid: 'k1' });
    assert.equal(await v.verify(await es(stranger).mint(run)), null, 'the same key id, another key');
    for (const bad of [undefined, '', 'x', 'a.b.c']) assert.equal(await v.verify(bad), null);
  });

  it('from the switch on only the new kind is accepted, before it only the old one, on both sides', async () => {
    const keys = await loadAsKeySet({ currentMaterial: pem(), currentKid: 'k1' });
    const off = { FACTORY_RUN_TOKEN_KEY: SHARED };
    const on = { FACTORY_RUN_TOKEN_KEY: SHARED, FACTORY_RUN_TOKEN_ALG: 'ES256' };
    const before = await runTokensFromEnv(off, keys).mint(run);
    const after = await runTokensFromEnv(on, keys).mint(run);
    assert.deepEqual([await runTokensFromEnv(off, keys).verify(before), await runTokensFromEnv(off, keys).verify(after)], [run, null]);
    assert.deepEqual([await runTokensFromEnv(on, keys).verify(before), await runTokensFromEnv(on, keys).verify(after)], [null, run]);
    assert.deepEqual([await runTokenVerifierFromEnv('http://127.0.0.1:9', off).verify(before), await runTokenVerifierFromEnv('http://127.0.0.1:9', off).verify(after)], [run, null]);
    assert.equal(await runTokenVerifierFromEnv('http://127.0.0.1:9', on).verify(before), null);
    assert.equal(runTokensFromEnv({ FACTORY_RUN_TOKEN_ALG: 'ES256' }, keys).ephemeral, false, 'a permanent signing key outlives a restart without the shared key');
    assert.equal('mint' in runTokenVerifierFromEnv('http://127.0.0.1:9', { FACTORY_RUN_TOKEN_ALG: 'ES256' }), false, 'after the switch it needs no key');
    assert.throws(() => runTokenVerifierFromEnv('http://127.0.0.1:9', {}), /FACTORY_RUN_TOKEN_KEY is required/);
  });

  it('refuses to make public-key tokens with a signing key that a restart would lose', async () => {
    const temporary = await loadAsKeySet({});
    assert.equal(temporary.ephemeral, true);
    assert.throws(() => runTokensFromEnv({ FACTORY_RUN_TOKEN_ALG: 'ES256' }, temporary), /permanent signing key/);
    assert.equal(runTokensFromEnv({ FACTORY_RUN_TOKEN_KEY: SHARED }, temporary).alg, 'HS256');
  });

  it('reads the key set once for many tokens, again for a new key, and keeps the last good one', async () => {
    let t = 0;
    let reads = 0;
    let up = true;
    const first = await loadAsKeySet({ currentMaterial: pem(), currentKid: 'k1' });
    const secondPem = pem();
    const second = await loadAsKeySet({ currentMaterial: secondPem, currentKid: 'k2' });
    let set = publicJwksOf(first);
    const v = new PublicRunTokenVerifier({ now: () => t, fetchJwks: async () => { reads++; if (!up) throw new Error('down'); return set; } });
    const token = await es(first).mint(run);
    assert.deepEqual(await Promise.all([1, 2, 3].map(() => v.verify(token))), [run, run, run]);
    assert.equal(reads, 1);
    t = JWKS_FRESH_MS + 1;
    up = false;
    assert.deepEqual(await v.verify(token), run, 'the control plane is restarting');
    assert.equal(reads, 2);
    const next = await es(second).mint(run);
    for (let i = 0; i < 20; i++) assert.equal(await v.verify(next), null);
    assert.equal(reads, 2, 'unknown keys do not cause a read each');
    up = true;
    set = { keys: [...publicJwksOf(second).keys, ...publicJwksOf(first).keys] };
    t += JWKS_RETRY_MS;
    assert.deepEqual([await v.verify(next), await v.verify(token)], [run, run]);
    assert.equal(reads, 3);
  });

  it('reads /jwks from the control plane it is given', async () => {
    const keys = await loadAsKeySet({ currentMaterial: pem(), currentKid: 'k1' });
    const paths: string[] = [];
    const cp = http.createServer((q, r) => { paths.push(q.url ?? ''); r.setHeader('content-type', 'application/json'); r.end(JSON.stringify(publicJwksOf(keys))); });
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    try {
      const v = publicRunTokenVerifier(`http://127.0.0.1:${(cp.address() as { port: number }).port}`);
      assert.deepEqual(await v.verify(await es(keys).mint(run)), run);
      assert.deepEqual(paths, ['/jwks']);
    } finally {
      cp.close();
    }
  });
});
