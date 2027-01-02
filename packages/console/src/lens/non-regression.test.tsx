// #625: Overworld must not regress Console, Garrison 3D, or the shared Lens session.
// The private Garrison repo check that cannot run here is docs/overworld-non-regression.md.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { createIdentityLoader } from '../auth/CloudflareAuth.js';
import { Header } from '../components/Header.js';
import { Sidebar, type ScreenId } from '../components/Sidebar.js';
import { FACTORY_HEADS } from '../components/head-switcher.js';
import type { AgentRecord } from '../api/types.js';
import { FleetView } from '../views/FleetView.js';
import { AgentWorkbench } from '../views/AgentWorkbench.js';
import { ApprovalsView } from '../views/ApprovalsView.js';
import { FinOpsView } from '../views/FinOpsView.js';
import { LedgerView } from '../views/LedgerView.js';
import { TriageView } from '../views/TriageView.js';
import { StudioView } from '../views/StudioView.js';
import { CredentialsView } from '../views/CredentialsView.js';
import { SkillsView } from '../views/SkillsView.js';
import { SystemsView } from '../views/SystemsView.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import { IdentitiesView } from '../views/IdentitiesView.js';
import { ExecutiveOfficeView } from '../views/ExecutiveOfficeView.js';
import { SubscriptionsView } from '../views/SubscriptionsView.js';
import { ProfileView } from '../views/ProfileView.js';
import { PeopleView } from '../views/PeopleView.js';
import { KeysView } from '../views/KeysView.js';
import { SignInProvidersView } from '../views/SignInProvidersView.js';
import { LegacyCredentialsView } from '../views/LegacyCredentialsView.js';
import { ChannelsView } from '../views/ChannelsView.js';
import { GetStartedPanel } from '../views/GetStartedView.js';
import { getStartedRows } from '../views/get-started-model.js';
import { SecurityScreen } from '../views/SecurityScreen.js';
import { SetupGuide } from '../views/SetupGuide.js';
import { OverworldLens } from './OverworldLens.js';
import { lensHeadHref } from './return-to.js';
import { createConsoleServer } from '../../server.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../../..');
const noop = () => {};
const agent: AgentRecord = { id: 'ada', name: 'Ada', version: '1.0.0', state: 'SLEEPING', model: 'test-model' };

