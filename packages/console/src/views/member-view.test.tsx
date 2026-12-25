// GAP-445 (d17 round 2 slice 3, demos d5 and d6): a member sees only theirs. Sam is a fleet viewer who owns Ada; Alex is
// an admin. "Your agents" counts what the person owns, factory helpers are listed apart, the owner label names the real
// owner, a member sees no admin controls, and the console asks the factory for nothing it would refuse him. The control
// plane still refuses every call he may not make: these tests prove the console no longer makes them.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import type { AgentRecord } from '../api/types.js';
import type { Whoami } from '../auth/access-gate.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import { agentGroup, agentTabsFor, ownerLabel, ownsAgent, personName } from '../auth/privileges.js';
import { Header } from '../components/Header.js';
import { FleetView, type FleetCategory } from './FleetView.js';
import { AgentWorkbench } from './AgentWorkbench.js';

const noop = () => {};

// --- the factory's own rules, read from the source so the test cannot drift from them ---

const repo = (rel: string) => readFileSync(fileURLToPath(new URL(`../../../${rel}`, import.meta.url)), 'utf8');
const bouncer = repo('bouncer/src/privileges.ts');
/** One role's privilege list in the bouncer, e.g. `viewer`, `admin`, `'content-owner'`. */
function rolePrivileges(key: string): string[] {
  const at = bouncer.indexOf(`  ${key}: [`);
  assert.ok(at >= 0, `the bouncer defines ${key}`);
  const body = bouncer.slice(at, bouncer.indexOf(']', at));
  return [...body.matchAll(/'([a-z][\w.-]*)'/g)].map((m) => m[1]);
}

type Route = { method: string; re: RegExp; privileges: string[] };
/** Every REST route and the privilege it requires (any one of a list), from the control plane's route registry. */
const routes: Route[] = repo('control-plane/src/route-registry.ts')
  .split(/\boperationId:/)
  .slice(1)
  .flatMap((chunk) => {
    const method = chunk.match(/\bmethod: "([A-Z]+)"/)?.[1];
    const pattern = chunk.match(/\bpattern: "([^"]+)"/)?.[1];
    if (!method || !pattern) return [];
    const p = chunk.match(/\bprivilege: (\[[^\]]*\]|"[^"]*")/)?.[1];
    const privileges = p ? [...p.matchAll(/"([^"]+)"/g)].map((m) => m[1]) : [];
    const re = new RegExp(`^${pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:[A-Za-z]+/g, '[^/]+')}$`);
    return [{ method, re, privileges }];
  });

/** The route a request hits; a literal pattern wins over one with a `:param`. */
function routeFor(method: string, path: string): Route | undefined {
  const hits = routes.filter((r) => r.method === method && r.re.test(path));
  return hits.sort((a, b) => (a.re.source.match(/\[\^\/\]\+/g)?.length ?? 0) - (b.re.source.match(/\[\^\/\]\+/g)?.length ?? 0))[0];
}

/** Whether whoami holds what the route needs: fleet-wide, or on the agent the path names. */
function allowed(w: Whoami, route: Route, path: string): boolean {
  if (!route.privileges.length) return true;
  const agentId = path.match(/^\/api\/v1\/(?:agents|registry\/agents)\/([^/]+)/)?.[1];
  const held = new Set([...(w.privileges?.fleet ?? []), ...(agentId ? (w.privileges?.agents?.[decodeURIComponent(agentId)] ?? []) : [])]);
  return route.privileges.some((p) => held.has(p));
}

// --- people and agents ---

