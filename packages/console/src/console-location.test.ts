import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { screenFromSearch } from './console-location.js';

describe('#1329 console deep links', () => {
  it('opens Get started for ?view=guide (slice 4: the guide is part of Get started)', () => {
    assert.deepEqual(screenFromSearch('?view=guide'), { screen: 'get-started', agentId: undefined });
    assert.deepEqual(screenFromSearch('view=guide'), { screen: 'get-started', agentId: undefined });
  });

  it('keeps the existing deep links and falls unknown views back to Fleet', () => {
    assert.equal(screenFromSearch('?view=credentials&agent=donna').screen, 'credentials');
    assert.equal(screenFromSearch('?view=credentials&agent=donna').agentId, 'donna');
    assert.equal(screenFromSearch('?view=systems').screen, 'systems');
    assert.equal(screenFromSearch('?view=unknown').screen, 'fleet');
    assert.equal(screenFromSearch('').screen, 'fleet');
  });
});
