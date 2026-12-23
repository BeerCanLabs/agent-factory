// TSK-519 (GAP-424): the factory sign-in pages share the BeerCanLabs product sign-in look.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { FactoryState } from './app.js';
import { loginPage } from './login.js';
import { consentPageHtml } from './mcp-oauth.js';
import { SIGN_IN_CSS, signInPage } from './sign-in-style.js';

const withProviders = (ids: string[]) =>
  ({ idpConfig: { get: () => ({ providers: ids.map((id) => ({ id })) }) } }) as unknown as FactoryState;

/** D22: a sign-in page carries its own assets and loads nothing from anywhere. */
function assertSelfContained(html: string): void {
  assert.doesNotMatch(html, /<script|<link|<img|@import|url\(|src=/i);
}

function assertSharedLook(html: string): void {
  assert.ok(html.includes(`<style>${SIGN_IN_CSS}`), 'uses the shared sign-in stylesheet');
  assert.match(html, /background-color:#040c18/);
  assert.match(html, /<header class="top"><span class="wordmark">Agent Factory<\/span><\/header>/);
  assert.match(html, /<main class="wrap">/);
  assert.match(html, /<div class="card">/);
}

describe('factory sign-in look (TSK-519)', () => {
  it('the shared page escapes its title, heading and subtitle', () => {
    const html = signInPage({ title: '<t>', heading: 'H&"', subtitle: "<s'>", body: '<p>ok</p>' });
    assert.match(html, /<title>&#60;t&#62;<\/title>/);
    assert.match(html, /<h1>H&#38;&#34;<\/h1>/);
    assert.match(html, /<p class="sub">&#60;s&#39;&#62;<\/p>/);
    assert.match(html, /<p>ok<\/p><\/main>/);
  });

  it('the login page shows a Sign in heading and one teal button per identity provider, in a card', () => {
    const html = loginPage(withProviders(['google', 'oidc']));
    assertSharedLook(html);
    assertSelfContained(html);
    assert.match(html, /<title>Agent Factory: sign in<\/title>/);
    assert.match(html, /<h1>Sign in<\/h1><p class="sub">/);
    assert.match(html, /<a class="btn" href="\/api\/v1\/auth\/google\/start">Sign in with Google<\/a>/);
    assert.match(html, /<a class="btn" href="\/api\/v1\/auth\/oidc\/start">Sign in with Single sign-on<\/a>/);
    assert.doesNotMatch(html, /class="error"/);
  });

  it('the login page keeps its error and its no-provider notice', () => {
    const html = loginPage(withProviders([]), 'Sign-in <failed>');
    assertSharedLook(html);
    assert.match(html, /<p class="error" role="alert">Sign-in &#60;failed&#62;<\/p>/);
    assert.match(html, /No sign-in provider is configured yet\./);
  });

  it('the consent page uses the same look and keeps its form', () => {
    const html = consentPageHtml({ clientName: 'Made Up', origin: 'https://thisismadeup.ai', signedInAs: 'a@example.com', scopes: [{ id: 'mcp', label: 'Use MCP' }], consentNonce: 'n', csrfToken: 'c' });
    assertSharedLook(html);
    assertSelfContained(html);
    assert.match(html, /<h1>Allow Made Up to use your Agent Factory account\?<\/h1>/);
    assert.match(html, /<form method="POST" action="\/authorize">/);
    assert.match(html, /value="approve" class="primary">Approve<\/button>/);
    assert.match(html, /value="deny" class="secondary">Deny<\/button>/);
  });
});

describe('Portal tokens are the one source of the sign-in look (TSK-523)', () => {
  it('the sign-in stylesheet is the contract one, built from the Portal tokens', async () => {
    const shared = await import('@beercanlabs/factory-contract/portal-style');
    assert.equal(SIGN_IN_CSS, shared.SIGN_IN_CSS);
    assert.ok(SIGN_IN_CSS.includes(`background-color:${shared.PORTAL_COLORS.navy}`));
    assert.ok(SIGN_IN_CSS.includes(`font:16px/1.5 ${shared.PORTAL_FONTS.sans}`));
  });
});
