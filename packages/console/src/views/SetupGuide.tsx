import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle, Lock, AlertTriangle, Play } from 'lucide-react';
import { factoryApi } from '../api/client.js';
import { SetupTour, useTourFlags } from './FirstSignInTour.js';
import { setupTourDue } from './tour-model.js';
import { CHANNEL_STEP_TITLE, channelStepDone } from './channels-model.js';
import type { ScreenId } from '../components/Sidebar.js';
import { ExecutiveOfficeView } from './ExecutiveOfficeView.js';
import {
  FIRST_QUESTION,
  HANDOFF_LIMIT,
  HANDOFF_MESSAGE,
  admitAndDeploy,
  builderOffers,
  guideSteps,
  modelStepState,
  type BuilderOffer,
  type GuideProbe,
  type ModelStepState,
} from './setup-guide-model.js';

export type AdmitView =
  | { phase: 'idle' }
  | { phase: 'admitting' }
  | { phase: 'deploying'; state?: string; elapsedMs: number }
  | { phase: 'failed'; message: string; next: string }
  | { phase: 'done' };

export type BuilderLinks = { onOpenStudio?: () => void; onOpenAgent?: (id: string) => void };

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
  /** CH-CONSOLE: the "Set up a channel" step. Shown when given; done comes from the readiness row `channels configured`. */
  channelStep?: { done: boolean; onOpen?: () => void };
}> = ({ channelStep, state, busy, onTest, children, admit = { phase: 'idle' }, onAdmit, chatBlockedCause, builders = builderOffers([]), builderLinks, onOpenConversation, tour, onReopenTour }) => {
  const steps = guideSteps(state, { admitted: admit.phase === 'done', chatBlockedCause });
  const stale = state.status === 'stale';
  const working = admit.phase === 'admitting' || admit.phase === 'deploying';
  const btn = 'mt-2 inline-flex items-center gap-1 px-3 py-1 rounded bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 disabled:opacity-50';
  return (
    <div className="space-y-4" data-testid="setup-guide">
      <header>
        <h1 className="text-xl font-semibold">Set up your factory</h1>
        <p className="text-xs text-slate-500 mt-1">Start with a model. The next steps open once a test call to the default model has passed.</p>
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
              {step.id === 'model' && state.status === 'passed' && (
                <span className="inline-flex items-center gap-1 text-xs text-emerald-600"><CheckCircle size={12} /> Passed</span>
              )}
              {step.id === 'model' && stale && (
                <span className="inline-flex items-center gap-1 text-xs text-amber-600"><AlertTriangle size={12} /> Stale</span>
              )}
              {step.id === 'admit-agent' && admit.phase === 'done' && (
                <span className="inline-flex items-center gap-1 text-xs text-emerald-600"><CheckCircle size={12} /> Ready</span>
              )}
            </div>
            {step.id === 'model' && (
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
            {step.id === 'admit-agent' && !step.locked && (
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
            {step.id === 'handoff' && !step.locked && (
              <div className="mt-2 text-xs space-y-2" data-testid="handoff-panel">
                <p>The Factory Manager hands you to the builders. {HANDOFF_LIMIT}</p>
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
            )}
            {step.id === 'first-question' && !step.locked && (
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
            )}
            {step.id !== 'model' && step.locked && (
              <p className="mt-2 text-xs text-slate-500">
                {state.locked ? 'Locked until the test call of the default model passes.' : 'Locked until the Factory Manager is deployed.'}
              </p>
            )}
          </li>
        ))}
      </ol>
      {channelStep && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 text-sm" data-step="channels" data-done={channelStep.done}>
          <div className="flex items-center gap-2 font-semibold">
            <span>{CHANNEL_STEP_TITLE}</span>
            {channelStep.done && <span className="inline-flex items-center gap-1 text-xs text-emerald-600"><CheckCircle size={12} /> Done</span>}
          </div>
          <p className="mt-2 text-xs">Agents talk to people through a channel such as Slack or Discord.</p>
          {channelStep.onOpen && <button className={`${btn} mt-2`} onClick={channelStep.onOpen}>{channelStep.done ? 'Open Channels' : 'Set up a channel'}</button>}
        </div>
      )}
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

  const [channelDone, setChannelDone] = useState(false);
  useEffect(() => {
    // A failed read leaves the step not done: never a false "done".
    void Promise.all([factoryApi.getReadiness().catch(() => null), factoryApi.listChannels().catch(() => null)]).then(([r, c]) =>
      setChannelDone(channelStepDone(r?.rows, c ? c.length : null)),
    );
  }, []);

  const reload = useCallback(async () => {
    try {
      const r = await factoryApi.getModelProbe();
      setDefaultModel(r.model);
      setProbe(r.probe);
    } catch (e: any) {
      setError(e.message);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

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
        builderLinks={{ onOpenStudio, onOpenAgent: onOpenConversation }}
        channelStep={{ done: channelDone, onOpen: onGo ? () => onGo('channels') : undefined }}
        onReopenTour={() => {
          setClosed(false);
          setReopened(true);
        }}
        tour={
          setupTourDue({ managerAdmitted, admitDone: admit.phase === 'done', seen: flags ? flags.setup : null, reopened, closed })
            // No onVisit here on purpose: leaving the guide screen would unmount the tour and lose its place, so every step is a plain Next.
            ? <SetupTour onGo={onGo} onDone={closeTour} onSkip={closeTour} />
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
