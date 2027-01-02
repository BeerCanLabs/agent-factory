import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import type { ModelsCatalogResponse, ProviderPreview } from '../api/types.js';
import type { Whoami } from '../auth/access-gate.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import { factoryApi } from '../api/client.js';
import { ExecutiveOfficeView } from './ExecutiveOfficeView.js';

const admin: Whoami = {
  actor: 'user:alex',
  principal: 'user:alex',
  roles: ['admin'],
  privileges: { fleet: ['models.manage', 'models.read'] },
};
const sam: Whoami = {
  actor: 'user:sam',
  principal: 'user:sam',
  roles: ['viewer'],
  privileges: { fleet: ['models.read'] },
};

const catalog: ModelsCatalogResponse = {
  models: [
    { name: 'gemini-3.1-pro-preview', provider: 'gemini', id: 'models/gemini-3.1-pro-preview', vendorId: 'gemini', admittedAt: '2026-10-17T00:00:00.000Z', price: { inputPerMTok: 2, outputPerMTok: 12 }, capabilities: { known: true, capabilities: ['text', 'vision', 'reasoning', 'tools'] } },
    { name: 'gemini-3-pro-image', provider: 'gemini', id: 'models/gemini-3-pro-image', vendorId: 'gemini', admittedAt: '2026-10-17T00:00:00.000Z', price: { inputPerMTok: 2, outputPerMTok: 120 }, capabilities: { known: true, capabilities: ['images'] } },
    { name: 'grok-imagine-image-2.0-grok-sub', provider: 'xai', id: 'grok-imagine-image', vendorId: 'xai', credentialMode: 'subscription', subscription: true, connectionName: "Dale's Grok Subscription", admittedAt: '2026-10-17T00:00:00.000Z', price: { inputPerMTok: 0, outputPerMTok: 0 }, capabilities: { known: true, capabilities: ['images'] } },
    { name: 'some-custom-model', provider: 'custom', id: 'some-custom-model', vendorId: 'custom', admittedAt: '2026-10-17T00:00:00.000Z', price: { inputPerMTok: 1, outputPerMTok: 3 }, capabilities: { known: false, capabilities: [] } },
  ],
  staged: [],
  default: 'gemini-3.1-pro-preview',
  templates: {},
};

const preview: ProviderPreview = {
  provider: { id: 'vendor:gemini', name: 'gemini', kind: 'api-key', vendorId: 'gemini', modelCount: 2, models: ['gemini-3.1-pro-preview', 'gemini-3-pro-image'], suppliesDefault: true },
  models: catalog.models.filter((m) => m.vendorId === 'gemini'),
  offered: [{ vendorId: 'gemini', rawId: 'gemini-3.8-flash', discoveredAt: '2026-10-17T00:00:00.000Z', suggestedFriendlyName: 'gemini-3.8-flash', suggestedPrice: { inputPerMTok: 0.75, outputPerMTok: 3.75 } }],
  affectedAgents: [{ agentId: 'ada', models: ['gemini-3.1-pro-preview'] }],
  suppliesDefault: true,
  replacements: [catalog.models[2]],
  default: 'gemini-3.1-pro-preview',
};

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://console.test/' });
  for (const key of ['window', 'document', 'HTMLElement', 'Node', 'MutationObserver', 'sessionStorage', 'localStorage'] as const) {
    try {
      (globalThis as Record<string, unknown>)[key] = dom.window[key];
    } catch {
      Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true });
    }
  }
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  return dom;
}

function stubApi() {
  const api = factoryApi as unknown as Record<string, unknown>;
  const saved = {
    cat: api.getDynamicModelCatalog,
    providers: api.listModelProviders,
    preview: api.getModelProvider,
    retire: api.getModelRetirePreview,
    spend: api.getSubscriptionSpend,
  };
  api.getDynamicModelCatalog = async () => catalog;
  api.listModelProviders = async () => ({
    providers: [
      { id: 'vendor:gemini', name: 'gemini', kind: 'api-key', vendorId: 'gemini', modelCount: 2, models: ['gemini-3.1-pro-preview', 'gemini-3-pro-image'], suppliesDefault: true },
      { id: 'subscription:sub_xai', name: "Dale's Grok Subscription", kind: 'subscription', modelCount: 1, models: ['grok-imagine-image-2.0-grok-sub'], suppliesDefault: false },
    ],
  });
  api.getModelProvider = async () => preview;
  api.getModelRetirePreview = async (name: string) => ({
    model: name,
    affectedAgents: preview.affectedAgents.filter((a) => a.models.includes(name)).map((a) => ({ ...a, replacements: ['gemini-3-pro-image', 'grok-imagine-image-2.0-grok-sub'] })),
    suppliesDefault: preview.default === name,
    replacements: catalog.models.filter((m) => m.name !== name),
    default: preview.default,
  });
  api.getSubscriptionSpend = async () => {
    throw new Error('not used here');
  };
  return () => {
    api.getDynamicModelCatalog = saved.cat;
    api.listModelProviders = saved.providers;
    api.getModelProvider = saved.preview;
    api.getModelRetirePreview = saved.retire;
    api.getSubscriptionSpend = saved.spend;
  };
}