/** Sam, as whoami answers for him: the bouncer's viewer privileges fleet-wide and the personal owner's on Ada. */
const sam: Whoami = {
  actor: 'user:sam@example.com',
  principal: 'user:sam@example.com',
  roles: ['viewer'],
  grants: [{ role: 'viewer', scope: { kind: 'fleet' } }, { role: 'content-owner', scope: { kind: 'agent', id: 'ada' } }],
  privileges: { fleet: rolePrivileges('viewer'), agents: { ada: rolePrivileges("'content-owner'") } },
};
/** Alex, an admin, who added Ada and made Sam her only owner. */
const alex: Whoami = {
  actor: 'user:alex@example.com',
  principal: 'user:alex@example.com',
  roles: ['admin'],
  grants: [{ role: 'admin', scope: { kind: 'fleet' } }],
  privileges: { fleet: rolePrivileges('admin') },
};

const manager: AgentRecord = { id: 'house-manager', name: 'Factory Manager', version: '1.0.0', state: 'SLEEPING', model: 'test-small', houseStaff: true, budgetExempt: true, createdFrom: 'configuration' } as AgentRecord;
const builder: AgentRecord = { id: 'agent-builder', name: 'Agent Builder', version: '1.0.0', state: 'SLEEPING', model: 'test-small', houseStaff: true, budgetExempt: true };
const ada: AgentRecord = { id: 'ada', name: 'Ada', version: '1.0.0', state: 'SLEEPING', model: 'test-small', kind: 'personal', activeOwnerPrincipalId: 'user:sam@example.com', createdFrom: 'configuration' } as AgentRecord;
const bob: AgentRecord = { id: 'bob', name: 'Bob', version: '1.0.0', state: 'SLEEPING', model: 'test-small', kind: 'personal', activeOwnerPrincipalId: 'user:ana.lopez@example.com' };
const frontDoor: AgentRecord = { id: 'gatekeeper-ingress', name: 'Front door', version: '1.0.0', state: 'RUNNING', model: '', isBuiltin: true, category: 'builtin' };
const echo: AgentRecord = { id: 'echo-agent', name: 'Echo Agent', version: '1.0.0', state: 'SLEEPING', model: 'test-small', fixture: true };
const fleet = [manager, builder, ada, bob, frontDoor, echo];

function as(w: Whoami, node: React.ReactNode) {
  const admin = w.roles?.includes('admin') ?? false;
  return (
    <AuthContext.Provider
      value={{
        user: { email: w.actor!.slice(5), name: personName(w.actor!), actor: w.actor, roles: (w.roles ?? []) as never, provider: 'API key' },
        activeRole: admin ? 'admin' : 'viewer',
        setActiveRole: noop,
        isLoading: false,
        hasRole: (r) => admin || r === 'viewer',
        whoami: w,
        actAs: null,
        setActAs: noop,
      }}
    >
      {node}
    </AuthContext.Provider>
  );
}
const render = (w: Whoami, node: React.ReactNode) => renderToStaticMarkup(as(w, node));
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ');
const tabCounts = (html: string): Record<string, number> =>
  Object.fromEntries([...html.matchAll(/data-fleet-tab-count="([A-Z]+)"[^>]*>(\d+)</g)].map((m) => [m[1], Number(m[2])]));
const rowIds = (html: string) => [...html.matchAll(/<td class="py-3 px-4" data-agent-state="([^"]+)"/g)].map((m) => m[1]);
const agentsView = (w: Whoami, initialCategory?: FleetCategory, extra: Partial<React.ComponentProps<typeof FleetView>> = {}) =>
  render(w, <FleetView agents={fleet} onSelectAgent={noop} onRefresh={noop} {...(initialCategory ? { initialCategory } : {})} {...extra} />);

