// After sign-in the console uses the factory role. An admin can send a turn; the role drop-down stays gone.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AgentRecord } from '../api/types.js';
import { CloudflareAuthProvider } from './CloudflareAuth.js';
import { ThemeProvider } from '../context/ThemeContext.js';
import { Header } from '../components/Header.js';
import { Sidebar } from '../components/Sidebar.js';
import { AgentWorkbench } from '../views/AgentWorkbench.js';
import { FleetView } from '../views/FleetView.js';

const manager: AgentRecord = {
  id: 'donna',
  name: 'Donna',
  version: '1.0.0',
  state: 'SLEEPING',
  model: 'test-model',
};

function identity(roles: string[]) {
  return {
    user: { email: 'admin@example.com', name: 'Admin', actor: 'user:admin', roles, provider: 'test' },
    whoami: {
      actor: 'user:admin',
      roles,
      grants: roles.map((role) => ({ role })),
      privileges: { fleet: roles.includes('admin') ? ['agents.read', 'grants.manage', 'agents.wake'] : ['agents.read'], agents: {}, skills: {} },
    },
  };
}

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://console.test/' });
  const assign = (key: string, value: unknown) => {
    try {
      (globalThis as Record<string, unknown>)[key] = value;
    } catch {
      Object.defineProperty(globalThis, key, { value, configurable: true });
    }
  };
  for (const key of ['window', 'document', 'HTMLElement', 'Node', 'MutationObserver', 'sessionStorage', 'localStorage'] as const) {
    assign(key, dom.window[key]);
  }
  assign('navigator', dom.window.navigator);
  assign('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  return dom;
}

function buttonNamed(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(label));
  assert.ok(found, `expected a ${label} button`);
  return found as HTMLButtonElement;
}

async function waitFor(check: () => boolean, what: string) {
  const start = Date.now();
  while (Date.now() - start < 2000) {
    if (check()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
  }
  assert.fail(`timed out waiting for ${what}`);
}

describe('console sign-in uses the factory role', () => {
  let root: Root | undefined;
  let originalFetch: typeof fetch | undefined;

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = undefined;
    if (originalFetch) globalThis.fetch = originalFetch;
  });

  async function signIn(roles: string[]) {
    const dom = installDom();
    originalFetch = globalThis.fetch;
    const body = identity(roles);
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/auth/me')) {
        return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/console-config.json')) {
        return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/replies')) {
        return new Response(JSON.stringify({ replies: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    globalThis.fetch = fetchImpl;
    dom.window.fetch = fetchImpl;

    const mount = document.getElementById('root')!;
    root = createRoot(mount);
    await act(async () => {
      root!.render(
        <ThemeProvider>
          <CloudflareAuthProvider>
            <Header onRefresh={() => {}} isRefreshing={false} />
            <Sidebar currentScreen="workbench" onSelectScreen={() => {}} pendingApprovalsCount={0} activeAgentsCount={0} />
            <FleetView agents={[manager]} onSelectAgent={() => {}} onRefresh={() => {}} />
            <AgentWorkbench agent={manager} agents={[manager]} onSelectAgent={() => {}} onRefresh={() => {}} initialTab="terminal" />
          </CloudflareAuthProvider>
        </ThemeProvider>,
      );
    });
  }

  it('signs in as admin, shows admin permissions, and enables Send', async () => {
    await signIn(['admin']);
    await waitFor(() => (document.querySelector('[data-testid="decide-summary"]')?.textContent ?? '').includes('Admin'), 'role line admin');

    // GAP-438: one role line, no second "Real role" line.
    assert.match(document.querySelector('[data-testid="decide-summary"]')!.textContent ?? '', /^Admin: can change everything/);
    assert.equal(document.querySelector('[data-testid="real-role"]'), null);
    assert.match(document.body.textContent ?? '', /Your role/);
    assert.match(document.body.textContent ?? '', /Admin/);
    assert.match(document.body.textContent ?? '', /Can change everything/);
    assert.equal(document.querySelector('header select'), null);
    assert.equal(buttonNamed('Send').disabled, false);
    assert.equal(buttonNamed('My conversations').disabled, false);
    assert.equal(buttonNamed('Start now').disabled, false);
  });

  it('signs in as viewer and keeps Send disabled', async () => {
    await signIn(['viewer']);
    await waitFor(() => (document.querySelector('[data-testid="decide-summary"]')?.textContent ?? '').includes('Viewer'), 'role line viewer');
    assert.equal(document.querySelector('[data-testid="real-role"]'), null);

    assert.match(document.body.textContent ?? '', /Can look at agents/);
    assert.equal(buttonNamed('Send').disabled, true);
    // GAP-456: a viewer can never start an agent they hold nothing on, so Agents does not show Start now at all.
    assert.equal([...document.querySelectorAll('button')].some((b) => (b.textContent ?? '').includes('Start now')), false);
  });
});
