/**
 * Chuck Finley's weekly rate job. On by default.
 * It covers every model enabled in the factory catalog, except a personal BYOM model whose $0 price cannot change.
 * Current rates come from the factory's published reference prices (including a dated list-price change once it is in effect).
 * Updated rates are stored on the model catalog (`DATA_DIR/models/catalog.json`) and synced to the gatekeeper-egress catalog.
 * The job does not call a model and does not wake Chuck.
 */
import { BEDROCK_FLEX_REFERENCE_PRICING, resolveModelReference } from '@beercanlabs/factory-executive';
import type { Price } from '@beercanlabs/factory-budget';
import type { ScheduleStore, ScheduledAction } from '@beercanlabs/factory-timekeeper';
import type { StoredModel } from './models.js';

/** The catalog and ledger the rate job writes. Kept narrow so this file does not import the control-plane app. */
export type RateRefreshState = {
  modelStore?: {
    listOffered(): StoredModel[];
    updatePricing(name: string, price: Price, actor?: string): StoredModel;
  };
  ledger: { append(row: Record<string, unknown>): void };
};

export const FINLEY_RATE_SCHEDULE_ID = 'finley-weekly-model-rates';
export const FINLEY_RATE_CRON = '0 6 * * 1';
export const FINLEY_ID = 'finley';

export function isFinleyRateSchedule(sched: Pick<ScheduledAction, 'id'>): boolean {
  return sched.id === FINLEY_RATE_SCHEDULE_ID;
}

/** Create the weekly job once. A later disable stays disabled. */
export function ensureFinleyRateSchedule(store: ScheduleStore): ScheduledAction {
  const existing = store.get(FINLEY_RATE_SCHEDULE_ID);
  if (existing) return existing;
  const created: ScheduledAction = {
    id: FINLEY_RATE_SCHEDULE_ID,
    agentId: FINLEY_ID,
    name: 'Weekly model rate refresh',
    cron: FINLEY_RATE_CRON,
    prompt: 'Refresh the stored rate of every model enabled in this factory.',
    enabled: true,
    createdAt: new Date().toISOString(),
    createdVia: 'api',
    requestedBy: { kind: 'system' },
  };
  store.save(created);
  return created;
}

function currentRate(model: StoredModel, now: Date): Price | undefined {
  if (model.serviceTier === 'flex') {
    const flex = BEDROCK_FLEX_REFERENCE_PRICING[model.name] ?? BEDROCK_FLEX_REFERENCE_PRICING[resolveModelReference(model.id, now).friendlyName];
    if (flex) return flex;
  }
  return resolveModelReference(model.id, now).price ?? resolveModelReference(model.name, now).price;
}

function sameRate(a: Price | undefined, b: Price): boolean {
  return Boolean(a) && a!.inputPerMTok === b.inputPerMTok && a!.outputPerMTok === b.outputPerMTok &&
    // A reference without cache rates leaves the stored ones alone.
    (b.cacheReadPerMTok === undefined || a!.cacheReadPerMTok === b.cacheReadPerMTok) &&
    (b.cacheWritePerMTok === undefined || a!.cacheWritePerMTok === b.cacheWritePerMTok);
}

export type RateRefreshResult = { updated: string[]; unchanged: string[]; skipped: string[] };

/** Refresh stored rates for every enabled catalog model that has a current published rate. */
export function refreshEnabledModelRates(state: RateRefreshState, now = new Date()): RateRefreshResult {
  const result: RateRefreshResult = { updated: [], unchanged: [], skipped: [] };
  const store = state.modelStore;
  if (!store) return result;
  for (const model of store.listOffered()) {
    if (model.credentialMode === 'subscription' && model.scope === 'personal') {
      result.skipped.push(model.name);
      continue;
    }
    const rate = currentRate(model, now);
    if (!rate) {
      result.skipped.push(model.name);
      continue;
    }
    if (sameRate(model.price, rate)) {
      result.unchanged.push(model.name);
      continue;
    }
    store.updatePricing(model.name, rate, 'agent:finley');
    state.ledger.append({
      timestamp: now.toISOString(),
      agentId: FINLEY_ID,
      type: 'action',
      action: 'MODEL_PRICING_UPDATED',
      actor: 'agent:finley',
      model: model.name,
      price: rate,
    });
    result.updated.push(model.name);
  }
  state.ledger.append({
    timestamp: now.toISOString(),
    agentId: FINLEY_ID,
    type: 'action',
    action: 'MODEL_RATES_REFRESHED',
    actor: 'agent:finley',
  });
  return result;
}
