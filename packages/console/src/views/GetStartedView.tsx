import React, { useEffect, useState } from 'react';
import { CheckCircle, Circle } from 'lucide-react';
import { factoryApi, type ReadinessRead } from '../api/client.js';
import { screenTitle } from '../copy/screen-names.js';
import { SetupGuide } from './SetupGuide.js';
import type { StaffPresence } from './setup-guide-model.js';
import { factoryChecks, getStartedProgress, getStartedRows, type GetStartedRow, type GetStartedTarget } from './get-started-model.js';

const btn = 'px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800';
const primary = 'px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold';

/** The checklist and the factory checks. Pure props, so a test can draw every state. */
export const GetStartedPanel: React.FC<{
  rows: ReadonlyArray<GetStartedRow>;
  readiness?: ReadinessRead | null;
  onAct: (target: GetStartedTarget) => void;
  onReopenTour?: () => void;
  children?: React.ReactNode;
}> = ({ rows, readiness, onAct, onReopenTour, children }) => {
  const progress = getStartedProgress(rows);
  const { checks, notChecked } = factoryChecks(readiness);
  const failing = checks.filter((c) => !c.ok).length;
  return (
    <div className="space-y-5 max-w-4xl" data-testid="get-started" data-all-set={progress.allSet ? 'true' : undefined}>
      <header className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-lg font-semibold">{screenTitle('get-started')}</h1>
          <p className="text-sm font-medium mt-1" role="status" data-testid="get-started-progress">{progress.text}</p>
          {!progress.allSet && <p className="text-xs text-slate-500 mt-1">What is left before your factory is ready. Each step has a button to the screen that does it.</p>}
        </div>
        {onReopenTour && <button type="button" className={btn} data-testid="get-started-tour" onClick={onReopenTour}>Show the tour again</button>}
      </header>
      <ol className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 divide-y divide-slate-100 dark:divide-slate-800" data-testid="get-started-rows">
        {rows.map((r) => (
          <li key={r.id} className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm" data-row={r.id} data-done={r.done ? 'true' : 'false'}>
            <span className="flex items-center gap-2">
              {r.done ? <CheckCircle size={16} className="text-emerald-600" aria-label="Done" /> : <Circle size={16} className="text-slate-400" aria-label="Not done" />}
              {r.lead && <span className="text-xs text-slate-500">{r.lead} ·</span>}
              <span>{r.title}</span>
            </span>
            <button type="button" className={r.done ? btn : primary} data-row-action={r.id} onClick={() => onAct(r.action.target)}>
              {r.action.label}
            </button>
          </li>
        ))}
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

/**
 * Slice 4 (TSK-528, decision 3): Get started, one admin-only page for the setup checklist and the setup guide. The guide's
 * steps sit under the checklist, where a row's "Turn it on" button scrolls to them.
 */
export const GetStartedView: React.FC<{
  agents: ReadonlyArray<StaffPresence>;
  done?: Partial<Record<string, boolean>>;
  onGo: (target: Extract<GetStartedTarget, { kind: 'screen' }>) => void;
  onReopenTour?: () => void;
  guide: Omit<React.ComponentProps<typeof SetupGuide>, 'embedded'>;
}> = ({ agents, done, onGo, onReopenTour, guide }) => {
  const [readiness, setReadiness] = useState<ReadinessRead | null>(null);
  useEffect(() => {
    factoryApi.getReadiness().then(setReadiness, () => setReadiness(null));
  }, [done]);
  const act = (t: GetStartedTarget) => {
    if (t.kind === 'screen') return onGo(t);
    document.getElementById(`guide-step-${t.step}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  return (
    <GetStartedPanel rows={getStartedRows(done, agents)} readiness={readiness} onAct={act} onReopenTour={onReopenTour}>
      <SetupGuide {...guide} embedded />
    </GetStartedPanel>
  );
};
