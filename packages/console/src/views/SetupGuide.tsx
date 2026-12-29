import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle, Lock, AlertTriangle, Play, ChevronDown, ChevronRight } from 'lucide-react';
import { factoryApi, ADMITTED_AGENT_ID } from '../api/client.js';
import { ErrorBanner } from '../components/ErrorBanner.js';
import { screenTitle } from '../copy/screen-names.js';
import { FACTORY_MANAGER_ABOUT, FINLEY_ABOUT, agentDisplayName, plainState } from '../copy/plain-state.js';
import type { ScreenId } from '../components/Sidebar.js';
import { ExecutiveOfficeView } from './ExecutiveOfficeView.js';
import { Disclosure } from '../components/Disclosure.js';
import {
  CHUCK_HANDOFF_MESSAGE,
  FIRST_QUESTION,
  HANDOFF_LIMIT,
  HANDOFF_MESSAGE,
  admitAndDeploy,
  builderOffers,
  guideActiveStepId,
  guideSteps,
  guideSummary,
  modelStepState,
  staffAttention,
  staffHealthNote,
  staffCanStart,
  type BuilderOffer,
  type GuideProbe,
  type GuideStep,
  type GuideStepId,
  type ModelStepState,
  type StaffAttention,
  type StaffPresence,
} from './setup-guide-model.js';
import { defaultCandidate, modelChoices, setupDone } from './get-started-model.js';

export type AdmitView =
  | { phase: 'idle' }
  | { phase: 'admitting' }
  | { phase: 'deploying'; state?: string; elapsedMs: number }
  | { phase: 'failed'; message: string; next: string }
  | { phase: 'done' };

export type BuilderLinks = { onOpenStudio?: () => void; onOpenAgents?: () => void; onOpenAgent?: (id: string) => void; onOpenProfile?: () => void; onOpenIdentities?: () => void; onOpenChannels?: () => void };

export type StepDone = Partial<Record<GuideStepId, boolean>>;

const staffWorking = (admit: AdmitView) => admit.phase === 'admitting' || admit.phase === 'deploying';

const primaryBtn = 'mt-2 inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-teal-700 text-white dark:bg-teal-500 dark:text-slate-950 disabled:opacity-50';
const quietBtn = 'mt-2 inline-flex items-center gap-1 px-3 py-1 rounded bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 disabled:opacity-50';

/** Progress and retry for one house-staff admit-and-deploy, matching the Factory Manager action. */
const StaffAdmitBlock: React.FC<{
  admit: AdmitView;
  onAdmit?: () => void;
  ready: boolean;
  idle: string;
  button: string;
  done: string;
  testId: string;
  primary?: boolean;
}> = ({ admit, onAdmit, ready, idle, button, done, testId, primary }) => {
  const working = staffWorking(admit);
  const btn = primary ? primaryBtn : quietBtn;
  const finished = ready || admit.phase === 'done';
  return (
    <div data-testid={testId}>
      {admit.phase === 'idle' && !finished && <p>{idle}</p>}
      {admit.phase === 'admitting' && <p role="status">Adding to the factory...</p>}
      {admit.phase === 'deploying' && (
        <p role="status" data-testid={`${testId}-deploy-progress`}>
          Deploying. This can take a few minutes; you can leave this page open. State: {admit.state ? plainState(admit.state).toLowerCase() : 'checking'}, {Math.round(admit.elapsedMs / 1000)}s so far.
        </p>
      )}
      {finished && admit.phase !== 'failed' && <p role="status">{done}</p>}
      {admit.phase === 'failed' && (
        <div role="alert" className="text-red-600">
          <p>{admit.message}</p>
          <p className="mt-1 text-slate-700 dark:text-slate-300">Next: {admit.next}</p>
        </div>
      )}
      {!finished && !working && onAdmit && (
        <button className={btn} disabled={working} onClick={onAdmit}>
          {admit.phase === 'failed' ? 'Try again' : button}
        </button>
      )}
    </div>
  );
};

