// X1204: the first-sign-in welcome, the tour and the next steps. No React, so every rule is testable.
// No identity-provider group, hostname or account id appears in any text here: the role line carries only the kind of source.
import { canAccessSubscriptions, canManagePeople, hasAnyAccess, type Whoami } from '../auth/access-gate.js';
import { decidableAgents, decideSummary, isFleetAdmin, roleSource, type AgentNames } from '../auth/decide-model.js';
import { menuAllows } from '../auth/privileges.js';
import { STAFF_NOTE_LEAD, setupState, type StaffHealthNote } from './setup-guide-model.js';
import type { ReadinessRead } from '../api/client.js';
import type { ScreenId } from '../components/Sidebar.js';
import { screenTitle } from '../copy/screen-names.js';
import { failingCheckRows, getStartedRows, type GetStartedRow, type GetStartedTarget } from './get-started-model.js';
import type { StaffPresence } from './setup-guide-model.js';

export interface TourStop {
  /** Set when the screen alone is not unique (TOUR-2 steps that share a screen). */
  id?: string;
  screen: ScreenId;
  title: string;
  text: string;
}

export interface NextStep {
  id: string;
  text: string;
  screen: ScreenId;
  optional?: boolean;
}

/** The role's name for the welcome. GAP-438: an owner is the owner of their agents, not an agent owner fleet-wide. */
export function roleName(w: Whoami | null | undefined): string {
  if (!w) return 'No role';
  if (isFleetAdmin(w)) return 'Admin';
  if (w.roles?.includes('operator')) return 'Operator';
  if (decidableAgents(w).length) return 'Owner';
  if (w.roles?.includes('viewer')) return 'Viewer';
  if (Object.values(w.privileges?.agents ?? {}).some((p) => p.length > 0)) return 'Member';
  return 'No role';
}

/** Where the role applies: the whole factory for a fleet role, or the agents a person owns or may use. */
export function roleScope(w: Whoami | null | undefined, names: AgentNames = {}): string {
  if (!w) return 'nothing';
  const name = roleName(w);
  if (name === 'Admin' || name === 'Operator' || name === 'Viewer') return 'the whole factory';
  const ids = name === 'Owner' ? decidableAgents(w) : Object.entries(w.privileges?.agents ?? {}).filter(([, p]) => p.length > 0).map(([id]) => id).sort();
  return ids.length ? ids.map((id) => names[id] || id).join(', ') : 'nothing yet';
}

export interface Welcome {
  hasRole: boolean;
  heading: string;
  /** Who you are and what you can do: the same read-only line the header shows. */
  summary: string;
  role: string;
  scope: string;
  source: string;
}

export function welcomeFor(w: Whoami | null | undefined, names: AgentNames = {}): Welcome {
  const hasRole = hasAnyAccess(w);
  if (!hasRole) return { hasRole, heading: 'You are signed in, but have no access yet', summary: noAccessMessage(w?.actor), role: 'No role', scope: 'nothing', source: '' };
  return {
    hasRole,
    heading: 'Welcome to the factory',
    // The header line drops where the role came from (GAP-436); the welcome still names it.
    summary: `${decideSummary(w, names)} (${{ 'direct grant': 'given to you directly', 'identity-provider group': 'from your identity-provider group', 'email domain grant': 'from your email domain' }[roleSource(w)] ?? roleSource(w)})`,
    role: roleName(w),
    scope: roleScope(w, names),
    source: roleSource(w),
  };
}

/** The line for a person with no role: plainly no access yet, and who to ask. */
export function noAccessMessage(actor?: string): string {
  return `${actor ? `You are signed in as ${actor}, but` : 'You are not signed in, or'} this factory has not granted you anything yet. Ask a factory admin to give you a role.`;
}

