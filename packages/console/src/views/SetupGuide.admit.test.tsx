// GAP-399: first-run house-staff buttons admit and then deploy, matching the Factory Manager.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ADMITTED_AGENT_ID } from '../api/client.js';
import { SetupGuide } from './SetupGuide.js';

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

async function waitFor(check: () => boolean, what: string, ms = 8000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (check()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
  }
  assert.fail(`timed out waiting for ${what}`);
}

describe('GAP-399: first-run setup deploys house staff after admit', () => {
  let root: Root | undefined;
  let originalFetch: typeof fetch | undefined;

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = undefined;
    if (originalFetch) globalThis.fetch = originalFetch;
  });

  it('Admit and deploy for Agent Builder, Skill Builder, and Chuck Finley each calls admit then deploy', async () => {
    installDom();
    originalFetch = globalThis.fetch;
    const calls: string[] = [];
    const deployed = new Set<string>();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push(`${method} ${url}`);
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      if (url.includes('/models/probe') && method === 'GET') {
        return json({ model: 'm', probe: { model: 'm', at: new Date().toISOString(), ok: true, code: 200 } });
      }
      if (url.includes('/first-run/steps')) {
        return json({ steps: { models: true, 'manager-model': true, 'agent-builder': false, channels: false, 'link-ids': false, 'hand-off': false }, next: 'agent-builder', nextLabel: 'Add the Agent Builder' });
      }
      if (url.includes('/me/tour')) return json({ welcome: true, setup: true });
      if (url.endsWith('/models') && method === 'GET') return json({ models: [{ name: 'm' }], staged: [], default: 'm', templates: {} });
      if (url.includes('/models/catalog') || url.includes('/subagents') || url.includes('/helpers')) return json([]);
      const admit = /\/(agent-builder|skill-builder|finley)\/admit$/.exec(url);
      if (admit && method === 'POST') return json({ agentId: admit[1], admitted: true, alreadyAdmitted: false, state: 'PENDING_DEPLOY' });
      const deploy = /\/registry\/agents\/([^/]+)\/deploy$/.exec(url);
      if (deploy && method === 'POST') {
        deployed.add(deploy[1]);
        return json({ ok: true });
      }
      const one = /\/registry\/agents\/([^/?]+)$/.exec(url);
      if (one && method === 'GET') return json({ id: one[1], name: one[1], state: deployed.has(one[1]) ? 'SLEEPING' : 'PENDING_DEPLOY' });
      return json({});
    }) as typeof fetch;

    const host = document.getElementById('root')!;
    root = createRoot(host);
    await act(async () => {
      root!.render(<SetupGuide agents={[{ id: ADMITTED_AGENT_ID, state: 'SLEEPING' }]} managerAdmitted />);
    });
    await waitFor(() => Boolean([...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Admit and deploy the Agent Builder'))), 'the Agent Builder admit-and-deploy button');

    for (const [label, id] of [
      ['Admit and deploy the Agent Builder', 'agent-builder'],
      ['Admit and deploy the Skill Builder', 'skill-builder'],
      ['Admit and deploy Chuck Finley', 'finley'],
    ] as const) {
      await act(async () => {
        buttonNamed(label).click();
      });
      await waitFor(() => calls.some((c) => c === `POST /api/v1/${id}/admit`) && calls.some((c) => c === `POST /api/v1/registry/agents/${id}/deploy`), `${id} admit then deploy`);
      await waitFor(() => (document.body.textContent ?? '').includes(id === 'finley' ? 'Chuck Finley is deployed' : id === 'agent-builder' ? 'The Agent Builder is deployed' : 'The Skill Builder is deployed'), `${id} deployed`);
    }
  });
});