describe('GAP-445 d5: Your agents means yours', () => {
  it("Sam's Your agents counts and lists Ada only; the helpers are listed apart under Factory helpers", () => {
    const html = agentsView(sam);
    const counts = tabCounts(html);
    assert.equal(counts.USER, 1);
    assert.deepEqual(rowIds(html), ['ada'], 'the page opens on Your agents and lists Ada alone');
    assert.match(text(html), /Agents 1 Your agents/, 'the count card agrees with the tab');
    assert.equal(counts.HELPERS, 2);
    assert.deepEqual(rowIds(agentsView(sam, 'HELPERS')), ['house-manager', 'agent-builder']);
  });

  it('a factory helper is never "Your agent": it reads Factory helper, on the list and on its page', () => {
    const all = agentsView(sam, 'ALL');
    assert.equal([...all.matchAll(/>Your agent</g)].length, 1, 'only Ada');
    assert.match(all, /data-owner-label="house-manager"[^>]*>Factory helper</);
    assert.match(all, /data-owner-label="agent-builder"[^>]*>Factory helper</);
    for (const w of [sam, alex]) {
      assert.equal(ownsAgent(w, manager), false);
      const page = render(w, <AgentWorkbench agent={manager} agents={fleet} onSelectAgent={noop} onRefresh={noop} />);
      assert.match(page, /data-owner-label="house-manager"[^>]*>Factory helper</);
      assert.doesNotMatch(page, />Your agent</);
    }
  });

  it('Alex opens Ada, now owned by Sam: the header reads "Owned by Sam", not "Your agent"', () => {
    const page = render(alex, <AgentWorkbench agent={ada} agents={fleet} onSelectAgent={noop} onRefresh={noop} />);
    assert.match(page, /data-owner-label="ada"[^>]*>Owned by Sam</);
    assert.doesNotMatch(page, />Your agent</);
    const mine = render(sam, <AgentWorkbench agent={ada} agents={fleet} onSelectAgent={noop} onRefresh={noop} />);
    assert.match(mine, /data-owner-label="ada"[^>]*>Your agent</);
    assert.equal(ownerLabel(alex, bob).text, 'Owned by Ana Lopez');
    assert.equal(ownerLabel(alex, { id: 'x', name: 'X' }).text, 'No owner yet');
    assert.equal(personName('user:sam@example.com'), 'Sam');
  });

  it('the tab counts add up to All, for a member and for an admin', () => {
    for (const w of [sam, alex]) {
      const counts = tabCounts(agentsView(w));
      const parts = Object.entries(counts).filter(([k]) => k !== 'ALL').reduce((n, [, c]) => n + c, 0);
      assert.equal(parts, counts.ALL, `${w.actor}: ${JSON.stringify(counts)}`);
    }
    // Alex owns none, so the page opens on All, and each agent sits in exactly one group.
    const admin = agentsView(alex);
    assert.deepEqual(tabCounts(admin), { USER: 0, HELPERS: 2, OTHERS: 2, BUILTIN: 1, ALL: 5 });
    assert.deepEqual(rowIds(admin).sort(), ['ada', 'agent-builder', 'bob', 'gatekeeper-ingress', 'house-manager']);
    assert.deepEqual(fleet.map((a) => agentGroup(sam, a)), ['helpers', 'helpers', 'mine', 'others', 'builtin', 'others']);
  });
});

