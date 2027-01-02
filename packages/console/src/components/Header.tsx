import React, { useEffect, useState } from 'react';
import {
  ShieldCheck,
  UserCheck,
  RefreshCw,
  AlertTriangle,
  CheckCircle,
  Database,
  Sun,
  Moon,
  Bell,
  LogOut,
  LayoutDashboard,
  Box,
  Gamepad2,
  MessageSquare,
  Plug,
} from 'lucide-react';
import { useAuth } from '../auth/CloudflareAuth.js';
import { decideSummary, type AgentNames } from '../auth/decide-model.js';
import { showsFactoryInternals } from '../auth/privileges.js';
import { useTheme } from '../context/ThemeContext.js';
import { factoryApi, signOut } from '../api/client.js';
import {
  CONSOLE_CONFIG_PATH,
  DEFAULT_CONSOLE_CONFIG,
  installedHeads,
  parseConsoleConfig,
  resolveActiveHead,
  type ConsoleConfig,
  type FactoryHeadId,
  type FactoryHeadItem,
} from './head-switcher.js';
import { isOverworldShortcut, LENS_OVERWORLD_PATH } from '../lens/return-to.js';

interface HeaderProps {
  onRefresh: () => void;
  isRefreshing: boolean;
  updateCount?: number;
  onOpenUpdates?: () => void;
  /** X1204: reopen the welcome and tour from the user menu. */
  onOpenTour?: () => void;
  activeHead?: FactoryHeadId;
  /** Overrides the installed heads from `/console-config.json` (tests, embedding). */
  heads?: readonly FactoryHeadItem[];
  /** Overrides the environment badge from `/console-config.json`. Null hides it. */
  environmentLabel?: string | null;
  /** GAP-438: agent id to name, so the role line names the person's agents ("Owner of Ada"). */
  agentNames?: AgentNames;
}

