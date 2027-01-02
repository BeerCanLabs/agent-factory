import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { Disclosure } from './Disclosure.js';
import { FIRST_SCREEN } from './first-screen.js';

describe('shared collapsed disclosure', () => {
  it('renders closed by default, with the label and count on the summary', () => {
    const html = renderToStaticMarkup(
      <Disclosure label="Usage by agent" count="4 agents, 38 helper runs">
        <p>Hidden until opened</p>
      </Disclosure>,
    );
    assert.match(html, /<details[^>]*data-disclosure="Usage by agent"/);
    assert.doesNotMatch(html, /<details[^>]*\sopen/);
    assert.match(html, /Usage by agent \(4 agents, 38 helper runs\)/);
    assert.match(html, /Hidden until opened/);
  });

  it('stays open when a parent needs a dialog or next step inside it to show', () => {
    const html = renderToStaticMarkup(
      <Disclosure label="AI models" open>
        <p>Connect an AI provider</p>
      </Disclosure>,
    );
    assert.match(html, /<details[^>]*\sopen/);
  });

  it('can be closed by the parent after it was opened', () => {
    const html = renderToStaticMarkup(
      <Disclosure label="AI models" open={false}>
        <p>Connect an AI provider</p>
      </Disclosure>,
    );
    assert.doesNotMatch(html, /<details[^>]*\sopen/);
  });

  it('opens in place when asked, still using the same summary', () => {
    const html = renderToStaticMarkup(
      <Disclosure label="Issuer details" defaultOpen>
        <p>Issuer URL</p>
      </Disclosure>,
    );
    assert.match(html, /<details[^>]*\sopen/);
    assert.match(html, /Issuer details/);
    assert.match(html, /Issuer URL/);
  });
});

describe('first-screen layout rule', () => {
  it('names the 1440x900 window the console pages are checked against', () => {
    assert.equal(FIRST_SCREEN.width, 1440);
    assert.equal(FIRST_SCREEN.height, 900);
  });
});
