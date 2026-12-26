import React, { useEffect, useState } from 'react';
import { CheckCircle, Circle } from 'lucide-react';
import { factoryApi, type ReadinessRead } from '../api/client.js';
import { screenTitle } from '../copy/screen-names.js';
import { TOKENS_EXPLAINED } from '../components/spend-model.js';
import { SetupGuide, useSetupGuide, type AdmitView, type SetupGuideController } from './SetupGuide.js';
import { setupState, type ModelStepStatus, type StaffPresence } from './setup-guide-model.js';
import { defaultCandidate, factoryChecks, failingCheckRows, getStartedRows, modelChoices, modelKind, type GetStartedDo, type GetStartedRow, type GetStartedTarget } from './get-started-model.js';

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
  /** GAP-449: the person picked another model in the model step. */
  onChoose?: (model: string) => void;
  /** GAP-457: the guide's own read of the model test, fresher than a readiness read taken before it. */
  modelTest?: ModelStepStatus;
  children?: React.ReactNode;
}> = ({ rows, readiness, onAct, onReopenTour, working = {}, onChoose, modelTest, children }) => {
  // GAP-457 (#1417): the checks and the progress line come from the one setup state the greeting and the tour read.
  const modelStepDone = rows.some((r) => r.id === 'models' && r.done);
  const { checks, notChecked } = factoryChecks(readiness, { modelStepDone, modelTest });
  // GAP-449: "All set" only with every required step done and no failing check.
  const progress = setupState({ rows, readiness, modelTest, done: { models: modelStepDone } });
  const failing = checks.filter((c) => !c.ok).length;
  // GAP-454 (#1413): a failing check the progress line names is a row of the list, with its own button, at the top.
  const listed = [...failingCheckRows(checks), ...rows];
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
        {listed.map((r) => {
          const busy = working[r.id];
          const checkId = r.check ? r.id.replace(/^fix-/, '') : undefined;
          return (
            <li key={r.id} className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm" data-row={r.id} data-done={r.done ? 'true' : 'false'} {...(checkId ? { 'data-check': checkId, 'data-ok': 'false' } : {})}>
              <span className="flex items-center gap-2">
                {r.done ? <CheckCircle size={16} className="text-emerald-600" aria-hidden="true" /> : <Circle size={16} className="text-slate-400" aria-hidden="true" />}
                {r.lead && <span className="text-xs text-slate-500">{r.lead} ·</span>}
                <span>
                  {r.title}
                  {r.about && <span className="block text-xs text-slate-500" data-row-about={r.id}>{r.about}</span>}
                  {!r.done && r.waitFor && <span className="block text-xs text-slate-500" data-row-wait={r.id}>{r.waitFor}</span>}
                  {r.note && <span className="block text-xs text-slate-600 dark:text-slate-300" role="status" data-row-note={r.id}>{r.note}</span>}
                  {r.choices && r.choices.length > 0 && (
                    <fieldset className="mt-1 text-xs" data-row-choices={r.id}>
                      <legend className="text-slate-500">{TOKENS_EXPLAINED} {r.choices.length > 1 ? 'The cheapest is picked. You can choose another:' : 'The factory offers one model:'}</legend>
                      {r.choices.map((m) => (
                        <label key={m.name} className="flex items-center gap-1.5" data-choice={m.name}>
                          <input type="radio" name={`${r.id}-choice`} value={m.name} checked={m.name === r.chosen} disabled={Boolean(busy)} onChange={() => onChoose?.(m.name)} />
                          <span>
                            {m.name}: {m.price}
                          </span>
                        </label>
                      ))}
                    </fieldset>
                  )}
                </span>
              </span>
              <span className="flex items-center gap-2">
                {r.done && r.doneLabel && <span className="text-xs font-semibold text-emerald-600" data-row-status={r.id}>{r.doneLabel}</span>}
                {!r.done && <span className="sr-only">Not done</span>}
                <button type="button" className={r.done ? btn : primary} data-row-action={r.id} {...(checkId ? { 'data-check-action': checkId } : {})} disabled={Boolean(busy) || (!r.done && Boolean(r.waitFor))} onClick={() => onAct(r.action.target)}>
                  {busy ?? r.action.label}
                </button>
              </span>
            </li>
          );
        })}
      </ol>
      {children}
      <details className="rounded-xl border border-slate-200 dark:border-slate-800 p-3 text-xs" data-testid="factory-checks">
        <summary className="cursor-pointer font-semibold">Factory checks{failing ? ` (${failing} to fix, listed above)` : checks.length ? ' (all pass)' : ''}</summary>
        <ul className="mt-2 space-y-2">
          {/* GAP-454: the failing ones are rows of the list above, each with its button; here are the ones that pass. */}
          {checks.filter((c) => c.ok).map((c) => (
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
            <li key={label} className="text-slate-500">{label}: not on this list of checks yet, so check it yourself.</li>
          ))}
        </ul>
      </details>
    </div>
  );
};

