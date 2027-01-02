import React, { useState, useEffect, useRef } from 'react';
import { CloudflareAuthProvider, useAuth } from './auth/CloudflareAuth.js';
import { ThemeProvider } from './context/ThemeContext.js';
import { Header } from './components/Header.js';
import { Sidebar, type ScreenId } from './components/Sidebar.js';
import { visibleAgents } from './components/fleet-model.js';
import { keepSelectedAgent } from './selected-agent.js';
import { SetupTour, useTourFlags, shouldShowTour } from './views/FirstSignInTour.js';
import { noAccessMessage, screenForReopenedTour, rememberTourClosed, setupTourDue, tourClosedThisSession, welcomeVisible } from './views/tour-model.js';
import { firstScreen, requiredSetupComplete, staffAttention } from './views/setup-guide-model.js';
import { setupDone } from './views/get-started-model.js';
import { failed } from './components/friendly-error.js';
import { LazyArea, lazyScreen } from './components/LazyScreen.js';
import { ErrorBanner } from './components/ErrorBanner.js';
import { EmptyState } from './components/EmptyState.js';
import { NoAccess as NoPageAccess } from './components/NoAccess.js';
import { channelsOffered } from './views/channels-model.js';
import { canAccessSubscriptions, canManagePeople, canOwnSubscriptions, hasAnyAccess, holds } from './auth/access-gate.js';
import { agentToTalkTo, menuAllows, readsFirstRunSteps, readsOutstandingLogins, runsFactory } from './auth/privileges.js';
import { cartridgeUpdateBuckets } from './components/cartridge-updates.js';
import { refreshUnreadSummary } from './components/unread-dm-model.js';
import { factoryApi, ADMITTED_AGENT_ID, type ReadinessRead } from './api/client.js';
import type { AgentRecord, ApprovalItem, OfferedModel, UnreadDmsSummary } from './api/types.js';
import { skillReviewCount } from './views/skills/skills-model.js';
import { LENS_OVERWORLD_PATH } from './lens/return-to.js';
import { screenFromSearch, screenHeading } from './console-location.js';
import { screenTitle, type MenuScreenId } from './copy/screen-names.js';
import { resolveScreen, searchFor, type PeopleTab, type Route, type ScreenTab, type SecurityTab } from './copy/screen-routes.js';

// Each screen's code is fetched when it is first opened (TSK-687).
const FleetView = lazyScreen(() => import('./views/FleetView.js'), 'FleetView');
const AgentWorkbench = lazyScreen(() => import('./views/AgentWorkbench.js'), 'AgentWorkbench');
const ApprovalsView = lazyScreen(() => import('./views/ApprovalsView.js'), 'ApprovalsView');
const FinOpsView = lazyScreen(() => import('./views/FinOpsView.js'), 'FinOpsView');
const LedgerView = lazyScreen(() => import('./views/LedgerView.js'), 'LedgerView');
const TriageView = lazyScreen(() => import('./views/TriageView.js'), 'TriageView');
const StudioView = lazyScreen(() => import('./views/StudioView.js'), 'StudioView');
const CredentialsView = lazyScreen(() => import('./views/CredentialsView.js'), 'CredentialsView');
const SkillsView = lazyScreen(() => import('./views/SkillsView.js'), 'SkillsView');
const SystemsView = lazyScreen(() => import('./views/SystemsView.js'), 'SystemsView');
const ManagerGreeting = lazyScreen(() => import('./views/ManagerGreeting.js'), 'ManagerGreeting');
const GetStartedView = lazyScreen(() => import('./views/GetStartedView.js'), 'GetStartedView');
const PeopleScreen = lazyScreen(() => import('./views/PeopleScreen.js'), 'PeopleScreen');
const SecurityScreen = lazyScreen(() => import('./views/SecurityScreen.js'), 'SecurityScreen');
const ExecutiveOfficeView = lazyScreen(() => import('./views/ExecutiveOfficeView.js'), 'ExecutiveOfficeView');
const SubscriptionsView = lazyScreen(() => import('./views/SubscriptionsView.js'), 'SubscriptionsView');
const ProfileView = lazyScreen(() => import('./views/ProfileView.js'), 'ProfileView');
const ChannelsView = lazyScreen(() => import('./views/ChannelsView.js'), 'ChannelsView');
const DrainModal = lazyScreen(() => import('./components/DrainModal.js'), 'DrainModal');
const UpdateDrawer = lazyScreen(() => import('./components/UpdateDrawer.js'), 'UpdateDrawer');
const OverworldLens = lazyScreen(() => import('./lens/OverworldLens.js'), 'OverworldLens');

