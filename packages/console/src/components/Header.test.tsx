import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { Header } from './Header.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import { FACTORY_HEADS, type FactoryHeadItem } from './head-switcher.js';

const render = (props?: { activeHead?: FactoryHeadItem['id']; heads?: readonly FactoryHeadItem[]; environmentLabel?: string | null }) =>
  renderToStaticMarkup(<Header onRefresh={() => {}} isRefreshing={false} {...props} />);

describe('Header head switcher (#688)', () => {
  it('renders accessible <nav aria-label="Factory heads"> switching Console, Garrison (3D), and Overworld', () => {
    const html = render({ heads: FACTORY_HEADS });
    assert.match(html, /<nav aria-label="Factory heads">/);
    assert.match(html, /<a href="\/" aria-current="page"[^>]*>[\s\S]*Console[\s\S]*<\/a>/);
    assert.match(html, /<a href="\/garrison\/"[^>]*>[\s\S]*Garrison \(3D\)[\s\S]*<\/a>/);
    assert.match(html, /<a href="\/lens\/overworld"[^>]*>[\s\S]*Overworld[\s\S]*<\/a>/);
    assert.doesNotMatch(html, /href="\/garrison\/"[^>]*aria-current="page"/);
    assert.doesNotMatch(html, /role="menubar"|role="menu"|role="menuitem"|aria-haspopup="menu"|tabindex=/);
  });

  it('marks activeHead with aria-current="page" and supports Overworld, Web Chat, and Connect', () => {
    assert.match(render({ activeHead: 'garrison', heads: FACTORY_HEADS }), /<a href="\/garrison\/" aria-current="page"[^>]*>/);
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

  it('links only the console and shows no environment badge until /console-config.json says otherwise', () => {
    const html = render();
    assert.match(html, /<a href="\/" aria-current="page"[^>]*>[\s\S]*Console[\s\S]*<\/a>/);
    assert.doesNotMatch(html, /href="\/garrison\/"/);
    assert.doesNotMatch(html, /href="\/lens\/overworld"/);
    assert.doesNotMatch(html, /AWS PROD/);
    assert.doesNotMatch(html, /data-testid="environment-label"/);
  });

  it('shows the configured environment label instead of a hardcoded one', () => {
    const html = render({ environmentLabel: 'Rehearsal' });
    assert.match(html, /data-testid="environment-label"[^>]*>Rehearsal<\/span>/);
    assert.doesNotMatch(html, /AWS PROD/);
    assert.doesNotMatch(render({ environmentLabel: null }), /data-testid="environment-label"/);
  });
});

describe('Header view-as switch (E5-S7)', () => {
  const renderAs = (activeRole: 'viewer' | 'operator' | 'approver' | 'admin') =>
    renderToStaticMarkup(
      <AuthContext.Provider
        value={{
          user: { email: 'a@example.com', name: 'A', roles: ['admin'], provider: 'test' },
          activeRole,
          setActiveRole: () => {},
          isLoading: false,
          hasRole: () => true,
          actAs: null,
          setActAs: () => {},
        }}
      >
        <Header onRefresh={() => {}} isRefreshing={false} />
      </AuthContext.Provider>,
    );

  it('reads View as with the real role admin beside it', () => {
    const html = renderAs('admin');
    assert.match(html, /View as/);
    assert.doesNotMatch(html, /Role:/);
    assert.match(html, /data-testid="real-role"[^>]*>Real role: <span[^>]*>admin<\/span>/);
  });

  it('keeps the real role admin when the view is switched to viewer', () => {
    const html = renderAs('viewer');
    assert.match(html, /<option value="viewer" selected/);
    assert.match(html, /data-testid="real-role"[^>]*>Real role: <span[^>]*>admin<\/span>/);
  });
});
