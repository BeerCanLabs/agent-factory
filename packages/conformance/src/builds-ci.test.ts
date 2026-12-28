// DESIGN_AUTHORITY.md §6.21 BR5: what a workflow may do, which actions it runs, and when.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { read, repoRoot } from './support.js';

const workflows = [...readdirSync(join(repoRoot, '.github/workflows')).map((f) => `.github/workflows/${f}`), 'release/github-actions-release.yml'];

describe('BR5 CI has least privilege', () => {
  for (const file of workflows) {
    const text = read(file).replace(/^\s*#.*$/gm, '');
    it(`BR5 ${file}: read-only by default, actions by commit, no credentials left in the checkout`, () => {
      const top = /^permissions:(?: \{\}|\n((?: {2}[\w-]+: \w+\n)+))/m.exec(text);
      assert.ok(top, 'permissions are declared for the whole workflow');
      assert.doesNotMatch(top[1] ?? '', /write/, 'write access is given to the job that needs it');
      for (const [, action] of text.matchAll(/(?<=[\s-])uses:\s*(.+)$/gm)) assert.match(action, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, action);
      const checkouts = text.split(/(?=uses: actions\/checkout@)/).slice(1);
      for (const c of checkouts) assert.match(c.slice(0, 400).split(/\n\s*- /)[0], /persist-credentials: false/, 'a checkout leaves no token behind');
    });
  }

  it('BR5 ci.yml runs once for a pull request, and keeps the required checks', () => {
    const ci = read('.github/workflows/ci.yml');
    assert.match(ci, /^ {2}push:\n {4}branches: \[main\]\n {2}pull_request:$/m);
    assert.match(ci, /cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/);
    for (const job of ['test', 'compose-proof']) assert.match(ci, new RegExp(`^ {2}${job}:$`, 'm'), job);
  });

  it('BR5 a juror is a person with access or a named bot', () => {
    assert.match(read('scripts/check-juror-tally.mjs'), /JUROR_BOTS = new Set\(\["agy-rev\[bot\]"\]\)/);
  });
});
