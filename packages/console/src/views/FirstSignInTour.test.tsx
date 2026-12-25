// X1204: first sign-in welcome and tour, and the admin's setup tour.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { SetupTour, WelcomeTour } from './FirstSignInTour.js';
import { GuideSteps } from './SetupGuide.js';
import { modelStepState } from './setup-guide-model.js';
import { charsForStep, SETUP_TOUR, avatarMood, isComplete, nextIndex, prevIndex, revealedText, spokenSteps, trailStates, noAccessMessage, nextSteps, roleScope, roleName, shouldShowTour, tourStops, welcomeFor, setupTourDue, welcomeVisible, screenForReopenedTour, completionFocus, startTypewriter, runPrimary, keyAction } from './tour-model.js';
import { FIRST_RUN_STEPS, checklist, doneStepIds, managerAdmitted, onProgress, replyBelongsHere, startReadinessPoll, submitAsk, resumeIndex } from './tour-progress.js';
import { NOT_SET_UP_LINE, askAgent, type AskClient } from './tour-ask.js';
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
    // GAP-438: an agent's owner or member is named for that agent, never for the whole factory.
    assert.equal(roleScope({ actor: 'u', roles: [], privileges: { agents: { castle: ['agents.wake'] } } }), 'castle');
    assert.equal(roleScope({ actor: 'u', roles: ['viewer'], privileges: { agents: { castle: ['approvals.decide', 'agents.wake'] } } }, { castle: 'Castle' }), 'Castle');
  });
  it('names a person who can only decide approvals on an agent, never "No role"', () => {
    const approver: Whoami = { actor: 'u', roles: [], privileges: { agents: { castle: ['approvals.decide'] } } };
    // GAP-438: deciding approvals for an agent is what its owner does, so the welcome names them its owner.
    assert.equal(roleName(approver), 'Owner');
    assert.equal(welcomeFor(approver).role, 'Owner');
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
  it('AC4: the setup tour docks in the lower right, not at the bottom of the guide scroll', () => {
    const html = renderToStaticMarkup(<GuideSteps state={passed} admit={{ phase: 'done' }} />);
    assert.doesNotMatch(html, /data-testid="setup-tour"/);
    const tour = renderToStaticMarkup(<SetupTour onSkip={() => {}} />);
    assert.match(tour, /data-testid="setup-tour"/);
    assert.match(tour, /data-docked="true"/);
    assert.match(tour, /data-testid="setup-tour-dock"/);
    assert.match(tour, /src="\/flow-mascot-3d\.png"/);
    assert.match(tour, /Skip the tour/);
    assert.match(tour, /Skip step/);
    assert.match(renderToStaticMarkup(<SetupTour initialIndex={SETUP_TOUR.length + 1} />), /data-testid="tour-next-steps"/);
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
  it('the first-login greeting shows on the setup guide, where a fresh admin lands', () => {
    assert.equal(welcomeVisible(true, 'guide'), true);
    assert.equal(welcomeVisible(true, 'fleet'), true);
    assert.equal(welcomeVisible(false, 'fleet'), false);
    assert.equal(welcomeVisible(false, 'guide'), false);
  });
  it('reopening the greeting from the setup guide stays on the guide, and the greeting still shows', () => {
    const next = screenForReopenedTour('guide');
    assert.equal(next, 'guide');
    assert.equal(welcomeVisible(true, next), true);
    assert.equal(screenForReopenedTour('fleet'), 'fleet');
  });
});

describe('TOUR-1 animated tutorial', () => {
  const count = spokenSteps('hi', tourStops(admin)).length;
  const html = (i = 0, reduced = false) => renderToStaticMarkup(<WelcomeTour whoami={admin} initialIndex={i} reducedMotion={reduced} />);
  const speech = (h: string) => /data-testid="tour-speech"[^>]*>([^<]*)</.exec(h)?.[1] ?? '';

  it('AC1: a fresh tour shows the avatar, the speech for step 1 only, and a trail of every step', () => {
    const h = html();
    assert.match(h, /data-testid="tour-avatar"/);
    assert.match(h, /data-step="hello"/);
    assert.match(speech(h), /You are Admin/);
    assert.doesNotMatch(h, /See every agent/);
    assert.equal((h.match(/data-trail=/g) ?? []).length, count);
    assert.equal((h.match(/data-trail="current"/g) ?? []).length, 1);
    assert.doesNotMatch(h, /data-testid="tour-next-steps"/);
  });
  it('AC2: Next and the primary action advance, Back returns, with a transition class', () => {
    assert.equal(nextIndex(0, count), 1);
    assert.equal(prevIndex(1, count), 0);
    assert.equal(prevIndex(0, count), 0);
    assert.equal(nextIndex(count - 1, count), count);
    assert.equal(nextIndex(count, count), count);
    assert.match(speech(html(1)), /Your agents|See every agent/);
    assert.match(html(1), /tour-step/);
    assert.match(html(1), /data-testid="tour-primary"/);
    assert.match(html(1), /data-testid="tour-skip-step"/);
    assert.match(html(0), /data-testid="tour-back"[^>]*disabled/);
    assert.deepEqual(trailStates(2, 4), ['done', 'done', 'current', 'todo']);
  });
  it('AC3: reduced motion shows the full line at once, a still avatar, no transition class, and every step is reachable', () => {
    const line = 'A line of speech';
    assert.equal(revealedText(line, 0, true), line);
    assert.equal(revealedText(line, 3, false), 'A l');
    assert.equal(avatarMood(0, 3, 0, line.length, true), 'idle');
    assert.equal(avatarMood(0, 3, 0, line.length, false), 'talking');
    assert.equal(avatarMood(0, 3, line.length, line.length, false), 'idle');
    const h = html(1, true);
    assert.doesNotMatch(h, /tour-step/);
    assert.match(h, /data-mood="idle"/);
    assert.match(/data-testid="tour-speech-visible">([^<]*)</.exec(h)![1], /See every agent|Your agents/);
    for (let i = 0; i < count; i++) assert.match(html(i, true), /data-testid="tour-primary"/);
  });
  it('AC4: controls are real buttons (keyboard reachable) and the speech is real text in a live region', () => {
    const h = html(1);
    for (const id of ['tour-primary', 'tour-back', 'tour-skip-step']) assert.match(h, new RegExp(`<button[^>]*data-testid="${id}"`));
    assert.doesNotMatch(h, /<button[^>]*tabindex="-1"/i);
    assert.match(h, /<p class="sr-only" role="status" aria-live="polite" data-testid="tour-speech">[^<]+</);
    assert.match(h, /aria-hidden="true" data-testid="tour-speech-visible"/);
    assert.match(h, /aria-current="step"/);
    assert.match(h, /aria-label="The Factory Manager"/);
  });
  it('AC5: the last step leads to a completion state that can be closed, and the tour reopens from the Setup entry', () => {
    assert.equal(isComplete(count, count), true);
    assert.equal(isComplete(count - 1, count), false);
    assert.equal(prevIndex(count, count), count - 1);
    const h = html(count);
    assert.match(h, /data-step="complete"/);
    assert.match(h, /data-mood="celebrating"/);
    assert.match(h, /data-testid="tour-next-steps"/);
    assert.doesNotMatch(renderToStaticMarkup(<WelcomeTour whoami={admin} initialIndex={count} onDone={() => {}} />), /tour-primary/);
    assert.match(renderToStaticMarkup(<WelcomeTour whoami={admin} initialIndex={count} onDone={() => {}} />), /data-testid="tour-close"/);
    assert.equal(shouldShowTour(true, true), true);
    assert.match(renderToStaticMarkup(<GuideSteps state={modelStepState({ defaultModel: 'm', probe: { model: 'm', code: 200, at: '2026-12-14T12:00:00.000Z', ok: true }, now: new Date('2026-12-14T12:30:00.000Z') })} onReopenTour={() => {}} />), /reopen-setup-tour/);
  });
  it('works for the setup tour too, from the same step data', () => {
    const h = renderToStaticMarkup(<SetupTour />);
    assert.match(h, /data-step="hello"/);
    assert.equal((h.match(/data-trail=/g) ?? []).length, SETUP_TOUR.length + 1);
  });
  it('the live region sits outside the per-step keyed block so it persists across steps', () => {
    const h = html(1);
    assert.ok(h.indexOf('data-testid="tour-speech"') < h.indexOf('class="flex items-start gap-3'));
    assert.equal((h.match(/role="status"/g) ?? []).length, 1);
  });
  it('the setup tour can take the admin to the step screen, and still offers Next', () => {
    const plain = renderToStaticMarkup(<SetupTour reducedMotion={false} initialIndex={1} />);
    assert.match(plain, /data-testid="tour-primary"[^>]*>Next</);
    const guided = renderToStaticMarkup(<SetupTour reducedMotion={false} initialIndex={1} onVisit={() => {}} />);
    assert.match(guided, /Take me there/);
    assert.match(guided, /data-testid="tour-next"/);
    assert.match(guided, /data-step="fleet"|Fleet Command/);
  });
  it('the typewriter reveals in steps, stops its own timer once the line is fully shown, and can be cancelled', () => {
    const run = (cancelAfter?: number) => {
      let tick: (() => void) | undefined;
      const cleared: unknown[] = [];
      const seen: number[] = [];
      const cancel = startTypewriter(5, (n) => seen.push(n), { setInterval: (fn) => ((tick = fn), 'h1'), clearInterval: (h) => cleared.push(h) });
      for (let i = 0; i < (cancelAfter ?? 5); i++) tick!();
      return { seen, cleared, cancel };
    };
    const r = run();
    assert.deepEqual(r.seen, [2, 4, 5, 5, 5]);
    assert.equal(r.cleared[0], 'h1');
    const early = run(1);
    assert.deepEqual(early.seen, [2]);
    assert.deepEqual(early.cleared, []);
    early.cancel();
    assert.deepEqual(early.cleared, ['h1']);
  });
  it('Next, Back and the primary action behave: the primary visits the step screen then advances; arrows move within bounds', () => {
    let index = 0;
    const visited: string[] = [];
    const advance = () => { index = nextIndex(index, count); };
    runPrimary('studio', (s) => visited.push(s), advance);
    assert.deepEqual(visited, ['studio']);
    assert.equal(index, 1);
    runPrimary(undefined, (s) => visited.push(s), advance);
    runPrimary('fleet', undefined, advance);
    assert.deepEqual(visited, ['studio']);
    assert.equal(index, 3);
    assert.equal(keyAction('ArrowRight', 1, false), 'next');
    assert.equal(keyAction('ArrowRight', count, true), null);
    assert.equal(keyAction('ArrowLeft', 0, false), null);
    assert.equal(keyAction('ArrowLeft', 2, false), 'back');
    assert.equal(keyAction('Enter', 2, false), null);
    for (let i = 0; i < count + 3; i++) index = nextIndex(index, count);
    assert.equal(index, count);
    index = prevIndex(index, count);
    assert.equal(index, count - 1);
  });
  it('reduced motion defaults to true where it cannot be asked', async () => {
    const { useReducedMotion } = await import('./FirstSignInTour.js');
    const Probe: React.FC = () => <i data-reduced={String(useReducedMotion())} />;
    assert.match(renderToStaticMarkup(<Probe />), /data-reduced="true"/);
  });
});

describe('TOUR-1 typewriter step change', () => {
  it('a reveal count from the previous step is ignored on the new step, so the line never flashes fully shown', () => {
    assert.equal(charsForStep({ index: 0, chars: 40 }, 1), 0);
    assert.equal(charsForStep({ index: 1, chars: 12 }, 1), 12);
  });
});

describe('tour completion focus', () => {
  it('moves focus to Done when it exists, else to the dialog', () => {
    assert.equal(completionFocus(true), 'done');
    assert.equal(completionFocus(false), 'panel');
  });
  it('makes the dialog focusable and renders Done on completion', () => {
    const html = renderToStaticMarkup(<WelcomeTour whoami={admin} reducedMotion initialIndex={99} onDone={() => {}} />);
    assert.match(html, /<section[^>]*tabindex="-1"/);
    assert.match(html, /data-testid="tour-close"/);
  });
});

describe('ORDER AC1: the tour data follows the shared first-run order', () => {
  it('the admin next steps are Get started\'s rows (GAP-449): the same names, the shared order, ending with deploying the first agent', async () => {
    const { SETUP_NEXT_STEPS } = await import('./tour-model.js');
    const { getStartedRows } = await import('./get-started-model.js');
    const { FIRST_RUN_IDS } = await import('@beercanlabs/factory-contract/first-run-order');
    const ids = SETUP_NEXT_STEPS.map((s) => s.id);
    assert.deepEqual(ids.filter((id) => (FIRST_RUN_IDS as readonly string[]).includes(id)), [...FIRST_RUN_IDS]);
    assert.equal(ids[ids.length - 1], 'deploy-agent');
    assert.ok(ids.indexOf('hand-off') < ids.indexOf('deploy-agent'));
    assert.ok(ids.indexOf('channels') < ids.indexOf('link-ids'));
    assert.deepEqual(SETUP_NEXT_STEPS.map((s) => s.text), getStartedRows(undefined).map((r) => r.title));
  });
});

describe('ORDER AC1: the tour shows what is done and what is left', () => {
  it('lists every Get started step with Done or Left and a progress line', async () => {
    const { SetupTour } = await import('./FirstSignInTour.js');
    const html = renderToStaticMarkup(<SetupTour initialIndex={99} done={{ models: true, 'manager-model': true, 'agent-builder': false }} />);
    assert.equal((html.match(/data-next="/g) ?? []).length, 9);
    assert.equal((html.match(/data-testid="tour-step-done"/g) ?? []).length, 2);
    assert.equal((html.match(/data-testid="tour-step-left"/g) ?? []).length, 7);
    assert.match(html, /2 of 5 required done\. Left: Turn on the Agent Builder, Add your first agent, Deploy your first agent/);
  });
  it('without a done map nothing is claimed', async () => {
    const { SetupTour } = await import('./FirstSignInTour.js');
    assert.doesNotMatch(renderToStaticMarkup(<SetupTour initialIndex={99} />), /tour-step-done|tour-progress/);
    const { tourProgress, SETUP_NEXT_STEPS } = await import('./tour-model.js');
    assert.equal(tourProgress(SETUP_NEXT_STEPS, undefined).doneCount, 0);
    assert.match(tourProgress(SETUP_NEXT_STEPS, Object.fromEntries(SETUP_NEXT_STEPS.map((s) => [s.id, true]))).text, /All 5 required steps are done/);
    assert.match(tourProgress(SETUP_NEXT_STEPS, { models: true, 'manager-model': true, 'agent-builder': true, 'hand-off': true, 'deploy-agent': true }).text, /All 5 required steps are done/);
  });
});

describe('TOUR-2 tutorial steps react to real progress', () => {
  const ids = FIRST_RUN_STEPS.map((s) => s.id);
  const green = (...rows: string[]) => rows.map((id) => ({ id, status: 'green' as const }));
  const firstRun = (done: string[] | null, extra: Record<string, unknown> = {}) => ({ progress: { done: done ? new Set(done) : null, admitted: true, ...extra } });
  const page = (i: number, fr: ReturnType<typeof firstRun> & { ask?: any; initialAnswer?: any }) => renderToStaticMarkup(<WelcomeTour whoami={admin} reducedMotion initialIndex={i} firstRun={fr} />);

  it('the steps follow the shared first-run order', () => {
    assert.deepEqual(ids, ['add-models', 'manager-model', 'agent-builder', 'channels', 'link-ids', 'hand-off']);
  });

  it('GAP-408: opening setup can finish without the optional channel steps, and those steps stay listed', () => {
    assert.equal(FIRST_RUN_STEPS.find((s) => s.id === 'channels')?.optional, true);
    assert.equal(FIRST_RUN_STEPS.find((s) => s.id === 'link-ids')?.optional, true);
    const done = new Set(['add-models', 'manager-model', 'agent-builder', 'hand-off']);
    assert.equal(resumeIndex(done, FIRST_RUN_STEPS), FIRST_RUN_STEPS.length);
    const list = checklist(done, FIRST_RUN_STEPS);
    assert.equal(list.count, '4 of 4 required done');
    assert.deepEqual(list.remaining, []);
    assert.ok(list.items.some((i) => i.id === 'channels'));
    const h = page(FIRST_RUN_STEPS.findIndex((s) => s.id === 'channels') + 1, firstRun([...done]));
    assert.match(h, /Set up channels/);
    assert.match(h, /web interface/);
    assert.match(h, /4 of 4 required done/);
  });

  it('AC1: a step done outside the tour reads as done and the tour resumes at the first step not done', () => {
    const done = doneStepIds(green('default_model', 'factory_manager', 'model_route'));
    assert.deepEqual([...done].sort(), ['add-models', 'manager-model']);
    assert.equal(resumeIndex(done, FIRST_RUN_STEPS), 2);
    const move = onProgress(null, new Set([...done, 'hello']), 0, [{ id: 'hello' }, ...FIRST_RUN_STEPS]);
    assert.deepEqual(move, { celebrate: false, index: 3 });
    const h = page(3, firstRun([...done]));
    assert.match(h, /data-check="add-models" data-mark="done"/);
    assert.match(h, /data-step="agent-builder"/);
  });

  it('AC2: a step that turns done while the tour is open celebrates and advances; a step being looked back at is not left', () => {
    const steps = [{ id: 'hello' }, ...FIRST_RUN_STEPS];
    const before = new Set(['hello', 'add-models']);
    const after = new Set(['hello', 'add-models', 'manager-model']);
    assert.deepEqual(onProgress(before, after, 2, steps), { celebrate: true, index: 3 });
    assert.deepEqual(onProgress(before, after, 1, steps), { celebrate: true, index: 1 });
    assert.deepEqual(onProgress(after, after, 3, steps), { celebrate: false, index: 3 });
  });

  it('AC checklist: 3 steps done show 3 Done, 1 Current, the rest Left, with the count and what remains', () => {
    const done = doneStepIds(green('default_model', 'factory_manager', 'model_route', 'agent_builder', 'channels configured'));
    const list = checklist(done, FIRST_RUN_STEPS);
    assert.deepEqual(list.items.map((i) => i.mark), ['done', 'done', 'done', 'done', 'left', 'current']);
    const three = checklist(doneStepIds(green('default_model', 'factory_manager', 'model_route', 'agent_builder')), FIRST_RUN_STEPS);
    assert.equal(three.count, '3 of 4 required done');
    assert.deepEqual(three.items.map((i) => i.mark), ['done', 'done', 'done', 'left', 'left', 'current']);
    assert.deepEqual(three.remaining, ['Hand off to the Agent Builder']);
  });

  it('R2-F1: the checklist shows every step as Left while progress is unknown', () => {
    const h = page(0, firstRun(null));
    assert.equal((h.match(/data-check="/g) ?? []).length, 6);
    assert.equal((h.match(/data-mark="left"/g) ?? []).length, 6);
    assert.doesNotMatch(h, /data-mark="(done|current)"/);
    assert.match(page(0, firstRun(null, { failed: true })), /data-testid="tour-checklist-count">0 of 4 required done/);
  });

  it('R2-F2: a reply that lands after the admin moved to another step is dropped', () => {
    assert.equal(replyBelongsHere(1, 1), true);
    assert.equal(replyBelongsHere(1, 2), false);
  });

  it('the checklist shows on every step, and each step says where to do it', () => {
    for (const i of [0, 3]) {
      const h = page(i, firstRun(['add-models']));
      assert.match(h, /data-testid="tour-checklist-count">1 of 4 required done/);
      assert.equal((h.match(/data-check="/g) ?? []).length, 6);
    }
    assert.match(page(2, firstRun([])), /data-testid="tour-where">Where: the setup guide/);
  });

  it('a row the route does not report is Left, never Done; amber and red rows are not done', () => {
    assert.equal(doneStepIds(green('default_model')).has('channels'), false);
    assert.deepEqual([...doneStepIds([{ id: 'default_model', status: 'amber' }, { id: 'factory_manager', status: 'green' }, { id: 'model_route', status: 'green' }])], ['manager-model']);
  });

  it('AC5: when the readiness route fails there is no false done and manual Next still works', () => {
    assert.equal(doneStepIds(null).size, 0);
    assert.equal(doneStepIds([]).size, 0);
    const h = page(0, firstRun(null, { failed: true, admitted: null }));
    assert.match(h, /data-testid="tour-progress-failed"/);
    assert.doesNotMatch(h, /data-mark="done"/);
    assert.match(h, /data-testid="tour-primary"/);
    assert.equal(managerAdmitted(null), null);
  });

  it('AC3: an admitted Manager answers and the reply is what the bubble shows', async () => {
    const calls: string[] = [];
    const client: AskClient = {
      converse: async (id, content) => { calls.push(`${id}:${content}`); return { ok: true, runId: 'r1' }; },
      getRun: async () => ({ state: 'RUNNING' }),
      replies: async () => ({ replies: [{ content: 'Add a model first.', runId: 'r1' }, { content: 'other run', runId: 'r0' }] }),
    };
    const out = await askAgent(client, 'mgr', ' what next? ', { admitted: true, wait: async () => {} });
    assert.deepEqual(out, { kind: 'reply', text: 'Add a model first.' });
    assert.deepEqual(calls, ['mgr:what next?']);
    const h = page(1, { ...firstRun([]), ask: async () => out, initialAnswer: out });
    assert.match(h, /data-testid="tour-ask"/);
    assert.match(h, /data-testid="tour-speech-visible">Add a model first\./);
  });

  it('polls fetch only replies newer than the newest one seen', async () => {
    const afters: number[] = [];
    const client: AskClient = {
      converse: async () => ({ ok: true, runId: 'r1' }),
      getRun: async () => ({ state: 'RUNNING' }),
      replies: async (_id, after) => {
        afters.push(after);
        return { replies: afters.length === 1 ? [{ seq: 7, content: 'older turn', runId: 'r0' }] : [{ seq: 8, content: 'Here you go.', runId: 'r1' }] };
      },
    };
    const out = await askAgent(client, 'mgr', 'hi', { admitted: true, wait: async () => {} });
    assert.deepEqual(out, { kind: 'reply', text: 'Here you go.' });
    assert.deepEqual(afters, [0, 7]);
  });

  it('AC4: not admitted or asleep, the avatar says it is not set up and offers the admit step; nothing throws', async () => {
    const never: AskClient = { converse: async () => { throw new Error('should not be called'); }, getRun: async () => ({ state: 'DONE' }), replies: async () => ({ replies: [] }) };
    const a = await askAgent(never, 'mgr', 'hi', { admitted: false });
    assert.deepEqual(a, { kind: 'not-set-up', text: NOT_SET_UP_LINE });
    const refused: AskClient = { ...never, converse: async () => ({ ok: false, cause: 'no_agent_running' }) };
    assert.equal((await askAgent(refused, 'mgr', 'hi', { admitted: true })).kind, 'not-set-up');
    const down: AskClient = { ...never, converse: async () => { throw new Error('404'); } };
    assert.equal((await askAgent(down, 'mgr', 'hi', { admitted: null })).kind, 'not-set-up');
    const h = page(1, { ...firstRun([], { admitted: false }), ask: async () => a, initialAnswer: a });
    assert.match(h, /not set up yet/);
    assert.match(h, /data-testid="tour-ask-admit"/);
    assert.doesNotMatch(h, /role="alert"/);
  });

  it('a 500, a 403 or a dropped connection is a plain no-reply, not "not set up"', async () => {
    const base: AskClient = { converse: async () => ({ ok: true }), getRun: async () => ({ state: 'DONE' }), replies: async () => ({ replies: [] }) };
    for (const msg of ['500 Internal Server Error', '403 Forbidden', 'fetch failed']) {
      const c: AskClient = { ...base, converse: async () => { throw new Error(msg); } };
      assert.equal((await askAgent(c, 'mgr', 'hi', { admitted: true })).kind, 'no-reply', msg);
    }
  });

  it('against the rows the readiness route really returns, only the first two steps can be done (the rest wait on #1256)', () => {
    const real = ['sign_in_provider', 'first_admin', 'default_model', 'model_route', 'factory_manager', 'ledger_store'].map((id) => ({ id, status: 'green' as const }));
    assert.deepEqual([...doneStepIds(real)], ['add-models', 'manager-model']);
  });

  it('a run that finishes with no text, or never answers, gives a gentle line rather than an error', async () => {
    const quiet: AskClient = { converse: async () => ({ ok: true, runId: 'r' }), getRun: async () => ({ state: 'DONE' }), replies: async () => ({ replies: [] }) };
    assert.equal((await askAgent(quiet, 'mgr', 'hi', { admitted: true, wait: async () => {} })).kind, 'no-reply');
    const slow: AskClient = { ...quiet, getRun: async () => ({ state: 'RUNNING' }) };
    assert.equal((await askAgent(slow, 'mgr', 'hi', { admitted: true, wait: async () => {}, polls: 2 })).kind, 'no-reply');
  });

  it('the avatar lines come from the step data, not the Manager', () => {
    for (const s of FIRST_RUN_STEPS) assert.ok(page(FIRST_RUN_STEPS.indexOf(s) + 1, firstRun([])).includes(s.text.replace(/'/g, '&#x27;')));
  });

  it('R4-F2: a first read that lands after the admin moved by hand keeps them where they are', () => {
    const steps = [{ id: 'hello' }, ...FIRST_RUN_STEPS];
    const done = new Set(['hello', 'add-models', 'manager-model']);
    assert.deepEqual(onProgress(null, done, 1, steps, true), { celebrate: false, index: 1 });
    assert.deepEqual(onProgress(null, done, 0, steps, false), { celebrate: false, index: 3 });
    // later changes still celebrate and advance from where the admin is
    assert.deepEqual(onProgress(done, new Set([...done, 'agent-builder']), 3, steps, true), { celebrate: true, index: 6 });
  });

  it('R4-F1: the readiness poll reads at once and on each interval, reports failure, and stops when closed', async () => {
    const seen: string[] = [];
    let n = 0;
    const stop = startReadinessPoll(async () => { n += 1; if (n === 2) throw new Error('down'); return n; }, 5, { ok: (r) => seen.push(`ok${r}`), fail: () => seen.push('fail') });
    // wait for the three results rather than a fixed span, so a loaded runner that delays timers cannot starve the check
    const deadline = Date.now() + 5000;
    while (seen.length < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    stop();
    const atStop = seen.length;
    assert.deepEqual(seen.slice(0, 3), ['ok1', 'fail', 'ok3']);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(seen.length, atStop);
  });

  it('R4-F1: a poll result that lands after the tour closed is dropped', async () => {
    const seen: number[] = [];
    let release: (v: number) => void = () => {};
    const stop = startReadinessPoll(() => new Promise<number>((r) => { release = r; }), 1000, { ok: (r) => seen.push(r), fail: () => seen.push(-1) });
    stop();
    release(9);
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(seen, []);
  });

  it('R4-F1: the ask flow with a fake client shows the reply on the same step and drops it after the admin moved', async () => {
    const client: AskClient = {
      converse: async () => ({ ok: true, runId: 'r1' }),
      getRun: async () => ({ state: 'DONE' }),
      replies: async () => ({ replies: [{ seq: 1, content: 'Add a model first.', runId: 'r1' }] }),
    };
    const ask = (q: string) => askAgent(client, 'mgr', q, { admitted: true, wait: async () => {} });
    const same = await submitAsk(ask, 'what next?', 1, () => 1);
    assert.deepEqual(same, { show: true, reply: { kind: 'reply', text: 'Add a model first.' } });
    const moved = await submitAsk(ask, 'what next?', 1, () => 2);
    assert.equal(moved.show, false);
  });
});
