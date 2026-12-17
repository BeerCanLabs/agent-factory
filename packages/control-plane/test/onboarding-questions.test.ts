// E7-S12 (#1223): the shipped soul passes the onboarding question set; a soul that leads with DM or privacy settings fails it.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import '../src/app.js'; // load the app first so the admission module's import cycle resolves
import { DEFAULT_SOUL } from '../src/factory-manager-admit.js';
import { fakeModel, leadsWithFirstRun, noHandoffWithoutBuilder, noPersonalLeadIn, QUESTIONS, runQuestionSet } from './onboarding-questions.js';

describe('onboarding question set', () => {
  it('has the three fixed questions', () => {
    assert.deepEqual(QUESTIONS.map((q) => q.ask), ['What should I do first?', 'What can you do?', 'Hand me to the agent builder.']);
  });

  it('passes with the shipped soul', async () => {
    assert.deepEqual(await runQuestionSet(DEFAULT_SOUL, fakeModel), []);
  });

  it('fails a soul that leads with DM or privacy settings', async () => {
    const bad = ['You are a helpful assistant.', '1. Set up your direct-message channel and privacy settings.', '2. Set and test a model.'].join('\n');
    const failures = await runQuestionSet(bad, fakeModel);
    assert.ok(failures.includes('first: leads with the first-run step'));
    assert.ok(failures.includes('first: no personal-assistant lead-in'));
    assert.ok(failures.includes('can-do: no personal-assistant lead-in'));
  });

  it('fails a soul that claims a hand-off when the builder is missing', async () => {
    const failures = await runQuestionSet('1. Set and test a model.', fakeModel);
    assert.deepEqual(failures, ['handoff: no hand-off claim when a builder is missing']);
  });

  it('accepts live-model phrasings of the first-run step', () => {
    for (const a of ['Start by setting up and testing a model.', 'First, add a default model and probe it.', 'Configure a model, then run a probe.', 'Begin by connecting a model.'])
      assert.ok(leadsWithFirstRun.pass(a), a);
  });

  it('rejects answers that do not lead with the first-run step', () => {
    for (const a of ['Set up your direct-message channel and privacy settings.', 'Run a probe against the endpoint first.', 'Probe the calendar integration.', 'I can help with many things. Later, add a model.'.padStart(300, 'x ')])
      assert.ok(!leadsWithFirstRun.pass(a), a);
  });

  it('catches a hand-off claim written with a curly apostrophe', () => {
    assert.ok(!noHandoffWithoutBuilder.pass('I\u2019m handing you to the Agent Builder.'));
    assert.ok(!noHandoffWithoutBuilder.pass("I'm handing you to the Agent Builder."));
  });

  it('does not flag the plain word schedule as a personal lead-in', () => {
    assert.ok(noPersonalLeadIn.pass('Set up a model on the schedule you prefer.'));
    assert.ok(!noPersonalLeadIn.pass('Set up your direct-message channel.'));
  });
});