describe('GAP-445 d6: no admin controls for a member', () => {
  it("the header's Activity log Check is for people who run the factory", () => {
    const header = (w: Whoami) => render(w, <Header onRefresh={noop} isRefreshing={false} agentNames={{ ada: 'Ada' }} heads={[]} environmentLabel={null} />);
    assert.doesNotMatch(header(sam), /Activity log|data-activity-log-check|>Check for changes</);
    assert.match(header(alex), /data-activity-log-check/);
    assert.match(header(alex), />Activity log</);
  });

  it('Agents shows Sam no System tab, test fixtures toggle, program or saved-login chips', () => {
    const html = agentsView(sam, 'ALL', { outstandingCredentials: { ada: 0, 'house-manager': 1 } });
    assert.doesNotMatch(html, /data-fleet-tab="BUILTIN"|>System</);
    assert.doesNotMatch(html, /Show test fixtures/);
    assert.doesNotMatch(html, /made in the console|All logins saved|login missing/);
    assert.doesNotMatch(html, /Echo Agent|Front door/, 'no fixture or built-in part is listed for him');
    assert.doesNotMatch(html, /Search fleet/);
    const admin = agentsView(alex, 'ALL', { outstandingCredentials: { ada: 0, 'house-manager': 1 } });
    for (const shown of [/data-fleet-tab="BUILTIN"/, /Show test fixtures \(1\)/, /made in the console/, /All logins saved/, /1 login missing/]) assert.match(admin, shown);
  });

  it("Ada's page shows her owner Chat, Status, Models and Owners, without Retire, Rules or Skills", () => {
    const tabs = (w: Whoami, agent: AgentRecord, initialTab?: 'retire') =>
      [...render(w, <AgentWorkbench agent={agent} agents={fleet} onSelectAgent={noop} onRefresh={noop} {...(initialTab ? { initialTab } : {})} />).matchAll(/role="tab"[^>]*data-tab="([a-z]+)"/g)].map((m) => m[1]);
    assert.deepEqual(tabs(sam, ada), ['terminal', 'status', 'models', 'owners']);
    assert.deepEqual(agentTabsFor(sam, 'ada'), ['terminal', 'status', 'models', 'owners']);
    // Models is hers only on the agent she owns.
    assert.ok(!agentTabsFor(sam, 'house-manager').includes('models'));
    assert.deepEqual(tabs(alex, ada), ['terminal', 'status', 'models', 'skills', 'policy', 'owners', 'retire']);
    // A link straight to Retire opens Chat for him instead.
    const page = render(sam, <AgentWorkbench agent={ada} agents={fleet} onSelectAgent={noop} onRefresh={noop} initialTab="retire" />);
    assert.doesNotMatch(page, /data-retire-tab/);
    assert.match(page, /data-chat-panel="ada"/);
  });
});

// --- the whole console, loaded as Sam and as Alex, with the factory's route rules answering ---

let dom: JSDOM | undefined;
function installDom(url: string) {
  dom?.window.close();
  dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url });
  for (const key of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'Node', 'Event', 'KeyboardEvent', 'MutationObserver', 'sessionStorage', 'localStorage'] as const) {
    try {
      (globalThis as Record<string, unknown>)[key] = dom!.window[key];
    } catch {
      Object.defineProperty(globalThis, key, { value: dom!.window[key], configurable: true });
    }
  }
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  Object.defineProperty(dom.window.document, 'visibilityState', { value: 'visible', configurable: true });
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
}

installDom('http://console.test/');
const { createRoot } = await import('react-dom/client');
const { App } = await import('../App.js');

type Seen = { method: string; path: string; status: number };

let root: Root | undefined;
let savedFetch: typeof fetch | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  if (savedFetch) globalThis.fetch = savedFetch;
  dom?.window.close();
});

/** Loads the console as `w` at `url` and answers like the factory: 403 for any route whose privilege `w` lacks. */
async function loadConsole(w: Whoami, url: string): Promise<{ seen: Seen[]; html: () => string }> {
  act(() => root?.unmount());
  if (savedFetch) globalThis.fetch = savedFetch;
  installDom(url);
  const seen: Seen[] = [];
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  savedFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const full = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (full === '/api/auth/me') return reply({ user: { email: w.actor!.slice(5), name: personName(w.actor!), actor: w.actor, roles: w.roles, provider: 'API key' }, whoami: w });
    if (!full.startsWith('/api/v1/')) return reply({});
    const path = full.split('?')[0];
    const route = routeFor(method, path);
    assert.ok(route, `the console called ${method} ${path}, which the factory has no route for`);
    const status = allowed(w, route, path) ? 200 : 403;
    seen.push({ method, path, status });
    if (status === 403) return reply({ error: 'forbidden' }, 403);
    if (path === '/api/v1/registry/agents') return reply([manager, builder, ada]);
    if (path === '/api/v1/approvals') return reply({ approvals: [] });
    if (path === '/api/v1/models') return reply({ models: [], default: null });
    if (/^\/api\/v1\/agents\/[^/]+\/models$/.test(path)) return reply({ agentId: path.split('/')[4], approvedModels: [], usesDefault: true, currentModel: null, primaryModel: null, defaultModel: null });
    if (path === '/api/v1/me/unread') return reply({ total: 0, byAgent: {} });
    if (path === '/api/v1/me/tour') return reply({ welcome: false, setup: false });
    if (path === '/api/v1/first-run/steps') return reply({ steps: {}, next: null, nextLabel: null });
    if (path === '/api/v1/keymaster/outstanding') return reply({ agents: [] });
    if (/\/replies$/.test(path)) return reply({ replies: [], cursor: 0 });
    return reply({});
  }) as typeof fetch;
  root = createRoot(document.getElementById('root')!);
  await act(async () => root!.render(<App />));
  const settle = Date.now();
  while (Date.now() - settle < 600) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
  }
  return { seen, html: () => document.getElementById('root')!.innerHTML };
}

