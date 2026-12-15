import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { COMMANDS, commandHelp } from './commands.js';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const lines = (text: string) => text.split('\n');

// The one place a doc may quote the grant store's own error text, which says user:<id>.
const QUOTED_STORE_MESSAGE = 'member must be a user:<id> principal';
// The one way a doc may name cloudflare: / oidc: records: as ones that keep resolving.
const LEGACY_NOTE = 'keep resolving';

describe('E1-S3 docs and CLI strings match the accepted principal forms', () => {
  for (const doc of ['../../../docs/SPEAK_AS.md', '../../../docs/CLI.md']) {
    it(`${doc} never tells a person to type cloudflare:`, () => {
      for (const line of lines(read(doc))) {
        if (line.includes('cloudflare:')) assert.ok(line.includes(LEGACY_NOTE), `cloudflare: used as an instruction: ${line.slice(0, 120)}`);
      }
    });

    it(`${doc} never uses a bare user:<id> as the form to type`, () => {
      for (const line of lines(read(doc))) {
        if (line.includes('user:<id>')) assert.ok(line.includes(QUOTED_STORE_MESSAGE), `bare user:<id>: ${line.slice(0, 120)}`);
      }
    });
  }

  for (const doc of ['../../../docs/SPEAK_AS.md', '../../../docs/CLI.md', '../../../docs/registrar-roadmap.md', '../../../docs/engagement-rules.md']) {
    it(`${doc} uses submind only as part of the repository name submind-aws`, () => {
      for (const line of lines(read(doc))) {
        const rest = line.replace(/submind-aws/gi, '');
        assert.doesNotMatch(rest, /submind/i, `submind outside submind-aws: ${line.slice(0, 120)}`);
      }
    });
  }

  it('docs/SPEAK_AS.md says user:<slug> is accepted and user:<email> is the form to type', () => {
    const doc = read('../../../docs/SPEAK_AS.md');
    assert.match(doc, /accepts `user:<slug>` as well as `user:<email>`/);
    assert.match(doc, /`user:<email>` is the form to type/);
  });

  it('docs/CLI.md states user:<email> is accepted and legacy cloudflare: and oidc: records keep resolving', () => {
    const doc = read('../../../docs/CLI.md');
    assert.match(doc, /Type a member as `user:<email>`/);
    assert.match(doc, /`cloudflare:` or `oidc:`[^\n]*keep resolving/);
  });

  it('every CLI usage string with a member placeholder says user:<email>', () => {
    const main = read('./main.ts');
    const withMember = lines(main).filter((l) => l.includes('user:<'));
    assert.ok(withMember.length >= 5, 'expected the --as, grant, enroll and unenroll usage strings');
    for (const l of withMember) {
      assert.ok(l.includes('user:<email>'), `says something other than user:<email>: ${l.trim().slice(0, 120)}`);
      assert.ok(!l.includes('user:<id>'), l.trim().slice(0, 120));
    }
  });

  it('CLI help and command usage contain no submind and no cloudflare: prompt', () => {
    const text = [commandHelp(), ...COMMANDS.map((c) => c.usage), read('./commands.ts'), read('./main.ts')].join('\n');
    assert.doesNotMatch(text, /submind/i);
    assert.doesNotMatch(text, /cloudflare:/);
  });
});
