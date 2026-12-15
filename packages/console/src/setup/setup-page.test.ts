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
