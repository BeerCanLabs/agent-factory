import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatMarkdown } from './ChatMarkdown.js';
import { parseMarkdown, safeHref } from './chat-markdown.js';

describe('#1329 chat Markdown', () => {
  it('renders headings, lists, tables, code, and links', () => {
    const html = renderToStaticMarkup(
      <ChatMarkdown
        text={[
          '# Status',
          '',
          '**Ready** and *waiting*.',
          '',
          '- one',
          '- two',
          '',
          '1. first',
          '2. second',
          '',
          '| Name | State |',
          '| --- | --- |',
          '| Donna | SLEEPING |',
          '',
          'Use `wake` then:',
          '',
          '```',
          'hello',
          '```',
          '',
          'See [docs](https://example.com/docs).',
          '',
          '---',
        ].join('\n')}
      />,
    );
    assert.match(html, /<h1[^>]*>Status<\/h1>/);
    assert.match(html, /<strong>Ready<\/strong>/);
    assert.match(html, /<em>waiting<\/em>/);
    assert.match(html, /<ul[\s\S]*<li>one<\/li>/);
    assert.match(html, /<ol[\s\S]*<li>first<\/li>/);
    assert.match(html, /<table[\s\S]*Donna[\s\S]*SLEEPING/);
    assert.match(html, /<code[^>]*>wake<\/code>/);
    assert.match(html, /<pre[\s\S]*hello/);
    assert.match(html, /href="https:\/\/example.com\/docs"/);
    assert.match(html, /<hr/);
  });

  it('preserves line breaks inside a paragraph', () => {
    const html = renderToStaticMarkup(<ChatMarkdown text={'line one\nline two'} />);
    assert.match(html, /line one<br\/>line two/);
  });

  it('does not inject raw HTML or javascript: links', () => {
    const html = renderToStaticMarkup(<ChatMarkdown text={'<img src=x onerror=alert(1)> [xss](javascript:alert(1))'} />);
    assert.doesNotMatch(html, /<img /);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.doesNotMatch(html, /href="javascript:/);
    assert.equal(safeHref('javascript:alert(1)'), undefined);
    assert.equal(parseMarkdown('<b>nope</b>')[0]?.type, 'paragraph');
  });

  it('refuses scheme tricks and protocol-relative targets, rendering them as plain text', () => {
    const refused = [
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'java\tscript:alert(1)',
      'java\nscript:alert(1)',
      'java\rscript:alert(1)',
      'java\u0000script:alert(1)',
      ' \tjavascript:alert(1)',
      'javascript&#58;alert(1)',
      'javascript&colon;alert(1)',
      '&#106;avascript:alert(1)',
      'jav&#x09;ascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'DATA:text/html;base64,PHNjcmlwdD4=',
      'vbscript:msgbox(1)',
      'VBScript:msgbox(1)',
      '//evil.example',
      '\\\\evil.example',
      '/\\evil.example',
      'https:\\\\evil.example',
      'relative/page',
    ];
    for (const href of refused) assert.equal(safeHref(href), undefined, `expected ${JSON.stringify(href)} refused`);

    const html = renderToStaticMarkup(<ChatMarkdown text={'[a](java\tscript:alert(1)) [b](//evil.example) [c](/\\evil.example)'} />);
    assert.doesNotMatch(html, /<a /);
    assert.match(html, /\[b\]\(\/\/evil\.example\)/);
  });

  it('allows http(s), mailto, fragments, and same-origin paths', () => {
    assert.equal(safeHref('https://example.com/a'), 'https://example.com/a');
    assert.equal(safeHref('HTTP://example.com'), 'HTTP://example.com');
    assert.equal(safeHref('mailto:someone@example.com'), 'mailto:someone@example.com');
    assert.equal(safeHref('#section'), '#section');
    assert.equal(safeHref('/agents/donna'), '/agents/donna');
    assert.equal(safeHref('  https://example.com  '), 'https://example.com');
  });

  it('keeps intraword underscores literal', () => {
    const html = renderToStaticMarkup(<ChatMarkdown text={'Edit __init__.py and compare agent_id and other_id, snake_case_name too.'} />);
    assert.doesNotMatch(html, /<strong>|<em>/);
    assert.match(html, /__init__\.py/);
    assert.match(html, /agent_id and other_id/);
    assert.match(html, /snake_case_name/);
  });

  it('still renders word-bounded underscore and asterisk emphasis', () => {
    const html = renderToStaticMarkup(<ChatMarkdown text={'This is _really_ __bold__, and _this_. Also *star* and **two**.'} />);
    assert.match(html, /<em>really<\/em>/);
    assert.match(html, /<strong>bold<\/strong>/);
    assert.match(html, /<em>this<\/em>\./);
    assert.match(html, /<em>star<\/em>/);
    assert.match(html, /<strong>two<\/strong>/);
  });
});
