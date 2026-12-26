import React, { useEffect, useState } from 'react';
import type { Whoami } from '../auth/access-gate.js';
import type { ReadinessRead } from '../api/client.js';
import type { ScreenId } from '../components/Sidebar.js';
import { isFleetAdmin } from '../auth/decide-model.js';
import {
  FLOW_GREETING_GRAPHIC,
  GREETING_HELLO,
  REOPEN_HINT,
  greetingPlan,
  charsForStep,
  revealedText,
  startTypewriter,
  welcomeFor,
  type GreetingWalkStep,
} from './tour-model.js';
import { useReducedMotion } from './FirstSignInTour.js';
import { staffHealthNote, type StaffAttention, type StaffPresence } from './setup-guide-model.js';
import { screenTitle } from '../copy/screen-names.js';

/** The BCL Fleet product-portal onboarding graphic. The greeting uses this file itself. */
export { FLOW_GREETING_GRAPHIC };

export type GreetingPhase = 'hello' | 'walk';

export const ManagerGreeting: React.FC<{
  whoami: Whoami | null | undefined;
  onVisit?: (screen: ScreenId) => void;
  onSkip?: () => void;
  onDone?: () => void;
  reducedMotion?: boolean;
  /** Tests and previews: start on the hello or already in the walkthrough. */
  initialPhase?: GreetingPhase;
  initialWalkIndex?: number;
  /** #1332: house staff in ERROR or quarantined. The admin's offer names them and points to Triage. */
  attention?: ReadonlyArray<StaffAttention>;
  /** #1332: the fleet could not be read, so staff health is unknown; the offer says so instead of "just getting started". */
  staffHealthUnknown?: boolean;
  /** #1346: required setup is already complete, so the greeting offers a tour rather than remaining setup. */
  setupComplete?: boolean;
  /** Slice 4 (TSK-528, d11): which first-run steps are done, and the fleet, so an admin's walk is the unfinished Get started rows. */
  done?: Partial<Record<string, boolean>>;
  staff?: ReadonlyArray<StaffPresence>;
  /** GAP-438: agent id to name, so a member's role line names their agents as the header does. */
  names?: Readonly<Record<string, string>>;
  /** GAP-457 (#1417): the factory's checks, the same read Get started shows, so the greeting names the same fixes. */
  readiness?: ReadinessRead | null;
}> = ({ whoami, onVisit, onSkip, onDone, reducedMotion, initialPhase = 'hello', initialWalkIndex = 0, attention = [], staffHealthUnknown = false, setupComplete = false, done, staff, names, readiness }) => {
  const systemReduced = useReducedMotion();
  const reduced = reducedMotion ?? systemReduced;
  const welcome = welcomeFor(whoami);
  const admin = isFleetAdmin(whoami);
  const [phase, setPhase] = useState<GreetingPhase>(initialPhase);
  const [walkIndex, setWalkIndex] = useState(initialWalkIndex);
  const note = admin ? staffHealthNote(attention, staffHealthUnknown) : null;
  // d11: the plan depends on role and on setup progress.
  const plan = greetingPlan({ whoami, setupComplete, note, done, staff, names, readiness });
  const liveWalk = plan.walk;
  // #1332: the walk is fixed when it starts, so a fleet poll that changes staff health cannot shift the steps under walkIndex.
  const [frozenWalk, setFrozenWalk] = useState<GreetingWalkStep[] | null>(initialPhase === 'walk' ? liveWalk : null);
  const walkSteps = phase === 'walk' && frozenWalk ? frozenWalk : liveWalk;
  const step = walkSteps[walkIndex];
  const last = walkIndex >= walkSteps.length - 1;
  const offer = plan.offer;
  const spoken = phase === 'hello' ? offer : (step?.text ?? REOPEN_HINT);
  const [reveal, setReveal] = useState({ index: 0, chars: reduced ? spoken.length : 0 });
  const chars = charsForStep(reveal, phase === 'hello' ? 0 : walkIndex + 1);
  const shown = revealedText(spoken, chars, reduced);
  const speaking = !reduced && chars < spoken.length;

  useEffect(() => {
    const index = phase === 'hello' ? 0 : walkIndex + 1;
    setReveal({ index, chars: reduced ? spoken.length : 0 });
    if (reduced || spoken.length === 0) return;
    return startTypewriter(spoken.length, (n) => setReveal({ index, chars: n }));
  }, [phase, walkIndex, reduced, spoken]);

  if (!welcome.hasRole) return null;

  const startWalk = () => {
    setFrozenWalk(liveWalk);
    setPhase('walk');
    setWalkIndex(0);
    onVisit?.(liveWalk[0].screen);
  };

  return (
    <aside
      data-greeting={plan.kind}
      className={`manager-greeting ${reduced ? '' : 'manager-greeting-in'}`}
      data-testid="manager-greeting"
      data-phase={phase}
      role="dialog"
      aria-label="Factory Manager greeting"
    >
      <div className="manager-greeting-stage">
        <div className={`manager-greeting-bubble ${reduced ? '' : 'manager-greeting-bubble-in'}`} data-testid="greeting-bubble">
          <div className="manager-greeting-who">
            <span className="manager-greeting-kicker">Factory Manager</span>
            <span className="manager-greeting-live">{speaking ? 'Speaking' : 'Here to help'}</span>
          </div>
          {phase === 'hello' ? (
            <>
              <p className="manager-greeting-hello" data-testid="greeting-hello">{GREETING_HELLO}</p>
              <p className="manager-greeting-offer typed-line" data-testid="greeting-offer" aria-hidden="true" data-typed={shown} />
            </>
          ) : (
            <>
              <p className="manager-greeting-hello" data-testid="greeting-step-title">{step?.title ?? 'Setup walkthrough'}</p>
              <p className="manager-greeting-offer typed-line" data-testid="greeting-step-text" aria-hidden="true" data-typed={shown} />
              <ol className="manager-greeting-dots" data-testid="greeting-walk-progress" aria-label={`Step ${Math.min(walkIndex + 1, walkSteps.length)} of ${walkSteps.length}`}>
                {walkSteps.map((s, i) => (
                  <li key={s.id} data-dot={i === walkIndex ? 'current' : i < walkIndex ? 'done' : 'todo'} />
                ))}
              </ol>
            </>
          )}
          {/* GAP-454 (#1413): the words are in the page once. The hello and the step title are shown as text above; the
              typed copy is drawn from data-typed (CSS), so this live region is the one copy of the rest. */}
          <p className="sr-only" role="status" aria-live="polite" data-testid="greeting-speech">{spoken}</p>
          <p className="manager-greeting-hint" data-testid="greeting-reopen-hint">{REOPEN_HINT}</p>
          <div className="manager-greeting-actions">
            {phase === 'hello' && (
              <>
                {note && (
                  <button type="button" className="manager-greeting-primary" data-testid="greeting-triage" onClick={() => onVisit?.('triage')}>
                    Open {screenTitle('triage')}
                  </button>
                )}
                <button type="button" className="manager-greeting-primary" data-testid="greeting-walk" onClick={startWalk}>
                  {plan.primary}
                </button>
                <button type="button" className="manager-greeting-secondary" data-testid="greeting-later" onClick={onSkip}>
                  Not now
                </button>
              </>
            )}
            {phase === 'walk' && (
              <>
                {step && (
                  <button type="button" className="manager-greeting-primary" data-testid="greeting-take-there" onClick={() => onVisit?.(step.screen)}>
                    Take me there
                  </button>
                )}
                {!last && (
                  <button type="button" className="manager-greeting-secondary" data-testid="greeting-next" onClick={() => setWalkIndex((i) => i + 1)}>
                    Next
                  </button>
                )}
                {last && (
                  <button type="button" className="manager-greeting-primary" data-testid="greeting-done" onClick={onDone}>
                    Done
                  </button>
                )}
                <button type="button" className="manager-greeting-secondary" data-testid="greeting-skip-walk" onClick={onSkip}>
                  Close
                </button>
              </>
            )}
          </div>
        </div>
        <div className={`manager-greeting-figure ${reduced ? '' : 'manager-greeting-figure-in'}`} data-testid="greeting-character">
          <img
            src={FLOW_GREETING_GRAPHIC}
            alt="The Factory Manager"
            width={148}
            height={140}
            data-testid="greeting-flow-graphic"
          />
        </div>
      </div>
    </aside>
  );
};
