import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { findAccountIds, scanDir } from './check-assets.mjs';

test('a private ECR host, an ARN with an account id, and a listed id are found; public ECR is clean', () => {
  assert.equal(findAccountIds('public.ecr.aws/abcd1234/factory-console@sha256:' + 'a'.repeat(64)).length, 0);
  assert.equal(findAccountIds('123456789012.dkr.ecr.us-east-1.amazonaws.com/x@sha256:1').length, 1);
  assert.equal(findAccountIds('arn:aws:iam::123456789012:role/x').length, 1);
  assert.equal(findAccountIds('see 123456789012', ['123456789012']).length, 1);
  assert.equal(findAccountIds('arn:aws:s3:::bucket and 2026-12-08T05:05:00Z 1796000000000').length, 0);
});

test('assets are scanned inside .tar.gz files too', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rel-'));
  writeFileSync(join(dir, 'ok.json'), '{"images":{"a":"public.ecr.aws/x/y@sha256:1"}}');
  assert.deepEqual(scanDir(dir), []);
  writeFileSync(join(dir, 'bad.tar.gz'), gzipSync('arn:aws:secretsmanager:us-east-1:123456789012:secret:x'));
  assert.equal(scanDir(dir).length, 1);
});
