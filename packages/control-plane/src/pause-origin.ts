/**
 * #1332: who stopped a PAUSED or ISOLATED agent. The crash-loop watchdog pauses with the health actor and records
 * CRASH_LOOP_PAUSED; an operator pauses or isolates with their own actor. Only the latest stop since the last RESUME
 * counts, so an agent the watchdog paused, an operator resumed, and an operator paused again reads as operator-paused.
 */
export type PauseOrigin = { by: 'watchdog' | 'operator'; at: string | null };

type Row = { action?: string; actor?: string; timestamp?: string };

const STOPS = new Set(['PAUSE', 'ISOLATE', 'CRASH_LOOP_PAUSED']);

/** Rows are one agent's ledger rows, oldest first. Undefined when the ledger shows no stop since the last resume. */
export function pauseOrigin(rows: ReadonlyArray<Row>, healthActor: string): PauseOrigin | undefined {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (r.action === 'RESUME') return undefined;
    if (!r.action || !STOPS.has(r.action)) continue;
    const watchdog = r.action === 'CRASH_LOOP_PAUSED' || r.actor === healthActor;
    return { by: watchdog ? 'watchdog' : 'operator', at: r.timestamp ?? null };
  }
  return undefined;
}

/**
 * The same answer as pauseOrigin for many agents in one pass over the ledger (oldest first), so a fleet list does one scan
 * rather than one per stopped agent. Only the agents in `ids` are tracked; an id with no current stop is absent.
 */
export function pauseOrigins(rows: Iterable<Row & { agentId?: string }>, ids: ReadonlySet<string>, healthActor: string): Map<string, PauseOrigin> {
  const out = new Map<string, PauseOrigin>();
  if (ids.size === 0) return out;
  for (const r of rows) {
    if (!r.agentId || !ids.has(r.agentId) || !r.action) continue;
    if (r.action === 'RESUME') out.delete(r.agentId);
    else if (STOPS.has(r.action)) out.set(r.agentId, { by: r.action === 'CRASH_LOOP_PAUSED' || r.actor === healthActor ? 'watchdog' : 'operator', at: r.timestamp ?? null });
  }
  return out;
}
