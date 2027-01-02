import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SYSTEMS_APPROVAL_HREF,
  adoptionVisible,
  defaultTarget,
  presentBuild,
  replyText,
  skillBuilderTurn,
  trainerTurn,
} from './build-skill-model.js';

describe('#705 build a skill', () => {
  it('starts skill-builder for Echo with the goal and no credential', () => {
    const turn = skillBuilderTurn({ targetAgent: 'echo', goal: 'Turn JSON rows into CSV' });
    assert.equal(turn.handoff, 'build-skill');
    assert.equal(turn.targetAgent, 'echo');
    assert.match(turn.message, /Target agent: echo/);
    assert.match(turn.content, /Turn JSON rows into CSV/);
    assert.match(turn.message, /check its manifest and run the dry-run smoke test/);
    const keys = Object.keys(turn);
    assert.deepEqual(keys.filter((k) => /token|secret|authorization|password|caller/i.test(k)), []);
    assert.equal(JSON.stringify(turn).includes('factory-dashboard'), false);
  });

  it('shows searching catalog while the run is open, then the attached skill', () => {
    const running = presentBuild({ running: true, replies: [] });
    assert.equal(running.phases.find((p) => p.id === 'searching')?.state, 'active');
    assert.equal(running.attached, null);
    const done = presentBuild({
      running: false,
      replies: ['I registered json-csv-transform@1.0.0 and attached it to echo.'],
    });
    assert.equal(done.attached?.skillId, 'json-csv-transform');
    assert.equal(done.attached?.version, '1.0.0');
    assert.equal(done.attached?.targetAgent, 'echo');
    for (const id of ['searching', 'authoring', 'validating', 'attached']) {
      assert.equal(done.phases.find((p) => p.id === id)?.state, 'done', id);
    }
    assert.equal(done.error, null);
    const handoff = trainerTurn(done.attached!);
    assert.equal(handoff.ok, true);
    if (!handoff.ok) return;
    assert.equal(handoff.body.message, 'skill json-csv-transform');
    assert.equal(handoff.body.skillId, 'json-csv-transform');
    assert.equal(handoff.body.version, '1.0.0');
    assert.equal(handoff.body.targetAgent, 'echo');
    assert.equal(handoff.body.handoff, 'benchmark');
  });

  it('a system proposal is a Systems admin link, not a generic error', () => {
    const view = presentBuild({
      running: false,
      replies: ['api.example.com is not a registered system. I recorded a proposal for admin review. Unapproved egress is not bound.\nI registered widget-sync@1.2.0 and attached it to echo.'],
      runError: 'HTTP 500',
    });
    assert.equal(view.proposal?.host, 'api.example.com');
    assert.equal(view.proposal?.href, SYSTEMS_APPROVAL_HREF);
    assert.equal(view.proposal?.href.includes('factory-dashboard'), false);
    assert.equal(view.phases.find((p) => p.id === 'proposal')?.state, 'attention');
    assert.equal(view.error, null);
    assert.equal(view.attached?.skillId, 'widget-sync');
  });

  it('a validation failure does not offer a benchmark', () => {
    const view = presentBuild({
      running: false,
      replies: ['Validation still failed after 3 attempts. I did not register or attach anything. Last diagnostics: SK1 smoke.'],
    });
    assert.equal(view.attached, null);
    assert.equal(view.phases.find((p) => p.id === 'validating')?.state, 'done');
    assert.match(view.error ?? '', /did not finish attaching/);
  });

  it('prefers Echo and reads the run result the cartridge writes', () => {
    assert.equal(defaultTarget([{ id: 'echo' }, { id: 'ada' }]), 'echo');
    assert.equal(defaultTarget([{ id: 'ada' }]), 'ada');
    assert.equal(replyText({ reply: 'I attached notes@1.0.0 to echo.', message: 'I attached notes@1.0.0 to echo.', output: { reply: 'I attached notes@1.0.0 to echo.', message: 'I attached notes@1.0.0 to echo.' } }), 'I attached notes@1.0.0 to echo.');
    assert.equal(adoptionVisible([{ id: 'notes', version: '1.0.0' }], 'notes', '1.0.0'), true);
    assert.equal(adoptionVisible([{ id: 'notes', version: '1.0.1' }], 'notes', '1.0.0'), false);
    assert.equal(trainerTurn({ skillId: 'Notes', version: '1.0.0', targetAgent: 'echo' }).ok, false);
  });
});
