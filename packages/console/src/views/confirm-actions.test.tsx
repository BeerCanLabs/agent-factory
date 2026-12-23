// GAP-425 (console map demo d2): destructive actions ask first. Each one opens a confirm that names its consequence
// before any call reaches the API, Cancel calls nothing, and Delete permanently needs the agent retired and its name typed.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import type { AgentRecord } from '../api/types.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import { KeysView } from './KeysView.js';
import { PeopleView } from './PeopleView.js';
import { FleetView } from './FleetView.js';
import { AgentWorkbench } from './AgentWorkbench.js';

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

// React DOM decides at load time whether the `input` event exists, so the DOM goes in before it is imported.
installDom();
const { createRoot } = await import('react-dom/client');

const adminAuth = {
  user: { roles: ['admin'] } as never,
  activeRole: 'admin' as const,
  setActiveRole: () => {},
  isLoading: false,
  hasRole: () => true,
  actAs: null,
  setActAs: () => {},
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function waitFor(check: () => boolean, what: string, ms = 3000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (check()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
  }
  assert.fail(`timed out waiting for ${what}`);
}

const dialog = () => document.querySelector('[role="dialog"]') as HTMLElement | null;

function button(match: (b: HTMLButtonElement) => boolean, what: string, scope: ParentNode = document): HTMLButtonElement {
  const found = [...scope.querySelectorAll('button')].find(match);
  assert.ok(found, `expected the ${what} button`);
  return found as HTMLButtonElement;
}
const byText = (text: string) => (b: HTMLButtonElement) => (b.textContent ?? '').trim() === text;
const byLabel = (label: string) => (b: HTMLButtonElement) => b.getAttribute('aria-label') === label;

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
}

async function type(input: HTMLInputElement, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}

