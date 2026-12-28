// RT7: the always-ready switch on an agent's Status tab, with its cost beside it, driven through the real component with a
// fetch stub standing in for the factory.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { offences } from '@beercanlabs/factory-conformance/plain-language';
import { AuthContext } from '../auth/CloudflareAuth.js';
import type { Whoami } from '../auth/access-gate.js';
import { AlwaysWarm, warmCostLine, warmSpeedLine } from './AlwaysWarm.js';

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://console.test/' });
  const assign = (key: string, value: unknown) => {
    try {
      (globalThis as Record<string, unknown>)[key] = value;
    } catch {
      Object.defineProperty(globalThis, key, { value, configurable: true });
    }
  };
  for (const key of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'Node', 'Event', 'KeyboardEvent', 'MutationObserver', 'sessionStorage', 'localStorage'] as const) {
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


const owner: Whoami = { actor: 'user:sam', roles: ['viewer'], privileges: { fleet: [], agents: { ada: ['agents.settings.set'] } } };
const viewer: Whoami = { actor: 'user:kim', roles: ['viewer'], privileges: { fleet: [] } };
const auth = (whoami: Whoami) => ({ user: null, activeRole: 'viewer', setActiveRole: () => {}, isLoading: false, hasRole: () => false, whoami, actAs: null, setActAs: () => {} }) as never;
const ada = { id: 'ada', name: 'Ada' };
const realFetch = globalThis.fetch;
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  globalThis.fetch = realFetch;
});

/** A factory that holds the switch. */
function factory(over: Record<string, unknown> = {}, refuse = false) {
  const sent: unknown[] = [];
  let on = false;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      if (refuse) return new Response(JSON.stringify({ error: 'policy_not_set' }), { status: 409 });
      sent.push(JSON.parse(String(init.body)));
      on = (sent.at(-1) as { alwaysWarm: boolean }).alwaysWarm;
    }
    return new Response(JSON.stringify({ alwaysWarm: on, warm: { supported: true, estMonthlyUsd: 9, waiting: false, secondsToFirstModelCall: { cold: 21.4 }, ...over } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  return sent;
}
async function show(who: Whoami) {
  const at = document.getElementById('root')!;
  await act(async () => {
    root = createRoot(at);
    root.render(
      <AuthContext.Provider value={auth(who)}>
        <AlwaysWarm agent={ada} />
      </AuthContext.Provider>,
    );
  });
  await act(async () => new Promise((r) => setTimeout(r, 5)));
  return at;
}

describe('RT7 the always-ready switch', () => {
  it('RT7 is off, shows its cost and what starts take now, and the owner turns it on', async () => {
    const sent = factory();
    const at = await show(owner);
    const box = at.querySelector('input')!;
    assert.equal(box.checked, false);
    assert.match(at.textContent!, /Costs about \$9 a month/);
    assert.match(at.textContent!, /21\.4 seconds when it had to start up/);
    assert.deepEqual(offences('status', at.innerHTML), []);
    await act(async () => box.click());
    await act(async () => new Promise((r) => setTimeout(r, 5)));
    assert.deepEqual(sent, [{ alwaysWarm: true }]);
    assert.equal(at.querySelector('[data-always-warm]')!.getAttribute('data-always-warm'), 'on');
    assert.deepEqual(offences('status', at.innerHTML), []);
  });

  it('RT7 someone who may not change the agent does not see it', async () => {
    factory();
    assert.equal((await show(viewer)).innerHTML, '');
  });

  it('RT7 a refusal is said and the switch stays off', async () => {
    factory({}, true);
    const at = await show(owner);
    await act(async () => at.querySelector('input')!.click());
    await act(async () => new Promise((r) => setTimeout(r, 5)));
    assert.equal(at.querySelector('input')!.checked, false);
    assert.ok(at.querySelector('[role=alert]'));
  });

  it('RT7 a factory that cannot do it says so', async () => {
    factory({ supported: false });
    const at = await show(owner);
    assert.equal(at.querySelector('input')!.disabled, true);
    assert.match(at.textContent!, /cannot keep an agent ready/);
  });

  it('RT4 says both times once both are measured, and nothing before', () => {
    assert.equal(warmSpeedLine({}), undefined);
    assert.equal(warmSpeedLine({ cold: 20, ready: 2.5 }), 'Measured on its latest work, it started thinking after 20 seconds when it had to start up, and 2.5 seconds when it was ready.');
    assert.match(warmCostLine(0), /nothing extra/);
  });
});
