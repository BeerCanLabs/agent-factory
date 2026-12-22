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
});
