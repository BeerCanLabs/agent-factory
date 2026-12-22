import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { screenFromSearch } from './console-location.js';

describe('#1329 console deep links', () => {
  it('opens the Setup Guide for ?view=guide', () => {
    assert.deepEqual(screenFromSearch('?view=guide'), { screen: 'guide', agentId: undefined });
    assert.deepEqual(screenFromSearch('view=guide'), { screen: 'guide', agentId: undefined });
  });

  it('keeps the existing deep links and falls unknown views back to Fleet', () => {
    assert.equal(screenFromSearch('?view=credentials&agent=donna').screen, 'credentials');
    assert.equal(screenFromSearch('?view=credentials&agent=donna').agentId, 'donna');
    assert.equal(screenFromSearch('?view=systems').screen, 'systems');
    assert.equal(screenFromSearch('?view=unknown').screen, 'fleet');
    assert.equal(screenFromSearch('').screen, 'fleet');
  });
});
