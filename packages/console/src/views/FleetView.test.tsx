// #492: the Fleet row offers Resume for an ISOLATED agent, the same control PAUSED already uses.
// The console has no component test runner, so this renders the view to static markup and checks the control it draws.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentRecord, AgentState } from '../api/types.js';
import type { Whoami } from '../auth/access-gate.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import { FLEET_STATE_FILTERS, FleetView, fleetQuarantineAction } from './FleetView.js';

const agent = (state: AgentState, id = 'ada'): AgentRecord => ({
  id,
  name: 'Ada',
  version: '1.0.0',
  state,
  model: 'test-model',
});

/** GAP-456: an admin who may pause and resume every agent. A control the person may not use is not drawn at all. */
const alex: Whoami = { actor: 'user:alex', principal: 'user:alex', roles: ['admin'], privileges: { fleet: ['agents.wake', 'agents.pause', 'agents.resume', 'agents.reset', 'runs.cancel', 'registry.deploy'] } };
const asAdmin = (node: React.ReactNode) => (
  <AuthContext.Provider
    value={{
      user: { email: '', name: 'alex', actor: alex.actor, roles: ['admin'] as never, provider: 'API key' },
      activeRole: 'admin',
      setActiveRole: () => {},
      isLoading: false,
      hasRole: () => true,
      whoami: alex,
      actAs: null,
      setActAs: () => {},
    }}
  >
    {node}
  </AuthContext.Provider>
);
const view = (agents: AgentRecord[]) =>
  renderToStaticMarkup(asAdmin(<FleetView agents={agents} onSelectAgent={() => {}} onRefresh={() => {}} />));

describe('#492 fleet quarantine control', () => {
  it('offers Resume for PAUSED and ISOLATED, and Pause for every other state', () => {
    const resume: AgentState[] = ['PAUSED', 'ISOLATED'];
    const pause: AgentState[] = [
      'DRAFT',
      'PENDING_BUDGET',
      'PENDING_DEPLOY',
      'DEPLOYING',
      'SLEEPING',
      'RUNNING',
      'WORKING',
      'IDLE',
      'TRAINING',
      'BLOCKED_FOR_HUMAN',
      'ERROR',
      'RETIRED_PENDING_PURGE',
      'PURGED',
    ];
    for (const state of resume) assert.equal(fleetQuarantineAction(state), 'resume', state);
    for (const state of pause) assert.equal(fleetQuarantineAction(state), 'pause', state);
  });

  it('an ISOLATED row shows Resume, the control that calls the existing resume API', () => {
    const html = view([agent('ISOLATED')]);
    assert.match(html, /title="Resume Agent"/);
    assert.match(html, />\s*Resume\s*</);
    assert.doesNotMatch(html, /title="Pause Ada"/);
  });

  it('a PAUSED row still shows Resume', () => {
    const html = view([agent('PAUSED')]);
    assert.match(html, /title="Resume Agent"/);
    assert.doesNotMatch(html, /title="Pause Ada"/);
  });

  it('a RUNNING row still shows Pause', () => {
    const html = view([agent('RUNNING')]);
    assert.match(html, /title="Pause Ada"/);
    assert.doesNotMatch(html, /title="Resume Agent"/);
  });

  it('GAP-456: Pause shows only for a deployed agent', () => {
    for (const state of ['DRAFT', 'PENDING_BUDGET', 'PENDING_DEPLOY', 'DEPLOYING', 'RETIRED_PENDING_PURGE'] as AgentState[]) {
      assert.doesNotMatch(view([agent(state)]), /title="Pause Ada"/, state);
    }
    for (const state of ['SLEEPING', 'WORKING', 'RUNNING', 'ERROR', 'BLOCKED_FOR_HUMAN'] as AgentState[]) {
      assert.match(view([agent(state)]), /title="Pause Ada"/, state);
    }
  });

  it('GAP-456: a person with no right on the agent sees no Pause, Resume or Start now at all, not a greyed one', () => {
    const none = renderToStaticMarkup(<FleetView agents={[agent('SLEEPING'), agent('PAUSED', 'bob')]} onSelectAgent={() => {}} onRefresh={() => {}} />);
    assert.doesNotMatch(none, /Pause Ada|Resume Agent|Start now/);
    assert.doesNotMatch(none, /disabled=""/);
  });

  it('the state filter lists ISOLATED beside the states it already offered', () => {
    const html = view([]);
    assert.equal(FLEET_STATE_FILTERS.length, 5);
    for (const chip of ['All', 'Working', 'Ready, idle', 'Paused', 'Paused for safety']) {
      assert.match(html, new RegExp(`>\\s*${chip}\\s*<`), chip);
    }
  });
});

