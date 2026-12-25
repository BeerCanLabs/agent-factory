// First-login Factory Manager greeting: lower-right pop-in on a fresh factory.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { ManagerGreeting } from './ManagerGreeting.js';
import { firstScreen, isFreshInstall } from './setup-guide-model.js';
import { GREETING_HELLO, GREETING_OFFER, GREETING_READY, GREETING_WALK_STEPS, greetingOffer, greetingWalkSteps, shouldShowTour, welcomeVisible } from './tour-model.js';
import { Header } from '../components/Header.js';
import type { Whoami } from '../auth/access-gate.js';
import { ADMITTED_AGENT_ID } from '../api/client.js';

// GAP-440: a finished factory, as the factory and the fleet report it.
const ALL_DONE = { models: true, 'manager-model': true, 'agent-builder': true, 'hand-off': true };
const ALL_STAFF = [{ id: ADMITTED_AGENT_ID, state: 'SLEEPING' }, { id: 'agent-builder', state: 'SLEEPING' }, { id: 'ada', state: 'SLEEPING' }];

const admin: Whoami = { actor: 'user:ad', roles: ['admin'], grants: [{ role: 'admin', scope: { kind: 'fleet' } }], privileges: { fleet: ['approvals.decide', 'grants.manage'] } };
const nobody: Whoami = { actor: 'user:nobody', roles: [], grants: [], privileges: {} };

