import React from 'react';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { SkillsView } from '../SkillsView.js';
import { BuildSkillPanel } from './BuildSkillPanel.js';
import { SYSTEMS_APPROVAL_HREF, presentBuild } from './build-skill-model.js';

const noop = () => {};

const panel = (overrides: Partial<Parameters<typeof BuildSkillPanel>[0]> = {}) =>
  renderToStaticMarkup(
    <BuildSkillPanel
      agents={[{ id: 'echo', name: 'Echo' }]}
      targetAgent="echo"
      goal="Turn JSON rows into CSV"
      followUp=""
      transcript={[]}
      presentation={presentBuild({ running: false, replies: [] })}
      onAgent={false}
      busy={false}
      benchmarkNote={null}
      onTargetAgent={noop}
      onGoal={noop}
      onFollowUp={noop}
      onStart={noop}
      onFollow={noop}
      onBenchmark={noop}
      {...overrides}
    />,
  );

describe('#705 Skills build-a-skill entry', () => {
  it('the Skills view offers Build a skill', () => {
    const html = renderToStaticMarkup(<SkillsView />);
    assert.match(html, /Build a skill/);
  });

  it('the drawer names Echo and the goal before launch', () => {
    const html = panel();
    assert.match(html, /Target agent/);
    assert.match(html, /Echo \(echo\)/);
    assert.match(html, /Turn JSON rows into CSV/);
    assert.match(html, /searching catalog/);
    assert.match(html, /validating SK1\/smoke/);
    assert.match(html, /Start skill-builder/);
    assert.doesNotMatch(html, /factory-dashboard/);
  });

  it('completion shows the skill on Echo and Benchmark with Personal Trainer', () => {
    const html = panel({
      transcript: [{ role: 'you', text: 'Turn JSON rows into CSV' }, { role: 'skill-builder', text: 'I registered json-csv-transform@1.0.0 and attached it to echo.' }],
      presentation: presentBuild({ running: false, replies: ['I registered json-csv-transform@1.0.0 and attached it to echo.'] }),
      onAgent: true,
    });
    assert.match(html, /json-csv-transform@1\.0\.0 is on Echo(?:'|&#x27;)s skills/);
    assert.match(html, /Benchmark with Personal Trainer/);
  });

  it('a system proposal links to Systems admin approval', () => {
    const html = panel({
      presentation: presentBuild({
        running: false,
        replies: ['files.example.com is not a registered system. I recorded a proposal for admin review. Unapproved egress is not bound.'],
      }),
    });
    assert.match(html, /Systems admin approval/);
    assert.match(html, new RegExp(SYSTEMS_APPROVAL_HREF.replace('?', '\\?')));
    assert.match(html, /optional system proposal pending/);
    assert.doesNotMatch(html, /generic error/i);
  });
});
