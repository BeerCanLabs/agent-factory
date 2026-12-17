import React, { useCallback, useEffect, useState } from 'react';
import { factoryApi } from '../api/client.js';
import type { Whoami } from '../auth/access-gate.js';
import type { ScreenId } from '../components/Sidebar.js';
import { SETUP_NEXT_STEPS, SETUP_TOUR, nextSteps, shouldShowTour, tourProgress, tourStops, welcomeFor, type NextStep, type TourStop } from './tour-model.js';

/** One tour: stops, then next steps. Pure, so a test can render it. */
export const TourPanel: React.FC<{
  heading: string;
  intro?: string;
  stops: TourStop[];
  steps: NextStep[];
  onGo?: (screen: ScreenId) => void;
  onSkip?: () => void;
  onDone?: () => void;
  /** ORDER: which steps are done; when given, each step shows Done or Left and a summary line. */
  done?: Readonly<Record<string, boolean>>;
  testId: string;
}> = ({ heading, intro, stops, steps, onGo, onSkip, onDone, done, testId }) => (
  <section role="dialog" aria-label={heading} data-testid={testId} className="bg-white dark:bg-slate-900 border border-emerald-300 dark:border-emerald-800 rounded-xl p-4 space-y-3 text-xs">
    <h2 className="text-base font-semibold">{heading}</h2>
    {intro && <p data-testid="tour-intro">{intro}</p>}
    {stops.length > 0 && (
      <ul className="space-y-1" data-testid="tour-stops">
        {stops.map((s) => (
          <li key={s.screen} data-stop={s.screen}><strong>{s.title}</strong>: {s.text}</li>
        ))}
      </ul>
    )}
    {steps.length > 0 && (
      <div>
        <p className="font-semibold">Next steps</p>
        {done && <p data-testid="tour-progress" role="status">{tourProgress(steps, done).text}</p>}
        <ul className="space-y-1" data-testid="tour-next-steps">
          {steps.map((s) => (
            <li key={s.id} data-next={s.id} {...(done ? { 'data-done': done[s.id] === true ? 'true' : 'false' } : {})}>
              {done && <span data-testid={done[s.id] === true ? 'tour-step-done' : 'tour-step-left'} className={done[s.id] === true ? 'text-emerald-600' : 'text-slate-500'}>{done[s.id] === true ? 'Done ' : 'Left '}</span>}
              <button className="underline" onClick={() => onGo?.(s.screen)}>{s.text}</button>
            </li>
          ))}
        </ul>
      </div>
    )}
    <div className="flex gap-2">
      {onDone && <button className="px-3 py-1 rounded bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900" onClick={onDone}>Done</button>}
      {onSkip && <button className="px-3 py-1 rounded border border-slate-300 dark:border-slate-700" onClick={onSkip}>Skip the tour</button>}
    </div>
  </section>
);

/** The first-sign-in welcome for a person with a role: who they are, what they can do, a tour of what they can use, and next steps. */
export const WelcomeTour: React.FC<{ whoami: Whoami | null | undefined; onGo?: (s: ScreenId) => void; onSkip?: () => void; onDone?: () => void }> = ({ whoami, onGo, onSkip, onDone }) => {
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
      onSkip={onSkip}
      onDone={onDone}
    />
  );
};

/** The admin's tour after the last setup step. */
export const SetupTour: React.FC<{ onGo?: (s: ScreenId) => void; onDone?: () => void; onSkip?: () => void; done?: Readonly<Record<string, boolean>> }> = (p) => (
  <TourPanel testId="setup-tour" heading="Your factory is set up" intro="A short tour of the console, then what to do next." stops={SETUP_TOUR} steps={SETUP_NEXT_STEPS} {...p} />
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
