import { it } from 'node:test';
import assert from 'node:assert/strict';
import { FIRST_RUN_ORDER, FIRST_RUN_IDS } from './first-run-order.js';

it('ORDER: the one list is models, Manager model, Agent Builder, channels, link ids, hand off', () => {
  assert.deepEqual(FIRST_RUN_IDS, ['models', 'manager-model', 'agent-builder', 'channels', 'link-ids', 'hand-off']);
  assert.ok(FIRST_RUN_IDS.indexOf('channels') < FIRST_RUN_IDS.indexOf('link-ids'), 'channels come before linking');
  assert.equal(FIRST_RUN_IDS[FIRST_RUN_IDS.length - 1], 'hand-off');
});
it('every title is usable as a soul or guide heading (no colon or full stop)', () => {
  for (const s of FIRST_RUN_ORDER) assert.match(s.title, /^[^:.]+$/);
});
