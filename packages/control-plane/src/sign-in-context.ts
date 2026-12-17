/**
 * E7-S11 (#1222): what the assistant is told on a person's first sign-in so it can greet them by role and scope.
 * `GET /api/v1/me/sign-in-context` (privilege `identity.self`) answers for the caller only: whether this is their first
 * sign-in (the welcome tour flag of X1204 is not yet set), the role line, the scope, and whether they have no role.
 * The head reads it at the start of a turn. It carries no group names, hostnames or account ids: only a role name and a scope.
 */
import type http from 'node:http';
import { json, requirePrivilege, type FactoryState } from './app.js';
import { getWhoami } from './grants-routes.js';
import { personOf } from './identity-links.js';
import { TourSeenStore } from './first-sign-in.js';

type WhoamiLike = { roles?: string[]; privileges?: { fleet?: string[]; agents?: Record<string, string[]> } };

export type SignInContext = {
  /** True only on a first sign-in: the greeting is triggered. False on every later sign-in. */
  greet: boolean;
  hasRole: boolean;
  /** The role's name, or `No role`. Empty when no greeting is triggered. */
  role: string;
  /** Where the role applies, in words. Empty when no greeting is triggered. */
  scope: string;
  /** Role-appropriate next steps, in words. Empty when none or when no greeting is triggered. */
  nextSteps: string[];
  /** For a person with no role: who to ask. */
  askWho: string;
};

const ASK_WHO = 'a factory admin';

function isAdmin(w: WhoamiLike): boolean {
  return Boolean(w.roles?.includes('admin') || w.privileges?.fleet?.includes('approvals.decide'));
}

/** Pure: the context for one person from their own whoami answer and whether they have already seen the welcome. */
export function signInContextFor(w: WhoamiLike | null | undefined, welcomeSeen: boolean): SignInContext {
  const none: SignInContext = { greet: false, hasRole: false, role: '', scope: '', nextSteps: [], askWho: '' };
  if (welcomeSeen) return none;
  const owned = Object.entries(w?.privileges?.agents ?? {}).filter(([, p]) => p.length > 0).map(([id]) => id).sort();
  const hasRole = Boolean(w && (w.roles?.length || owned.length));
  if (!hasRole) return { greet: true, hasRole: false, role: 'No role', scope: 'nothing', nextSteps: [], askWho: ASK_WHO };
  const ws = w as WhoamiLike;
  const operates = Object.values(ws.privileges?.agents ?? {}).some((p) => p.includes('agents.wake'));
  let role = 'Agent approver';
  let nextSteps = ['See which decisions are waiting for you in Approvals.'];
  if (isAdmin(ws)) {
    role = 'Admin';
    nextSteps = ['Follow the first-run path: set and test a model, admit the Manager, add people and roles.', 'Give a person a role in People and Access.'];
  } else if (ws.roles?.includes('operator')) {
    role = 'Operator';
    nextSteps = ['Open Fleet Command to see every agent and its state.', 'Open an agent in the Workbench and talk to it.'];
  } else if (operates) {
    role = 'Agent owner';
    nextSteps = ['Open one of your agents in the Workbench and talk to it.', 'Check Approvals for decisions on your agents.'];
  } else if (ws.roles?.includes('viewer')) {
    role = 'Viewer';
    nextSteps = ['Open Fleet Command to see the agents and what they cost.'];
  }
  const scope = ws.roles?.length ? 'the whole factory' : `the agents ${owned.join(', ')}`;
  return { greet: true, hasRole: true, role, scope, nextSteps, askWho: '' };
}

/** The text block the head adds to the turn. Empty when no greeting is triggered. */
export function signInContextBlock(c: SignInContext): string {
  if (!c.greet) return '';
  if (!c.hasRole) return `First sign-in. This person has no role, so no access yet. Ask: ${c.askWho}.`;
  return `First sign-in. Role: ${c.role}. Scope: ${c.scope}. Suggested next steps: ${c.nextSteps.join(' ')}`;
}

export async function handleSignInContext(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  if (path !== '/api/v1/me/sign-in-context' || req.method !== 'GET') return false;
  const principal = await requirePrivilege(req, res, state, 'identity.self');
  if (!principal) return true;
  const who = getWhoami(state, principal);
  const store = (state.tourSeen ??= new TourSeenStore());
  const seen = store.get(personOf(state, principal.actor)).welcome;
  json(res, 200, signInContextFor(who.status === 200 ? (who.body as WhoamiLike) : null, seen));
  return true;
}
