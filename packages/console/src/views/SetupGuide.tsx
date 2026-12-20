import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle, Lock, AlertTriangle, Play } from 'lucide-react';
import { factoryApi } from '../api/client.js';
import { SetupTour, useTourFlags } from './FirstSignInTour.js';
import { setupTourDue } from './tour-model.js';
import type { ScreenId } from '../components/Sidebar.js';
import { ExecutiveOfficeView } from './ExecutiveOfficeView.js';
import {
  FIRST_QUESTION,
  HANDOFF_LIMIT,
  HANDOFF_MESSAGE,
  admitAndDeploy,
  admitFailure,
  type CallError,
  builderOffers,
  guideSteps,
  guideSummary,
  modelStepState,
  type BuilderOffer,
  type GuideProbe,
  type GuideStepId,
  type ModelStepState,
} from './setup-guide-model.js';

export type AdmitView =
  | { phase: 'idle' }
  | { phase: 'admitting' }
  | { phase: 'deploying'; state?: string; elapsedMs: number }
  | { phase: 'failed'; message: string; next: string }
  | { phase: 'done' };

export type BuilderLinks = { onOpenStudio?: () => void; onOpenAgent?: (id: string) => void; onOpenProfile?: () => void; onOpenIdentities?: () => void; onOpenChannels?: () => void };

