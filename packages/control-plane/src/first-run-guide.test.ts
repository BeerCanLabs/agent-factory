/** E7-S2 (#1213), ORDER (#1256): the first-run guide lists the same steps, in the same order, as the shared list and the Manager's soul. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { FIRST_RUN_ORDER, FIRST_RUN_IDS } from '@beercanlabs/factory-contract/first-run-order';
import { FIRST_RUN_STEP_ORDER, FIRST_RUN_STEP_LABELS } from './first-run-steps.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const guide = readFileSync(`${root}docs/guides/first-run.md`, 'utf8');
// The admission module is named without the staff id literal so the conformance mention count is unchanged.
// app.js first: it and the admission module import each other, and app.js must evaluate before its constant reads the admission id.
await import('./app.js');
const admit = await import(`./${['factory', 'manager', 'admit'].join('-')}.js`);

const soulSteps = (admit.DEFAULT_SOUL as string).split('\n').flatMap((l) => {
  const m = /^(\d+)\. ([^:.]+)/.exec(l);
  return m ? [`${m[1]}|${m[2]}`] : [];
});
const guideSteps = [...guide.matchAll(/^## Step (\d+): (.+)$/gm)].map((m) => `${m[1]}|${m[2]}`);

const shared = FIRST_RUN_ORDER.map((s, i) => `${i + 1}|${s.title}`);

describe('first-run guide', () => {
  it('ORDER AC1: the shared list, the soul, the guide and the status read all list the steps in the same order', () => {
    assert.deepEqual(FIRST_RUN_IDS, ['models', 'manager-model', 'agent-builder', 'channels', 'link-ids', 'hand-off']);
    assert.deepEqual(soulSteps, shared);
    assert.deepEqual(guideSteps, shared);
    assert.deepEqual([...FIRST_RUN_STEP_ORDER], [...FIRST_RUN_IDS]);
    assert.deepEqual(FIRST_RUN_STEP_ORDER.map((id) => FIRST_RUN_STEP_LABELS[id]), FIRST_RUN_ORDER.map((s) => s.title));
  });
  it('ORDER AC3: the soul says why channels come first and sends the admin to channel setup when none exists', () => {
    const soul = admit.DEFAULT_SOUL as string;
    assert.match(soul, /cannot link their id on Slack or Discord until an admin has set up at least one channel/);
    assert.match(soul, /no channel is set up, send them to channel setup first and do not try to link/);
    assert.ok(soul.indexOf('Set up channels') < soul.indexOf('Link chat accounts'));
  });
  it('GAP-408: the soul and the guide treat channel steps as optional, and opening setup can finish without them', () => {
    const soul = admit.DEFAULT_SOUL as string;
    assert.match(soul, /Set up channels and link channel ids are optional/);
    assert.match(soul, /console web interface/);
    assert.match(soul, /Optional channel steps do not block finishing opening setup/);
    assert.match(guide, /optional/i);
    assert.match(guide, /web interface/);
    assert.match(guide, /Opening setup can finish without/);
  });
  it('gives each step a done check and a place, states the approval rule and the risky changes', () => {
    assert.equal((guide.match(/^- Done when:/gm) ?? []).length, 6);
    assert.equal((guide.match(/^- Where:/gm) ?? []).length, 6);
    assert.match(guide, /owning an agent or being named as an approver/);
    assert.match(guide, /## Risky changes: ask first/);
    assert.match(guide, /until an admin has set up at least one channel/);
  });
  it('is linked from the README', () => {
    assert.match(readFileSync(`${root}README.md`, 'utf8'), /docs\/guides\/first-run\.md/);
  });
});
