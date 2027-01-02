import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'ExecutiveOfficeView.tsx'), 'utf8');

describe('empty model catalog', () => {
  it('does not say that no models are set up, and starts the add-a-model flow', () => {
    assert.doesNotMatch(src, /No models are set up yet/);
    assert.match(src, /setIsOnboardModalOpen\(true\)/);
    assert.match(src, /Add an AI provider/);
  });

  it('sorts and filters the models table and offers provider management to an admin', () => {
    assert.match(src, /sort-provider/);
    assert.match(src, /capability-filter/);
    assert.match(src, /Connected providers/);
    assert.match(src, /Edit models/);
    assert.match(src, /Remove provider/);
  });
});
