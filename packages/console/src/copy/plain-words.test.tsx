// GAP-426 (TSK-521): the console speaks plain words.
//  d4: the menu is grouped by task, every label comes from the names map, every page heading equals its menu label,
//      and the old ?view= deep links still open the same screens.
//  d5: no screen shows a section sign, a rule id, a GAP-/TSK-/#nnn reference, a persona name or a raw agent state,
//      whatever state the agents are in; house staff show their job beside their name.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentRecord, AgentState } from '../api/types.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import type { Whoami } from '../auth/access-gate.js';
import { Sidebar, type ScreenId } from '../components/Sidebar.js';
import { HouseStaffPanel } from '../components/HouseStaffPanel.js';
import { screenFromSearch } from '../console-location.js';
import { AgentWorkbench } from '../views/AgentWorkbench.js';
import { ApprovalsView } from '../views/ApprovalsView.js';
import { ChannelsView } from '../views/ChannelsView.js';
import { CredentialsView } from '../views/CredentialsView.js';
import { ExecutiveOfficeView } from '../views/ExecutiveOfficeView.js';
import { FinOpsView } from '../views/FinOpsView.js';
import { FleetView } from '../views/FleetView.js';
import { IdentitiesView } from '../views/IdentitiesView.js';
import { KeysView } from '../views/KeysView.js';
import { LedgerView } from '../views/LedgerView.js';
import { LegacyCredentialsView } from '../views/LegacyCredentialsView.js';
import { PeopleView } from '../views/PeopleView.js';
import { ProfileView } from '../views/ProfileView.js';
import { ReadinessView } from '../views/ReadinessView.js';
import { SetupGuide } from '../views/SetupGuide.js';
import { SignInProvidersView } from '../views/SignInProvidersView.js';
import { SkillsView } from '../views/SkillsView.js';
import { StudioView } from '../views/StudioView.js';
import { SubscriptionsView } from '../views/SubscriptionsView.js';
import { SystemsView } from '../views/SystemsView.js';
import { TriageView } from '../views/TriageView.js';
import { EmptyState } from '../components/EmptyState.js';
import { ErrorBanner } from '../components/ErrorBanner.js';
import { NoAccess } from '../components/NoAccess.js';
import { failed, friendlyError } from '../components/friendly-error.js';
import { PLAIN_STATE_LABELS, agentDisplayName, plainState } from './plain-state.js';
import { MENU_SCREENS, SCREEN_NAMES, SCREEN_SECTIONS } from './screen-names.js';
import { SCREEN_ALIASES } from './screen-routes.js';
import { GetStartedPanel } from '../views/GetStartedView.js';
import { getStartedRows } from '../views/get-started-model.js';
import { PeopleScreen } from '../views/PeopleScreen.js';
import { SecurityScreen } from '../views/SecurityScreen.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');
const noop = () => {};

const ALL_STATES = Object.keys(PLAIN_STATE_LABELS) as AgentState[];
const PLAIN = ['Working', 'Asleep', 'Paused', 'Out of budget', 'Needs attention', 'Setting up', 'Retiring'];

