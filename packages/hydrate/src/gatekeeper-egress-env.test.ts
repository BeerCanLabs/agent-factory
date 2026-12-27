import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { gatekeeperEgressEnv } from './gatekeeper-egress-env.js';

describe('gatekeeperEgressEnv TSK-045 routes (S1)', () => {
  it('points agents at the github, motion and deployment-specific routes; never at the upstreams', () => {
    const env = gatekeeperEgressEnv({ FACTORY_GATEKEEPER_EGRESS_URL: 'http://gw:8081/', FACTORY_RUN_TOKEN: 'run-tok' });
    assert.equal(env.GITHUB_BASE_URL, 'http://gw:8081/github');
    assert.equal(env.MOTION_BASE_URL, 'http://gw:8081/motion');
    assert.equal(env.CLOSING_CLIMB_BASE_URL, 'http://gw:8081/closing-climb');
    assert.equal(env.HOME_ASSISTANT_BASE_URL, 'http://gw:8081/home-assistant');
    // No credential for these services is ever handed to the agent.
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.equal(env.MOTION_API_KEY, undefined);
  });

  it('E10: every granted route gets <ROUTE_ID>_BASE_URL, without changing the existing names', () => {
    const env = gatekeeperEgressEnv({
      FACTORY_GATEKEEPER_EGRESS_URL: 'http://gw:8081/',
      FACTORY_RUN_TOKEN: 'run-tok',
      FACTORY_EGRESS_ROUTES: 'github-git,google-gmail,new-system,bad id,../x',
    });
    assert.equal(env.GITHUB_GIT_BASE_URL, 'http://gw:8081/github-git');
    assert.equal(env.NEW_SYSTEM_BASE_URL, 'http://gw:8081/new-system');
    assert.equal(env.GMAIL_BASE_URL, 'http://gw:8081/google-gmail');
    assert.equal(env.GOOGLE_GMAIL_BASE_URL, 'http://gw:8081/google-gmail');
    assert.ok(!Object.keys(env).some((k) => /BAD|\.\./.test(k)));
  });
});

describe('gatekeeperEgressEnv add-ons (§6.20 AS6, GAP-540)', () => {
  it('gives the base address of each granted add-on and nothing for a malformed name', () => {
    const base = { FACTORY_GATEKEEPER_EGRESS_URL: 'http://gw:8081/', FACTORY_RUN_TOKEN: 'run-tok' };
    const env = gatekeeperEgressEnv({ ...base, FACTORY_EGRESS_ADDONS: 'fleet, fleet-portal,../x,Bad' });
    assert.equal(env.FACTORY_ADDON_FLEET_URL, 'http://gw:8081/addons/fleet');
    assert.equal(env.FACTORY_ADDON_FLEET_PORTAL_URL, 'http://gw:8081/addons/fleet-portal');
    assert.equal(Object.keys(env).filter((k) => k.startsWith('FACTORY_ADDON_')).length, 2);
    for (const none of [undefined, '']) assert.ok(!Object.keys(gatekeeperEgressEnv({ ...base, FACTORY_EGRESS_ADDONS: none })).some((k) => k.startsWith('FACTORY_ADDON_')));
  });
});