describe('#782 unread DM badges on FleetView', () => {
  it('shows per-agent unread badge with accessible label when > 0 and omits it when 0', () => {
    const htmlWithUnread = renderToStaticMarkup(
      <FleetView
        agents={[agent('SLEEPING', 'donna'), agent('SLEEPING', 'higgins')]}
        unreadDms={{ donna: 2, higgins: 0 }}
        onSelectAgent={() => {}}
        onRefresh={() => {}}
      />,
    );
    assert.match(htmlWithUnread, /data-unread-badge="donna"/);
    assert.match(htmlWithUnread, /2 unread messages from Ada/);
    assert.doesNotMatch(htmlWithUnread, /data-unread-badge="higgins"/);

    const htmlZero = renderToStaticMarkup(
      <FleetView
        agents={[agent('SLEEPING', 'donna')]}
        unreadDms={{ donna: 0 }}
        onSelectAgent={() => {}}
        onRefresh={() => {}}
      />,
    );
    assert.doesNotMatch(htmlZero, /data-unread-badge=/);
  });
});

describe('test fixtures in the fleet', () => {
  const fixture = { ...agent('SLEEPING', 'echo-agent'), name: 'Echo Agent', fixture: true };
  const real = { ...agent('SLEEPING', 'ada'), name: 'Ada' };
  it('hides fixtures by default, in every tab, and offers the opt-in', () => {
    const html = renderToStaticMarkup(<FleetView agents={[real, fixture]} onSelectAgent={() => {}} onRefresh={() => {}} />);
    assert.ok(html.includes('Ada'));
    assert.ok(!html.includes('Echo Agent'));
    assert.ok(html.includes('Show built-in test agents (1)'));
  });
  it('lists fixtures once asked', () => {
    const html = renderToStaticMarkup(<FleetView agents={[real, fixture]} showFixtures onSelectAgent={() => {}} onRefresh={() => {}} />);
    assert.ok(html.includes('Echo Agent'));
  });
  it('no longer lists doctor or coach', () => {
    const html = renderToStaticMarkup(<FleetView agents={[real]} onSelectAgent={() => {}} onRefresh={() => {}} />);
    assert.ok(!/Doctor|Coach/.test(html));
  });
});

describe('out of budget on the Fleet view', () => {
  const flow: AgentRecord = {
    ...agent('ERROR', 'flow'),
    spendLimitMonthlyUsd: 30,
    currentSpendUsd: 0,
    currentSpendMonthlyUsd: 30.41,
    budget: { standing: 'exhausted', window: 'perMonth', spentUsd: 30.41, limitUsd: 30 },
    placement: { state: 'out_of_budget', building: 'treasury', presence: 'roaming', indicator: '$!' },
  };
  it('an exhausted agent shows the Out of budget badge, which outranks its stored ERROR', () => {
    const html = view([flow]);
    assert.match(html, /data-budget-badge="flow"/);
    assert.match(html, />Out of budget</);
    assert.doesNotMatch(html, />ERROR</);
  });
  it('the spend column shows month-to-date spend against a monthly cap', () => {
    const html = view([flow]);
    assert.match(html, /\$30\.41/);
    assert.match(html, /\$30\.41 spent this month/);
  });
  it('an agent in good standing keeps its state badge', () => {
    const html = view([{ ...agent('ERROR', 'geordi'), budget: { standing: 'ok', window: null, spentUsd: 1, limitUsd: 30 } }]);
    assert.doesNotMatch(html, /data-budget-badge/);
    assert.match(html, />\s*Needs attention\s*</);
  });
});

describe('E1-S2 no submind wording in Fleet', () => {
  it('renders no text or attribute containing submind in any case', () => {
    assert.doesNotMatch(view([agent('SLEEPING')]), /submind/i);
  });
});

describe('#1329 fleet wake prompt', () => {
  it('does not pre-fill Process incoming operational turn', () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'FleetView.tsx'), 'utf8');
    assert.doesNotMatch(src, /Process incoming operational turn/);
    assert.match(src, /useState\(''\)/);
    assert.match(src, /Optional: a message for it to start with/);
  });
});