describe('GAP-425 d2: destructive actions ask first', () => {
  let root: Root | undefined;
  let originalFetch: typeof fetch | undefined;
  let writes: string[] = [];

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = undefined;
    if (originalFetch) globalThis.fetch = originalFetch;
    writes = [];
  });

  async function mount(node: React.ReactNode, gets: Record<string, unknown>) {
    installDom();
    originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method !== 'GET') {
        writes.push(`${method} ${url.replace(/^.*\/api\/v1/, '')}`);
        return json({ ok: true });
      }
      const hit = Object.entries(gets).find(([path]) => url.includes(path));
      return json(hit ? hit[1] : {});
    }) as typeof fetch;
    root = createRoot(document.getElementById('root')!);
    await act(async () => {
      root!.render(<AuthContext.Provider value={adminAuth}>{node}</AuthContext.Provider>);
    });
  }

  /** Opens the confirm, checks its words, cancels (nothing sent), opens it again and confirms (one call sent). */
  async function confirmFlow(open: () => HTMLButtonElement, consequence: RegExp, confirmLabel: string, expected: string) {
    await click(open());
    assert.ok(dialog(), 'a confirm opens');
    assert.match(dialog()!.textContent ?? '', consequence);
    assert.deepEqual(writes, [], 'nothing is sent before the person confirms');
    await click(button(byText('Cancel'), 'Cancel', dialog()!));
    assert.equal(dialog(), null, 'Cancel closes the confirm');
    assert.deepEqual(writes, [], 'Cancel changes nothing');
    await click(open());
    await click(button(byText(confirmLabel), confirmLabel, dialog()!));
    await waitFor(() => writes.length > 0, `the ${confirmLabel} call`);
    assert.deepEqual(writes, [expected]);
  }

  const keyGets = {
    '/keys': { keys: [{ id: 'key-1', deviceFamily: 'cli', revokedAt: null }] },
    '/account/refresh-families': {
      refreshFamilies: [{ familyId: 'fam-1', clientId: 'c1', clientName: 'Factory CLI', holder: 'person', createdAt: '2026-12-01T00:00:00Z', expiresAt: '2026-12-31T00:00:00Z', generation: 1 }],
    },
  };

  it('Revoke key asks first and says the key stops working', async () => {
    await mount(<KeysView />, keyGets);
    await waitFor(() => document.body.textContent!.includes('key-1'), 'the key row');
    const revoke = () => button((b) => byText('Revoke')(b) && b.closest('tr')?.textContent?.includes('key-1') === true, 'Revoke key');
    await confirmFlow(revoke, /stops working now/, 'Revoke', 'DELETE /keys/key-1');
  });

  it('Rotate key asks first and says the old key stops working', async () => {
    await mount(<KeysView />, keyGets);
    await waitFor(() => document.body.textContent!.includes('key-1'), 'the key row');
    await confirmFlow(() => button(byText('Rotate'), 'Rotate'), /current key stops working now/, 'Rotate', 'POST /keys/key-1/rotate');
  });

  it('Revoke refresh family asks first and says the app is signed out', async () => {
    await mount(<KeysView />, keyGets);
    await waitFor(() => document.body.textContent!.includes('Factory CLI'), 'the refresh family row');
    const revoke = () => button((b) => byText('Revoke')(b) && b.closest('tr')?.textContent?.includes('Factory CLI') === true, 'Revoke family');
    await confirmFlow(revoke, /signed out/, 'Revoke', 'DELETE /account/refresh-families/fam-1');
  });

  it('removing a role chip asks first and says what the person loses', async () => {
    await mount(<PeopleView />, {
      '/principals': { principals: [{ id: 'user:ada', displayName: 'Ada' }] },
      '/grants': { grants: [{ id: 'g-1', subject: 'user:ada', role: 'operator', scope: { kind: 'fleet' } }] },
      '/registry/agents': [],
    });
    await waitFor(() => document.querySelector('[aria-label="Revoke operator"]') !== null, 'the role chip');
    await confirmFlow(() => button(byLabel('Revoke operator'), 'role x'), /Ada loses the operator role on the whole fleet/, 'Remove role', 'DELETE /grants/g-1');
  });

  it('Pause asks first and says the agent will not wake or answer', async () => {
    const ada: AgentRecord = { id: 'ada', name: 'Ada', version: '1.0.0', state: 'SLEEPING', model: 'test-model' };
    await mount(<FleetView agents={[ada]} onSelectAgent={() => {}} onRefresh={() => {}} />, {});
    await confirmFlow(() => button((b) => b.title === 'Quarantine / Pause Agent', 'Pause'), /will not wake or answer anyone/, 'Pause', 'POST /agents/ada/pause');
  });

  it('Delete permanently is offered only after Retire, and only with the agent name typed', async () => {
    const live: AgentRecord = { id: 'ada', name: 'Ada', version: '1.0.0', state: 'SLEEPING', model: 'test-model' };
    await mount(<AgentWorkbench agent={live} agents={[live]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="lifecycle" unreadCount={0} />, {});
    assert.equal(button(byText('Execute Permanent Purge'), 'purge').disabled, true, 'not offered before the agent is retired');
    act(() => root!.unmount());

    const retired: AgentRecord = { ...live, state: 'RETIRED_PENDING_PURGE' };
    await mount(<AgentWorkbench agent={retired} agents={[retired]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="lifecycle" unreadCount={0} />, {});
    const purge = button(byText('Execute Permanent Purge'), 'purge');
    assert.equal(purge.disabled, false);
    await click(purge);
    assert.match(dialog()!.textContent ?? '', /cannot be undone/);
    const confirmButton = () => button(byText('Delete permanently'), 'Delete permanently', dialog()!);
    assert.equal(confirmButton().disabled, true, 'disabled until the name is typed');
    const input = dialog()!.querySelector('input[data-confirm-type]') as HTMLInputElement;
    await type(input, 'Ad');
    assert.equal(confirmButton().disabled, true, 'a partial name is not enough');
    await click(button(byText('Cancel'), 'Cancel', dialog()!));
    assert.deepEqual(writes, [], 'Cancel changes nothing');

    await click(button(byText('Execute Permanent Purge'), 'purge'));
    await type(dialog()!.querySelector('input[data-confirm-type]') as HTMLInputElement, 'Ada');
    assert.equal(confirmButton().disabled, false);
    // The success path still reports with the existing alert; the test only needs the call.
    (globalThis as { alert?: unknown }).alert = () => {};
    (window as unknown as { alert: unknown }).alert = () => {};
    await click(confirmButton());
    await waitFor(() => writes.length > 0, 'the purge call');
    assert.deepEqual(writes, ['POST /registry/agents/ada/purge']);
  });

  it('Retire asks first in the page and says the agent can be reinstated', async () => {
    const live: AgentRecord = { id: 'ada', name: 'Ada', version: '1.0.0', state: 'SLEEPING', model: 'test-model' };
    await mount(<AgentWorkbench agent={live} agents={[live]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="lifecycle" unreadCount={0} />, {});
    (window as unknown as { alert: unknown }).alert = () => {};
    await confirmFlow(() => button(byText('Trigger Soft-Retirement'), 'Retire'), /you can reinstate it/, 'Retire', 'POST /registry/agents/ada/retire');
  });
});
