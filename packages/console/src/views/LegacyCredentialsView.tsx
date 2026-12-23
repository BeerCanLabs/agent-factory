import React, { useEffect, useId, useState } from 'react';
import { factoryApi } from '../api/client.js';
import { formatLegacyTimestamp, legacyCredentialRows, legacyCredentialSuccess, type LegacyCredentialRow } from './legacy-credentials-model.js';
import { failed } from '../components/friendly-error.js';
import { ErrorBanner } from '../components/ErrorBanner.js';
import { screenTitle } from '../copy/screen-names.js';

/** Slice 5 (#566): operators see remaining old-credential use before Phase 3 removes those paths. */
export const LegacyCredentialsView: React.FC = () => {
  const headingId = useId();
  const [rows, setRows] = useState<LegacyCredentialRow[]>(() => legacyCredentialRows([]));
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let cancelled = false;
    let seq = 0;
    let activeAbort: AbortController | null = null;
    const load = () => {
      const mySeq = ++seq;
      activeAbort?.abort();
      const controller = new AbortController();
      activeAbort = controller;
      factoryApi.legacyCredentialUse({ signal: controller.signal })
        .then((report) => {
          if (cancelled || mySeq !== seq) return;
          const next = legacyCredentialSuccess(report.kinds);
          setRows(next.rows);
          setError(next.error);
        })
        .catch((err: unknown) => {
          if (cancelled || mySeq !== seq) return;
          if (err && typeof err === 'object' && 'name' in err && (err as { name?: unknown }).name === 'AbortError') return;
          setError(failed('load who still uses old credentials', err));
        })
        .finally(() => {
          if (!cancelled && mySeq === seq) activeAbort = null;
        });
    };
    const refresh = () => {
      if (document.visibilityState === 'visible') load();
    };
    // Do not refetch this report on factory-grants-stale. Its own response still carries that
    // header while the token's grants_v is behind, which would fetch again forever.
    document.addEventListener('visibilitychange', refresh);
    const interval = window.setInterval(refresh, 60_000);
    refresh();
    return () => {
      cancelled = true;
      seq += 1;
      activeAbort?.abort();
      activeAbort = null;
      document.removeEventListener('visibilitychange', refresh);
      window.clearInterval(interval);
    };
  }, []);

  return (
    <div className="space-y-4 text-xs max-w-5xl">
      <div className="space-y-2">
        <h2 id={headingId} className="text-sm font-semibold text-slate-900 dark:text-white">{screenTitle('legacy-credentials')}</h2>
        <p className="text-slate-500 dark:text-slate-400">
          These paths still sign people in. "Since start" counts requests on this control plane since it booted. "Ledger samples" are the audit rows (one per caller and key every 15 minutes) and stay after a restart. An empty since-start count is not a reason to turn a path off.
        </p>
      </div>
      {error ? <ErrorBanner error={error} /> : null}
      <div tabIndex={0} role="region" aria-labelledby={headingId} className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
        <table className="w-full text-left">
          <thead className="bg-slate-50 dark:bg-slate-900/60 text-[10px] uppercase tracking-wide text-slate-500">
            <tr>
              <th scope="col" className="px-3 py-2 font-semibold">Credential</th>
              <th scope="col" className="px-3 py-2 font-semibold">Since start</th>
              <th scope="col" className="px-3 py-2 font-semibold">Ledger samples</th>
              <th scope="col" className="px-3 py-2 font-semibold">Last seen</th>
              <th scope="col" className="px-3 py-2 font-semibold">Who</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} className="border-t border-slate-200 dark:border-slate-800 align-top">
                <th scope="row" className="px-3 py-2 font-normal text-left">
                  <div className="font-medium text-slate-800 dark:text-slate-200">{row.label}</div>
                  <div className="text-slate-500">{row.detail}</div>
                </th>
                <td className="px-3 py-2 font-mono tabular-nums">{row.count}</td>
                <td className="px-3 py-2 font-mono tabular-nums">{row.ledgerSamples}</td>
                <td className="px-3 py-2 font-mono tabular-nums text-slate-500 whitespace-nowrap" title={row.lastSeenAt}>
                  {formatLegacyTimestamp(row.lastSeenAt)}
                </td>
                <td className="px-3 py-2 text-slate-500">
                  {row.recent.length === 0
                    ? '—'
                    : row.recent.slice(0, 5).map((sample, i) => (
                        <div key={`${sample.ts}-${sample.actor ?? ''}-${sample.path}-${i}`}>
                          {sample.actor ?? 'unknown'} · {sample.path}
                          {sample.keyId ? ` · ${sample.keyId}` : ''}
                          {sample.ts ? (
                            <span className="text-slate-400" title={sample.ts}> · {formatLegacyTimestamp(sample.ts)}</span>
                          ) : null}
                        </div>
                      ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};
