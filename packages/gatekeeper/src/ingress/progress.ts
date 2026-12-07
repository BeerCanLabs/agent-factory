import type { AgentActivity } from './index.js';

/** Typing indicator is refreshed on activity only when the last pulse is older than this. */
export const TYPING_MIN_GAP_MS = 4000;

export interface ProgressStats {
  startedAt: number;
  thoughtMs: number;
  toolCallsCount: number;
  inputTokens: number;
  outputTokens: number;
  recentLines: string[];
}

export type RunStatsCounters = Omit<ProgressStats, 'startedAt'>;

export function emptyRunStats(): RunStatsCounters {
  return {
    thoughtMs: 0,
    toolCallsCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    recentLines: [],
  };
}

export function isModelActivity(activity: { model?: string; route?: string }): boolean {
  return Boolean(activity.model || activity.route?.startsWith('model') || activity.route === 'models');
}

export function isMessagingActivity(activity: { route?: string }): boolean {
  return Boolean(
    activity.route === 'discord' ||
      activity.route?.startsWith('discord-') ||
      activity.route === 'buzz' ||
      activity.route?.startsWith('buzz-'),
  );
}

export function isInternalActivity(activity: { route?: string }): boolean {
  return Boolean(activity.route === 'control-plane' || activity.route === 'auth');
}

export function isBackgroundTrigger(trigger?: string): boolean {
  return trigger === 'schedule' || trigger === 'cron' || trigger === 'smoke';
}

export function formatDuration(ms?: number): string {
  if (ms === undefined) return '';
  const s = ms / 1000.0;
  return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m${Math.round(s % 60)}s`;
}

export function routeLabel(route?: string, model?: string): string {
  if (model || route?.startsWith('model') || route === 'models') {
    return model ? `🧠 ${model}` : '🧠 Thinking';
  }
  if (!route) return '🔧 tool';
  if (route.startsWith('proxy-')) return `🌐 ${route.slice(6)}`;
  // GAP-333: a tool the agent ran in its own container (reported by the gatekeeper-egress from its model request).
  if (route.startsWith('tool:')) return `🔧 ${route.slice(5)}`;
  return `🔧 ${route}`;
}

export function applyActivityToStats(
  stats: RunStatsCounters,
  activity: AgentActivity,
  isModel: boolean,
  isMessaging: boolean,
  isInternal: boolean,
  isTool: boolean,
): void {
  if (activity.kind === 'call.end') {
    if (isModel) {
      stats.thoughtMs += activity.durationMs ?? 0;
      stats.inputTokens += activity.inputTokens ?? 0;
      stats.outputTokens += activity.outputTokens ?? 0;
    } else if (isTool) {
      stats.toolCallsCount += 1;
    }
  }

  if (!isMessaging && !isInternal) {
    const label = routeLabel(activity.route, activity.model);
    if (activity.kind === 'call.start') {
      stats.recentLines.push(`${label}…`);
    } else if (activity.kind === 'call.end') {
      const outcomeSymbol =
        activity.outcome === 'error' || activity.outcome === 'timeout' || (activity.status !== undefined && activity.status >= 400)
          ? '⚠️'
          : '✓';
      const durStr = activity.durationMs !== undefined ? ` ${formatDuration(activity.durationMs)}` : '';
      const finishedLine = `${label} ${outcomeSymbol}${durStr}`.trim();
      const lastIdx = stats.recentLines.map((l) => l.replace(/…$/, '')).lastIndexOf(label);
      if (lastIdx !== -1) {
        stats.recentLines[lastIdx] = finishedLine;
      } else {
        stats.recentLines.push(finishedLine);
      }
    }
  }
}

export function formatSummary(stats: ProgressStats, failed = false, nowMs = Date.now()): string {
  const prefix = failed ? '⚠️' : '✓';
  const hasModelActivity = stats.thoughtMs > 0 || stats.inputTokens > 0 || stats.outputTokens > 0;
  if (!hasModelActivity && stats.toolCallsCount === 0) {
    const elapsed = Math.max(0, nowMs - stats.startedAt);
    return `${prefix} Done in ${formatDuration(elapsed)}`;
  }
  const thoughtDuration = formatDuration(stats.thoughtMs > 0 ? stats.thoughtMs : Math.max(0, nowMs - stats.startedAt));
  const toolStr = `${stats.toolCallsCount} tool${stats.toolCallsCount === 1 ? '' : 's'}`;
  const inputTokensStr = stats.inputTokens.toLocaleString();
  const outputTokensStr = stats.outputTokens.toLocaleString();
  return `${prefix} Thought for ${thoughtDuration}, called ${toolStr}, spent ${inputTokensStr} input tokens and ${outputTokensStr} output tokens`;
}

export function renderProgressText(recentLines: readonly string[]): string {
  const lines = ['⏳ Working…'];
  for (const line of recentLines.slice(-5)) {
    lines.push(line);
  }
  return lines.join('\n');
}
