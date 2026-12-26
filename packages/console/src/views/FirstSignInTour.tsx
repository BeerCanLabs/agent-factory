import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ADMITTED_AGENT_ID, factoryApi, type ReadinessRead } from '../api/client.js';
import type { Whoami } from '../auth/access-gate.js';
import type { ScreenId } from '../components/Sidebar.js';
import { AdmitAgentAvatar } from '../components/AdmitAgentAvatar.js';
import { askAgent, type AskOutcome } from './tour-ask.js';
import { requiredSetupComplete, setupState, staffHealthNote, type StaffAttention, type StaffHealthNote } from './setup-guide-model.js';
import { FIRST_RUN_STEPS, checklist, doneStepIds, managerAdmitted, onProgress, startReadinessPoll, submitAsk, type ChecklistMark } from './tour-progress.js';
import { charsForStep, FLOW_GREETING_GRAPHIC, REOPEN_HINT, SETUP_NEXT_STEPS, SETUP_TOUR, avatarMood, completionFocus, isComplete, nextIndex, nextSteps, prevIndex, keyAction, revealedText, runPrimary, shouldShowTour, startTypewriter, spokenSteps, stepsDoneFixesLeft, tourProgress, tourStops, trailStates, welcomeFor, type NextStep, type TourStop } from './tour-model.js';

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