const as = (w: Whoami, node: React.ReactNode) => (
  <AuthContext.Provider
    value={{
      user: { email: '', name: w.actor!.slice(5), actor: w.actor, roles: (w.roles ?? []) as never, provider: 'API key' },
      activeRole: w.roles?.includes('admin') ? 'admin' : 'viewer',
      setActiveRole: () => {},
      isLoading: false,
      hasRole: (r) => (w.roles?.includes('admin') ? true : r === 'viewer'),
      whoami: w,
      actAs: null,
      setActAs: () => {},
    }}
  >
    {node}
  </AuthContext.Provider>
);

let root: Root | undefined;
async function mount(node: React.ReactNode, ready: () => boolean): Promise<string> {
  act(() => root?.unmount());
  const el = document.getElementById('root')!;
  root = createRoot(el);
  await act(async () => root!.render(node));
  const start = Date.now();
  while (!ready() && Date.now() - start < 2000) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  assert.ok(ready(), 'the screen loaded its data');
  return el.innerHTML;
}

describe('AI models sorting, filter and providers', () => {
  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
  });

  it('shows capabilities, sorts by provider, filters by capability, and keeps search', async () => {
    const restore = stubApi();
    const dom = installDom();
    try {
      await mount(as(admin, <ExecutiveOfficeView openWhenEmpty={false} />), () => /gemini-3.1-pro-preview/.test(document.body.innerHTML));
      assert.match(document.body.innerHTML, /Writes text, Reads images, Reasons, Uses tools/);
      assert.match(document.body.innerHTML, />unknown</);
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="sort-provider"]')!.click();
      });
      const names = [...document.querySelectorAll('tbody tr td:first-child span.font-semibold, tbody tr td:first-child span')].map((n) => n.textContent);
      assert.ok(document.querySelector('[data-testid="sort-provider"]')!.textContent?.includes('↑'));
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="sort-provider"]')!.click();
      });
      assert.ok(document.querySelector('[data-testid="sort-provider"]')!.textContent?.includes('↓'));
      const filter = document.querySelector<HTMLSelectElement>('[data-testid="capability-filter"]')!;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value')?.set;
        setter?.call(filter, 'images');
        filter.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
      });
      const tableText = () => document.querySelector('tbody')?.textContent ?? '';
      assert.match(tableText(), /gemini-3-pro-image/);
      assert.doesNotMatch(tableText(), /gemini-3.1-pro-preview/);
      const search = document.querySelector<HTMLInputElement>('input[placeholder="Search models..."]')!;
      await act(async () => {
        search.focus();
        const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set;
        setter?.call(search, 'grok');
        search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
        search.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
      });
      assert.match(tableText(), /grok-imagine-image-2.0-grok-sub/);
      assert.equal(search.value, 'grok');
      void names;
    } finally {
      restore();
      void dom;
    }
  });

  it('lets an admin edit and remove a provider, and hides those actions from others', async () => {
    const restore = stubApi();
    const dom = installDom();
    try {
      const adminHtml = await mount(as(admin, <ExecutiveOfficeView openWhenEmpty={false} />), () => /Connected providers/.test(document.body.innerHTML));
      assert.match(adminHtml, /Edit models/);
      assert.match(adminHtml, /Remove provider/);
      await act(async () => {
        [...document.querySelectorAll('button')].find((b) => b.textContent === 'Edit models')!.click();
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.match(document.body.innerHTML, /gemini-3.8-flash/);
      assert.match(document.body.innerHTML, /Take out/);
      await act(async () => {
        [...document.querySelectorAll('button')].find((b) => b.textContent === 'Close')!.click();
      });
      await act(async () => {
        [...document.querySelectorAll('button')].find((b) => b.textContent === 'Remove provider')!.click();
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.match(document.body.innerHTML, /ada/);
      assert.match(document.body.innerHTML, /New default model/);
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="cancel-remove-provider"]')!.click();
      });
      assert.doesNotMatch(document.body.innerHTML, /data-testid="provider-dialog"/);

      const samHtml = await mount(as(sam, <ExecutiveOfficeView openWhenEmpty={false} />), () => /gemini-3.1-pro-preview/.test(document.body.innerHTML));
      assert.doesNotMatch(samHtml, /Edit models/);
      assert.doesNotMatch(samHtml, /Remove provider/);
      assert.doesNotMatch(samHtml, /Connected providers/);
    } finally {
      restore();
      void dom;
    }
  });
});
