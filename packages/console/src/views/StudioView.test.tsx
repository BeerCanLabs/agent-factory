// GAP-425 (console map demo d3): Studio reports real results. Success appears only from the API's answer, a refused
// registration clears it and shows the server's own reasons, and the example manifest names no cloud account.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { AuthContext } from '../auth/CloudflareAuth.js';
import { StudioView } from './StudioView.js';
import { STUDIO_EXAMPLE_MANIFEST, parseStudioManifest, studioRegistrationBody } from './studio-model.js';

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://console.test/' });
  const assign = (key: string, value: unknown) => {
    try {
      (globalThis as Record<string, unknown>)[key] = value;
    } catch {
      Object.defineProperty(globalThis, key, { value, configurable: true });
    }
  };
  for (const key of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'Node', 'Event', 'KeyboardEvent', 'MutationObserver', 'sessionStorage', 'localStorage'] as const) {
    assign(key, dom.window[key]);
  }
  assign('navigator', dom.window.navigator);
  assign('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  return dom;
}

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

const registerButton = () =>
  [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Check and add the agent')) as HTMLButtonElement;
const success = () => document.querySelector('[data-studio-success]');
const failure = () => document.querySelector('[data-studio-failure]');

describe('GAP-425 d3: Studio reports real results', () => {
  let root: Root | undefined;
  let originalFetch: typeof fetch | undefined;

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = undefined;
    if (originalFetch) globalThis.fetch = originalFetch;
  });

  async function mount(answer: (body: any) => Promise<Response> | Response) {
    installDom();
    originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/registry/agents') && init?.method === 'POST') return answer(JSON.parse(String(init.body)));
      return json({});
    }) as typeof fetch;
    root = createRoot(document.getElementById('root')!);
    await act(async () => {
      root!.render(
        <AuthContext.Provider value={adminAuth}>
          <StudioView onRefresh={() => {}} />
        </AuthContext.Provider>,
      );
    });
  }

  it('the example manifest carries no cloud account id and parses to the cartridge the API reads', () => {
    assert.doesNotMatch(STUDIO_EXAMPLE_MANIFEST, /\d{12}|amazonaws|dkr\.ecr|ANTHROPIC_API_KEY/);
    const parsed = parseStudioManifest(STUDIO_EXAMPLE_MANIFEST);
    assert.ok(parsed.ok);
    assert.equal(parsed.cartridge.id, 'my-agent');
    assert.deepEqual(studioRegistrationBody(parsed.cartridge, ''), { cartridge: parsed.cartridge });
    assert.deepEqual(studioRegistrationBody(parsed.cartridge, ' https://github.com/o/r.git '), { cartridge: parsed.cartridge, repo: 'https://github.com/o/r.git' });
    assert.equal(parseStudioManifest('id: [').ok, false);
  });

  it('shows no success before the API answers, then the recorded agent and a Deploy it now button', async () => {
    let release: ((r: Response) => void) | undefined;
    let sent: any;
    await mount((body) => {
      sent = body;
      return new Promise<Response>((r) => (release = r));
    });
    await act(async () => {
      registerButton().click();
    });
    await waitFor(() => sent !== undefined, 'the registration call');
    assert.equal(sent.cartridge.id, 'my-agent', 'the cartridge is sent as an object the API reads');
    assert.equal(sent.manifestYaml, undefined);
    assert.equal(success(), null, 'no success text while the API has not answered');
    assert.doesNotMatch(document.body.textContent ?? '', /Pre-Flight Passed/);

    await act(async () => {
      release!(json({ id: 'my-agent', name: 'My Agent', version: '1.0.0', state: 'PENDING_DEPLOY', model: 'm', warnings: ['memory.archetype "x" is deprecated'] }, 201));
    });
    await waitFor(() => success() !== null, 'the success panel');
    assert.match(success()!.textContent ?? '', /Added My Agent\./);
    assert.match(success()!.textContent ?? '', /It is not deployed\./);
    assert.doesNotMatch(success()!.textContent ?? '', /PENDING_DEPLOY/);
    assert.match(success()!.textContent ?? '', /deprecated/);
    assert.match(success()!.textContent ?? '', /Deploy it now/);
  });

  it('a refused registration shows the server reasons and clears an earlier success', async () => {
    let calls = 0;
    await mount(() => {
      calls += 1;
      return calls === 1
        ? json({ id: 'my-agent', name: 'My Agent', version: '1.0.0', state: 'PENDING_DEPLOY', model: 'm' }, 201)
        : json({ error: 'invalid_roles', reasons: ['role "ops" names skill "deploy" that the cartridge does not declare'] }, 422);
    });
    await act(async () => {
      registerButton().click();
    });
    await waitFor(() => success() !== null, 'the first success');

    await act(async () => {
      registerButton().click();
    });
    await waitFor(() => failure() !== null, 'the failure panel');
    assert.equal(success(), null, 'the failure clears the earlier success');
    assert.match(failure()!.textContent ?? '', /invalid_roles, HTTP 422/);
    assert.match(failure()!.textContent ?? '', /role "ops" names skill "deploy"/);
  });
});
