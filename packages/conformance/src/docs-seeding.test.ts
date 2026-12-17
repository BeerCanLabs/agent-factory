// The adopting guide and iam.tf comments must describe the empty-by-default systems_import.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { read } from './support.js';

describe('systems_import documentation', () => {
  it('the connectors guide says a new install seeds nothing', () => {
    const doc = read('docs/adopting/connectors-and-integrations.md');
    assert.match(doc, /seeds \*\*nothing\*\* by default/);
    assert.doesNotMatch(doc, /seeds a useful starter set/);
  });
  it('iam.tf comments do not claim feature routes come from systems_import', () => {
    const tf = read('landing-zones/aws/iam.tf');
    assert.doesNotMatch(tf, /routes already declared in systems_import/);
    assert.doesNotMatch(tf, /Filtered from systems_import by id/);
  });
});
