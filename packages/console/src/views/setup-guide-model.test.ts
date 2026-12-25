// E5-S8 (#1167): the setup guide's logic. The console has no component test runner, so the rules live in
// setup-guide-model.ts and are tested here; SetupGuide.tsx only draws them.
import { FIRST_RUN_IDS, FIRST_RUN_ORDER } from '@beercanlabs/factory-contract/first-run-order';
import { describe, it } from 'node:test';
import { ADMITTED_AGENT_ID } from '../api/client.js';
import assert from 'node:assert/strict';
import {
  STALE_AFTER_MS,
  firstScreen,
  guideSteps,
  guideSummary,
  isFreshInstall,
  admitAndDeploy,
  admitFailure,
  builderOffers,
  deployFailure,
  HANDOFF_LIMIT,
  guideActiveStepId,
  requiredSetupComplete,
  type AdmitDeployApi,
  type AdmitDeployProgress,
  modelStepState,
  staffAttention,
  staffHealthNote,
  type GuideProbe,
} from './setup-guide-model.js';

const NOW = new Date('2026-12-15T12:00:00.000Z');
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();
const DAY = 24 * 60 * 60 * 1000;
const ok = (ageMs: number): GuideProbe => ({ model: 'm', at: ago(ageMs), ok: true, code: 200 });

describe('E5-S8 AC1: a fresh install lands on Set up a model', () => {
  it('the first admin on a fresh install gets the guide as the first screen', () => {
    const fresh = { isAdmin: true, fleetLoaded: true, agentCount: 0, explicitView: false };
    assert.equal(isFreshInstall(fresh), true);
    assert.equal(firstScreen(fresh), 'guide');
    assert.equal(guideSteps(modelStepState({ defaultModel: null, probe: null, now: NOW }))[0].title, 'Add models');
  });
  it('does not take over when it is not a fresh install, not an admin, still loading, or a deep link was used', () => {
    const base = { isAdmin: true, fleetLoaded: true, agentCount: 0, explicitView: false };
    assert.equal(firstScreen({ ...base, agentCount: 2 }), 'fleet');
    assert.equal(firstScreen({ ...base, isAdmin: false }), 'fleet');
    assert.equal(firstScreen({ ...base, fleetLoaded: false }), 'fleet');
    assert.equal(firstScreen({ ...base, explicitView: true }), 'fleet');
  });
});

describe('E5-S8 AC2: no successful probe locks the next steps', () => {
  it('locks with no default model, no probe, or a failed probe', () => {
    const none = modelStepState({ defaultModel: null, probe: null, now: NOW });
    const unprobed = modelStepState({ defaultModel: 'm', probe: null, now: NOW });
    const failed = modelStepState({ defaultModel: 'm', probe: { model: 'm', at: ago(1000), ok: false, code: 502 }, now: NOW });
    assert.deepEqual([none.status, unprobed.status, failed.status], ['no_default', 'not_probed', 'failed']);
    for (const s of [none, unprobed, failed]) {
      assert.equal(s.locked, true);
      assert.ok(guideSteps(s).slice(1).every((step) => step.locked));
    }
  });
  it('ignores a probe recorded for a different model than the default', () => {
    const s = modelStepState({ defaultModel: 'm', probe: { model: 'other', at: ago(1000), ok: true, code: 200 }, now: NOW });
    assert.equal(s.status, 'not_probed');
    assert.equal(s.locked, true);
  });
});

describe('E5-S8: an unreadable probe time fails closed', () => {
  it('locks the next steps', () => {
    const s = modelStepState({ defaultModel: 'm', probe: { model: 'm', at: 'not-a-date', ok: true, code: 200 }, now: NOW });
    assert.equal(s.locked, true);
    assert.ok(guideSteps(s).slice(1).every((step) => step.locked));
  });
});

describe('E5-S8 AC3: a success within seven days unlocks the next step', () => {
  it('is passed and unlocked', () => {
    const s = modelStepState({ defaultModel: 'm', probe: ok(DAY), now: NOW });
    assert.equal(s.status, 'passed');
    assert.equal(s.locked, false);
    assert.equal(guideSteps(s)[1].locked, false);
  });
  it('exactly seven days is still within the window', () => {
    assert.equal(modelStepState({ defaultModel: 'm', probe: ok(STALE_AFTER_MS), now: NOW }).status, 'passed');
  });
});

