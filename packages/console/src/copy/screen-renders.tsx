// Test support (GAP-435, TSK-530): every console screen rendered on its own, as App mounts it, with fixtures. The
// plain-language guard (plain-language.test.tsx) and the names-map tests (plain-words.test.tsx) both read from here, so
// a new screen is added once. Only tests import this module; the app bundle never does.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentRecord, AgentState, ApprovalItem } from '../api/types.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import type { Whoami } from '../auth/access-gate.js';
import { Sidebar, type ScreenId } from '../components/Sidebar.js';
import { AgentWorkbench, WORKBENCH_TABS, type WorkbenchTab } from '../views/AgentWorkbench.js';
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
import { ProfileView } from '../views/ProfileView.js';
import { ReadinessPanel, ReadinessView } from '../views/ReadinessView.js';
import { readinessPage } from '../views/readiness-model.js';
import type { ReadinessRead } from '../api/client.js';
import { SetupGuide } from '../views/SetupGuide.js';
import { SignInProvidersView } from '../views/SignInProvidersView.js';
import { SkillsView } from '../views/SkillsView.js';
import { StudioView } from '../views/StudioView.js';
import { SubscriptionsView } from '../views/SubscriptionsView.js';
import { SystemsView } from '../views/SystemsView.js';
import { TriageView } from '../views/TriageView.js';
import { GetStartedPanel } from '../views/GetStartedView.js';
import { getStartedRows } from '../views/get-started-model.js';
import { PeopleScreen } from '../views/PeopleScreen.js';
import { SecurityScreen } from '../views/SecurityScreen.js';
import { PLAIN_STATE_LABELS } from './plain-state.js';
import type { PeopleTab, SecurityTab } from './screen-routes.js';

export const noop = () => {};

export const ALL_STATES = Object.keys(PLAIN_STATE_LABELS) as AgentState[];

export const adminWhoami: Whoami = {
  actor: 'user:dale',
  roles: ['admin'],
  privileges: { fleet: ['grants.manage', 'ledger.read', 'subscriptions.own', 'subscriptions.read', 'subscriptions.manage'] },
};
export const memberWhoami: Whoami = { actor: 'user:sam', roles: ['viewer'], privileges: { fleet: [] } };

