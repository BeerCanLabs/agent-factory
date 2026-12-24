// GAP-435 (TSK-530), demo d16: the console cannot drift back to jargon or false facts. Every screen id is rendered (the
// menu screens, the old ids, every People and Security tab, every agent tab for agents in every state), and the guard
// fails on any term in the shared banned-terms list, naming the screen and the term. It also scans console source for
// codes and persona names, browser alerts and raw error text. It runs in `npm test` and in scripts/conformance.sh.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  RAW_AGENT_STATES,
  RAW_ERROR_RENDERING,
  codeLines,
  offences,
  sourceOffences,
} from '@beercanlabs/factory-conformance/plain-language';
import type { ScreenId } from '../components/Sidebar.js';
import { Header } from '../components/Header.js';
import { HouseStaffPanel } from '../components/HouseStaffPanel.js';
import { EmptyState } from '../components/EmptyState.js';
import { ErrorBanner } from '../components/ErrorBanner.js';
import { NoAccess } from '../components/NoAccess.js';
import { failed, friendlyError } from '../components/friendly-error.js';
import { FleetView } from '../views/FleetView.js';
import { MENU_SCREENS } from './screen-names.js';
import { PEOPLE_TABS, SCREEN_ALIASES, SECURITY_TABS } from './screen-routes.js';
import {
  ALL_STATES,
  WORKBENCH_TAB_IDS,
  adminWhoami,
  finley,
  fleetInEveryState,
  memberWhoami,
  noop,
  peopleTab,
  screens,
  securityTab,
  sidebar,
  workbenchTab,
} from './screen-renders.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Every rendered surface of the console, by name: the name is what a failure reports as the screen. */
function everySurface(): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [id, render] of Object.entries(screens)) out.push([`screen ${id}`, render()]);
  for (const who of [adminWhoami, memberWhoami]) {
    const as = who === adminWhoami ? 'admin' : 'member';
    out.push([`sidebar (${as})`, sidebar(who)]);
    for (const t of PEOPLE_TABS) out.push([`screen people, tab ${t.id} (${as})`, peopleTab(who, t.id)]);
    for (const t of SECURITY_TABS) out.push([`screen security, tab ${t.id} (${as})`, securityTab(who, t.id)]);
  }
  out.push(['header', renderToStaticMarkup(<Header onRefresh={noop} isRefreshing={false} />)]);
  for (const a of [...fleetInEveryState, finley]) {
    for (const tab of [undefined, ...WORKBENCH_TAB_IDS]) out.push([`agent page, ${a.state} agent, tab ${tab ?? 'default'}`, workbenchTab(a, tab)]);
    out.push([`screen fleet, ${a.state} agent`, renderToStaticMarkup(<FleetView agents={[a]} onSelectAgent={noop} onRefresh={noop} />)]);
  }
  out.push(['house staff panel', renderToStaticMarkup(<HouseStaffPanel agent={finley} />)]);
  for (const role of ['admin', 'agent owner', 'viewer']) out.push([`no-access card (${role})`, renderToStaticMarkup(<NoAccess role={role} />)]);
  out.push(['empty state', renderToStaticMarkup(<EmptyState title="No agents yet" action={{ label: 'Add an agent', onClick: noop }} />)]);
  // Error sentences and next steps (the raw code stays under Details on purpose).
  const api = (status: number, message: string) => Object.assign(new Error(message), { status, body: { error: message } });
  for (const err of [api(403, 'forbidden'), api(404, 'not_found'), api(409, 'conflict'), api(402, 'budget_exhausted'), api(500, 'HTTP 500 Internal Server Error'), new TypeError('Failed to fetch'), failed('wake Agent 1', api(503, 'unavailable'))]) {
    const f = friendlyError(err);
    out.push([`error sentence for ${err.message}`, `<p>${f.sentence} ${f.nextStep ?? ''}</p>`]);
    out.push([`error banner for ${err.message}`, renderToStaticMarkup(<ErrorBanner error={err} />).replace(/<details[\s\S]*?<\/details>/g, '')]);
  }
  return out;
}