/** Deep link, e.g. from the OAuth consent page: `/?view=security&tab=api-keys`, `/?view=credentials&agent=<id>`. Old ids still work. */
function initialLocation(): { screen: MenuScreenId; tab?: ScreenTab; agentId?: string; agentPage?: true } {
  return screenFromSearch(window.location.search);
}

/** Slice 4: keep the address bar on the new form (an old alias is rewritten once it has opened its new place). */
function writeLocation(route: Route, agentId?: string, agentPage = false): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  // GAP-458 (d5): the agent's own page keeps `page=agent`, so a reload opens it again (not Talk to an agent).
  const next = searchFor(route, agentId) + (agentPage && route.screen === 'workbench' && agentId ? '&page=agent' : '');
  if (window.location.search !== next) window.history.replaceState(window.history.state, '', `${window.location.pathname}${next}${window.location.hash}`);
}


/** S9: a signed-in person with no grant sees only this, and the console asks the factory for nothing else. */
const NoAccess: React.FC<{ actor?: string }> = ({ actor }) => {
  const { actAs, setActAs } = useAuth();
  return (
  <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300">
    <div className="max-w-md text-center p-8">
      <h1 className="text-lg font-semibold">No access yet</h1>
      <p className="text-sm mt-2" data-testid="no-access-message">{noAccessMessage(actor)}</p>
      {actAs && <p className="text-sm mt-4">You were acting as {actAs}. <button className="underline" onClick={() => setActAs(null)}>Stop acting as</button></p>}
      <p className="text-sm mt-4"><a className="underline" href="/login">Sign in as someone else</a></p>
    </div>
  </div>
  );
};

/** S9: what the factory says applies right now: act-as and break-glass. */
const Banners: React.FC = () => {
  const { actAs, setActAs, whoami } = useAuth();
  return (
    <>
      {actAs && (
        <div className="bg-amber-100 text-amber-900 text-xs px-4 py-2 flex justify-between">
          <span>Acting as <b>{actAs}</b>. Every action is ledgered as you on their behalf.</span>
          <button className="underline" onClick={() => setActAs(null)}>Stop acting as</button>
        </div>
      )}
      {Boolean(whoami?.breakGlassAlert) && (
        <div className="bg-red-100 text-red-900 text-xs px-4 py-2">Break-glass key was used. Rotate it in {screenTitle('security')} or {screenTitle('people')}.</div>
      )}
    </>
  );
};

const Gate: React.FC = () => {
  const { isLoading, whoami } = useAuth();
  if (isLoading) return null;
  if (!hasAnyAccess(whoami)) return <NoAccess actor={whoami?.actor} />;
  return <MainLayout />;
};

