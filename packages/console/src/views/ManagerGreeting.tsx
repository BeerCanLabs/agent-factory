import React, { useEffect, useState } from 'react';
import type { Whoami } from '../auth/access-gate.js';
import type { ScreenId } from '../components/Sidebar.js';
import { AdmitAgentAvatar } from '../components/AdmitAgentAvatar.js';
import { isFleetAdmin } from '../auth/decide-model.js';
import {
  GREETING_HELLO,
  GREETING_OFFER,
  GREETING_WALK_STEPS,
  avatarMood,
  charsForStep,
  revealedText,
  startTypewriter,
  welcomeFor,
  type AvatarMood,
} from './tour-model.js';
import { useReducedMotion } from './FirstSignInTour.js';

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
}> = ({ whoami, onVisit, onSkip, onDone, reducedMotion, initialPhase = 'hello', initialWalkIndex = 0 }) => {
  const systemReduced = useReducedMotion();
  const reduced = reducedMotion ?? systemReduced;
  const welcome = welcomeFor(whoami);
  const admin = isFleetAdmin(whoami);
  const [phase, setPhase] = useState<GreetingPhase>(initialPhase);
  const [walkIndex, setWalkIndex] = useState(initialWalkIndex);
  const step = GREETING_WALK_STEPS[walkIndex];
  const last = walkIndex >= GREETING_WALK_STEPS.length - 1;
  const line = phase === 'hello'
    ? `${GREETING_HELLO} ${admin ? GREETING_OFFER : `You are ${welcome.role} for ${welcome.scope}. I can show you around.`}`
    : (step?.text ?? 'That is the remaining setup. You can reopen this from the user menu.');
  const [reveal, setReveal] = useState({ index: 0, chars: 0 });
  const chars = charsForStep(reveal, phase === 'hello' ? 0 : walkIndex + 1);
  const shown = revealedText(line, chars, reduced);
  const mood: AvatarMood = avatarMood(phase === 'hello' ? 0 : walkIndex, GREETING_WALK_STEPS.length + 1, chars, line.length, reduced);

  useEffect(() => {
    const index = phase === 'hello' ? 0 : walkIndex + 1;
    setReveal({ index, chars: 0 });
    if (reduced || line.length === 0) return;
    return startTypewriter(line.length, (n) => setReveal({ index, chars: n }));
  }, [phase, walkIndex, reduced, line.length]);

  if (!welcome.hasRole) return null;

  const startWalk = () => {
    setPhase('walk');
    setWalkIndex(0);
    onVisit?.(GREETING_WALK_STEPS[0].screen);
  };

  return (
    <aside
      className={`manager-greeting ${reduced ? '' : 'manager-greeting-in'}`}
      data-testid="manager-greeting"
      data-phase={phase}
      role="dialog"
      aria-label="Factory Manager greeting"
    >
      <div className="manager-greeting-card">
        <div className="manager-greeting-bubble" data-testid="greeting-bubble">
          <p className="manager-greeting-kicker">Factory Manager</p>
          {phase === 'hello' ? (
            <>
              <p className="manager-greeting-hello" data-testid="greeting-hello">{GREETING_HELLO}</p>
              <p className="manager-greeting-offer" data-testid="greeting-offer">{admin ? GREETING_OFFER : `You are ${welcome.role} for ${welcome.scope}. I can show you around.`}</p>
            </>
          ) : (
            <>
              <p className="manager-greeting-hello" data-testid="greeting-step-title">{step?.title ?? 'Setup walkthrough'}</p>
              <p className="manager-greeting-offer" data-testid="greeting-step-text">{step?.text}</p>
              <p className="manager-greeting-progress" data-testid="greeting-walk-progress">{Math.min(walkIndex + 1, GREETING_WALK_STEPS.length)} of {GREETING_WALK_STEPS.length}</p>
            </>
          )}
          <p className="sr-only" role="status" aria-live="polite">{shown}</p>
        </div>
        <div className="manager-greeting-figure">
          <AdmitAgentAvatar mood={mood} size={88} />
        </div>
      </div>
      <div className="manager-greeting-actions">
        {phase === 'hello' && (
          <>
            <button type="button" className="manager-greeting-primary" data-testid="greeting-walk" onClick={startWalk}>
              Walk me through setup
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
    </aside>
  );
};