/** The parts of the console this person can use. A part the role cannot use is not listed. */
export function tourStops(w: Whoami | null | undefined): TourStop[] {
  if (!hasAnyAccess(w)) return [];
  const admin = isFleetAdmin(w);
  const stops: TourStop[] = [
    { screen: 'fleet', title: screenTitle('fleet'), text: 'See every agent, its state and what it costs.' },
    { screen: 'workbench', title: screenTitle('workbench'), text: 'Open an agent and talk to it in Chat.' },
    { screen: 'approvals', title: screenTitle('approvals'), text: 'Decisions waiting on a person. You can decide the ones that name you or your agents.' },
    { screen: 'skills', title: screenTitle('skills'), text: 'The skills agents can adopt.' },
    { screen: 'profile', title: screenTitle('profile'), text: 'Link your chat and GitHub accounts so agents know who you are.' },
    { screen: 'security', title: screenTitle('security'), text: 'Where you are signed in, and the keys that sign in as you from scripts and tools.' },
  ];
  if (canAccessSubscriptions(w)) stops.push({ screen: 'subscriptions', title: screenTitle('subscriptions'), text: 'Connect a model plan you pay for.' });
  if (canManagePeople(w)) stops.push({ screen: 'people', title: screenTitle('people'), text: 'Give people roles and see who has access.' });
  if (admin) {
    stops.push({ screen: 'models', title: screenTitle('models'), text: 'Choose which models the factory offers.' });
    stops.push({ screen: 'studio', title: screenTitle('studio'), text: 'For agents that run from their own code. New agents are added on the Agents page.' });
  }
  // GAP-438: the tour shows the same screens as the menu, never one the person's menu hides.
  return stops.filter((s) => menuAllows(w, s.screen));
}

/** What to do next, for this role. */
export function nextSteps(w: Whoami | null | undefined): NextStep[] {
  if (!hasAnyAccess(w)) return [];
  const steps: NextStep[] = [{ id: 'link-accounts', text: 'Link your chat and GitHub accounts', screen: 'profile' }];
  steps.push({ id: 'open-agents', text: 'Open your agents', screen: 'workbench' });
  if (isFleetAdmin(w) || decidableAgents(w).length > 0) steps.push({ id: 'approvals', text: 'See approvals waiting for you', screen: 'approvals' });
  if (canManagePeople(w)) steps.push({ id: 'people', text: 'Give your teammates a role', screen: 'people' });
  return steps;
}

/** X1204: the admin's tour after the last setup step. */
export const SETUP_TOUR: TourStop[] = [
  { screen: 'fleet', title: screenTitle('fleet'), text: 'Your agents, their state and their cost, including the Factory Manager you just admitted.' },
  { screen: 'approvals', title: screenTitle('approvals'), text: 'Where decisions land when an agent needs a person.' },
  { screen: 'people', title: screenTitle('people'), text: 'Add people and choose their roles.' },
  { screen: 'models', title: screenTitle('models'), text: 'Change the default model or add another.' },
];

/**
 * ORDER (#1256): the admin's next steps after setup, in the shared first-run order. GAP-449: they are Get started's own
 * rows, so the tour names the same steps the same way, with the same required set.
 */
export const SETUP_NEXT_STEPS: NextStep[] = getStartedRows(undefined).map((r) => ({ id: r.id, text: r.title, screen: 'get-started' as const, ...(r.optional ? { optional: true } : {}) }));

/** ORDER: what is done and what is left across the required steps. Optional steps do not block finishing. An unknown map claims nothing done. */
export function tourProgress(steps: ReadonlyArray<NextStep>, done?: Readonly<Record<string, boolean>>, note?: StaffHealthNote | null): { doneCount: number; total: number; left: string[]; text: string } {
  const required = steps.filter((s) => !s.optional);
  const doneCount = required.filter((s) => done?.[s.id] === true).length;
  const left = required.filter((s) => done?.[s.id] !== true).map((s) => s.text);
  const progress = left.length ? `${doneCount} of ${required.length} required done. Left: ${left.join(', ')}.` : `All ${required.length} required steps are done.`;
  // #1332: house staff in ERROR or quarantined, or their health unknown: say so first, and do not claim setup is done.
  if (note) return { doneCount, total: required.length, left, text: `${STAFF_NOTE_LEAD[note.kind]} ${note.text} ${left.length ? progress : `${doneCount} of ${required.length} required steps were completed.`}` };
  return { doneCount, total: required.length, left, text: progress };
}

/** The tour shows when the flags have loaded and say it was not seen, or when the person reopened it. */
export function shouldShowTour(seen: boolean | null, reopened: boolean): boolean {
  return reopened || seen === false;
}

/**
 * First-login greeting. A fresh first admin lands on the setup guide, so the greeting
 * must show there too. Hiding it on `guide` is why first login used to show no hello.
 */
export function welcomeVisible(due: boolean, _screen: string): boolean {
  return due;
}

/** Reopening the greeting stays on the current screen, including the setup guide. */
export function screenForReopenedTour(screen: ScreenId): ScreenId {
  return screen;
}

/** The Factory Manager character graphic used by the greeting and the docked tour. */
export const FLOW_GREETING_GRAPHIC = '/flow-mascot-3d.png';

/** The first-login hello, spoken by the Factory Manager. */
export const GREETING_HELLO = "Hello. I'm the Factory Manager, the factory's built-in assistant. I'm an AI helper, not a person.";

