// TSK-687 (GAP-527): a screen's code is fetched when it is opened, and a screen that cannot be fetched says so.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import { LazyArea, lazyScreen } from './LazyScreen.js';

describe('lazy screens', () => {
  it('opens the screen, and offers a reload when its code is gone, without blocking the next screen', async () => {
    const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' });
    Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
    const { createRoot } = await import('react-dom/client');
    const quiet = console.error;
    console.error = () => {};
    try {
      let loads = 0;
      const Good = lazyScreen(async () => { loads++; return { Good: ({ who }: { who: string }) => <p>hello {who}</p> }; }, 'Good');
      const Gone = lazyScreen<{ Gone: React.FC }, 'Gone'>(async () => { throw new TypeError('Failed to fetch dynamically imported module'); }, 'Gone');
      const el = dom.window.document.getElementById('root')!;
      const root = createRoot(el);
      const show = (key: string, node: React.ReactNode) => act(async () => root.render(<LazyArea key={key}>{node}</LazyArea>));
      assert.equal(loads, 0, 'nothing is fetched before it is opened');
      await show('gone', <Gone />);
      assert.match(el.textContent!, /This page did not open/);
      assert.ok([...el.querySelectorAll('button')].some((b) => b.textContent === 'Reload'));
      await show('good', <Good who="ada" />);
      assert.equal(el.textContent, 'hello ada');
      assert.equal(loads, 1);
      await act(async () => root.unmount());
    } finally {
      console.error = quiet;
    }
  });
});
