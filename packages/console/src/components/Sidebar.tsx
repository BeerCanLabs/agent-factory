import React from 'react';
import {
  Users,
  Terminal,
  CheckSquare,
  DollarSign,
  FileText,
  AlertOctagon,
  Cpu,
  LogOut,
  ExternalLink,
  KeyRound,
  Puzzle,
  Server,
  Fingerprint,
  Sparkles,
  LogIn,
  ListChecks,
  MessageSquare,
} from 'lucide-react';
import { useAuth } from '../auth/CloudflareAuth.js';
import { canAccessSubscriptions, canManageFactorySubscriptions, canManagePeople, holds } from '../auth/access-gate.js';
import type { AgentRecord } from '../api/types.js';
import { channelsOffered } from '../views/channels-model.js';
import { buildUnreadAgentEntries, resolveUnreadTotal, unreadDmAriaLabel } from './unread-dm-model.js';

export type ScreenId =
  | 'guide'
  | 'readiness'
  | 'fleet'
  | 'workbench'
  | 'credentials'
  | 'identities'
  | 'skills'
  | 'systems'
  | 'models'
  | 'subscriptions'
  | 'approvals'
  | 'finops'
  | 'ledger'
  | 'triage'
  | 'studio'
  | 'people'
  | 'profile'
  | 'keys'
  | 'sign-in'
  | 'channels'
  | 'legacy-credentials';

interface SidebarProps {
  currentScreen: ScreenId;
  onSelectScreen: (screen: ScreenId) => void;
  pendingApprovalsCount: number;
  activeAgentsCount: number;
  outstandingCredentialsCount?: number;
  unreadDmsTotal?: number;
  unreadByAgent?: Record<string, number>;
  agents?: ReadonlyArray<Pick<AgentRecord, 'id' | 'name'>>;
  selectedAgentId?: string;
  onSelectAgentDm?: (agentId: string) => void;
}

interface NavSection {
  office: string;
  items: Array<{
    id: ScreenId;
    label: string;
    icon: React.ReactNode;
    badge?: string | number;
    badgeAriaLabel?: string;
    badgeColor?: string;
  }>;
}