/** Reads what this deployment installed (heads, environment badge) once per page load. */
function useConsoleConfig(): ConsoleConfig {
  const [config, setConfig] = useState<ConsoleConfig>(DEFAULT_CONSOLE_CONFIG);
  useEffect(() => {
    let live = true;
    fetch(CONSOLE_CONFIG_PATH, { credentials: 'same-origin', headers: { accept: 'application/json' } })
      .then((r) => (r.ok ? r.json() : undefined))
      .then((body) => {
        if (live && body !== undefined) setConfig(parseConsoleConfig(body));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return config;
}

/** "an API key", "Google": how the chip says the person signed in. */
function plainProvider(label: string): string {
  const lower = label.toLowerCase();
  if (lower === 'api key') return 'a sign-in key';
  if (lower === 'static token') return 'a factory token';
  if (lower === 'factory access token') return 'a factory access token';
  if (lower === 'oidc token') return 'a sign-in token';
  return label;
}

function headIcon(id: FactoryHeadId): React.ReactNode {
  switch (id) {
    case 'garrison':
      return <Box className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />;
    case 'overworld':
      return <Gamepad2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />;
    case 'chat':
      return <MessageSquare className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />;
    case 'connect':
      return <Plug className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />;
    default:
      return <LayoutDashboard className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />;
  }
}

export const Header: React.FC<HeaderProps> = ({
  onRefresh,
  isRefreshing,
  updateCount,
  onOpenUpdates,
  onOpenTour,
  activeHead,
  heads: headsOverride,
  environmentLabel: labelOverride,
  agentNames,
}) => {
  const { user, whoami, hasRole } = useAuth();
  // GAP-445 (d6): the activity-log check is for people who run the factory (it reads the whole log's checkpoints).
  const checksActivityLog = showsFactoryInternals(whoami, hasRole('operator'));
  const roleText = decideSummary(whoami, agentNames);
  const { theme, toggleTheme } = useTheme();
  const [verifyingWorm, setVerifyingWorm] = useState(false);
  const [wormStatus, setWormStatus] = useState<'verified' | 'unverified' | null>(null);
  const currentHead = activeHead ?? resolveActiveHead(typeof window !== 'undefined' ? window.location.pathname : '/');
  const config = useConsoleConfig();
  const heads = headsOverride ?? installedHeads(config);
  const environmentLabel = labelOverride !== undefined ? labelOverride : config.environmentLabel;
  const overworldInstalled = heads.some((h) => h.id === 'overworld');

  useEffect(() => {
    if (!overworldInstalled) return;
    const onKey = (event: KeyboardEvent) => {
      if (!isOverworldShortcut(event)) return;
      const path = window.location.pathname;
      if (path === LENS_OVERWORLD_PATH || path.startsWith(`${LENS_OVERWORLD_PATH}/`)) return;
      event.preventDefault();
      window.location.assign(LENS_OVERWORLD_PATH);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [overworldInstalled]);

  const handleVerifyWorm = async () => {
    setVerifyingWorm(true);
    try {
      const res = await factoryApi.verifyLedgerWorm();
      if (res.ok && res.worm) {
        setWormStatus('verified');
      } else {
        setWormStatus('unverified');
      }
    } catch {
      setWormStatus('unverified');
    } finally {
      setVerifyingWorm(false);
    }
  };

  return (
    <header className="bg-white/80 dark:bg-slate-900/80 backdrop-blur-md border-b border-slate-200 dark:border-slate-800 sticky top-0 z-30 px-6 py-3 flex flex-wrap items-center justify-between gap-3 transition-colors">
      {/* Brand & Environment */}
      <div className="flex items-center space-x-3">
        <div className="w-8 h-8 rounded-lg bg-emerald-500/20 border border-emerald-500/40 flex items-center justify-center text-emerald-600 dark:text-emerald-400 font-bold text-lg shadow-sm" aria-hidden="true">
          ⚡
        </div>
        <div>
          <div className="flex items-center space-x-2">
            <h1 className="text-base font-bold tracking-tight text-slate-900 dark:text-white">Agent Factory</h1>
            {environmentLabel && (
              <span
                data-testid="environment-label"
                className="text-[10px] uppercase font-semibold px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-300 dark:border-emerald-800/60"
              >
                {environmentLabel}
              </span>
            )}
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">Your agents, their costs and their approvals</p>
        </div>
      </div>

      {/* First-party factory head switcher */}
      <nav aria-label="Factory heads">
        <ul className="flex flex-wrap items-center gap-1 list-none m-0 p-1 rounded-lg bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
          {heads.map((head) => {
            const isActive = currentHead === head.id;
            return (
              <li key={head.id}>
                <a
                  href={head.href}
                  aria-current={isActive ? 'page' : undefined}
                  className={`inline-flex items-center gap-1.5 min-h-[28px] px-2.5 py-1 rounded-md text-xs whitespace-nowrap transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-500 ${
                    isActive
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white font-semibold shadow-sm border border-slate-300 dark:border-slate-600'
                      : 'text-slate-600 dark:text-slate-300 font-medium hover:text-slate-900 dark:hover:text-white hover:bg-slate-200/60 dark:hover:bg-slate-800/60 border border-transparent'
                  }`}
                >
                  {headIcon(head.id)}
                  <span>{head.label}</span>
                  {isActive && <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-emerald-500" />}
                </a>
              </li>
            );
          })}
        </ul>
      </nav>

      {/* Global Status Telemetry */}
      <div className="hidden md:flex items-center space-x-6 text-xs">
        {/* WORM Status */}
        {checksActivityLog && (
        <div data-activity-log-check className="flex items-center space-x-2 bg-slate-100 dark:bg-slate-950 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800">
          <Database className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
          <span className="text-slate-600 dark:text-slate-400 font-medium">Activity log</span>
          {wormStatus === 'verified' ? (
            <span className="flex items-center text-emerald-600 dark:text-emerald-400 font-semibold space-x-1">
              <CheckCircle className="w-3.5 h-3.5" />
              <span>checked, unchanged</span>
            </span>
          ) : wormStatus === 'unverified' ? (
            <span data-ledger-badge="unverified" className="flex items-center text-amber-600 dark:text-amber-400 font-semibold space-x-1">
              <AlertTriangle className="w-3.5 h-3.5" />
              <span>check failed</span>
            </span>
          ) : (
            // GAP-425: nothing is claimed about the ledger until a check has run.
            <span data-ledger-badge="not-checked" className="text-slate-500 dark:text-slate-400 font-semibold">not checked for changes</span>
          )}
          <button
            onClick={handleVerifyWorm}
            disabled={verifyingWorm}
            className="ml-2 text-[10px] bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 transition"
          >
            {verifyingWorm ? 'Checking...' : 'Check for changes'}
          </button>
        </div>
        )}

        {/* Update Notifications Bell */}
        {onOpenUpdates && (
          <button
            onClick={onOpenUpdates}
            className="relative p-1.5 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white bg-slate-100 dark:bg-slate-950 hover:bg-slate-200 dark:hover:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-800 transition"
            title="Agent updates"
            aria-label="Agent updates"
          >
            <Bell className="w-4 h-4" />
            {updateCount !== undefined && updateCount > 0 && (
              <span className="absolute -top-1 -right-1 flex h-4 w-4 items-center justify-center rounded-full bg-emerald-500 text-[10px] font-bold text-white shadow-sm ring-2 ring-white dark:ring-slate-900 animate-pulse">
                {updateCount}
              </span>
            )}
          </button>
        )}

        {/* Refresh */}
        <button
          onClick={onRefresh}
          disabled={isRefreshing}
          className="p-1.5 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white bg-slate-100 dark:bg-slate-950 hover:bg-slate-200 dark:hover:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-800 transition"
          title="Refresh"
          aria-label="Refresh"
        >
          <RefreshCw className={`w-4 h-4 ${isRefreshing ? 'animate-spin text-emerald-500' : ''}`} />
        </button>

        {/* Theme Toggle */}
        <button
          onClick={toggleTheme}
          className="p-1.5 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white bg-slate-100 dark:bg-slate-950 hover:bg-slate-200 dark:hover:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-800 transition flex items-center justify-center"
          title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
          aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
        >
          {theme === 'dark' ? (
            <Sun className="w-4 h-4 text-amber-400 hover:text-amber-300" />
          ) : (
            <Moon className="w-4 h-4 text-indigo-600 hover:text-indigo-700" />
          )}
        </button>
      </div>

      {/* Identity chip (whoami signedInWith) and the read-only role line */}
      <div className="flex items-center space-x-3">
        {/* X1203, GAP-438: one read-only line: who this person is here and what they may do. No role drop-down. */}
        {roleText && (
        <div data-testid="decide-summary" className="flex items-center bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg px-3 py-1.5 text-xs">
          <ShieldCheck className="w-3.5 h-3.5 text-blue-500 mr-1.5" />
          <span className="text-emerald-600 dark:text-emerald-400 font-semibold">{roleText}</span>
        </div>
        )}

        {/* User Identity Chip */}
        <div className="flex items-center space-x-2 bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg px-3 py-1.5 text-xs">
          <div className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
          <UserCheck className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
          <span className="font-semibold text-slate-800 dark:text-slate-200 hidden sm:inline" data-testid="signed-in-name">{user.name || user.email}</span>
          {/* GAP-438 (#1378): how they signed in, in words; never the raw principal id or key type in capitals. */}
          {user.provider && user.provider !== 'none' && (
            <span className="text-[10px] text-slate-500 dark:text-slate-400 hidden lg:inline" data-testid="signed-in-with">signed in with {plainProvider(user.provider)}</span>
          )}
        </div>
        {onOpenTour && (
          <button
            type="button"
            onClick={onOpenTour}
            data-testid="reopen-tour"
            className="text-xs px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800 transition"
          >
            Tour
          </button>
        )}
        <button
          type="button"
          onClick={() => void signOut()}
          title="Sign out"
          aria-label="Sign out"
          className="flex items-center space-x-1 text-xs px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 text-slate-700 dark:text-slate-300 hover:bg-red-50 hover:text-red-700 dark:hover:bg-red-950/40 dark:hover:text-red-400 transition"
        >
          <LogOut className="w-3.5 h-3.5" />
          <span>Sign out</span>
        </button>
      </div>
    </header>
  );
};