export type StepDone = Partial<Record<GuideStepId, boolean>>;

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
}> = ({ state, busy, onTest, children, admit = { phase: 'idle' }, onAdmit, chatBlockedCause, builders = builderOffers([]), builderLinks, onOpenConversation, tour, onReopenTour, done, onAdmitBuilder, builderAdmit = { phase: 'idle' }, onAdmitSkillBuilder, skillAdmit = { phase: 'idle' }, onAdmitFinley, finleyAdmit = { phase: 'idle' }, finleyAdmitted = false }) => {
  const steps = guideSteps(state, { admitted: admit.phase === 'done' || done?.['manager-model'] === true, chatBlockedCause, done });
  const summary = guideSummary(steps);
  const stale = state.status === 'stale';
  const working = admit.phase === 'admitting' || admit.phase === 'deploying';
  const btn = 'mt-2 inline-flex items-center gap-1 px-3 py-1 rounded bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 disabled:opacity-50';
  return (
    <div className="space-y-4" data-testid="setup-guide">
      <header>
        <h1 className="text-xl font-semibold">Set up your factory</h1>
        <p className="text-xs text-slate-500 mt-1">Start with a model. The next steps open once a test call to the default model has passed.</p>
        {done && <p className="text-xs font-medium mt-1" data-testid="guide-summary" role="status">{summary.text}</p>}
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
              <div className="mt-2 text-xs" data-testid="agent-builder-panel">
                <p>The Agent Builder interviews a person and drafts, tests and publishes a new agent. Admit it now so there is someone to hand off to at the end.</p>
                {builderAdmit.phase === 'failed' && <p role="alert" className="text-red-600">{builderAdmit.message} Next: {builderAdmit.next}</p>}
                {!step.done && onAdmitBuilder && <button className={btn} onClick={onAdmitBuilder}>Admit the Agent Builder</button>}
                {skillAdmit.phase === 'failed' && <p role="alert" className="text-red-600">{skillAdmit.message} Next: {skillAdmit.next}</p>}
                {onAdmitSkillBuilder && <button className={btn} onClick={onAdmitSkillBuilder}>Admit the Skill Builder</button>}
              </div>
            )}
            {step.id === 'channels' && !step.locked && (
              <div className="mt-2 text-xs" data-testid="channels-panel">
                <p>Set up at least one channel, such as Slack or Discord, to engage agents through. A new factory has none, and nobody can link their account until one exists.</p>
                {builderLinks?.onOpenChannels && <button className="underline" onClick={builderLinks.onOpenChannels}>{step.done ? 'Open Channels' : 'Set up a channel'}</button>}
              </div>
            )}
            {step.id === 'link-ids' && (
              <div className="mt-2 text-xs" data-testid="link-ids-panel">
                {!step.locked && (
                  <>
                    <p>Link each person's id on those channels to their factory id.</p>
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
                      {b.admitted && builderLinks?.onOpenAgent ? (
                        <button className="underline" onClick={() => builderLinks.onOpenAgent?.(b.id)}>Open its Conversation tab</button>
                      ) : (
                        <span className="text-slate-500">Not admitted yet.</span>
                      )}
                    </li>
                  ))}
                </ul>
                {builderLinks?.onOpenStudio && (
                  <p>What exists today: <button className="underline" onClick={builderLinks.onOpenStudio}>Cartridge Studio</button> to build an agent by hand.</p>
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
        <p className="mt-1">Chuck is house staff. Admit him so he can read this factory&apos;s cloud bill and each agent&apos;s spend against its budget. His weekly model-rate job is on by default. This step does not need a model.</p>
        {finleyAdmitted || finleyAdmit.phase === 'done' ? (
          <p role="status">Chuck Finley is admitted.</p>
        ) : (
          <>
            {finleyAdmit.phase === 'failed' && <p role="alert" className="text-red-600">{finleyAdmit.message} Next: {finleyAdmit.next}</p>}
            {onAdmitFinley && <button className={btn} onClick={onAdmitFinley}>Admit Chuck Finley</button>}
          </>
        )}
      </div>
      {tour}
    </div>
  );
};

interface SetupGuideProps {
  onModelsChanged?: () => void;
  /** Agent ids already in the fleet, to tell which builders exist. */
  agentIds?: ReadonlyArray<string>;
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
}

export const SetupGuide: React.FC<SetupGuideProps> = ({ onModelsChanged, agentIds = [], onOpenConversation, onOpenStudio, chatBlockedCause, onAdmitted, onGo, managerAdmitted = false }) => {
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
  const [error, setError] = useState<string | null>(null);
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
      setError(e.message);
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

  const runAdmitBuilder = async () => {
    setBuilderAdmit({ phase: 'admitting' });
    try {
      await factoryApi.admitAgentBuilder();
      setBuilderAdmit({ phase: 'done' });
      onAdmitted?.();
    } catch (e) {
      const f = admitFailure(e as CallError);
      setBuilderAdmit({ phase: 'failed', message: f.message, next: f.next });
    }
    await reloadDone();
  };

  const runAdmitSkillBuilder = async () => {
    setSkillAdmit({ phase: 'admitting' });
    try {
      await factoryApi.admitSkillBuilder();
      setSkillAdmit({ phase: 'done' });
      onAdmitted?.();
    } catch (e) {
      const f = admitFailure(e as CallError);
      setSkillAdmit({ phase: 'failed', message: f.message, next: f.next });
    }
    await reloadDone();
  };

  const runAdmitFinley = async () => {
    setFinleyAdmit({ phase: 'admitting' });
    try {
      await factoryApi.admitFinley();
      setFinleyAdmit({ phase: 'done' });
      onAdmitted?.();
    } catch (e) {
      const f = admitFailure(e as CallError);
      setFinleyAdmit({ phase: 'failed', message: f.message, next: f.next });
    }
  };

  const test = async () => {
    if (!defaultModel) return;
    setBusy(true);
    setError(null);
    try {
      await factoryApi.probeModel(defaultModel);
    } catch (e: any) {
      setError(e.message);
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
      {error && <p className="text-xs text-red-600 mb-2">{error}</p>}
      <GuideSteps
        state={modelStepState({ defaultModel, probe })}
        busy={busy}
        onTest={test}
        admit={admit}
        onAdmit={runAdmit}
        chatBlockedCause={chatBlockedCause}
        builders={builderOffers(agentIds)}
        builderLinks={{ onOpenStudio, onOpenAgent: onOpenConversation, onOpenProfile: onGo ? () => onGo('profile') : undefined, onOpenIdentities: onGo ? () => onGo('identities') : undefined, onOpenChannels: onGo ? () => onGo('channels') : undefined }}
        done={done}
        onAdmitBuilder={runAdmitBuilder}
        builderAdmit={builderAdmit}
        onAdmitSkillBuilder={runAdmitSkillBuilder}
        skillAdmit={skillAdmit}
        onAdmitFinley={runAdmitFinley}
        finleyAdmit={finleyAdmit}
        finleyAdmitted={agentIds.includes('finley')}
        onReopenTour={() => {
          setClosed(false);
          setReopened(true);
        }}
        tour={
          setupTourDue({ managerAdmitted, admitDone: admit.phase === 'done', seen: flags ? flags.setup : null, reopened, closed })
            // No onVisit here on purpose: leaving the guide screen would unmount the tour and lose its place, so every step is a plain Next.
            ? <SetupTour done={done} onGo={onGo} onDone={closeTour} onSkip={closeTour} />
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
