import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  ACCESS_REFRESH_SKEW_MS,
  BffSessions,
  BFF_MAX_SESSIONS,
  CONSOLE_CLIENT_ID,
  attachCallerAccessToken,
  authorizationCodeFields,
  authorizePath,
  bffSessionCookie,
  clearBffCookie,
  omitSessionCookie,
  pkceCookie,
  pkcePair,
  readCookie,
  readTokenResult,
  refreshFields,
  revokeFields,
  safeReturnPath,
  shouldRefreshAccess,
  stripCookie,
  wantsDocument,
} from './bff.js';

describe('#597 console BFF token handling', () => {
  it('refreshes inside the 60s window and not before it', () => {
    const now = 1_000_000;
    assert.equal(shouldRefreshAccess(now + ACCESS_REFRESH_SKEW_MS, now), true);
    assert.equal(shouldRefreshAccess(now + ACCESS_REFRESH_SKEW_MS - 1, now), true);
    assert.equal(shouldRefreshAccess(now + ACCESS_REFRESH_SKEW_MS + 1, now), false);
    assert.equal(shouldRefreshAccess(now - 1, now), true);
  });

  it('bounds live sessions and drops the oldest first', () => {
    const store = new BffSessions();
    const first = store.save({ accessToken: 'a-0', refreshToken: 'r-0', expiresIn: 300 }, 0);
    let last = first;
    for (let i = 1; i <= BFF_MAX_SESSIONS; i += 1) {
      last = store.save({ accessToken: `a-${i}`, refreshToken: `r-${i}`, expiresIn: 300 }, 0);
    }
    assert.equal(store.accessToken(first), undefined);
    assert.equal(store.accessToken(last), `a-${BFF_MAX_SESSIONS}`);
  });

  it('refreshes once for concurrent callers and drops the session on invalid_grant', async () => {
    const store = new BffSessions();
    const id = store.save({ accessToken: 'access-1', refreshToken: 'refresh-1', expiresIn: 30 }, 0);
    let calls = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const exchange = () => {
      calls += 1;
      return gate.then(() => ({ ok: false as const, error: 'invalid_grant' as const }));
    };
    const first = store.refreshIfDue(id, 0, exchange);
    const second = store.refreshIfDue(id, 0, exchange);
    release!();
    assert.deepEqual(await Promise.all([first, second]), ['invalid_grant', 'invalid_grant']);
    assert.equal(calls, 1);
    assert.equal(store.accessToken(id), undefined);
    assert.equal(await store.refreshIfDue(id, 0, exchange), 'missing');
    assert.equal(calls, 1);
  });

  it('keeps the rotated refresh token after one successful refresh', async () => {
    const store = new BffSessions();
    const id = store.save({ accessToken: 'access-1', refreshToken: 'refresh-1', expiresIn: 30 }, 0);
    const outcome = await store.refreshIfDue(id, 0, async (refreshToken) => {
      assert.equal(refreshToken, 'refresh-1');
      return { ok: true, accessToken: 'access-2', refreshToken: 'refresh-2', expiresIn: 600 };
    });
    assert.equal(outcome, 'ready');
    assert.equal(store.accessToken(id), 'access-2');
    assert.equal(await store.refreshIfDue(id, 0, async () => {
      throw new Error('should not refresh a 600s token measured from the same now');
    }), 'ready');
    assert.equal(store.takeRefresh(id), 'refresh-2');
    assert.equal(store.accessToken(id), undefined);
  });

  it('the session cookie is HttpOnly, Secure, and SameSite=Lax and holds no token', () => {
    const cookie = bffSessionCookie('opaque-id');
    assert.match(cookie, /^factory_bff=opaque-id;/);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /SameSite=Lax/);
    assert.doesNotMatch(cookie, /access|refresh|fk_rt_|eyJ/);
    const cleared = clearBffCookie();
    assert.match(cleared, /Max-Age=0/);
    assert.match(cleared, /HttpOnly/);
    assert.match(cleared, /Secure/);
    assert.match(cleared, /SameSite=Lax/);
    const pkce = pkceCookie('state-1');
    assert.match(pkce, /factory_bff_pkce=state-1/);
    assert.match(pkce, /Path=\/oauth\/callback/);
    assert.match(pkce, /HttpOnly/);
    assert.match(pkce, /Secure/);
    assert.match(pkce, /SameSite=Lax/);
  });

  it('strips only factory_session and attaches the caller access token', () => {
    assert.equal(stripCookie('theme=dark; factory_session=g; other=1', 'factory_session'), 'theme=dark; other=1');
    assert.equal(stripCookie('factory_session=g', 'factory_session'), undefined);
    assert.equal(readCookie('a=1; factory_bff=abc', 'factory_bff'), 'abc');
    const headers: { cookie?: string; authorization?: string } = { cookie: 'factory_session=g; theme=dark' };
    omitSessionCookie(headers);
    attachCallerAccessToken(headers, 'access-1');
    assert.equal(headers.cookie, 'theme=dark');
    assert.equal(headers.authorization, 'Bearer access-1');
    assert.doesNotMatch(JSON.stringify(headers), /factory_session/);
  });

  it('PKCE is S256 and the authorize request names the first-party console', () => {
    const pair = pkcePair();
    assert.equal(pair.challenge, createHash('sha256').update(pair.verifier).digest('base64url'));
    const path = authorizePath({
      redirectUri: 'https://factory.example/oauth/callback',
      challenge: pair.challenge,
      state: pair.state,
      issuer: 'https://auth.example/',
    });
    const url = new URL(path, 'https://factory.example');
    assert.equal(url.searchParams.get('client_id'), CONSOLE_CLIENT_ID);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('code_challenge'), pair.challenge);
    assert.equal(url.searchParams.get('redirect_uri'), 'https://factory.example/oauth/callback');
    assert.deepEqual(url.searchParams.getAll('resource'), ['https://auth.example/api', 'https://auth.example/mcp']);
    assert.equal(safeReturnPath('https://evil.example'), '/');
    assert.equal(safeReturnPath('//evil'), '/');
    assert.equal(safeReturnPath('/oauth/callback'), '/');
    assert.equal(safeReturnPath('/agents?x=1'), '/agents?x=1');
    assert.equal(wantsDocument('GET', '/', 'text/html'), true);
    assert.equal(wantsDocument('GET', '/api/v1/agents', 'application/json'), false);
    assert.equal(wantsDocument('GET', '/login', 'text/html'), false);
  });

  it('reads a token response and treats invalid_grant as terminal', () => {
    assert.deepEqual(readTokenResult(200, { access_token: 'a', refresh_token: 'r', expires_in: 30 }), {
      ok: true,
      accessToken: 'a',
      refreshToken: 'r',
      expiresIn: 30,
    });
    assert.deepEqual(readTokenResult(400, { error: 'invalid_grant' }), { ok: false, error: 'invalid_grant' });
    assert.deepEqual(readTokenResult(500, { error: 'server_error' }), { ok: false, error: 'error' });
    assert.equal(authorizationCodeFields({ code: 'c', verifier: 'v', redirectUri: 'https://factory.example/oauth/callback' }).client_id, CONSOLE_CLIENT_ID);
    assert.equal(refreshFields('refresh-1').grant_type, 'refresh_token');
    assert.equal(revokeFields('refresh-1').token, 'refresh-1');
    assert.equal(revokeFields('refresh-1').token_type_hint, 'refresh_token');
  });
});