describe('first login of a fresh factory', () => {
  const fresh = { isAdmin: true, fleetLoaded: true, agentCount: 0, explicitView: false };

  it('lands the first admin on the setup guide', () => {
    assert.equal(isFreshInstall(fresh), true);
    assert.equal(firstScreen(fresh), 'guide');
  });

  it('shows the greeting on that first login, including while the setup guide is the screen', () => {
    const due = shouldShowTour(false, false);
    assert.equal(due, true);
    assert.equal(welcomeVisible(due, firstScreen(fresh)), true);
    const html = renderToStaticMarkup(<ManagerGreeting whoami={admin} reducedMotion />);
    assert.match(html, /data-testid="manager-greeting"/);
    assert.match(html, /data-phase="hello"/);
    assert.match(html, /data-testid="greeting-hello"/);
    assert.match(html, /Hello\. I(?:'|&#x27;)m the Factory Manager, the factory(?:'|&#x27;)s built-in assistant\. I(?:'|&#x27;)m an AI helper, not a person\./);
    assert.match(html, /data-testid="greeting-offer"/);
    // Slice 4 (d11): an admin on an unfinished factory is told what is left, from the Get started rows.
    // GAP-440: the count and every open required step, by name.
    // GAP-449: the fixed required set, ending with deploying the first agent.
    assert.match(html, /5 steps are left before your factory is ready: connect an AI model, turn on the Factory Manager, turn on the Agent Builder, add your first agent and deploy your first agent\./);
    assert.doesNotMatch(html, /so I can help with the rest of setup/);
    assert.match(html, /Finish setup/);
    assert.match(html, /You can open this again from the Tour button at the top\./);
    assert.match(html, /alt="The Factory Manager"/);
    assert.match(html, /src="\/flow-mascot-3d\.png"/);
    assert.match(html, /data-testid="greeting-flow-graphic"/);
  });

  it('the greeting is a lower-right overlay, not an inline panel', () => {
    const html = renderToStaticMarkup(<ManagerGreeting whoami={admin} reducedMotion />);
    assert.match(html, /class="manager-greeting/);
    assert.match(html, /data-testid="greeting-walk"/);
    assert.doesNotMatch(html, /data-testid="welcome-tour"/);
  });

  it('the setup offer names the remaining walkthrough, including a model and house staff', () => {
    assert.match(GREETING_OFFER, /model/);
    assert.match(GREETING_OFFER, /factory helpers/);
    assert.ok(GREETING_WALK_STEPS.some((s) => s.id === 'manager-model'));
    // GAP-449: the walk is Get started's rows, so the helpers are named as Get started names them.
    assert.ok(GREETING_WALK_STEPS.some((s) => s.id === 'agent-builder'));
    assert.ok(GREETING_WALK_STEPS.some((s) => s.id === 'finley'));
    // Slice 4 (d11): the admin's walk is the unfinished Get started rows.
    const html = renderToStaticMarkup(<ManagerGreeting whoami={admin} reducedMotion initialPhase="walk" />);
    assert.match(html, /data-phase="walk"/);
    assert.match(html, /Connect an AI model/);
    const staff = renderToStaticMarkup(<ManagerGreeting whoami={admin} reducedMotion initialPhase="walk" initialWalkIndex={4} />);
    assert.match(staff, /Turn on Chuck Finley, Cloud FinOps/);
    assert.match(staff, /Chuck Finley/);
    assert.doesNotMatch(staff, /Personal Trainer/);
    const chuck = renderToStaticMarkup(<ManagerGreeting whoami={admin} reducedMotion initialPhase="walk" initialWalkIndex={4} />);
    assert.match(chuck, /cloud bill/);
    assert.match(chuck, /budgets, budget approvers, and roles/);
    assert.doesNotMatch(GREETING_WALK_STEPS.map((s) => s.text).join(' '), /No models are set up yet/);
    assert.match(GREETING_WALK_STEPS.find((s) => s.id === 'channels')!.text, /Optional/);
    assert.match(GREETING_WALK_STEPS.find((s) => s.id === 'channels')!.text, /web interface/);
    assert.match(html, /data-testid="greeting-character"/);
  });

  it('does not greet a person with no role', () => {
    assert.equal(renderToStaticMarkup(<ManagerGreeting whoami={nobody} reducedMotion />), '');
  });

  it('keeps the header role drop-down removed', () => {
    const html = renderToStaticMarkup(<Header onRefresh={() => {}} isRefreshing={false} />);
    assert.doesNotMatch(html, /<select/);
  });
});

describe('#1332 greeting reflects house-staff health', () => {
  it('names house staff in ERROR and offers Triage instead of "just getting started"', () => {
    const attention = [{ id: 'agent-builder', name: 'Agent Builder', state: 'ERROR' }];
    const html = renderToStaticMarkup(<ManagerGreeting whoami={admin} reducedMotion attention={attention} />);
    assert.doesNotMatch(html, /just getting started/);
    assert.match(html, /Some of the factory helpers need attention first\. Agent Builder \(needs attention\) is not healthy\. Open Triage to see why\./);
    assert.match(html, /data-testid="greeting-triage"/);
  });
  it('the walk starts at Triage and names the staff, the same way the offer does', () => {
    const attention = [{ id: 'agent-builder', name: 'Agent Builder', state: 'ERROR' }];
    const walk = greetingWalkSteps({ kind: 'attention', text: 'Agent Builder (ERROR) is not healthy. Open Triage to see why.' });
    assert.equal(walk[0].screen, 'triage');
    assert.deepEqual(walk.slice(1), GREETING_WALK_STEPS);
    assert.equal(greetingWalkSteps(null), GREETING_WALK_STEPS);
    const html = renderToStaticMarkup(<ManagerGreeting whoami={admin} reducedMotion attention={attention} initialPhase="walk" />);
    assert.match(html, /Look at Triage first/);
    assert.match(html, /Agent Builder \(needs attention\) is not healthy/);
    assert.match(html, new RegExp(`Step 1 of ${GREETING_WALK_STEPS.length + 1}`));
  });
  it('a healthy factory keeps the usual offer and no Triage button', () => {
    const html = renderToStaticMarkup(<ManagerGreeting whoami={admin} reducedMotion attention={[]} />);
    assert.match(html, /left before your factory is ready/);
    assert.doesNotMatch(html, /greeting-triage/);
    assert.equal(greetingOffer(null), GREETING_OFFER);
  });
  it('#1346: a factory whose required setup is done greets as ready, not just getting started', () => {
    const html = renderToStaticMarkup(<ManagerGreeting whoami={admin} reducedMotion attention={[]} setupComplete done={ALL_DONE} staff={ALL_STAFF} />);
    assert.doesNotMatch(html, /just getting started/);
    assert.match(html, /Your factory is set up\. Want a quick look at where things are\?/);
    assert.match(html, /Show me around/);
    assert.equal(greetingOffer(null, true), GREETING_READY);
    const walk = renderToStaticMarkup(<ManagerGreeting whoami={admin} reducedMotion setupComplete done={ALL_DONE} staff={ALL_STAFF} initialPhase="walk" />);
    assert.match(walk, /Agents/);
    assert.doesNotMatch(walk, /Add a model/);
  });
});

describe('#1332 greeting when staff health is unknown, and a frozen walk', () => {
  it('a failed fleet read is not a healthy factory: the offer says health was not checked and offers Triage', () => {
    const html = renderToStaticMarkup(<ManagerGreeting whoami={admin} reducedMotion attention={[]} staffHealthUnknown />);
    assert.doesNotMatch(html, /just getting started/);
    assert.match(html, /I could not check the factory helpers just now\. The fleet could not be loaded/);
    assert.match(html, /data-testid="greeting-triage"/);
    const walk = renderToStaticMarkup(<ManagerGreeting whoami={admin} reducedMotion staffHealthUnknown initialPhase="walk" />);
    assert.match(walk, /Look at Triage first/);
    assert.match(walk, /Check that first/);
  });
  it('the walk that started keeps its steps when staff health changes under it', async () => {
    const { JSDOM } = await import('jsdom');
    const dom = new JSDOM('<!doctype html><div id="r"></div>', { pretendToBeVisual: true });
    const g = globalThis as Record<string, unknown>;
    const saved = { window: g.window, document: g.document };
    g.window = dom.window;
    g.document = dom.window.document;
    (g as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    try {
      const { createRoot } = await import('react-dom/client');
      const { act } = await import('react');
      const root = createRoot(dom.window.document.getElementById('r')!);
      const attention = [{ id: 'agent-builder', name: 'Agent Builder', state: 'ERROR' }];
      await act(async () => root.render(<ManagerGreeting whoami={admin} reducedMotion attention={attention} initialPhase="walk" initialWalkIndex={1} />));
      const title = () => dom.window.document.querySelector('[data-testid="greeting-step-title"]')?.textContent;
      assert.equal(title(), GREETING_WALK_STEPS[0].title, 'step 2 of the attention walk is the first setup stop');
      await act(async () => root.render(<ManagerGreeting whoami={admin} reducedMotion attention={[]} initialPhase="walk" initialWalkIndex={1} />));
      assert.equal(title(), GREETING_WALK_STEPS[0].title, 'staff got healthy mid-walk: the same step is still shown');
      await act(async () => root.unmount());
    } finally {
      g.window = saved.window;
      g.document = saved.document;
    }
  });
});
