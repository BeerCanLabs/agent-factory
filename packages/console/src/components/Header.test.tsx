import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { Header } from './Header.js';
import type { FactoryHeadItem } from './head-switcher.js';

describe('Header head switcher (#688)', () => {
  it('renders an accessible <nav aria-label="Factory heads"> switching Console and Garrison (3D)', () => {
    const html = renderToStaticMarkup(<Header onRefresh={() => {}} isRefreshing={false} />);

    assert.match(html, /<nav aria-label="Factory heads">/);
    assert.match(html, /<a href="\/" aria-current="page"[^>]*>[\s\S]*Console[\s\S]*<\/a>/);
    assert.match(html, /<a href="\/garrison\/"[^>]*>[\s\S]*Garrison \(3D\)[\s\S]*<\/a>/);
    assert.doesNotMatch(html, /href="\/garrison\/"[^>]*aria-current="page"/);

    // Site-navigation landmark rules: native links in Tab order, no ARIA menu roles or positive tabindex.
    assert.doesNotMatch(html, /role="menubar"|role="menu"|role="menuitem"|aria-haspopup="menu"|tabindex=/);
  });

  it('marks Garrison (3D) with aria-current="page" when activeHead is garrison', () => {
    const html = renderToStaticMarkup(<Header onRefresh={() => {}} isRefreshing={false} activeHead="garrison" />);

    assert.match(html, /<a href="\/garrison\/" aria-current="page"[^>]*>/);
    assert.doesNotMatch(html, /href="\/"[^>]*aria-current="page"/);
  });

  it('supports plugging in Overworld, Web Chat, and Connect heads declaratively', () => {
    const extended: FactoryHeadItem[] = [
      { id: 'console', label: 'Console', href: '/', description: 'Console' },
      { id: 'garrison', label: 'Garrison (3D)', href: '/garrison/', description: 'Garrison' },
      { id: 'overworld', label: 'Overworld', href: '/overworld/', description: '2D Overworld' },
      { id: 'chat', label: 'Web Chat', href: '/chat/', description: 'Web Chat' },
      { id: 'connect', label: 'Connect', href: '/connect/', description: 'Connect' },
    ];
    const html = renderToStaticMarkup(
      <Header onRefresh={() => {}} isRefreshing={false} activeHead="overworld" heads={extended} />,
    );

    assert.match(html, /href="\/overworld\/" aria-current="page"/);
    assert.match(html, />Web Chat</);
    assert.match(html, />Connect</);
  });
});
