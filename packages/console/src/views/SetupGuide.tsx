import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle, Lock, AlertTriangle, Play } from 'lucide-react';
import { factoryApi } from '../api/client.js';
import { ExecutiveOfficeView } from './ExecutiveOfficeView.js';
import { guideSteps, modelStepState, type GuideProbe, type ModelStepState } from './setup-guide-model.js';

/** E5-S8: the drawn steps. Pure, so a test can render it for each state. */
export const GuideSteps: React.FC<{ state: ModelStepState; busy?: boolean; onTest?: () => void; children?: React.ReactNode }> = ({ state, busy, onTest, children }) => {
  const steps = guideSteps(state);
  const stale = state.status === 'stale';
  return (
    <div className="space-y-4" data-testid="setup-guide">
      <header>
        <h1 className="text-xl font-semibold">Set up your factory</h1>
        <p className="text-xs text-slate-500 mt-1">Start with a model. The next steps open once a test call to the default model has passed.</p>
      </header>
      <ol className="space-y-3">
        {steps.map((step, i) => (
          <li key={step.id} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4" data-step={step.id} data-locked={step.locked}>
            <div className="flex items-center gap-2 text-sm font-semibold">
              <span>{i + 1}.</span>
              <span>{step.title}</span>
              {step.locked && (
                <span className="inline-flex items-center gap-1 text-xs text-slate-500"><Lock size={12} /> Locked</span>
              )}
              {step.id === 'model' && state.status === 'passed' && (
                <span className="inline-flex items-center gap-1 text-xs text-emerald-600"><CheckCircle size={12} /> Passed</span>
              )}
              {step.id === 'model' && stale && (
                <span className="inline-flex items-center gap-1 text-xs text-amber-600"><AlertTriangle size={12} /> Stale</span>
              )}
            </div>
            {step.id === 'model' && (
              <div className="mt-2 text-xs">
                <p>{state.message}</p>
                {state.status !== 'no_default' && onTest && (
                  <button className="mt-2 inline-flex items-center gap-1 px-3 py-1 rounded bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 disabled:opacity-50" disabled={busy} onClick={onTest}>
                    <Play size={12} /> {busy ? 'Testing...' : 'Run a test call'}
                  </button>
                )}
                <div className="mt-4">{children}</div>
              </div>
            )}
            {step.id !== 'model' && step.locked && (
              <p className="mt-2 text-xs text-slate-500">Locked until the test call of the default model passes.</p>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
};

interface SetupGuideProps {
  onOpenFleet?: () => void;
  onModelsChanged?: () => void;
}

export const SetupGuide: React.FC<SetupGuideProps> = ({ onModelsChanged }) => {
  const [defaultModel, setDefaultModel] = useState<string | null>(null);
  const [probe, setProbe] = useState<GuideProbe | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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

  return (
    <>
      {error && <p className="text-xs text-red-600 mb-2">{error}</p>}
      <GuideSteps state={modelStepState({ defaultModel, probe })} busy={busy} onTest={test}>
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
