import React, { useEffect, useId, useState } from 'react';
import { factoryApi } from '../api/client.js';
import type { UndeclaredAction } from '../api/types.js';
import { failed } from '../components/friendly-error.js';
import { ErrorBanner } from '../components/ErrorBanner.js';
import { actionWords } from './approvals-model.js';
import { formatLegacyTimestamp } from './legacy-credentials-model.js';

/** E11: the rows themselves, one per agent, service, action and outcome. */
export const UndeclaredActionsTable: React.FC<{ actions: UndeclaredAction[]; days: number; labelledBy: string }> = ({ actions, days, labelledBy }) => {
  if (actions.length === 0) {
    return <p data-no-undeclared className="text-slate-500 dark:text-slate-400">Nothing in the last {days} days. Every action agents took was approved.</p>;
  }
  return (
    <div tabIndex={0} role="region" aria-labelledby={labelledBy} className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
      <table className="w-full text-left">
        <thead className="bg-slate-50 dark:bg-slate-900/60 text-[10px] uppercase tracking-wide text-slate-500">
          <tr>
            {['Agent', 'Service', 'Action', 'Times', 'Last tried', 'What happened'].map((h) => (
              <th key={h} scope="col" className="px-3 py-2 font-semibold">{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {actions.map((a) => (
            <tr key={JSON.stringify([a.agentId, a.system, a.method, a.path, a.outcome, a.needsApproval])} data-undeclared={a.agentId} className="border-t border-slate-200 dark:border-slate-800 align-top">
              <th scope="row" className="px-3 py-2 font-medium text-left text-slate-800 dark:text-slate-200">{a.agentId}</th>
              <td className="px-3 py-2">{a.system}</td>
              <td className="px-3 py-2">
                {a.method && a.path ? (
                  <>
                    {actionWords(a.method)} <span className="font-mono break-all">{a.path}</span>
                  </>
                ) : (
                  'Not recorded'
                )}
              </td>
              <td className="px-3 py-2 font-mono tabular-nums">{a.count}</td>
              <td className="px-3 py-2 font-mono tabular-nums text-slate-500 whitespace-nowrap" title={a.lastSeen}>{formatLegacyTimestamp(a.lastSeen)}</td>
              <td className="px-3 py-2">{a.outcome === 'recorded' ? 'Sent, only recorded' : a.needsApproval ? 'Refused: listed, but not approved' : 'Refused: not listed'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};

/** E11 (GAP-070): what agents tried at connected services that nobody approved, so a missing approval is quick to find. */
export const UndeclaredActionsView: React.FC = () => {
  const headingId = useId();
  const [report, setReport] = useState<{ days: number; actions: UndeclaredAction[] } | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let cancelled = false;
    factoryApi.undeclaredActions().then(
      (r) => !cancelled && setReport(r),
      (e: unknown) => !cancelled && setError(failed('load the actions nobody approved', e)),
    );
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div className="space-y-4 text-xs max-w-5xl">
      <div className="space-y-2">
        <h2 id={headingId} className="text-sm font-semibold text-slate-900 dark:text-white">Actions not approved</h2>
        <p className="text-slate-500 dark:text-slate-400">
          What agents tried to do at a connected service that is not on their approved list. If an agent needs one, the skill
          that uses it has to list it, and then an admin approves it in the agent’s rules. In an action, {'{}'} stands for a part that is left out here.
        </p>
      </div>
      {error ? <ErrorBanner error={error} /> : null}
      {!report && !error && <p className="text-slate-500 dark:text-slate-400">Loading…</p>}
      {report && <UndeclaredActionsTable actions={report.actions} days={report.days} labelledBy={headingId} />}
    </div>
  );
};
