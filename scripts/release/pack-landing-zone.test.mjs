import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanDir } from './check-assets.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const packer = fileURLToPath(new URL('./pack-landing-zone.mjs', import.meta.url));

function listing(tgz) {
  return execFileSync('tar', ['-tzf', tgz], { encoding: 'utf8' });
}

test('the published AWS landing-zone tarball contains the module and no account id', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lz-pack-'));
  const tgz = join(dir, 'landing-zone-aws-0.0.0-test.tar.gz');
  execFileSync(process.execPath, [packer, '0.0.0-test', 'HEAD', tgz], { cwd: root });
  const files = listing(tgz);
  assert.match(files, /landing-zones\/aws\/main\.tf/);
  assert.match(files, /landing-zones\/aws\/variables\.tf/);
  assert.match(files, /landing-zones\/aws\/bootstrap\/main\.tf/);
  assert.doesNotMatch(files, /landing-zones\/aws\/tests\//);
  const scan = mkdtempSync(join(tmpdir(), 'lz-scan-'));
  copyFileSync(tgz, join(scan, 'landing-zone-aws-0.0.0-test.tar.gz'));
  assert.deepEqual(scanDir(scan), []);
});

test('archiving landing-zones/aws with its terraform tests still fails the account-id check', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lz-full-'));
  const tgz = join(dir, 'landing-zone-aws-full.tar.gz');
  execFileSync('git', [
    'archive', '--format=tar.gz', '--prefix=agent-factory-0.0.0-test/', '-o', tgz,
    'HEAD', 'landing-zones/aws',
  ], { cwd: root });
  assert.match(listing(tgz), /landing-zones\/aws\/tests\//);
  assert.ok(scanDir(dir).length > 0, 'the check must still refuse the example account id in the CI fixtures');
});