/** The offer that follows the hello on a first admin login. */
export const GREETING_OFFER =
  'This factory is just getting started. I can walk you through the remaining setup: adding a model, turning on the other factory helpers, and giving Chuck Finley the access his jobs need.';

/** The offer when required setup is already complete. */
export const GREETING_READY =
  'Your factory is ready. I can give you a short tour of the console, or you can open Chat and ask me anything.';

/**
 * #1332: the admin's offer, honest about house-staff health. With staff in ERROR or quarantined it names them and points
 * to Triage instead of saying the factory is just getting started. When required setup is already complete, the offer
 * is the ready-state tour, unless staff health needs attention first.
 */
export function greetingOffer(note?: StaffHealthNote | null, setupComplete = false): string {
  if (note) {
    const lead = note.kind === 'unknown' ? 'I could not check the factory helpers just now.' : 'Some of the factory helpers need attention first.';
    return `${lead} ${note.text} After that, I can walk you through the rest of setup.`;
  }
  return setupComplete ? GREETING_READY : GREETING_OFFER;
}

export interface GreetingWalkStep {
  id: string;
  title: string;
  text: string;
  screen: ScreenId;
}

/** "a, b and c". */
const listWords = (w: string[]): string => (w.length <= 1 ? w.join('') : `${w.slice(0, -1).join(', ')} and ${w[w.length - 1]}`);

/** The screen a Get started row opens, as a ScreenId (an old id carries the tab: identities opens People > Chat accounts). */
function rowScreen(t: GetStartedTarget): ScreenId {
  if (t.kind === 'do') return 'get-started';
  if (t.screen === 'people' && t.tab === 'chat-accounts') return 'identities';
  if (t.screen === 'security' && t.tab === 'sign-in') return 'sign-in';
  return t.screen;
}

/** GAP-449: a Get started row as a stop of the greeting's walk: the same name, its why, and where its button is. */
function walkStep(r: GetStartedRow): GreetingWalkStep {
  return {
    id: r.id,
    title: r.title,
    // GAP-457: a check to fix has no why; its note is the plain reason it fails.
    text: `${r.why ? `${r.why} ` : r.note ? `${r.note} ` : ''}${r.action.target.kind === 'do' ? `Get started has the button: ${r.action.label}.` : `${r.action.label} opens the screen that does it.`}`,
    screen: rowScreen(r.action.target),
  };
}

/** Remaining setup the Manager offers to walk through on first login. GAP-449: Get started's rows, with their names. */
export const GREETING_WALK_STEPS: GreetingWalkStep[] = getStartedRows(undefined).map(walkStep);

/** After required setup is done, the greeting walk is a short tour of the console. */
export const GREETING_READY_WALK: GreetingWalkStep[] = [
  { id: 'fleet', title: screenTitle('fleet'), text: 'See every agent, its state, and what it costs.', screen: 'fleet' },
  { id: 'approvals', title: screenTitle('approvals'), text: 'Decisions land here when an agent needs a person.', screen: 'approvals' },
  { id: 'people', title: screenTitle('people'), text: 'Give people roles and see who has access.', screen: 'people' },
  { id: 'models', title: screenTitle('models'), text: 'Change the default model or add another.', screen: 'models' },
];

/**
 * #1332: the walk the greeting offers, matched to house-staff health the same way greetingOffer is. With staff in ERROR
 * or quarantined, the first stop is Triage and names them; the setup stops follow unchanged. When required setup is
 * already complete, the walk is the short console tour.
 */
export function greetingWalkSteps(note?: StaffHealthNote | null, setupComplete = false): GreetingWalkStep[] {
  const steps = setupComplete && !note ? GREETING_READY_WALK : GREETING_WALK_STEPS;
  if (!note) return steps;
  const then = note.kind === 'unknown' ? 'Check that first' : 'Fix that first';
  return [{ id: 'triage', title: 'Look at Triage first', text: `${note.text} ${then}, then come back to the rest of setup.`, screen: 'triage' }, ...GREETING_WALK_STEPS];
}

/**
 * GAP-454 (#1413): "Not now" (or Close, or Done) on the greeting or the docked tour keeps the tour closed for this
 * browser session, a reload included, until the person opens it again from Tour or Get started. Kept in
 * `sessionStorage`; with no storage it is kept in the page only.
 */
