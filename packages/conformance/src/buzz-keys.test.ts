// DESIGN_AUTHORITY.md §6.3 S1, GAP-304 / TSK-386: a hosted Buzz participant's `nsec` exists only in the Keymaster's secret
// store. No cartridge manifest, landing zone or other package may name or hold it; only the Keymaster's signer touches it.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { files, read, type Violation } from './support.js';

const NSEC_VALUE = /\bnsec1[02-9ac-hj-np-z]{20,}/i;
const NSEC_NAME = /BUZZ_NSEC|buzzSecretName/;

describe('S1: Buzz nsec stays in the Keymaster', () => {
  it('no agent cartridge or landing zone holds an nsec value or names the Buzz key secret', () => {
    const found: Violation[] = [];
    for (const f of [...files('agents', () => true), ...files('landing-zones', () => true)]) {
      const text = read(f);
      if (NSEC_VALUE.test(text)) found.push({ rule: 'S1-buzz', where: f, detail: 'nsec value' });
      if (NSEC_NAME.test(text)) found.push({ rule: 'S1-buzz', where: f, detail: 'Buzz key secret name' });
    }
    assert.deepEqual(found, []);
  });

  it('only the Keymaster signer (and its tests) names the Buzz key secret in package sources', () => {
    const offenders = files('packages', (p) => /\.(ts|tsx|json|ya?ml)$/.test(p) && p.includes('/src/') && !/\.test\./.test(p))
      .filter((f) => NSEC_NAME.test(read(f)) && f !== 'packages/keymaster/src/buzz-signer.ts' && f !== 'packages/keymaster/src/index.ts');
    assert.deepEqual(offenders, []);
  });

  it('the signer is gated to the gatekeeper roles', () => {
    const src = read('packages/keymaster/src/buzz-signer.ts');
    assert.match(src, /BUZZ_SIGNER_ROLES = \['gatekeeper-ingress', 'gatekeeper-egress'\]/);
    for (const m of ['provisionHosted', 'getBuzzPubkey', 'signNostrEvent']) {
      const body = src.slice(src.indexOf(`async ${m}(`));
      assert.match(body.slice(0, body.indexOf('\n  }\n')), /this\.guard\(caller\)/, `${m} must guard its caller`);
    }
  });
});
