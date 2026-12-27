/**
 * E4 (GAP-529): one `budget.alert` the first time an agent is refused in each budget period, whoever refused it: the
 * gatekeeper-egress on a model call, the wake, or a conversation. Each of them writes a refusal row, so the ledger is
 * where they are all seen. What was already alerted is read back from the ledger, so a restart sends no second alert.
 * A budget period is the run, the UTC day or the UTC month whose limit refused the agent. The alert for a limit that
 * recorded spend crosses is raised by the ledger intake as before, and counts here as that period's alert.
 */
import type { BudgetWindow } from '@beercanlabs/factory-budget';
import type { ChainedEvent, LedgerEvent } from '@beercanlabs/factory-ledger';
import { routeEvents, SYSTEM } from '@beercanlabs/factory-property-manager';
import type { FactoryState } from './app.js';
import { budgetHolder } from './subagents.js';

const REFUSALS = new Set([
  'EGRESS_DENIED_BUDGET_EXCEEDED',
  'EGRESS_DENIED_SUPERVISING_AGENT_OUT_OF_BUDGET',
  'WAKE_REFUSED_BUDGET_EXCEEDED',
  'CONVERSATION_REFUSED_BUDGET_EXCEEDED',
]);
/** A refusal row's `reason`, as the gatekeeper-egress writes it. `blocked` names no limit. */
const WINDOWS: Record<string, BudgetWindow> = { per_run: 'perRun', per_day: 'perDay', per_month: 'perMonth' };
const wired = new WeakSet<FactoryState['ledger']>();

/** `standing` says which limit the paying agent is at or over now, or undefined when it is inside all of them. */
export function wireBudgetAlerts(state: FactoryState, standing: (agentId: string, runId?: string) => BudgetWindow | undefined): void {
  const ledger = state.ledger;
  if (wired.has(ledger)) return;
  wired.add(ledger);
  const alerted = new Set<string>();
  const key = (row: { agentId: string; runId?: string; timestamp: string }, window: BudgetWindow | undefined) => {
    const period = window === 'perRun' ? row.runId : row.timestamp.slice(0, window === 'perMonth' ? 7 : 10);
    return `${row.agentId}|${window ?? 'any'}|${period}`;
  };
  const note = (row: ChainedEvent) => {
    if (row.type !== 'budget.alert') return;
    const named = /^BUDGET_PER(RUN|DAY|MONTH)_EXCEEDED$/.exec(row.action ?? '');
    if (named) alerted.add(key(row, WINDOWS[`per_${named[1].toLowerCase()}`]));
    // Any alert that day answers a refusal that does not say which limit it was for.
    if (named || row.action === 'BUDGET_EXCEEDED') alerted.add(key(row, undefined));
  };
  for (const row of ledger.replay()) note(row);

  const append = ledger.append.bind(ledger);
  ledger.append = (event: LedgerEvent) => {
    const row = append(event);
    note(row);
    if (!row.action || !REFUSALS.has(row.action)) return row;
    const run = row.runId ? state.runs.get(row.runId) : undefined;
    // An activation check is held to its own limit, not the agent's budget.
    if (run?.trigger === 'smoke') return row;
    const payer = run ? budgetHolder(run) : { agentId: row.agentId, runId: row.runId };
    const window = WINDOWS[row.reason ?? ''] ?? standing(payer.agentId, payer.runId);
    const timestamp = new Date().toISOString();
    if (alerted.has(key({ ...payer, timestamp }, window))) return row;
    const alert = append({
      timestamp,
      agentId: payer.agentId,
      ...(payer.runId ? { runId: payer.runId } : {}),
      type: 'budget.alert',
      action: window ? `BUDGET_${window.toUpperCase()}_EXCEEDED` : 'BUDGET_EXCEEDED',
      actor: SYSTEM.policy,
    });
    note(alert);
    // After the refusal is answered: waking the agent that reads alerts never holds up or fails the refused call.
    setImmediate(() => {
      routeEvents(state, alert).catch((err) => console.error(`[budget-alerts] ${err instanceof Error ? err.message : String(err)}`));
    });
    return row;
  };
}
