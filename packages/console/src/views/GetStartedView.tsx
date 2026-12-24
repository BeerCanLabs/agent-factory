import React, { useEffect, useState } from 'react';
import { CheckCircle, Circle } from 'lucide-react';
import { factoryApi, type ReadinessRead } from '../api/client.js';
import { screenTitle } from '../copy/screen-names.js';
import { SetupGuide, useSetupGuide, type AdmitView, type SetupGuideController } from './SetupGuide.js';
import type { StaffPresence } from './setup-guide-model.js';
import { defaultCandidate, factoryChecks, getStartedProgress, getStartedRows, modelKind, type GetStartedDo, type GetStartedRow, type GetStartedTarget } from './get-started-model.js';

const btn = 'px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800';
const primary = 'px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold';

/** The checklist and the factory checks. Pure props, so a test can draw every state. */
export const GetStartedPanel: React.FC<{
  rows: ReadonlyArray<GetStartedRow>;
  readiness?: ReadinessRead | null;
  onAct: (target: GetStartedTarget) => void;
  onReopenTour?: () => void;
  /** GAP-440: a step being done in place, by row id, with what the button says meanwhile ("Turning on..."). */
  working?: Partial<Record<string, string>>;
  children?: React.ReactNode;
}> = ({ rows, readiness, onAct, onReopenTour, working = {}, children }) => {
  const progress = getStartedProgress(rows);
  const { checks, notChecked } = factoryChecks(readiness);
  const failing = checks.filter((c) => !c.ok).length;
  return (
    <div className="space-y-5 max-w-4xl" data-testid="get-started" data-all-set={progress.allSet ? 'true' : undefined}>
      <header className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-lg font-semibold">{screenTitle('get-started')}</h1>
          <p className="text-sm font-medium mt-1" role="status" data-testid="get-started-progress">{progress.text}</p>
          {!progress.allSet && <p className="text-xs text-slate-500 mt-1">What is left before your factory is ready. Each button does its step here, or opens the screen that does it.</p>}
        </div>
        {onReopenTour && <button type="button" className={btn} data-testid="get-started-tour" onClick={onReopenTour}>Show the tour again</button>}
      </header>
      <ol className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 divide-y divide-slate-100 dark:divide-slate-800" data-testid="get-started-rows">
        {rows.map((r) => {
          const busy = working[r.id];
          return (
            <li key={r.id} className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm" data-row={r.id} data-done={r.done ? 'true' : 'false'}>
              <span className="flex items-center gap-2">
                {r.done ? <CheckCircle size={16} className="text-emerald-600" aria-hidden="true" /> : <Circle size={16} className="text-slate-400" aria-hidden="true" />}
                {r.lead && <span className="text-xs text-slate-500">{r.lead} ·</span>}
                <span>
                  {r.title}
                  {r.about && <span className="block text-xs text-slate-500" data-row-about={r.id}>{r.about}</span>}
                  {!r.done && r.waitFor && <span className="block text-xs text-slate-500" data-row-wait={r.id}>{r.waitFor}</span>}
                  {r.note && <span className="block text-xs text-slate-600 dark:text-slate-300" role="status" data-row-note={r.id}>{r.note}</span>}
                </span>
              </span>
              <span className="flex items-center gap-2">
                {r.done && r.doneLabel && <span className="text-xs font-semibold text-emerald-600" data-row-status={r.id}>{r.doneLabel}</span>}
                {!r.done && <span className="sr-only">Not done</span>}
                <button type="button" className={r.done ? btn : primary} data-row-action={r.id} disabled={Boolean(busy) || (!r.done && Boolean(r.waitFor))} onClick={() => onAct(r.action.target)}>
                  {busy ?? r.action.label}
                </button>
              </span>
            </li>
          );
        })}
      </ol>
      {children}
      <details className="rounded-xl border border-slate-200 dark:border-slate-800 p-3 text-xs" data-testid="factory-checks" open={failing > 0}>
        <summary className="cursor-pointer font-semibold">Factory checks{failing ? ` (${failing} to fix)` : checks.length ? ' (all pass)' : ''}</summary>
        <ul className="mt-2 space-y-2">
          {checks.map((c) => (
            <li key={c.id} className="flex items-center justify-between gap-3" data-check={c.id} data-ok={c.ok ? 'true' : 'false'}>
              <span>
                {c.ok ? '✓' : '✗'} {c.title}
                {c.text ? <span className="block text-slate-500">{c.text}</span> : null}
              </span>
              {c.action && (
                <button type="button" className={btn} data-check-action={c.id} onClick={() => onAct(c.action!.target)}>{c.action.label}</button>
              )}
            </li>
          ))}
          {notChecked.map((label) => (
            <li key={label} className="text-slate-500">{label}: the factory does not check this yet.</li>
          ))}
        </ul>
      </details>
    </div>
  );
};