const consoleViews: Record<ScreenId, { component: string; marker: string; html: string }> = {
  guide: { component: 'SetupGuide', marker: 'Add models', html: renderToStaticMarkup(<SetupGuide />) },
  // Slice 4 (TSK-528): the setup checklist is part of Get started now.
  readiness: { component: 'GetStartedView', marker: 'Get started', html: renderToStaticMarkup(<GetStartedPanel rows={getStartedRows({})} onAct={noop} />) },
  'get-started': { component: 'GetStartedView', marker: 'Get started', html: renderToStaticMarkup(<GetStartedPanel rows={getStartedRows({})} onAct={noop} />) },
  security: { component: 'SecurityScreen', marker: 'Security', html: renderToStaticMarkup(<SecurityScreen isAdmin={false} readsLedger={false} onSelectTab={noop} />) },
  fleet: { component: 'FleetView', marker: 'Agents', html: renderToStaticMarkup(<FleetView agents={[agent]} onSelectAgent={noop} onRefresh={noop} />) },
  workbench: { component: 'AgentWorkbench', marker: 'Ada', html: renderToStaticMarkup(<AgentWorkbench agent={agent} agents={[agent]} onSelectAgent={noop} onRefresh={noop} />) },
  credentials: { component: 'CredentialsView', marker: 'Ada declares', html: renderToStaticMarkup(<CredentialsView agents={[agent]} agentId="ada" onSelectAgent={noop} onChanged={noop} />) },
  identities: { component: 'IdentitiesView', marker: 'Chat accounts', html: renderToStaticMarkup(<AuthContext.Provider value={{ user: { roles: ['admin'] } as never, activeRole: 'admin', setActiveRole: noop, isLoading: false, hasRole: () => true, actAs: null, setActAs: noop }}><IdentitiesView initialLinks={[]} /></AuthContext.Provider>) },
  skills: { component: 'SkillsView', marker: 'Skills', html: renderToStaticMarkup(<SkillsView />) },
  systems: { component: 'SystemsView', marker: 'Connected services', html: renderToStaticMarkup(<SystemsView />) },
  models: { component: 'ExecutiveOfficeView', marker: 'AI models', html: renderToStaticMarkup(<ExecutiveOfficeView />) },
  subscriptions: { component: 'SubscriptionsView', marker: 'AI subscriptions', html: renderToStaticMarkup(<SubscriptionsView />) },
  approvals: { component: 'ApprovalsView', marker: 'Approvals', html: renderToStaticMarkup(<ApprovalsView approvals={[]} onRefresh={noop} />) },
  finops: { component: 'FinOpsView', marker: 'Costs and budgets', html: renderToStaticMarkup(<FinOpsView agents={[agent]} onRefresh={noop} />) },
  ledger: { component: 'LedgerView', marker: 'Activity log', html: renderToStaticMarkup(<LedgerView />) },
  triage: { component: 'TriageView', marker: 'Problems', html: renderToStaticMarkup(<TriageView />) },
  studio: { component: 'StudioView', marker: 'Agents from a code repository', html: renderToStaticMarkup(<StudioView onRefresh={noop} />) },
  people: { component: 'PeopleView', marker: 'People', html: renderToStaticMarkup(<PeopleView />) },
  profile: { component: 'ProfileView', marker: 'Linked channels', html: renderToStaticMarkup(<ProfileView />) },
  keys: { component: 'KeysView', marker: 'Your API keys', html: renderToStaticMarkup(<KeysView />) },
  'sign-in': { component: 'SignInProvidersView', marker: 'Sign-in methods', html: renderToStaticMarkup(<SignInProvidersView />) },
  channels: { component: 'ChannelsView', marker: 'Chat apps', html: renderToStaticMarkup(<ChannelsView />) },
  'legacy-credentials': { component: 'LegacyCredentialsView', marker: 'Old sign-in methods', html: renderToStaticMarkup(<LegacyCredentialsView />) },
};

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

