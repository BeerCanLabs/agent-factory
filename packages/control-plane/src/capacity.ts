/**
 * RT9: an admin is warned before the cloud account's limit on running tasks, or a model provider's rate limit, is
 * reached. The factory holds no team back for it: this only tells.
 *
 * - The configured limit of the account (FACTORY_CLOUD_TASK_LIMIT): warned at 80% of it.
 * - What was observed: the cloud refused a task for want of room, or a model provider answered that it is too busy (429).
 *   Both are tried again, so the first such answer comes before work is lost.
 *
 * A warning is a ledger row, one an hour for each cause, and is read back from the ledger, so a restart repeats none.
 */
import type { ChainedEvent, LedgerEvent } from '@beercanlabs/factory-ledger';
import { SYSTEM, isTerminal } from '@beercanlabs/factory-property-manager';
import type { FactoryState } from './app.js';

export type CapacityWarning = { kind: 'cloud_tasks_near_limit' | 'cloud_tasks_refused' | 'model_provider_busy'; at: string; provider?: string; message: string };

/** FACTORY_CLOUD_TASK_LIMIT: a whole number over zero. Anything else is no limit, and is said so. */
export function cloudTaskLimit(raw: string | undefined): number | undefined {
  if (!raw?.trim() || raw.trim() === '0') return undefined;
  const n = Number(raw);
  if (Number.isInteger(n) && n > 0) return n;
  console.warn('[capacity] FACTORY_CLOUD_TASK_LIMIT is not a whole number over zero: no warning is given before the limit is reached');
  return undefined;
}

const NEAR = 0.8;
const EVERY_MS = 60 * 60_000;
/** How long a warning is shown to an admin after it was raised. */
const SHOWN_MS = 24 * 60 * 60_000;
const ACTIONS: Record<string, CapacityWarning['kind']> = {
  CLOUD_TASK_LIMIT_NEAR: 'cloud_tasks_near_limit',
  CLOUD_TASK_LIMIT_REACHED: 'cloud_tasks_refused',
  MODEL_PROVIDER_LIMIT_REACHED: 'model_provider_busy',
};
const wired = new WeakSet<FactoryState['ledger']>();
const recent = new WeakMap<FactoryState['ledger'], Map<string, CapacityWarning>>();

const count = (state: FactoryState, waiting: boolean) => state.runs.list({ active: true }).filter((r) => !isTerminal(r.state) && (r.state === 'QUEUED') === waiting).length;

function messageOf(kind: CapacityWarning['kind'], provider?: string): string {
  if (kind === 'cloud_tasks_near_limit') return 'The number of running jobs is close to the limit of your cloud account. Ask your cloud provider to raise it before jobs have to wait.';
  if (kind === 'cloud_tasks_refused') return 'Your cloud account had no room for another job. Ask your cloud provider to raise its limit.';
  return `${provider ?? 'A model provider'} answered that it is getting too many requests. Ask it to raise your limit, or give some agents a model from another provider.`;
}

export function wireCapacityWarnings(state: FactoryState): void {
  const { ledger } = state;
  if (wired.has(ledger)) return;
  wired.add(ledger);
  const warned = new Map<string, CapacityWarning>();
  recent.set(ledger, warned);
  const note = (row: ChainedEvent) => {
    const kind = row.agentId === 'factory' && row.action ? ACTIONS[row.action] : undefined;
    if (kind) warned.set(`${kind}|${row.provider ?? ''}`, { kind, at: row.timestamp, ...(row.provider ? { provider: row.provider } : {}), message: messageOf(kind, row.provider) });
  };
  for (const row of ledger.replay()) note(row);

  const append = ledger.append.bind(ledger);
  const warn = (action: string, provider?: string) => {
    const last = warned.get(`${ACTIONS[action]}|${provider ?? ''}`);
    if (last && Date.now() - Date.parse(last.at) < EVERY_MS) return;
    const row = append({ timestamp: new Date().toISOString(), agentId: 'factory', type: 'action', action, actor: SYSTEM.policy, ...(provider ? { provider } : {}) });
    note(row);
    console.warn(`[capacity] ${messageOf(ACTIONS[action], provider)}`);
  };
  ledger.append = (event: LedgerEvent) => {
    const row = append(event);
    if (row.action === 'RUN_STARTED' && state.cloudTaskLimit && count(state, false) >= Math.ceil(state.cloudTaskLimit * NEAR)) warn('CLOUD_TASK_LIMIT_NEAR');
    else if (row.action === 'START_FOUND_NO_ROOM') warn('CLOUD_TASK_LIMIT_REACHED');
    // The provider's own answer, never the factory's refusal of a caller that asks too fast.
    else if (row.status === 429 && row.provider && (row.type === 'llm' || row.action === 'MODEL_BUSY_RETRY' || row.action === 'MODEL_UPSTREAM_ERROR')) warn('MODEL_PROVIDER_LIMIT_REACHED', row.provider);
    return row;
  };
}

/** What an admin is shown: the jobs now, the account's limit when it is configured, and the warnings of the last day. */
export function capacityOf(state: FactoryState): { running: number; waiting: number; accountLimit?: number; warnings: CapacityWarning[] } {
  const since = Date.now() - SHOWN_MS;
  const warnings = [...(recent.get(state.ledger)?.values() ?? [])].filter((w) => Date.parse(w.at) > since).sort((a, b) => b.at.localeCompare(a.at));
  return { running: count(state, false), waiting: count(state, true), ...(state.cloudTaskLimit ? { accountLimit: state.cloudTaskLimit } : {}), warnings };
}
