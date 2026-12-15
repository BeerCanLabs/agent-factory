import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Guard: on the skills, adopters, dialogs, identities and owners screens a stored principal reaches the page only
 * through displayPrincipal (api/principal.ts). A field such as requestedBy rendered as `{x.requestedBy}` or
 * `${x.requestedBy}` shows a legacy cloudflare:/oidc: spelling, so it fails here.
 */
const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');
const PRINCIPAL_FIELDS = ['requestedBy', 'approvedBy', 'registeredBy', 'retiredBy', 'decidedBy', 'startedBy', 'linkedBy', 'actor', 'owners'];

const WRAPPED = /\b(?:displayPrincipal|samePrincipal|canonicalPrincipal|normalizePrincipalInput)\((?:[^()]|\([^()]*\))*\)/g;
const RAW_RENDER = new RegExp(`\\{\\s*[\\w$.?\\[\\]]*\\.(?:${PRINCIPAL_FIELDS.join('|')})(?:\\.join\\([^)]*\\))?\\s*(?:\\?\\?[^}]*)?\\}`, 'g');

/** Raw renders of a stored-principal field in one source text (JSX `{x.field}` or template `${x.field}`); wrapped uses are ignored. */
function rawPrincipalRenders(source: string): string[] {
  return source.replace(WRAPPED, '').match(RAW_RENDER) ?? [];
}

/** The screens' non-test source files. */
function screenFiles(): string[] {
  const out: string[] = [join(SRC, 'views/IdentitiesView.tsx'), join(SRC, 'components/OwnersEditor.tsx')];
  for (const dir of ['views/skills', 'views/identities']) {
    for (const f of readdirSync(join(SRC, dir))) {
      if (/\.(ts|tsx)$/.test(f) && !/\.test\./.test(f)) out.push(join(SRC, dir, f));
    }
  }
  return out;
}

describe('stored principals are rendered only through displayPrincipal', () => {
  it('the scanner flags raw renders and accepts wrapped ones', () => {
    assert.equal(rawPrincipalRenders('<b>{v.registeredBy}</b>').length, 1);
    assert.equal(rawPrincipalRenders('`asked by ${r.requestedBy}`').length, 1);
    assert.equal(rawPrincipalRenders('{v.checkRun?.startedBy ?? "x"}').length, 1);
    assert.equal(rawPrincipalRenders('<b>{o.owners.join(", ")}</b>').length, 1);
    assert.equal(rawPrincipalRenders('<b>{displayPrincipal(v.registeredBy)}</b>').length, 0);
    assert.equal(rawPrincipalRenders('`${displayPrincipal(r.requestedBy)}`').length, 0);
  });

  it('no screen renders a stored-principal field directly', () => {
    const files = screenFiles();
    assert.ok(files.length >= 8, 'the scan must cover the screens');
    const offenders: string[] = [];
    for (const f of files) {
      for (const hit of rawPrincipalRenders(readFileSync(f, 'utf8'))) offenders.push(`${relative(SRC, f)}: ${hit}`);
    }
    assert.deepEqual(offenders, []);
  });
});
