import type { AgentRecord, AgentState, TriageIncident } from '../api/types.js';

/** Fleet states in which an agent is stopped: the fleet row reads PAUSED (Quarantine) or ISOLATED. */
export const STOPPED_STATES: readonly AgentState[] = ['PAUSED', 'ISOLATED'];

/** The control plane's crash-loop window: the watchdog counts failed runs from the last 10 minutes. */
export const CRASH_LOOP_WINDOW_MS = 10 * 60_000;

export type WatchdogSummary = {
  tone: 'normal' | 'attention' | 'unknown';
  /** Stopped by the crash-loop watchdog (the ledger says so), sorted. */
  quarantined: string[];
  /** Not stopped, with a CRASH_LOOP incident inside the window, sorted. */
  crashLooping: string[];
  /** In ERROR with no recent CRASH_LOOP incident, sorted. */
  inError: string[];
  /** Stopped by an operator (or by someone an older factory does not name), sorted. Not a watchdog count. */
  operatorPaused: string[];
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
  const empty = { quarantined: [], crashLooping: [], inError: [], operatorPaused: [] };
  if (opts.loadFailed) return { tone: 'unknown', ...empty, label: 'Unknown: could not load' };
  const now = opts.now ?? Date.now();
  const quarantined = agents.filter((a) => stopped(a) && a.pausedBy === 'watchdog').map((a) => a.id);
  const operatorPaused = agents.filter((a) => stopped(a) && a.pausedBy !== 'watchdog').map((a) => a.id);
  const stoppedIds = new Set([...quarantined, ...operatorPaused]);
  const looping = new Set<string>();
  for (const i of incidents) {
    const at = Date.parse(i.timestamp);
    if (i.category === 'CRASH_LOOP' && i.agentId && !Number.isNaN(at) && now - at <= CRASH_LOOP_WINDOW_MS) looping.add(i.agentId);
  }
  for (const id of stoppedIds) looping.delete(id);
  const inError = agents.filter((a) => a.state === 'ERROR' && !looping.has(a.id)).map((a) => a.id);
  const s = { quarantined: quarantined.sort(), crashLooping: [...looping].sort(), inError: inError.sort(), operatorPaused: operatorPaused.sort() };
  const paused = s.operatorPaused.length > 0 ? `${s.operatorPaused.length} paused by an operator` : '';
  if (s.quarantined.length + s.crashLooping.length + s.inError.length === 0) {
    return { tone: 'normal', ...s, label: `Normal (0 quarantined${paused ? `, ${paused}` : ''})` };
  }
  const parts = [`${s.quarantined.length} quarantined`];
  if (s.crashLooping.length) parts.push(`${s.crashLooping.length} crash-looping`);
  if (s.inError.length) parts.push(`${s.inError.length} in error`);
  if (paused) parts.push(paused);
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
