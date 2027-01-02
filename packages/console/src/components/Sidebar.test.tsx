import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import React from 'react';
import { Sidebar } from './Sidebar.js';
import { AuthContext } from '../auth/CloudflareAuth.js';

const noop = () => {};
const asAdmin = (node: React.ReactNode) => (
  <AuthContext.Provider value={{ user: { roles: ['admin'] } as never, activeRole: 'admin', setActiveRole: noop, isLoading: false, hasRole: () => true, whoami: { actor: 'user:ada', roles: ['admin'] } as never, actAs: null, setActAs: noop }}>{node}</AuthContext.Provider>
);
import type { ScreenId } from './Sidebar.js';

const agents = [
  { id: 'donna', name: 'Donna' },
  { id: 'higgins', name: 'Higgins' },
];

describe('#782 Sidebar unread DM badges', () => {
  it('AC 1 & AC 5: shows total badge and per-agent counts from any console screen with accessible labels', () => {
    const html = renderToStaticMarkup(
      <Sidebar
        currentScreen="ledger"
        onSelectScreen={() => {}}
        pendingApprovalsCount={0}
        activeAgentsCount={1}
        unreadDmsTotal={3}
        unreadByAgent={{ donna: 2, higgins: 1 }}
        agents={agents}
        onSelectAgentDm={() => {}}
      />,
    );
    assert.match(html, /data-unread-badge="total"/);
    assert.match(html, /aria-label="3 unread messages from your agents"/);
    assert.match(html, /3 unread messages from your agents/);
    assert.match(html, />Donna</);
    assert.match(html, /data-unread-badge="donna"/);
    assert.match(html, /2 unread messages from Donna/);
    assert.match(html, />Higgins</);
    assert.match(html, /data-unread-badge="higgins"/);
    assert.match(html, /1 unread message from Higgins/);
  });

  it('AC 5: singular/exact "2 unread messages from your agents" wording', () => {
    const two = renderToStaticMarkup(
      <Sidebar
        currentScreen="fleet"
        onSelectScreen={() => {}}
        pendingApprovalsCount={0}
        activeAgentsCount={0}
        unreadDmsTotal={2}
        unreadByAgent={{ donna: 2 }}
        agents={agents}
      />,
    );
    assert.match(two, /aria-label="2 unread messages from your agents"/);
    assert.match(two, />2 unread messages from your agents</);
  });

  it('AC 4: renders no unread badge at all when unread count is zero', () => {
    const html = renderToStaticMarkup(
      <Sidebar
        currentScreen="fleet"
        onSelectScreen={() => {}}
        pendingApprovalsCount={0}
        activeAgentsCount={0}
        unreadDmsTotal={0}
        unreadByAgent={{}}
        agents={agents}
      />,
    );
    assert.doesNotMatch(html, /data-unread-badge=/);
    assert.doesNotMatch(html, /unread message/i);
    assert.doesNotMatch(html, /Unread agent messages/);
  });
});

describe('E5-S6 Setup sidebar entry (slice 4: Get started, for admins)', () => {
  it('AC 2 & 3: the Get started entry is in an admin\'s sidebar on every screen', () => {
    const html = renderToStaticMarkup(asAdmin(<Sidebar currentScreen="fleet" onSelectScreen={() => {}} pendingApprovalsCount={0} activeAgentsCount={0} />));
    assert.match(html, />Get started</);
    const member = renderToStaticMarkup(<Sidebar currentScreen="fleet" onSelectScreen={() => {}} pendingApprovalsCount={0} activeAgentsCount={0} />);
    assert.doesNotMatch(member, />Get started</, 'members never see Get started');
  });

  it('AC 3: clicking the Get started entry selects the Get started screen', () => {
    const picked: ScreenId[] = [];
    let tree: unknown = null;
    const Harness: React.FC = () => {
      tree = Sidebar({ currentScreen: 'fleet', onSelectScreen: (s) => picked.push(s), pendingApprovalsCount: 0, activeAgentsCount: 0 });
      return null;
    };
    renderToStaticMarkup(asAdmin(<Harness />));
    const text = (n: unknown): string =>
      typeof n === 'string' || typeof n === 'number' ? String(n) : Array.isArray(n) ? n.map(text).join('') : n && typeof n === 'object' && 'props' in n ? text((n as { props: { children?: unknown } }).props.children) : '';
    const find = (n: unknown): { props: { onClick?: () => void } } | null => {
      if (Array.isArray(n)) { for (const c of n) { const r = find(c); if (r) return r; } return null; }
      if (!n || typeof n !== 'object' || !('props' in n)) return null;
      const el = n as { type: unknown; props: { onClick?: () => void; children?: unknown } };
      if (el.type === 'button' && el.props.onClick && text(el).trim() === 'Get started') return el;
      return find(el.props.children);
    };
    const btn = find(tree);
    assert.ok(btn, 'Get started button found');
    btn.props.onClick!();
    assert.deepEqual(picked, ['get-started']);
  });
});
