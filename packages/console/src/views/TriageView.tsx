import React, { useState, useEffect } from 'react';
import { AlertOctagon, AlertTriangle, ShieldCheck, Flame, Bug, RefreshCw } from 'lucide-react';
import type { AgentRecord, TriageIncident } from '../api/types.js';
import { factoryApi } from '../api/client.js';
import { loadTriage, watchdogSummary } from './triage-model.js';

export const TriageView: React.FC = () => {
  const [incidents, setIncidents] = useState<TriageIncident[]>([]);
  const [agents, setAgents] = useState<AgentRecord[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const loadIncidents = async () => {
    setIsRefreshing(true);
    try {
      // #1332: the watchdog card reads the fleet states as well as the incident stream, so it cannot say Normal while an
      // agent is quarantined or crash-looping, and a failed read shows Unknown rather than Normal.
      const data = await loadTriage(factoryApi);
      setIncidents(data.incidents);
      setAgents(data.agents);
      setLoadFailed(data.loadFailed);
    } finally {
      setIsRefreshing(false);
    }
  };

  useEffect(() => {
    loadIncidents();
  }, []);

  const getSeverityBadge = (sev: string) => {
    switch (sev) {
      case 'CRITICAL':
        return (
          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-red-950 text-red-400 border border-red-800">
            CRITICAL
          </span>
        );
      case 'ERROR':
        return (
          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-950 text-amber-400 border border-amber-800">
            ERROR
          </span>
        );
      default:
        return (
          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-800 text-slate-300 border border-slate-700">
            WARNING
          </span>
        );
    }
  };

  const watchdog = watchdogSummary(agents, incidents, { loadFailed });
  const watchdogNames = [
    ...watchdog.quarantined.map((id) => `${id} (quarantined)`),
    ...watchdog.crashLooping.map((id) => `${id} (crash-looping)`),
    ...watchdog.inError.map((id) => `${id} (in error)`),
    ...watchdog.recentFailures.map((id) => `${id} (recent failures)`),
    ...watchdog.operatorPaused.map((id) => `${id} (paused by an operator)`),
  ].join(', ');

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-bold text-slate-900 dark:text-white flex items-center space-x-2">
            <AlertOctagon className="w-5 h-5 text-red-500 dark:text-red-400" />
            <span>Triage & Unified Fault Center</span>
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            Centralized error and crash stream: container OOMs, pre-flight secret validation failures, and egress timeouts.
          </p>
        </div>

        <button
          onClick={loadIncidents}
          disabled={isRefreshing}
          className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-lg text-xs font-semibold flex items-center space-x-1.5 border border-slate-300 dark:border-slate-700 transition"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin text-emerald-500' : ''}`} />
          <span>Refresh Incidents</span>
        </button>
      </div>

      {/* Incident Status Overview */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex items-center space-x-3 shadow-sm transition-colors">
          {watchdog.tone === 'normal' ? (
            <div className="w-10 h-10 rounded-lg bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 flex items-center justify-center font-bold">
              <ShieldCheck className="w-5 h-5" />
            </div>
          ) : watchdog.tone === 'unknown' ? (
            <div className="w-10 h-10 rounded-lg bg-slate-500/20 text-slate-600 dark:text-slate-400 flex items-center justify-center font-bold">
              <AlertTriangle className="w-5 h-5" />
            </div>
          ) : (
            <div className="w-10 h-10 rounded-lg bg-red-500/20 text-red-600 dark:text-red-400 flex items-center justify-center font-bold">
              <AlertOctagon className="w-5 h-5" />
            </div>
          )}
          <div>
            <div className="text-xs text-slate-500 dark:text-slate-400">Crash-Loop Watchdog</div>
            <div
              data-testid="watchdog-summary"
              title={watchdogNames || undefined}
              className={`text-sm font-bold ${watchdog.tone === 'normal' ? 'text-emerald-600 dark:text-emerald-400' : watchdog.tone === 'unknown' ? 'text-slate-600 dark:text-slate-400' : 'text-red-600 dark:text-red-400'}`}
            >
              {watchdog.label}
            </div>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex items-center space-x-3 shadow-sm transition-colors">
          <div className="w-10 h-10 rounded-lg bg-amber-500/20 text-amber-600 dark:text-amber-400 flex items-center justify-center font-bold">
            <AlertTriangle className="w-5 h-5" />
          </div>
          <div>
            <div className="text-xs text-slate-500 dark:text-slate-400">Active Faults (24h)</div>
            <div className="text-sm font-bold text-slate-900 dark:text-white">{loadFailed ? 'Unknown: could not load' : `${incidents.length} Logged Incidents`}</div>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex items-center space-x-3 shadow-sm transition-colors">
          <div className="w-10 h-10 rounded-lg bg-blue-500/20 text-blue-600 dark:text-blue-400 flex items-center justify-center font-bold">
            <Flame className="w-5 h-5" />
          </div>
          <div>
            <div className="text-xs text-slate-500 dark:text-slate-400">Alert Notification Sink</div>
            <div className="text-sm font-bold text-slate-700 dark:text-slate-300">AWS EventBridge & SQS</div>
          </div>
        </div>
      </div>

      {/* Incident List */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden shadow-sm transition-colors">
        <div className="p-4 border-b border-slate-200 dark:border-slate-800 font-bold text-sm text-slate-900 dark:text-white flex items-center space-x-2">
          <Bug className="w-4 h-4 text-slate-400" />
          <span>Incident Stream</span>
        </div>

        <div className="divide-y divide-slate-200 dark:divide-slate-800/60">
          {incidents.map((inc) => (
            <div key={inc.id} className="p-4 hover:bg-slate-50 dark:hover:bg-slate-850 transition space-y-2">
              <div className="flex items-center justify-between text-xs">
                <div className="flex items-center space-x-2">
                  <span className="font-mono text-slate-500 dark:text-slate-400 font-bold">{inc.id}</span>
                  {getSeverityBadge(inc.severity)}
                  <span className="font-mono text-emerald-600 dark:text-emerald-400 font-semibold">{inc.agentId}</span>
                  <span className="text-slate-600 dark:text-slate-400 uppercase text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                    {inc.category}
                  </span>
                </div>
                <span className="text-slate-400 dark:text-slate-500 font-mono text-[11px]">{new Date(inc.timestamp).toLocaleString()}</span>
              </div>
              <p className="text-xs text-slate-800 dark:text-slate-200 leading-relaxed font-mono bg-slate-50 dark:bg-slate-950 p-2.5 rounded border border-slate-200 dark:border-slate-800">
                {inc.message}
              </p>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
