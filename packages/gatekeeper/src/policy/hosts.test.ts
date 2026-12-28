import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PolicyStore, validatePolicy } from './index.js';

describe('E1 host grants in a policy', () => {
  it('accepts names, wildcards under a name and a named port', () => {
    assert.equal(validatePolicy({ routes: [], hosts: ['api.example.com', '*.example.com', 'api.example.com:8443'] }).ok, true);
  });
  it('refuses *, addresses and anything that is not a host', () => {
    for (const h of ['*', '*.com', '169.254.170.2', '127.0.0.1', '10.0.0.1', '[::1]', '2130706433', 'https://a.example.com']) {
      const r = validatePolicy({ routes: [], hosts: [h] });
      assert.equal(r.ok, false, h);
    }
  });
  it('a stored policy keeps its valid grants and can still be changed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'policy-'));
    try {
      writeFileSync(join(dir, 'a.json'), JSON.stringify({ routes: ['svc'], hosts: ['*', 'api.example.com', '10.0.0.1'] }));
      const p = new PolicyStore(dir).get('a');
      assert.deepEqual(p, { routes: ['svc'], hosts: ['api.example.com'] });
      assert.equal(validatePolicy({ ...p, budgetUsd: { perDay: 1 } }).ok, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
