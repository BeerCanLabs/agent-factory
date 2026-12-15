/**
 * E5-S8 (#1167): the logic of the setup guide, kept apart from the screen so it can be tested without a component runner.
 *
 * Step 1 is "Set up a model". The steps after it stay locked until the last recorded probe of the default model (E5-S3, read
 * from `GET /api/v1/models/probe`, no live call) succeeded. A success older than seven days is shown as stale and does not
 * lock: the earlier proof still stands, the person is nudged to test again.
 */
export const STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export type GuideProbe = { model: string; at: string; ok: boolean; code: number };

export type ModelStepStatus = 'no_default' | 'not_probed' | 'failed' | 'passed' | 'stale';

export type ModelStepState = { status: ModelStepStatus; locked: boolean; message: string; probe?: GuideProbe };

export function modelStepState(input: { defaultModel: string | null; probe: GuideProbe | null; now?: Date }): ModelStepState {
  const { defaultModel, probe } = input;
  const now = (input.now ?? new Date()).getTime();
  if (!defaultModel) return { status: 'no_default', locked: true, message: 'No default model is set. Add a model and make it the default.' };
  if (!probe || probe.model !== defaultModel) {
    return { status: 'not_probed', locked: true, message: `The default model "${defaultModel}" has not had a test call yet. Run one.` };
  }
  if (!probe.ok) {
    return { status: 'failed', locked: true, probe, message: `The last test call of "${defaultModel}" failed (HTTP ${probe.code}). Fix the model route and test again.` };
  }
  const at = Date.parse(probe.at);
  // A record whose time cannot be read proves nothing: fail closed.
  if (Number.isNaN(at)) {
    return { status: 'failed', locked: true, probe, message: `The last test call record of "${defaultModel}" is unreadable. Test again.` };
  }
  if (now - at > STALE_AFTER_MS) {
    return { status: 'stale', locked: false, probe, message: `The last successful test call of "${defaultModel}" is stale (more than 7 days old). Test again when you can.` };
  }
  return { status: 'passed', locked: false, probe, message: `The test call of "${defaultModel}" passed.` };
}

export type GuideStep = { id: 'model' | 'factory-manager'; title: string; locked: boolean };

/** The guide's steps in order. Only step 1 is ever open while the model step is locked. */
export function guideSteps(model: ModelStepState): GuideStep[] {
  return [
    { id: 'model', title: 'Set up a model', locked: false },
    { id: 'factory-manager', title: 'Admit the Factory Manager', locked: model.locked },
  ];
}

export type LandingInput = { isAdmin: boolean; fleetLoaded: boolean; agentCount: number; explicitView: boolean };

/** A fresh install: the first admin signed in and the factory has no agents yet (test fixtures are not counted by the caller). */
export function isFreshInstall(i: LandingInput): boolean {
  return i.isAdmin && i.fleetLoaded && i.agentCount === 0;
}

/** The first screen: the guide on a fresh install, unless the person followed a deep link. */
export function firstScreen(i: LandingInput): 'guide' | 'fleet' {
  return !i.explicitView && isFreshInstall(i) ? 'guide' : 'fleet';
}
