import { z } from 'zod';

export const SKILL_ACTION_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;

/** Action ids are lowercase letters and digits, words joined by single hyphens or underscores (e.g. post-message, send_email). */
export const SKILL_ACTION_ID = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;

/**
 * One thing a skill does at a system (E11): the route it goes through, the method and the path. `hold` has no default
 * (E9: there is no factory default): the author says true (a person approves the exact request first) or false.
 */
export const skillActionSchema = z
  .object({
    id: z.string().max(64).regex(SKILL_ACTION_ID, 'action id must be lowercase kebab-case or snake_case (e.g. post-message or send_email)'),
    route: z.string().min(1),
    method: z.enum(SKILL_ACTION_METHODS),
    path: z.string().max(512).regex(/^\/(?!\/)[^\s?#]*$/, 'action path must start with a single "/" and hold no query, fragment or spaces'),
    hold: z.boolean({
      required_error: 'action must declare hold: true (a person approves it first) or hold: false (autonomous); there is no default (E9)',
      invalid_type_error: 'hold must be true or false',
    }),
  })
  .strict();

/** Two actions at one system are the same when only the names inside `{}` differ. */
export function actionKey(a: { method: string; path: string }): string {
  return `${a.method.toUpperCase()} ${a.path.replace(/\{[^}]*\}/g, '{}')}`;
}

/** One action an admin approved (E11). `hold: true` is an approval the admin asks for on top of what the author declared (E9). */
export type GrantedAction = { method: string; path: string; hold?: boolean };

/** E11: what an agent may do at one system, with which credential, and who approved it. The factory writes this, never a client. */
export type ActionGrant = { actions: GrantedAction[]; credential?: string; approvedBy: string; approvedAt: string };
export type ActionGrants = Record<string, ActionGrant>;

const grantedActionSchema = skillActionSchema.pick({ method: true, path: true }).extend({ hold: z.boolean().optional() }).strict();
export const grantedActionsSchema = z
  .array(grantedActionSchema)
  .max(500)
  .refine((list) => new Set(list.map(actionKey)).size === list.length, 'an action is listed twice');
const actionGrantsSchema = z.record(
  z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/, 'a grant is keyed by the id of a system'),
  z.object({ actions: grantedActionsSchema, credential: z.string().max(256).optional(), approvedBy: z.string().max(256), approvedAt: z.string().max(64) }).strict(),
);

/** Checks the `actionGrants` field of a policy. Returns why it is refused, or undefined. */
export function actionGrantsIssue(raw: unknown): string | undefined {
  const parsed = actionGrantsSchema.safeParse(raw);
  if (parsed.success) return undefined;
  const issue = parsed.error.issues[0]!;
  return `${['actionGrants', ...issue.path].join('.')}: ${issue.message}`;
}