const working = (v: AdmitView, text: string): string | undefined => (v.phase === 'admitting' || v.phase === 'deploying' ? text : undefined);

/** GAP-440: what each row's button says while its step runs here. */
export function rowsWorking(c: Pick<SetupGuideController, 'busy' | 'admit' | 'builderAdmit' | 'skillAdmit' | 'finleyAdmit'>): Partial<Record<string, string>> {
  return {
    ...(c.busy ? { models: 'Testing...' } : {}),
    ...(working(c.admit, 'Turning on...') ? { 'manager-model': 'Turning on...' } : {}),
    ...(working(c.builderAdmit, 'Turning on...') ? { 'agent-builder': 'Turning on...' } : {}),
    ...(working(c.skillAdmit, 'Turning on...') ? { 'skill-builder': 'Turning on...' } : {}),
    ...(working(c.finleyAdmit, 'Turning on...') ? { finley: 'Turning on...' } : {}),
  };
}

/** GAP-440: run a row's step in place. GAP-444: the add-a-model window opens only for `connect-model` (no model yet). */
export function doStep(step: GetStartedDo, c: Pick<SetupGuideController, 'openOnboard' | 'setDefaultAndTest' | 'test' | 'runAdmit' | 'runAdmitBuilder' | 'runAdmitSkillBuilder' | 'runAdmitFinley'>, chosen?: string): void {
  switch (step) {
    case 'connect-model':
      c.openOnboard();
      return;
    case 'default-and-test':
      void c.setDefaultAndTest(chosen);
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
    case 'admit-skill-builder':
      void c.runAdmitSkillBuilder();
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
  /**
   * GAP-457 (#1417): the shell's readiness read, the same one the greeting and the tour read. When it is not given
   * (a test, a preview), this page reads it itself.
   */
  readiness?: ReadinessRead | null;
  /** GAP-457: a step done here changed setup; the shell reads the steps and the checks again, together. */
  onSetupChanged?: () => void;
}> = ({ agents, done, onGo, onReopenTour, guide, readiness: shared, onSetupChanged }) => {
  const [ownRead, setOwnRead] = useState<ReadinessRead | null>(null);
  const c = useSetupGuide({ onAdmitted: guide.onAdmitted });
  // The guide's own read is fresher after an action here; the shell's read covers the first paint.
  const stepsDone = c.done ?? done;
  const probeAt = c.modelState.probe?.at;
  // GAP-457: read the checks again when the steps or the model test change (the test call changes the probe first),
  // by value, so the shell's own re-read (a new object with the same steps) does not start another; keep only the newest answer, so an older read can never land after a newer one.
  const seq = React.useRef(0);
  useEffect(() => {
    if (onSetupChanged) {
      onSetupChanged();
      return;
    }
    const n = ++seq.current;
    factoryApi.getReadiness().then(
      (r) => n === seq.current && setOwnRead(r),
      () => n === seq.current && setOwnRead(null),
    );
  }, [JSON.stringify(stepsDone ?? null), probeAt]);
  const readiness = onSetupChanged ? (shared ?? null) : ownRead;
  // GAP-449: the model step picks the cheapest model unless the person chose another.
  const [picked, setPicked] = useState<string | null>(null);
  const choices = modelChoices(c.models);
  const candidate = picked && choices.some((m) => m.name === picked) ? picked : defaultCandidate(c.models);
  const act = (t: GetStartedTarget) => {
    if (t.kind === 'screen') return onGo(t);
    doStep(t.step, c, candidate ?? undefined);
  };
  const rows = getStartedRows(stepsDone, agents, modelKind(c.defaultModel, c.models), { candidate, choices, state: c.modelState });
  return (
    <GetStartedPanel rows={rows} readiness={readiness} onAct={act} onReopenTour={onReopenTour} working={rowsWorking(c)} onChoose={setPicked} modelTest={c.modelState.status}>
      <SetupGuide {...guide} embedded controller={c} />
    </GetStartedPanel>
  );
};
