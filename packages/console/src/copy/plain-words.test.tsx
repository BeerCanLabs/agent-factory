// GAP-426 (TSK-521): the console speaks plain words.
//  d4: the menu is grouped by task, every label comes from the names map, every page heading equals its menu label,
//      and the old ?view= deep links still open the same screens.
//  d5: every agent state has a plain label and house staff show their job beside their name. The scan of every screen
//      for codes, persona names and raw states moved to the shared plain-language guard (plain-language.test.tsx,
//      GAP-435), which reads the banned-terms list in packages/conformance/src/plain-language.ts.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { offences, visibleText } from '@beercanlabs/factory-conformance/plain-language';
import type { ScreenId } from '../components/Sidebar.js';
import { HouseStaffPanel } from '../components/HouseStaffPanel.js';
import { screenFromSearch, screenHeading } from '../console-location.js';
import { AgentWorkbench } from '../views/AgentWorkbench.js';
import { FleetView } from '../views/FleetView.js';
import { ALL_STATES, adminWhoami, finley, memberWhoami, noop, screens, sidebar } from './screen-renders.js';
import { agentDisplayName, plainState } from './plain-state.js';
import { MENU_SCREENS, SCREEN_NAMES, SCREEN_SECTIONS } from './screen-names.js';
import { SCREEN_ALIASES } from './screen-routes.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');
const PLAIN = ['Working', 'Ready, idle', 'Paused', 'Out of budget', 'Needs attention', 'Not deployed', 'Being deployed', 'Retiring'];

const headings = (html: string): string[] =>
  [...html.matchAll(/<h([12])\b[^>]*>([\s\S]*?)<\/h\1>/g)].map((m) => visibleText(m[2]).replace(/\s+/g, ' ').trim());

describe('d4: the menu is organised by task', () => {
  it('every screen has a section from the task list, and its page title equals its menu label', () => {
    for (const [id, n] of Object.entries(SCREEN_NAMES)) {
      assert.ok((SCREEN_SECTIONS as readonly string[]).includes(n.section), `${id}: ${n.section}`);
      assert.equal(n.title, n.label, id);
    }
    assert.deepEqual([...SCREEN_SECTIONS], ['Setup', 'Agents', 'Tools and connections', 'People and access', 'Costs', 'Approvals and problems', 'Activity log']);
  });

  it('the sidebar shows only the task sections, in order, and every item label comes from the names map', () => {
    for (const whoami of [adminWhoami, memberWhoami]) {
      const html = sidebar(whoami);
      const buttons = [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((m) => m[1]);
      const labels = buttons.map((b) => b.match(/<span>([^<]+)<\/span>/)?.[1]).filter((l): l is string => Boolean(l));
      const known = new Set(Object.values(SCREEN_NAMES).map((n) => n.label));
      // GAP-438: a viewer's menu is the five screens they use; an admin's has every item.
      assert.ok(labels.length >= (whoami === adminWhoami ? 10 : 5), `${whoami.actor}: found ${labels.length} items`);
      for (const l of labels) assert.ok(known.has(l.replace(/&amp;/g, '&')), `${whoami.actor}: "${l}" is not in the names map`);
      const sections = [...html.matchAll(/uppercase tracking-wider[^>]*>([^<]+)</g)].map((m) => m[1]);
      assert.deepEqual(sections, SCREEN_SECTIONS.filter((s) => sections.includes(s)), `${whoami.actor}: sections out of order`);
      for (const s of sections) assert.ok((SCREEN_SECTIONS as readonly string[]).includes(s), `${whoami.actor}: section "${s}"`);
      assert.deepEqual(offences(`sidebar as ${whoami.actor}`, html), []);
    }
  });

  it('an admin sees every screen the menu offers under its new name; a member sees no admin-only item', () => {
    const admin = sidebar(adminWhoami);
    // Slice 4 (TSK-528): the menu is the 17 menu screens; the old ids are tabs or aliases, never items of their own.
    for (const id of MENU_SCREENS) {
      assert.match(admin, new RegExp(`<span>${SCREEN_NAMES[id].label}</span>`), id);
    }
    for (const id of Object.keys(SCREEN_ALIASES) as ScreenId[]) {
      assert.doesNotMatch(admin, new RegExp(`<span>${SCREEN_NAMES[id].label}</span>`), `${id} has no menu item of its own`);
    }
    const member = sidebar(memberWhoami);
    for (const id of ['get-started', 'studio', 'channels', 'people'] as const) {
      assert.doesNotMatch(member, new RegExp(`<span>${SCREEN_NAMES[id].label}</span>`), id);
    }
  });

  it('every page heading equals its menu label', () => {
    const app = readFileSync(join(SRC, 'App.tsx'), 'utf8');
    for (const [id, render] of Object.entries(screens) as Array<[ScreenId, () => string]>) {
      if (id === 'workbench' || id === 'credentials') {
        // GAP-458 (d5): the heading comes from screenHeading: the menu name, or the agent's name on its own page (Open).
        assert.match(app, /\(currentScreen === 'workbench' \|\| currentScreen === 'credentials'\) && \(\s*<h1[^>]*>\{screenHeading\(currentScreen, agentPage \? selectedAgent : undefined\)\}<\/h1>/, `${id}: App renders its heading`);
        assert.equal(screenHeading(id), SCREEN_NAMES[id].title, `${id}: the heading is the menu name`);
        continue;
      }
      const html = render();
      if (id === 'readiness' && /Loading setup status/.test(html)) {
        assert.match(readFileSync(join(SRC, 'views/ReadinessView.tsx'), 'utf8'), /\{screenTitle\('readiness'\)\}/);
        continue;
      }
      assert.ok(headings(html).includes(SCREEN_NAMES[id].title), `${id}: headings were ${JSON.stringify(headings(html))}`);
    }
  });

  it('old ?view= deep links still open a screen: their own, or the one they moved to (slice 4)', () => {
    for (const view of ['guide', 'readiness', 'credentials', 'identities', 'skills', 'systems', 'models', 'subscriptions', 'studio', 'keys', 'profile', 'sign-in', 'channels', 'legacy-credentials'] as const) {
      assert.equal(screenFromSearch(`?view=${view}`).screen, SCREEN_ALIASES[view]?.screen ?? view);
    }
    assert.deepEqual(screenFromSearch('?view=credentials&agent=ada'), { screen: 'credentials', agentId: 'ada' });
    assert.equal(screenFromSearch('?view=nonsense').screen, 'fleet');
  });
});

describe('d5: plain state labels and house staff jobs', () => {
  it('every agent state has one of the seven plain labels', () => {
    for (const s of ALL_STATES) assert.ok(PLAIN.includes(plainState(s)), s);
    assert.equal(plainState('SLEEPING', 'out_of_budget'), 'Out of budget');
    assert.equal(plainState('SOMETHING_NEW'), 'Needs attention');
  });

  it('house-staff agents show their job beside their name', () => {
    assert.equal(agentDisplayName(finley), 'Chuck Finley, Cloud FinOps');
    assert.match(renderToStaticMarkup(<FleetView agents={[finley]} onSelectAgent={noop} onRefresh={noop} />), /Chuck Finley, Cloud FinOps/);
    assert.match(renderToStaticMarkup(<HouseStaffPanel agent={finley} />), /Chuck Finley, Cloud FinOps/);
    assert.match(renderToStaticMarkup(<AgentWorkbench agent={finley} agents={[finley]} onSelectAgent={noop} onRefresh={noop} />), /Chuck Finley, Cloud FinOps/);
  });
});