export const TOUR_CLOSED_KEY = 'factory.tour.closed';
type SessionStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const sessionStore = (): SessionStore | undefined => {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : undefined;
  } catch {
    return undefined;
  }
};
export function tourClosedThisSession(store: SessionStore | undefined = sessionStore()): boolean {
  try {
    return store?.getItem(TOUR_CLOSED_KEY) === '1';
  } catch {
    return false;
  }
}
export function rememberTourClosed(closed: boolean, store: SessionStore | undefined = sessionStore()): void {
  try {
    if (closed) store?.setItem(TOUR_CLOSED_KEY, '1');
    else store?.removeItem(TOUR_CLOSED_KEY);
  } catch {
    // The tour stays closed in this page either way.
  }
}

/** X1204: the admin's setup tour is due from persisted state (the manager exists and the flag is unseen), not from this session's admit. */
export function setupTourDue(i: { managerAdmitted: boolean; admitDone: boolean; seen: boolean | null; reopened: boolean; closed: boolean }): boolean {
  if (i.closed) return false;
  return i.reopened || ((i.managerAdmitted || i.admitDone) && shouldShowTour(i.seen, false));
}

/** TOUR-1: one step the avatar speaks. A step with a screen has a go-there action; one without is the greeting. */
export interface SpokenStep {
  id: string;
  title: string;
  text: string;
  screen?: ScreenId;
}

export type AvatarMood = 'idle' | 'talking' | 'celebrating';

/** The greeting (when there is one) then every stop, in order. */
export function spokenSteps(intro: string | undefined, stops: TourStop[]): SpokenStep[] {
  const out: SpokenStep[] = [];
  if (intro) out.push({ id: 'hello', title: 'Hello', text: intro });
  for (const s of stops) out.push({ id: s.id ?? s.screen, title: s.title, text: s.text, screen: s.screen });
  return out;
}

/** Index after Next. Stepping past the last step lands on `count`, which is the completion state. */
export function nextIndex(i: number, count: number): number {
  return Math.min(count, Math.max(0, i) + 1);
}

/** Index after Back, never below the first step. From the completion state it returns to the last step. */
export function prevIndex(i: number, count: number): number {
  return Math.max(0, Math.min(i, count) - 1);
}

export function isComplete(i: number, count: number): boolean {
  return i >= count;
}

export type TrailState = 'done' | 'current' | 'todo';

/** The progress trail: every step, the current one marked. All done at completion. */
export function trailStates(i: number, count: number): TrailState[] {
  return Array.from({ length: count }, (_, k) => (k < i ? 'done' : k === i ? 'current' : 'todo'));
}

/** How much of the line is shown. Reduced motion shows all of it at once. */
export function revealedText(text: string, chars: number, reducedMotion: boolean): string {
  return reducedMotion ? text : text.slice(0, Math.max(0, chars));
}

/** The avatar talks while the line is still being revealed, celebrates at completion, and is idle otherwise. Static under reduced motion. */
export function avatarMood(i: number, count: number, chars: number, textLength: number, reducedMotion: boolean): AvatarMood {
  if (isComplete(i, count)) return 'celebrating';
  if (reducedMotion) return 'idle';
  return chars < textLength ? 'talking' : 'idle';
}

/** Characters revealed for a step. A reveal recorded for another step counts as none, so a new line never shows with the old line's count. */
export function charsForStep(reveal: { index: number; chars: number }, index: number): number {
  return reveal.index === index ? reveal.chars : 0;
}

/** Where focus goes when the tour reaches its completion state: the Done button when there is one, else the dialog itself. */
export function completionFocus(hasDone: boolean): 'done' | 'panel' {
  return hasDone ? 'done' : 'panel';
}

export interface TourTimers {
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
}

/** Reveals a line a couple of characters at a time and stops its own timer once the line is fully shown. Returns a cancel function. */
export function startTypewriter(length: number, onChars: (n: number) => void, timers: TourTimers = globalThis as unknown as TourTimers, stepChars = 2, ms = 25): () => void {
  let n = 0;
  const handle: unknown = timers.setInterval(() => {
    n = Math.min(n + stepChars, length);
    onChars(n);
    if (n >= length) timers.clearInterval(handle);
  }, ms);
  return () => timers.clearInterval(handle);
}

/** The primary action: visit the step's screen when there is one to visit, then always advance. */
export function runPrimary(screen: ScreenId | undefined, onVisit: ((s: ScreenId) => void) | undefined, advance: () => void): void {
  if (screen && onVisit) onVisit(screen);
  advance();
}

/** What an arrow key does: right advances (not once complete), left goes back (not on the first step). */
export function keyAction(key: string, index: number, done: boolean): 'next' | 'back' | null {
  if (key === 'ArrowRight' && !done) return 'next';
  if (key === 'ArrowLeft' && index > 0) return 'back';
  return null;
}

// ---- Slice 4 (TSK-528, demo d11): the greeting fits the person ----

