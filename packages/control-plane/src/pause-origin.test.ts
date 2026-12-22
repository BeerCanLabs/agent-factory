import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pauseOrigin } from './pause-origin.js';

const HEALTH = 'factory:health';
const row = (action: string, actor: string, timestamp: string) => ({ action, actor, timestamp });

describe('#1332 pauseOrigin', () => {
  it('a watchdog pause (kill switch by the health actor, then CRASH_LOOP_PAUSED) reads as watchdog', () => {
    const rows = [row('PAUSE', HEALTH, 't1'), row('CRASH_LOOP_PAUSED', HEALTH, 't1')];
    assert.deepEqual(pauseOrigin(rows, HEALTH), { by: 'watchdog', at: 't1' });
  });
  it('an operator pause reads as operator', () => {
    assert.deepEqual(pauseOrigin([row('PAUSE', 'user:ops', 't2')], HEALTH), { by: 'operator', at: 't2' });
    assert.deepEqual(pauseOrigin([row('ISOLATE', 'user:ops', 't2')], HEALTH), { by: 'operator', at: 't2' });
  });
  it('only the latest stop since the last resume counts', () => {
    const rows = [row('PAUSE', HEALTH, 't1'), row('CRASH_LOOP_PAUSED', HEALTH, 't1'), row('RESUME', 'user:ops', 't2'), row('PAUSE', 'user:ops', 't3')];
    assert.deepEqual(pauseOrigin(rows, HEALTH), { by: 'operator', at: 't3' });
    assert.equal(pauseOrigin(rows.slice(0, 3), HEALTH), undefined, 'resumed: no stop is current');
  });
  it('unrelated rows are skipped, and no stop gives undefined', () => {
    assert.equal(pauseOrigin([row('WAKE', 'user:ops', 't1')], HEALTH), undefined);
    assert.deepEqual(pauseOrigin([row('PAUSE', HEALTH, 't1'), row('SPEND_READ', 'user:ops', 't2')], HEALTH), { by: 'watchdog', at: 't1' });
  });
});
