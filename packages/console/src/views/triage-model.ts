import type { AgentRecord, AgentState, TriageIncident } from '../api/types.js';

/** Fleet states in which an agent is stopped: the fleet row reads PAUSED (Quarantine) or ISOLATED. */
export const STOPPED_STATES: readonly AgentState[] = ['PAUSED', 'ISOLATED'];

/** The control plane's crash-loop window: the watchdog counts failed runs from the last 10 minutes. */
export const CRASH_LOOP_WINDOW_MS = 10 * 60_000;

/**
 * Failed runs inside the window that make a crash loop. The control plane's default (FACTORY_CRASH_LOOP_THRESHOLD = 3);
 * the API does not expose the configured value, so the card uses the default. The incident stream labels every
 * generic failed run CRASH_LOOP, so one failure is a "recent failure", not a loop.
 */
export const CRASH_LOOP_THRESHOLD = 3;

export type WatchdogSummary = {
  tone: 'normal' | 'attention' | 'unknown';
  /** Stopped by the crash-loop watchdog (the ledger says so), sorted. */
  quarantined: string[];
  /** Not stopped, with at least CRASH_LOOP_THRESHOLD CRASH_LOOP incidents inside the window, sorted. */
  crashLooping: string[];
  /** Not stopped, not in ERROR, with fewer CRASH_LOOP incidents than the threshold inside the window, sorted. */
  recentFailures: string[];
  /** In ERROR with no recent CRASH_LOOP incident, sorted. */
  inError: string[];
  /** Stopped by an operator (or by someone an older factory does not name), sorted. Not a watchdog count. */
  operatorPaused: string[];
  /** Stopped by the factory because this month's spend could not be read back (`recovery`). */
  spendUnknown: string[];
  label: string;
};

/** Is this agent stopped by an operator rather than the watchdog? An older factory that does not say is not the watchdog. */
const stopped = (a: AgentRecord) => STOPPED_STATES.includes(a.state);

/**
 * #1332: the Crash-Loop Watchdog card, from the same fleet records and incident stream the page shows. It reads
 * "Normal" only when nothing is quarantined, crash-looping or in error, and "Unknown" when either read failed.
 */
export function watchdogSummary(
  agents: AgentRecord[],
  incidents: TriageIncident[],
  opts: { now?: number; loadFailed?: boolean } = {},
): WatchdogSummary {
  const empty = { quarantined: [], crashLooping: [], recentFailures: [], inError: [], operatorPaused: [], spendUnknown: [] };
  if (opts.loadFailed) return { tone: 'unknown', ...empty, label: 'Unknown: could not load' };
  const now = opts.now ?? Date.now();
  const quarantined = agents.filter((a) => stopped(a) && a.pausedBy === 'watchdog').map((a) => a.id);
  const operatorPaused = agents.filter((a) => stopped(a) && a.pausedBy !== 'watchdog' && a.pausedBy !== 'recovery').map((a) => a.id);
  // R1/LG3: stopped by the factory until someone checks what the agent has spent this month.
  const spendUnknown = agents.filter((a) => stopped(a) && a.pausedBy === 'recovery').map((a) => a.id);
  const stoppedIds = new Set([...quarantined, ...operatorPaused, ...spendUnknown]);
  const failures = new Map<string, number>();
  for (const i of incidents) {
    const at = Date.parse(i.timestamp);
    if (i.category === 'CRASH_LOOP' && i.agentId && !stoppedIds.has(i.agentId) && !Number.isNaN(at) && now - at <= CRASH_LOOP_WINDOW_MS) {
      failures.set(i.agentId, (failures.get(i.agentId) ?? 0) + 1);
    }
  }
  const looping = new Set([...failures].filter(([, n]) => n >= CRASH_LOOP_THRESHOLD).map(([id]) => id));
  const inError = agents.filter((a) => a.state === 'ERROR' && !looping.has(a.id)).map((a) => a.id);
  const errorIds = new Set(inError);
  const recentFailures = [...failures.keys()].filter((id) => !looping.has(id) && !errorIds.has(id));
  const s = { quarantined: quarantined.sort(), crashLooping: [...looping].sort(), recentFailures: recentFailures.sort(), inError: inError.sort(), operatorPaused: operatorPaused.sort(), spendUnknown: spendUnknown.sort() };
  const extra = [
    ...(s.recentFailures.length ? [`${s.recentFailures.length} with recent failures`] : []),
    ...(s.operatorPaused.length ? [`${s.operatorPaused.length} paused by an operator`] : []),
  ];
  if (s.quarantined.length + s.crashLooping.length + s.inError.length + s.spendUnknown.length === 0) {
    return { tone: 'normal', ...s, label: `Normal (${['0 stopped for crashing', ...extra].join(', ')})` };
  }
  const parts = [`${s.quarantined.length} stopped for crashing`];
  if (s.crashLooping.length) parts.push(`${s.crashLooping.length} crash-looping`);
  if (s.inError.length) parts.push(`${s.inError.length} in error`);
  if (s.spendUnknown.length) parts.push(`${s.spendUnknown.length} stopped until their spending is checked`);
  parts.push(...extra);
  return { tone: 'attention', ...s, label: parts.join(', ') };
}

export type TriageData = { incidents: TriageIncident[]; agents: AgentRecord[]; loadFailed: boolean };

/** #1332: read the incident stream and the fleet together. Either read failing makes the whole read failed (no fail-open). */
export async function loadTriage(api: { getTriageIncidents(): Promise<TriageIncident[]>; listAgents(): Promise<AgentRecord[]> }): Promise<TriageData> {
  const [incidents, agents] = await Promise.allSettled([api.getTriageIncidents(), api.listAgents()]);
  return {
    incidents: incidents.status === 'fulfilled' ? incidents.value : [],
    agents: agents.status === 'fulfilled' ? agents.value : [],
    loadFailed: incidents.status === 'rejected' || agents.status === 'rejected',
  };
}
