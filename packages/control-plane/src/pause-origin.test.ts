import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pauseOrigin, pauseOrigins } from './pause-origin.js';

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
  it('LG3: a pause after an unrestored month reads as recovery', () => {
    assert.deepEqual(pauseOrigin([row('PAUSE', 'factory:ledger', 't2')], HEALTH), { by: 'recovery', at: 't2' });
    assert.equal(pauseOrigins([{ ...row('PAUSE', 'factory:ledger', 't2'), agentId: 'a' }], new Set(['a']), HEALTH).get('a')?.by, 'recovery');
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

describe('#1332 pauseOrigins (one pass for a list)', () => {
  it('gives each tracked agent the same answer as pauseOrigin on its own rows', () => {
    const rows = [
      { agentId: 'a', ...row('PAUSE', HEALTH, 't1') },
      { agentId: 'b', ...row('PAUSE', 'user:ops', 't1') },
      { agentId: 'a', ...row('CRASH_LOOP_PAUSED', HEALTH, 't1') },
      { agentId: 'c', ...row('PAUSE', HEALTH, 't2') },
      { agentId: 'b', ...row('RESUME', 'user:ops', 't3') },
      { agentId: 'x', ...row('PAUSE', HEALTH, 't3') },
    ];
    const ids = new Set(['a', 'b', 'c']);
    const got = pauseOrigins(rows, ids, HEALTH);
    for (const id of ids) assert.deepEqual(got.get(id), pauseOrigin(rows.filter((r) => r.agentId === id), HEALTH), id);
    assert.equal(got.has('x'), false, 'untracked agents are ignored');
  });
  it('reads nothing for an empty set', () => {
    let read = false;
    const rows = { *[Symbol.iterator]() { read = true; } };
    assert.equal(pauseOrigins(rows as never, new Set(), HEALTH).size, 0);
    assert.equal(read, false);
  });
});