/** Every non-test source file of the console. */
function sources(dir = SRC): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.(ts|tsx)$/.test(f) && !/\.test\./.test(f) && p !== join(SRC, 'copy/screen-renders.tsx') ? [p] : [];
  });
}
/** Source lines without comments (line numbers kept), so a comment that cites a rule or alert() does not count. */
const lines = (p: string) => codeLines(readFileSync(p, 'utf8'));
/** The guard's source scan over views, components, copy, auth and App.tsx; `read` lets a test plant a word in one file. */
function scanSources(read: (file: string) => string = (f) => readFileSync(f, 'utf8')): string[] {
  const files = [...['views', 'components', 'copy', 'auth'].flatMap((d) => sources(join(SRC, d))), join(SRC, 'App.tsx')];
  return files.flatMap((f) => sourceOffences(relative(SRC, f), read(f)));
}
const sourceHits = (re: RegExp, files: string[], what: string) =>
  files.flatMap((p) => lines(p).flatMap((line, i) => (re.test(line) ? [`${relative(SRC, p)}:${i + 1}: ${what}`] : [])));

describe('d16: the plain-language guard', () => {
  it('covers every screen id: the menu screens, the old ids, and every agent and tab', () => {
    const ids = new Set(Object.keys(screens));
    for (const id of [...MENU_SCREENS, ...(Object.keys(SCREEN_ALIASES) as ScreenId[])]) assert.ok(ids.has(id), `${id} is rendered`);
    assert.deepEqual(new Set(ALL_STATES), new Set(RAW_AGENT_STATES), 'the banned raw states are exactly the states the console knows');
    assert.ok(WORKBENCH_TAB_IDS.length >= 7, 'every agent tab is rendered');
  });

  it('no screen shows a banned term (cloud literal, code, persona name, raw state, old menu name or false claim)', () => {
    const found = everySurface().flatMap(([where, html]) => offences(where, html));
    assert.deepEqual(found, [], `banned terms on screen:\n${found.join('\n')}`);
  });

  it('the words passed to every empty-state and no-access card are plain too', () => {
    const sites = sources(join(SRC, 'views')).filter((p) => p.endsWith('.tsx')).concat(join(SRC, 'App.tsx'));
    const found: string[] = [];
    let mounts = 0;
    for (const f of sites) {
      for (const m of readFileSync(f, 'utf8').matchAll(/<(?:NoPageAccess|NoAccess|EmptyState)\b[\s\S]*?\/>/g)) {
        mounts += 1;
        const words = [...m[0].matchAll(/(?:role|what|title|body|label)=(?:"([^"]*)"|\{`([^`]*)`\}|\{'([^']*)'\})/g)].map((w) => w[1] ?? w[2] ?? w[3]).join(' ');
        found.push(...offences(`${relative(SRC, f)} ${m[0].slice(0, 40)}`, `<p>${words}</p>`));
      }
    }
    assert.ok(mounts >= 10, `found ${mounts} empty-state and no-access mounts`);
    assert.deepEqual(found, []);
  });

  it('no console source writes a section sign, a GAP/TSK/#nnn reference, a persona name or an unclear phrase outside comments', () => {
    assert.deepEqual(scanSources(), []);
  });

  it('GAP-448: planting "failback" back in a view fails the guard, naming that file and line', () => {
    const view = join(SRC, 'views/FinOpsView.tsx');
    const original = readFileSync(view, 'utf8');
    assert.ok(original.includes('Every AI call is counted'), 'the plant site exists');
    const planted = original.replace('Every AI call is counted', 'Every failback call is counted');
    const line = planted.split('\n').findIndex((l) => l.includes('Every failback call')) + 1;
    assert.deepEqual(scanSources((f) => (f === view ? planted : readFileSync(f, 'utf8'))), [`views/FinOpsView.tsx:${line}: unclear phrase "failback"`]);
    // And on screen: the rendered Costs page with the planted word fails naming the screen.
    assert.deepEqual(
      offences('screen finops', `<div>${'Every failback call is counted'}</div>`).map((f) => f.split(' in "')[0]),
      ['screen finops: unclear phrase "failback"'],
    );
  });

  it('no console screen calls alert() or shows a caught error message as is (it goes through friendlyError)', () => {
    const all = sources();
    assert.deepEqual(sourceHits(RAW_ERROR_RENDERING.alert, all, 'alert('), []);
    assert.deepEqual(sourceHits(RAW_ERROR_RENDERING.message, all.filter((p) => p.endsWith('.tsx')), 'raw error message'), []);
  });

  it('a planted term fails with the screen and the word', () => {
    assert.deepEqual(
      offences('screen fleet', '<h1>Agents</h1><p>Ada is RUNNING in s3://bucket/ada</p>').map((f) => f.split(' in "')[0]),
      ['screen fleet: cloud literal "s3://"', 'screen fleet: raw agent state "RUNNING"'],
    );
  });
});
