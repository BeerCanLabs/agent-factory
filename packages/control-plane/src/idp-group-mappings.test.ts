import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateGroupMappings, groupsFromClaim, validateGroupMappings } from './idp-group-mappings.js';

describe('E2-S3: group to role mapping evaluation (#1122)', () => {
  const mappings = [
    { group: 'g1', role: 'admin' as const },
    { group: 'g2', role: 'viewer' as const },
    { group: 'G3', role: 'viewer' as const },
  ];

  it('returns the roles of the groups a person is in, in a stable order, once each', () => {
    assert.deepEqual(evaluateGroupMappings(mappings, ['g2', 'g1']), ['admin', 'viewer']);
    assert.deepEqual(evaluateGroupMappings(mappings, ['g2', 'g3']), ['viewer']);
  });

  it('matches without regard to case or surrounding space, and ignores unmapped groups', () => {
    assert.deepEqual(evaluateGroupMappings(mappings, [' G1 ', 'other']), ['admin']);
    assert.deepEqual(evaluateGroupMappings(mappings, ['other']), []);
  });

  it('no groups or no mappings grants nothing', () => {
    assert.deepEqual(evaluateGroupMappings(mappings, []), []);
    assert.deepEqual(evaluateGroupMappings([], ['g1']), []);
  });

  it('reads only a list of strings from the claim', () => {
    assert.deepEqual(groupsFromClaim(['a', 1, '', '  ', null, 'b']), ['a', 'b']);
    assert.deepEqual(groupsFromClaim(undefined), []);
    assert.deepEqual(groupsFromClaim('g1'), []);
    assert.deepEqual(groupsFromClaim({ 0: 'g1' }), []);
  });

  it('validates mappings: known roles only, no unknown fields, duplicates collapse', () => {
    assert.deepEqual(validateGroupMappings([{ group: 'g1', role: 'admin' }, { group: 'G1 ', role: 'admin' }]), { ok: true, mappings: [{ group: 'g1', role: 'admin' }] });
    assert.equal(validateGroupMappings([{ group: 'g1', role: 'gatekeeper-egress' }]).ok, false);
    assert.equal(validateGroupMappings([{ group: 'g1', role: 'budget-owner' }]).ok, false);
    assert.equal(validateGroupMappings([{ group: 'g1', role: 'approver' }]).ok, false, 'X1203: no fleet approver role to map to');
    assert.equal(validateGroupMappings([{ group: '', role: 'viewer' }]).ok, false);
    assert.equal(validateGroupMappings([{ group: 'g', role: 'viewer', extra: 1 }]).ok, false);
    assert.equal(validateGroupMappings('x').ok, false);
  });
});
