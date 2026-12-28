import type { WorkSpendReport } from '../api/types.js';
import { formatSpend } from './spend-model.js';

/** Each kind of work, in the order Costs lists them, in plain words. */
export const WORK_WORDS: ReadonlyArray<[kind: string, label: string, about: string]> = [
  ['conversation', 'Conversations', 'A person sent the agent a message.'],
  ['schedule', 'Schedules', 'Work an agent does at set times.'],
  ['background', 'Background tasks', 'Longer work an agent does while the conversation goes on.'],
  ['helper', 'Helpers', 'Short-lived helpers an agent started, whatever the agent itself was doing.'],
  ['agent', 'Other agents', 'One agent asked another to work.'],
  ['event', 'Events', 'Something happened in a connected service or in the factory.'],
  ['checks', 'Checks', 'The factory tried an agent out before putting it to work.'],
  ['other', 'Started by hand', 'A person or a program started a job without a conversation.'],
  ['unknown', 'Not known', 'The factory no longer knows what started this work.'],
];

function percent(share: number | null | undefined): string {
  if (typeof share !== 'number' || share <= 0) return '0%';
  return share < 0.01 ? 'under 1%' : `${Math.round(share * 100)}%`;
}

export function workRows(report: WorkSpendReport): Array<{ kind: string; label: string; about: string; spent: string; share: string }> {
  return WORK_WORDS.flatMap(([kind, label, about]) => {
    const w = report.byWork[kind];
    return w && (w.usd > 0 || w.calls > 0) ? [{ kind, label, about, spent: formatSpend(w.usd), share: percent(w.share) }] : [];
  });
}

/** The one line that says whether cheaper models for other work are worth choosing. */
export function notConversationText(report: WorkSpendReport): string {
  if (!(report.totalUsd > 0)) return 'Nothing was spent on AI models in this month.';
  const unknown = (report.byWork.unknown?.usd ?? 0) > 0 ? ', including work the factory can no longer place' : '';
  return `${percent(report.notConversation.share)} of ${formatSpend(report.totalUsd)} was for something other than conversations${unknown}.`;
}
