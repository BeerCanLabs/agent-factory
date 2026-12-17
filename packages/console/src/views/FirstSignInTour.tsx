import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { factoryApi } from '../api/client.js';
import type { Whoami } from '../auth/access-gate.js';
import type { ScreenId } from '../components/Sidebar.js';
import { AdmitAgentAvatar } from '../components/AdmitAgentAvatar.js';
import { charsForStep, SETUP_NEXT_STEPS, SETUP_TOUR, avatarMood, completionFocus, isComplete, nextIndex, nextSteps, prevIndex, keyAction, revealedText, runPrimary, shouldShowTour, startTypewriter, spokenSteps, tourProgress, tourStops, trailStates, welcomeFor, type NextStep, type TourStop } from './tour-model.js';

/** True when the person asked the system for less motion. Defaults to true where it cannot be asked, so nothing animates blindly. */
export function useReducedMotion(): boolean {
  const query = useMemo(() => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null), []);
  const [reduced, setReduced] = useState(query ? query.matches : true);
  useEffect(() => {
    if (!query) return;
    const on = () => setReduced(query.matches);
    query.addEventListener?.('change', on);
    return () => query.removeEventListener?.('change', on);
  }, [query]);
  return reduced;
}

/** One tour as a tutorial: the Manager speaks one step at a time, then a completion state with the next steps. */
export const TourPanel: React.FC<{
  heading: string;
  intro?: string;
  stops: TourStop[];
  steps: NextStep[];
  onGo?: (screen: ScreenId) => void;
  /** Go look at a step's screen without ending the tour. */
  onVisit?: (screen: ScreenId) => void;
  onSkip?: () => void;
  onDone?: () => void;
  testId: string;
  /** Overrides the system setting (tests, previews). */
  reducedMotion?: boolean;
  /** Start on this step (a count or more is the completion state). For previews and tests. */
  initialIndex?: number;
  /** ORDER: which steps are done; when given, each next step shows Done or Left and a summary line. */
  stepsDone?: Readonly<Record<string, boolean>>;
}> = ({ heading, intro, stops, steps, onGo, onVisit, onSkip, onDone, stepsDone, testId, reducedMotion, initialIndex = 0 }) => {
  const systemReduced = useReducedMotion();
  const reduced = reducedMotion ?? systemReduced;
  const spoken = spokenSteps(intro, stops);
  const count = spoken.length;
  const [index, setIndex] = useState(initialIndex);
  const [reveal, setReveal] = useState({ index: initialIndex, chars: 0 });
  const chars = charsForStep(reveal, index);
  const done = isComplete(index, count);
  const step = done ? undefined : spoken[index];
  const line = done ? 'That is the tour. You can open it again from the Setup entry.' : step?.text ?? '';

  useEffect(() => {
    setReveal({ index, chars: 0 });
    if (reduced || line.length === 0) return;
    return startTypewriter(line.length, (n) => setReveal({ index, chars: n }));
  }, [index, reduced, line.length]);

  const panelRef = useRef<HTMLElement>(null);
  const doneRef = useRef<HTMLButtonElement>(null);
  const wasDone = useRef(done);
  useEffect(() => {
    // The step button that had focus unmounts on completion: move focus on, so keyboard and screen-reader users stay in the dialog.
    if (done && !wasDone.current) (completionFocus(Boolean(onDone)) === 'done' ? doneRef.current : panelRef.current)?.focus();
    wasDone.current = done;
  }, [done, onDone]);

  const mood = avatarMood(index, count, chars, line.length, reduced);
  const shown = revealedText(line, chars, reduced);
  const next = () => setIndex((i) => nextIndex(i, count));
  const back = () => setIndex((i) => prevIndex(i, count));
  const visit = step?.screen && onVisit ? onVisit : undefined;
  const primary = () => runPrimary(step?.screen, onVisit, next);
  const onKey = (e: React.KeyboardEvent) => {
    const action = keyAction(e.key, index, done);
    if (action === 'next') next();
    else if (action === 'back') back();
  };
  const btn = 'px-3 py-1 rounded border border-slate-300 dark:border-slate-700 disabled:opacity-40';

  return (
    <section ref={panelRef} tabIndex={-1} role="dialog" aria-label={heading} data-testid={testId} data-step={done ? 'complete' : step?.id} onKeyDown={onKey} className="bg-white dark:bg-slate-900 border border-emerald-300 dark:border-emerald-800 rounded-xl p-4 space-y-3 text-xs">
      <h2 className="text-base font-semibold">{heading}</h2>
      {count > 1 && (
        <ol className="flex flex-wrap gap-1" data-testid="tour-trail" aria-label={`Step ${Math.min(index + 1, count)} of ${count}`}>
          {trailStates(index, count).map((st, k) => (
            <li key={spoken[k].id} data-trail={st} aria-current={st === 'current' ? 'step' : undefined} title={spoken[k].title} className={`h-2 w-6 rounded-full ${st === 'current' ? 'bg-emerald-500' : st === 'done' ? 'bg-emerald-300 dark:bg-emerald-800' : 'bg-slate-200 dark:bg-slate-700'}`}>
              <span className="sr-only">{spoken[k].title}{st === 'current' ? ' (current)' : st === 'done' ? ' (done)' : ''}</span>
            </li>
          ))}
        </ol>
      )}
      <p className="sr-only" role="status" aria-live="polite" data-testid="tour-speech">{line}</p>
      <div key={done ? 'complete' : index} className={`flex items-start gap-3 ${reduced ? '' : 'tour-step'}`}>
        <AdmitAgentAvatar mood={mood} />
        <div className="flex-1 space-y-2">
          <div className="rounded-xl bg-emerald-50 dark:bg-slate-800 border border-emerald-200 dark:border-slate-700 p-3 space-y-1" data-testid="tour-bubble">
            {step && <p className="font-semibold">{step.title}</p>}
            {done && <p className="font-semibold">All done</p>}
            <p aria-hidden="true" data-testid="tour-speech-visible">{shown}</p>
          </div>
          {done && steps.length > 0 && (
            <div>
              <p className="font-semibold">Next steps</p>
              {stepsDone && <p data-testid="tour-progress" role="status">{tourProgress(steps, stepsDone).text}</p>}
              <ul className="space-y-1" data-testid="tour-next-steps">
                {steps.map((s) => (
                  <li key={s.id} data-next={s.id} {...(stepsDone ? { 'data-done': stepsDone[s.id] === true ? 'true' : 'false' } : {})}>
                    {stepsDone && <span data-testid={stepsDone[s.id] === true ? 'tour-step-done' : 'tour-step-left'} className={stepsDone[s.id] === true ? 'text-emerald-600' : 'text-slate-500'}>{stepsDone[s.id] === true ? 'Done ' : 'Left '}</span>}
                    <button className="underline" onClick={() => onGo?.(s.screen)}>{s.text}</button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        {!done && (
          <button className="px-3 py-1 rounded bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900" data-testid="tour-primary" onClick={primary}>
            {visit ? 'Take me there' : 'Next'}
          </button>
        )}
        {!done && visit && <button className={btn} data-testid="tour-next" onClick={next}>Next</button>}
        <button className={btn} data-testid="tour-back" disabled={index === 0} onClick={back}>Back</button>
        {!done && <button className={btn} data-testid="tour-skip-step" onClick={next}>Skip step</button>}
        {done && onDone && <button className="px-3 py-1 rounded bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900" data-testid="tour-close" ref={doneRef} onClick={onDone}>Done</button>}
        {onSkip && !done && <button className={btn} onClick={onSkip}>Skip the tour</button>}
      </div>
    </section>
  );
};

/** The first-sign-in welcome for a person with a role: who they are, what they can do, a tour of what they can use, and next steps. */
export const WelcomeTour: React.FC<{ whoami: Whoami | null | undefined; onGo?: (s: ScreenId) => void; onVisit?: (s: ScreenId) => void; onSkip?: () => void; onDone?: () => void; reducedMotion?: boolean; initialIndex?: number }> = ({ whoami, onGo, onVisit, onSkip, onDone, reducedMotion, initialIndex }) => {
  const w = welcomeFor(whoami);
  if (!w.hasRole) return null;
  return (
    <TourPanel
      testId="welcome-tour"
      heading={w.heading}
      intro={`You are ${w.role} for ${w.scope}. ${w.summary}.`}
      stops={tourStops(whoami)}
      steps={nextSteps(whoami)}
      onGo={onGo}
      onVisit={onVisit}
      onSkip={onSkip}
      onDone={onDone}
      reducedMotion={reducedMotion}
      initialIndex={initialIndex}
    />
  );
};

/** The admin's tour after the last setup step. */
export const SetupTour: React.FC<{ onGo?: (s: ScreenId) => void; onVisit?: (s: ScreenId) => void; onDone?: () => void; onSkip?: () => void; reducedMotion?: boolean; initialIndex?: number; done?: Readonly<Record<string, boolean>> }> = ({ done, ...p }) => (
  <TourPanel testId="setup-tour" heading="Your factory is set up" intro="A short tour of the console, then what to do next." stops={SETUP_TOUR} steps={SETUP_NEXT_STEPS} stepsDone={done} {...p} />
);

export type TourFlags = { welcome: boolean; setup: boolean };

/** The person's own flags, kept on the factory so they hold across browsers. null until loaded (or when the call fails: then no tour shows). */
export function useTourFlags(): { flags: TourFlags | null; mark: (patch: Partial<TourFlags>) => Promise<void> } {
  const [flags, setFlags] = useState<TourFlags | null>(null);
  useEffect(() => {
    let live = true;
    factoryApi.getTour().then((f) => live && setFlags(f)).catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  const mark = useCallback(async (patch: Partial<TourFlags>) => {
    setFlags((f) => ({ welcome: false, setup: false, ...f, ...patch }));
    try {
      await factoryApi.setTour(patch);
    } catch {
      // The tour stays closed in this page either way.
    }
  }, []);
  return { flags, mark };
}

export { shouldShowTour };
