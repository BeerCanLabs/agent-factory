// First-login Factory Manager greeting: lower-right pop-in on a fresh factory.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { ManagerGreeting } from './ManagerGreeting.js';
import { firstScreen, isFreshInstall } from './setup-guide-model.js';
import { GREETING_HELLO, GREETING_OFFER, GREETING_WALK_STEPS, greetingOffer, greetingWalkSteps, shouldShowTour, welcomeVisible } from './tour-model.js';
import { Header } from '../components/Header.js';
import type { Whoami } from '../auth/access-gate.js';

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
    assert.match(html, /Hello\. I(?:'|&#x27;)m the Factory Manager\./);
    assert.match(html, /data-testid="greeting-offer"/);
    assert.match(html, /adding a model/);
    assert.match(html, /house staff/);
    assert.match(html, /Chuck Finley/);
    assert.doesNotMatch(html, /so I can help with the rest of setup/);
    assert.match(html, /Walk me through setup/);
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
    assert.match(GREETING_OFFER, /house staff/);
    assert.ok(GREETING_WALK_STEPS.some((s) => s.id === 'manager-model'));
    assert.ok(GREETING_WALK_STEPS.some((s) => s.id === 'house-staff'));
    const html = renderToStaticMarkup(<ManagerGreeting whoami={admin} reducedMotion initialPhase="walk" />);
    assert.match(html, /data-phase="walk"/);
    assert.match(html, /Add a model/);
    assert.match(html, /does not need a model/);
    const staff = renderToStaticMarkup(<ManagerGreeting whoami={admin} reducedMotion initialPhase="walk" initialWalkIndex={2} />);
    assert.match(staff, /Build the rest of the house staff/);
    assert.match(staff, /Agent Builder/);
    assert.match(staff, /Skill Builder/);
    assert.match(staff, /Chuck Finley/);
    assert.doesNotMatch(staff, /Personal Trainer/);
    const chuck = renderToStaticMarkup(<ManagerGreeting whoami={admin} reducedMotion initialPhase="walk" initialWalkIndex={3} />);
    assert.match(chuck, /Give Chuck Finley the access he needs/);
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
    assert.match(html, /Some of the house staff need attention first\. Agent Builder \(ERROR\) is not healthy\. Open Triage to see why\./);
    assert.match(html, /data-testid="greeting-triage"/);
  });
  it('the walk starts at Triage and names the staff, the same way the offer does', () => {
    const attention = [{ id: 'agent-builder', name: 'Agent Builder', state: 'ERROR' }];
    const walk = greetingWalkSteps('Agent Builder (ERROR) is not healthy. Open Triage to see why.');
    assert.equal(walk[0].screen, 'triage');
    assert.deepEqual(walk.slice(1), GREETING_WALK_STEPS);
    assert.equal(greetingWalkSteps(null), GREETING_WALK_STEPS);
    const html = renderToStaticMarkup(<ManagerGreeting whoami={admin} reducedMotion attention={attention} initialPhase="walk" />);
    assert.match(html, /Look at Triage first/);
    assert.match(html, /Agent Builder \(ERROR\) is not healthy/);
    assert.match(html, new RegExp(`Step 1 of ${GREETING_WALK_STEPS.length + 1}`));
  });
  it('a healthy factory keeps the usual offer and no Triage button', () => {
    const html = renderToStaticMarkup(<ManagerGreeting whoami={admin} reducedMotion attention={[]} />);
    assert.match(html, /just getting started/);
    assert.doesNotMatch(html, /greeting-triage/);
    assert.equal(greetingOffer(null), GREETING_OFFER);
  });
});
