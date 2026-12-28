/**
 * RT3 (GAP-545): a wake sent again with the same `Idempotency-Key` gives the run the first one started.
 *
 * The key is kept on the run itself, so it holds across a restart for as long as the run is in the store (finished runs
 * leave it after a month). It belongs to one agent and one caller. The same key with a different request is refused.
 * Two that arrive together share one start. A wake that was refused started nothing, so its key is free again.
 */
import { createHash } from 'node:crypto';
import { payloadHash } from '@beercanlabs/factory-ledger';
import type { AuthenticatedCaller } from '@beercanlabs/factory-bouncer';
import type { createRun, Run } from '@beercanlabs/factory-property-manager';
import type { FactoryState } from './app.js';
import type { StoredRun } from './run-view.js';

/** What is kept of a wake's key: no reader of the stored run learns the key, the caller or the request from it. */
export type WakeKey = { id: string; requestSha256: string };
type Started = Awaited<ReturnType<typeof createRun>>;

const starting = new WeakMap<FactoryState, Map<string, { requestSha256: string; started: Promise<Started> }>>();

export function wakeKeyOf(key: string, by: { actor: string; caller?: AuthenticatedCaller; requestedBy?: { provider: string; id: string } }, request: unknown): WakeKey {
  const who = [by.actor, by.caller?.actor ?? null, by.requestedBy ? [by.requestedBy.provider, by.requestedBy.id] : null];
  return { id: createHash('sha256').update(JSON.stringify([key, who])).digest('hex'), requestSha256: payloadHash(request) };
}

const reused = { status: 409, body: { error: 'idempotency_key_reused', message: 'this Idempotency-Key was used for a different request; send a new key' } } as const;

/** Starts the run, or answers with the one this key already started. */
export async function wakeOnce(state: FactoryState, agentId: string, key: WakeKey, start: () => Promise<Started>): Promise<{ status: number; body: unknown; repeated?: boolean }> {
  const answer = (run: Run) => ({ status: 200, body: run, repeated: true });
  const existing = state.runs.list({ agentId }).find((r) => (r as StoredRun).wakeKey?.id === key.id) as StoredRun | undefined;
  if (existing) return existing.wakeKey!.requestSha256 === key.requestSha256 ? answer(existing) : reused;

  let mine = starting.get(state);
  if (!mine) starting.set(state, (mine = new Map()));
  const slot = `${agentId}\n${key.id}`;
  const other = mine.get(slot);
  if (other) {
    if (other.requestSha256 !== key.requestSha256) return reused;
    const out = await other.started;
    const run = out.status < 300 ? state.runs.get((out.body as Run).runId) : undefined;
    return run ? answer(run) : out;
  }
  const started = start();
  mine.set(slot, { requestSha256: key.requestSha256, started });
  try {
    return await started;
  } finally {
    mine.delete(slot);
  }
}