const StepBadges: React.FC<{
  step: GuideStep;
  state: ModelStepState;
  admit: AdmitView;
}> = ({ step, state, admit }) => (
  <>
    {step.locked && (
      <span className="inline-flex items-center gap-1 text-xs text-slate-500"><Lock size={12} /> Locked</span>
    )}
    {step.blocked && !step.locked && (
      <span className="inline-flex items-center gap-1 text-xs text-red-600"><AlertTriangle size={12} /> Blocked</span>
    )}
    {step.optional && (
      <span className="inline-flex items-center gap-1 text-xs text-slate-500" data-testid="step-optional">Optional</span>
    )}
    {step.done && (
      <span className="inline-flex items-center gap-1 text-xs text-emerald-600" data-testid="step-done"><CheckCircle size={12} /> Done</span>
    )}
    {step.id === 'models' && state.status === 'passed' && (
      <span className="inline-flex items-center gap-1 text-xs text-emerald-600"><CheckCircle size={12} /> Passed</span>
    )}
    {step.id === 'models' && state.status === 'stale' && (
      <span className="inline-flex items-center gap-1 text-xs text-amber-600"><AlertTriangle size={12} /> Stale</span>
    )}
    {step.id === 'manager-model' && admit.phase === 'done' && !step.done && (
      <span className="inline-flex items-center gap-1 text-xs text-emerald-600"><CheckCircle size={12} /> Ready</span>
    )}
  </>
);

