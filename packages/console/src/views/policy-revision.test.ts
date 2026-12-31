// AS7: every console screen that changes a policy goes through changePolicy, which sends the revision it read.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

it('AS7 no screen writes a policy without its revision', () => {
  const root = join(import.meta.dirname, '..');
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f) && !/\.test\./.test(f));
  const using = (what: RegExp) => files.filter((f) => what.test(readFileSync(join(root, f), 'utf8'))).map((f) => f.split('/').pop()).sort();
  assert.deepEqual(using(/factoryApi\.changePolicy\(/), ['PolicyEditor.tsx', 'SystemsView.tsx', 'TeamsView.tsx']);
  assert.deepEqual(using(/factoryApi\.setPolicy\(/), []);
});
