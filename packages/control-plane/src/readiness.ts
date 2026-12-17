/**
 * E5-S4 (#1163): the readiness route. One read lists the unmet readiness rows in fix order, from stored state only.
 * It makes no model call: the model route row reads the last recorded probe (`readModelProbe`).
 * Rows carry no secret. Three rows are listed as not delivered (not computed), each with the issue it waits for.
 */
import { defaultModelOf, type FactoryState } from './app.js';
// Imported from the admit module itself (not re-exported by app.ts): an eager alias in app.ts hit the cycle when the admit module loads first.
import { FACTORY_MANAGER_ID as ADMITTED_MANAGER_ID } from './factory-manager-admit.js';
import { activeHumanAdmins } from './recover.js';
import { readModelProbe } from './model-probe-state.js';

export const PROBE_STALE_MS = 7 * 24 * 60 * 60 * 1000;

export type ReadinessStatus = 'green' | 'amber' | 'red';
export type ReadinessRow = { id: string; label: string; status: ReadinessStatus; detail: string; fix: string };
export type NotDeliveredRow = { id: string; label: string; status: 'not delivered'; waitsFor: string };

const row = (id: string, label: string, ok: boolean, detail: string, fix: string): ReadinessRow => ({ id, label, status: ok ? 'green' : 'red', detail: ok ? 'ready' : detail, fix });

function modelRouteRow(state: FactoryState, now: number): ReadinessRow {
  const id = 'model_route';
  const label = 'Model route healthy';
  const fix = 'Run the model probe for the default model (POST /api/v1/models/probe).';
  const model = defaultModelOf(state);
  if (!model) return { id, label, status: 'red', detail: 'not tested: no default model', fix };
  const probe = readModelProbe(state.policies, model);
  if (!probe || probe.code === 503) return { id, label, status: 'red', detail: 'not tested', fix };
  if (!probe.ok) return { id, label, status: 'red', detail: `last probe failed (HTTP ${probe.code})`, fix };
  const age = now - Date.parse(probe.at);
  if (!(age <= PROBE_STALE_MS)) return { id, label, status: 'amber', detail: 'stale: the last successful probe is older than seven days', fix };
  return { id, label, status: 'green', detail: 'ready', fix };
}

function ledgerReachable(state: FactoryState): boolean {
  try {
    state.ledger.query({ agent: ADMITTED_MANAGER_ID });
    return true;
  } catch {
    return false;
  }
}

export function evaluateReadiness(state: FactoryState, now: number = Date.now()): {
  ready: boolean;
  rows: ReadinessRow[];
  unmet: ReadinessRow[];
  notDelivered: NotDeliveredRow[];
} {
  const managerPolicy = state.policies.has(ADMITTED_MANAGER_ID) ? state.policies.get(ADMITTED_MANAGER_ID) : undefined;
  const rows: ReadinessRow[] = [
    row('sign_in_provider', 'Sign-in provider configured and tested', (state.idpConfig?.get().providers.length ?? 0) > 0, 'no sign-in provider is live (a provider goes live only after its test sign-in)', 'Add a sign-in provider and complete its test sign-in (POST /api/v1/setup/idp/test).'),
    row('first_admin', 'First admin present', Boolean(state.grants) && activeHumanAdmins(state.grants!).length > 0, 'no active admin', 'Claim the first admin with the one-time setup code.'),
    row('default_model', 'Default model set', Boolean(defaultModelOf(state)), 'no default model is set', 'Admit a model and set it as the default.'),
    modelRouteRow(state, now),
    row('factory_manager', 'Factory Manager admitted', state.agents.has(ADMITTED_MANAGER_ID), 'the Factory Manager is not admitted', 'Admit it, with the one-action admit in the console setup guide.'),
    row('default_budget', 'Default budget set', Object.keys(managerPolicy?.budgetUsd ?? {}).length > 0, 'no default budget is set', 'Admit the Factory Manager, which sets its default budget, or set it with PUT /api/v1/budget/agents/<id>.'),
    row('ledger_store', 'Ledger store reachable', ledgerReachable(state), 'the ledger store cannot be read', 'Check the ledger store and its credentials.'),
  ];
  const notDelivered: NotDeliveredRow[] = [
    { id: 'egress_hosts', label: 'Egress hosts allowed', status: 'not delivered', waitsFor: '#1124' },
    { id: 'front_door', label: 'Front-door certificate and source ranges', status: 'not delivered', waitsFor: '#1060' },
    { id: 'backups', label: 'Backups', status: 'not delivered', waitsFor: '#861' },
  ];
  const unmet = rows.filter((r) => r.status !== 'green');
  return { ready: unmet.length === 0, rows, unmet, notDelivered };
}
