import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle, Lock, AlertTriangle, Play } from 'lucide-react';
import { factoryApi } from '../api/client.js';
import { ErrorBanner } from '../components/ErrorBanner.js';
import { SetupTour, useTourFlags } from './FirstSignInTour.js';
import { setupTourDue } from './tour-model.js';
import type { ScreenId } from '../components/Sidebar.js';
import { ExecutiveOfficeView } from './ExecutiveOfficeView.js';
import {
  CHUCK_HANDOFF_MESSAGE,
  FIRST_QUESTION,
  HANDOFF_LIMIT,
  HANDOFF_MESSAGE,
  admitAndDeploy,
  builderOffers,
  guideSteps,
  guideSummary,
  modelStepState,
  staffAttention,
  staffHealthNote,
  staffCanStart,
  type BuilderOffer,
  type GuideProbe,
  type GuideStepId,
  type ModelStepState,
  type StaffAttention,
  type StaffPresence,
} from './setup-guide-model.js';
import { screenTitle } from '../copy/screen-names.js';

export type AdmitView =
  | { phase: 'idle' }
  | { phase: 'admitting' }
  | { phase: 'deploying'; state?: string; elapsedMs: number }
  | { phase: 'failed'; message: string; next: string }
  | { phase: 'done' };

export type BuilderLinks = { onOpenStudio?: () => void; onOpenAgent?: (id: string) => void; onOpenProfile?: () => void; onOpenIdentities?: () => void; onOpenChannels?: () => void };

export type StepDone = Partial<Record<GuideStepId, boolean>>;

const staffWorking = (admit: AdmitView) => admit.phase === 'admitting' || admit.phase === 'deploying';