/** The one way back into the greeting and the tours: the Tour button in the header. */
export const REOPEN_HINT = 'You can open this again from the Tour button at the top.';

/** What a member can do, said in the greeting. */
export const MEMBER_CAN_DO = 'Here is what you can do: talk to your agents, check approvals, link your accounts.';

/** The admin offer once required setup is done. */
export const ADMIN_READY_OFFER = 'Your factory is set up. Want a quick look at where things are?';

/** GAP-457 (#1417): every required step is done but a factory check fails: the greeting says so and names the fixes. */
export const stepsDoneFixesLeft = (total: number, fixes: ReadonlyArray<string>): string =>
  `All ${total} required steps are done. Still to fix: ${listWords(fixes.map(lowerFirst))}. Get started has a button for ${fixes.length === 1 ? 'it' : 'each'}.`;

export type GreetingKind = 'member' | 'admin-setup' | 'admin-ready' | 'admin-fix' | 'admin-attention';

export interface GreetingPlan {
  kind: GreetingKind;
  offer: string;
  walk: GreetingWalkStep[];
  primary: string;
}

/** "turn on the Agent Builder" from "Turn on the Agent Builder". */
const lowerFirst = (s: string): string => s.charAt(0).toLowerCase() + s.slice(1);

/**
 * Demo d11: members get the member tour (what they can use); an admin gets setup help only while setup is unfinished, then
 * the short after-setup tour; house staff that need attention come first for an admin, as before (#1332).
 */
export function greetingPlan(i: {
  whoami: Whoami | null | undefined;
  setupComplete: boolean;
  note?: StaffHealthNote | null;
  done?: Partial<Record<string, boolean>>;
  staff?: ReadonlyArray<StaffPresence>;
  /** Agent id to name, so the role line names the person's agents as they know them. */
  names?: AgentNames;
  /** GAP-457: the factory's checks, the same read Get started shows, so both say the same thing. */
  readiness?: ReadinessRead | null;
}): GreetingPlan {
  if (!isFleetAdmin(i.whoami)) {
    const walk = tourStops(i.whoami).map((t) => ({ id: t.id ?? t.screen, title: t.title, text: t.text, screen: t.screen }));
    // GAP-438 (d4): the welcome says exactly what the header's role line says.
    return { kind: 'member', offer: `${decideSummary(i.whoami, i.names)}. ${MEMBER_CAN_DO}`, walk, primary: 'Show me around' };
  }
  if (i.note) return { kind: 'admin-attention', offer: greetingOffer(i.note, i.setupComplete), walk: greetingWalkSteps(i.note, i.setupComplete), primary: 'Walk me through setup' };
  const rows = getStartedRows(i.done, i.staff ?? []);
  const left = rows.filter((r) => !r.done);
  const required = left.filter((r) => !r.optional);
  // GAP-457 (#1417): the one setup state Get started reads, so the greeting never says "set up" while it lists a fix.
  const setup = setupState({ done: i.done, staff: i.staff, readiness: i.readiness, rows });
  const fixRows = failingCheckRows(setup.fixes);
  const fixes = setup.fixes.map((c) => c.title);
  // GAP-440: "set up" only when the list itself has no required step open.
  if (i.setupComplete && required.length === 0) {
    if (setup.allSet) return { kind: 'admin-ready', offer: ADMIN_READY_OFFER, walk: SETUP_TOUR.map((t) => ({ id: t.id ?? t.screen, title: t.title, text: t.text, screen: t.screen })), primary: 'Show me around' };
    return { kind: 'admin-fix', offer: stepsDoneFixesLeft(setup.total, fixes), walk: fixRows.map(walkStep), primary: 'Show me what to fix' };
  }
  // GAP-440: the count and the names are the open required steps on Get started, all of them.
  const count = required.length;
  const stillToFix = fixes.length ? ` Still to fix: ${listWords(fixes.map(lowerFirst))}.` : '';
  const offer = count
    ? `${count === 1 ? 'One step is' : `${count} steps are`} left before your factory is ready: ${listWords(required.map((r) => lowerFirst(r.title)))}.${stillToFix}`
    : `Only optional steps are left. Get started lists them.${stillToFix}`;
  // GAP-457: the walk is Get started's list in its order: the fixes first, then the steps left.
  const walk = [...fixRows, ...left].map(walkStep);
  return { kind: 'admin-setup', offer, walk: walk.length ? walk : [{ id: 'get-started', title: screenTitle('get-started'), text: 'Everything left to set up is on this page.', screen: 'get-started' }], primary: 'Finish setup' };
}
