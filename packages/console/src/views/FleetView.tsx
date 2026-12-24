import { failed } from '../components/friendly-error.js';
import { ErrorBanner } from '../components/ErrorBanner.js';
import { EmptyState } from '../components/EmptyState.js';
import React, { useEffect, useState } from 'react';
import {
  Play,
  Square,
  Pause,
  RotateCcw,
  RefreshCw,
  Search,
  ExternalLink,
  Zap,
  Clock,
  DollarSign,
  AlertCircle,
  CheckCircle2,
  Sliders,
  UploadCloud,
  KeyRound,
  ArrowUpCircle,
  Sparkles,
  Plus,
} from 'lucide-react';
import type { AgentPolicy, AgentRecord, AgentState, OfferedModel } from '../api/types.js';
import { usePermissions } from '../auth/usePermissions.js';
import { useAuth } from '../auth/CloudflareAuth.js';
import { agentGroup, cannotReasons, mayCreateAgents, mayOnAgent, ownerLabel, showsFactoryInternals, type AgentAction, type AgentGroup } from '../auth/privileges.js';
import { AddAgentDialog } from '../components/AddAgentDialog.js';
import { factoryApi } from '../api/client.js';
import { isConfigurationHostedAgent } from '../components/cartridge-updates.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { FACTORY_SYSTEM_SERVICES, isOutOfBudget, rowSpend, visibleAgents } from '../components/fleet-model.js';
import { normalizeUnreadCount, unreadDmAriaLabel } from '../components/unread-dm-model.js';
import {
  budgetFormFromPolicy,
  applyBudgetFormToPolicy,
  isPersonalByomModel,
  isSubscriptionModel,
  modelDisplayLabel,
  type BudgetFormData,
} from '../components/models-model.js';
import { screenTitle } from '../copy/screen-names.js';
import { agentState, plainState, agentDisplayName } from '../copy/plain-state.js';
import { formatSpend, totalSpend } from '../components/spend-model.js';

/** GAP-445: the Agents tabs. Each agent is in one of them (All is their sum). */
export type FleetCategory = 'USER' | 'HELPERS' | 'OTHERS' | 'BUILTIN' | 'ALL';

const FLEET_CATEGORY_WORDS: Record<FleetCategory, string> = {
  USER: 'Your agents',
  HELPERS: 'Factory helpers',
  OTHERS: 'Other agents',
  BUILTIN: 'Built-in services',
  ALL: 'All agents',
};

/** Fleet state chips. ISOLATED is a stopped state the operator can resume (#492). */
export const FLEET_STATE_FILTERS = ['ALL', 'RUNNING', 'SLEEPING', 'PAUSED', 'ISOLATED'] as const;

/**
 * Quarantine control on a fleet row. RESUME lifts PAUSED and ISOLATED
 * (property-manager lifecycle, #490). Every other state still offers Pause.
 */
export function fleetQuarantineAction(state: AgentState): 'pause' | 'resume' {
  return state === 'PAUSED' || state === 'ISOLATED' ? 'resume' : 'pause';
}

interface FleetViewProps {
  agents: AgentRecord[];
  /** Show test fixtures (echo-agent, llm-summarizer); hidden by default. */
  showFixtures?: boolean;
  onShowFixturesChange?: (show: boolean) => void;
  catalogModels?: OfferedModel[];
  onSelectAgent: (agentId: string) => void;
  onRefresh: () => void;
  /** Outstanding credentials per agent id (§6.11 K5); absent when the viewer cannot see them. */
  outstandingCredentials?: Record<string, number>;
  /** Unread console DM counts per agent id (#782). */
  unreadDms?: Record<string, number>;
  onOpenCredentials?: (agentId: string) => void;
  onOpenUpdateModal?: (agent: AgentRecord) => void;
  onCheckUpdate?: (agentId: string) => Promise<void>;
  /** The tab it opens on (tests); otherwise Your agents, or All for someone who owns none. */
  initialCategory?: FleetCategory;
}