describe('#625 Console views, Garrison 3D head, and shared Lens session', () => {
  it('still renders every Console view, including the fleet row for this session', () => {
    // Slice 4: a view inside a merged screen (People, Security, Get started) is mounted through that screen.
    const app = ['../App.tsx', '../views/GetStartedView.tsx', '../views/PeopleScreen.tsx', '../views/SecurityScreen.tsx'].map((f) => fs.readFileSync(path.join(here, f), 'utf8')).join('\n');
    const sidebar = renderToStaticMarkup(
      <Sidebar currentScreen="fleet" onSelectScreen={noop} pendingApprovalsCount={1} activeAgentsCount={1} />,
    );
    // GAP-438: a signed-out sidebar lists only everyone's screens; the Activity log is for people who run the factory.
    for (const label of ['Agents', 'Talk to an agent', 'Approvals', 'Costs and budgets']) {
      assert.match(sidebar, new RegExp(label));
    }
    for (const [id, view] of Object.entries(consoleViews)) {
      assert.match(view.html, new RegExp(view.marker), `${id} missing ${view.marker}`);
      assert.match(app, new RegExp(`<${view.component}[\\s>]`), `${id} is still mounted in App`);
    }
    assert.match(consoleViews.fleet.html, /Ada/);
    for (const id of ['fleet', 'workbench', 'finops', 'identities'] as const) {
      assert.doesNotMatch(consoleViews[id].html, /submind/i, `${id} must not say submind`);
    }
    assert.match(app, /isOverworldPath\(\) \? <OverworldLens \/> : <Gate \/>/);
  });

  it('keeps Garrison (3D) as the only 3D head and leaves Overworld on /lens/overworld', () => {
    const threeD = FACTORY_HEADS.filter((head) => head.label.includes('3D'));
    assert.deepEqual(threeD.map((head) => ({ id: head.id, href: head.href })), [{ id: 'garrison', href: '/garrison/' }]);
    assert.equal(FACTORY_HEADS.find((head) => head.id === 'overworld')?.href, '/lens/overworld');
    const html = renderToStaticMarkup(<Header onRefresh={noop} isRefreshing={false} activeHead="overworld" heads={FACTORY_HEADS} />);
    assert.match(html, /<a href="\/garrison\/"[^>]*>[\s\S]*Garrison \(3D\)[\s\S]*<\/a>/);
    assert.match(html, /href="\/lens\/overworld" aria-current="page"/);
    assert.doesNotMatch(html, /href="\/login"/);
    const lens = renderToStaticMarkup(<OverworldLens />);
    assert.match(lens, /aria-label="Overworld"/);
    // The lens header lists installed heads from /console-config.json; a static render shows the console only.
    assert.match(lens, /href="\/"/);
    assert.doesNotMatch(lens, /href="\/login"/);
  });

  it('switches Overworld → Garrison → Console without a second sign-in, and a failed auth refresh keeps the session', async () => {
    const hrefs = (['overworld', 'garrison', 'console'] as const).map((id) => lensHeadHref(id));
    assert.deepEqual(hrefs, ['/lens/overworld', '/garrison/', '/']);
    for (const href of hrefs) assert.equal(href.includes('/login'), false, href);

    let status = 200;
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          user: { email: 'dale@example.com', name: 'Dale', actor: 'user:dale', roles: ['admin'] },
          whoami: { actor: 'user:dale', roles: ['admin'] },
        }),
        { status, headers: { 'content-type': 'application/json' } },
      );
    let actor: string | undefined;
    let cleared = 0;
    const loader = createIdentityLoader(fetchImpl, () => null, {
      onIdentity: (_user, whoami) => {
        actor = whoami.actor;
      },
      onCleared: () => {
        cleared += 1;
        actor = undefined;
      },
      onSettled: () => {},
    });
    await loader.load();
    assert.equal(actor, 'user:dale');
    status = 500;
    await loader.load();
    assert.equal(actor, 'user:dale');
    assert.equal(cleared, 0);
    status = 401;
    await loader.load();
    assert.equal(cleared, 1);
    loader.dispose();
  });

  it('does not let Overworld define City2DMap or Tactical Satellite Mode, and the checklist still names them', () => {
    const overworldFiles = walk(path.join(repoRoot, 'packages/overworld')).filter((file) => !file.includes(`${path.sep}node_modules${path.sep}`));
    assert.equal(overworldFiles.some((file) => /city2dmap/i.test(path.basename(file))), false);
    const sources = overworldFiles.filter((file) => /\.(ts|tsx|js|mjs|html|md)$/.test(file)).map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    assert.equal(sources.includes('City2DMap'), false);
    assert.equal(sources.includes('Tactical Satellite Mode'), false);
    assert.equal(sources.includes('apps/garrison-web'), false);
    const checklist = fs.readFileSync(path.join(repoRoot, 'docs/overworld-non-regression.md'), 'utf8');
    for (const marker of [
      'packages/console/src/lens/non-regression.test.tsx',
      'apps/garrison-web/src/components/City2DMap.tsx',
      'export function City2DMap',
      'apps/garrison-web/src/canvas/landscape/Surfaces.ts',
      'Tactical Satellite Mode',
      '/garrison/',
      '/lens/overworld',
    ]) {
      assert.ok(checklist.includes(marker), marker);
    }
  });
});