const MainLayout: React.FC = () => {
  const { hasRole, whoami } = useAuth();
  const [initial] = useState(initialLocation);
  // Slice 4 (TSK-528): the screen on show is always one of the 17 menu screens, with its tab. Any id, old or new, goes
  // through resolveScreen, so an old id (guide, keys, identities...) opens its new place.
  const [route, setRoute] = useState<Route>({ screen: initial.screen, ...(initial.tab ? { tab: initial.tab } : {}) });
  const currentScreen = route.screen;
  const setCurrentScreen = (id: ScreenId, tab?: ScreenTab) => setRoute(resolveScreen(id, tab));
  const [sessionsOwner, setSessionsOwner] = useState<string | undefined>(undefined);
  const [allAgents, setAgents] = useState<AgentRecord[]>([]);
  // E5-S8: the first admin on a fresh install lands on the setup guide, once the fleet has loaded and is empty.
  const [fleetLoaded, setFleetLoaded] = useState(false);
  const [fleetLoadFailed, setFleetLoadFailed] = useState(false);
  const [fleetLoadError, setFleetLoadError] = useState<unknown>(null);
  const [landed, setLanded] = useState(false);
  // Test fixtures (echo-agent, llm-summarizer) stay out of every list unless the operator asks (Fleet: "Show test fixtures").
  const [showFixtures, setShowFixtures] = useState(false);
  const agents = visibleAgents(allAgents, showFixtures);
  const [approvals, setApprovals] = useState<ApprovalItem[]>([]);
  const [skillWaitingCount, setSkillWaitingCount] = useState(0);
  const [catalogModels, setCatalogModels] = useState<OfferedModel[]>([]);
  // GAP-438 (d5): with no agent in the address, Talk to an agent opens the first agent this person may chat with.
  const [selectedAgentId, setSelectedAgentId] = useState<string>(initial.agentId ?? '');
  // GAP-458 (d5): Open on Agents opens the agent's own page, titled with its name and with no agent picker; the menu's
  // Talk to an agent opens the chat with the picker.
  const [agentPage, setAgentPage] = useState<boolean>(Boolean(initial.agentPage));
  // GAP-458 (d5): Get started's Add an agent opens Agents with the form open.
  const [addAgentOnOpen, setAddAgentOnOpen] = useState(false);
  useEffect(() => {
    if (addAgentOnOpen && route.screen === 'fleet') setAddAgentOnOpen(false);
  }, [addAgentOnOpen, route.screen]);
  const whoamiRef = useRef(whoami);
  whoamiRef.current = whoami;
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [outstanding, setOutstanding] = useState<Record<string, number>>({});
  const [unread, setUnread] = useState<UnreadDmsSummary>({ total: 0, byAgent: {} });
  const [openConversationSignal, setOpenConversationSignal] = useState(0);
  // X1204: the welcome and tour show once per person (kept on the factory), and reopen from the user menu.
  const { flags: tourFlags, mark: markTour } = useTourFlags();
  const [tourReopened, setTourReopened] = useState(false);
  // GAP-445 (d6): the greeting opens by itself only for people who run the factory; a member opens it from Tour.
  const runsTheFactory = runsFactory(whoami) || hasRole('operator');
  const showWelcome = shouldShowTour(runsTheFactory && tourFlags ? tourFlags.welcome : null, tourReopened);
  const [setupTourReopened, setSetupTourReopened] = useState(false);
  // GAP-454 (#1413): once closed, the tour stays closed for the session until the person opens it.
  const [setupTourClosed, setSetupTourClosed] = useState(() => tourClosedThisSession());
  const closeWelcome = () => {
    setTourReopened(false);
    void markTour({ welcome: true });
    // GAP-454: Not now on the greeting also keeps the docked tour from opening by itself later in the session.
    setSetupTourReopened(false);
    setSetupTourClosed(true);
    rememberTourClosed(true);
  };
  const [firstRunDone, setFirstRunDone] = useState<Record<string, boolean> | undefined>(undefined);
  // GAP-457 (#1417): the factory's checks, read with the first-run steps, so Get started, the greeting and the tour agree.
  const [readiness, setReadiness] = useState<ReadinessRead | null>(null);
  const firstRunSeq = useRef(0);
  const managerAdmitted = allAgents.some((a) => a.id === ADMITTED_AGENT_ID);
  // GAP-440: one done map for Get started, the pop-up and the docked tour, read from the factory and the fleet.
  const staffRows = allAgents.map((a) => ({ id: a.id, state: a.state, pausedBy: a.pausedBy, fixture: a.fixture }));
  const setupStepsDone = setupDone(firstRunDone, staffRows);
  const setupComplete = requiredSetupComplete(setupStepsDone);
  const isAdmin = hasRole('admin');
  // d11: the docked setup tour is the admin's; a member's way back in is the greeting with the member tour.
  const showSetupTour = isAdmin && !showWelcome && setupTourDue({
    managerAdmitted,
    admitDone: false,
    seen: tourFlags ? tourFlags.setup : null,
    reopened: setupTourReopened,
    closed: setupTourClosed,
  });
  const closeSetupTour = () => {
    setSetupTourReopened(false);
    setSetupTourClosed(true);
    rememberTourClosed(true);
    void markTour({ setup: true });
  };
  const reopenSetupTour = () => {
    setSetupTourClosed(false);
    rememberTourClosed(false);
    setSetupTourReopened(true);
  };
  const [isUpdateDrawerOpen, setIsUpdateDrawerOpen] = useState(false);
  const [selectedAgentForUpdate, setSelectedAgentForUpdate] = useState<AgentRecord | null>(null);

  const updatesAvailableCount = cartridgeUpdateBuckets(agents).updatesAvailable.length;

  const handleCheckUpdate = async (agentId: string) => {
    await factoryApi.checkAgentUpdate(agentId);
    await loadData();
  };

  // GAP-445 (d6): the first-run steps and the missing-logins counts are an admin's reads; nobody else asks for them,
  // so a member's page makes no request the factory would refuse (its 403 stays the backstop).
  const loadFirstRun = async () => {
    if (!readsFirstRunSteps(whoamiRef.current)) {
      setReadiness(null);
      return setFirstRunDone(undefined);
    }
    // GAP-457: the steps and the checks are read together and set together; an older pair never lands after a newer one.
    const n = ++firstRunSeq.current;
    const [steps, checks] = await Promise.all([
      factoryApi.getFirstRunSteps().then((r) => r.steps, () => undefined),
      factoryApi.getReadiness().catch(() => null),
    ]);
    if (n !== firstRunSeq.current) return;
    setFirstRunDone(steps);
    setReadiness(checks);
  };

  // Outstanding credentials per agent (§6.11 K5). Admin-only on the API; others simply see no counts.
  const loadOutstanding = async () => {
    if (!readsOutstandingLogins(whoamiRef.current)) return setOutstanding({});
    try {
      const res = await factoryApi.getOutstandingCredentials();
      setOutstanding(Object.fromEntries(res.agents.map((a) => [a.agentId, a.outstanding])));
    } catch {
      setOutstanding({});
    }
  };

  // #781 / #782: unread unprompted console DMs per agent; polled on the existing fleet cadence with zero page reload.
  const loadUnread = () => refreshUnreadSummary(() => factoryApi.unread(), setUnread);

  const loadData = async () => {
    setIsRefreshing(true);
    try {
      const [agentList, apprList, catRes] = await Promise.all([
        factoryApi.listAgents(),
        factoryApi.listApprovals(),
        factoryApi.modelCatalog().catch(() => ({ models: [] as OfferedModel[], default: null })),
      ]);
      void loadUnread();
      setAgents(agentList);
      setFleetLoaded(true);
      setFleetLoadFailed(false);
      setFleetLoadError(null);
      setApprovals(apprList);
      setCatalogModels(catRes.models ?? []);
      if (whoamiRef.current?.roles?.includes('admin')) {
        void factoryApi.listSkills().then(
          (list) => {
            try {
              setSkillWaitingCount(skillReviewCount(Array.isArray(list) ? list : []));
            } catch {
              setSkillWaitingCount(0);
            }
          },
          () => setSkillWaitingCount(0),
        );
      } else {
        setSkillWaitingCount(0);
      }
      void loadFirstRun();
      // The fleet poll holds a stale closure: decide from the current selection, not the captured one.
      setSelectedAgentId((prev) => keepSelectedAgent(prev, agentList, agentToTalkTo(whoamiRef.current, visibleAgents(agentList, false))));
    } catch (err) {
      console.error('Failed to load fleet data:', err);
      // TSK-522 (d6): the person is told, not only the browser console.
      setFleetLoadError(err);
      // #1332: an empty fleet after a failed read is not a healthy one; the guide and the greeting say staff health is unknown.
      setFleetLoadFailed(true);
    } finally {
      setIsRefreshing(false);
    }
  };

  // Polling is light on purpose (GAP-056): the fleet and unread DM counts every minute, credential counts every 10 minutes (they change
  // only when someone acts, and the control plane caches them), and nothing while the tab is hidden. Every action
  // in the console reloads what it changed.
  useEffect(() => poll(loadData, FLEET_POLL_MS), []);
  useEffect(() => poll(loadUnread, FLEET_POLL_MS), []);
  useEffect(() => poll(loadOutstanding, CREDENTIALS_POLL_MS), []);

  useEffect(() => {
    if (landed || !fleetLoaded) return;
    setLanded(true);
    const explicitView = new URLSearchParams(window.location.search).has('view');
    // First admin is the factory's whoami answer, so a fresh factory still lands on the setup guide.
    if (firstScreen({ isAdmin: Boolean(whoami?.roles?.includes('admin')), fleetLoaded, agentCount: agents.length, explicitView }) === 'guide') setCurrentScreen('guide');
  }, [fleetLoaded, landed, whoami, agents.length]);

  const handleOpenCredentials = (agentId: string) => {
    setAgentPage(false);
    setSelectedAgentId(agentId);
    setCurrentScreen('credentials');
  };

  const handleSelectAgent = (agentId: string) => {
    setAgentPage(true);
    setSelectedAgentId(agentId);
    if ((unread.byAgent[agentId] ?? 0) > 0) setOpenConversationSignal((n) => n + 1);
    setCurrentScreen('workbench');
  };

  const handleSelectAgentDm = (agentId: string) => {
    setAgentPage(false);
    setSelectedAgentId(agentId);
    setOpenConversationSignal((n) => n + 1);
    setCurrentScreen('workbench');
  };

  const selectedAgent = agents.find((a) => a.id === selectedAgentId) || agents.find((a) => a.id === agentToTalkTo(whoami, agents)) || agents[0];
  const agentNames = Object.fromEntries(allAgents.map((a) => [a.id, a.name]));
  useEffect(() => writeLocation(route, selectedAgentId, agentPage), [route, selectedAgentId, agentPage]);
  const activeAgentsCount = agents.filter((a) => a.state === 'RUNNING').length;

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col font-sans transition-colors duration-200">
      <Header
        onRefresh={loadData}
        isRefreshing={isRefreshing}
        agentNames={agentNames}
        updateCount={updatesAvailableCount}
        onOpenUpdates={() => setIsUpdateDrawerOpen(true)}
        onOpenTour={() => {
          setCurrentScreen(screenForReopenedTour(currentScreen));
          if (isAdmin && managerAdmitted) reopenSetupTour();
          else setTourReopened(true);
        }}
      />

      <Banners />
      <div className="flex flex-1 overflow-hidden">
        <Sidebar
          currentScreen={currentScreen}
          onSelectScreen={(id) => {
            setSessionsOwner(undefined);
            setAgentPage(false);
            // GAP-438 (d5): the menu's Talk to an agent opens an agent this person may chat with.
            if (id === 'workbench') setSelectedAgentId((prev) => agentToTalkTo(whoami, agents, prev) ?? prev);
            setCurrentScreen(id);
          }}
          pendingApprovalsCount={approvals.length + skillWaitingCount}
          activeAgentsCount={activeAgentsCount}
          outstandingCredentialsCount={Object.values(outstanding).reduce((n, c) => n + c, 0)}
          unreadDmsTotal={unread.total}
          unreadByAgent={unread.byAgent}
          agents={agents}
          selectedAgentId={selectedAgentId}
          onSelectAgentDm={handleSelectAgentDm}
        />

        <main data-first-screen={currentScreen} className={`flex-1 overflow-y-auto p-6 lg:p-8 max-w-7xl mx-auto w-full ${welcomeVisible(showWelcome, currentScreen) || showSetupTour ? 'pb-72 lg:pr-80' : ''}`}>
          {fleetLoadError ? <ErrorBanner className="mb-4" error={failed('load the agents', fleetLoadError)} /> : null}
          <LazyArea key={currentScreen}>
          {currentScreen === 'get-started' && !isAdmin && (
            <NoPageAccess role="admin" what="Setting up the factory is an admin's job. Everything you can use is in the menu." />
          )}
          {currentScreen === 'get-started' && isAdmin && (
              <GetStartedView
                agents={staffRows}
                done={firstRunDone}
                readiness={readiness}
                onSetupChanged={() => void loadFirstRun()}
                onReopenTour={reopenSetupTour}
                onGo={(t) => {
                  if (t.agentId) return handleSelectAgentDm(t.agentId);
                  if (t.open === 'add-agent') setAddAgentOnOpen(true);
                  setCurrentScreen(t.screen, t.tab);
                }}
                guide={{
                  onModelsChanged: loadData,
                  agentIds: allAgents.map((a) => a.id),
                  agents: allAgents.map((a) => ({ id: a.id, state: a.state, pausedBy: a.pausedBy })),
                  onOpenConversation: handleSelectAgentDm,
                  onOpenStudio: () => setCurrentScreen('studio'),
                  onAdmitted: () => {
                    void loadData();
                    void loadFirstRun();
                  },
                  onGo: (id) => setCurrentScreen(id),
                  managerAdmitted,
                  fleetLoadFailed,
                }}
              />
          )}

          {currentScreen === 'fleet' && (
            <FleetView
              agents={allAgents}
              showFixtures={showFixtures}
              onShowFixturesChange={setShowFixtures}
              catalogModels={catalogModels}
              onSelectAgent={handleSelectAgent}
              onRefresh={loadData}
              outstandingCredentials={outstanding}
              unreadDms={unread.byAgent}
              onOpenCredentials={handleOpenCredentials}
              onOpenUpdateModal={(agent) => setSelectedAgentForUpdate(agent)}
              onCheckUpdate={handleCheckUpdate}
              initialAdding={addAgentOnOpen}
            />
          )}

          {(currentScreen === 'workbench' || currentScreen === 'credentials') && (
            <h1 data-screen-title className="text-lg font-semibold text-slate-900 dark:text-white mb-4">{screenHeading(currentScreen, agentPage ? selectedAgent : undefined)}</h1>
          )}

          {currentScreen === 'workbench' && selectedAgent && (
            <AgentWorkbench
              agent={selectedAgent}
              agents={agents}
              catalogModels={catalogModels}
              onSelectAgent={setSelectedAgentId}
              onRefresh={loadData}
              unreadCount={unread.byAgent[selectedAgent.id] ?? 0}
              onDmsRead={loadUnread}
              openConversationSignal={openConversationSignal}
              agentPage={agentPage}
            />
          )}

          {/* TSK-522 (d7): with no agent to show, these screens say so instead of rendering nothing. */}
          {(currentScreen === 'workbench' || currentScreen === 'credentials') && !selectedAgent && fleetLoaded && (
            <EmptyState title="No agents yet." body="Create one, and you can talk to it and manage its keys here." action={{ label: 'Create one', onClick: () => setCurrentScreen(hasRole('admin') ? 'get-started' : 'fleet') }} />
          )}

          {currentScreen === 'credentials' && selectedAgent && (
            <CredentialsView
              agents={agents}
              agentId={selectedAgent.id}
              onSelectAgent={setSelectedAgentId}
              onChanged={loadOutstanding}
            />
          )}

          {currentScreen === 'people' && (
            canManagePeople(whoami) ? (
              <PeopleScreen
                tab={route.tab as PeopleTab | undefined}
                isAdmin={isAdmin}
                onSelectTab={(tab) => setCurrentScreen('people', tab)}
                onSeeSessions={(owner) => {
                  setSessionsOwner(owner);
                  setCurrentScreen('security', 'sessions');
                }}
              />
            ) : (
              <NoPageAccess role="admin" />
            )
          )}
          {currentScreen === 'security' && (
            <SecurityScreen
              tab={route.tab as SecurityTab | undefined}
              isAdmin={isAdmin}
              readsLedger={holds(whoami, 'ledger.read')}
              onSelectTab={(tab) => setCurrentScreen('security', tab)}
              sessionsOwner={sessionsOwner}
              onClearOwner={() => setSessionsOwner(undefined)}
            />
          )}
          {currentScreen === 'profile' && (
            <ProfileView
              isAdmin={hasRole('admin')}
              onOpenChannelSetup={() => setCurrentScreen(channelsOffered(hasRole('admin')) ? 'channels' : 'get-started')}
              onOpenChannels={channelsOffered(hasRole('admin')) ? () => setCurrentScreen('channels') : undefined}
              onOpenKeys={menuAllows(whoami, 'security') ? undefined : () => setCurrentScreen('security', 'api-keys')}
              onOpenOwnPlan={!menuAllows(whoami, 'subscriptions') && canOwnSubscriptions(whoami) ? () => setCurrentScreen('subscriptions') : undefined}
            />
          )}
          {currentScreen === 'channels' && (channelsOffered(hasRole('admin')) ? <ChannelsView /> : <NoPageAccess role="admin" />)}
          {currentScreen === 'models' && (
            <ExecutiveOfficeView
              onOpenSubscriptions={canAccessSubscriptions(whoami) ? () => setCurrentScreen('subscriptions') : undefined}
            />
          )}
          {currentScreen === 'subscriptions' && (
            canAccessSubscriptions(whoami) ? (
              <SubscriptionsView
                onNavigateModels={() => {
                  void loadData();
                  setCurrentScreen('models');
                }}
              />
            ) : (
              <NoPageAccess role="agent owner" what="Connecting your own AI plan needs the agent owner role; plans shared with the whole factory need an admin." />
            )
          )}
          {currentScreen === 'skills' && <SkillsView />}
          {currentScreen === 'systems' && <SystemsView />}

          {currentScreen === 'approvals' && (

            <ApprovalsView approvals={approvals} onRefresh={loadData} agents={allAgents} />
          )}

          {currentScreen === 'finops' && (
            <FinOpsView agents={agents} onRefresh={loadData} />
          )}

          {currentScreen === 'ledger' && <LedgerView />}

          {currentScreen === 'triage' && <TriageView />}

          {currentScreen === 'studio' && (
            hasRole('admin') ? (
              <StudioView onRefresh={loadData} />
            ) : (
              <NoPageAccess role="admin" />
            )
          )}
          </LazyArea>
        </main>
      </div>

      {isUpdateDrawerOpen && <LazyArea quiet>
      <UpdateDrawer
        isOpen={isUpdateDrawerOpen}
        onClose={() => setIsUpdateDrawerOpen(false)}
        agents={agents}
        onSelectAgentForUpdate={(agent) => {
          setSelectedAgentForUpdate(agent);
          setIsUpdateDrawerOpen(false);
        }}
        onCheckUpdate={handleCheckUpdate}
      />
      </LazyArea>}

      {selectedAgentForUpdate && (
        <LazyArea quiet>
        <DrainModal
          agent={selectedAgentForUpdate}
          isOpen={Boolean(selectedAgentForUpdate)}
          onClose={() => setSelectedAgentForUpdate(null)}
          onSuccess={() => {
            loadData();
          }}
        />
        </LazyArea>
      )}

      {welcomeVisible(showWelcome, currentScreen) && (
        <LazyArea quiet>
        <ManagerGreeting
          whoami={whoami}
          names={agentNames}
          attention={staffAttention(allAgents.map((a) => ({ id: a.id, state: a.state, pausedBy: a.pausedBy })))}
          staffHealthUnknown={fleetLoadFailed}
          setupComplete={setupComplete}
          done={firstRunDone}
          staff={staffRows}
          readiness={readiness}
          onVisit={(screen) => setCurrentScreen(screen)}
          onSkip={closeWelcome}
          onDone={closeWelcome}
        />
        </LazyArea>
      )}

      {showSetupTour && (
        <SetupTour
          done={setupStepsDone}
          readiness={readiness}
          attention={staffAttention(allAgents.map((a) => ({ id: a.id, state: a.state, pausedBy: a.pausedBy })))}
          staffHealthUnknown={fleetLoadFailed}
          onGo={(id) => setCurrentScreen(id)}
          onVisit={(id) => setCurrentScreen(id)}
          onDone={closeSetupTour}
          onSkip={closeSetupTour}
        />
      )}
    </div>
  );
};


const FLEET_POLL_MS = 60_000;
const CREDENTIALS_POLL_MS = 10 * 60_000;

/** Runs `load` now and every `ms` while the page is visible, and once more when it becomes visible again. */
function poll(load: () => void, ms: number): () => void {
  load();
  const tick = () => {
    if (document.visibilityState === 'visible') load();
  };
  const interval = setInterval(tick, ms);
  const onVisible = () => tick();
  document.addEventListener('visibilitychange', onVisible);
  return () => {
    clearInterval(interval);
    document.removeEventListener('visibilitychange', onVisible);
  };
}

function isOverworldPath(): boolean {
  if (typeof window === 'undefined') return false;
  const path = window.location.pathname;
  return path === LENS_OVERWORLD_PATH || path.startsWith(`${LENS_OVERWORLD_PATH}/`);
}

export const App: React.FC = () => {
  return (
    <ThemeProvider>
      <CloudflareAuthProvider>
        <LazyArea>{isOverworldPath() ? <OverworldLens /> : <Gate />}</LazyArea>
      </CloudflareAuthProvider>
    </ThemeProvider>
  );
};

export default App;
