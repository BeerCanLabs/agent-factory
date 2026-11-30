import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractJson, looksTruncatedJson } from './json.js';

describe('extractJson', () => {
  it('parses a bare object', () => {
    const got = extractJson('{"ok":true,"model":"x"}');
    assert.deepEqual(got, { ok: true, value: { ok: true, model: 'x' }, text: '{"ok":true,"model":"x"}' });
  });

  it('takes the object out of a markdown fence and surrounding prose', () => {
    const raw = 'Sure, here you go:\n```json\n{"ok": true, "model": "haiku"}\n```\nHope that helps.';
    const got = extractJson(raw);
    assert.equal(got.ok, true);
    if (got.ok) assert.deepEqual(got.value, { ok: true, model: 'haiku' });
  });

  it('takes the first balanced object when a sentence wraps it', () => {
    const got = extractJson('The result is {"ok":true,"n":1} and that is all.');
    assert.equal(got.ok, true);
    if (got.ok) assert.deepEqual(got.value, { ok: true, n: 1 });
  });

  it('reports empty input', () => {
    assert.deepEqual(extractJson(''), { ok: false, reason: 'empty' });
    assert.deepEqual(extractJson('   '), { ok: false, reason: 'empty' });
  });

  it('reports a cut-off object as truncated, not merely not_json', () => {
    const got = extractJson('{"ok": true, "items": [1, 2,');
    assert.deepEqual(got, { ok: false, reason: 'truncated' });
    assert.equal(looksTruncatedJson('{"ok": true, "items": [1, 2,'), true);
  });

  it('reports prose with no JSON as not_json', () => {
    assert.deepEqual(extractJson('I cannot produce that as JSON.'), { ok: false, reason: 'not_json' });
  });
});
