/**
 * Console wording guard (E1-S4, #1141). Two checks over packages/console/src:
 *  1. The word "submind" (any case) must not appear in any console source file.
 *  2. No input placeholder or help text may show a typed "cloudflare:" prompt.
 * The only allow-list is the test files below, which contain the word solely to assert it is absent.
 * Legacy stored "cloudflare:" owner values still resolving is proven by OwnersEditor.test.tsx, which is
 * also allowed to contain the prefix in non-input fixtures; the prompt check only reads input/help attributes.
 * Failures name the file and line. Nothing here is baselined: do not add entries to baseline.json.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { files, read } from './support.ts';

const SUBMIND_ALLOW = new Set([
  'packages/console/src/lens/non-regression.test.tsx',
  'packages/console/src/views/AgentWorkbench.test.tsx',
  'packages/console/src/views/FinOpsView.test.tsx',
  'packages/console/src/views/FleetView.test.tsx',
  'packages/console/src/views/IdentitiesView.test.tsx',
]);
const PROMPT_ALLOW = new Set(['packages/console/src/components/OwnersEditor.test.tsx']);

const isSource = (rel: string) => /\.(tsx?|css|html)$/.test(rel);
const INPUT_TEXT = /(placeholder|help|hint|title|aria-label|description)\w*["']?\s*[=:]\s*.*cloudflare:/i;

export function findWord(rel: string, text: string, re: RegExp): string[] {
  return text.split('\n').flatMap((line, i) => (re.test(line) ? [`${rel}:${i + 1}`] : []));
}

const scan = (allow: Set<string>, re: RegExp) =>
  files('packages/console/src', isSource).filter((f) => !allow.has(f)).flatMap((f) => findWord(f, read(f), re));

describe('console wording guard', () => {
  it('no console source file says submind', () => {
    assert.deepEqual(scan(SUBMIND_ALLOW, /submind/i), [], 'submind found at these file:line locations');
  });

  it('no console input placeholder or help text shows a cloudflare: prompt', () => {
    assert.deepEqual(scan(PROMPT_ALLOW, INPUT_TEXT), [], 'cloudflare: prompt found at these file:line locations');
  });

  it('the scanners fail on a violating fixture and name file and line', () => {
    assert.deepEqual(findWord('packages/console/src/x.tsx', 'a\nconst s = "a submind";', /submind/i), ['packages/console/src/x.tsx:2']);
    assert.deepEqual(findWord('x.tsx', '<input placeholder="cloudflare:you@example.com" />', INPUT_TEXT), ['x.tsx:1']);
    assert.deepEqual(findWord('x.tsx', "const LABEL = { cloudflare: 'Cloudflare Access' };", INPUT_TEXT), []);
  });
});