describe('E5-S8 AC4: a success older than seven days shows stale and does not lock', () => {
  it('is stale, not locked, and says so', () => {
    const s = modelStepState({ defaultModel: 'm', probe: ok(STALE_AFTER_MS + 1000), now: NOW });
    assert.equal(s.status, 'stale');
    assert.equal(s.locked, false);
    assert.match(s.message, /stale/i);
    assert.equal(guideSteps(s)[1].locked, false);
  });
});

// ---- E5-S10 (#1169) ----
const passed = modelStepState({ defaultModel: 'm', probe: ok(DAY), now: NOW });
const err = (status: number, body: Record<string, unknown> | null, message = 'x') => Object.assign(new Error(message), { status, body });

describe('E5-S10 AC1: after a passing model test one action admits the manager, which carries no budget', () => {
  it('the admit step is open after a pass, and the one action calls admit then deploys', async () => {
    assert.equal(guideSteps(passed)[1].id, 'manager-model');
    assert.equal(guideSteps(passed)[1].locked, false);
    const calls: string[] = [];
    let state = 'PENDING_DEPLOY';
    const api: AdmitDeployApi = {
      admit: async () => { calls.push('admit'); return { agentId: 'a1', state }; },
      deploy: async () => { calls.push('deploy'); state = 'SLEEPING'; return {}; },
      getState: async () => state,
    };
    const out = await admitAndDeploy(api, () => {}, { sleep: async () => {} });
    assert.deepEqual(calls, ['admit', 'deploy']);
    assert.deepEqual(out, { kind: 'done', agentId: 'a1' });
  });
  it('a refused admission (409 model_route_not_ready) names the cause and sends the person back to step 1', () => {
    for (const [cause, re] of [['no_default_model', /add a model/], ['model_not_probed', /test call/], ['model_probe_failed', /check the model(&#x27;|')?s provider connection/]] as const) {
      const f = admitFailure(err(409, { error: 'model_route_not_ready', cause, message: `cause ${cause}` }));
      assert.match(f.message, new RegExp(cause));
      assert.match(f.next, re);
    }
  });
  it('an admit already done (idempotent) and already deployed ends at once without a second deploy', async () => {
    const calls: string[] = [];
    const out = await admitAndDeploy({ admit: async () => ({ agentId: 'a1', state: 'SLEEPING' }), deploy: async () => { calls.push('deploy'); }, getState: async () => 'SLEEPING' }, () => {}, { sleep: async () => {} });
    assert.equal(out.kind, 'done');
    assert.deepEqual(calls, []);
  });
  it('a refused admit ends as a failure with the refusal and does not deploy', async () => {
    const calls: string[] = [];
    const out = await admitAndDeploy({ admit: async () => { throw err(409, { error: 'model_route_not_ready', cause: 'model_not_probed', message: 'not probed' }); }, deploy: async () => { calls.push('deploy'); }, getState: async () => 'x' }, () => {}, { sleep: async () => {} });
    assert.equal(out.kind, 'failed');
    assert.deepEqual(calls, []);
  });
});

describe('E5-S10: the deploy is long, watched by polling, and always ends', () => {
  it('polls the agent state while the deploy call is still open, and ends when it is SLEEPING', async () => {
    let t = 0;
    const seen: AdmitDeployProgress[] = [];
    let polls = 0;
    const api: AdmitDeployApi = {
      admit: async () => ({ agentId: 'a1', state: 'PENDING_DEPLOY' }),
      deploy: () => new Promise(() => {}), // never answers: the browser or a proxy gave up on it
      getState: async () => (++polls < 4 ? 'DEPLOYING' : 'SLEEPING'),
    };
    const out = await admitAndDeploy(api, (p) => seen.push(p), { sleep: async (ms) => { t += ms; }, now: () => t, pollMs: 1000 });
    assert.equal(out.kind, 'done');
    assert.ok(seen.filter((p) => p.phase === 'deploying' && p.state === 'DEPLOYING').length >= 3, 'progress shown while deploying');
  });
  it('a dropped connection (no JSON body) does not fail the deploy: the poll decides', async () => {
    let state = 'DEPLOYING';
    let n = 0;
    const api: AdmitDeployApi = {
      admit: async () => ({ agentId: 'a1', state: 'PENDING_DEPLOY' }),
      deploy: async () => { throw err(504, null, 'HTTP 504 Timeout'); },
      getState: async () => { if (++n === 3) state = 'SLEEPING'; return state; },
    };
    assert.equal((await admitAndDeploy(api, () => {}, { sleep: async () => {} })).kind, 'done');
  });
  it('a real error from the control plane is shown as it came, with a plain next step, and stops the wait', async () => {
    const e = err(502, { error: 'deploy_failed', message: 'connect ETIMEDOUT: the iam service at example.com is unreachable' }, 'deploy_failed');
    const out = await admitAndDeploy({ admit: async () => ({ agentId: 'a1', state: 'PENDING_DEPLOY' }), deploy: async () => { throw e; }, getState: async () => 'DEPLOYING' }, () => {}, { sleep: async () => {} });
    assert.equal(out.kind, 'failed');
    if (out.kind === 'failed') {
      assert.match(out.message, /ETIMEDOUT.*unreachable/);
      assert.match(out.message, /deploy_failed/);
      assert.match(out.next, /reach/);
    }
    assert.match(deployFailure(err(502, { error: 'smoke_failed', message: 'no answer' })).next, /first check/);
  });
  it('an agent that falls back to waiting for a deploy, or lands in ERROR, is reported failed', async () => {
    const back = await admitAndDeploy({ admit: async () => ({ agentId: 'a1', state: 'PENDING_DEPLOY' }), deploy: async () => { throw err(502, null); }, getState: async () => 'PENDING_DEPLOY' }, () => {}, { sleep: async () => {} });
    assert.equal(back.kind, 'failed');
    const bad = await admitAndDeploy({ admit: async () => ({ agentId: 'a1', state: 'PENDING_DEPLOY' }), deploy: () => new Promise(() => {}), getState: async () => 'ERROR' }, () => {}, { sleep: async () => {} });
    assert.equal(bad.kind, 'failed');
  });
  it('never waits forever: after the cap it says so and names a next step', async () => {
    let t = 0;
    const out = await admitAndDeploy({ admit: async () => ({ agentId: 'a1', state: 'PENDING_DEPLOY' }), deploy: () => new Promise(() => {}), getState: async () => 'DEPLOYING' }, () => {}, { sleep: async (ms) => { t += ms; }, now: () => t, pollMs: 1000, giveUpMs: 5000 });
    assert.equal(out.kind, 'failed');
    if (out.kind === 'failed') {
      assert.match(out.message, /still not ready/);
      assert.ok(out.next.length > 0);
    }
  });
});

describe('E5-S10 AC2/AC3: the handoff offers both builders and states the popup limit', () => {
  it('ORDER AC1: the steps are the shared list in order, and open once the manager is deployed ', () => {
    const before = guideSteps(passed, { admitted: false });
    assert.deepEqual(before.map((x) => x.id), FIRST_RUN_IDS);
    assert.deepEqual(before.map((x) => x.title), FIRST_RUN_ORDER.map((x) => x.title));
    assert.equal(before[before.length - 1].id, 'hand-off');
    assert.deepEqual(before.map((x) => x.locked), [false, false, true, true, true, true]);
    assert.deepEqual(guideSteps(passed, { admitted: true }).map((x) => x.locked), [false, false, false, false, false, false]);
    assert.equal(guideSteps(passed, { admitted: true, done: undefined })[4].locked, false, 'a failed first-run read does not dead-end linking');
  });
  it('offers the Agent Builder and the Skill Builder, marking which exist', () => {
    const o = builderOffers(['agent-builder']);
    assert.deepEqual(o.map((b) => [b.name, b.admitted]), [['Agent Builder', true], ['Skill Builder', false]]);
  });
  it('GAP-399: a builder still waiting for deploy is not ready to start', () => {
    const o = builderOffers([
      { id: 'agent-builder', state: 'PENDING_DEPLOY' },
      { id: 'skill-builder', state: 'SLEEPING' },
    ]);
    assert.deepEqual(o.map((b) => [b.id, b.admitted]), [['agent-builder', false], ['skill-builder', true]]);
  });
  it('the hand-off line tells the adopter to open Chat with the Agent Builder', () => {
    assert.match(HANDOFF_LIMIT, /Chat with the Agent Builder/);
    assert.doesNotMatch(HANDOFF_LIMIT, /#974|not built yet|popup/);
  });
});

describe('E5-S10 AC4: chat blocked by E5-S1 blocks only the first question', () => {
  it('marks the last step blocked with the cause and leaves the others working', () => {
    const steps = guideSteps(passed, { admitted: true, chatBlockedCause: 'the agent runtime never calls the reply route' });
    assert.equal(steps[5].blocked, true);
    assert.match(steps[5].blockedCause ?? '', /reply route/);
    assert.ok(steps.slice(0, 5).every((x) => !x.blocked));
  });
  it('is not blocked when no cause is given', () => {
    assert.equal(guideSteps(passed, { admitted: true })[5].blocked, undefined);
  });
});

describe('ORDER AC1: the guide shows what is done and what is left', () => {
  it('marks a step done only when the factory reports it, and says what is next', () => {
    const none = guideSteps(passed, { admitted: true });
    assert.ok(none.every((x) => !x.done), 'nothing is claimed done when nothing is known');
    const some = guideSteps(passed, { admitted: true, done: { models: true, 'manager-model': true } });
    assert.deepEqual(some.map((x) => x.done), [true, true, false, false, false, false]);
    assert.equal(guideSummary(some).text, 'Step 3 of 4. Next: Add the Agent Builder.');
    assert.equal(guideActiveStepId(some), 'agent-builder');
    const all = guideSteps(passed, { admitted: true, done: Object.fromEntries(FIRST_RUN_IDS.map((id) => [id, true])) });
    assert.equal(guideSummary(all).text, '4 of 4 required steps complete.');
    // GAP-449: deploying the first agent is required too.
    assert.equal(requiredSetupComplete(Object.fromEntries(FIRST_RUN_IDS.map((id) => [id, true]))), false);
    assert.equal(requiredSetupComplete({ ...Object.fromEntries(FIRST_RUN_IDS.map((id) => [id, true])), 'deploy-agent': true }), true);
    assert.equal(requiredSetupComplete({ models: true, 'manager-model': true }), false);
  });
  it('GAP-408: opening setup finishes without the optional channel steps', () => {
    const steps = guideSteps(passed, { admitted: true, done: { models: true, 'manager-model': true, 'agent-builder': true, 'hand-off': true } });
    assert.equal(steps.find((s) => s.id === 'channels')?.optional, true);
    assert.equal(steps.find((s) => s.id === 'link-ids')?.optional, true);
    assert.equal(steps.find((s) => s.id === 'channels')?.done, false);
    assert.equal(guideSummary(steps).next, null);
    assert.equal(guideSummary(steps).text, '4 of 4 required steps complete.');
    const afterBuilder = guideSteps(passed, { admitted: true, done: { models: true, 'manager-model': true, 'agent-builder': true } });
    assert.equal(guideSummary(afterBuilder).next, 'Hand off to the Agent Builder');
  });
});

describe('#1332 house-staff health', () => {
  it('lists house staff in ERROR or quarantined by the watchdog, in guide order, and ignores bare ids, operator pauses and healthy rows', () => {
    const fleet = [{ id: 'skill-builder', state: 'ERROR' }, 'agent-builder', { id: ADMITTED_AGENT_ID, state: 'ISOLATED', pausedBy: 'watchdog' as const }, { id: 'finley', state: 'PAUSED', pausedBy: 'operator' as const }, { id: 'other', state: 'ERROR' }];
    assert.deepEqual(staffAttention(fleet).map((a) => `${a.id}:${a.state}`), [`${ADMITTED_AGENT_ID}:quarantined`, 'skill-builder:ERROR'], 'an operator pause is not attention');
  });
  it('the summary leads with attention and never claims all steps done', () => {
    const steps = ['models', 'manager-model', 'agent-builder', 'hand-off'].map((id) => ({ id: id as never, title: id, done: true }));
    const s = guideSummary(steps, [{ id: 'agent-builder', name: 'Agent Builder', state: 'ERROR' }]);
    assert.equal(s.attention, true);
    assert.equal(s.text, 'Setup needs attention. Agent Builder (needs attention) is not healthy. Open Triage to see why. 4 of 4 required steps were completed.');
    assert.equal(guideSummary(steps).text, '4 of 4 required steps complete.');
    const unknown = guideSummary(steps, [], true);
    assert.equal(unknown.attention, true, 'a failed fleet read never reads as done');
    assert.match(unknown.text, /^Staff health unknown\. The fleet could not be loaded/);
    assert.equal(staffHealthNote([], false), null);
    assert.equal(staffHealthNote([], true)?.kind, 'unknown');
  });
  it('builder offers carry the attention state', () => {
    const offers = builderOffers([{ id: 'agent-builder', state: 'ERROR' }, { id: 'skill-builder', state: 'SLEEPING' }]);
    assert.equal(offers[0].attentionState, 'ERROR');
    assert.equal(offers[0].admitted, false);
    assert.equal(offers[1].attentionState, undefined);
  });
});
