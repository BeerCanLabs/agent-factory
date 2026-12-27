// §6.20 AS6: run tokens, access tokens and add-on assertions never stand in for each other, though one key signs all three.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT, decodeJwt, decodeProtectedHeader } from 'jose';
import { ADDON_ASSERTION_TYP, RUN_TOKEN_AUDIENCE, RUN_TOKEN_TYP, RunTokens, addonAssertionIssuer, loadAsKeySet, mintAddonAssertion, publicJwksOf, signAccessToken, verifyAccessToken, verifyAddonAssertion } from './index.js';
import { verifyPublicRunToken } from './run-token-verifier.js';

const ISS = 'https://factory.example.test';
const who = { agentId: 'acme-rev', runId: 'run-1', addon: 'fleet', issuer: ISS };
const SHARED = 'test-run-token-key-test-run-token-key';

describe('AS6 the factory signs for an agent at one add-on', async () => {
  const keys = await loadAsKeySet({});
  const jwks = publicJwksOf(keys);
  const expect = { addon: 'fleet', issuer: ISS };
  const signed = (typ: string, aud: string, extra: Record<string, unknown> = {}) =>
    new SignJWT({ run_id: 'run-1', agent: 'acme-rev', scope: 'factory:read', client_id: 'c', ...extra }).setProtectedHeader({ alg: 'ES256', kid: keys.current.kid, typ }).setSubject('acme-rev').setIssuer(ISS).setAudience(aud).setJti('j').setIssuedAt().setExpirationTime('60s').sign(keys.current.privateKey);

  it('AS6: names the agent, the run and the add-on, for 60 seconds, with a new id each time', async () => {
    const a = await mintAddonAssertion(keys, who);
    const b = await mintAddonAssertion(keys, who);
    assert.notEqual(a.jti, b.jti);
    assert.deepEqual(decodeProtectedHeader(a.assertion), { alg: 'ES256', kid: keys.current.kid, typ: ADDON_ASSERTION_TYP });
    const c = decodeJwt(a.assertion);
    assert.deepEqual({ ...c, iat: 0, exp: c.exp! - c.iat! }, { iss: ISS, aud: 'addon:fleet', sub: 'acme-rev', run_id: 'run-1', jti: a.jti, iat: 0, exp: 60 });
    assert.deepEqual(await verifyAddonAssertion(a.assertion, jwks, expect), { agentId: 'acme-rev', runId: 'run-1', jti: a.jti });
  });

  it('AS6: is refused by another add-on, for another factory, signed by another key, and once it is old', async () => {
    const { assertion } = await mintAddonAssertion(keys, who);
    assert.equal(await verifyAddonAssertion(assertion, jwks, { ...expect, addon: 'other' }), null);
    assert.equal(await verifyAddonAssertion(assertion, jwks, { ...expect, issuer: 'https://elsewhere.test' }), null);
    assert.equal(await verifyAddonAssertion(assertion, publicJwksOf(await loadAsKeySet({})), expect), null);
    assert.ok(await verifyAddonAssertion(assertion, jwks, { ...expect, now: () => Date.now() + 55_000 }));
    assert.equal(await verifyAddonAssertion(assertion, jwks, { ...expect, now: () => Date.now() + 70_000 }), null);
  });

  it('AS6: a run token (either kind) and a person\'s access token are not assertions', async () => {
    const run = { runId: 'run-1', agentId: 'acme-rev' };
    assert.equal(await verifyAddonAssertion(await new RunTokens(undefined, { alg: 'ES256', asKeys: keys, issuer: ISS }).mint(run), jwks, expect), null);
    assert.equal(await verifyAddonAssertion(await new RunTokens(SHARED).mint(run), jwks, expect), null);
    const person = await signAccessToken(keys, { issuer: ISS, audiences: [`${ISS}/api`, 'addon:fleet'], subject: 'acme-rev', clientId: 'c', sid: 's' });
    assert.equal(await verifyAddonAssertion(person.token, jwks, expect), null);
  });

  it('AS6: an assertion is not a run token or an access token', async () => {
    const { assertion } = await mintAddonAssertion(keys, who);
    assert.equal(await verifyPublicRunToken(assertion, jwks), null);
    assert.equal(await new RunTokens(undefined, { alg: 'ES256', asKeys: keys, issuer: ISS }).verify(assertion), null);
    assert.equal(await new RunTokens(SHARED).verify(assertion), null);
    assert.equal((await verifyAccessToken(assertion, { keys, issuers: [ISS], audience: [`${ISS}/api`, 'addon:fleet'] })).ok, false, 'typ alone');
    const person = (typ: string, aud: string) => signed(typ, aud, { sid: 's' });
    assert.equal((await verifyAccessToken(await person('at+jwt', `${ISS}/api`), { keys, issuers: [ISS], audience: `${ISS}/api` })).ok, true, 'the control: both right');
    assert.equal((await verifyAccessToken(await person('at+jwt', 'addon:fleet'), { keys, issuers: [ISS], audience: `${ISS}/api` })).ok, false, 'aud alone');
  });

  it('AS6: typ alone and aud alone each refuse the wrong kind, in both directions', async () => {
    assert.ok(await verifyAddonAssertion(await signed(ADDON_ASSERTION_TYP, 'addon:fleet'), jwks, expect), 'the control: both right');
    assert.equal(await verifyAddonAssertion(await signed(ADDON_ASSERTION_TYP, RUN_TOKEN_AUDIENCE), jwks, expect), null, 'aud');
    assert.equal(await verifyAddonAssertion(await signed(RUN_TOKEN_TYP, 'addon:fleet'), jwks, expect), null, 'typ');
    assert.ok(await verifyPublicRunToken(await signed(RUN_TOKEN_TYP, RUN_TOKEN_AUDIENCE), jwks), 'the control: both right');
    assert.equal(await verifyPublicRunToken(await signed(RUN_TOKEN_TYP, 'addon:fleet'), jwks), null, 'aud');
    assert.equal(await verifyPublicRunToken(await signed(ADDON_ASSERTION_TYP, RUN_TOKEN_AUDIENCE), jwks), null, 'typ');
  });

  it('AS6: the issuer is the public address without its last slash, or a fixed name', () => {
    assert.equal(addonAssertionIssuer('https://factory.example.test/'), ISS);
    assert.equal(addonAssertionIssuer(undefined), 'agent-factory');
  });
});
