import React, { useEffect, useState } from 'react';
import { failed } from './friendly-error.js';
import { ErrorBanner } from './ErrorBanner.js';
import { ApiError, factoryApi } from '../api/client.js';
import type { WorkSpendReport } from '../api/types.js';
import { notConversationText, workRows } from './spend-by-work-model.js';

/** Costs: what the month's AI spending was for. Hidden from a person who may not read the factory's spending. */
export const SpendByWork: React.FC = () => {
  const [period, setPeriod] = useState<'current' | 'last'>('current');
  const [report, setReport] = useState<WorkSpendReport | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let live = true;
    factoryApi.getSpendByWork(period).then(
      (r) => {
        if (!live) return;
        setReport(r?.byWork ? r : null);
        setError(null);
      },
      (e) => {
        if (!live) return;
        setReport(null);
        setError(e instanceof ApiError && (e.status === 401 || e.status === 403) ? null : failed('load what the spending was for', e));
      },
    );
    return () => {
      live = false;
    };
  }, [period]);

  if (!report) return error ? <ErrorBanner error={error} /> : null;
  return <SpendByWorkTable report={report} period={period} onPeriod={setPeriod} />;
};

export const SpendByWorkTable: React.FC<{ report: WorkSpendReport; period: 'current' | 'last'; onPeriod: (p: 'current' | 'last') => void }> = ({ report, period, onPeriod }) => {
  const rows = workRows(report);
  return (
    <div data-spend-by-work className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-sm space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">What the spending was for</h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{notConversationText(report)}</p>
        </div>
        <select
          aria-label="Which month"
          value={period}
          onChange={(e) => onPeriod(e.target.value === 'last' ? 'last' : 'current')}
          className="bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg p-2 text-xs text-slate-800 dark:text-slate-200"
        >
          <option value="current">This month</option>
          <option value="last">Last month</option>
        </select>
      </div>
      {rows.length > 0 && (
        <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-500 font-semibold text-[11px]">
                <th className="py-2.5 px-3">Started by</th>
                <th className="py-2.5 px-3 text-right">Spent</th>
                <th className="py-2.5 px-3 text-right">Share</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {rows.map((r) => (
                <tr key={r.kind} data-work={r.kind}>
                  <td className="py-2.5 px-3">
                    <div className="font-semibold text-slate-900 dark:text-white">{r.label}</div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400">{r.about}</div>
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono">{r.spent}</td>
                  <td className="py-2.5 px-3 text-right font-mono">{r.share}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
