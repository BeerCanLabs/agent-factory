import type { AgentRecord, AgentState, TriageIncident } from '../api/types.js';

/** Fleet states the watchdog (or an operator) has quarantined: the fleet row reads PAUSED (Quarantine) or ISOLATED. */
export const QUARANTINED_STATES: readonly AgentState[] = ['PAUSED', 'ISOLATED'];

export type WatchdogSummary = {
  tone: 'normal' | 'attention';
  /** Agents in a quarantine state, sorted. */
  quarantined: string[];
  /** Agents not quarantined that are in ERROR or have a CRASH_LOOP incident in the stream, sorted. */
  crashLooping: string[];
  label: string;
};

/**
 * #1332: the Crash-Loop Watchdog card, from the same fleet records and incident stream the page shows. It reads
 * "Normal" only when no agent is quarantined and none is crash-looping.
 */
export function watchdogSummary(agents: AgentRecord[], incidents: TriageIncident[]): WatchdogSummary {
  const quarantined = new Set(agents.filter((a) => QUARANTINED_STATES.includes(a.state)).map((a) => a.id));
  const looping = new Set<string>();
  for (const a of agents) if (a.state === 'ERROR') looping.add(a.id);
  for (const i of incidents) if (i.category === 'CRASH_LOOP' && i.agentId) looping.add(i.agentId);
  for (const id of quarantined) looping.delete(id);
  const q = [...quarantined].sort();
  const c = [...looping].sort();
  if (q.length === 0 && c.length === 0) return { tone: 'normal', quarantined: q, crashLooping: c, label: 'Normal (0 quarantined)' };
  const parts = [`${q.length} quarantined`];
  if (c.length > 0) parts.push(`${c.length} crash-looping`);
  return { tone: 'attention', quarantined: q, crashLooping: c, label: parts.join(', ') };
}
