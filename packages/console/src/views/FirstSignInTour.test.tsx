// X1204: first sign-in welcome and tour, and the admin's setup tour.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { SetupTour, WelcomeTour } from './FirstSignInTour.js';
import { GuideSteps } from './SetupGuide.js';
import { modelStepState } from './setup-guide-model.js';
import { noAccessMessage, nextSteps, roleScope, roleName, shouldShowTour, tourStops, welcomeFor, setupTourDue, welcomeVisible, screenForReopenedTour } from './tour-model.js';
import { Header } from '../components/Header.js';
import type { Whoami } from '../auth/access-gate.js';

const operator: Whoami = { actor: 'user:op', roles: ['operator'], grants: [{ role: 'operator', source: 'group', scope: { kind: 'fleet' } }], privileges: { fleet: ['agents.read'], agents: { castle: ['agents.wake', 'approvals.decide'] } } };
const admin: Whoami = { actor: 'user:ad', roles: ['admin'], grants: [{ role: 'admin', scope: { kind: 'fleet' } }], privileges: { fleet: ['approvals.decide', 'grants.manage'] } };
const nobody: Whoami = { actor: 'user:nobody', roles: [], grants: [], privileges: {} };
const screens = (w: Whoami) => tourStops(w).map((s) => s.screen);

describe('X1204 welcome', () => {
  it('AC1: names the role and its scope, and where the role came from', () => {
    const html = renderToStaticMarkup(<WelcomeTour whoami={operator} />);
    assert.match(html, /data-testid="welcome-tour"/);
    assert.match(html, /You are Operator for the whole factory/);
    assert.match(html, /identity-provider group/);
    assert.equal(roleName(admin), 'Admin');
    assert.equal(roleScope({ actor: 'u', roles: [], privileges: { agents: { castle: ['agents.wake'] } } }), 'the agents castle');
  });
  it('names a person who can only decide approvals on an agent, never "No role"', () => {
    const approver: Whoami = { actor: 'u', roles: [], privileges: { agents: { castle: ['approvals.decide'] } } };
    assert.equal(roleName(approver), 'Agent approver');
    assert.equal(welcomeFor(approver).role, 'Agent approver');
    assert.equal(roleName({ actor: 'u', roles: [], privileges: {} }), 'No role');
  });
  it('lists only the parts this role can use', () => {
    assert.ok(screens(admin).includes('studio') && screens(admin).includes('people'));
    assert.ok(!screens(operator).includes('studio'));
    assert.ok(!screens(operator).includes('people'));
    assert.ok(!screens(operator).includes('sign-in'));
  });
  it('gives next steps for the role, including linking accounts and approvals only when the person can decide', () => {
    const ids = (w: Whoami) => nextSteps(w).map((s) => s.id);
    assert.deepEqual(ids(operator), ['link-accounts', 'open-agents', 'approvals']);
    const viewer: Whoami = { actor: 'user:v', roles: ['viewer'], privileges: { fleet: ['agents.read'] } };
    assert.deepEqual(ids(viewer), ['link-accounts', 'open-agents']);
    assert.ok(ids(admin).includes('people'));
  });
  it('AC3: a person with no role is told plainly they have no access yet and who to ask, with no tour', () => {
    const w = welcomeFor(nobody);
    assert.equal(w.hasRole, false);
    assert.match(w.summary, /no access yet|has not granted you anything yet/);
    assert.match(noAccessMessage('user:nobody'), /Ask a factory admin/);
    assert.deepEqual(tourStops(nobody), []);
    assert.deepEqual(nextSteps(nobody), []);
    assert.equal(renderToStaticMarkup(<WelcomeTour whoami={nobody} />), '');
  });
  it('names no identity-provider group, hostname or account id', () => {
    const html = renderToStaticMarkup(<WelcomeTour whoami={{ ...operator, grants: [{ role: 'operator', source: 'group', scope: { kind: 'fleet' }, group: 'corp-staff-group-id' }] as any }} />);
    assert.doesNotMatch(html, /corp-staff-group-id|\.com|\.net|\b\d{12}\b|arn:/);
  });
});

