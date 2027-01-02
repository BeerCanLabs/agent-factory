import React, { useEffect, useState } from 'react';
import { factoryApi } from '../api/client.js';
import { readinessPage, pageIsOpen, type ReadinessPage } from './readiness-model.js';
import { failed } from '../components/friendly-error.js';
import { ErrorBanner } from '../components/ErrorBanner.js';
import { screenTitle } from '../copy/screen-names.js';

/** E5-S6: the readiness page. It collapses to one line when all pass; clicking the Setup sidebar entry (reopened) shows the rows. */
export const ReadinessView: React.FC<{ onOpenGuide?: () => void; reopened?: boolean }> = ({ onOpenGuide, reopened = false }) => {
  const [page, setPage] = useState<ReadinessPage | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    factoryApi.getReadiness().then((r) => setPage(readinessPage(r)), (e: unknown) => setError(failed('load the setup status', e)));
  }, []);
  if (error) return <ErrorBanner error={error} />;
  if (!page) return <div className="text-slate-500">Loading setup status...</div>;
  return <ReadinessPanel page={page} reopened={reopened} onOpenGuide={onOpenGuide} />;
};

/** The page body. A collapsed page (every delivered check passes) shows only the one line until Setup is clicked. */
export const ReadinessPanel: React.FC<{ page: ReadinessPage; reopened: boolean; onOpenGuide?: () => void }> = ({ page, reopened, onOpenGuide }) => {
  if (!pageIsOpen(page, reopened)) {
    return (
      <div className="space-y-2 max-w-3xl" data-testid="readiness-view" data-collapsed="true">
        <p className="text-emerald-700 dark:text-emerald-400">Every delivered check passes.</p>
      </div>
    );
  }
  return (
    <div className="space-y-4 max-w-3xl" data-testid="readiness-view">
      <h2 className="text-lg font-semibold">{screenTitle('readiness')}</h2>
      {page.collapsed && <p className="text-emerald-700 dark:text-emerald-400">Every delivered check passes.</p>}
      <ol className="space-y-2">
        {page.unmet.map((r) => (
          <li key={r.id} className="rounded border border-slate-300 dark:border-slate-700 p-3" data-row={r.id}>
            <div className="font-medium">{r.label} <span className={r.status === 'red' ? 'text-rose-600' : 'text-amber-600'}>({r.status})</span></div>
            <div className="text-sm text-slate-600 dark:text-slate-400">{r.cause}</div>
            <div className="text-sm">Fix: {r.fix}</div>
          </li>
        ))}
      </ol>
      {page.notDelivered.length > 0 && (
        <ul className="space-y-1 text-sm text-slate-500">
          {page.notDelivered.map((n) => (
            <li key={n.id} data-row={n.id}>{n.label}: {n.text}</li>
          ))}
        </ul>
      )}
      {onOpenGuide && (
        <button type="button" onClick={onOpenGuide} className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700">Open the setup guide</button>
      )}
    </div>
  );
};
