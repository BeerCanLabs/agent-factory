// E5-S8 (#1167): the setup guide's logic. The console has no component test runner, so the rules live in
// setup-guide-model.ts and are tested here; SetupGuide.tsx only draws them.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  STALE_AFTER_MS,
  firstScreen,
  guideSteps,
  isFreshInstall,
  modelStepState,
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
    assert.equal(guideSteps(modelStepState({ defaultModel: null, probe: null, now: NOW }))[0].title, 'Set up a model');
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
    assert.ok(guideSteps(s).slice(1).every((step) => !step.locked));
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
    assert.ok(guideSteps(s).slice(1).every((step) => !step.locked));
  });
});
