// Demo subscriptions-totals: a card shows totals and a closed Usage by agent disclosure.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { AuthContext } from '../auth/CloudflareAuth.js';
import type { Whoami } from '../auth/access-gate.js';
import type { SubscriptionConnectionView, SubscriptionSpendReport } from '../api/types.js';

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://console.test/' });
  const assign = (key: string, value: unknown) => {
    try {
      (globalThis as Record<string, unknown>)[key] = value;
    } catch {
      Object.defineProperty(globalThis, key, { value, configurable: true });
    }
  };
  for (const key of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'Node', 'Event', 'KeyboardEvent', 'MutationObserver', 'sessionStorage', 'localStorage'] as const) {
    assign(key, dom.window[key]);
  }
  assign('navigator', dom.window.navigator);
  assign('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  return dom;
}

const dom = installDom();
const { createRoot } = await import('react-dom/client');
const { SubscriptionsView } = await import('./SubscriptionsView.js');

const admin: Whoami = {
  actor: 'user:admin',
  principal: 'user:admin',
  roles: ['admin'],
  privileges: { fleet: ['subscriptions.own', 'subscriptions.read', 'subscriptions.manage', 'models.manage'], agents: {} },
} as unknown as Whoami;

const conn: SubscriptionConnectionView = {
  id: 'c-xai',
  name: 'Factory Grok',
  templateId: 'xai-subscription',
  provider: 'xai',
  scope: 'factory',
  status: 'active',
  connectedAt: '2026-11-08T00:00:00Z',
  subscriberEmail: 'admin@example.com',
  connectedBy: 'user:admin',
};

const spend: SubscriptionSpendReport = {
  day: '2026-12-29',
  month: '2026-12',
  connections: {
    'c-xai': {
      connectionName: 'Factory Grok',
      scope: 'factory',
      day: { inputTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0, byModel: {}, byAgent: {} },
      month: {
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 2150,
        calls: 10,
        byModel: {},
        byAgent: {
          donna: { inputTokens: 600, outputTokens: 400, totalTokens: 1000, calls: 2 },
          archie: { inputTokens: 30, outputTokens: 20, totalTokens: 50, calls: 1 },
          'juror.helper.aaaaaaaaaaaa': { inputTokens: 200, outputTokens: 200, totalTokens: 400, calls: 3 },
          'juror.helper.bbbbbbbbbbbb': { inputTokens: 400, outputTokens: 300, totalTokens: 700, calls: 4 },
        },
      },
    },
  },
  agents: {
    donna: { day: { totalTokens: 0, calls: 0, inputTokens: 0, outputTokens: 0, byModel: {}, byConnection: {} }, month: { totalTokens: 1000, calls: 2, inputTokens: 0, outputTokens: 0, byModel: {}, byConnection: {} } },
    'juror.helper.aaaaaaaaaaaa': { day: { totalTokens: 0, calls: 0, inputTokens: 0, outputTokens: 0, byModel: {}, byConnection: {} }, month: { totalTokens: 400, calls: 3, inputTokens: 0, outputTokens: 0, byModel: {}, byConnection: {} } },
    'juror.helper.bbbbbbbbbbbb': { day: { totalTokens: 0, calls: 0, inputTokens: 0, outputTokens: 0, byModel: {}, byConnection: {} }, month: { totalTokens: 700, calls: 4, inputTokens: 0, outputTokens: 0, byModel: {}, byConnection: {} } },
  },
};

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

let root: Root | undefined;
let originalFetch: typeof fetch | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  if (originalFetch) globalThis.fetch = originalFetch;
});

describe('subscriptions totals card', () => {
  it('renders totals and a closed Usage by agent disclosure; helper runs are one row that adds up', async () => {
    originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/subscriptions/spend')) return json(spend);
      if (url.includes('/subscriptions')) return json({ connections: [conn], templates: [], notOffered: [] });
      if (url.includes('/models')) return json({ models: [] });
      return json({});
    }) as typeof fetch;

    root = createRoot(document.getElementById('root')!);
    await act(async () => {
      root!.render(
        <AuthContext.Provider
          value={{
            user: { roles: ['admin'] } as never,
            activeRole: 'admin',
            setActiveRole: () => {},
            isLoading: false,
            hasRole: (r) => r === 'admin',
            whoami: admin,
            actAs: null,
            setActAs: () => {},
          }}
        >
          <SubscriptionsView />
        </AuthContext.Provider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    const factoryTab = [...document.querySelectorAll('[role="tab"]')].find((el) => (el.textContent ?? '').includes('Factory Subscriptions'));
    assert.ok(factoryTab, 'factory subscriptions tab');
    await act(async () => {
      factoryTab!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    });

    const html = document.body.innerHTML;
    assert.match(html, /Tokens Used This Month/);
    assert.match(html, /2,150 tokens/);
    assert.doesNotMatch(html, /Agents: /);
    const disclosure = document.querySelector('[data-testid="usage-by-agent"]') as HTMLDetailsElement | null;
    assert.ok(disclosure, 'usage disclosure is on the card');
    assert.equal(disclosure!.open, false);
    assert.match(disclosure!.textContent ?? '', /Usage by agent \(2 agents, 2 helper runs\)/);
    const helper = document.querySelector('[data-usage-row="helper-runs"]');
    assert.ok(helper);
    assert.match(helper!.textContent ?? '', /Helper runs \(2\)/);
    assert.match(helper!.textContent ?? '', /1,100/);
    const monthCells = [...document.querySelectorAll('[data-usage-row] td:nth-child(2)')].map((td) => Number((td.textContent ?? '').replace(/,/g, '')));
    assert.equal(monthCells.reduce((a, b) => a + b, 0), 2150);
    assert.match(html, /Helper runs \(2\): 1,100 tok/);
    const discover = document.querySelector('[data-testid="discover-and-add-models"]') as HTMLDetailsElement | null;
    assert.ok(discover, 'discover section is on the card');
    assert.equal(discover!.open, true, 'a card with no models opens Discover and add models');
  });

  it('keeps a discovery warning visible and opens Discover and add models', async () => {
    originalFetch = globalThis.fetch;
    const warned = {
      ...conn,
      discovery: { status: 'needs_reconsent', discoveredAt: '2026-12-29T00:00:00Z', listAvailable: false },
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/subscriptions/spend')) return json(spend);
      if (url.includes('/subscriptions')) return json({ connections: [warned], templates: [], notOffered: [] });
      if (url.includes('/models')) return json({ models: [{ name: 'grok-4.6-factory', connection: 'c-xai', credentialMode: 'subscription' }] });
      return json({});
    }) as typeof fetch;

    root = createRoot(document.getElementById('root')!);
    await act(async () => {
      root!.render(
        <AuthContext.Provider
          value={{
            user: { roles: ['admin'] } as never,
            activeRole: 'admin',
            setActiveRole: () => {},
            isLoading: false,
            hasRole: (r) => r === 'admin',
            whoami: admin,
            actAs: null,
            setActAs: () => {},
          }}
        >
          <SubscriptionsView />
        </AuthContext.Provider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    const factoryTab = [...document.querySelectorAll('[role="tab"]')].find((el) => (el.textContent ?? '').includes('Factory Subscriptions'));
    await act(async () => {
      factoryTab!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    });
    const warning = document.querySelector('[data-discovery-warning="c-xai"]');
    assert.ok(warning, 'discovery warning is outside the closed disclosure');
    assert.match(warning!.textContent ?? '', /re-consent/i);
    const discover = document.querySelector('[data-testid="discover-and-add-models"]') as HTMLDetailsElement | null;
    assert.equal(discover!.open, true);
  });
});
