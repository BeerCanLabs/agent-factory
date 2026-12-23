import React, { useState, useEffect } from 'react';
import { FileText, CheckCircle2, ShieldCheck, Download, Search, Hash, Clock, User, AlertTriangle } from 'lucide-react';
import type { LedgerEvent } from '../api/types.js';
import { factoryApi } from '../api/client.js';
import { failed, friendlyText } from '../components/friendly-error.js';
import { ErrorBanner } from '../components/ErrorBanner.js';
import { EmptyState } from '../components/EmptyState.js';
import { screenTitle } from '../copy/screen-names.js';

export const LedgerView: React.FC = () => {
  const [events, setEvents] = useState<LedgerEvent[]>([]);
  const [selectedEvent, setSelectedEvent] = useState<LedgerEvent | null>(null);
  const [filterQuery, setFilterQuery] = useState('');
  const [isVerifying, setIsVerifying] = useState(false);
  const [verifyResult, setVerifyResult] = useState<{ ok: boolean; checkpoints: number; reason?: string; requestFailed?: boolean } | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<unknown>(null);

  useEffect(() => {
    async function load() {
      try {
        const data = await factoryApi.getLedger(50);
        setEvents(data);
        setLoadError(null);
        setLoaded(true);
        if (data.length > 0) setSelectedEvent(data[0]);
      } catch (err) {
        setLoadError(failed('load the activity log', err));
      }
    }
    load();
  }, []);

  const handleVerify = async () => {
    setIsVerifying(true);
    try {
      const res = await factoryApi.verifyLedgerWorm();
      setVerifyResult({ ok: res.ok, checkpoints: res.checkpointsChecked, reason: res.reason });
    } catch (err: any) {
      setVerifyResult({ ok: false, checkpoints: 0, reason: friendlyText(failed('check the activity log', err)), requestFailed: true });
    } finally {
      setIsVerifying(false);
    }
  };

  const handleExport = () => {
    const dataStr = 'data:text/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(events, null, 2));
    const downloadAnchor = document.createElement('a');
    downloadAnchor.setAttribute('href', dataStr);
    downloadAnchor.setAttribute('download', `agent-factory-ledger-${new Date().toISOString()}.json`);
    document.body.appendChild(downloadAnchor);
    downloadAnchor.click();
    downloadAnchor.remove();
  };

  const filteredEvents = events.filter((e) => {
    const q = filterQuery.toLowerCase();
    return (
      e.type.toLowerCase().includes(q) ||
      (e.agentId && e.agentId.toLowerCase().includes(q)) ||
      e.actor.toLowerCase().includes(q) ||
      (e.runId && e.runId.toLowerCase().includes(q)) ||
      (e.parentRunId && e.parentRunId.toLowerCase().includes(q)) ||
      e.hash.toLowerCase().includes(q)
    );
  });

  return (
    <div className="space-y-6">
      {/* Header & Verification Bar */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-slate-900 dark:text-white flex items-center space-x-2">
            <FileText className="w-5 h-5 text-blue-500" />
            <span>{screenTitle('ledger')}</span>
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            A record of every action in this factory. Each entry is chained to the one before it, so a change shows up when the log is checked.
          </p>
        </div>

        <div className="flex items-center space-x-3">
          <button
            onClick={handleVerify}
            disabled={isVerifying}
            className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-xs font-semibold flex items-center space-x-1.5 shadow transition"
          >
            <ShieldCheck className="w-4 h-4" />
            <span>{isVerifying ? 'Checking the activity log…' : 'Check the activity log'}</span>
          </button>
          <button
            onClick={handleExport}
            className="px-3 py-2 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700 rounded-lg text-xs font-semibold flex items-center space-x-1.5 transition"
          >
            <Download className="w-4 h-4" />
            <span>Export JSON</span>
          </button>
        </div>
      </div>

      {/* Verify Result Toast / Alert */}
      {verifyResult && (
        verifyResult.ok ? (
          <div className="bg-emerald-100 dark:bg-emerald-950/80 border border-emerald-300 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300 p-4 rounded-xl flex items-center justify-between text-xs animate-fade-in" role="status">
            <div className="flex items-center space-x-2.5">
              <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <div>
                <span className="font-bold">Check passed: nothing in the activity log was changed.</span>
                <p className="text-emerald-700 dark:text-emerald-400/80 mt-0.5">
                  All {verifyResult.checkpoints} audit checkpoints verified against cloud object-lock immutable sinks. Hash chain unbroken.
                </p>
              </div>
            </div>
            <button onClick={() => setVerifyResult(null)} className="text-emerald-600 dark:text-emerald-400 hover:text-emerald-800 dark:hover:text-emerald-200 text-xs">
              Dismiss
            </button>
          </div>
        ) : (
          <div className="bg-rose-100 dark:bg-rose-950/80 border border-rose-300 dark:border-rose-800 text-rose-800 dark:text-rose-300 p-4 rounded-xl flex items-center justify-between text-xs animate-fade-in" role="alert">
            <div className="flex items-center space-x-2.5">
              <AlertTriangle className="w-5 h-5 text-rose-600 dark:text-rose-400 shrink-0" />
              <div>
                {verifyResult.requestFailed ? (
                  <>
                    <span className="font-bold">Couldn't check the ledger.</span>
                    <p className="text-rose-700 dark:text-rose-400/80 mt-0.5">{verifyResult.reason}</p>
                  </>
                ) : (
                  <>
                    <span className="font-bold">Check failed: the activity log does not match its saved copy.</span>
                    <p className="text-rose-700 dark:text-rose-400/80 mt-0.5">
                      Ledger verification detected tampered or unverified records: {verifyResult.reason || 'Hash chain mismatch or unreachable sink'}.
                    </p>
                  </>
                )}
              </div>
            </div>
            <button onClick={() => setVerifyResult(null)} className="text-rose-600 dark:text-rose-400 hover:text-rose-800 dark:hover:text-rose-200 text-xs">
              Dismiss
            </button>
          </div>
        )
      )}

      {loadError ? <ErrorBanner error={loadError} /> : null}

      {/* Search Input */}
      <div className="relative">
        <Search className="w-4 h-4 absolute left-3 top-2.5 text-slate-400" />
        <input
          type="text"
          placeholder="Filter ledger by event type, agent, Cloudflare actor identity, or cryptographic hash..."
          value={filterQuery}
          onChange={(e) => setFilterQuery(e.target.value)}
          className="w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl pl-9 pr-4 py-2 text-xs text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-blue-500 shadow-sm transition-colors"
        />
      </div>

      {/* Split View: Event Table & Payload Inspector */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Event List */}
        {loaded && events.length === 0 ? (
          <div className="lg:col-span-2">
            <EmptyState title="No activity recorded yet." />
          </div>
        ) : (
        <div className="lg:col-span-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden shadow-sm transition-colors">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-100 dark:bg-slate-950/80 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 uppercase text-[10px] tracking-wider font-semibold">
                <tr>
                  <th className="py-3 px-4">Timestamp</th>
                  <th className="py-3 px-4">Event Type</th>
                  <th className="py-3 px-4">Agent</th>
                  <th className="py-3 px-4">Actor</th>
                  <th className="py-3 px-4">Parent</th>
                  <th className="py-3 px-4">Spend</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800/60 font-mono">
                {filteredEvents.map((evt) => {
                  const isSelected = selectedEvent?.id === evt.id;
                  return (
                    <tr
                      key={evt.id}
                      onClick={() => setSelectedEvent(evt)}
                      className={`cursor-pointer transition ${
                        isSelected
                          ? 'bg-blue-50 dark:bg-blue-950/40 text-blue-900 dark:text-blue-200'
                          : 'hover:bg-slate-50 dark:hover:bg-slate-800/40 text-slate-700 dark:text-slate-300'
                      }`}
                    >
                      <td className="py-2.5 px-4 text-[11px] text-slate-500 dark:text-slate-400">
                        {new Date(evt.timestamp).toLocaleTimeString()}
                      </td>
                      <td className="py-2.5 px-4 font-sans font-bold text-slate-900 dark:text-white text-xs">{evt.type}</td>
                      <td className="py-2.5 px-4 text-emerald-600 dark:text-emerald-400 font-semibold">{evt.agentId || '—'}</td>
                      <td className="py-2.5 px-4 text-[11px] text-slate-600 dark:text-slate-300 truncate max-w-[140px]">{evt.actor}</td>
                      <td className="py-2.5 px-4 text-[11px]">
                        {evt.parentRunId ? (
                          <button
                            type="button"
                            title={`Show run ${evt.parentRunId}`}
                            className="text-blue-600 dark:text-blue-400 underline"
                            onClick={(ev) => {
                              ev.stopPropagation();
                              setFilterQuery(evt.parentRunId ?? '');
                            }}
                          >
                            {evt.parentAgentId ?? 'parent'} · {evt.parentRunId.slice(0, 8)}
                          </button>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="py-2.5 px-4 text-slate-800 dark:text-slate-200 font-sans">
                        {evt.spendUsd ? `$${evt.spendUsd.toFixed(3)}` : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
        )}

        {/* Selected Event Payload Detail */}
        {selectedEvent && (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4 shadow-sm transition-colors">
            <div className="border-b border-slate-200 dark:border-slate-800 pb-3">
              <span className="text-[10px] uppercase font-bold text-slate-400 dark:text-slate-500">Event details</span>
              <h3 className="text-sm font-bold text-slate-900 dark:text-white mt-0.5">{selectedEvent.type}</h3>
              <p className="font-mono text-[11px] text-slate-500 dark:text-slate-400 mt-1 flex items-center space-x-1">
                <Clock className="w-3 h-3 text-slate-400" />
                <span>{selectedEvent.timestamp}</span>
              </p>
            </div>

            <div className="space-y-2 text-xs">
              <div className="flex items-center space-x-1.5 text-slate-500 dark:text-slate-400">
                <User className="w-3.5 h-3.5 text-blue-500" />
                <span>Actor Identity:</span>
              </div>
              <div className="bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded px-2.5 py-1 text-slate-800 dark:text-slate-200 font-mono text-[11px] break-all">
                {selectedEvent.actor}
              </div>

              <div className="flex items-center space-x-1.5 text-slate-500 dark:text-slate-400 pt-1">
                <Hash className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                <span>SHA-256 Event Hash:</span>
              </div>
              <div className="bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded px-2.5 py-1 text-emerald-600 dark:text-emerald-400 font-mono text-[10px] break-all">
                {selectedEvent.hash}
              </div>
            </div>

            <div className="space-y-1.5 pt-1">
              <span className="text-xs font-semibold text-slate-700 dark:text-slate-300">Payload Attributes:</span>
              <pre className="bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg p-3 text-xs font-mono text-slate-800 dark:text-slate-200 overflow-x-auto max-h-56">
                {JSON.stringify(selectedEvent.payload, null, 2)}
              </pre>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
