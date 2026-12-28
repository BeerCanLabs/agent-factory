/**
 * The one limit on the text of a turn: a person's message, one agent's message to another, or a helper's task. The
 * shared runtime holds the same number (`MAX_USER_CHARS` in runtimes/agent-runtime/runtime/loop.py), so whatever the
 * factory accepts reaches the model whole. Text over it is refused here with the limit, never cut.
 */
export const MAX_TURN_CHARS = 200_000;

/** Largest JSON body of a route that carries a turn: every character may arrive as a six-byte escape, plus the rest. */
export const MAX_TURN_BODY = MAX_TURN_CHARS * 6 + 256 * 1024;

const TEXT_FIELDS = ['message', 'content', 'raw_input', 'text'] as const;

/** The 413 body for a turn whose text is over the limit, or undefined when it fits. */
export function turnTooLong(input: unknown): { error: 'message_too_long'; max: number; length: number; message: string } | undefined {
  const fields = input && typeof input === 'object' ? TEXT_FIELDS.map((k) => (input as Record<string, unknown>)[k]) : [input];
  const length = Math.max(0, ...fields.map((v) => (typeof v === 'string' ? v.length : 0)));
  if (length <= MAX_TURN_CHARS) return undefined;
  return { error: 'message_too_long', max: MAX_TURN_CHARS, length, message: `the message is ${length} characters; the limit is ${MAX_TURN_CHARS}` };
}
