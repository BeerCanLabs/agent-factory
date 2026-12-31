// TSK-522 (GAP-427): every console error reads as a sentence and a next step. The raw code stays under Details.
// Built on what api/client.ts puts on an ApiError: `message` is the server's machine code (`errJson.error`) or
// `HTTP <status> <statusText>`, `status` is the HTTP status, and `body` is the parsed JSON body.

export interface FriendlyError {
  /** What happened, in plain words. */
  sentence: string;
  /** What the person can do about it. */
  nextStep?: string;
  /** The raw code, status and server message, for the Details toggle and for support. */
  details: string;
}

/** An error with the action that failed, so the sentence can start "Couldn't wake Donna." */
export class ActionError extends Error {
  constructor(
    readonly action: string,
    readonly cause: unknown,
  ) {
    super(`Couldn't ${action}.`);
    this.name = 'ActionError';
  }
}

/** Wrap a caught error with the action that failed: `setError(failed('wake Donna', err))`. */
export const failed = (action: string, cause: unknown): ActionError => new ActionError(action, cause);

type Plain = { sentence: string; nextStep?: string };

/** Known machine codes from the control plane, in plain words. Codes not listed fall back to the HTTP status. */
const CODES: Record<string, Plain> = {
  unauthorized: { sentence: 'Your sign-in has expired.', nextStep: 'Sign in again.' },
  forbidden: { sentence: "You don't have permission to do this.", nextStep: 'Ask an admin for access.' },
  not_found: { sentence: 'That item no longer exists.', nextStep: 'Refresh the page.' },
  agent_not_found: { sentence: 'That agent no longer exists.', nextStep: 'Refresh the page.' },
  unknown_agent: { sentence: 'That agent no longer exists.', nextStep: 'Refresh the page.' },
  no_config: { sentence: 'This agent has no saved setup yet.', nextStep: 'Finish setting the agent up, then try again.' },
  model_route_not_ready: { sentence: 'This agent has no AI model connected yet.', nextStep: 'Connect a model on the Models page, then try again.' },
  no_default_model: { sentence: 'The factory has no default AI model yet.', nextStep: 'Pick a default model on the Models page.' },
  model_not_offered: { sentence: 'That AI model is not offered on this factory.', nextStep: 'Pick another model.' },
  budget_exceeded: { sentence: 'This agent has used up its budget.', nextStep: 'Raise its budget, then try again.' },
  not_deployed: { sentence: "This agent isn't set up to run yet.", nextStep: 'Deploy it first.' },
  conflict: { sentence: 'Someone else changed this at the same time.', nextStep: 'Refresh and try again.' },
  version_mismatch: { sentence: 'Someone else changed this at the same time.', nextStep: 'Refresh and try again.' },
  policy_revision_conflict: { sentence: 'Someone else changed this at the same time.', nextStep: 'Refresh and try again.' },
  // GAP-435 rehearsal (d17): the factory answers 409 when something has to happen first, not for a concurrent edit.
  policy_required: { sentence: 'This agent needs a rule that allows at least one connection before it can be deployed.', nextStep: 'Open its Rules tab, allow a connection, then deploy again.' },
  // GAP-457 (#1417): in plain words; the Owners tab offers Change owner, so this is a backstop, never the first word.
  single_owner_only: { sentence: 'An agent can have only one owner at a time.', nextStep: 'Use Change owner on its Owners tab to give it to someone else.' },
  cross_origin: { sentence: 'The request came from another site and was refused.', nextStep: 'Reload the console and try again.' },
  invalid_json: { sentence: 'The factory could not read the request.', nextStep: 'Reload the page and try again.' },
  invalid_request: { sentence: 'The factory could not accept this request.', nextStep: 'Check what you entered and try again.' },
  message_too_long: { sentence: 'That message is longer than 200,000 characters.', nextStep: 'Send it in smaller parts.' },
  invalid_field: { sentence: 'Something you entered is not valid.', nextStep: 'Check what you entered and try again.' },
  method_not_allowed: { sentence: "The factory doesn't support this action.", nextStep: 'Reload the console; it may be out of date.' },
  github_unavailable: { sentence: "The factory couldn't reach GitHub.", nextStep: 'Try again in a minute.' },
  server_error: { sentence: 'The factory had a problem finishing this.', nextStep: 'Try again. If it keeps failing, tell an admin.' },
};

