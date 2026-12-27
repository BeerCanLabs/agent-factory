// DESIGN_AUTHORITY.md E1, E4 (GAP-470): raw egress needs its own host grant, reaches only the address that was
// checked, and ends when the run may no longer send. The behaviour suites are in packages/gatekeeper/src/egress.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { read } from './support.js';

const egress = read('packages/gatekeeper/src/egress/gatekeeper-egress.ts');

describe('E1 E4 the gatekeeper-egress dials only checked addresses', () => {
  it('E1: every socket an agent can cause is opened with a pinned lookup', () => {
    const dials = [...egress.matchAll(/(?:net\.connect|transport\.request)\(([^\n]*)/g)].map((m) => m[0]);
    // The control plane's own tunnel is not an agent's: it is limited to the hosts the landing zone lists.
    const agents = dials.filter((d) => !d.startsWith('net.connect(allowedPort'));
    assert.ok(agents.length >= 2, `found ${agents.length}`);
    for (const d of agents) assert.match(d, /lookup: pinned\(/, d);
    assert.match(read('packages/gatekeeper/src/egress/buzz.ts'), /new WebSocket\(wsUrl, \{[^}]*lookup: pinned\(/);
  });

  it('E1: a route’s upstream is never turned into a host grant', () => {
    const fn = egress.slice(egress.indexOf('function isHostAllowed('), egress.indexOf('export type RoleAccess'));
    assert.doesNotMatch(fn, /upstream|routes/);
  });
});