/** Render inside the auth context of an admin or a member. */
export function asRole(whoami: Whoami, node: React.ReactNode): string {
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

export const sidebar = (whoami: Whoami) =>
  asRole(whoami, <Sidebar currentScreen="fleet" onSelectScreen={noop} pendingApprovalsCount={2} activeAgentsCount={1} outstandingCredentialsCount={1} />);

/**
 * An agent in a given state, carrying what the factory returns today for an agent it has not measured (a made-up
 * storage path and a zero size, GAP-425), so a screen that prints them is caught.
 */
export const agentIn = (state: AgentState, i: number): AgentRecord => ({
  id: `agent-${i}`,
  name: `Agent ${i}`,
  version: '1.0.0',
  state,
  model: 'test-model',
  lastStateChange: '2026-12-01T10:00:00.000Z',
  mindPrefix: `s3://beercanlabs-minds/agent-${i}/`,
  sqliteSizeKb: 0,
});
export const fleetInEveryState: AgentRecord[] = ALL_STATES.map(agentIn);
export const finley: AgentRecord = {
  id: 'finley',
  name: 'Chuck Finley',
  version: '1.0.0',
  state: 'SLEEPING',
  model: 'test-model',
  houseStaff: true,
  houseStaffPrivileges: ['agents.read', 'spend.read', 'policy.budget.read', 'models.read', 'mcp.use'],
};
export const ada = agentIn('SLEEPING', 0);
const everyone = [...fleetInEveryState, finley];

/** GAP-441: a held request as the d17 walkthrough met it, from ada through the models route. */
const heldFromAda: ApprovalItem = {
  approvalId: 'held-ada',
  agentId: ada.id,
  runId: 'run-ada',
  route: 'models',
  tool: 'POST /v1/messages',
  argsSha256: 'abc',
  state: 'pending',
  requestedAt: '2026-12-23T16:44:40.000Z',
  kind: 'held',
};

/** GAP-441: every readiness row unmet, with the labels, causes and fixes the factory's readiness route sends. */
const readinessFromFactory: ReadinessRead = {
  ready: false,
  rows: [
    { id: 'sign_in_provider', label: 'Sign-in provider configured and tested', status: 'red', detail: 'no sign-in provider is live (a provider goes live only after its test sign-in)', fix: 'Add a sign-in provider and complete its test sign-in (POST /api/v1/setup/idp/test).' },
    { id: 'default_model', label: 'Default model set', status: 'red', detail: 'no default model is set', fix: 'Admit a model and set it as the default.' },
    { id: 'model_route', label: 'Model route healthy', status: 'amber', detail: 'stale: the last successful probe is older than seven days', fix: 'Run the model probe for the default model (POST /api/v1/models/probe).' },
    { id: 'factory_manager', label: 'Factory Manager admitted', status: 'red', detail: 'the Factory Manager is not admitted', fix: 'Admit it, with the one-action admit in the console setup guide.' },
    { id: 'identity_linked', label: 'Identity linked', status: 'red', detail: 'no person has linked a channel id to their factory id', fix: 'Optional for opening setup. Set up a channel first, then link channel ids on the Identities page (admin) or ask each person to link theirs on the Profile page.' },
    { id: 'ledger_store', label: 'Ledger store reachable', status: 'red', detail: 'the ledger store cannot be read', fix: 'Check the ledger store and its credentials.' },
  ],
  unmet: [],
  notDelivered: [
    { id: 'egress_hosts', label: 'Egress hosts allowed', status: 'not delivered', waitsFor: '#1124' },
    { id: 'front_door', label: 'Front-door certificate and source ranges', status: 'not delivered', waitsFor: '#1060' },
    { id: 'backups', label: 'Backups', status: 'not delivered', waitsFor: '#861' },
  ],
};

/** Every ScreenId, rendered on its own as App mounts it. Workbench and Saved logins get their heading from App. */
export const screens: Record<ScreenId, () => string> = {
  // GAP-444: with the factory's real check rows (every one failing, and the not-checked ones), and with a model that
  // passed its test and an agent added by hand, so the guard reads every check title and row note Get started shows.
  'get-started': () =>
    renderToStaticMarkup(<GetStartedPanel rows={getStartedRows({})} readiness={readinessFromFactory} onAct={noop} />) +
    // GAP-457: with the model step done, a failing model test check is a row of its own, with its plain reason.
    renderToStaticMarkup(<GetStartedPanel rows={getStartedRows({ models: true })} readiness={readinessFromFactory} onAct={noop} />) +
    renderToStaticMarkup(
      <GetStartedPanel
        rows={getStartedRows({ models: true }, [{ id: ada.id, state: 'SLEEPING' }], 'has_default', { state: { status: 'passed', locked: false, message: '', probe: { model: 'test-small', at: '2026-12-24T00:00:00.000Z', ok: true, code: 200 } } })}
        readiness={{ ...readinessFromFactory, rows: readinessFromFactory.rows.map((r) => ({ ...r, status: 'green' as const })) }}
        onAct={noop}
      />,
    ),
  security: () => asRole(adminWhoami, <SecurityScreen isAdmin readsLedger onSelectTab={noop} />),
  guide: () => renderToStaticMarkup(<SetupGuide agents={fleetInEveryState.map((a) => ({ id: a.id, state: a.state }))} />),
  readiness: () => renderToStaticMarkup(<ReadinessView />) + renderToStaticMarkup(<ReadinessPanel page={readinessPage(readinessFromFactory)} reopened />),
  fleet: () => renderToStaticMarkup(<FleetView agents={everyone} onSelectAgent={noop} onRefresh={noop} />),
  workbench: () => renderToStaticMarkup(<AgentWorkbench agent={ada} agents={everyone} onSelectAgent={noop} onRefresh={noop} />),
  credentials: () => renderToStaticMarkup(<CredentialsView agents={[ada]} agentId={ada.id} onSelectAgent={noop} onChanged={noop} />),
  identities: () => asRole(adminWhoami, <IdentitiesView initialLinks={[]} />),
  skills: () => renderToStaticMarkup(<SkillsView />),
  systems: () => renderToStaticMarkup(<SystemsView />),
  models: () => renderToStaticMarkup(<ExecutiveOfficeView />),
  subscriptions: () => asRole(adminWhoami, <SubscriptionsView />),
  approvals: () => renderToStaticMarkup(<ApprovalsView approvals={[]} onRefresh={noop} />) + renderToStaticMarkup(<ApprovalsView approvals={[heldFromAda]} onRefresh={noop} agents={everyone} />),
  finops: () => renderToStaticMarkup(<FinOpsView agents={everyone} onRefresh={noop} />),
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

export const peopleTab = (whoami: Whoami, tab: PeopleTab) =>
  asRole(whoami, <PeopleScreen tab={tab} isAdmin={whoami === adminWhoami} onSelectTab={noop} />);
export const securityTab = (whoami: Whoami, tab: SecurityTab) =>
  asRole(whoami, <SecurityScreen tab={tab} isAdmin={whoami === adminWhoami} readsLedger={whoami === adminWhoami} onSelectTab={noop} />);

/** The agent page for one agent on one tab (or its default tab). */
export const workbenchTab = (agent: AgentRecord, tab?: WorkbenchTab) =>
  renderToStaticMarkup(
    <AgentWorkbench agent={agent} agents={[agent]} onSelectAgent={noop} onRefresh={noop} {...(tab ? { initialTab: tab, initialCause: 'no_agent_running' as const } : {})} />,
  );

export const WORKBENCH_TAB_IDS: WorkbenchTab[] = WORKBENCH_TABS.map((t) => t.id);