const MARK_TEXT: Record<ChecklistMark, string> = { done: 'Done', current: 'Current', left: 'Left' };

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
  /** #1332: house-staff health (attention or unknown); the progress line leads with it. */
  staffNote?: StaffHealthNote | null;
  /** TOUR-2: real progress. `done` is the set of step ids done, or null when it is not known (loading, or the route failed). */
  progress?: { done: ReadonlySet<string> | null; failed?: boolean; admitted: boolean | null };
  /** TOUR-2: sends one question to the Manager. Without it there is no Ask box. */
  ask?: (question: string) => Promise<AskOutcome>;
  /** For previews and tests: an answer already in the bubble. */
  initialAnswer?: AskOutcome;
  /** #1346: dock the panel in the lower-right with the Factory Manager graphic. */
  docked?: boolean;
}> = ({ heading, intro, stops, steps, onGo, onVisit, onSkip, onDone, stepsDone, staffNote, testId, reducedMotion, initialIndex = 0, progress, ask, initialAnswer, docked = false }) => {
  const systemReduced = useReducedMotion();
  const reduced = reducedMotion ?? systemReduced;
  const spoken = spokenSteps(intro, stops);
  const count = spoken.length;
  const [index, setIndexRaw] = useState(initialIndex);
  // Set once the admin moves by hand, so a late first readiness read does not pull them away.
  const touched = useRef(false);
  const setIndex = useCallback((v: React.SetStateAction<number>) => {
    touched.current = true;
    setIndexRaw(v);
  }, []);
  const [reveal, setReveal] = useState({ index: initialIndex, chars: 0 });
  const chars = charsForStep(reveal, index);
  const done = isComplete(index, count);
  const step = done ? undefined : spoken[index];
  const [answer, setAnswer] = useState<AskOutcome | undefined>(initialAnswer);
  const [asking, setAsking] = useState(false);
  const [question, setQuestion] = useState('');
  const [cheering, setCheering] = useState(false);
  // A step the admin looked at is replaced by its answer only until they move on.
  const indexRef = useRef(index);
  indexRef.current = index;
  // Skip the mount run so a seeded initialAnswer survives; only a real step change clears it.
  const shownIndex = useRef(index);
  useEffect(() => {
    if (shownIndex.current === index) return;
    shownIndex.current = index;
    setAnswer(undefined);
  }, [index]);
  const base = done ? `That is the tour. ${REOPEN_HINT}` : step?.text ?? '';
  const line = answer ? answer.text : base;

  // TOUR-2: react to real progress. The first read resumes at the first step not done; a step that turns done celebrates and advances.
  const progressDone = progress?.done ?? null;
  const seenDone = useRef<ReadonlySet<string> | null>(null);
  const cheerTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (cheerTimer.current) clearTimeout(cheerTimer.current); }, []);
  useEffect(() => {
    if (!progressDone) return;
    const withHello = new Set<string>([...progressDone, 'hello']);
    const move = onProgress(seenDone.current, withHello, index, spoken, touched.current);
    seenDone.current = withHello;
    if (move.index !== index) setIndexRaw(move.index);
    if (!move.celebrate) return;
    setCheering(true);
    // Not cancelled when progressDone changes: a poll that rebuilds the set must not leave the avatar celebrating.
    if (cheerTimer.current) clearTimeout(cheerTimer.current);
    cheerTimer.current = setTimeout(() => setCheering(false), 2500);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [progressDone]);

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

  const mood = cheering ? 'celebrating' : avatarMood(index, count, chars, line.length, reduced);
  const list = progress ? checklist(progress.done ?? new Set<string>(), stops.map((x) => ({ id: x.id ?? x.screen, title: x.title })), progress.done === null) : null;
  const firstRun = progress ? FIRST_RUN_STEPS.find((f) => f.id === step?.id) : undefined;
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ask || asking || !question.trim()) return;
    setAsking(true);
    const asked = indexRef.current;
    try {
      // A reply that lands after the admin moved to another step belongs to the old step: drop it.
      const out = await submitAsk(ask, question, asked, () => indexRef.current);
      if (out.show) {
        setAnswer(out.reply);
        setQuestion('');
      }
    } finally {
      setAsking(false);
    }
  };
  const shown = revealedText(line, chars, reduced);
  const next = () => setIndex((i) => nextIndex(i, count));
  const back = () => setIndex((i) => prevIndex(i, count));
  const visit = step?.screen && onVisit ? onVisit : undefined;
  const primary = () => runPrimary(step?.screen, onVisit, next);
  useEffect(() => {
    if (docked && step?.screen && onVisit) onVisit(step.screen);
    // Visit the step's screen when the docked tour lands on it. Tests without onVisit stay put.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docked, index, step?.screen]);
  const onKey = (e: React.KeyboardEvent) => {
    const action = keyAction(e.key, index, done);
    if (action === 'next') next();
    else if (action === 'back') back();
  };
  const btn = 'px-3 py-1 rounded border border-slate-300 dark:border-slate-700 disabled:opacity-40';

  const avatar = docked ? (
    <img
      src={FLOW_GREETING_GRAPHIC}
      alt="The Factory Manager"
      width={112}
      height={106}
      data-testid="tour-avatar"
      data-mood={mood}
      className="setup-tour-graphic"
    />
  ) : (
    <AdmitAgentAvatar mood={mood} />
  );

  const panel = (
    <section ref={panelRef} tabIndex={-1} role="dialog" aria-label={heading} data-testid={testId} data-step={done ? 'complete' : step?.id} data-docked={docked ? 'true' : undefined} onKeyDown={onKey} className={docked ? 'setup-tour-panel space-y-3 text-xs' : 'bg-white dark:bg-slate-900 border border-emerald-300 dark:border-emerald-800 rounded-xl p-4 space-y-3 text-xs'}>
      {docked && <p className="manager-greeting-kicker">Factory Manager</p>}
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
      {progress?.failed && <p className="text-amber-700 dark:text-amber-400" data-testid="tour-progress-failed">I could not check your progress just now. Use Next to move on.</p>}
      {list && (
        <div data-testid="tour-checklist" aria-label="Setup list">
          <p className="font-semibold" data-testid="tour-checklist-count">{list.count}{list.remaining.length > 0 ? `. Left: ${list.remaining.join(', ')}` : ''}</p>
          <ul className="space-y-0.5">
            {list.items.map((it) => (
              <li key={it.id} data-check={it.id} data-mark={it.mark}>
                <button type="button" className="underline" onClick={() => setIndex(Math.max(0, spoken.findIndex((x) => x.id === it.id)))}>
                  {MARK_TEXT[it.mark]}: {it.title}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <p className="sr-only" role="status" aria-live="polite" data-testid="tour-speech">{line}</p>
      <div key={done ? 'complete' : index} className={`flex items-start gap-3 ${reduced ? '' : 'tour-step'}`}>
        {avatar}
        <div className="flex-1 space-y-2">
          <div className="rounded-xl bg-emerald-50 dark:bg-slate-800 border border-emerald-200 dark:border-slate-700 p-3 space-y-1" data-testid="tour-bubble">
            {step && <p className="font-semibold">{step.title}</p>}
            {done && <p className="font-semibold">All done</p>}
            {/* GAP-454 (#1413): the typed copy is drawn from data-typed (CSS), so the line is in the page once, in tour-speech. */}
            <p aria-hidden="true" data-testid="tour-speech-visible" className="typed-line" data-typed={shown} />
            {firstRun && <p className="text-slate-500" data-testid="tour-where">Where: {firstRun.where}</p>}
            {answer?.kind === 'not-set-up' && (
              <button type="button" className="underline" data-testid="tour-ask-admit" onClick={() => onVisit?.('guide')}>Go to the step that turns me on</button>
            )}
          </div>
          {ask && (
            <form className="flex gap-2" data-testid="tour-ask" onSubmit={submit}>
              <input className="flex-1 rounded border border-slate-300 dark:border-slate-700 bg-transparent px-2 py-1" aria-label="Ask me" placeholder="Ask me" value={question} onChange={(e) => setQuestion(e.target.value)} disabled={asking} />
              <button type="submit" className={btn} disabled={asking || !question.trim()}>{asking ? 'Thinking...' : 'Ask'}</button>
            </form>
          )}
          {done && steps.length > 0 && (
            <div>
              <p className="font-semibold">Next steps</p>
              {stepsDone && <p data-testid="tour-progress" role="status">{tourProgress(steps, stepsDone, staffNote).text}</p>}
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

  if (!docked) return panel;
  return (
    <aside className={`manager-greeting setup-tour-dock ${reduced ? '' : 'manager-greeting-in'}`} data-testid="setup-tour-dock">
      {panel}
    </aside>
  );
};

export interface FirstRunProps {
  progress: { done: ReadonlySet<string> | null; failed?: boolean; admitted: boolean | null };
  ask?: (question: string) => Promise<AskOutcome>;
  initialAnswer?: AskOutcome;
}

/** TOUR-2: polls the readiness route while the tour is open and wires the Ask box to the existing conversation client. */
export function useFirstRunProps(intervalMs = 5000, read: () => Promise<ReadinessRead> = () => factoryApi.getReadiness()): FirstRunProps {
  const [rows, setRows] = useState<ReadinessRead['rows'] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    return startReadinessPoll(read, intervalMs, { ok: (r) => { setRows(r.rows); setFailed(false); }, fail: () => setFailed(true) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intervalMs]);
  const admitted = managerAdmitted(rows);
  const done = useMemo(() => (rows ? doneStepIds(rows) : null), [rows]);
  const ask = useCallback((q: string) => askAgent(factoryApi, ADMITTED_AGENT_ID, q, { admitted }), [admitted]);
  return { progress: { done, failed, admitted }, ask };
}

/** The first-sign-in welcome for a person with a role: who they are, what they can do, a tour of what they can use, and next steps. */
export const WelcomeTour: React.FC<{ whoami: Whoami | null | undefined; onGo?: (s: ScreenId) => void; onVisit?: (s: ScreenId) => void; onSkip?: () => void; onDone?: () => void; reducedMotion?: boolean; initialIndex?: number; firstRun?: FirstRunProps }> = ({ whoami, onGo, onVisit, onSkip, onDone, reducedMotion, initialIndex, firstRun }) => {
  const w = welcomeFor(whoami);
  if (!w.hasRole) return null;
  if (firstRun) {
    return (
      <TourPanel
        testId="welcome-tour"
        heading={w.heading}
        intro={`You are ${w.role} for ${w.scope}. Let us get the factory set up together.`}
        stops={FIRST_RUN_STEPS}
        steps={nextSteps(whoami)}
        onGo={onGo}
        onVisit={onVisit}
        onSkip={onSkip}
        onDone={onDone}
        reducedMotion={reducedMotion}
        initialIndex={initialIndex}
        progress={firstRun.progress}
        ask={firstRun.ask}
        initialAnswer={firstRun.initialAnswer}
      />
    );
  }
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

/** TOUR-2: the admin's first-run welcome, reacting to the factory's real progress. */
export const FirstRunWelcome: React.FC<React.ComponentProps<typeof WelcomeTour>> = (p) => {
  const firstRun = useFirstRunProps();
  return <WelcomeTour {...p} firstRun={firstRun} />;
};

/** The admin's tour after the last setup step. */
export const SetupTour: React.FC<{ onGo?: (s: ScreenId) => void; onVisit?: (s: ScreenId) => void; onDone?: () => void; onSkip?: () => void; reducedMotion?: boolean; initialIndex?: number; done?: Readonly<Record<string, boolean>>; attention?: ReadonlyArray<StaffAttention>; staffHealthUnknown?: boolean; readiness?: ReadinessRead | null }> = ({ done, attention, staffHealthUnknown, readiness, ...p }) => {
  // #1332: with house staff in ERROR or quarantined, or their health unknown, the tour does not announce a finished factory.
  const note = staffHealthNote(attention ?? [], staffHealthUnknown);
  const warn = note?.text;
  // GAP-440: "set up" only once every required step is done; until then the tour names what is left.
  const finished = requiredSetupComplete(done);
  // GAP-457 (#1417): the one setup state Get started and the greeting read: with every step done, a failing check is
  // named. `done` here is already merged with the fleet, so only the checks are taken from it.
  const setup = setupState({ done, readiness });
  const fixes = finished && setup.fixes.length ? `${stepsDoneFixesLeft(setup.total, setup.fixes.map((c) => c.title))} ` : '';
  const left = finished ? fixes : `${tourProgress(SETUP_NEXT_STEPS, done).text} Get started has a button for each. `;
  return (
    <TourPanel
      testId="setup-tour"
      heading={note ? (note.kind === 'unknown' ? 'Your factory may need attention' : 'Your factory needs attention') : finished ? (fixes ? 'Setup steps are done, with fixes left' : 'Your factory is set up') : 'Setup is not finished yet'}
      intro={warn ? `${warn} Then a short tour of the console, and what to do next.` : `${left}A short tour of the console, then what to do next.`}
      stops={SETUP_TOUR}
      steps={SETUP_NEXT_STEPS}
      stepsDone={done}
      staffNote={note}
      docked
      {...p}
    />
  );
};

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
