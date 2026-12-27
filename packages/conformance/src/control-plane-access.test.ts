// DESIGN_AUTHORITY.md §6.3.2 S1 (GAP-522): only the gatekeeper-egress may obtain a gated secret, to inject it.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { authorize } from '@beercanlabs/factory-bouncer';

const registry = readFileSync(new URL('../../control-plane/src/route-registry.ts', import.meta.url), 'utf8');

describe('S1: gated secrets', () => {
  it('every checkout route needs the gatekeeper-egress privilege, never a run token or no sign-in', () => {
    const routes = registry.split(/\n  \{\n/).filter((r) => /pattern: "[^"]*checkout/.test(r));
    assert.ok(routes.length > 0, 'the checkout route is in the registry');
    for (const r of routes) {
      assert.match(r, /privilege: "egress\.keymaster\.checkout"/);
      assert.doesNotMatch(r, /exception:/);
    }
  });

  it('only the gatekeeper-egress role holds that privilege, not an admin', () => {
    const roles = ['viewer', 'operator', 'approver', 'ingest', 'gatekeeper-egress', 'gatekeeper-ingress', 'admin'] as const;
    const holders = roles.filter((role) => authorize({ principal: { actor: 'test', roles: [role] }, privilege: 'egress.keymaster.checkout' }).allowed);
    assert.deepEqual(holders, ['gatekeeper-egress']);
  });
});