const working = (v: AdmitView, text: string): string | undefined => (v.phase === 'admitting' || v.phase === 'deploying' ? text : undefined);

/** GAP-440: what each row's button says while its step runs here. */
export function rowsWorking(c: Pick<SetupGuideController, 'busy' | 'admit' | 'builderAdmit' | 'finleyAdmit'>): Partial<Record<string, string>> {
  return {
    ...(c.busy ? { models: 'Testing...' } : {}),
    ...(working(c.admit, 'Turning on...') ? { 'manager-model': 'Turning on...' } : {}),
    ...(working(c.builderAdmit, 'Turning on...') ? { 'agent-builder': 'Turning on...' } : {}),
    ...(working(c.finleyAdmit, 'Turning on...') ? { finley: 'Turning on...' } : {}),
  };
}

/** GAP-440: run a row's step in place. GAP-444: the add-a-model window opens only for `connect-model` (no model yet). */
export function doStep(step: GetStartedDo, c: Pick<SetupGuideController, 'openOnboard' | 'setDefaultAndTest' | 'test' | 'runAdmit' | 'runAdmitBuilder' | 'runAdmitFinley'>): void {
  switch (step) {
    case 'connect-model':
      c.openOnboard();
      return;
    case 'default-and-test':
      void c.setDefaultAndTest();
      return;
    case 'test-model':
      void c.test();
      return;
    case 'admit-manager':
      void c.runAdmit();
      return;
    case 'admit-builder':
      void c.runAdmitBuilder();
      return;
    case 'admit-finley':
      void c.runAdmitFinley();
      return;
  }
}

/**
 * Slice 4 (TSK-528, decision 3): Get started, one admin-only page for the setup checklist and the setup guide. GAP-440:
 * the checklist and the steps under it share one state, so a row's button does its step here and the row reads On or
 * Done once the factory says so.
 */
export const GetStartedView: React.FC<{
  agents: ReadonlyArray<StaffPresence>;
  done?: Partial<Record<string, boolean>>;
  onGo: (target: Extract<GetStartedTarget, { kind: 'screen' }>) => void;
  onReopenTour?: () => void;
  guide: Omit<React.ComponentProps<typeof SetupGuide>, 'embedded' | 'controller'>;
}> = ({ agents, done, onGo, onReopenTour, guide }) => {
  const [readiness, setReadiness] = useState<ReadinessRead | null>(null);
  const c = useSetupGuide({ onAdmitted: guide.onAdmitted });
  // The guide's own read is fresher after an action here; the shell's read covers the first paint.
  const stepsDone = c.done ?? done;
  useEffect(() => {
    factoryApi.getReadiness().then(setReadiness, () => setReadiness(null));
  }, [stepsDone]);
  const act = (t: GetStartedTarget) => {
    if (t.kind === 'screen') return onGo(t);
    doStep(t.step, c);
  };
  const rows = getStartedRows(stepsDone, agents, modelKind(c.defaultModel, c.models), { candidate: defaultCandidate(c.models), state: c.modelState });
  return (
    <GetStartedPanel rows={rows} readiness={readiness} onAct={act} onReopenTour={onReopenTour} working={rowsWorking(c)}>
      <SetupGuide {...guide} embedded controller={c} />
    </GetStartedPanel>
  );
};
