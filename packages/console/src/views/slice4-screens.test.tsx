// Slice 4 (TSK-528, GAP-433): fewer, clearer screens, as Dale approved them in the screen map (demo d9, 2026-12-23).
//  d10 Get started: one admin-only page, a button on every row, no API paths or issue numbers, "All set" when done.
//  d11 the greeting fits the person: member tour, admin setup help only while unfinished, the Tour button hint.
//  d12 the agent page opens on Chat; Status shows reported values; Retire is worded by consequence.
//  d13 People and Security tabs; old links redirect.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentRecord } from '../api/types.js';
import type { ReadinessRead } from '../api/client.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import type { Whoami } from '../auth/access-gate.js';
import { decideSummary } from '../auth/decide-model.js';
import { Sidebar, type ScreenId } from '../components/Sidebar.js';
import { screenFromSearch } from '../console-location.js';
import { MENU_SCREENS, SCREEN_NAMES, SCREEN_SECTIONS } from '../copy/screen-names.js';
import { resolveScreen, SCREEN_ALIASES, searchFor } from '../copy/screen-routes.js';
import { agentDisplayName } from '../copy/plain-state.js';
import { AgentWorkbench, WORKBENCH_TABS, retireConsequence, statusRows } from './AgentWorkbench.js';
import { GetStartedPanel } from './GetStartedView.js';
import { ALL_SET, factoryChecks, getStartedProgress, getStartedRows } from './get-started-model.js';
import { ManagerGreeting } from './ManagerGreeting.js';
import { PeopleScreen, peopleTabsFor } from './PeopleScreen.js';
import { SecurityScreen, defaultSecurityTab, securityTabsFor } from './SecurityScreen.js';
import { signOutEverywhere } from './PeopleView.js';
import { ADMIN_READY_OFFER, MEMBER_CAN_DO, REOPEN_HINT, SETUP_TOUR, greetingPlan, tourStops } from './tour-model.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');
const noop = () => {};

const adminWhoami = { actor: 'user:ada', principal: 'user:ada', roles: ['admin'], privileges: { fleet: ['grants.manage', 'ledger.read', 'subscriptions.own', 'subscriptions.read', 'subscriptions.manage'], agents: {} } } as unknown as Whoami;
const operatorWhoami = { actor: 'user:pat', principal: 'user:pat', roles: ['operator'], privileges: { fleet: ['agents.wake'], agents: {} } } as unknown as Whoami;

function asRole(whoami: Whoami, node: React.ReactNode): string {
  const roles = (whoami as { roles?: string[] }).roles ?? [];
  return renderToStaticMarkup(
    <AuthContext.Provider
      value={{
        user: { roles } as never,
        activeRole: (roles[0] ?? 'viewer') as never,
        setActiveRole: noop,
        isLoading: false,
        hasRole: (r) => roles.includes('admin') || roles.includes(r),
        whoami,
        actAs: null,
        setActAs: noop,
      }}
    >
      {node}
    </AuthContext.Provider>,
  );
}

