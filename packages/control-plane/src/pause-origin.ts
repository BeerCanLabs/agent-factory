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
