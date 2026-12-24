// TOUR-2 (#1255): the "Ask me" box. The question goes over the existing conversation route; the reply is read back the
// way the other panels read it. Not admitted, asleep or unreachable never throws: the avatar says so and points at the admit step.
import { replyText, runFinished } from './skills/build-skill-model.js';

export interface AskClient {
  converse: (id: string, content: string) => Promise<{ ok: boolean; runId?: string; turnId?: string; cause?: string }>;
  getRun: (runId: string) => Promise<{ state: string; result?: unknown; error?: string }>;
  replies: (id: string, after: number) => Promise<{ replies: Array<{ seq?: number; content: string; runId: string; turnId?: string }>; cause?: string }>;
}

export type AskOutcome =
  | { kind: 'reply'; text: string }
  | { kind: 'not-set-up'; text: string }
  | { kind: 'no-reply'; text: string };

export const NOT_SET_UP_LINE = 'I am not set up yet, so I cannot answer. Turn me on first, and then ask again.';
export const NO_REPLY_LINE = 'I did not manage to answer that one. Try asking again in a moment.';

const NOT_ADMITTED_ERROR = /\b404\b|not found|not admitted|no_agent|not_admitted/i;

/**
 * Ask the Manager one question. `admitted` false (from readiness) answers at once without calling. A route that refuses, or a 404, reads as not set up;
 * any other failure reads as no reply. Neither is an error toast.
 */
export async function askAgent(client: AskClient, agentId: string, question: string, opts: { admitted: boolean | null; wait?: (ms: number) => Promise<void>; polls?: number; pollMs?: number }): Promise<AskOutcome> {
  const text = question.trim();
  if (!text) return { kind: 'no-reply', text: 'Type a question first.' };
  if (opts.admitted === false) return { kind: 'not-set-up', text: NOT_SET_UP_LINE };
  const wait = opts.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let sent: Awaited<ReturnType<AskClient['converse']>>;
  try {
    sent = await client.converse(agentId, text);
  } catch (e) {
    // Only a missing or not-admitted Manager reads as not set up; a 500, a 403 or a dropped connection is a plain no-reply.
    return NOT_ADMITTED_ERROR.test(e instanceof Error ? e.message : String(e)) ? { kind: 'not-set-up', text: NOT_SET_UP_LINE } : { kind: 'no-reply', text: NO_REPLY_LINE };
  }
  if (!sent.ok || sent.cause) return { kind: 'not-set-up', text: NOT_SET_UP_LINE };
  const runId = sent.runId;
  // Later polls only fetch replies newer than the newest one already seen.
  let after = 0;
  for (let n = 0; n < (opts.polls ?? 30); n++) {
    try {
      const [run, spoken] = await Promise.all([
        runId ? client.getRun(runId) : Promise.resolve(undefined),
        client.replies(agentId, after).catch(() => ({ replies: [] as Array<{ seq?: number; content: string; runId: string; turnId?: string }> })),
      ]);
      for (const r of spoken.replies) if (typeof r.seq === 'number' && r.seq > after) after = r.seq;
      const found = [run ? replyText(run.result) : '', ...spoken.replies.filter((r) => (runId ? r.runId === runId : sent.turnId !== undefined && r.turnId === sent.turnId)).map((r) => r.content)].map((t) => t.trim()).filter(Boolean);
      if (found.length) return { kind: 'reply', text: found[found.length - 1] };
      if (run && runFinished(run.state)) return { kind: 'no-reply', text: NO_REPLY_LINE };
    } catch {
      // A failed look is retried until the polls run out.
    }
    await wait(opts.pollMs ?? 1500);
  }
  return { kind: 'no-reply', text: NO_REPLY_LINE };
}