/** What must never reach a screen. Each entry names what it catches, so a failure says why. */
const BANNED: ReadonlyArray<[string, RegExp]> = [
  ['section sign', /§/],
  ['rule id', /\b(?:E|K|SK|M|AS)\d{1,2}\b/],
  ['gap id', /\bGAP-\d/],
  ['task id', /\bTSK-\d/],
  ['issue number', /\(#\d+\)|#\d{3,}\b/],
  ['persona name', /Office of the|\bRegistrar\b|\bKeymaster\b|Executive Office|\bAccountant\b|\bBouncer\b|\bLocksmith\b|Property Manager|\bInspector\b|\bAuditor\b|\bBYOM\b/],
  ['raw agent state', new RegExp(`\\b(?:${ALL_STATES.join('|')})\\b`)],
  // "Cloud FinOps" is Chuck Finley's job label (Dale, 2026-12-23); the old menu name "FinOps & Pricing" stays banned.
  ['old menu name', /Fleet Command|Agent Workbench|Immutable Ledger|(?<!Cloud )FinOps|Systems & Egress|Cartridge Studio|Skill Catalog|Credentials & Vault|People & Access|Identities & Access|Models & Providers|Triage & |Your API Keys|Sign-in providers|\bopen Profile\b/],
];

/** The words a person sees: text between tags plus the attributes a browser shows (tooltips, labels, placeholders). */
function visibleText(html: string): string {
  const attrs = [...html.matchAll(/\s(?:title|aria-label|placeholder|label|alt)="([^"]*)"/g)].map((m) => m[1]);
  const text = html.replace(/<(script|style)[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]+>/g, ' ');
  return [text, ...attrs].join(' \n ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;/g, "'");
}

function offences(where: string, html: string): string[] {
  const text = visibleText(html);
  return BANNED.flatMap(([what, re]) => {
    const m = text.match(re);
    return m ? [`${where}: ${what} "${m[0]}" in "…${text.slice(Math.max(0, (m.index ?? 0) - 40), (m.index ?? 0) + 40).replace(/\s+/g, ' ')}…"`] : [];
  });
}

const adminWhoami: Whoami = {
  actor: 'user:dale',
  roles: ['admin'],
  privileges: { fleet: ['grants.manage', 'ledger.read', 'subscriptions.own', 'subscriptions.read', 'subscriptions.manage'] },
};
const memberWhoami: Whoami = { actor: 'user:sam', roles: ['viewer'], privileges: { fleet: [] } };

function asRole(whoami: Whoami, node: React.ReactNode): string {
  const admin = whoami.roles?.includes('admin') ?? false;
  return renderToStaticMarkup(
    <AuthContext.Provider
      value={{
        user: { email: 'x@example.com', name: 'X', roles: whoami.roles ?? [], provider: 'oidc' } as never,
        activeRole: admin ? 'admin' : 'viewer',
        setActiveRole: noop,
        isLoading: false,
        hasRole: (r) => admin || r === 'viewer',
        whoami,
        actAs: null,
        setActAs: noop,
      }}
    >
      {node}
    </AuthContext.Provider>,
  );
}

const sidebar = (whoami: Whoami) => asRole(whoami, <Sidebar currentScreen="fleet" onSelectScreen={noop} pendingApprovalsCount={2} activeAgentsCount={1} outstandingCredentialsCount={1} />);

const agentIn = (state: AgentState, i: number): AgentRecord => ({ id: `agent-${i}`, name: `Agent ${i}`, version: '1.0.0', state, model: 'test-model' });
const fleetInEveryState: AgentRecord[] = ALL_STATES.map(agentIn);
const finley: AgentRecord = {
  id: 'finley',
  name: 'Chuck Finley',
  version: '1.0.0',
  state: 'SLEEPING',
  model: 'test-model',
  houseStaff: true,
  houseStaffPrivileges: ['spend.read'],
};
const ada = agentIn('SLEEPING', 0);

/** Every screen rendered on its own, as App mounts it. Workbench and Saved logins get their heading from App. */
const screens: Record<ScreenId, () => string> = {
  'get-started': () => renderToStaticMarkup(<GetStartedPanel rows={getStartedRows({})} onAct={noop} />),
  security: () => asRole(adminWhoami, <SecurityScreen isAdmin readsLedger onSelectTab={noop} />),
  guide: () => renderToStaticMarkup(<SetupGuide agents={fleetInEveryState.map((a) => ({ id: a.id, state: a.state }))} />),
  readiness: () => renderToStaticMarkup(<ReadinessView />),
  fleet: () => renderToStaticMarkup(<FleetView agents={[...fleetInEveryState, finley]} onSelectAgent={noop} onRefresh={noop} />),
  workbench: () => renderToStaticMarkup(<AgentWorkbench agent={ada} agents={[...fleetInEveryState, finley]} onSelectAgent={noop} onRefresh={noop} />),
  credentials: () => renderToStaticMarkup(<CredentialsView agents={[ada]} agentId={ada.id} onSelectAgent={noop} onChanged={noop} />),
  identities: () => asRole(adminWhoami, <IdentitiesView initialLinks={[]} />),
  skills: () => renderToStaticMarkup(<SkillsView />),
  systems: () => renderToStaticMarkup(<SystemsView />),
  models: () => renderToStaticMarkup(<ExecutiveOfficeView />),
  subscriptions: () => asRole(adminWhoami, <SubscriptionsView />),
  approvals: () => renderToStaticMarkup(<ApprovalsView approvals={[]} onRefresh={noop} />),
  finops: () => renderToStaticMarkup(<FinOpsView agents={[...fleetInEveryState, finley]} onRefresh={noop} />),
  ledger: () => renderToStaticMarkup(<LedgerView />),
  triage: () => renderToStaticMarkup(<TriageView />),
  studio: () => renderToStaticMarkup(<StudioView onRefresh={noop} />),
  people: () => asRole(adminWhoami, <PeopleScreen isAdmin onSelectTab={noop} />),
  profile: () => renderToStaticMarkup(<ProfileView />),
  keys: () => renderToStaticMarkup(<KeysView />),
  'sign-in': () => renderToStaticMarkup(<SignInProvidersView />),
  channels: () => renderToStaticMarkup(<ChannelsView />),
  'legacy-credentials': () => renderToStaticMarkup(<LegacyCredentialsView />),
};

const headings = (html: string): string[] =>
  [...html.matchAll(/<h([12])\b[^>]*>([\s\S]*?)<\/h\1>/g)].map((m) => visibleText(m[2]).replace(/\s+/g, ' ').trim());

describe('d4: the menu is organised by task', () => {
  it('every screen has a section from the task list, and its page title equals its menu label', () => {
    for (const [id, n] of Object.entries(SCREEN_NAMES)) {
      assert.ok((SCREEN_SECTIONS as readonly string[]).includes(n.section), `${id}: ${n.section}`);
      assert.equal(n.title, n.label, id);
    }
    assert.deepEqual([...SCREEN_SECTIONS], ['Get started', 'Agents', 'Tools and connections', 'People and access', 'Costs', 'Approvals and problems', 'Activity log']);
  });

  it('the sidebar shows only the task sections, in order, and every item label comes from the names map', () => {
    for (const whoami of [adminWhoami, memberWhoami]) {
      const html = sidebar(whoami);
      const buttons = [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((m) => m[1]);
      const labels = buttons.map((b) => b.match(/<span>([^<]+)<\/span>/)?.[1]).filter((l): l is string => Boolean(l));
      const known = new Set(Object.values(SCREEN_NAMES).map((n) => n.label));
      assert.ok(labels.length >= 10, `${whoami.actor}: found ${labels.length} items`);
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
        assert.match(app, /\(currentScreen === 'workbench' \|\| currentScreen === 'credentials'\) && \(\s*<h1[^>]*>\{screenTitle\(currentScreen\)\}<\/h1>/, `${id}: App renders its heading`);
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

describe('d5: no internal codes on screen', () => {
  it('every agent state has one of the seven plain labels', () => {
    for (const s of ALL_STATES) assert.ok(PLAIN.includes(plainState(s)), s);
    assert.equal(plainState('SLEEPING', 'out_of_budget'), 'Out of budget');
    assert.equal(plainState('SOMETHING_NEW'), 'Needs attention');
  });

  it('the scanner catches each banned pattern', () => {
    for (const bad of ['(§6.9 M5)', 'E9 Hold', 'SK2', 'GAP-070', 'TSK-067', 'not built (#974)', 'Office of the Keymaster', 'the Bouncer', 'RUNNING', 'PENDING_DEPLOY', 'Personal BYOM']) {
      assert.notDeepEqual(offences('fixture', `<p>${bad}</p>`), [], bad);
    }
    assert.deepEqual(offences('fixture', '<p title="Working">Asleep · Agents · S3 · 12 KB</p>'), []);
  });

  it('no screen shows a code, a persona name or a raw state, with agents in every state', () => {
    const found: string[] = [];
    for (const [id, render] of Object.entries(screens)) found.push(...offences(id, render()));
    for (const a of [...fleetInEveryState, finley]) {
      for (const tab of [undefined, 'terminal', 'status', 'models', 'skills', 'policy', 'owners', 'retire'] as const) {
        const html = renderToStaticMarkup(
          <AgentWorkbench agent={a} agents={[a]} onSelectAgent={noop} onRefresh={noop} {...(tab ? { initialTab: tab, initialCause: 'no_agent_running' as const } : {})} />,
        );
        found.push(...offences(`workbench ${a.state} ${tab ?? 'default'}`, html));
      }
      found.push(...offences(`fleet ${a.state}`, renderToStaticMarkup(<FleetView agents={[a]} onSelectAgent={noop} onRefresh={noop} />)));
    }
    assert.deepEqual(found, []);
  });

  it('empty states, no-access cards and error sentences use the same plain words', () => {
    const found: string[] = [];
    // Every no-access card and empty state the screens mount, with the words their call sites pass.
    const sites: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx$/.test(e.name) && !/\.test\./.test(e.name)) sites.push(p);
      }
    };
    walk(join(SRC, 'views'));
    sites.push(join(SRC, 'App.tsx'));
    let mounts = 0;
    for (const f of sites) {
      for (const m of readFileSync(f, 'utf8').matchAll(/<(?:NoPageAccess|NoAccess|EmptyState)\b[\s\S]*?\/>/g)) {
        mounts += 1;
        const words = [...m[0].matchAll(/(?:role|what|title|body|label)=(?:"([^"]*)"|\{`([^`]*)`\}|\{'([^']*)'\})/g)].map((w) => w[1] ?? w[2] ?? w[3]).join(' ');
        found.push(...offences(`${relative(SRC, f)} ${m[0].slice(0, 40)}`, `<p>${words}</p>`));
      }
    }
    assert.ok(mounts >= 10, `found ${mounts} empty-state and no-access mounts`);
    for (const role of ['admin', 'agent owner', 'viewer']) found.push(...offences(`no access ${role}`, renderToStaticMarkup(<NoAccess role={role} />)));
    found.push(...offences('empty state', renderToStaticMarkup(<EmptyState title="No agents yet" action={{ label: 'Add an agent', onClick: noop }} />)));
    // Error sentences and next steps (the raw code stays under Details on purpose).
    const api = (status: number, message: string) => Object.assign(new Error(message), { status, body: { error: message } });
    for (const err of [api(403, 'forbidden'), api(404, 'not_found'), api(409, 'conflict'), api(402, 'budget_exhausted'), api(500, 'HTTP 500 Internal Server Error'), new TypeError('Failed to fetch'), failed('wake Agent 1', api(503, 'unavailable'))]) {
      const f = friendlyError(err);
      found.push(...offences(`friendlyError ${String((err as { message?: string }).message)}`, `<p>${f.sentence} ${f.nextStep ?? ''}</p>`));
      const banner = renderToStaticMarkup(<ErrorBanner error={err} />).replace(/<details[\s\S]*?<\/details>/g, '');
      found.push(...offences(`error banner ${String((err as { message?: string }).message)}`, banner));
    }
    assert.deepEqual(found, []);
  });

  it('house-staff agents show their job beside their name', () => {
    assert.equal(agentDisplayName(finley), 'Chuck Finley, Cloud FinOps');
    assert.match(renderToStaticMarkup(<FleetView agents={[finley]} onSelectAgent={noop} onRefresh={noop} />), /Chuck Finley, Cloud FinOps/);
    assert.match(renderToStaticMarkup(<HouseStaffPanel agent={finley} />), /Chuck Finley, Cloud FinOps/);
    assert.match(renderToStaticMarkup(<AgentWorkbench agent={finley} agents={[finley]} onSelectAgent={noop} onRefresh={noop} />), /Chuck Finley, Cloud FinOps/);
  });

  it('no screen source writes a section sign, a GAP/TSK/#nnn reference or a persona name outside comments', () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\./.test(e.name)) files.push(p);
      }
    };
    for (const d of ['views', 'components', 'copy']) walk(join(SRC, d));
    walk(join(SRC, 'auth'));
    files.push(join(SRC, 'App.tsx'));
    const SOURCE_BANNED = BANNED.filter(([what]) => what !== 'raw agent state' && what !== 'rule id' && what !== 'old menu name');
    const hits: string[] = [];
    for (const f of files) {
      const code = readFileSync(f, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, (c) => '\n'.repeat(c.split('\n').length - 1))
        .replace(/(^|\s)\/\/.*$/gm, '$1');
      code.split('\n').forEach((line, i) => {
        // SVG path data and colour literals are not words.
        const words = line.replace(/\sd="[^"]*"/g, '').replace(/#[0-9a-fA-F]{3,8}\b/g, '').replace(/url\(#[^)]*\)/g, '');
        for (const [what, re] of SOURCE_BANNED) if (re.test(words)) hits.push(`${relative(SRC, f)}:${i + 1}: ${what}`);
      });
    }
    assert.deepEqual(hits, []);
  });
});
