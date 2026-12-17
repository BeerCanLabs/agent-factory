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