/** Progress and retry for one house-staff admit-and-deploy, matching the Factory Manager action. */
const StaffAdmitBlock: React.FC<{
  admit: AdmitView;
  onAdmit?: () => void;
  ready: boolean;
  idle: string;
  button: string;
  done: string;
  testId: string;
}> = ({ admit, onAdmit, ready, idle, button, done, testId }) => {
  const working = staffWorking(admit);
  const btn = 'mt-2 inline-flex items-center gap-1 px-3 py-1 rounded bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 disabled:opacity-50';
  const finished = ready || admit.phase === 'done';
  return (
    <div data-testid={testId}>
      {admit.phase === 'idle' && !finished && <p>{idle}</p>}
      {admit.phase === 'admitting' && <p role="status">Admitting...</p>}
      {admit.phase === 'deploying' && (
        <p role="status" data-testid={`${testId}-deploy-progress`}>
          Deploying. This can take a few minutes; you can leave this page open. State: {admit.state ?? 'checking'}, {Math.round(admit.elapsedMs / 1000)}s so far.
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

/** E5-S8, E5-S10: the drawn steps. Pure, so a test can render it for each state. */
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
  /** X1204: the tour and next steps after the last step, when there is one to show. */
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
}> = ({ state, busy, onTest, children, admit = { phase: 'idle' }, onAdmit, chatBlockedCause, builders = builderOffers([]), builderLinks, onOpenConversation, tour, onReopenTour, done, onAdmitBuilder, builderAdmit = { phase: 'idle' }, onAdmitSkillBuilder, skillAdmit = { phase: 'idle' }, onAdmitFinley, finleyAdmit = { phase: 'idle' }, finleyAdmitted = false, attention = [], staffHealthUnknown = false, onOpenTriage }) => {
  const steps = guideSteps(state, { admitted: admit.phase === 'done' || done?.['manager-model'] === true, chatBlockedCause, done });
  const summary = guideSummary(steps, attention, staffHealthUnknown);
  const staffNote = staffHealthNote(attention, staffHealthUnknown);
  const stale = state.status === 'stale';
  const working = admit.phase === 'admitting' || admit.phase === 'deploying';
  const btn = 'mt-2 inline-flex items-center gap-1 px-3 py-1 rounded bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 disabled:opacity-50';
  return (
    <div className="space-y-4" data-testid="setup-guide">
      <header>
        <h1 className="text-xl font-semibold">{screenTitle('guide')}</h1>
        <p className="text-xs text-slate-500 mt-1">Start with a model. The next steps open once a test call to the default model has passed.</p>
        {done && (
          <p className={`text-xs font-medium mt-1 ${summary.attention ? 'text-amber-700 dark:text-amber-400' : ''}`} data-testid="guide-summary" data-attention={summary.attention ? 'true' : undefined} role="status">
            {summary.text}
          </p>
        )}
        {staffNote && (
          <div role="alert" className="mt-2 text-xs rounded-lg border border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-300 p-2 flex items-center gap-2" data-testid="staff-attention" data-kind={staffNote.kind}>
            <AlertTriangle size={12} />
            <span>{staffNote.text}</span>
            {onOpenTriage && <button className="underline" data-testid="open-triage" onClick={onOpenTriage}>Open Triage</button>}
          </div>
        )}
        {onReopenTour && <button className="text-xs underline mt-1" data-testid="reopen-setup-tour" onClick={onReopenTour}>Show the tour</button>}
      </header>
      <ol className="space-y-3">
        {steps.map((step, i) => (
          <li key={step.id} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4" data-step={step.id} data-locked={step.locked} data-blocked={step.blocked ? 'true' : undefined}>
            <div className="flex items-center gap-2 text-sm font-semibold">
              <span>{i + 1}.</span>
              <span>{step.title}</span>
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
              {step.id === 'models' && stale && (
                <span className="inline-flex items-center gap-1 text-xs text-amber-600"><AlertTriangle size={12} /> Stale</span>
              )}
              {step.id === 'manager-model' && admit.phase === 'done' && !step.done && (
                <span className="inline-flex items-center gap-1 text-xs text-emerald-600"><CheckCircle size={12} /> Ready</span>
              )}
            </div>
            {step.id === 'models' && (
              <div className="mt-2 text-xs">
                <p>{state.message}</p>
                {state.status !== 'no_default' && onTest && (
                  <button className={btn} disabled={busy} onClick={onTest}>
                    <Play size={12} /> {busy ? 'Testing...' : 'Run a test call'}
                  </button>
                )}
                <div className="mt-4">{children}</div>
              </div>
            )}
            {step.id === 'manager-model' && !step.locked && (
              <div className="mt-2 text-xs" data-testid="admit-panel">
                {admit.phase === 'idle' && <p>One action admits the Factory Manager, which carries no budget, and deploys it. The deploy can take a few minutes.</p>}
                {admit.phase === 'admitting' && <p role="status">Admitting the Factory Manager...</p>}
                {admit.phase === 'deploying' && (
                  <p role="status" data-testid="deploy-progress">
                    Deploying. This can take a few minutes; you can leave this page open. State: {admit.state ?? 'checking'}, {Math.round(admit.elapsedMs / 1000)}s so far.
                  </p>
                )}
                {admit.phase === 'done' && <p role="status">The Factory Manager is deployed and asleep until someone talks to it.</p>}
                {admit.phase === 'failed' && (
                  <div role="alert" className="text-red-600" data-testid="admit-failed">
                    <p>{admit.message}</p>
                    <p className="mt-1 text-slate-700 dark:text-slate-300">Next: {admit.next}</p>
                  </div>
                )}
                {(admit.phase === 'idle' || admit.phase === 'failed') && onAdmit && (
                  <button className={btn} disabled={working} onClick={onAdmit}>
                    {admit.phase === 'failed' ? 'Try again' : 'Admit and deploy the Factory Manager'}
                  </button>
                )}
              </div>
            )}
            {step.id === 'agent-builder' && !step.locked && (
              <div className="mt-2 text-xs space-y-3" data-testid="agent-builder-panel">
                <p>The Agent Builder interviews a person and drafts, tests and publishes a new agent. Admit and deploy it now so there is someone to hand off to at the end. The deploy can take a few minutes.</p>
                <StaffAdmitBlock
                  admit={builderAdmit}
                  onAdmit={onAdmitBuilder}
                  ready={builders.find((b) => b.id === 'agent-builder')?.admitted === true}
                  idle="One action admits the Agent Builder, which carries no budget, and deploys it."
                  button="Admit and deploy the Agent Builder"
                  done="The Agent Builder is deployed and asleep until someone talks to it."
                  testId="agent-builder-admit"
                />
                <p>The Skill Builder turns a described task into a skill an agent can adopt. Admit and deploy it the same way.</p>
                <StaffAdmitBlock
                  admit={skillAdmit}
                  onAdmit={onAdmitSkillBuilder}
                  ready={builders.find((b) => b.id === 'skill-builder')?.admitted === true}
                  idle="One action admits the Skill Builder, which carries no budget, and deploys it."
                  button="Admit and deploy the Skill Builder"
                  done="The Skill Builder is deployed and asleep until someone talks to it."
                  testId="skill-builder-admit"
                />
              </div>
            )}
            {step.id === 'channels' && !step.locked && (
              <div className="mt-2 text-xs" data-testid="channels-panel">
                <p>Optional. People can chat with agents in the console web interface. Set up a channel later if you want Slack, Discord or Buzz. A new factory has none, and nobody can link a channel account until one exists.</p>
                {builderLinks?.onOpenChannels && <button className="underline" onClick={builderLinks.onOpenChannels}>{step.done ? 'Open Channels' : 'Set up a channel'}</button>}
              </div>
            )}
            {step.id === 'link-ids' && (
              <div className="mt-2 text-xs" data-testid="link-ids-panel">
                {!step.locked && (
                  <>
                    <p>Optional. Link each person's id on those channels to their factory id, if you set up a channel.</p>
                    {builderLinks?.onOpenProfile && <button className="underline mr-3" onClick={builderLinks.onOpenProfile}>Your Profile</button>}
                    {builderLinks?.onOpenIdentities && <button className="underline" onClick={builderLinks.onOpenIdentities}>Identities page (admin)</button>}
                  </>
                )}
              </div>
            )}
            {step.id === 'hand-off' && !step.locked && (
              <>
              <div className="mt-2 text-xs space-y-2" data-testid="handoff-panel">
                <p>Last step: the Factory Manager hands you to the Agent Builder. {HANDOFF_LIMIT}</p>
                <p>Ask it: <em>{HANDOFF_MESSAGE}</em></p>
                <ul className="space-y-1">
                  {builders.map((b) => (
                    <li key={b.id} data-builder={b.id} data-admitted={b.admitted}>
                      <strong>{b.name}</strong>: {b.purpose}{' '}
                      {b.attentionState ? (
                        <span className="text-amber-700 dark:text-amber-400" data-testid="builder-attention">
                          {b.attentionState === 'quarantined' ? 'Quarantined by the crash-loop watchdog' : `In ${b.attentionState}`}, so it cannot start.{' '}
                          {onOpenTriage ? <button className="underline" onClick={onOpenTriage}>Open Triage to see why</button> : 'Open Triage to see why.'}
                        </span>
                      ) : b.admitted && builderLinks?.onOpenAgent ? (
                        <button className="underline" onClick={() => builderLinks.onOpenAgent?.(b.id)}>Open its Conversation tab</button>
                      ) : (
                        <span className="text-slate-500">Not ready to start yet.</span>
                      )}
                    </li>
                  ))}
                </ul>
                {builderLinks?.onOpenStudio && (
                  <p>Or add an agent yourself: <button className="underline" onClick={builderLinks.onOpenStudio}>{screenTitle('studio')}</button>.</p>
                )}
              </div>
              <div className="mt-2 text-xs" data-testid="first-question-panel">
                {step.blocked ? (
                  <p role="alert" className="text-red-600">Chat is blocked, so this step cannot finish yet: {step.blockedCause}. The steps above still work.</p>
                ) : (
                  <>
                    <p>Open the Conversation tab of the Factory Manager and ask: <em>{FIRST_QUESTION}</em></p>
                    {onOpenConversation && <button className={btn} onClick={onOpenConversation}>Open the Conversation tab</button>}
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
          </li>
        ))}
      </ol>
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 text-xs" data-testid="finley-panel">
        <p className="text-sm font-semibold">Chuck Finley</p>
        <p className="mt-1">Chuck is house staff. Admit and deploy him so he can read this factory&apos;s cloud bill and each agent&apos;s spend against its budget. His weekly model-rate job is on by default. This step does not need a model. The deploy can take a few minutes.</p>
        <StaffAdmitBlock
          admit={finleyAdmit}
          onAdmit={onAdmitFinley}
          ready={finleyAdmitted}
          idle="One action admits Chuck Finley, who carries no budget, and deploys him."
          button="Admit and deploy Chuck Finley"
          done="Chuck Finley is deployed and asleep until someone talks to him."
          testId="finley-admit"
        />
        {finleyAdmitted && (
          <div className="mt-3 space-y-2" data-testid="chuck-handoff-panel">
            <p>After house staff is set up, Chuck takes over the guide for budgets, budget approvers, and roles. He uses the same setup actions as the Factory Manager, acting with your privileges. He does not change a budget on his own authority.</p>
            <p>Ask the Factory Manager: <em>{CHUCK_HANDOFF_MESSAGE}</em></p>
            {builderLinks?.onOpenAgent && (
              <button className="underline" onClick={() => builderLinks.onOpenAgent?.('finley')}>Open Chuck Finley&apos;s Conversation tab</button>
            )}
          </div>
        )}
      </div>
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
  /** Hand the admin to the Conversation tab of an agent. */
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
}

export const SetupGuide: React.FC<SetupGuideProps> = ({ onModelsChanged, agentIds = [], agents, onOpenConversation, onOpenStudio, chatBlockedCause, onAdmitted, onGo, managerAdmitted = false, fleetLoadFailed = false }) => {
  const fleet: ReadonlyArray<StaffPresence> = agents ?? agentIds;
  const attention = staffAttention(fleet);
  const { flags, mark } = useTourFlags();
  const [reopened, setReopened] = useState(false);
  const [closed, setClosed] = useState(false);
  const closeTour = () => {
    setReopened(false);
    setClosed(true);
    void mark({ setup: true });
  };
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

  const reload = useCallback(async () => {
    try {
      const r = await factoryApi.getModelProbe();
      setDefaultModel(r.model);
      setProbe(r.probe);
    } catch (e: any) {
      setError(e);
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
    admit: () => Promise<{ agentId: string; state: string }>,
    setView: (v: AdmitView) => void,
  ) => {
    setView({ phase: 'admitting' });
    const out = await admitAndDeploy(
      {
        admit,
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

  const runAdmitBuilder = () => runStaffAdmit(() => factoryApi.admitAgentBuilder(), setBuilderAdmit);
  const runAdmitSkillBuilder = () => runStaffAdmit(() => factoryApi.admitSkillBuilder(), setSkillAdmit);
  const runAdmitFinley = () => runStaffAdmit(() => factoryApi.admitFinley(), setFinleyAdmit);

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

  return (
    <>
      {error ? <ErrorBanner error={error} className="mb-2" /> : null}
      <GuideSteps
        state={modelStepState({ defaultModel, probe })}
        busy={busy}
        onTest={test}
        admit={admit}
        onAdmit={runAdmit}
        chatBlockedCause={chatBlockedCause}
        builders={builderOffers(fleet)}
        builderLinks={{ onOpenStudio, onOpenAgent: onOpenConversation, onOpenProfile: onGo ? () => onGo('profile') : undefined, onOpenIdentities: onGo ? () => onGo('identities') : undefined, onOpenChannels: onGo ? () => onGo('channels') : undefined }}
        done={done}
        onAdmitBuilder={runAdmitBuilder}
        builderAdmit={builderAdmit}
        onAdmitSkillBuilder={runAdmitSkillBuilder}
        skillAdmit={skillAdmit}
        onAdmitFinley={runAdmitFinley}
        finleyAdmit={finleyAdmit}
        finleyAdmitted={staffCanStart(fleet, 'finley')}
        attention={attention}
        staffHealthUnknown={fleetLoadFailed}
        onOpenTriage={onGo ? () => onGo('triage') : undefined}
        onReopenTour={() => {
          setClosed(false);
          setReopened(true);
        }}
        tour={
          setupTourDue({ managerAdmitted, admitDone: admit.phase === 'done', seen: flags ? flags.setup : null, reopened, closed })
            // No onVisit here on purpose: leaving the guide screen would unmount the tour and lose its place, so every step is a plain Next.
            ? <SetupTour done={done} attention={attention} staffHealthUnknown={fleetLoadFailed} onGo={onGo} onDone={closeTour} onSkip={closeTour} />
            : undefined
        }
        onOpenConversation={managerId && onOpenConversation ? () => onOpenConversation(managerId) : undefined}
      >
        <ExecutiveOfficeView
          onCatalogChanged={() => {
            void reload();
            onModelsChanged?.();
          }}
        />
      </GuideSteps>
    </>
  );
};