describe('X1204 once, per person, reopenable', () => {
  it('AC1/AC2: shows when the person has not seen it, not when they have, and again when they reopen it', () => {
    assert.equal(shouldShowTour(false, false), true);
    assert.equal(shouldShowTour(true, false), false);
    assert.equal(shouldShowTour(true, true), true);
  });
  it('shows nothing while the flags have not loaded, or when the call failed', () => {
    assert.equal(shouldShowTour(null, false), false);
  });
  it('AC5: the flag lives on the factory (a skip on one browser holds on another)', async () => {
    const { factoryApi } = await import('../api/client.js');
    const calls: Array<[string, string | undefined]> = [];
    const prev = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      calls.push([String(url), init?.method]);
      return new Response(JSON.stringify({ welcome: true, setup: false }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      await factoryApi.setTour({ welcome: true });
      assert.ok(calls.some(([u, m]) => u.endsWith('/me/tour') && m === 'PUT'));
      assert.equal((await factoryApi.getTour()).welcome, true);
    } finally {
      globalThis.fetch = prev;
    }
  });
  it('the user menu offers a way to reopen the tour', () => {
    const html = renderToStaticMarkup(<Header onRefresh={() => {}} isRefreshing={false} onOpenTour={() => {}} />);
    assert.match(html, /data-testid="reopen-tour"/);
    assert.doesNotMatch(renderToStaticMarkup(<Header onRefresh={() => {}} isRefreshing={false} />), /reopen-tour/);
  });
});

describe('X1204 setup tour', () => {
  const passed = modelStepState({ defaultModel: 'm', probe: { model: 'm', code: 200, at: '2026-12-14T12:00:00.000Z', ok: true }, now: new Date('2026-12-14T12:30:00.000Z') });
  it('AC4: the tour and next steps appear after the last step', () => {
    const html = renderToStaticMarkup(<GuideSteps state={passed} admit={{ phase: 'done' }} tour={<SetupTour />} />);
    assert.ok(html.indexOf('data-testid="setup-tour"') > html.indexOf('data-step="hand-off"'));
    assert.match(html, /data-testid="tour-next-steps"/);
  });
  it('is not drawn when the guide is given no tour, and can be reopened from the guide', () => {
    assert.doesNotMatch(renderToStaticMarkup(<GuideSteps state={passed} />), /setup-tour/);
    assert.match(renderToStaticMarkup(<GuideSteps state={passed} onReopenTour={() => {}} />), /data-testid="reopen-setup-tour"/);
  });
});

describe('X1204 review fixes: when the tours are due', () => {
  const base = { managerAdmitted: false, admitDone: false, seen: false as boolean | null, reopened: false, closed: false };
  it('the setup tour is due after a reload when the manager exists and the flag is unseen', () => {
    assert.equal(setupTourDue({ ...base, managerAdmitted: true }), true);
  });
  it('the setup tour is not due before the manager exists, once seen, once closed, or while flags load', () => {
    assert.equal(setupTourDue(base), false);
    assert.equal(setupTourDue({ ...base, managerAdmitted: true, seen: true }), false);
    assert.equal(setupTourDue({ ...base, managerAdmitted: true, closed: true }), false);
    assert.equal(setupTourDue({ ...base, managerAdmitted: true, seen: null }), false);
  });
  it('a fresh admit in this session still shows it, and reopening always does', () => {
    assert.equal(setupTourDue({ ...base, admitDone: true }), true);
    assert.equal(setupTourDue({ ...base, seen: true, reopened: true }), true);
  });
  it('the generic welcome never shows on the setup guide screen', () => {
    assert.equal(welcomeVisible(true, 'guide'), false);
    assert.equal(welcomeVisible(true, 'fleet'), true);
    assert.equal(welcomeVisible(false, 'fleet'), false);
  });
  it('reopening the tour from the setup guide moves off it so the welcome shows', () => {
    const next = screenForReopenedTour('guide');
    assert.notEqual(next, 'guide');
    assert.equal(welcomeVisible(true, next), true);
    assert.equal(screenForReopenedTour('fleet'), 'fleet');
  });
});

describe('ORDER AC1: the tour data follows the shared first-run order', () => {
  it('the admin next steps are titled from the shared list and keep its relative order, ending with the hand-off', async () => {
    const { SETUP_NEXT_STEPS } = await import('./tour-model.js');
    const { FIRST_RUN_ORDER, FIRST_RUN_IDS } = await import('@beercanlabs/factory-contract/first-run-order');
    const ids = SETUP_NEXT_STEPS.map((s) => s.id);
    assert.deepEqual(ids, [...FIRST_RUN_IDS]);
    assert.equal(ids[ids.length - 1], 'hand-off');
    assert.ok(ids.indexOf('channels') < ids.indexOf('link-ids'));
    for (const s of SETUP_NEXT_STEPS) assert.equal(s.text, FIRST_RUN_ORDER.find((o) => o.id === s.id)!.title);
  });
});

describe('ORDER AC1: the tour shows what is done and what is left', () => {
  it('lists all six steps with Done or Left and a progress line', async () => {
    const { SetupTour } = await import('./FirstSignInTour.js');
    const html = renderToStaticMarkup(<SetupTour done={{ models: true, 'manager-model': true, 'agent-builder': false }} />);
    assert.equal((html.match(/data-next="/g) ?? []).length, 6);
    assert.equal((html.match(/data-testid="tour-step-done"/g) ?? []).length, 2);
    assert.equal((html.match(/data-testid="tour-step-left"/g) ?? []).length, 4);
    assert.match(html, /2 of 6 done\. Left: Add the Agent Builder, Set up channels/);
  });
  it('without a done map nothing is claimed', async () => {
    const { SetupTour } = await import('./FirstSignInTour.js');
    assert.doesNotMatch(renderToStaticMarkup(<SetupTour />), /tour-step-done|tour-progress/);
    const { tourProgress, SETUP_NEXT_STEPS } = await import('./tour-model.js');
    assert.equal(tourProgress(SETUP_NEXT_STEPS, undefined).doneCount, 0);
    assert.match(tourProgress(SETUP_NEXT_STEPS, Object.fromEntries(SETUP_NEXT_STEPS.map((s) => [s.id, true]))).text, /All 6 steps are done/);
  });
});
