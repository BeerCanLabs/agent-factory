import React, { useState, useEffect } from 'react';
import { failed } from '../components/friendly-error.js';
import { ErrorBanner } from '../components/ErrorBanner.js';
import { EmptyState } from '../components/EmptyState.js';
import { DollarSign, AlertOctagon, TrendingUp, ShieldAlert, Cpu, CheckCircle, Sparkles } from 'lucide-react';
import type { AgentRecord, StoredModel, SubscriptionSpendReport } from '../api/types.js';
import { usePermissions } from '../auth/usePermissions.js';
import { useAuth } from '../auth/CloudflareAuth.js';
import { canManageCatalogModels } from '../auth/access-gate.js';
import { mayOnAgent } from '../auth/privileges.js';
import { factoryApi } from '../api/client.js';
import { isPersonalByomModel, isSubscriptionModel, modelDisplayLabel } from '../components/models-model.js';
import { subscriptionSpendTotals } from './subscriptions-model.js';
import { EXHAUSTED_HEADROOM_LABEL, headroomExhausted } from '../components/fleet-model.js';
import { screenTitle } from '../copy/screen-names.js';
import { NO_BUDGET, budgetLines, factoryBudgetLines, formatSpend, shareText, totalSpend } from '../components/spend-model.js';

interface FinOpsViewProps {
  agents: AgentRecord[];
  onRefresh: () => void;
}