/** E5-S8, E5-S10: the drawn steps. Pure enough that a test can render it for each state. */
export const GuideSteps: React.FC<{
  state: ModelStepState;
  busy?: boolean;
  onTest?: () => void;
  children?: React.ReactNode;
  admit?: AdmitView;
  onAdmit?: () => void;
  chatBlockedCause?: string | null;
  builders?: BuilderOffer[];
  builderLinks?: BuilderLinks;
  onOpenConversation?: () => void;
  /** X1204: kept so older tests can still pass a tour node; the live tour docks in the console shell. */
  tour?: React.ReactNode;
  onReopenTour?: () => void;
  /** ORDER: which steps the factory reports done. Absent means not known. */
  done?: StepDone;
  /** ORDER: admit the Agent Builder (step 3), and its progress. */
  onAdmitBuilder?: () => void;
  builderAdmit?: AdmitView;
  onAdmitSkillBuilder?: () => void;
  skillAdmit?: AdmitView;
  onAdmitFinley?: () => void;
  finleyAdmit?: AdmitView;
  finleyAdmitted?: boolean;
  /** #1332: house staff in ERROR or quarantined. The guide shows an attention state instead of claiming all is well. */
  attention?: ReadonlyArray<StaffAttention>;
  /** #1332: the fleet could not be read: staff health is shown as unknown, never as fine. */
  staffHealthUnknown?: boolean;
  onOpenTriage?: () => void;
  /** Slice 4 (TSK-528): drawn inside Get started, which has the heading, the checklist and the tour button. */
  embedded?: boolean;
}> = ({ state, busy, onTest, children, admit = { phase: 'idle' }, onAdmit, chatBlockedCause, builders = builderOffers([]), builderLinks, onOpenConversation, tour, onReopenTour, done, onAdmitBuilder, builderAdmit = { phase: 'idle' }, onAdmitSkillBuilder, skillAdmit = { phase: 'idle' }, onAdmitFinley, finleyAdmit = { phase: 'idle' }, finleyAdmitted = false, attention = [], staffHealthUnknown = false, onOpenTriage, embedded = false }) => {
  const steps = guideSteps(state, { admitted: admit.phase === 'done' || done?.['manager-model'] === true, chatBlockedCause, done });
  const summary = guideSummary(steps, attention, staffHealthUnknown);
  const staffNote = staffHealthNote(attention, staffHealthUnknown);
  const working = admit.phase === 'admitting' || admit.phase === 'deploying';
  const activeId = guideActiveStepId(steps);
  const [expanded, setExpanded] = useState<Partial<Record<GuideStepId, boolean>>>({});
  const required = steps.filter((s) => !s.optional);
  const optional = steps.filter((s) => s.optional);
  const toggle = (id: GuideStepId) => setExpanded((cur) => ({ ...cur, [id]: !cur[id] }));

  const renderBody = (step: GuideStep) => (
    <>
      {step.id === 'models' && (
        <div className="mt-2 text-xs">
          <p>{state.message}</p>
          {state.status !== 'no_default' && onTest && (
            <button className={step.id === activeId ? primaryBtn : quietBtn} disabled={busy} onClick={onTest}>
              <Play size={12} /> {busy ? 'Testing...' : 'Run a test call'}
            </button>
          )}
          <div className="mt-4">{children}</div>
        </div>
      )}
      {step.id === 'manager-model' && !step.locked && (
        <div className="mt-2 text-xs" data-testid="admit-panel">
          {admit.phase === 'idle' && <p>{FACTORY_MANAGER_ABOUT} Turn it on and connect the default model so it can answer in Chat.</p>}
          {admit.phase === 'admitting' && <p role="status">Adding the Factory Manager to the factory...</p>}
          {admit.phase === 'deploying' && (
            <p role="status" data-testid="deploy-progress">
              Deploying. This can take a few minutes; you can leave this page open. State: {admit.state ? plainState(admit.state).toLowerCase() : 'checking'}, {Math.round(admit.elapsedMs / 1000)}s so far.
            </p>
          )}
          {admit.phase === 'done' && <p role="status">The Factory Manager is deployed. Open Chat when you want to talk to it.</p>}
          {admit.phase === 'failed' && (
            <div role="alert" className="text-red-600" data-testid="admit-failed">
              <p>{admit.message}</p>
              <p className="mt-1 text-slate-700 dark:text-slate-300">Next: {admit.next}</p>
            </div>
          )}
          {(admit.phase === 'idle' || admit.phase === 'failed') && onAdmit && (
            <button className={step.id === activeId ? primaryBtn : quietBtn} disabled={working} onClick={onAdmit}>
              {admit.phase === 'failed' ? 'Try again' : 'Turn on the Factory Manager'}
            </button>
          )}
        </div>
      )}
      {step.id === 'agent-builder' && !step.locked && (
        <div className="mt-2 text-xs space-y-3" data-testid="agent-builder-panel">
          <p>The Agent Builder interviews you and publishes a new agent. Turn it on so there is someone to hand off to.</p>
          <StaffAdmitBlock
            admit={builderAdmit}
            onAdmit={onAdmitBuilder}
            ready={builders.find((b) => b.id === 'agent-builder')?.admitted === true}
            idle="One click adds the Agent Builder to the factory and deploys it."
            button="Turn on the Agent Builder"
            done="The Agent Builder is deployed. Open Chat with Agent Builder when you want to talk to it."
            testId="agent-builder-admit"
            primary={step.id === activeId}
          />
          <p>The Skill Builder turns a described task into a skill an agent can adopt. Turn it on the same way.</p>
          <StaffAdmitBlock
            admit={skillAdmit}
            onAdmit={onAdmitSkillBuilder}
            ready={builders.find((b) => b.id === 'skill-builder')?.admitted === true}
            idle="One click adds the Skill Builder to the factory and deploys it."
            button="Turn on the Skill Builder"
            done="The Skill Builder is deployed. Open Chat with Skill Builder when you want to talk to it."
            testId="skill-builder-admit"
          />
        </div>
      )}
      {step.id === 'channels' && !step.locked && (
        <div className="mt-2 text-xs" data-testid="channels-panel">
          <p>People can chat with agents in the console. Connect a chat app (Slack, Discord or Buzz) later if you want one.</p>
          {builderLinks?.onOpenChannels && <button className="underline" onClick={builderLinks.onOpenChannels}>{step.done ? `Open ${screenTitle('channels')}` : 'Set up chat apps'}</button>}
        </div>
      )}
      {step.id === 'link-ids' && (
        <div className="mt-2 text-xs" data-testid="link-ids-panel">
          {!step.locked && (
            <>
              <p>Link each person's id on those channels to their factory id, if you set up a channel.</p>
              {builderLinks?.onOpenProfile && <button className="underline mr-3" onClick={builderLinks.onOpenProfile}>{screenTitle('profile')}</button>}
              {builderLinks?.onOpenIdentities && <button className="underline" onClick={builderLinks.onOpenIdentities}>{screenTitle('identities')} (admin)</button>}
            </>
          )}
        </div>
      )}
      {step.id === 'hand-off' && !step.locked && (
        <>
        <div className="mt-2 text-xs space-y-2" data-testid="handoff-panel">
          <p>Ask the Factory Manager to hand you to the Agent Builder. {HANDOFF_LIMIT}</p>
          <p>Ask it: <em>{HANDOFF_MESSAGE}</em></p>
          <ul className="space-y-1">
            {builders.map((b) => (
              <li key={b.id} data-builder={b.id} data-admitted={b.admitted}>
                <strong>{b.name}</strong>: {b.purpose}{' '}
                {b.attentionState ? (
                  <span className="text-amber-700 dark:text-amber-400" data-testid="builder-attention">
                    {b.attentionState === 'quarantined' ? 'Stopped by the factory because it kept crashing' : plainState(b.attentionState)}, so it cannot start.{' '}
                    {onOpenTriage ? <button className="underline" onClick={onOpenTriage}>Open {screenTitle('triage')} to see why</button> : `Open ${screenTitle('triage')} to see why.`}
                  </span>
                ) : b.admitted && builderLinks?.onOpenAgent ? (
                  <button className="underline" onClick={() => builderLinks.onOpenAgent?.(b.id)}>Chat with {b.name}</button>
                ) : (
                  <span className="text-slate-500">Not ready to start yet.</span>
                )}
              </li>
            ))}
          </ul>
          {builderLinks?.onOpenAgents && (
            <p>You can also add one yourself: <button className="underline" onClick={builderLinks.onOpenAgents}>Add an agent</button> on the Agents page.</p>
          )}
        </div>
        <div className="mt-2 text-xs" data-testid="first-question-panel">
          {step.blocked ? (
            <p role="alert" className="text-red-600">Chat is blocked, so this step cannot finish yet: {step.blockedCause}. The steps above still work.</p>
          ) : (
            <>
              <p>Open Chat with the Factory Manager and ask: <em>{FIRST_QUESTION}</em></p>
              {onOpenConversation && <button className={primaryBtn} onClick={onOpenConversation}>Chat with Factory Manager</button>}
            </>
          )}
        </div>
        </>
      )}
      {step.id !== 'models' && step.locked && (
        <p className="mt-2 text-xs text-slate-500">
          {state.locked ? 'Locked until the test call of the default model passes.' : 'Locked until the Factory Manager is deployed.'}
        </p>
      )}
    </>
  );

  const renderStep = (step: GuideStep, index: number, compactOptional = false) => {
    const isActive = step.id === activeId;
    const forceOpen = Boolean(step.blocked) || (step.id === 'hand-off' && builders.some((b) => b.attentionState));
    const canCollapse = Boolean(done) && step.done && !isActive && !forceOpen && !step.optional;
    const collapsed = canCollapse && !expanded[step.id];
    const frame = isActive
      ? 'bg-white dark:bg-slate-900 border-2 border-teal-600 dark:border-teal-400 rounded-xl p-4 shadow-sm'
      : collapsed
        ? 'bg-white/70 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 rounded-lg px-3 py-2'
        : compactOptional
          ? 'bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg p-3'
          : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4';
    return (
      <li
        key={step.id}
        id={`guide-step-${step.id}`}
        className={frame}
        data-step={step.id}
        data-locked={step.locked}
        data-blocked={step.blocked ? 'true' : undefined}
        data-active={isActive ? 'true' : undefined}
        data-collapsed={collapsed ? 'true' : undefined}
      >
        <div className="flex items-center gap-2 text-sm font-semibold">
          <span>{index}.</span>
          <span>{step.title}</span>
          <StepBadges step={step} state={state} admit={admit} />
          {canCollapse && (
            <button
              type="button"
              className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 underline"
              data-testid="step-details"
              aria-expanded={!collapsed}
              onClick={() => toggle(step.id)}
            >
              {collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
              {collapsed ? 'Details' : 'Hide'}
            </button>
          )}
        </div>
        {!collapsed && renderBody(step)}
      </li>
    );
  };

  const staffBanner = staffNote && (
    <div role="alert" className="text-xs rounded-lg border border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-300 p-2 flex items-center gap-2" data-testid="staff-attention" data-kind={staffNote.kind}>
      <AlertTriangle size={12} />
      <span>{staffNote.text}</span>
      {onOpenTriage && <button className="underline" data-testid="open-triage" onClick={onOpenTriage}>Open {screenTitle('triage')}</button>}
    </div>
  );

  // GAP-449: inside Get started there is one list of steps, Get started's own. The guide adds only what that list needs
  // here: a note when a factory helper needs attention, and the AI models (which hold the add-a-model window).
  if (embedded) {
    return (
      <div className="space-y-4" data-testid="setup-guide" data-embedded="true">
        {staffBanner}
        <div className="text-xs">{children}</div>
        {tour}
      </div>
    );
  }

  return (
    <div className="space-y-4" data-testid="setup-guide">
      <header className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold">{screenTitle('guide')}</h1>
          <p className="text-sm text-slate-500 mt-1">Start with a model. Later steps open after a test call to the default model passes.</p>
          {done && (
            <p className={`text-sm font-medium mt-2 ${summary.attention ? 'text-amber-700 dark:text-amber-400' : 'text-slate-700 dark:text-slate-200'}`} data-testid="guide-summary" data-attention={summary.attention ? 'true' : undefined} role="status">
              {summary.text}
            </p>
          )}
        </div>
        {onReopenTour && (
          <button
            type="button"
            className="inline-flex items-center justify-center px-3 py-2 rounded-lg bg-teal-700 text-white text-sm font-medium dark:bg-teal-500 dark:text-slate-950"
            data-testid="reopen-setup-tour"
            onClick={onReopenTour}
          >
            Show the tour again
          </button>
        )}
      </header>
      {staffBanner}
      <ol className="space-y-3">
        {required.map((step, i) => renderStep(step, i + 1))}
      </ol>
      <div id="guide-step-finley" className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 text-xs" data-testid="finley-panel">
        <p className="text-sm font-semibold">Factory helper: {agentDisplayName({ id: 'finley', name: 'Chuck Finley' })}</p>
        <p className="mt-1">{FINLEY_ABOUT} Turn him on when you want that help. This step does not need a model.</p>
        <StaffAdmitBlock
          admit={finleyAdmit}
          onAdmit={onAdmitFinley}
          ready={finleyAdmitted}
          idle="One click adds Chuck Finley to the factory and deploys him."
          button="Turn on Chuck Finley"
          done="Chuck Finley is deployed. Open Chat when you want to talk to him."
          testId="finley-admit"
        />
        {finleyAdmitted && (
          <div className="mt-3 space-y-2" data-testid="chuck-handoff-panel">
            <p>Chuck can walk you through budgets, budget approvers, and roles. He uses your privileges and does not change a budget on his own.</p>
            <p>Ask the Factory Manager: <em>{CHUCK_HANDOFF_MESSAGE}</em></p>
            {builderLinks?.onOpenAgent && (
              <button className={primaryBtn} onClick={() => builderLinks.onOpenAgent?.('finley')}>Chat with Chuck Finley</button>
            )}
          </div>
        )}
      </div>
      {optional.length > 0 && (
        <section className="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 p-3 space-y-2" data-testid="optional-steps">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-500">Optional</h2>
          <p className="text-xs text-slate-500">Channels and identity linking can wait. Chat in the console is enough to get started.</p>
          <ol className="space-y-2">
            {optional.map((step, i) => renderStep(step, required.length + i + 1, true))}
          </ol>
        </section>
      )}
      {tour}
    </div>
  );
};

interface SetupGuideProps {
  onModelsChanged?: () => void;
  /** Agent ids already in the fleet, to tell which builders exist. Prefer `agents` with state so PENDING_DEPLOY is not treated as ready. */
  agentIds?: ReadonlyArray<string>;
  /** Fleet rows with state. A house-staff agent can start only after deploy (SLEEPING or awake). */
  agents?: ReadonlyArray<StaffPresence>;
  /** Hand the admin to Chat with an agent. */
  onOpenConversation?: (agentId: string) => void;
  onOpenStudio?: () => void;
  /** E5-S1: why chat cannot work, when the cause is outside the console and control plane. Absent means chat is expected to work. */
  chatBlockedCause?: string | null;
  /** Called once the new agent is deployed, so the fleet reloads. */
  onAdmitted?: () => void;
  /** X1204: go to a screen from the tour's stops and next steps. */
  onGo?: (screen: ScreenId) => void;
  /** X1204: the manager already exists in the fleet (from persisted state), so the tour is due even after a reload. */
  managerAdmitted?: boolean;
  /** #1332: the last fleet read failed, so house-staff health is unknown. */
  fleetLoadFailed?: boolean;
  /** #1346: reopen the docked Factory Manager tour from the guide header. */
  onReopenTour?: () => void;
  /** Slice 4 (TSK-528): drawn inside Get started. */
  embedded?: boolean;
}

/** GAP-440: the guide's state and actions, so Get started's checklist buttons can do a step in place. */
export interface SetupGuideController {
  defaultModel: string | null;
  modelState: ModelStepState;
  busy: boolean;
  error: unknown;
  done: StepDone | undefined;
  managerId: string | null;
  admit: AdmitView;
  builderAdmit: AdmitView;
  skillAdmit: AdmitView;
  finleyAdmit: AdmitView;
  test: () => Promise<void>;
  runAdmit: () => Promise<void>;
  runAdmitBuilder: () => Promise<void>;
  runAdmitSkillBuilder: () => Promise<void>;
  runAdmitFinley: () => Promise<void>;
  reload: () => Promise<void>;
  /** GAP-444: the factory's listed models (null until read), so Get started knows whether a model exists. */
  models: ReadonlyArray<{ name: string; scope?: string; price?: { inputPerMTok: number; outputPerMTok: number } }> | null;
  /** GAP-444: make the offered listed model the default, then run its test call, here. GAP-449: the chosen one, else the cheapest. */
  setDefaultAndTest: (model?: string) => Promise<void>;
  /** Opens the add-a-model window in step 1. */
  openOnboard: () => void;
  /** GAP-444: true from a click on "Connect a model" until the window has opened once; a later mount never reopens it. */
  onboardRequested: boolean;
  /** GAP-444: the window opened for the request, so it is spent. */
  onboardOpened: () => void;
}

export function useSetupGuide(opts: { onAdmitted?: () => void } = {}): SetupGuideController {
  const { onAdmitted } = opts;
  const [admit, setAdmit] = useState<AdmitView>({ phase: 'idle' });
  const [managerId, setManagerId] = useState<string | null>(null);
  const [defaultModel, setDefaultModel] = useState<string | null>(null);
  const [probe, setProbe] = useState<GuideProbe | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<StepDone | undefined>(undefined);
  const [builderAdmit, setBuilderAdmit] = useState<AdmitView>({ phase: 'idle' });
  const [skillAdmit, setSkillAdmit] = useState<AdmitView>({ phase: 'idle' });
  const [finleyAdmit, setFinleyAdmit] = useState<AdmitView>({ phase: 'idle' });
  const [onboardRequested, setOnboardRequested] = useState(false);
  const [models, setModels] = useState<ReadonlyArray<{ name: string; scope?: string; price?: { inputPerMTok: number; outputPerMTok: number } }> | null>(null);

  const reload = useCallback(async () => {
    try {
      const r = await factoryApi.getModelProbe();
      setDefaultModel(r.model);
      setProbe(r.probe);
    } catch (e: any) {
      setError(e);
    }
    // GAP-444: whether any model is listed picks the model row's button; an unreadable list counts as unknown.
    try {
      setModels((await factoryApi.getDynamicModelCatalog()).models ?? []);
    } catch {
      setModels(null);
    }
  }, []);

  // ORDER: what is done and what is left. A failed read leaves it unknown, and nothing is claimed done.
  const reloadDone = useCallback(async () => {
    try {
      setDone((await factoryApi.getFirstRunSteps()).steps as StepDone);
    } catch {
      setDone(undefined);
    }
  }, []);

  useEffect(() => {
    void reload();
    void reloadDone();
  }, [reload, reloadDone]);

  const runStaffAdmit = async (
    admitCall: () => Promise<{ agentId: string; state: string }>,
    setView: (v: AdmitView) => void,
  ) => {
    setView({ phase: 'admitting' });
    const out = await admitAndDeploy(
      {
        admit: admitCall,
        deploy: (id) => factoryApi.deployAgent(id),
        getState: async (id) => (await factoryApi.getAgent(id)).state,
      },
      (p) => setView(p.phase === 'admitting' ? { phase: 'admitting' } : { phase: 'deploying', state: p.state, elapsedMs: p.elapsedMs }),
    );
    if (out.kind === 'done') {
      setView({ phase: 'done' });
      onAdmitted?.();
      void reloadDone();
    } else {
      setView({ phase: 'failed', message: out.message, next: out.next });
    }
  };

  const test = async () => {
    if (!defaultModel) return;
    setBusy(true);
    setError(null);
    try {
      await factoryApi.probeModel(defaultModel);
    } catch (e: any) {
      setError(e);
    } finally {
      await reload();
      void reloadDone();
      setBusy(false);
    }
  };

  // GAP-444: models are listed but none is the default: make the offered one the default, then run its test call.
  const setDefaultAndTest = async (chosen?: string) => {
    // GAP-449: only one of the factory's own listed models; otherwise the cheapest.
    const name = chosen && modelChoices(models).some((m) => m.name === chosen) ? chosen : defaultCandidate(models);
    if (!name) return;
    setBusy(true);
    setError(null);
    try {
      await factoryApi.setDefaultModel(name);
      await factoryApi.probeModel(name);
    } catch (e: any) {
      setError(e);
    } finally {
      await reload();
      void reloadDone();
      setBusy(false);
    }
  };

  const runAdmit = async () => {
    setAdmit({ phase: 'admitting' });
    const out = await admitAndDeploy(
      {
        admit: () => factoryApi.admitFactoryManager(),
        deploy: (id) => factoryApi.deployAgent(id),
        getState: async (id) => (await factoryApi.getAgent(id)).state,
      },
      (p) => setAdmit(p.phase === 'admitting' ? { phase: 'admitting' } : { phase: 'deploying', state: p.state, elapsedMs: p.elapsedMs }),
    );
    if (out.kind === 'done') {
      setManagerId(out.agentId);
      setAdmit({ phase: 'done' });
      onAdmitted?.();
      void reloadDone();
    } else {
      setAdmit({ phase: 'failed', message: out.message, next: out.next });
    }
  };

  return {
    defaultModel,
    modelState: modelStepState({ defaultModel, probe }),
    busy,
    error,
    done,
    managerId,
    admit,
    builderAdmit,
    skillAdmit,
    finleyAdmit,
    test,
    runAdmit,
    runAdmitBuilder: () => runStaffAdmit(() => factoryApi.admitAgentBuilder(), setBuilderAdmit),
    runAdmitSkillBuilder: () => runStaffAdmit(() => factoryApi.admitSkillBuilder(), setSkillAdmit),
    runAdmitFinley: () => runStaffAdmit(() => factoryApi.admitFinley(), setFinleyAdmit),
    reload,
    models,
    setDefaultAndTest,
    openOnboard: () => setOnboardRequested(true),
    onboardRequested,
    onboardOpened: () => setOnboardRequested(false),
  };
}

/** The guide on its own (old Setup Guide screen and tests): it keeps its own state. */
const OwnSetupGuide: React.FC<SetupGuideProps> = (props) => {
  const c = useSetupGuide({ onAdmitted: props.onAdmitted });
  return <SetupGuideBody {...props} c={c} />;
};

/** GAP-440: Get started passes its controller, so its checklist and these steps share one state. */
export const SetupGuide: React.FC<SetupGuideProps & { controller?: SetupGuideController }> = ({ controller, ...props }) =>
  controller ? <SetupGuideBody {...props} c={controller} /> : <OwnSetupGuide {...props} />;

const SetupGuideBody: React.FC<SetupGuideProps & { c: SetupGuideController }> = ({ c, onModelsChanged, agentIds = [], agents, onOpenConversation, onOpenStudio, chatBlockedCause, onGo, managerAdmitted = false, fleetLoadFailed = false, onReopenTour, embedded = false }) => {
  const fleet: ReadonlyArray<StaffPresence> = agents ?? agentIds;
  const attention = staffAttention(fleet);
  const managerId = c.managerId;
  // The add-a-model window lives inside ExecutiveOfficeView and is not portaled, so a closed disclosure hides it.
  const [modelsOpen, setModelsOpen] = useState(false);
  useEffect(() => {
    if (c.onboardRequested) setModelsOpen(true);
  }, [c.onboardRequested]);
  return (
    <>
      {c.error ? <ErrorBanner error={c.error} className="mb-2" /> : null}
      <GuideSteps
        state={c.modelState}
        busy={c.busy}
        onTest={c.test}
        admit={c.admit}
        onAdmit={c.runAdmit}
        chatBlockedCause={chatBlockedCause}
        builders={builderOffers(fleet)}
        builderLinks={{ onOpenStudio, onOpenAgents: onGo ? () => onGo('fleet') : undefined, onOpenAgent: onOpenConversation, onOpenProfile: onGo ? () => onGo('profile') : undefined, onOpenIdentities: onGo ? () => onGo('identities') : undefined, onOpenChannels: onGo ? () => onGo('channels') : undefined }}
        done={setupDone(c.done, fleet)}
        onAdmitBuilder={c.runAdmitBuilder}
        builderAdmit={c.builderAdmit}
        onAdmitSkillBuilder={c.runAdmitSkillBuilder}
        skillAdmit={c.skillAdmit}
        onAdmitFinley={c.runAdmitFinley}
        finleyAdmit={c.finleyAdmit}
        finleyAdmitted={staffCanStart(fleet, 'finley')}
        attention={attention}
        staffHealthUnknown={fleetLoadFailed}
        onOpenTriage={onGo ? () => onGo('triage') : undefined}
        onReopenTour={onReopenTour}
        embedded={embedded}
        onOpenConversation={onOpenConversation && (managerId || managerAdmitted) ? () => onOpenConversation(managerId ?? ADMITTED_AGENT_ID) : undefined}
      >
        <Disclosure label="AI models" open={modelsOpen} onToggle={setModelsOpen} testId="get-started-models">
        <ExecutiveOfficeView
          openOnboard={c.onboardRequested}
          onOnboardOpened={c.onboardOpened}
          openWhenEmpty={false}
          defaultModel={c.defaultModel}
          onCatalogChanged={() => {
            void c.reload();
            onModelsChanged?.();
          }}
        />
        </Disclosure>
      </GuideSteps>
    </>
  );
};
