// SK4: the ready pool's switch and number, for a factory admin, through the real component with a fetch stub.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { offences } from '@beercanlabs/factory-conformance/plain-language';
import { AuthContext } from '../auth/CloudflareAuth.js';
import type { Whoami } from '../auth/access-gate.js';
import { ReadyPool, poolSpeedLine } from './ReadyPool.js';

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


const who = (role: string): Whoami => ({ actor: 'user:sam', roles: [role], privileges: { fleet: [] } }) as Whoami;
const auth = (whoami: Whoami) => ({ user: null, activeRole: 'viewer', setActiveRole: () => {}, isLoading: false, hasRole: () => false, whoami, actAs: null, setActAs: () => {} }) as never;
const realFetch = globalThis.fetch;
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  globalThis.fetch = realFetch;
});
const settle = () => act(async () => new Promise((r) => setTimeout(r, 5)));

async function show(role: string, over: Record<string, unknown> = {}, refuse = false) {
  const sent: unknown[] = [];
  let now = { enabled: false, size: 2, maxSize: 20, supported: true, waiting: 0, starting: 0, estMonthlyUsd: 18, estMonthlyUsdPerContainer: 9, secondsToFirstModelCall: { cold: 21 }, ...over };
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      if (refuse) return new Response(JSON.stringify({ error: 'ready_pool_not_saved' }), { status: 503 });
      sent.push(JSON.parse(String(init.body)));
      now = { ...now, ...(sent.at(-1) as object), starting: 1 };
    }
    return new Response(JSON.stringify(now), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const at = document.getElementById('root')!;
  await act(async () => {
    root = createRoot(at);
    root.render(
      <AuthContext.Provider value={auth(who(role))}>
        <ReadyPool />
      </AuthContext.Provider>,
    );
  });
  await settle();
  return { at, sent };
}

describe('SK4 the ready pool in the console', () => {
  it('SK4 is off, shows its cost, and an admin turns it on', async () => {
    const { at, sent } = await show('admin');
    const box = at.querySelector<HTMLInputElement>('input[type=checkbox]')!;
    assert.equal(box.checked, false);
    assert.match(at.textContent!, /Costs about \$18 a month/);
    assert.deepEqual(offences('fleet', at.innerHTML), []);
    await act(async () => box.click());
    await settle();
    assert.deepEqual(sent, [{ enabled: true }]);
    assert.match(at.querySelector('[role=status]')!.textContent!, /0 ready now, 1 getting ready/);
    assert.deepEqual(offences('fleet', at.innerHTML), []);
  });

  it('SK4 anyone else does not see it', async () => {
    for (const role of ['operator', 'viewer']) {
      const { at } = await show(role);
      assert.equal(at.innerHTML, '');
      await act(async () => root?.unmount());
    }
  });

  it('SK4 the number is saved, and one that is too large is not sent', async () => {
    const { at, sent } = await show('admin');
    const field = at.querySelector<HTMLInputElement>('input[type=number]')!;
    const type = (v: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(field, v);
        field.dispatchEvent(new window.Event('input', { bubbles: true }));
      });
    const save = at.querySelector('button')!;
    await type('99');
    assert.equal(save.disabled, true);
    await type('4');
    assert.match(at.textContent!, /about \$36 a month/);
    await act(async () => save.click());
    await settle();
    assert.deepEqual(sent, [{ size: 4 }]);
  });

  it('SK4 a refusal is said, and a factory that cannot do it says so', async () => {
    const { at } = await show('admin', {}, true);
    await act(async () => at.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
    await settle();
    assert.ok(at.querySelector('[role=alert]'));
    await act(async () => root?.unmount());
    const none = await show('admin', { supported: false });
    assert.equal(none.at.querySelector('input')!.disabled, true);
    assert.match(none.at.textContent!, /cannot keep places ready/);
  });

  it('RT4 says how long both kinds of start take', () => {
    assert.equal(poolSpeedLine({}), undefined);
    assert.match(poolSpeedLine({ cold: 20, ready: 3 })!, /20 seconds when they had to start up, and 3 seconds when a place was ready/);
  });
});
