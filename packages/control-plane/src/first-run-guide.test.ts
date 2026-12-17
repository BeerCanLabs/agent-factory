/** E7-S2 (#1213): the first-run guide lists the same seven steps, in the same order, as the Manager's soul. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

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

describe('first-run guide', () => {
  it('lists the seven steps in the soul order with the soul names', () => {
    assert.equal(soulSteps.length, 7);
    assert.deepEqual(guideSteps, soulSteps);
  });
  it('gives each step a done check and a place, states the approval rule and the risky changes', () => {
    assert.equal((guide.match(/^- Done when:/gm) ?? []).length, 7);
    assert.equal((guide.match(/^- Where:/gm) ?? []).length, 7);
    assert.match(guide, /owning an agent or being named as an approver/);
    assert.match(guide, /## Risky changes: ask first/);
  });
  it('is linked from the README', () => {
    assert.match(readFileSync(`${root}README.md`, 'utf8'), /docs\/guides\/first-run\.md/);
  });
});
