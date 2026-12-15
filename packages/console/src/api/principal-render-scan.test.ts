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
const FIELD = `(?:${PRINCIPAL_FIELDS.join('|')})`;
// Any JSX child expression (a `{...}` right after a tag's `>`) or `${...}` template expression (one nesting level of braces) that still mentions a
// stored-principal field once the wrapped calls are removed: `x.field` in any shape (||, ?:, &&, String(), .map, .toLowerCase)
// or a bare destructured `field`.
const EXPRESSION = /(?<=(?<!=)>\s*|\$)\{(?:[^{}]|\{[^{}]*\})*\}/g;
// A truthiness guard (`x.field ? ...`, `x.field && ...`, `!x.field`) and `.length` / `.includes(` do not show the value, so they pass.
const MENTIONS = new RegExp(`(?<!!\\s*)\\b${FIELD}\\b(?!\\.length\\b|\\.includes\\()(?!\\s*(?:\\?(?![?.])|&&))`);

/**
 * Raw renders of a stored-principal field in one source text. Limit: a textual scan, not a type check. It does not look at `{...}` after plain text or in attributes, and cannot see a
 * principal that reaches the page through a differently named variable or a helper; wrapped uses are ignored.
 */
function rawPrincipalRenders(source: string): string[] {
  return (source.replace(WRAPPED, '').match(EXPRESSION) ?? []).filter((e) => MENTIONS.test(e.replace(/'[^']*'|"[^"]*"|>[^<>{}]*</g, '><')));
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
    assert.equal(rawPrincipalRenders('<b>{v.checkRun?.startedBy ?? "x"}</b>').length, 1);
    assert.equal(rawPrincipalRenders('<b>{o.owners.join(", ")}</b>').length, 1);
    for (const bad of [
      "{p.requestedBy || 'unknown'}",
      "{p.requestedBy ? p.requestedBy : ''}",
      '{x && x.approvedBy}',
      '{String(p.requestedBy)}',
      '{requestedBy}',
      "{v.owners.map((o) => o).join(', ')}",
      '{p.requestedBy.toLowerCase()}',
    ]) assert.equal(rawPrincipalRenders(`<b>${bad}</b>`).length, 1, bad);
    for (const ok of ['{displayPrincipal(p.requestedBy)}', "{displayPrincipal(p.requestedBy) || 'unknown'}", '{p.requestedBy ? displayPrincipal(p.requestedBy) : ""}', '{displayPrincipal(v.owners[0])}']) {
      assert.equal(rawPrincipalRenders(`<b>${ok}</b>`).length, 0, ok);
    }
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
