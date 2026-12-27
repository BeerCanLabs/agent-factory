import { it } from 'node:test';
import assert from 'node:assert/strict';
import { EXCEPTIONS, auditProblems } from './audit-production.mjs';

const advisory = (name, severity, id) => ({ name, severity, title: 't', url: `https://github.com/advisories/${id}` });
const report = (...list) => ({ metadata: {}, vulnerabilities: Object.fromEntries(list.map((a) => [a.name, { via: [a, 'a-parent'] }])) });
const zod = advisory('zod', 'high', 'GHSA-mrhx-c7xc-m3w5');

it('BR2 a new high or critical advisory fails; a moderate one does not', () => {
  assert.deepEqual(auditProblems(report(zod, advisory('ws', 'moderate', 'GHSA-1'))), { advisories: [], unused: [] });
  assert.match(auditProblems(report(zod, advisory('ws', 'high', 'GHSA-1'))).advisories[0], /^ws: high/);
  assert.match(auditProblems(report(zod, advisory('x', 'critical', 'GHSA-2'))).advisories[0], /^x: critical/);
});

it('BR2 an exception covers one advisory of one package, and fails once it covers nothing', () => {
  assert.match(auditProblems(report(zod, { ...zod, url: 'https://github.com/advisories/GHSA-other' }, )).advisories[0], /GHSA-other/);
  assert.deepEqual(auditProblems(report()).unused, ['zod GHSA-mrhx-c7xc-m3w5']);
  assert.deepEqual(EXCEPTIONS.map((e) => e.package), ['zod'], 'an exception needs the owner’s approval');
});

it('BR2 a report that could not be made is a failure, not a pass', () => {
  assert.throws(() => auditProblems({ message: 'request failed' }), /no report/);
});
