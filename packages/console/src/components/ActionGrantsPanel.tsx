import React, { useEffect, useState } from 'react';
import type { AgentActionGrants, ApprovableAction } from '../api/types.js';
import { factoryApi } from '../api/client.js';
import { actionWords } from '../views/approvals-model.js';
import { failed } from './friendly-error.js';
import { ErrorBanner } from './ErrorBanner.js';

type Row = ApprovableAction;
const keyOf = (a: Row) => `${a.method} ${a.path}`;

const hint = 'text-xs text-slate-500 dark:text-slate-400';

/** One connected service: what the agent lists there, and for each whether it is approved and waits for a person. */
export const SystemActions: React.FC<{
  agentName: string;
  label: string;
  allowed: boolean;
  actions: Row[];
  canEdit: boolean;
  busy?: boolean;
  onSave: (actions: Row[]) => void;
}> = ({ agentName, label, allowed, actions, canEdit, busy = false, onSave }) => {
  const [rows, setRows] = useState(actions);
  useEffect(() => setRows(actions), [actions]);
  const dirty = JSON.stringify(rows) !== JSON.stringify(actions);
  const change = (key: string, patch: Partial<Row>) => setRows((all) => all.map((r) => (keyOf(r) === key ? { ...r, ...patch } : r)));
  const waiting = allowed ? actions.filter((a) => !a.approved).length : 0;
  return (
    <div data-actions-of={label} className="space-y-1 border-b border-slate-100 dark:border-slate-800/80 pb-2">
      <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">{label}</div>
      {actions.length === 0 && (
        <p className={hint}>
          {agentName} lists nothing it does here, so everything it tries here is refused. The skill that uses {label} has to list it first.
        </p>
      )}
      {actions.length > 0 && !allowed && <p className={hint}>Allowing {label} and saving also approves these:</p>}
      {waiting > 0 && (
        <p data-waiting className="text-xs text-amber-700 dark:text-amber-400">
          {waiting === 1 ? '1 action is' : `${waiting} actions are`} not approved, so {agentName} is refused when it tries.
        </p>
      )}
      {rows.map((a) => (
        <div key={keyOf(a)} data-action={keyOf(a)} className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="min-w-0">
            {actionWords(a.method)} <span className="font-mono break-all text-slate-500 dark:text-slate-400">{a.path}</span>
          </span>
          <span className="flex items-center gap-3">
            {allowed && (
              <label className="flex items-center gap-1">
                <input type="checkbox" aria-label={`Approve ${actionWords(a.method)} ${a.path}`} checked={a.approved} disabled={!canEdit || busy} onChange={(e) => change(keyOf(a), { approved: e.target.checked })} />
                Approved
              </label>
            )}
            <label className="flex items-center gap-1" title={a.declaredHold ? 'The skill says a person must approve this each time, so it cannot be turned off here.' : undefined}>
              <input type="checkbox" aria-label={`Ask a person before ${actionWords(a.method)} ${a.path}`} checked={a.hold} disabled={!canEdit || busy || !allowed || !a.approved || a.declaredHold} onChange={(e) => change(keyOf(a), { hold: e.target.checked })} />
              Ask a person first
            </label>
          </span>
        </div>
      ))}
      {canEdit && allowed && dirty && (
        <button type="button" disabled={busy} onClick={() => onSave(rows)} className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50">
          {busy ? 'Saving…' : `Save actions for ${label}`}
        </button>
      )}
    </div>
  );
};

/**
 * E11, E9: every action the agent may take at each connected service. A policy owner approves each one; anything else is
 * refused, reading included. `rulesVersion` changes when the connections are saved, which approves what they list.
 */
export const ActionGrantsPanel: React.FC<{ agentId: string; agentName: string; canEdit: boolean; labels: ReadonlyMap<string, string>; rulesVersion: unknown }> = ({ agentId, agentName, canEdit, labels, rulesVersion }) => {
  const [grants, setGrants] = useState<AgentActionGrants | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    factoryApi.getActionGrants(agentId).then(
      (g) => !cancelled && setGrants(g),
      (e: unknown) => !cancelled && setError(failed(`load what ${agentName} may do`, e)),
    );
    return () => {
      cancelled = true;
    };
  }, [agentId, rulesVersion]);

  const save = async (system: string, rows: Row[]) => {
    setBusy(system);
    setError(null);
    setSaved(null);
    try {
      setGrants(await factoryApi.setActionGrants(agentId, system, rows.filter((r) => r.approved).map((r) => ({ method: r.method, path: r.path, ...(r.hold && !r.declaredHold ? { hold: true } : {}) }))));
      setSaved(labels.get(system) ?? system);
    } catch (e) {
      setError(failed(`save what ${agentName} may do`, e));
    } finally {
      setBusy(null);
    }
  };

  if (!grants) return error ? <ErrorBanner error={error} /> : null;
  if (!grants.applies || !grants.systems?.length) return null;
  return (
    <div data-action-grants className="pt-3 space-y-2">
      <h4 className="text-sm font-bold text-slate-900 dark:text-white">What {agentName} may do at each service</h4>
      <p className={hint}>Only approved actions are sent. Anything else {agentName} tries is refused, reading included. A change applies to its next request.</p>
      {grants.systems.map((s) => (
        <SystemActions key={s.system} agentName={agentName} label={labels.get(s.system) ?? s.system} allowed={s.allowed} actions={s.actions} canEdit={canEdit} busy={busy === s.system} onSave={(rows) => void save(s.system, rows)} />
      ))}
      {error ? <ErrorBanner error={error} /> : null}
      {saved && <p role="status" className="text-xs text-emerald-600 dark:text-emerald-400">Saved the actions for {saved}.</p>}
    </div>
  );
};