export const FinOpsView: React.FC<FinOpsViewProps> = ({ agents, onRefresh }) => {
  const permissions = usePermissions();
  // GAP-438 (d3): prices are an admin's (models.manage) and cutting an agent off is an operator's; others never see those buttons.
  const { whoami } = useAuth();
  const managesPrices = canManageCatalogModels(whoami);
  const mayQuarantine = (agentId: string) => permissions.canQuarantine || mayOnAgent(whoami, 'quarantine', agentId);
  // TSK-522 (d6): a failed pricing, budget or Quarantine action shows here, never only in the browser console.
  const [actionError, setActionError] = useState<unknown>(null);
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null);
  const [newBudgetLimit, setNewBudgetLimit] = useState<number>(100);
  const [editingPeriod, setEditingPeriod] = useState<'daily' | 'monthly'>('monthly');
  const [isUpdating, setIsUpdating] = useState(false);

  // Model token pricing state (Accountant §6.4, GAP-162) & Subscription Token Spend (§6.9 M5(8))
  const [models, setModels] = useState<StoredModel[]>([]);
  const [subscriptionSpend, setSubscriptionSpend] = useState<SubscriptionSpendReport | null>(null);
  const [editingModel, setEditingModel] = useState<string | null>(null);
  const [modelInputPrice, setModelInputPrice] = useState<number>(0);
  const [modelOutputPrice, setModelOutputPrice] = useState<number>(0);
  const [pricingSuccess, setPricingSuccess] = useState<string | null>(null);

  const loadModels = async () => {
    const [catRes, subSpendRes] = await Promise.allSettled([
      factoryApi.getDynamicModelCatalog(),
      factoryApi.getSubscriptionSpend(),
    ]);
    if (catRes.status === 'fulfilled') {
      setModels(catRes.value.models);
    } else {
      setActionError(failed('load model prices', catRes.reason));
    }
    if (subSpendRes.status === 'fulfilled') {
      setSubscriptionSpend(subSpendRes.value);
    }
  };

  useEffect(() => {
    void loadModels();
  }, []);

  const handleUpdatePrice = async (name: string) => {
    try {
      await factoryApi.updateModelPricing(name, {
        inputPerMTok: modelInputPrice,
        outputPerMTok: modelOutputPrice,
      });
      setPricingSuccess(`Updated pricing for ${name}`);
      setEditingModel(null);
      void loadModels();
      setTimeout(() => setPricingSuccess(null), 4000);
    } catch (e: any) {
      setActionError(failed(`update the price of ${name}`, e));
    }
  };

  const isBuiltinAgent = (a: AgentRecord) => Boolean(
    a.isBuiltin || a.category === 'builtin' || a.budgetExempt
  );

  // FinOps is exclusively for autonomous agents with budget allocations.
  // Built-in actors are infrastructure and excluded from FinOps.
  const budgetedAgents = agents.filter((a) => !isBuiltinAgent(a));

  // GAP-440: one total for every agent, house staff included (their AI calls cost money too), with the same helper the
  // Agents page uses, so the two pages agree to the cent. Budgets are summed only over agents that have one, and each
  // is compared with spend in its own window.
  const spent = totalSpend(agents);
  const houseSpent = totalSpend(agents.filter((a) => isBuiltinAgent(a)));
  const factoryBudgets = factoryBudgetLines(budgetedAgents);

  const handleUpdateBudget = async (agentId: string) => {
    setIsUpdating(true);
    try {
      await factoryApi.setAgentBudget(agentId, newBudgetLimit, editingPeriod);
      setActionError(null);
      setEditingAgentId(null);
      onRefresh();
    } catch (err: any) {
      setActionError(failed(`update the budget of ${agents.find((a) => a.id === agentId)?.name ?? agentId}`, err));
    } finally {
      setIsUpdating(false);
    }
  };

  const handleIsolate = async (agent: AgentRecord) => {
    if (!confirm(`Stop ${agent.name}'s spending now? This pauses ${agent.name} and blocks all its outside connections, including its AI model, until someone resumes it.`)) return;
    try {
      await factoryApi.isolateAgent(agent.id);
      setActionError(null);
      onRefresh();
    } catch (err: any) {
      setActionError(failed(`stop ${agent.name}'s spending`, err));
    }
  };

  return (
    <div className="space-y-6">
      <ErrorBanner error={actionError} onDismiss={() => setActionError(null)} />
      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-slate-900 dark:text-white flex items-center space-x-2">
            <DollarSign className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
            <span>{screenTitle('finops')}</span>
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            What each agent has spent, its budget, and what happens when a budget runs out.
          </p>
        </div>
      </div>

      {/* Overview Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-2 shadow-sm transition-colors">
          <span className="text-xs text-slate-500 dark:text-slate-400 font-medium">Spent this month</span>
          <div className="text-3xl font-bold text-slate-900 dark:text-white" data-testid="costs-month-total">{formatSpend(spent.month)}</div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400" data-testid="costs-day-total">
            {formatSpend(spent.day)} in the past 24 hours{houseSpent.month > 0 ? `. Factory helpers: ${formatSpend(houseSpent.month)} this month, no budget applies.` : ''}
          </p>
          <div className="space-y-1.5" data-testid="costs-budget">
            {factoryBudgets.length === 0 ? (
              <p className="text-[11px] text-slate-500 dark:text-slate-400">{NO_BUDGET}</p>
            ) : (
              factoryBudgets.map((b) => {
                const pct = b.limitUsd > 0 ? (b.spentUsd / b.limitUsd) * 100 : 0;
                return (
                  <div key={b.window} data-budget-window={b.window}>
                    <div className="w-full bg-slate-100 dark:bg-slate-950 rounded-full h-2 overflow-hidden border border-slate-200 dark:border-slate-800">
                      <div className={`h-full transition-all duration-500 ${pct > 85 ? 'bg-red-500' : pct > 60 ? 'bg-amber-500' : 'bg-emerald-500'}`} style={{ width: `${Math.min(100, pct)}%` }} />
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 flex justify-between gap-2">
                      <span>{formatSpend(b.spentUsd)} {b.spentWhen}, {shareText(b.spentUsd, b.limitUsd)}</span>
                      <span>Budgets: {b.limitText}</span>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-2 shadow-sm transition-colors">
          <span className="text-xs text-slate-500 dark:text-slate-400 font-medium">How spending is counted</span>
          <div className="text-lg font-bold text-emerald-600 dark:text-emerald-400">Every AI call is counted</div>
          <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
            The factory prices each call to an AI model as it happens, so no call goes uncounted.
          </p>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-2 shadow-sm transition-colors">
          <span className="text-xs text-slate-500 dark:text-slate-400 font-medium">When a budget runs out</span>
          <div className="text-lg font-bold text-slate-900 dark:text-white">The agent stops</div>
          <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
            When an agent has spent its whole budget, the factory refuses its next AI call until the budget is raised. Factory helpers have no budget.
          </p>
        </div>
      </div>

      {/* Cost Attribution Table */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden shadow-sm transition-colors">
        <div className="p-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center space-x-2">
            <TrendingUp className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
            <span>Each agent's spend and budget</span>
          </h3>
          <span className="text-xs text-slate-500 dark:text-slate-400">
            Each budget is compared with spend in its own window: a daily budget with the past 24 hours, a monthly one with this month.
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-100 dark:bg-slate-950/80 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 uppercase text-[10px] tracking-wider font-semibold">
              <tr>
                <th className="py-3 px-4">Agent</th>
                <th className="py-3 px-4">Active Model</th>
                <th className="py-3 px-4">Spent</th>
                <th className="py-3 px-4">Budget</th>
                <th className="py-3 px-4">Left</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800/60">
              {budgetedAgents.map((agent) => {
                const lines = budgetLines(agent);
                const exhaustedOf = (b: (typeof lines)[number]) => headroomExhausted(agent, b.limitUsd, b.spentUsd);
                const isEditing = editingAgentId === agent.id;


                return (
                  <tr key={agent.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/30 transition">
                    <td className="py-3 px-4">
                      <div className="font-bold text-slate-900 dark:text-white">{agent.name}</div>
                      <div className="text-[10px] text-slate-400 dark:text-slate-500 font-mono">{agent.id}</div>
                    </td>
                    <td className="py-3 px-4">
                      {(() => {
                        const cat = models.find((x) => x.name === agent.model);
                        const agentSubTokens =
                          subscriptionSpend?.agents[agent.id]?.month.totalTokens;
                        return (
                          <div className="space-y-0.5">
                            <div className="font-mono text-[11px] text-slate-700 dark:text-slate-300 flex items-center gap-1.5 flex-wrap">
                              <span>{agent.model}</span>
                              {cat && isSubscriptionModel(cat) && (
                                <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[9px] font-sans font-semibold rounded bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300">
                                  <Sparkles className="w-2.5 h-2.5" />
                                  {isPersonalByomModel(cat) ? 'Own plan $0' : 'Subscription'}
                                </span>
                              )}
                            </div>
                            {cat && modelDisplayLabel(cat) !== agent.model && (
                              <div className="text-[10px] text-slate-500 dark:text-slate-400">
                                {modelDisplayLabel(cat)}
                              </div>
                            )}
                            {typeof agentSubTokens === 'number' && agentSubTokens > 0 && (
                              <div className="text-[10px] text-purple-600 dark:text-purple-400 font-mono">
                                {agentSubTokens.toLocaleString()} plan tokens this month
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </td>
                    <td className="py-3 px-4 font-semibold text-slate-800 dark:text-slate-200" data-spent={agent.id}>
                      {formatSpend(agent.currentSpendMonthlyUsd ?? agent.currentSpendUsd)}
                      <div className="text-[10px] text-slate-400 dark:text-slate-500 font-normal">this month</div>
                      <div className="text-[10px] text-slate-500 dark:text-slate-400 font-normal">{formatSpend(agent.currentSpendUsd)} in the past 24 hours</div>
                    </td>
                    <td className="py-3 px-4">
                      {isEditing ? (
                        <div className="flex flex-col sm:flex-row items-start sm:items-center gap-1.5">
                          <div className="flex items-center space-x-1">
                            <span className="text-slate-400">$</span>
                            <input
                              type="number"
                              min="1"
                              value={newBudgetLimit}
                              onChange={(e) => setNewBudgetLimit(Number(e.target.value))}
                              className="w-16 bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded px-2 py-0.5 text-xs text-slate-900 dark:text-white"
                            />
                            <select
                              value={editingPeriod}
                              onChange={(e) => setEditingPeriod(e.target.value as 'daily' | 'monthly')}
                              className="bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded px-1.5 py-0.5 text-[11px] text-slate-900 dark:text-white cursor-pointer"
                            >
                              <option value="monthly">/ month</option>
                              <option value="daily">/ day</option>
                            </select>
                          </div>
                          <div className="flex items-center space-x-1">
                            <button
                              onClick={() => handleUpdateBudget(agent.id)}
                              disabled={isUpdating}
                              className="px-2 py-0.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded text-[10px] font-semibold transition"
                            >
                              Save
                            </button>
                            <button
                              onClick={() => setEditingAgentId(null)}
                              className="px-1 text-slate-400 hover:text-slate-700 dark:hover:text-white text-[10px]"
                            >
                              ✕
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="space-y-0.5">
                          <div className="flex items-center space-x-2">
                            {lines.length === 0 ? (
                              <span className="text-slate-400 italic">{NO_BUDGET}</span>
                            ) : (
                              <span className="font-semibold text-slate-900 dark:text-slate-100">{lines.map((b) => b.limitText).join(' and ')}</span>
                            )}
                            {permissions.canSetBudget && (
                              <button
                                onClick={() => {
                                  setEditingAgentId(agent.id);
                                  setEditingPeriod(lines.some((b) => b.window === 'month') || lines.length === 0 ? 'monthly' : 'daily');
                                  setNewBudgetLimit(agent.spendLimitMonthlyUsd || agent.spendLimitUsd || 100);
                                }}
                                className="text-[10px] text-emerald-600 dark:text-emerald-400 hover:underline font-semibold"
                              >
                                Edit
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-4" data-headroom={agent.id}>
                      {lines.length === 0 ? (
                        <span className="text-slate-400 dark:text-slate-500">No limit</span>
                      ) : (
                        lines.map((b) => {
                          const exhausted = exhaustedOf(b);
                          return (
                            <div key={b.window} data-left-window={b.window}>
                              <span className={`font-mono font-semibold ${exhausted ? 'text-red-600 dark:text-red-400' : 'text-emerald-600 dark:text-emerald-400'}`}>{b.leftText}</span>
                              <div className={`text-[10px] ${exhausted ? 'text-red-600 dark:text-red-400 font-semibold' : 'text-slate-400 dark:text-slate-500'}`}>
                                {exhausted ? EXHAUSTED_HEADROOM_LABEL : `${formatSpend(b.spentUsd)} ${b.spentWhen} of ${b.limitText}`}
                              </div>
                            </div>
                          );
                        })
                      )}
                    </td>
                    <td className="py-3 px-4 text-right">
                      {mayQuarantine(agent.id) && (
                      <button
                        onClick={() => handleIsolate(agent)}
                        className="px-2.5 py-1 bg-red-100 hover:bg-red-200 dark:bg-red-950/80 dark:hover:bg-red-900 disabled:opacity-40 text-red-700 dark:text-red-300 border border-red-300 dark:border-red-800/80 rounded font-semibold text-[10px] flex items-center space-x-1 inline-flex transition"
                        title="Pause this agent and block all its outside connections, so it spends nothing more"
                      >
                        <ShieldAlert className="w-3 h-3 text-red-500 dark:text-red-400" />
                        <span>Stop this agent's spending</span>
                      </button>
                      )}
                    </td>
                  </tr>
                );
              })}
              {budgetedAgents.length === 0 && (
                <tr>
                  <td colSpan={8} className="p-4">
                    <EmptyState title="No agents with a budget yet." body="Agents you create show their spending and budget here." />
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Subscription Token Usage (§6.9 M5(8)) */}
      {subscriptionSpend && Object.keys(subscriptionSpend.connections).length > 0 && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-sm space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100 flex items-center space-x-2">
                <Sparkles className="w-4 h-4 text-purple-500" />
                <span>Usage on subscriptions</span>
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Subscription turns consume vendor plan quota and optional daily token caps; token volume is tracked separately from USD API billing.
              </p>
            </div>
            <span className="text-xs font-mono text-purple-600 dark:text-purple-400">
              {(() => {
                const subTotals = subscriptionSpendTotals(subscriptionSpend);
                return `${subTotals.monthTokens.toLocaleString()} tokens (${subscriptionSpend.month})`;
              })()}
            </span>
          </div>

          <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-500 font-semibold text-[11px]">
                  <th className="py-2.5 px-3">Connection</th>
                  <th className="py-2.5 px-3">Scope</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-3 text-right">Today Tokens</th>
                  <th className="py-2.5 px-3 text-right">Month Tokens</th>
                  <th className="py-2.5 px-3 text-right">Daily Cap / Agent</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {Object.entries(subscriptionSpend.connections).map(([connId, c]) => {
                  const todayTok = c.day.totalTokens ?? 0;
                  const monthTok = c.month.totalTokens ?? 0;
                  return (
                    <tr key={connId} className="hover:bg-slate-50 dark:hover:bg-slate-800/30">
                      <td className="py-2.5 px-3 font-semibold text-slate-900 dark:text-white">
                        <div>{c.connectionName ?? connId}</div>
                        <div className="text-[10px] font-mono text-slate-400">{c.vendor ?? 'subscription'} · {connId}</div>
                      </td>
                      <td className="py-2.5 px-3">
                        <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                          {c.scope === 'personal' ? `Personal (${c.ownerPrincipalId ?? 'owner'})` : 'Factory'}
                        </span>
                      </td>
                      <td className="py-2.5 px-3">
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] font-semibold ${
                            c.status === 'needs_reconsent'
                              ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                              : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                          }`}
                        >
                          {c.status ?? 'active'}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono">{todayTok.toLocaleString()}</td>
                      <td className="py-2.5 px-3 text-right font-mono">{monthTok.toLocaleString()}</td>
                      <td className="py-2.5 px-3 text-right font-mono text-slate-500">
                        {typeof c.dailyTokenCap === 'number' ? c.dailyTokenCap.toLocaleString() : 'Uncapped'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Accountant Office — Model Token Rates & Cost Allocation (§6.4, GAP-162) */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-sm space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100 flex items-center space-x-2">
              <Cpu className="w-4 h-4 text-emerald-500" />
              <span>Model prices</span>
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              What each AI model costs, per million tokens (a token is about three quarters of a word). The factory uses these prices to count spending; an admin can change them at any time.
            </p>
          </div>
          {pricingSuccess && (
            <span className="text-xs text-emerald-600 dark:text-emerald-400 font-semibold flex items-center gap-1.5 animate-fade-in">
              <CheckCircle className="w-4 h-4" /> {pricingSuccess}
            </span>
          )}
        </div>

        <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-500 font-semibold text-[11px]">
                <th className="py-2.5 px-3">Model name</th>
                <th className="py-2.5 px-3">Vendor</th>
                <th className="py-2.5 px-3 text-right">Text in, per million tokens</th>
                <th className="py-2.5 px-3 text-right">Text out, per million tokens</th>
                <th className="py-2.5 px-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {models.map((m) => {
                const isEditing = editingModel === m.name;
                return (
                  <tr key={m.name} className="hover:bg-slate-50 dark:hover:bg-slate-800/30">
                    <td className="py-2.5 px-3">
                      <div className="font-semibold text-slate-900 dark:text-white flex items-center gap-1.5 flex-wrap">
                        <span>{m.name}</span>
                        {isSubscriptionModel(m) && (
                          <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[9px] font-semibold rounded bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300">
                            <Sparkles className="w-2.5 h-2.5" />
                            {isPersonalByomModel(m) ? 'Your own plan' : 'Subscription'}
                          </span>
                        )}
                      </div>
                      <div className="text-[10px] text-slate-500 dark:text-slate-400">{modelDisplayLabel(m)}</div>
                    </td>
                    <td className="py-2.5 px-3">
                      <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                        {m.vendorId ?? m.provider}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono">
                      {isEditing ? (
                        <input
                          type="number"
                          step="0.01"
                          value={modelInputPrice}
                          onChange={(e) => setModelInputPrice(parseFloat(e.target.value) || 0)}
                          className="w-20 px-2 py-0.5 text-xs bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded text-right font-mono"
                        />
                      ) : (
                        <span>${m.price?.inputPerMTok.toFixed(2) ?? '—'}</span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono">
                      {isEditing ? (
                        <input
                          type="number"
                          step="0.01"
                          value={modelOutputPrice}
                          onChange={(e) => setModelOutputPrice(parseFloat(e.target.value) || 0)}
                          className="w-20 px-2 py-0.5 text-xs bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded text-right font-mono"
                        />
                      ) : (
                        <span>${m.price?.outputPerMTok.toFixed(2) ?? '—'}</span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-right">
                      {isPersonalByomModel(m) ? (
                        <span className="text-[10px] font-semibold text-slate-400">Fixed $0.00 (your own plan)</span>
                      ) : !managesPrices ? null : isEditing ? (
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            onClick={() => void handleUpdatePrice(m.name)}
                            className="px-2 py-0.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded font-medium text-[11px]"
                          >
                            Save
                          </button>
                          <button
                            onClick={() => setEditingModel(null)}
                            className="px-2 py-0.5 text-slate-500 hover:text-slate-700 text-[11px]"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          onClick={() => {
                            setEditingModel(m.name);
                            setModelInputPrice(m.price?.inputPerMTok ?? 0);
                            setModelOutputPrice(m.price?.outputPerMTok ?? 0);
                          }}
                          className="px-2 py-0.5 text-emerald-600 hover:underline font-medium text-[11px]"
                        >
                          Edit Pricing
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
