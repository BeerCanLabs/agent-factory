// E3-S1: the setup page shows a failed test's sentence and cause code; the refused host is in the sentence, not repeated.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setupPageHtml } from './setup-page.js';

describe('setup page failed-test text', () => {
  const html = setupPageHtml('nonce');
  it('shows the message and the cause code', () => {
    assert.match(html, /s\.lastTest\.message \+ \(s\.lastTest\.cause \? ' \[' \+ s\.lastTest\.cause \+ '\]' : ''\)/);
  });
  it('does not append the host again after the message', () => {
    assert.ok(!html.includes('s.lastTest.host'));
  });
});

describe('setup page unfinished and used states (E3-S2)', () => {
  const html = setupPageHtml('nonce');
  it('resumes at the test step with a pending provider, and at the provider step without one', () => {
    assert.ok(!html.includes("s.step === 'provider'"));
    assert.match(html, /if \(s\.pending\) \{[\s\S]*step\(3\);\s*return;\s*\}\s*kindChanged\(\);\s*step\(2\)/);
  });
  it('offers a new code with the command to another session', () => {
    assert.match(html, /id="claimed"[\s\S]*factory setup reissue --deployment/);
    assert.match(html, /st\.body\.unfinished === true\) return step\(0\)/);
    assert.match(html, /A new code keeps the sign-in provider and first admin already saved/);
  });
  it('tells the adopter to register every callback sign-in can use', () => {
    assert.match(html, /Redirect URIs \(paste every one into the provider's OAuth client\)/);
    assert.match(html, /session\.callbackBases/);
    assert.match(html, /factory-host callback/);
    assert.match(html, /auth-host callback/);
    assert.match(html, /Saved provider and admin stay/);
  });
  it('shows the already-used state when finished', () => {
    assert.match(html, /id="used"[\s\S]*Already set up/);
    assert.match(html, /show\('used', true\)/);
  });
  it('shows the used state at once on the setup page, with no redirect first', () => {
    assert.match(html, /location\.pathname === '\/setup' \? Infinity/);
    assert.match(html, /last !== Infinity && Date\.now\(\) - last > 60000/);
  });
  it('fills every reissue command from the API reissueCommand, not only the used section', () => {
    assert.match(html, /id="usedCmd"/);
    assert.match(html, /id="claimedCmd"/);
    assert.match(html, /id="lostCmd"/);
    assert.match(html, /\['usedCmd', 'claimedCmd', 'lostCmd'\]/);
    assert.match(html, /fillCmds\(st\.body\.reissueCommand\);\s*const s = await api/);
    assert.match(html, /fillCmds\(st\.body\.reissueCommand\);\s*show\('code', false\)/);
  });
});

describe('E3-S6 setup page requirements and Entra consent', () => {
  const html = setupPageHtml('nonce');
  it('Entra form lists redirect URI, scopes and hosts to allow', () => {
    assert.match(html, /id="redirect"/);
    assert.match(html, /id="reqScopes"/);
    assert.match(html, /Hosts to allow/);
    assert.match(html, /"entra":\{"scopes":\["openid","email","profile"\],"hosts":\["login\.microsoftonline\.com","graph\.microsoft\.com"\]/);
  });
  it('a provider with no extra requirements states there are none', () => {
    assert.match(html, /const NONE = "No extra requirements\."/);
    assert.match(html, /"google":\{[^}]*"extra":\[\]/);
    assert.match(html, /g\.extra\.length \? g\.extra\.join\(' '\) : NONE/);
  });
  it('consent_needed for Entra shows the permission and the request for the tenant admin', () => {
    assert.match(html, /p\.id === 'entra' && s\.lastTest && s\.lastTest\.cause === 'consent_needed'/);
    assert.match(html, /id="consent"[\s\S]*Ask your Entra tenant admin to grant/);
    assert.match(html, /Microsoft Graph, delegated permissions: openid, email, profile/);
  });
});
