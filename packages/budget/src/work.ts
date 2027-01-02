/**
 * What kind of work a run is (GAP-551, GAP-552; DESIGN_AUTHORITY §6.5, §6.9 M2). Decided from the run record, which only
 * the factory writes, and used twice: to split the ledger's model spend by what started the work, and to serve the model
 * an owner chose for scheduled and helper work.
 */
import type { LedgerEvent } from '@beercanlabs/factory-ledger';
import { periodWindow, type Period } from './cloud.js';

export const WORK_KINDS = ['conversation', 'schedule', 'background', 'helper', 'agent', 'event', 'checks', 'other', 'unknown'] as const;
export type WorkKind = (typeof WORK_KINDS)[number];

/** What a run record says about how it started. */
export type StartedRun = { trigger?: string; parentRunId?: string; requestedBy?: unknown };

/**
 * A helper is a helper whatever started its parent, so a schedule's helpers count as helpers. A run started by hand or
 * through the API is a conversation when a channel verified the person who asked for it, and otherwise a job.
 */
export function workOf(run: StartedRun | undefined): WorkKind {
  if (!run) return 'unknown';
  if (run.parentRunId) return 'helper';
  switch (run.trigger) {
    case undefined:
    case '':
      return 'unknown';
    case 'subagent':
      return 'helper';
    case 'schedule':
    case 'cron':
      return 'schedule';
    case 'conversation':
      return 'conversation';
    case 'agent':
      return 'agent';
    case 'smoke':
      return 'checks';
    case 'webhook':
    case 'queue':
    case 'approval':
    case 'spend':
    case 'fleet-resumed':
    case 'helper-run-ended':
      return 'event';
    default:
      if (run.trigger.startsWith('event:')) return 'event';
      return run.requestedBy ? 'conversation' : 'other';
  }
}

/**
 * The kind of one model call. Background tasks run inside the conversation's own run, so only the agent's runtime can say
 * a call is one. That claim is believed for no more than it can do: it never changes what a scheduled, helper or check
 * run is, and it can only select a model the owner already chose for this agent.
 */
export function workOfCall(run: WorkKind, saysBackground: boolean): WorkKind {
  return saysBackground && !['schedule', 'helper', 'checks', 'unknown'].includes(run) ? 'background' : run;
}

export type WorkSpend = { usd: number; share: number | null; calls: number; inputTokens: number; outputTokens: number };
export type WorkSpendReport = {
  period: { month: string; start: string; end: string };
  currency: 'USD';
  totalUsd: number;
  calls: number;
  byWork: Record<WorkKind, WorkSpend>;
  /** Everything that is not known to be a conversation, `unknown` included. `share` is null when nothing was spent. */
  notConversation: { usd: number; share: number | null };
};

/**
 * Model spend for a month, split by what started the work, from the ledger's own rows: every row that adds to the total
 * is in exactly one part. A row says its kind (`work`); an older one is judged by the trigger and parent it carries,
 * and by its run while that is still kept. A row nothing is known about is `unknown`, never left out.
 */
export function spendByWork(rows: Iterable<LedgerEvent>, runOf: (runId: string) => StartedRun | undefined, period: Period, now = new Date()): WorkSpendReport {
  const { month, start, end } = periodWindow(now, period);
  const byWork = Object.fromEntries(WORK_KINDS.map((k) => [k, { usd: 0, share: null, calls: 0, inputTokens: 0, outputTokens: 0 }])) as Record<WorkKind, WorkSpend>;
  let total = 0;
  let calls = 0;
  for (const r of rows) {
    if (r.type !== 'llm' || typeof r.costUsd !== 'number' || !r.timestamp.startsWith(month)) continue;
    const part = byWork[kindOfRow(r, runOf)];
    part.usd += r.costUsd;
    part.calls += 1;
    part.inputTokens += r.inputTokens ?? 0;
    part.outputTokens += r.outputTokens ?? 0;
    total += r.costUsd;
    calls += 1;
  }
  const share = (usd: number) => (total > 0 ? Number((usd / total).toFixed(4)) : null);
  const rest = total - byWork.conversation.usd;
  for (const k of WORK_KINDS) byWork[k] = { ...byWork[k], share: share(byWork[k].usd), usd: Number(byWork[k].usd.toFixed(6)) };
  return { period: { month, start, end }, currency: 'USD', totalUsd: Number(total.toFixed(6)), calls, byWork, notConversation: { usd: Number(rest.toFixed(6)), share: share(rest) } };
}

function kindOfRow(r: LedgerEvent, runOf: (runId: string) => StartedRun | undefined): WorkKind {
  if ((WORK_KINDS as readonly string[]).includes(r.work ?? '')) return r.work as WorkKind;
  if (r.parentRunId) return 'helper';
  const run = r.runId ? runOf(r.runId) : undefined;
  if (run) return workOf(run);
  // Started by hand or through the API: without the run there is no telling a person's message from a job.
  const kind = workOf({ trigger: r.trigger });
  return kind === 'other' ? 'unknown' : kind;
}
