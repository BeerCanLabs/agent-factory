// TSK-522 (GAP-427): d6 errors read as sentences, d7 no blank screens. Guards over the console source plus renders.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApiError } from '../api/client.js';
import { ErrorBanner } from './ErrorBanner.js';
import { EmptyState } from './EmptyState.js';
import { NoAccess } from './NoAccess.js';
import { failed } from './friendly-error.js';
import { FleetView } from '../views/FleetView.js';
import { FinOpsView } from '../views/FinOpsView.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Every non-test source file of the console. */
function sources(dir = SRC): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.(ts|tsx)$/.test(f) && !/\.test\./.test(f) ? [p] : [];
  });
}
/** The source without comments, so a comment that mentions alert() does not count. */
const code = (p: string) => readFileSync(p, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
const hits = (re: RegExp, files: string[]) =>
  files.flatMap((p) => code(p).split('\n').flatMap((line, i) => (re.test(line) ? [`${relative(SRC, p)}:${i + 1}`] : [])));

describe('d6: errors read as sentences', () => {
  it('no console screen calls alert()', () => {
    assert.deepEqual(hits(/(^|[^\w.])(window\.)?alert\(/, sources()), []);
  });

  it('no console screen shows a caught error message as is (it goes through friendlyError)', () => {
    // A caught error's own text (e.message, err.message, reason.message, this.state.error.message) on a screen.
    const RAW = /\b(e|err|error|reason)\??\.message\b/;
    const screens = sources().filter((p) => /\.tsx$/.test(p));
    assert.deepEqual(hits(RAW, screens), []);
    assert.ok(RAW.test('setError(`Failed: ${err.message}`)') && RAW.test('{this.state.error.message}') && !RAW.test('{inc.message}'));
  });

  it('the banner shows the sentence and next step, with the raw code under Details', () => {
    const html = renderToStaticMarkup(<ErrorBanner error={failed('wake Donna', new ApiError('forbidden', 403, { error: 'forbidden' }))} />);
    assert.match(html, /role="alert"/);
    assert.match(html, /Couldn&#x27;t wake Donna\. You don&#x27;t have permission to do this\./);
    assert.match(html, /Ask an admin for access\./);
    assert.match(html, />Details</);
    assert.doesNotMatch(html, /forbidden · HTTP 403/, 'details stay closed until asked for');
  });

  it('the banner renders nothing when there is no error', () => {
    for (const e of [null, undefined, '']) assert.equal(renderToStaticMarkup(<ErrorBanner error={e} />), '');
  });
});

describe('d7: no blank screens', () => {
  it('EmptyState shows its title, body and action', () => {
    const html = renderToStaticMarkup(<EmptyState title="No agents yet." body="Create one." action={{ label: 'Create one', onClick: () => {} }} />);
    assert.match(html, /No agents yet\./);
    assert.match(html, /<button[^>]*>Create one<\/button>/);
  });

  it('NoAccess names the role the page needs', () => {
    const html = renderToStaticMarkup(<NoAccess role="admin" />);
    assert.match(html, /You don&#x27;t have access to this page\./);
    assert.match(html, /Ask an admin for the admin role\./);
  });

  it('Fleet and FinOps with no agents say so instead of showing bare table headers', () => {
    assert.match(renderToStaticMarkup(<FleetView agents={[]} onSelectAgent={() => {}} onRefresh={() => {}} />), /No agents yet\./);
    assert.match(renderToStaticMarkup(<FinOpsView agents={[]} onRefresh={() => {}} />), /No agents with a budget yet\./);
  });

  it('every gated screen in App renders a NoAccess card instead of nothing', () => {
    const app = code(join(SRC, 'App.tsx'));
    // Slice 4: sign-in, legacy-credentials and identities are tabs of Security and People; their screens show NoAccess per tab.
    for (const screen of ['get-started', 'people', 'channels', 'subscriptions', 'studio']) {
      const at = app.indexOf(`currentScreen === '${screen}'`);
      assert.ok(at >= 0, screen);
      assert.match(app.slice(at, at + 700), /<NoPageAccess role="[^"]+"/, `${screen} has a no-access card`);
    }
    assert.match(app, /\(currentScreen === 'workbench' \|\| currentScreen === 'credentials'\) && !selectedAgent/);
    for (const [file, tabs] of [['views/SecurityScreen.tsx', ["'sign-in'", "'old-sign-in'"]], ['views/PeopleScreen.tsx', ["'chat-accounts'"]]] as const) {
      const src = code(join(SRC, file));
      for (const t of tabs) {
        const at = src.indexOf(`=== ${t} &&`);
        assert.ok(at >= 0, `${file} ${t}`);
        assert.match(src.slice(at, at + 400), /<NoAccess role="[^"]+"/, `${file} ${t} has a no-access card`);
      }
    }
  });
});
