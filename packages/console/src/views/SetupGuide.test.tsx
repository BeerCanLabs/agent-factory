// E5-S8: what the guide draws for each state of the model step.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { GuideSteps } from './SetupGuide.js';
import { modelStepState } from './setup-guide-model.js';

const NOW = new Date('2026-12-15T12:00:00.000Z');
const render = (probe: { at: string; ok: boolean } | null) =>
  renderToStaticMarkup(<GuideSteps state={modelStepState({ defaultModel: 'm', probe: probe && { model: 'm', code: 200, ...probe }, now: NOW })} />);

describe('E5-S8 SetupGuide', () => {
  it('first step is Set up a model, and the next step is locked with no probe', () => {
    const html = render(null);
    assert.match(html, /1\.<\/span><span>Set up a model/);
    assert.match(html, /data-step="factory-manager" data-locked="true"/);
  });
  it('a recent success unlocks the next step', () => {
    const html = render({ at: '2026-12-14T12:00:00.000Z', ok: true });
    assert.match(html, /data-step="factory-manager" data-locked="false"/);
    assert.match(html, /Passed/);
  });
  it('an old success shows Stale and does not lock', () => {
    const html = render({ at: '2026-12-01T12:00:00.000Z', ok: true });
    assert.match(html, /Stale/);
    assert.match(html, /data-step="factory-manager" data-locked="false"/);
  });
});