describe('#625 signed-in Lens switch still serves Garrison, including City2DMap, after Overworld fails', () => {
  const session = 'factory_session=op';
  let cp: http.Server;
  let garrison: http.Server;
  let shell: http.Server;
  let port = 0;
  let clientDir = '';

  before(async () => {
    clientDir = fs.mkdtempSync(path.join(os.tmpdir(), 'console-shell-'));
    fs.writeFileSync(path.join(clientDir, 'index.html'), '<!doctype html><html><body><div id="root">Agent Factory Console</div></body></html>');
    cp = http.createServer((req, res) => {
      const ok = String(req.headers.cookie ?? '').includes(session);
      if (req.url === '/api/v1/topology') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'overworld_down' }));
      }
      if (req.url === '/api/v1/whoami') {
        res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(ok
          ? { actor: 'user:dale', principal: 'user:dale', roles: ['admin'], signedInWith: 'google', displayName: 'Dale' }
          : { error: 'unauthorized' }));
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    garrison = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><main id="garrison-3d">Garrison 3D</main><div id="City2DMap">Tactical 2D District Radar</div><!-- planned Tactical Satellite Mode --></body></html>');
    });
    const cpPort = await listen(cp);
    const garrisonPort = await listen(garrison);
    shell = createConsoleServer({
      overworld: true,
      controlPlaneUrl: `http://127.0.0.1:${cpPort}`,
      garrisonUrl: `http://127.0.0.1:${garrisonPort}`,
      clientDir,
    });
    port = await listen(shell);
  });

  after(() => {
    cp.close();
    garrison.close();
    shell.close();
    fs.rmSync(clientDir, { recursive: true, force: true });
  });

  it('uses one session for Overworld, Garrison, and Console, and Garrison still carries City2DMap', async () => {
    const signedOut = await hop(port, '/lens/overworld');
    assert.equal(signedOut.status, 302);
    assert.match(signedOut.location ?? '', /^\/login\?return_to=/);

    const overworld = await hop(port, '/lens/overworld', session);
    const garrisonPage = await hop(port, '/garrison/', session);
    const consolePage = await hop(port, '/', session);
    assert.equal(overworld.status, 200);
    assert.equal(garrisonPage.status, 200);
    assert.equal(consolePage.status, 200);
    assert.equal(overworld.location, null);
    assert.equal(garrisonPage.location, null);
    assert.equal(consolePage.location, null);
    assert.equal(overworld.body, consolePage.body);
    assert.match(consolePage.body, /Agent Factory Console/);
    assert.match(garrisonPage.body, /id="garrison-3d"/);
    assert.match(garrisonPage.body, /id="City2DMap"/);
    assert.match(garrisonPage.body, /Tactical Satellite Mode/);
    assert.equal(garrisonPage.body.includes('Agent Factory Console'), false);

    const failed = await hop(port, '/api/v1/topology', session);
    assert.equal(failed.status, 500);
    const garrisonAfter = await hop(port, '/garrison/', session);
    const consoleAfter = await hop(port, '/', session);
    const me = await hop(port, '/api/auth/me', session);
    assert.equal(garrisonAfter.status, 200);
    assert.match(garrisonAfter.body, /id="City2DMap"/);
    assert.equal(consoleAfter.status, 200);
    assert.match(consoleAfter.body, /Agent Factory Console/);
    assert.equal(me.status, 200);
    assert.match(me.body, /"actor":"user:dale"/);
    for (const page of [overworld, garrisonPage, consolePage, garrisonAfter, consoleAfter, me]) {
      assert.equal(String(page.setCookie ?? '').includes('factory_session='), false);
    }
  });
});

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('no port');
      resolve(address.port);
    });
  });
}

function hop(port: number, pathname: string, cookie?: string): Promise<{ status: number; location: string | null; body: string; setCookie: string | null }> {
  return fetch(`http://127.0.0.1:${port}${pathname}`, {
    redirect: 'manual',
    headers: cookie ? { cookie } : {},
  }).then(async (res) => ({
    status: res.status,
    location: res.headers.get('location'),
    setCookie: res.headers.get('set-cookie'),
    body: await res.text(),
  }));
}