const STATUS: Array<[(s: number) => boolean, Plain]> = [
  [(s) => s === 401, CODES.unauthorized],
  [(s) => s === 403, CODES.forbidden],
  [(s) => s === 404, CODES.not_found],
  [(s) => s === 409, { sentence: "This can't be done yet: something else has to happen first.", nextStep: 'Open Details to see what the factory needs.' }],
  [(s) => s === 413, { sentence: 'That is too large to send.', nextStep: 'Try something smaller.' }],
  [(s) => s === 429, { sentence: 'Too many requests right now.', nextStep: 'Wait a minute and try again.' }],
  [(s) => s === 503, { sentence: 'The factory is busy or part of it is not available right now.', nextStep: 'Try again in a minute. If it keeps failing, tell an admin.' }],
  [(s) => s >= 500, CODES.server_error],
  [(s) => s >= 400, { sentence: 'The factory refused this request.', nextStep: 'Check what you entered and try again.' }],
];

const NETWORK: Plain = { sentence: "The console couldn't reach the factory.", nextStep: 'Check your connection and try again.' };
const UNKNOWN: Plain = { sentence: 'Something went wrong.', nextStep: 'Try again. If it keeps failing, tell an admin.' };

/** A machine code (`forbidden`, `model_route_not_ready`) or a status line, not words meant for a person. */
const looksLikeCode = (s: string) => /^[a-z0-9]+(?:[_.:-][a-z0-9]+)*$/i.test(s.trim()) || /^HTTP \d{3}\b/.test(s.trim());
/** A message already written for a person: it has spaces and ends like a sentence or starts with a capital. */
const looksLikeSentence = (s: string) => /\s/.test(s.trim()) && !looksLikeCode(s) && !/^[{[]/.test(s.trim());

const statusOf = (err: unknown): number | undefined => {
  const s = (err as { status?: unknown } | null)?.status;
  return typeof s === 'number' && s > 0 ? s : undefined;
};
const bodyOf = (err: unknown): Record<string, unknown> | undefined => {
  const b = (err as { body?: unknown } | null)?.body;
  return b && typeof b === 'object' ? (b as Record<string, unknown>) : undefined;
};

function detailsOf(code: string | undefined, status: number | undefined, extra: string | undefined): string {
  const parts = [code, status ? `HTTP ${status}` : undefined].filter(Boolean).join(' · ');
  return [parts, extra].filter(Boolean).join(': ') || 'No further details.';
}

/** Turn anything thrown into a plain sentence, an optional next step and the raw details. */
export function friendlyError(err: unknown): FriendlyError {
  if (err instanceof ActionError) {
    const inner = friendlyError(err.cause);
    return { sentence: `Couldn't ${err.action}. ${inner.sentence}`, nextStep: inner.nextStep, details: inner.details };
  }
  if (err === null || err === undefined || err === '') return { ...UNKNOWN, details: 'No further details.' };
  if (typeof err === 'string') {
    const code = err.trim();
    if (CODES[code]) return { ...CODES[code], details: code };
    const http = code.match(/^HTTP (\d{3})\b/);
    if (http) return fromStatus(Number(http[1]), undefined, code);
    if (looksLikeSentence(code)) return { sentence: code, details: code };
    return { ...UNKNOWN, details: code };
  }
  const status = statusOf(err);
  const body = bodyOf(err);
  const message = err instanceof Error ? err.message : typeof (err as { message?: unknown }).message === 'string' ? String((err as { message: string }).message) : String(err);
  const code = typeof body?.error === 'string' ? body.error : looksLikeCode(message) && !/^HTTP /.test(message) ? message : undefined;
  const serverText = [body?.message, body?.error_description, body?.reason].find((v): v is string => typeof v === 'string' && v.length > 0);
  if (code && CODES[code]) return { ...CODES[code], details: detailsOf(code, status, serverText) };
  if (status) return fromStatus(status, code, serverText ?? (code ? undefined : message));
  if (err instanceof TypeError && /fetch|network|load failed/i.test(message)) return { ...NETWORK, details: message };
  if (looksLikeSentence(message)) return { sentence: message, details: message };
  return { ...UNKNOWN, details: message || 'No further details.' };
}

function fromStatus(status: number, code: string | undefined, extra: string | undefined): FriendlyError {
  const plain = STATUS.find(([m]) => m(status))?.[1] ?? UNKNOWN;
  return { ...plain, details: detailsOf(code, status, extra) };
}

/** One line of text for places that can only show a string (a chat transcript line, a title): sentence then next step. */
export function friendlyText(err: unknown): string {
  const f = friendlyError(err);
  return f.nextStep ? `${f.sentence} ${f.nextStep}` : f.sentence;
}