export const Sidebar: React.FC<SidebarProps> = ({
  currentScreen,
  onSelectScreen,
  pendingApprovalsCount,
  activeAgentsCount,
  outstandingCredentialsCount = 0,
  unreadDmsTotal,
  unreadByAgent = {},
  agents = [],
  selectedAgentId,
  onSelectAgentDm,
}) => {
  const totalUnread = resolveUnreadTotal(unreadDmsTotal, unreadByAgent);
  const unreadAgents = buildUnreadAgentEntries(agents, unreadByAgent);
  const { activeRole, hasRole, whoami } = useAuth();
  const isAdmin = hasRole('admin');
  const managesPeople = canManagePeople(whoami);
  const seesSubscriptions = canAccessSubscriptions(whoami);
  const managesFactorySubs = canManageFactorySubscriptions(whoami);
  const seesLegacyCredentials = holds(whoami, 'ledger.read');

  const navSections: NavSection[] = [
    {
      office: 'Executive Office',
      items: [
        { id: 'readiness' as const, label: 'Setup', icon: <ListChecks className="w-4 h-4" /> },
        {
          id: 'models',
          label: 'Models & Providers',
          icon: <Cpu className="w-4 h-4" />,
        },
        ...(seesSubscriptions
          ? [
              {
                id: 'subscriptions' as const,
                label: managesFactorySubs ? 'Subscriptions & BYOM' : 'My Subscriptions',
                icon: <Sparkles className="w-4 h-4" />,
              },
            ]
          : []),
      ],
    },
    {
      office: 'Property Manager',
      items: [
        {
          id: 'fleet',
          label: 'Fleet Command',
          icon: <Users className="w-4 h-4" />,
          badge: activeAgentsCount > 0 ? activeAgentsCount : undefined,
          badgeColor: 'bg-emerald-950 text-emerald-400 border border-emerald-800/80',
        },
        {
          id: 'workbench',
          label: 'Agent Workbench',
          icon: <Terminal className="w-4 h-4" />,
          badge: totalUnread > 0 ? totalUnread : undefined,
          badgeAriaLabel: totalUnread > 0 ? unreadDmAriaLabel(totalUnread) : undefined,
          badgeColor: 'bg-indigo-600 text-white border border-indigo-400/60',
        },
      ],
    },
    {
      office: 'Registrar',
      items: [
        {
          id: 'systems',
          label: 'Systems & Egress',
          icon: <Server className="w-4 h-4" />,
        },
        {
          id: 'skills',
          label: 'Skill Catalog',
          icon: <Puzzle className="w-4 h-4" />,
        },
        ...(isAdmin
          ? [
              {
                id: 'studio' as const,
                label: 'Cartridge Studio',
                icon: <Cpu className="w-4 h-4" />,
              },
            ]
          : []),
      ],
    },
    {
      office: 'Keymaster',
      items: [
        {
          id: 'credentials',
          label: 'Credentials & Vault',
          icon: <KeyRound className="w-4 h-4" />,
          badge: outstandingCredentialsCount > 0 ? outstandingCredentialsCount : undefined,
          badgeColor: 'bg-amber-950 text-amber-400 border border-amber-800/80',
        },
        { id: 'keys' as const, label: 'Your API Keys', icon: <KeyRound className="w-4 h-4" /> },
        { id: 'profile' as const, label: 'Profile', icon: <Users className="w-4 h-4" /> },
        ...(seesLegacyCredentials
          ? [{ id: 'legacy-credentials' as const, label: 'Who uses old keys', icon: <KeyRound className="w-4 h-4" /> }]
          : []),
        ...(managesPeople ? [{ id: 'people' as const, label: 'People & Access', icon: <Users className="w-4 h-4" /> }] : []),
        ...(channelsOffered(isAdmin) ? [{ id: 'channels' as const, label: 'Channels', icon: <MessageSquare className="w-4 h-4" /> }] : []),
        ...(isAdmin ? [{ id: 'sign-in' as const, label: 'Sign-in providers', icon: <LogIn className="w-4 h-4" /> }] : []),
        ...(isAdmin
          ? [
              {
                id: 'identities' as const,
                label: 'Identities & Access',
                icon: <Fingerprint className="w-4 h-4" />,
              },
            ]
          : []),
      ],
    },
    {
      office: 'Accountant',
      items: [
        {
          id: 'finops',
          label: 'FinOps & Pricing',
          icon: <DollarSign className="w-4 h-4" />,
        },
      ],
    },
    {
      office: 'Inspector',
      items: [
        {
          id: 'approvals',
          label: 'Approvals',
          icon: <CheckSquare className="w-4 h-4" />,
          badge: pendingApprovalsCount > 0 ? pendingApprovalsCount : undefined,
          badgeColor: 'bg-amber-950 text-amber-400 border border-amber-800/80 animate-pulse',
        },
        {
          id: 'triage',
          label: 'Triage & Incidents',
          icon: <AlertOctagon className="w-4 h-4" />,
        },
      ],
    },
    {
      office: 'Auditor',
      items: [
        {
          id: 'ledger',
          label: 'Immutable Ledger',
          icon: <FileText className="w-4 h-4" />,
        },
      ],
    },
  ];

  return (
    <aside className="w-64 bg-slate-100/70 dark:bg-slate-900/50 border-r border-slate-200 dark:border-slate-800 flex flex-col justify-between shrink-0 min-h-[calc(100vh-57px)] transition-colors overflow-y-auto">
      <div className="p-4 space-y-4">
        {navSections.map((section) => (
          <div key={section.office} className="space-y-1">
            <div className="px-3 py-1 text-[9px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500">
              {section.office}
            </div>
            {section.items.map((item) => {
              const isActive = currentScreen === item.id;
              return (
                <div key={item.id} className="space-y-1">
                  <button
                    onClick={() => onSelectScreen(item.id)}
                    className={`w-full flex items-center justify-between px-3 py-2 rounded-lg text-xs font-medium transition ${
                      isActive
                        ? 'bg-purple-500/10 text-purple-600 dark:text-purple-400 border border-purple-500/30'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 hover:bg-slate-200/50 dark:hover:bg-slate-800/50'
                    }`}
                  >
                    <div className="flex items-center space-x-2.5">
                      <span className={isActive ? 'text-purple-600 dark:text-purple-400' : 'text-slate-500 dark:text-slate-400'}>
                        {item.icon}
                      </span>
                      <span>{item.label}</span>
                    </div>
                    {item.badge !== undefined && (
                      <span
                        aria-label={item.badgeAriaLabel}
                        title={item.badgeAriaLabel}
                        data-unread-badge={item.id === 'workbench' ? 'total' : undefined}
                        className={`text-[10px] font-bold px-1.5 py-0.2 rounded-full ${item.badgeColor}`}
                      >
                        <span aria-hidden={item.badgeAriaLabel ? true : undefined}>{item.badge}</span>
                        {item.badgeAriaLabel && <span className="sr-only">{item.badgeAriaLabel}</span>}
                      </span>
                    )}
                  </button>
                  {item.id === 'workbench' && unreadAgents.length > 0 && (
                    <div className="pl-5 pr-1 space-y-1" aria-label="Unread agent messages">
                      {unreadAgents.map((entry) => {
                        const isSelectedAgent = currentScreen === 'workbench' && selectedAgentId === entry.agentId;
                        const label = unreadDmAriaLabel(entry.count, entry.agentName);
                        return (
                          <button
                            key={entry.agentId}
                            type="button"
                            onClick={() => (onSelectAgentDm ? onSelectAgentDm(entry.agentId) : onSelectScreen('workbench'))}
                            className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-md text-[11px] font-medium transition ${
                              isSelectedAgent
                                ? 'bg-indigo-500/10 text-indigo-600 dark:text-indigo-300 border border-indigo-500/30'
                                : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200/60 dark:hover:bg-slate-800/60'
                            }`}
                          >
                            <span className="truncate">{entry.agentName}</span>
                            <span
                              aria-label={label}
                              title={label}
                              data-unread-badge={entry.agentId}
                              className="text-[10px] font-bold px-1.5 py-0.2 rounded-full bg-indigo-950 text-indigo-300 border border-indigo-800/80"
                            >
                              <span aria-hidden="true">{entry.count}</span>
                              <span className="sr-only">{label}</span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>

      {/* Role Notice & Links */}
      <div className="p-4 border-t border-slate-200 dark:border-slate-800 space-y-3">
        <div className="bg-white dark:bg-slate-950 p-3 rounded-lg border border-slate-200 dark:border-slate-800/80 shadow-sm">
          <div className="text-[10px] uppercase font-bold text-slate-500">Effective Permissions</div>
          <div className="text-xs font-semibold text-slate-800 dark:text-slate-300 mt-0.5 flex items-center justify-between">
            <span className="capitalize">{activeRole}</span>
            <span className="text-[10px] text-emerald-700 dark:text-emerald-400 bg-emerald-100 dark:bg-emerald-950/60 px-1.5 py-0.5 rounded border border-emerald-300 dark:border-emerald-800">
              Active
            </span>
          </div>
          <p className="text-[11px] text-slate-600 dark:text-slate-400 mt-1 leading-relaxed">
            {activeRole === 'admin' && 'Full sovereign authority: cloud provisioning, budgets & purge.'}
            {activeRole === 'operator' && 'Operational authority: wake, dispatch, pause, model switch.'}
            {activeRole === 'viewer' && 'Read-only access to fleet metrics, spend, and ledger.'}
          </p>
        </div>

        <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 px-1">
          <span>BeerCanLabs Engine</span>
          <span className="font-mono text-[10px]">v0.1.0</span>
        </div>
      </div>
    </aside>
  );
};