describe('GAP-445 d6: the console makes no admin-only reads for a member', () => {
  it('Sam loads Agents and Ada\'s chat: every request is one the factory allows him, so nothing is refused', async () => {
    for (const url of ['http://console.test/', 'http://console.test/?view=workbench&agent=ada']) {
      const { seen, html } = await loadConsole(sam, url);
      assert.ok(seen.some((s) => s.path === '/api/v1/registry/agents'), 'the console loaded the agents');
      const refused = seen.filter((s) => s.status === 403).map((s) => `${s.method} ${s.path}`);
      assert.deepEqual([...new Set(refused)], [], `requests the factory refuses Sam at ${url}`);
      for (const adminRead of ['/api/v1/first-run/steps', '/api/v1/keymaster/outstanding', '/api/v1/ledger/verify', '/api/v1/readiness']) {
        assert.ok(!seen.some((s) => s.path === adminRead), `${adminRead} is not requested for Sam`);
      }
      // The setup tour does not open for a member, even on his first sign-in (welcome not seen yet).
      assert.doesNotMatch(html(), /Hello\. I&#x27;m the Factory Manager|Hello\. I'm the Factory Manager|Show me around/);
    }
  });

  it("Sam opens Ada's Models tab and can read and save her models: the factory refuses nothing", async () => {
    const { seen, html } = await loadConsole(sam, 'http://console.test/?view=workbench&agent=ada');
    const modelsTab = document.querySelector('[role="tab"][data-tab="models"]') as HTMLElement | null;
    assert.ok(modelsTab, 'Ada\'s owner sees the Models tab');
    await act(async () => modelsTab!.click());
    const settle = Date.now();
    while (Date.now() - settle < 400) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 25));
      });
    }
    assert.ok(seen.some((s) => s.method === 'GET' && s.path === '/api/v1/agents/ada/models'), 'the tab read her models');
    assert.deepEqual([...new Set(seen.filter((s) => s.status === 403).map((s) => `${s.method} ${s.path}`))], []);
    assert.ok(allowed(sam, routeFor('PUT', '/api/v1/agents/ada/models')!, '/api/v1/agents/ada/models'), 'saving her models is allowed');
    assert.ok(!allowed(sam, routeFor('PUT', '/api/v1/agents/house-manager/models')!, '/api/v1/agents/house-manager/models'), 'not on an agent she does not own');
    assert.match(html(), /data-tab="models"/);
  });

  it('Alex, an admin, still reads the first-run steps and the missing logins (so the check above can see them)', async () => {
    const { seen } = await loadConsole(alex, 'http://console.test/');
    assert.ok(seen.some((s) => s.path === '/api/v1/first-run/steps'));
    assert.ok(seen.some((s) => s.path === '/api/v1/keymaster/outstanding'));
    assert.deepEqual(seen.filter((s) => s.status === 403), []);
  });
});