export const FleetView: React.FC<FleetViewProps> = ({
  agents: allAgents,
  showFixtures = false,
  onShowFixturesChange,
  catalogModels = [],
  onSelectAgent,
  onRefresh,
  outstandingCredentials,
  unreadDms,
  onOpenCredentials,
  onOpenUpdateModal,
  onCheckUpdate,
  initialCategory,
}) => {
  const permissions = usePermissions();
  const { whoami } = useAuth();
  // GAP-438 (d5): a control is on when the person's role allows it, or whoami says they hold it on this agent (an owner
  // wakes their own agent). The control plane still decides every call.
  const ROLE_ALLOWS: Record<AgentAction, boolean> = {
    wake: permissions.canWake,
    sleep: permissions.canSleep,
    reset: permissions.canReset,
    pause: permissions.canPause,
    resume: permissions.canResume,
    deploy: permissions.canDeploy,
    update: permissions.canInstallUpdates,
    budget: permissions.canSetBudget,
    chat: permissions.canDispatchPrompt,
    retire: permissions.canRetire,
    delete: permissions.canPurge,
    models: permissions.canSwitchModel,
    quarantine: permissions.canQuarantine,
  };
  const may = (action: AgentAction, agent: AgentRecord) => ROLE_ALLOWS[action] || mayOnAgent(whoami, action, agent.id);
  // GAP-437 (d17 d1): Add an agent shows for whoever whoami says may create agents (GAP-438 helper).
  const canAddAgent = mayCreateAgents(whoami);
  const [adding, setAdding] = useState(false);
  // GAP-445 (d6): the factory's own workings (System, test fixtures, program and login chips) are for people who run it.
  const internals = showsFactoryInternals(whoami, permissions.canWake);
  const shownAgents = visibleAgents(allAgents, internals && showFixtures);
  const fixtureCount = allAgents.length - visibleAgents(allAgents, false).length;
  // GAP-445 (d5): every agent is in one group, so the tab counts add up to All. A member never sees built-in parts.
  const groupOf = (a: AgentRecord): AgentGroup => agentGroup(whoami, a);
  const agents = internals ? shownAgents : shownAgents.filter((a) => groupOf(a) !== 'builtin');
  const byGroup = (g: AgentGroup) => agents.filter((a) => groupOf(a) === g);
  const myAgents = byGroup('mine');
  const helperAgents = byGroup('helpers');
  const otherAgents = byGroup('others');
  const builtinAgents = byGroup('builtin');
  const [checkingUpdateId, setCheckingUpdateId] = useState<string | null>(null);
  // Opens on Your agents, or on All for someone who owns none (an admin who added agents for others).
  const [chosenCategory, setFilterCategory] = useState<FleetCategory | null>(initialCategory ?? null);
  const filterCategory: FleetCategory = chosenCategory && (chosenCategory !== 'BUILTIN' || internals) ? chosenCategory : myAgents.length ? 'USER' : 'ALL';
  const [filterState, setFilterState] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [wakeModalAgent, setWakeModalAgent] = useState<AgentRecord | null>(null);
  const [wakePrompt, setWakePrompt] = useState('');
  const [isWaking, setIsWaking] = useState(false);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  // TSK-522 (d6): a failed action shows an inline banner, never a browser alert.
  const [actionError, setActionError] = useState<unknown>(null);
  useEffect(() => {
    if (actionMessage) setActionError(null);
  }, [actionMessage]);
  const [budgetModalAgent, setBudgetModalAgent] = useState<AgentRecord | null>(null);
  const [budgetForm, setBudgetForm] = useState<BudgetFormData>({
    monthlyUsd: '',
    hasDailyLimit: false,
    dailyUsd: '',
  });
  const [budgetPolicy, setBudgetPolicy] = useState<AgentPolicy | null>(null);
  const [budgetError, setBudgetError] = useState<unknown>(null);
  const [isSettingBudget, setIsSettingBudget] = useState(false);

  const displayedAgents =
    filterCategory === 'USER' ? myAgents : filterCategory === 'HELPERS' ? helperAgents : filterCategory === 'OTHERS' ? otherAgents : filterCategory === 'BUILTIN' ? builtinAgents : agents;

  const filteredAgents = displayedAgents.filter((a) => {
    const matchesState = filterState === 'ALL' || a.state === filterState;
    const matchesSearch =
      a.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      a.id.toLowerCase().includes(searchQuery.toLowerCase()) ||
      (a.role && a.role.toLowerCase().includes(searchQuery.toLowerCase()));
    return matchesState && matchesSearch;
  });

  const runningCount = displayedAgents.filter((a) => a.state === 'RUNNING').length;
  const sleepingCount = displayedAgents.filter((a) => a.state === 'SLEEPING').length;
  // GAP-440: the same total and rounding as Costs, so the two pages agree to the cent.
  const totalMonthlyCost = totalSpend(displayedAgents).month;
  const totalMonthlyBudget = displayedAgents
    .filter((a) => !a.isBuiltin && a.category !== 'builtin' && !a.budgetExempt)
    .reduce((sum, a) => {
      const monthly = Number.isFinite(a.spendLimitMonthlyUsd) && (a.spendLimitMonthlyUsd ?? 0) > 0
        ? a.spendLimitMonthlyUsd!
        : 0;
      return sum + monthly;
    }, 0);

  const openBudgetModal = async (agent: AgentRecord) => {
    setBudgetModalAgent(agent);
    setBudgetError(null);
    const initialForm = budgetFormFromPolicy(null, agent);
    setBudgetForm(initialForm);
    try {
      const pol = await factoryApi.getPolicy(agent.id);
      setBudgetPolicy(pol);
      setBudgetForm(budgetFormFromPolicy(pol, agent));
    } catch {
      setBudgetPolicy(null);
    }
  };

  const handleWake = async () => {
    if (!wakeModalAgent) return;
    setIsWaking(true);
    try {
      // A prompt is a conversation turn (GAP-177): handed to a live run or waking the agent. No prompt is a plain wake.
      if (wakePrompt.trim()) {
        const out = await factoryApi.converse(wakeModalAgent.id, wakePrompt);
        setActionMessage(out.woke ? `${wakeModalAgent.name} woke with your message.` : `Message handed to ${wakeModalAgent.name}'s live run.`);
      } else {
        await factoryApi.wakeAgent(wakeModalAgent.id, {});
        setActionMessage(`Agent ${wakeModalAgent.name} awakened successfully.`);
      }
      setWakeModalAgent(null);
      setWakePrompt('');
      onRefresh();
    } catch (err: any) {
      setActionError(failed(`wake ${wakeModalAgent.name}`, err));
    } finally {
      setIsWaking(false);
    }
  };

  const handleBudgetSubmit = async () => {
    if (!budgetModalAgent) return;
    setIsSettingBudget(true);
    setBudgetError(null);
    try {
      let basePolicy = budgetPolicy;
      if (!basePolicy) {
        try {
          basePolicy = await factoryApi.getPolicy(budgetModalAgent.id);
        } catch {
          basePolicy = { routes: [] };
        }
      }
      const applied = applyBudgetFormToPolicy(basePolicy, budgetForm);
      if (!applied.ok) {
        setBudgetError(applied.error);
        setIsSettingBudget(false);
        return;
      }
      await factoryApi.saveAgentBudgetPolicy(budgetModalAgent.id, applied.policy, 'budget updated in console');
      setActionMessage(`Budget updated for ${budgetModalAgent.name}.`);
      setBudgetModalAgent(null);
      onRefresh();
    } catch (err: any) {
      setBudgetError(failed(`update ${budgetModalAgent.name}'s budget`, err));
    } finally {
      setIsSettingBudget(false);
    }
  };

  const handleSleep = async (agent: AgentRecord) => {
    if (!agent.lastRunId) {
      setActionMessage(`${agent.name} is already asleep; there is nothing to stop.`);
      return;
    }
    try {
      await factoryApi.cancelRun(agent.lastRunId);
      setActionMessage(`Sleep command sent to ${agent.name}.`);
      onRefresh();
    } catch (err: any) {
      setActionError(failed(`sleep ${agent.name}`, err));
    }
  };

  // GAP-425: Pause asks first and says what stops.
  const [pauseConfirm, setPauseConfirm] = useState<AgentRecord | null>(null);
  const handlePause = async (agent: AgentRecord) => {
    setPauseConfirm(null);
    try {
      await factoryApi.pauseAgent(agent.id);
      setActionMessage(`${agent.name} is paused.`);
      onRefresh();
    } catch (err: any) {
      setActionError(failed(`pause ${agent.name}`, err));
    }
  };

  const handleReset = async (agent: AgentRecord) => {
    const live = agent.state === 'WORKING' || agent.state === 'RUNNING';
    if (live && !window.confirm(`Reset ${agent.name}? This ends the task it is running now.`)) return;
    try {
      await factoryApi.resetAgent(agent.id);
      setActionMessage(`Agent ${agent.name} reset. It is asleep and its budget and memory are unchanged.`);
      onRefresh();
    } catch (err: any) {
      setActionError(failed(`reset ${agent.name}`, err));
    }
  };

  const handleResume = async (agent: AgentRecord) => {
    try {
      await factoryApi.resumeAgent(agent.id);
      setActionMessage(`Agent ${agent.name} resumed to active service.`);
      onRefresh();
    } catch (err: any) {
      setActionError(failed(`resume ${agent.name}`, err));
    }
  };

  const handleDeploy = async (agent: AgentRecord) => {
    try {
      await factoryApi.deployAgent(agent.id);
      setActionMessage(`Deployment triggered for ${agent.name}. Compute identity and task definitions are provisioning.`);
      onRefresh();
    } catch (err: any) {
      setActionError(failed(`deploy ${agent.name}`, err));
    }
  };

  const handleCheckUpdate = async (agentId: string) => {
    if (!onCheckUpdate) return;
    setCheckingUpdateId(agentId);
    try {
      await onCheckUpdate(agentId);
      setActionMessage('Checked GitHub for latest release.');
      onRefresh();
    } catch (err: any) {
      setActionError(failed('check for an update', err));
    } finally {
      setCheckingUpdateId(null);
    }
  };

  const getStateBadge = (agent: AgentRecord) => {
    // GAP-439: the label is agentState, the same one the agent page and the chat header read. Out of budget outranks every
    // stored state, ERROR included: the factory refuses its wakes until the budget is raised.
    const label = agentState(agent);
    if (label === 'Out of budget') {
      return (
        <span
          data-budget-badge={agent.id}
          title="Out of budget. It cannot wake until its budget is raised."
          className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300 border border-red-300 dark:border-red-800"
        >
          <DollarSign className="w-3 h-3 mr-1 text-red-600 dark:text-red-400" />
          {label}
        </span>
      );
    }
    const state = agent.state;
    switch (state) {
      case 'RUNNING':
        return (
          <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-emerald-950/80 text-emerald-400 border border-emerald-800">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse mr-1.5" />
            {label}
          </span>
        );
      case 'SLEEPING':
        return (
          <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-slate-800 text-slate-300 border border-slate-700">
            <span className="w-1.5 h-1.5 rounded-full bg-slate-400 mr-1.5" />
            {label} (costs nothing)
          </span>
        );
      case 'PENDING_DEPLOY':
        return (
          <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300 border border-blue-300 dark:border-blue-800">
            <Clock className="w-3 h-3 mr-1 text-blue-600 dark:text-blue-400" />
            {label}
          </span>
        );
      case 'DEPLOYING':
        return (
          <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-indigo-100 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-300 border border-indigo-300 dark:border-indigo-800">
            <span className="w-1.5 h-1.5 rounded-full bg-indigo-400 animate-ping mr-1.5" />
            {label}: deploying
          </span>
        );
      case 'PENDING_BUDGET':
        return (
          <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300 border border-amber-300 dark:border-amber-800">
            <AlertCircle className="w-3 h-3 mr-1 text-amber-600 dark:text-amber-400" />
            {label}: needs a budget
          </span>
        );
      case 'PAUSED':
        return (
          <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-amber-950 text-amber-400 border border-amber-800">
            <span className="w-1.5 h-1.5 rounded-full bg-amber-400 mr-1.5" />
            {label}
          </span>
        );
      case 'RETIRED_PENDING_PURGE':
        return (
          <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-red-950 text-red-400 border border-red-800">
            <AlertCircle className="w-3 h-3 mr-1" />
            {label}
          </span>
        );
      default:
        return (
          <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-slate-800 text-slate-400 border border-slate-700">
            {label}
          </span>
        );
    }
  };

  return (
    <div className="space-y-6">
      {pauseConfirm && (
        <ConfirmDialog
          title={`Pause ${pauseConfirm.name}?`}
          confirmLabel="Pause"
          onConfirm={() => handlePause(pauseConfirm)}
          onCancel={() => setPauseConfirm(null)}
        >
          <p>
            {pauseConfirm.name} stops and will not wake or answer anyone until someone resumes it. Messages sent to it wait until
            then.
          </p>
        </ConfirmDialog>
      )}
      {adding && (
        <AddAgentDialog
          takenIds={allAgents.map((a) => a.id)}
          onClose={() => setAdding(false)}
          onAdded={(a) => {
            setAdding(false);
            // GAP-439: the state named here is agentState, the same label the list shows.
            setActionMessage(`${a.name} added (${agentState(a)}). Open ${a.name} and go to the Rules tab to allow a connection, then deploy.`);
            onRefresh();
          }}
        />
      )}
      {/* Action Notification */}
      <ErrorBanner error={actionError} onDismiss={() => setActionError(null)} />
      {actionMessage && (
        <div className="bg-emerald-950/80 border border-emerald-800 text-emerald-300 px-4 py-2.5 rounded-lg flex items-center justify-between text-xs animate-fade-in">
          <div className="flex items-center space-x-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400" />
            <span>{actionMessage}</span>
          </div>
          <button onClick={() => setActionMessage(null)} className="text-emerald-400 hover:text-emerald-200">
            ✕
          </button>
        </div>
      )}

      {/* Category Separation Tabs */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
        <div>
          <h2 className="text-xl font-bold text-slate-900 dark:text-white flex items-center space-x-2">
            <Zap className="w-5 h-5 text-indigo-500" />
            <span>{screenTitle('fleet')}</span>
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            {filterCategory === 'USER'
              ? 'The agents people in this factory added.'
              : filterCategory === 'BUILTIN'
              ? 'The factory\'s own services, and any built-in agents.'
              : 'Complete unified view of all factory agents and system actors.'}
          </p>
        </div>

        {canAddAgent && (
          <button
            type="button"
            data-add-agent
            onClick={() => setAdding(true)}
            className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 text-white hover:bg-indigo-700 flex items-center space-x-1.5 shadow-sm"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add an agent</span>
          </button>
        )}

        <div className="flex items-center space-x-1.5 p-1 bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl">
          {([
            { id: 'USER', label: 'Your agents', count: myAgents.length, show: true },
            { id: 'HELPERS', label: 'Factory helpers', count: helperAgents.length, show: helperAgents.length > 0 },
            { id: 'OTHERS', label: 'Other agents', count: otherAgents.length, show: otherAgents.length > 0 },
            { id: 'BUILTIN', label: 'System', count: builtinAgents.length, show: internals },
            { id: 'ALL', label: 'All', count: agents.length, show: true },
          ] as const).filter((t) => t.show).map((t) => (
            <button
              key={t.id}
              data-fleet-tab={t.id}
              onClick={() => setFilterCategory(t.id)}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition flex items-center space-x-2 ${
                filterCategory === t.id
                  ? 'bg-indigo-600 text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <span>{t.label}</span>
              <span
                data-fleet-tab-count={t.id}
                className={`px-1.5 py-0.2 rounded-full text-[10px] ${
                  filterCategory === t.id ? 'bg-indigo-700 text-white' : 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
                }`}
              >
                {t.count}
              </span>
            </button>
          ))}
        </div>
      </div>

      {/* KPI Metric Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-sm transition-colors">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400 flex items-center justify-between">
            <span>Agents</span>
            <Zap className="w-4 h-4 text-blue-500" />
          </div>
          <div className="text-2xl font-bold text-slate-900 dark:text-white mt-1">{displayedAgents.length}</div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            {FLEET_CATEGORY_WORDS[filterCategory]}
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-sm transition-colors">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400 flex items-center justify-between">
            <span>Working now</span>
            <div className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
          </div>
          <div className="text-2xl font-bold text-emerald-600 dark:text-emerald-400 mt-1">{runningCount}</div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">{sleepingCount} asleep (costs nothing)</div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-sm transition-colors">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400 flex items-center justify-between">
            <span>Spent this month</span>
            <DollarSign className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
          </div>
          <div className="text-2xl font-bold text-slate-900 dark:text-white mt-1">{formatSpend(totalMonthlyCost)}</div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            {totalMonthlyBudget > 0 ? `of $${totalMonthlyBudget.toFixed(2)} monthly budget` : 'No monthly budget set'}
          </div>
        </div>

      </div>

      {/* Filter & Search Bar */}
      <div className="flex flex-col sm:flex-row items-center justify-between gap-4 bg-white/70 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 p-3 rounded-xl shadow-sm transition-colors">
        <div className="flex items-center space-x-2 w-full sm:w-auto">
          <div className="relative w-full sm:w-64">
            <Search className="w-4 h-4 absolute left-3 top-2.5 text-slate-400" />
            <input
              type="text"
              placeholder="Search agents by name, role or ID"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-800 rounded-lg pl-9 pr-3 py-1.5 text-xs text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-emerald-500"
            />
          </div>
        </div>

        {internals && (
          <label className="flex items-center space-x-1.5 text-xs text-slate-600 dark:text-slate-400 whitespace-nowrap">
            <input
              type="checkbox"
              checked={showFixtures}
              onChange={(e) => onShowFixturesChange?.(e.target.checked)}
            />
            <span>Show test fixtures ({fixtureCount})</span>
          </label>
        )}

        <div className="flex items-center space-x-1.5 self-start sm:self-auto overflow-x-auto w-full sm:w-auto">
          {FLEET_STATE_FILTERS.map((st) => (
            <button
              key={st}
              onClick={() => setFilterState(st)}
              className={`px-3 py-1 rounded-lg text-xs font-semibold transition ${
                filterState === st
                  ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800'
              }`}
            >
              {st === 'ALL' ? 'All' : st === 'ISOLATED' ? 'Paused, no outside access' : plainState(st)}
            </button>
          ))}
        </div>
      </div>

      {filterCategory === 'BUILTIN' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-sm">
          <div className="text-xs font-semibold text-slate-700 dark:text-slate-300 mb-2">Factory services (not agents: no run, budget or wake)</div>
          <ul className="space-y-1.5">
            {FACTORY_SYSTEM_SERVICES.map((svc) => (
              <li key={svc.id} className="text-xs text-slate-600 dark:text-slate-400">
                <span className="font-mono font-semibold text-slate-900 dark:text-white">{svc.id}</span> — {svc.role}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Fleet Table */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden shadow-sm transition-colors">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-100 dark:bg-slate-950/80 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 uppercase text-[10px] tracking-wider font-semibold">
              <tr>
                <th className="py-3 px-4">Agent</th>
                <th className="py-3 px-4">State</th>
                <th className="py-3 px-4">Active Model</th>
                <th className="py-3 px-4">Spend</th>
                <th className="py-3 px-4 text-right">Quick Controls</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800/60">
              {filteredAgents.map((agent) => {
                // GAP-438 (d5): the row's controls the person may not use, said in one line under them.
                const shown: AgentAction[] = [
                  ...(agent.state === 'PENDING_DEPLOY' ? (['deploy'] as const) : []),
                  ...(!isConfigurationHostedAgent(agent) && agent.updateAvailable ? (['update'] as const) : []),
                  ...(agent.state === 'SLEEPING' || agent.state === 'ERROR' ? (['wake'] as const) : []),
                  ...(agent.state === 'RUNNING' ? (['sleep'] as const) : []),
                  ...(agent.state === 'ERROR' || agent.state === 'WORKING' || agent.state === 'RUNNING' ? (['reset'] as const) : []),
                  fleetQuarantineAction(agent.state) === 'pause' ? 'pause' : 'resume',
                ];
                const blocked = shown.filter((a) => !may(a, agent));
                const reason = blocked.length ? cannotReasons(blocked, agent) : '';
                const reasonId = `cannot-${agent.id}`;
                const off = (a: AgentAction) => (may(a, agent) ? {} : { 'aria-describedby': reasonId });
                const budgetable = may('budget', agent) && !(agent.isBuiltin || agent.category === 'builtin' || agent.budgetExempt);
                return (
                <tr key={agent.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/30 transition">
                  <td className="py-3 px-4">
                    <div className="flex items-center space-x-2">
                      <button
                        onClick={() => onSelectAgent(agent.id)}
                        className="text-left font-bold text-slate-900 dark:text-slate-100 hover:text-emerald-600 dark:hover:text-emerald-400 transition flex items-center space-x-1.5"
                      >
                        <span>{agentDisplayName(agent)}</span>
                        <ExternalLink className="w-3 h-3 text-slate-400" />
                      </button>
                      {(() => {
                        // GAP-438 / GAP-445: "Your agent" only on an agent this person owns; otherwise who owns it.
                        const owner = ownerLabel(whoami, agent);
                        return (
                          <span
                            data-owner-label={agent.id}
                            className={`text-[10px] font-semibold px-1.5 py-0.5 rounded border ${
                              owner.kind === 'yours'
                                ? 'bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-400 border-indigo-200 dark:border-indigo-800'
                                : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border-slate-300 dark:border-slate-700'
                            }`}
                          >
                            {owner.text}
                          </span>
                        );
                      })()}
                      {(() => {
                        const dmCount = normalizeUnreadCount(unreadDms?.[agent.id]);
                        if (dmCount === 0) return null;
                        const label = unreadDmAriaLabel(dmCount, agent.name);
                        return (
                          <button
                            type="button"
                            onClick={() => onSelectAgent(agent.id)}
                            aria-label={label}
                            title={label}
                            data-unread-badge={agent.id}
                            className="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-indigo-600 text-white border border-indigo-400/60 hover:bg-indigo-500 transition"
                          >
                            <span aria-hidden="true">{dmCount}</span>
                            <span className="sr-only">{label}</span>
                          </button>
                        );
                      })()}
                    </div>
                    <div className="flex items-center space-x-2">
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 font-mono">{agent.id}</p>
                      {!internals ? null : isConfigurationHostedAgent(agent) ? (
                        <span
                          className="text-[10px] font-mono text-slate-500 dark:text-slate-400 bg-slate-100 dark:bg-slate-800/60 px-1.5 py-0.2 rounded border border-slate-200 dark:border-slate-800"
                          title="Runs the factory's standard agent program. A release in a code repository does not change it."
                        >
                          standard program
                        </span>
                      ) : (
                        <>
                          {agent.installedVersion && (
                            <span className="text-[10px] font-mono text-slate-500 dark:text-slate-400 bg-slate-100 dark:bg-slate-800/60 px-1.5 py-0.2 rounded border border-slate-200 dark:border-slate-800">
                              v{agent.installedVersion}
                            </span>
                          )}
                          {agent.updateAvailable && (
                            <button
                              onClick={() => onOpenUpdateModal?.(agent)}
                              title={`Update available: v${agent.offeredVersion}. Click to review & install.`}
                              className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950/80 text-emerald-700 dark:text-emerald-400 border border-emerald-300 dark:border-emerald-800/80 hover:bg-emerald-200 dark:hover:bg-emerald-900 flex items-center space-x-1 animate-pulse"
                            >
                              <ArrowUpCircle className="w-3 h-3" />
                              <span>v{agent.offeredVersion} available</span>
                            </button>
                          )}
                          {onCheckUpdate && (
                            <button
                              onClick={() => handleCheckUpdate(agent.id)}
                              disabled={checkingUpdateId === agent.id}
                              title="Check for update on GitHub"
                              className="p-0.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded transition"
                            >
                              <RefreshCw className={`w-2.5 h-2.5 ${checkingUpdateId === agent.id ? 'animate-spin text-emerald-500' : ''}`} />
                            </button>
                          )}
                        </>
                      )}
                      {internals && outstandingCredentials && agent.id in outstandingCredentials && (
                        <button
                          onClick={() => onOpenCredentials?.(agent.id)}
                          title="Open saved logins"
                          className={`text-[10px] font-semibold px-1.5 py-0.5 rounded border flex items-center space-x-1 transition ${
                            outstandingCredentials[agent.id] > 0
                              ? 'bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-400 border-amber-300 dark:border-amber-800 hover:bg-amber-100'
                              : 'bg-slate-50 dark:bg-slate-900 text-slate-500 dark:text-slate-400 border-slate-200 dark:border-slate-700 hover:bg-slate-100'
                          }`}
                        >
                          <KeyRound className="w-3 h-3" />
                          <span>{outstandingCredentials[agent.id] > 0 ? `${outstandingCredentials[agent.id]} ${outstandingCredentials[agent.id] === 1 ? 'login' : 'logins'} missing` : 'Logins ready'}</span>
                        </button>
                      )}
                    </div>
                  </td>
                  <td className="py-3 px-4" data-agent-state={agent.id}>{getStateBadge(agent)}</td>
                  <td className="py-3 px-4">
                    {(() => {
                      const cat = catalogModels.find((m) => m.name === agent.model);
                      return (
                        <div className="space-y-0.5">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-mono text-[11px] bg-slate-100 dark:bg-slate-950 px-2 py-0.5 rounded border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300">
                              {agent.model}
                            </span>
                            {cat && isSubscriptionModel(cat) && (
                              <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[9px] font-semibold bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300">
                                <Sparkles className="w-2.5 h-2.5" />
                                {isPersonalByomModel(cat) ? 'Own plan' : 'Sub'}
                              </span>
                            )}
                          </div>
                          {cat && modelDisplayLabel(cat) !== agent.model && (
                            <div className="text-[10px] text-slate-500 dark:text-slate-400">
                              {modelDisplayLabel(cat)}
                            </div>
                          )}
                        </div>
                      );
                    })()}
                  </td>
                  <td className="py-3 px-4">
                    {(() => {
                      const spend = rowSpend(agent);
                      return (
                        <div className={`font-semibold ${isOutOfBudget(agent) ? 'text-red-600 dark:text-red-400' : 'text-slate-800 dark:text-slate-200'}`}>
                          ${spend.usd.toFixed(2)} <span className="text-[10px] font-normal text-slate-500 dark:text-slate-400">{spend.period}</span>
                        </div>
                      );
                    })()}
                    <div className="text-[10px] text-slate-500 dark:text-slate-400">
                      {agent.isBuiltin || agent.category === 'builtin' || agent.budgetExempt
                        ? 'No limit'
                        : agent.spendLimitMonthlyUsd
                        ? `Limit $${agent.spendLimitMonthlyUsd}/month`
                        : agent.spendLimitUsd
                        ? `Limit $${agent.spendLimitUsd}/day`
                        : 'No budget set'}
                    </div>
                  </td>
                  <td className="py-3 px-4 text-right">
                    <div className="flex items-center justify-end space-x-1.5">
                      {agent.state === 'PENDING_DEPLOY' && (
                        <button
                          onClick={() => handleDeploy(agent)}
                          disabled={!may('deploy', agent)}
                          className="px-2.5 py-1 bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white rounded font-medium text-xs flex items-center space-x-1 shadow-sm transition"
                          title="Deploy: start this agent so it can work"
                          {...off('deploy')}
                        >
                          <UploadCloud className="w-3.5 h-3.5" />
                          <span>Deploy</span>
                        </button>
                      )}

                      {agent.state === 'DEPLOYING' && (
                        <span className="px-2.5 py-1 bg-indigo-100 text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300 rounded font-medium text-xs flex items-center space-x-1 border border-indigo-300 dark:border-indigo-800">
                          <span className="w-2 h-2 rounded-full bg-indigo-500 animate-ping mr-1" />
                          <span>Deploying</span>
                        </span>
                      )}

                      {!isConfigurationHostedAgent(agent) && agent.updateAvailable && (
                        <button
                          onClick={() => onOpenUpdateModal?.(agent)}
                          disabled={!may('update', agent)}
                          title={`Install update to v${agent.offeredVersion}`}
                          {...off('update')}
                          className="px-2 py-1 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white rounded font-medium text-xs flex items-center space-x-1 shadow-sm transition"
                        >
                          <ArrowUpCircle className="w-3 h-3" />
                          <span>Update</span>
                        </button>
                      )}

                      {(agent.state === 'SLEEPING' || agent.state === 'ERROR') && (
                        <button
                          onClick={() => {
                            setWakePrompt('');
                            setActionError(null);
                            setWakeModalAgent(agent);
                          }}
                          disabled={!may('wake', agent)}
                          title={may('wake', agent) ? undefined : reason}
                          {...off('wake')}
                          className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white rounded font-medium text-xs flex items-center space-x-1 shadow-sm transition"
                        >
                          <Play className="w-3 h-3 fill-current" />
                          <span>Wake</span>
                        </button>
                      )}

                      {agent.state === 'RUNNING' && (
                        <button
                          onClick={() => handleSleep(agent)}
                          disabled={!may('sleep', agent)}
                          title={may('sleep', agent) ? undefined : reason}
                          {...off('sleep')}
                          className="px-2.5 py-1 bg-slate-200 hover:bg-slate-300 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 rounded font-medium text-xs flex items-center space-x-1 border border-slate-300 dark:border-slate-700 transition disabled:opacity-40"
                        >
                          <Square className="w-3 h-3 fill-current text-amber-500 dark:text-amber-400" />
                          <span>Sleep</span>
                        </button>
                      )}

                      {(agent.state === 'ERROR' || agent.state === 'WORKING' || agent.state === 'RUNNING') && (
                        <button
                          onClick={() => handleReset(agent)}
                          disabled={!may('reset', agent)}
                          title="Reset: end stuck runs and return the agent to sleep (budget and memory unchanged)"
                          {...off('reset')}
                          className="px-2 py-1 bg-slate-200 hover:bg-slate-300 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 rounded font-medium text-xs flex items-center space-x-1 border border-slate-300 dark:border-slate-700 transition disabled:opacity-40"
                        >
                          <RefreshCw className="w-3 h-3" />
                          <span>Reset</span>
                        </button>
                      )}

                      {fleetQuarantineAction(agent.state) === 'pause' ? (
                        <button
                          onClick={() => setPauseConfirm(agent)}
                          disabled={!may('pause', agent)}
                          title="Pause agent"
                          {...off('pause')}
                          className="p-1 text-slate-500 dark:text-slate-400 hover:text-amber-500 rounded hover:bg-slate-200 dark:hover:bg-slate-800 transition disabled:opacity-40"
                        >
                          <Pause className="w-3.5 h-3.5" />
                        </button>
                      ) : (
                        <button
                          onClick={() => handleResume(agent)}
                          disabled={!may('resume', agent)}
                          title="Resume Agent"
                          {...off('resume')}
                          className="px-2 py-1 bg-amber-600 hover:bg-amber-500 disabled:opacity-40 text-white rounded font-medium text-xs flex items-center space-x-1 transition"
                        >
                          <RotateCcw className="w-3 h-3" />
                          <span>Resume</span>
                        </button>
                      )}

                      {/* GAP-438: setting a budget is an admin's; it is not shown to others, nor for an agent that has no budget. */}
                      {budgetable && (
                        <button
                          onClick={() => openBudgetModal(agent)}
                          className="p-1 text-slate-500 dark:text-slate-400 hover:text-emerald-600 dark:hover:text-emerald-400 disabled:opacity-40 rounded hover:bg-slate-200 dark:hover:bg-slate-800 transition"
                          title="Configure Budget Limits"
                        >
                          <DollarSign className="w-3.5 h-3.5" />
                        </button>
                      )}

                      <button
                        onClick={() => onSelectAgent(agent.id)}
                        className="p-1 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white rounded hover:bg-slate-200 dark:hover:bg-slate-800 transition"
                        title="Open Workbench"
                      >
                        <Sliders className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    {reason && (
                      <p id={reasonId} data-disabled-reason={agent.id} className="mt-1 text-[10px] text-slate-500 dark:text-slate-400 text-right">
                        {reason}
                      </p>
                    )}
                  </td>
                </tr>
                );
              })}
              {filteredAgents.length === 0 && (
                <tr>
                  <td colSpan={5} className="p-4">
                    {agents.length === 0 ? (
                      <EmptyState title="No agents yet." body={canAddAgent ? 'Add one with Add an agent, and it shows up here.' : 'When someone adds an agent, it shows up here.'} />
                    ) : (
                      <EmptyState title="No agents match." body="Clear the search or pick another tab to see the rest." />
                    )}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Budget Configuration Modal */}
      {budgetModalAgent && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl max-w-sm w-full p-6 space-y-4 shadow-2xl transition-colors">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
              <div className="flex items-center space-x-2">
                <div className="w-3 h-3 rounded-full bg-emerald-500" />
                <h3 className="text-base font-bold text-slate-900 dark:text-white">Budget: {budgetModalAgent.name}</h3>
              </div>
              <button onClick={() => setBudgetModalAgent(null)} className="text-slate-400 hover:text-slate-600 dark:hover:text-white">
                ✕
              </button>
            </div>
            
            <p className="text-xs text-slate-600 dark:text-slate-400">
              Set the monthly LLM egress spend limit and optional daily limit for this agent in USD.
            </p>
            
            <div className="space-y-3">
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-700 dark:text-slate-300">Monthly Limit ($)</label>
                <input
                  type="number"
                  min="0"
                  step="1"
                  value={budgetForm.monthlyUsd}
                  onChange={(e) => setBudgetForm({ ...budgetForm, monthlyUsd: e.target.value })}
                  placeholder="no monthly limit"
                  className="w-full bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-800 rounded-lg p-2.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
                />
              </div>

              <div className="space-y-2">
                <label className="flex items-center space-x-2 text-xs font-semibold text-slate-700 dark:text-slate-300 cursor-pointer pt-1">
                  <input
                    type="checkbox"
                    checked={budgetForm.hasDailyLimit}
                    onChange={(e) => setBudgetForm({ ...budgetForm, hasDailyLimit: e.target.checked })}
                    className="rounded text-emerald-600 focus:ring-emerald-500"
                  />
                  <span>Set a daily limit</span>
                </label>

                {budgetForm.hasDailyLimit && (
                  <div className="space-y-1">
                    <input
                      type="number"
                      min="0"
                      step="1"
                      value={budgetForm.dailyUsd}
                      onChange={(e) => setBudgetForm({ ...budgetForm, dailyUsd: e.target.value })}
                      placeholder="daily limit in USD"
                      className="w-full bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-800 rounded-lg p-2.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                )}
              </div>
            </div>

            <ErrorBanner error={budgetError} />
            
            <div className="flex items-center justify-end space-x-3 pt-2">
              <button
                onClick={() => setBudgetModalAgent(null)}
                className="px-4 py-2 bg-slate-200 hover:bg-slate-300 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 rounded-lg text-xs font-semibold transition"
              >
                Cancel
              </button>
              <button
                onClick={handleBudgetSubmit}
                disabled={isSettingBudget}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-xs font-semibold flex items-center space-x-2 shadow-lg transition"
              >
                <DollarSign className="w-3.5 h-3.5" />
                <span>{isSettingBudget ? 'Saving...' : 'Save Budget'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Wake Dispatch Modal */}
      {wakeModalAgent && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl max-w-lg w-full p-6 space-y-4 shadow-2xl transition-colors">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
              <div className="flex items-center space-x-2">
                <div className="w-3 h-3 rounded-full bg-emerald-500 animate-pulse" />
                <h3 className="text-base font-bold text-slate-900 dark:text-white">Wake Agent: {wakeModalAgent.name}</h3>
              </div>
              <button onClick={() => { setWakeModalAgent(null); setWakePrompt(''); }} className="text-slate-400 hover:text-slate-600 dark:hover:text-white">
                ✕
              </button>
            </div>

            <p className="text-xs text-slate-600 dark:text-slate-400">
              Waking starts the agent with its saved memory. It goes back to sleep after it has been idle for a while.
            </p>

            <ErrorBanner error={actionError} />
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-slate-700 dark:text-slate-300">First message (optional)</label>
              <textarea
                rows={4}
                value={wakePrompt}
                onChange={(e) => setWakePrompt(e.target.value)}
                placeholder="Optional: type a message to send when the agent wakes"
                className="w-full bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-800 rounded-lg p-3 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
              />
            </div>

            <div className="flex items-center justify-end space-x-3 pt-2">
              <button
                onClick={() => { setWakeModalAgent(null); setWakePrompt(''); }}
                className="px-4 py-2 bg-slate-200 hover:bg-slate-300 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 rounded-lg text-xs font-semibold transition"
              >
                Cancel
              </button>
              <button
                onClick={handleWake}
                disabled={isWaking}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-xs font-semibold flex items-center space-x-2 shadow-lg transition"
              >
                <Play className="w-3.5 h-3.5 fill-current" />
                <span>{isWaking ? 'Awakening...' : 'Confirm Wake'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
