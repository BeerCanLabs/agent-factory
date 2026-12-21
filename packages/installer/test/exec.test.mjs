import { test } from 'node:test';
import assert from 'node:assert/strict';

const { run } = await import('../src/exec.mjs');

test('a missing binary throws when failure is not allowed', () => {
  assert.throws(() => run('factory-installer-no-such-binary', ['--version']), /not installed/);
});

test('a missing binary returns a non-zero code when the caller asked to tolerate failure', () => {
  const r = run('factory-installer-no-such-binary', ['--version'], { allowFail: true });
  assert.notEqual(r.code, 0);
  assert.match(String(r.err), /not installed/);
});