const menuLabels = (html: string): string[] =>
  [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((m) => m[1].match(/<span>([^<]+)<\/span>/)?.[1]).filter((l): l is string => Boolean(l));
const menuSections = (html: string): string[] => [...html.matchAll(/uppercase tracking-wider[^>]*>([^<]+)</g)].map((m) => m[1]);
const sidebar = (w: Whoami) => asRole(w, <Sidebar currentScreen="fleet" onSelectScreen={noop} pendingApprovalsCount={0} activeAgentsCount={0} />);

describe('decision 1: the menu has 7 sections and 17 items', () => {
  it('an admin sees the 17 items, in order, under the 7 sections', () => {
    const html = sidebar(adminWhoami);
    assert.equal(MENU_SCREENS.length, 17);
    assert.deepEqual(menuLabels(html), MENU_SCREENS.map((id) => SCREEN_NAMES[id].label));
    assert.deepEqual(menuSections(html), [...SCREEN_SECTIONS]);
    assert.deepEqual(
      menuLabels(html),
      ['Get started', 'Agents', 'Talk to an agent', 'Add an agent from code', 'AI models', 'AI subscriptions', 'Connected services', 'Skills', 'Saved logins', 'Chat apps', 'People', 'Security', 'Your profile', 'Costs and budgets', 'Approvals', 'Problems', 'Activity log'],
    );
  });

  it('the merged screens and the old setup pages have no menu item of their own', () => {
    const labels = menuLabels(sidebar(adminWhoami));
    for (const gone of ['Setup checklist', 'Setup guide', 'Chat accounts', 'Sign-in methods', 'Your API keys', 'Old sign-in methods']) assert.ok(!labels.includes(gone), gone);
  });

  it('a member sees Security and Your profile, but not Get started, Add an agent, Chat apps or People', () => {
    const labels = menuLabels(sidebar(operatorWhoami));
    for (const shown of ['Agents', 'Talk to an agent', 'Security', 'Your profile', 'Approvals']) assert.ok(labels.includes(shown), shown);
    for (const hidden of ['Get started', 'Add an agent from code', 'Chat apps', 'People']) assert.ok(!labels.includes(hidden), hidden);
    // Your profile is its own item under People and access (decision 4).
    assert.equal(SCREEN_NAMES.profile.section, 'People and access');
  });

  it('an old id marks its new menu item as the current one', () => {
    const html = asRole(adminWhoami, <Sidebar currentScreen="keys" onSelectScreen={noop} pendingApprovalsCount={0} activeAgentsCount={0} />);
    assert.match(html, /border-purple-500\/30[^"]*"><div[^>]*><span[^>]*>[\s\S]*?<\/span><span>Security<\/span>/);
  });
});

describe('decision 2: old links and menu ids open the new place', () => {
  const cases: Array<[string, ScreenId, string | undefined]> = [
    ['?view=guide', 'get-started', undefined],
    ['?view=readiness', 'get-started', undefined],
    ['?view=identities', 'people', 'chat-accounts'],
    ['?view=keys', 'security', 'api-keys'],
    ['?view=legacy-credentials', 'security', 'old-sign-in'],
    ['?view=sign-in', 'security', 'sign-in'],
    ['?view=studio', 'studio', undefined],
    ['?view=systems', 'systems', undefined],
    ['?view=channels', 'channels', undefined],
    ['?view=profile', 'profile', undefined],
  ];
  for (const [search, screen, tab] of cases) {
    it(`${search} opens ${screen}${tab ? ` > ${tab}` : ''}`, () => {
      const r = screenFromSearch(search);
      assert.equal(r.screen, screen);
      assert.equal(r.tab, tab);
    });
  }

  it('the address is rewritten to the new form', () => {
    assert.equal(searchFor(resolveScreen('keys')), '?view=security&tab=api-keys');
    assert.equal(searchFor(resolveScreen('identities')), '?view=people&tab=chat-accounts');
    assert.equal(searchFor(resolveScreen('guide')), '?view=get-started');
    assert.equal(searchFor(resolveScreen('workbench'), 'ada'), '?view=workbench&agent=ada');
    assert.equal(searchFor(resolveScreen('fleet'), 'ada'), '?view=fleet', 'only agent screens carry the agent');
  });

  it('the control plane links keep working: approved logins, the sign-in admin, the 3D create button', () => {
    assert.deepEqual(screenFromSearch('?view=credentials&agent=donna'), { screen: 'credentials', agentId: 'donna' });
    assert.equal(screenFromSearch('?view=sign-in').screen, 'security');
    assert.equal(screenFromSearch('?view=studio').screen, 'studio');
  });

  it('every screen has a link under its new id, with a tab where it has tabs; unknown views and tabs fall back', () => {
    for (const id of MENU_SCREENS) assert.equal(screenFromSearch(`?view=${id}`).screen, id);
    assert.deepEqual(screenFromSearch('?view=security&tab=sessions'), { screen: 'security', tab: 'sessions', agentId: undefined });
    assert.deepEqual(screenFromSearch('?view=people&tab=roles'), { screen: 'people', tab: 'roles', agentId: undefined });
    assert.equal(screenFromSearch('?view=security&tab=nonsense').tab, undefined);
    assert.equal(screenFromSearch('?view=nonsense').screen, 'fleet');
    assert.equal(screenFromSearch('').screen, 'fleet');
    for (const [alias, to] of Object.entries(SCREEN_ALIASES)) assert.ok((MENU_SCREENS as readonly string[]).includes(to!.screen), alias);
  });
});

describe('decision 2: People and Security tabs', () => {
  it('People has People, Roles and Chat accounts; Chat accounts is an admin tab', () => {
    assert.deepEqual(peopleTabsFor(true).map((t) => t.label), ['People', 'Roles', 'Chat accounts']);
    assert.deepEqual(peopleTabsFor(false).map((t) => t.label), ['People', 'Roles']);
    const html = asRole(adminWhoami, <PeopleScreen isAdmin onSelectTab={noop} />);
    assert.match(html, /<h1[^>]*>People<\/h1>/);
    assert.match(html, /role="tab" aria-selected="true" data-tab="people"/);
    const notAdmin = asRole(operatorWhoami, <PeopleScreen tab="chat-accounts" isAdmin={false} onSelectTab={noop} />);
    assert.match(notAdmin, /You don&#x27;t have access to this page\./);
  });

  it('Security has Sign-in methods, Sessions, API keys and Old sign-in methods, each for whoever could open it before', () => {
    assert.deepEqual(securityTabsFor(true, true).map((t) => t.label), ['Sign-in methods', 'Sessions', 'API keys', 'Old sign-in methods']);
    assert.deepEqual(securityTabsFor(false, false).map((t) => t.label), ['Sessions', 'API keys']);
    assert.deepEqual(securityTabsFor(false, true).map((t) => t.label), ['Sessions', 'API keys', 'Old sign-in methods']);
    assert.equal(defaultSecurityTab(true, true), 'sign-in');
    assert.equal(defaultSecurityTab(false, false), 'sessions');
    const member = asRole(operatorWhoami, <SecurityScreen isAdmin={false} readsLedger={false} onSelectTab={noop} />);
    assert.match(member, /<h1[^>]*>Security<\/h1>/);
    assert.match(member, /data-active-tab="sessions"/);
    assert.match(member, /Where you are signed in/);
  });

  it('sessions are listed in one place: Security > Sessions; the People list links to it per person', () => {
    const admin = asRole(adminWhoami, <SecurityScreen tab="sessions" isAdmin readsLedger sessionsOwner="user:pat" onSelectTab={noop} onClearOwner={noop} />);
    assert.match(admin, /Showing where user:pat is signed in\./);
    assert.match(admin, /Where user:pat is signed in/);
    // A non-admin never sees someone else's sessions, even with an owner passed.
    const member = asRole(operatorWhoami, <SecurityScreen tab="sessions" isAdmin={false} readsLedger={false} sessionsOwner="user:pat" onSelectTab={noop} />);
    assert.doesNotMatch(member, /user:pat/);
    const keysOnly = asRole(adminWhoami, <SecurityScreen tab="api-keys" isAdmin readsLedger onSelectTab={noop} />);
    assert.doesNotMatch(keysOnly, /Where you are signed in/);
    assert.match(keysOnly, /Connected apps/);
    const people = readFileSync(join(SRC, 'views/PeopleView.tsx'), 'utf8');
    assert.doesNotMatch(people, /listAccountSessions\(owner\)\.then|function PersonSessions/, 'People no longer has its own session list');
    assert.match(people, /See sessions/);
    assert.match(people, /Sign out everywhere/);
  });

  it('Sign out everywhere ends every session and stay-signed-in token of that person', async () => {
    const calls: string[] = [];
    const api = {
      listAccountSessions: async (o?: string) => ({ lifetimes: {} as never, sessions: [{ sid: 's1' }, { sid: 's2' }] as never }),
      listRefreshFamilies: async (o?: string) => ({ lifetimes: {} as never, refreshFamilies: [{ familyId: 'f1' }] as never }),
      revokeAccountSession: async (sid: string, o?: string) => (calls.push(`session ${sid} ${o}`), { ok: true, revoked: sid }),
      revokeRefreshFamily: async (id: string, o?: string) => (calls.push(`family ${id} ${o}`), { ok: true, revoked: id }),
    };
    assert.equal(await signOutEverywhere('user:pat', api), 3);
    assert.deepEqual(calls, ['session s1 user:pat', 'session s2 user:pat', 'family f1 user:pat']);
  });
});

describe('decision 3 / d10: one Get started page', () => {
  const readiness: ReadinessRead = {
    ready: false,
    rows: [
      { id: 'sign_in_provider', label: 'Sign-in provider configured and tested', status: 'red', detail: 'x', fix: 'Add a sign-in provider and complete its test sign-in (POST /api/v1/setup/idp/test).' },
      { id: 'default_model', label: 'Default model set', status: 'red', detail: 'x', fix: 'Admit a model.' },
      { id: 'ledger_store', label: 'Ledger store reachable', status: 'green', detail: 'ready', fix: '' },
    ],
    unmet: [],
    notDelivered: [{ id: 'backups', label: 'Backups', status: 'not delivered', waitsFor: '#861' }],
  };

  it('every row, done or not, has a button; every unfinished row points to where it is fixed', () => {
    for (const done of [{}, { models: true, 'manager-model': true }, { models: true, 'manager-model': true, 'agent-builder': true, channels: true, 'link-ids': true, 'hand-off': true }]) {
      const rows = getStartedRows(done, [{ id: 'agent-builder', state: 'SLEEPING' }]);
      for (const r of rows) assert.ok(r.action.label && r.action.target, r.id);
      const html = renderToStaticMarkup(<GetStartedPanel rows={rows} readiness={readiness} onAct={noop} />);
      const lis = [...html.matchAll(/<li[^>]*data-row="([^"]+)"[\s\S]*?<\/li>/g)];
      assert.equal(lis.length, rows.length);
      for (const li of lis) assert.match(li[0], /data-row-action=/, `${li[1]} has a button`);
    }
    const fresh = getStartedRows({});
    assert.deepEqual(fresh.map((r) => r.title), [
      'Connect an AI model',
      'Turn on the Factory Manager',
      'Turn on the Agent Builder',
      'Turn on Chuck Finley, Cloud FinOps',
      'Connect Slack, Discord or Buzz',
      "Link people's chat accounts",
      'Build your first agent with the Agent Builder',
    ]);
    assert.deepEqual(fresh.find((r) => r.id === 'channels')!.action.target, { kind: 'screen', screen: 'channels' });
    assert.deepEqual(fresh.find((r) => r.id === 'link-ids')!.action.target, { kind: 'screen', screen: 'people', tab: 'chat-accounts' });
    assert.deepEqual(fresh.find((r) => r.id === 'manager-model')!.action.target, { kind: 'step', step: 'manager-model' });
  });

  it('shows no API path, issue number or office name, even when the factory check text has them', () => {
    const html = renderToStaticMarkup(<GetStartedPanel rows={getStartedRows({})} readiness={readiness} onAct={noop} />);
    assert.doesNotMatch(html, /\/api\/|POST |GET |#\d+|Keymaster|Registrar|Executive Office/);
    assert.match(html, /A sign-in method is set up/);
    assert.match(html, /data-check-action="sign_in_provider"/);
    assert.match(html, /Backups: the factory does not check this yet\./);
    // Readiness rows that are already steps are not listed twice.
    assert.doesNotMatch(html, /Default model set/);
    assert.deepEqual(factoryChecks(readiness).checks.map((c) => c.id), ['sign_in_provider', 'ledger_store']);
  });

  it('says "All set. Your factory is ready." once every required step passes', () => {
    const all = { models: true, 'manager-model': true, 'agent-builder': true, 'hand-off': true };
    assert.equal(getStartedProgress(getStartedRows(all)).text, ALL_SET);
    assert.equal(ALL_SET, 'All set. Your factory is ready.');
    const html = renderToStaticMarkup(<GetStartedPanel rows={getStartedRows(all)} onAct={noop} onReopenTour={noop} />);
    assert.match(html, /All set\. Your factory is ready\./);
    assert.match(html, /Show the tour again/);
    assert.equal(getStartedProgress(getStartedRows({ models: true })).text, '1 of 4 required steps done');
  });

  it('is admin-only: not in a member menu, and App shows a member the No access panel', () => {
    assert.ok(!menuLabels(sidebar(operatorWhoami)).includes('Get started'));
    const app = readFileSync(join(SRC, 'App.tsx'), 'utf8');
    assert.match(app, /currentScreen === 'get-started' && !isAdmin && \(\s*<NoPageAccess role="admin"/);
    assert.match(app, /currentScreen === 'get-started' && isAdmin && \(\s*<GetStartedView/);
  });
});

describe('decision 5 / d12: the agent page', () => {
  const ada: AgentRecord = { id: 'ada', name: 'Ada', version: '1.0.0', state: 'SLEEPING', model: 'test-model', lastStateChange: '2026-12-23T10:42:00.000Z' };
  const draw = (agent: AgentRecord, extra: Partial<React.ComponentProps<typeof AgentWorkbench>> = {}) =>
    renderToStaticMarkup(<AgentWorkbench agent={agent} agents={[agent]} onSelectAgent={noop} onRefresh={noop} {...extra} />);

  it('opens on Chat, with or without unread messages', () => {
    for (const unreadCount of [0, 3]) {
      const html = draw(ada, { unreadCount });
      assert.match(html, /role="tab" aria-selected="true" data-tab="terminal"/, `unread ${unreadCount}`);
    }
  });

  it('has the tabs Chat, Status, Models, Skills, Rules, Owners, Retire, in that order', () => {
    assert.deepEqual(WORKBENCH_TABS.map((t) => t.label), ['Chat', 'Status', 'Models', 'Skills', 'Rules', 'Owners', 'Retire']);
    const labels = [...draw(ada).matchAll(/data-tab="[^"]+"[^>]*>[\s\S]*?<span>([^<]+)<\/span>/g)].map((m) => m[1]);
    assert.deepEqual(labels, ['Chat', 'Status', 'Models', 'Skills', 'Rules', 'Owners', 'Retire']);
    assert.doesNotMatch(draw(ada), /Runtime &amp; Health|Memory &amp; Persistence|Lifecycle|Policy</);
  });

  it('Status shows only values the factory reported', () => {
    assert.deepEqual(statusRows(ada).map((r) => r.label), ['State', 'Model']);
    assert.ok(!statusRows(ada).some((r) => /Memory|Goes to sleep|Stopped by|Retired|Spent/.test(r.label)));
    assert.ok(statusRows({ ...ada, currentSpendUsd: 1.94 }).some((r) => r.label === 'Spent (past 24h)' && r.value === '$1.94'));
    assert.match(statusRows(ada)[0].value, /^Asleep since /);
    const full = statusRows({ ...ada, sqliteSizeKb: 2355, warmDownSeconds: 120, pausedBy: 'watchdog' });
    assert.ok(full.some((r) => r.label === 'Memory' && r.value === '2.3 MB saved'));
    assert.ok(full.some((r) => r.label === 'Goes to sleep'));
    assert.ok(full.some((r) => r.label === 'Stopped by' && /kept failing/.test(r.value)));
    assert.doesNotMatch(draw(ada, { initialTab: 'status' }), /Not reported/);
  });

  it('Retire and Delete permanently say what happens, and promise no countdown the factory does not keep', () => {
    const live = draw(ada, { initialTab: 'retire' });
    assert.match(live, /Retire Ada/);
    assert.match(live, /It stops answering and its runs stop\./);
    assert.match(live, /bring it back/);
    assert.match(live, /Delete permanently<\/strong> removes its memory, saved logins and settings now/);
    assert.match(live, /This cannot be undone\./);
    assert.doesNotMatch(live, /Scream Test|Purge|7-day|7 days|Soft-Retire|Reinstate/);
    const retired = draw({ ...ada, state: 'RETIRED_PENDING_PURGE', retiredAt: '2026-12-20T09:00:00.000Z' }, { initialTab: 'retire' });
    assert.match(retired, /Bring Ada back/);
    assert.match(retireConsequence({ name: 'Ada', state: 'RETIRED_PENDING_PURGE' }), /Nothing is deleted until someone chooses Delete permanently\./);
  });
});

describe('d11: the greeting fits the person', () => {
  it('a member gets the member tour: what they can do, never the admin setup walk', () => {
    const plan = greetingPlan({ whoami: operatorWhoami, setupComplete: false });
    assert.equal(plan.kind, 'member');
    // GAP-438 (d4): the welcome says what the header's role line says.
    assert.equal(plan.offer, `${decideSummary(operatorWhoami)}. ${MEMBER_CAN_DO}`);
    assert.equal(plan.offer, `Operator: can run every agent and approve holds that name you. ${MEMBER_CAN_DO}`);
    assert.match(plan.offer, /Here is what you can do: talk to your agents, check approvals, link your accounts\./);
    assert.deepEqual(plan.walk.map((s) => s.screen), tourStops(operatorWhoami).map((s) => s.screen));
    assert.deepEqual(plan.walk.slice(0, 6).map((s) => s.title), ['Agents', 'Talk to an agent', 'Approvals', 'Skills', 'Your profile', 'Security']);
    assert.ok(!plan.walk.some((s) => s.screen === 'get-started' || s.screen === 'guide'));
    const html = renderToStaticMarkup(<ManagerGreeting whoami={operatorWhoami} reducedMotion />);
    assert.match(html, /data-greeting="member"/);
    assert.match(html, /Show me around/);
    assert.doesNotMatch(html, /setup|Finish/i);
  });

  it('an admin on an unfinished factory gets the unfinished Get started rows', () => {
    const plan = greetingPlan({ whoami: adminWhoami, setupComplete: false, done: { models: true, 'manager-model': true, 'hand-off': true } });
    assert.equal(plan.kind, 'admin-setup');
    assert.equal(plan.offer, 'One step is left before your factory is ready: turn on the Agent Builder.');
    assert.equal(plan.primary, 'Finish setup');
    assert.deepEqual(plan.walk.map((s) => s.id), ['agent-builder', 'finley', 'channels', 'link-ids']);
    assert.equal(plan.walk.find((s) => s.id === 'link-ids')!.screen, 'identities');
  });

  it('an admin on a finished factory gets no setup walk', () => {
    const plan = greetingPlan({ whoami: adminWhoami, setupComplete: true });
    assert.equal(plan.kind, 'admin-ready');
    assert.equal(plan.offer, ADMIN_READY_OFFER);
    assert.deepEqual(plan.walk.map((s) => s.screen), SETUP_TOUR.map((s) => s.screen));
    const html = renderToStaticMarkup(<ManagerGreeting whoami={adminWhoami} reducedMotion setupComplete />);
    assert.doesNotMatch(html, /just getting started|Walk me through setup|Finish setup/);
  });

  it('the reopen hint names the Tour button, in the greeting and at the end of the tours', () => {
    assert.equal(REOPEN_HINT, 'You can open this again from the Tour button at the top.');
    for (const w of [operatorWhoami, adminWhoami]) assert.match(renderToStaticMarkup(<ManagerGreeting whoami={w} reducedMotion />), /from the Tour button at the top/);
    for (const f of ['views/ManagerGreeting.tsx', 'views/FirstSignInTour.tsx']) {
      const src = readFileSync(join(SRC, f), 'utf8');
      assert.doesNotMatch(src, /from the user menu|from the Setup entry/, f);
    }
    // The docked setup tour is the admin's; a member's Tour button reopens the greeting.
    const app = readFileSync(join(SRC, 'App.tsx'), 'utf8');
    assert.match(app, /const showSetupTour = isAdmin && /);
    assert.match(app, /if \(isAdmin && managerAdmitted\) reopenSetupTour\(\);/);
  });
});

describe('decisions 6 and 7: names on screen', () => {
  it('house staff show name and job: "Chuck Finley, Cloud FinOps"', () => {
    assert.equal(agentDisplayName({ id: 'finley', name: 'Chuck Finley', houseStaff: true }), 'Chuck Finley, Cloud FinOps');
    assert.equal(agentDisplayName({ id: 'agent-builder', name: 'Agent Builder', houseStaff: true }), 'Agent Builder');
  });

  it('no console source says "cost assistant"', () => {
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : /\.(ts|tsx)$/.test(e.name) ? [join(dir, e.name)] : []));
    const self = fileURLToPath(import.meta.url);
    const hits = walk(SRC).filter((f) => f !== self && /cost assistant/i.test(readFileSync(f, 'utf8'))).map((f) => relative(SRC, f));
    assert.deepEqual(hits, []);
  });
});
