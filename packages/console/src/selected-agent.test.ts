import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { keepSelectedAgent } from './selected-agent.js';

describe('the console keeps the selected agent across fleet reloads', () => {
  const fleet = [{ id: 'agent-builder' }, { id: 'factory-manager' }, { id: 'finley' }];

  it('keeps a selection that is still in the fleet', () => {
    assert.equal(keepSelectedAgent('factory-manager', fleet), 'factory-manager');
    assert.equal(keepSelectedAgent('finley', fleet), 'finley');
  });

  it('falls back to the first agent only when the selection is gone', () => {
    assert.equal(keepSelectedAgent('higgins', fleet), 'agent-builder');
  });

  it('GAP-438: falls back to the agent the person may talk to, when one is given', () => {
    assert.equal(keepSelectedAgent('higgins', fleet, 'finley'), 'finley');
    assert.equal(keepSelectedAgent('higgins', fleet, 'gone'), 'agent-builder');
    assert.equal(keepSelectedAgent('factory-manager', fleet, 'finley'), 'factory-manager');
  });

  it('keeps the selection when the fleet is empty', () => {
    assert.equal(keepSelectedAgent('factory-manager', []), 'factory-manager');
  });
});
