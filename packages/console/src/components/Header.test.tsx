import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { Header } from './Header.js';
import type { FactoryHeadItem } from './head-switcher.js';

const render = (props?: { activeHead?: FactoryHeadItem['id']; heads?: readonly FactoryHeadItem[] }) =>
  renderToStaticMarkup(<Header onRefresh={() => {}} isRefreshing={false} {...props} />);

describe('Header head switcher (#688)', () => {
  it('renders accessible <nav aria-label="Factory heads"> switching Console, Garrison (3D), and Overworld', () => {
    const html = render();
    assert.match(html, /<nav aria-label="Factory heads">/);
    assert.match(html, /<a href="\/" aria-current="page"[^>]*>[\s\S]*Console[\s\S]*<\/a>/);
    assert.match(html, /<a href="\/garrison\/"[^>]*>[\s\S]*Garrison \(3D\)[\s\S]*<\/a>/);
    assert.match(html, /<a href="\/lens\/overworld"[^>]*>[\s\S]*Overworld[\s\S]*<\/a>/);
    assert.doesNotMatch(html, /href="\/garrison\/"[^>]*aria-current="page"/);
    assert.doesNotMatch(html, /role="menubar"|role="menu"|role="menuitem"|aria-haspopup="menu"|tabindex=/);
  });

  it('marks activeHead with aria-current="page" and supports Overworld, Web Chat, and Connect', () => {
    assert.match(render({ activeHead: 'garrison' }), /<a href="\/garrison\/" aria-current="page"[^>]*>/);
    const extended: FactoryHeadItem[] = [
      { id: 'console', label: 'Console', href: '/' },
      { id: 'garrison', label: 'Garrison (3D)', href: '/garrison/' },
      { id: 'overworld', label: 'Overworld', href: '/overworld/' },
      { id: 'chat', label: 'Web Chat', href: '/chat/' },
      { id: 'connect', label: 'Connect', href: '/connect/' },
    ];
    const html = render({ activeHead: 'overworld', heads: extended });
    assert.match(html, /href="\/overworld\/" aria-current="page"/);
    assert.match(html, />Web Chat</);
    assert.match(html, />Connect</);
  });
});
