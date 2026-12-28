import React, { useEffect, useState } from 'react';
import {
  CheckCircle,
  ChevronDown,
  ChevronRight,
  DollarSign,
  Layers,
  RotateCcw,
  Save,
  Shield,
  Sparkles,
  Info,
} from 'lucide-react';
import type { AgentPolicy, AgentRecord, OfferedModel, AgentModelsState, AgentModelAccess } from '../api/types.js';
import {
  USE_CASE_PLACEHOLDER,
  approvedForLine,
  canChooseModel,
  needsApprovalLine,
  replacedNoticeText,
  requestSentLine,
  restrictedBadge,
  restrictedStatus,
  useCaseProblem,
} from '../views/model-access-model.js';
import { factoryApi } from '../api/client.js';
import { useAuth } from '../auth/CloudflareAuth.js';
import { effectivePrincipalOf } from '../auth/access-gate.js';
import { usePermissions } from '../auth/usePermissions.js';
import { cannotReason } from '../auth/privileges.js';
import { failed } from './friendly-error.js';
import { ErrorBanner } from './ErrorBanner.js';
import {
  providerGroupOf,
  groupModelsByProvider,
  approvedOfferedModels,
  isSubscriptionModel,
  isPersonalByomModel,
  modelDisplayLabel,
  modelPickerCatalogForAgent,
  selectCurrentModel,
  selectPrimaryModel,
  selectSecondaryModel,
  selectWorkModel,
  WORK_MODEL_CHOICES,
  toggleApprovedModel,
  toSetAgentModelsPayload,
  isBudgetExemptAgent,
  initialDraftFromState,
  isDraftDirty,
  isOwnerOf,
  type ModelSelectionDraft,
} from './models-model.js';
import { budgetLine } from './spend-model.js';

interface ModelsViewProps {
  agent: AgentRecord;
  onRefresh?: () => void;
  /** GAP-443: opens the one budget editor; absent when this person may not set budgets. */
  onSetBudget?: () => void;
}

export const ModelsView: React.FC<ModelsViewProps> = ({ agent, onRefresh, onSetBudget }) => {
  const { user, whoami } = useAuth();
  const permissions = usePermissions();
  const effectivePrincipal = effectivePrincipalOf(whoami);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);

  // Data states
  const [owners, setOwners] = useState<string[]>([]);
  const [catalog, setCatalog] = useState<OfferedModel[]>([]);
  const [modelsState, setModelsState] = useState<AgentModelsState | null>(null);
  const [policy, setPolicy] = useState<AgentPolicy | null>(null);
  // M6: models kept for approved agents, this agent's approvals and requests, and the owners' warnings.
  const [access, setAccess] = useState<AgentModelAccess | null>(null);
  const [askingFor, setAskingFor] = useState<string | null>(null);
  const [useCase, setUseCase] = useState('');
  const [asking, setAsking] = useState(false);
  const [askError, setAskError] = useState<unknown>(null);
  const [askedLine, setAskedLine] = useState<string | null>(null);

  // Model Selection Draft
  const [initialDraft, setInitialDraft] = useState<ModelSelectionDraft>({
    approvedModels: [],
    currentModel: null,
    primaryModel: null,
    secondaryModel: undefined,
  });
  const [draft, setDraft] = useState<ModelSelectionDraft>({
    approvedModels: [],
    currentModel: null,
    primaryModel: null,
    secondaryModel: undefined,
  });
  const [modelAccessExpanded, setModelAccessExpanded] = useState(false);
  const [savingModels, setSavingModels] = useState(false);
  const [modelsError, setModelsError] = useState<unknown>(null);
  const [modelsSavedAt, setModelsSavedAt] = useState<string | null>(null);

  // GAP-443: the budget is shown here and set with the one budget editor.
  const isExempt = isBudgetExemptAgent(agent);

  // Permissions
  const isPersonal = (agent.kind ?? 'personal') === 'personal';
  const ownerCanEdit =
    isPersonal && agent.activeOwnerPrincipalId !== undefined
      ? Boolean(effectivePrincipal && agent.activeOwnerPrincipalId === effectivePrincipal)
      : Boolean(
          isOwnerOf(owners, user?.email) ||
            (effectivePrincipal && owners.includes(effectivePrincipal)),
        );
  const canEditModels = Boolean(permissions.canSetPolicy || ownerCanEdit);

  // Load data defensively
  const loadData = async () => {
    setLoading(true);
    setLoadError(null);
    setModelsError(null);

    const [modelsRes, catalogRes, ownersRes, policyRes, accessRes] = await Promise.allSettled([
      factoryApi.getAgentModels(agent.id),
      factoryApi.modelCatalog(),
      factoryApi.getOwners(agent.id),
      factoryApi.getPolicy(agent.id),
      factoryApi.getAgentModelAccess(agent.id),
    ]);
    setAccess(accessRes.status === 'fulfilled' ? accessRes.value : null);

    let loadedModelsState: AgentModelsState | null = null;
    if (modelsRes.status === 'fulfilled') {
      loadedModelsState = modelsRes.value;
      setModelsState(loadedModelsState);
      const initDraft = initialDraftFromState(loadedModelsState);
      setInitialDraft(initDraft);
      setDraft(initDraft);
    } else {
      setLoadError(failed('load the agent models', modelsRes.reason));
    }

    if (catalogRes.status === 'fulfilled') {
      setCatalog(catalogRes.value.models ?? []);
    }

    if (ownersRes.status === 'fulfilled') {
      setOwners(ownersRes.value ?? []);
    } else {
      setOwners([]);
    }

    let loadedPolicy: AgentPolicy | null = null;
    if (policyRes.status === 'fulfilled') {
      loadedPolicy = policyRes.value;
      setPolicy(loadedPolicy);
    } else {
      setPolicy(null);
    }

    setLoading(false);
  };

  useEffect(() => {
    loadData();
  }, [agent.id]);

  // Model Selection Handlers
  const handleSaveModels = async () => {
    if (!canEditModels) return;
    if (draft.approvedModels.length > 0 && draft.currentModel === null) {
      setModelsError('Please select a Current Model before saving.');
      return;
    }
    setSavingModels(true);
    setModelsError(null);
    try {
      const payload = toSetAgentModelsPayload(draft);
      const updated = await factoryApi.setAgentModels(agent.id, payload, 'models updated in console');
      setModelsState(updated);
      const nextDraft = initialDraftFromState(updated);
      setInitialDraft(nextDraft);
      setDraft(nextDraft);
      setModelsSavedAt(new Date().toLocaleTimeString());
      onRefresh?.();
    } catch (e: any) {
      setModelsError(failed('save the models', e));
    } finally {
      setSavingModels(false);
    }
  };

  const handleDiscardModels = () => {
    setDraft({ ...initialDraft });
    setModelsError(null);
  };

  const modelsDirty = isDraftDirty(initialDraft, draft);

  // Merge enriched model entries from modelsState.models into catalog lookup
  const mergedCatalog = React.useMemo(() => {
    const byName = new Map<string, OfferedModel>();
    for (const m of catalog) byName.set(m.name, m);
    for (const m of modelsState?.models ?? []) {
      if (!byName.has(m.name)) byName.set(m.name, m);
    }
    return [...byName.values()];
  }, [catalog, modelsState]);

  // M5(1), D24, D15: Filter Model Access picker so personal BYOM entries appear ONLY on
  // `kind: 'personal'` agents actively owned by `ownerPrincipalId` — never on `team` agents or other users' agents.
  const eligibleCatalog = React.useMemo(
    () => modelPickerCatalogForAgent(mergedCatalog, agent, owners),
    [mergedCatalog, agent, owners],
  );

  // Group approved models for dropdowns
  const approvedOffered = approvedOfferedModels(draft.approvedModels, mergedCatalog);
  const approvedGroups = groupModelsByProvider(approvedOffered);

  // Group eligible catalog for Model Access
  const catalogGroups = groupModelsByProvider(eligibleCatalog);

  const cardStyle = 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-sm space-y-4';
  const headingStyle = 'text-sm font-bold text-slate-900 dark:text-white flex items-center space-x-2';
  const hintStyle = 'text-xs text-slate-500 dark:text-slate-400';

  if (loading && !modelsState) {
    return (
      <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
        Loading model configurations…
      </div>
    );
  }

  const agentName = agent.name || agent.id;
  const askForAccess = async (model: string) => {
    if (useCaseProblem(useCase)) return;
    setAsking(true);
    setAskError(null);
    try {
      await factoryApi.requestModelAccess(agent.id, model, useCase.trim());
      setAskedLine(requestSentLine(model));
      setAskingFor(null);
      setUseCase('');
      setAccess(await factoryApi.getAgentModelAccess(agent.id));
    } catch (err) {
      setAskError(failed(`ask for access to ${model}`, err));
    } finally {
      setAsking(false);
    }
  };

  return (
    <div className="space-y-6">
      {loadError ? <ErrorBanner error={loadError} /> : null}
      {(access?.notices ?? []).map((n) => (
        <div key={`${n.model}-${n.at}`} role="alert" className="flex items-start gap-2 p-3 rounded-lg border border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-900/30 dark:text-amber-200 text-xs">
          <Info className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{replacedNoticeText(n, agentName)}</span>
        </div>
      ))}
      {askedLine ? <p className="text-xs text-emerald-700 dark:text-emerald-300">{askedLine}</p> : null}
      {askError ? <ErrorBanner error={askError} /> : null}

      {/* ========================================================================= */}
      {/* 1. TOP: Budget Card                                                        */}
      {/* ========================================================================= */}
      <div className={cardStyle}>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-100 dark:border-slate-800 pb-3">
          <div className="flex items-center space-x-2">
            <DollarSign className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
            <h3 className={headingStyle}>Agent Budget</h3>
          </div>
          {isExempt && (
            <span className="text-[11px] font-semibold px-2 py-0.5 rounded bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300">
              Exempt from spend limits
            </span>
          )}
        </div>

        {isExempt ? (
          <p className={hintStyle}>
            Built-in system agents are critical infrastructure and are exempt from spend limits. Budgets cannot be assigned.
          </p>
        ) : (
          <div className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300" data-models-budget={agent.id}>
            <span className="font-semibold">{budgetLine(agent).budget}</span>
            <span className="text-slate-500 dark:text-slate-400">{budgetLine(agent).spent}</span>
            {onSetBudget ? (
              <button type="button" onClick={onSetBudget} className="text-xs font-semibold text-emerald-600 dark:text-emerald-400 hover:underline">
                {budgetLine(agent).budget.startsWith('Budget ') ? 'Change' : 'Set budget'}
              </button>
            ) : (
              <span className="text-[11px] text-slate-400">Only an admin can change it.</span>
            )}
          </div>
        )}
      </div>

      {/* ========================================================================= */}
      {/* 2. MIDDLE: Model Selection Card                                            */}
      {/* ========================================================================= */}
      <div className={cardStyle}>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-100 dark:border-slate-800 pb-3">
          <div className="flex items-center space-x-2">
            <Layers className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
            <h3 className={headingStyle}>Model Selection</h3>
          </div>
          {modelsState?.usesDefault && !modelsDirty && (
            <span className="text-[11px] font-semibold px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300">
              Factory default ({modelsState.defaultModel ?? 'none configured'})
            </span>
          )}
        </div>

        <div className="flex items-start space-x-2 text-xs text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-950/60 p-3 rounded-lg border border-slate-100 dark:border-slate-800">
          <Info className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p>
              <strong className="text-slate-800 dark:text-slate-100">Current Model</strong> is the one the agent uses now. If it keeps failing, the agent moves to the next one and stays there.
            </p>
            <p>
              <strong className="text-slate-800 dark:text-slate-100">Primary Model</strong> is the first one it moves to; <strong className="text-slate-800 dark:text-slate-100">Secondary Model</strong> is an optional second one.
            </p>
          </div>
        </div>

        {draft.approvedModels.length === 0 ? (
          <div className="p-4 text-center rounded-lg border border-dashed border-amber-300 dark:border-amber-800/60 bg-amber-50/50 dark:bg-amber-950/20 text-xs text-amber-800 dark:text-amber-300 space-y-1">
            <p className="font-semibold">No models are approved for this agent.</p>
            <p className="text-[11px] text-amber-700 dark:text-amber-400">Expand Model Access below to approve one or more models.</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {/* Slot 1: Current Model */}
            <div className="space-y-1.5 p-3 rounded-lg bg-emerald-50/40 dark:bg-emerald-950/20 border border-emerald-200/80 dark:border-emerald-800/40">
              <label className="text-xs font-bold text-emerald-900 dark:text-emerald-300 flex items-center justify-between">
                <span>Current Model</span>
                <span className="text-[10px] font-normal text-emerald-700 dark:text-emerald-400">Active target</span>
              </label>
              <select
                value={draft.currentModel ?? ''}
                onChange={(e) => setDraft(selectCurrentModel(draft, e.target.value))}
                disabled={!canEditModels || savingModels}
                className="w-full bg-white dark:bg-slate-900 border border-emerald-300 dark:border-emerald-700 rounded-lg p-2 text-xs font-mono text-slate-800 dark:text-slate-200 focus:outline-none focus:ring-1 focus:ring-emerald-500"
              >
                {draft.currentModel === null && <option value="">Select a model…</option>}
                {approvedGroups.map((g) => (
                  <optgroup key={g.provider} label={g.provider}>
                    {g.models.map((m) => {
                      const label = modelDisplayLabel(m);
                      return (
                        <option key={m.name} value={m.name}>
                          {m.name}{label !== m.name ? ` — ${label}` : ''}{isSubscriptionModel(m) ? ' [Subscription]' : ''}
                        </option>
                      );
                    })}
                  </optgroup>
                ))}
              </select>
            </div>

            {/* Slot 2: Primary Model */}
            <div className="space-y-1.5 p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
              <label className="text-xs font-bold text-slate-800 dark:text-slate-200 flex items-center justify-between">
                <span>Primary Model</span>
                <span className="text-[10px] font-normal text-slate-500 dark:text-slate-400">Tried first if the current one fails</span>
              </label>
              <select
                value={draft.primaryModel ?? ''}
                onChange={(e) => setDraft(selectPrimaryModel(draft, e.target.value))}
                disabled={!canEditModels || savingModels}
                className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg p-2 text-xs font-mono text-slate-800 dark:text-slate-200 focus:outline-none focus:ring-1 focus:ring-emerald-500"
              >
                {draft.primaryModel === null && <option value="">Select a model…</option>}
                {approvedGroups.map((g) => (
                  <optgroup key={g.provider} label={g.provider}>
                    {g.models.map((m) => {
                      const label = modelDisplayLabel(m);
                      return (
                        <option key={m.name} value={m.name}>
                          {m.name}{label !== m.name ? ` — ${label}` : ''}{isSubscriptionModel(m) ? ' [Subscription]' : ''}
                        </option>
                      );
                    })}
                  </optgroup>
                ))}
              </select>
            </div>

            {/* Slot 3: Secondary Model */}
            <div className="space-y-1.5 p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
              <label className="text-xs font-bold text-slate-800 dark:text-slate-200 flex items-center justify-between">
                <span>Secondary Model</span>
                <span className="text-[10px] font-normal text-slate-500 dark:text-slate-400">Tried second (optional)</span>
              </label>
              <select
                value={draft.secondaryModel ?? ''}
                onChange={(e) => setDraft(selectSecondaryModel(draft, e.target.value))}
                disabled={!canEditModels || savingModels}
                className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg p-2 text-xs font-mono text-slate-800 dark:text-slate-200 focus:outline-none focus:ring-1 focus:ring-emerald-500"
              >
                <option value="">None (no second model to try)</option>
                {approvedGroups.map((g) => (
                  <optgroup key={g.provider} label={g.provider}>
                    {g.models.map((m) => {
                      const isPrimary = m.name === draft.primaryModel;
                      const secondaryUnset = draft.secondaryModel === undefined || draft.secondaryModel === '';
                      const label = modelDisplayLabel(m);
                      return (
                        <option
                          key={m.name}
                          value={m.name}
                          disabled={isPrimary && secondaryUnset}
                        >
                          {m.name}{label !== m.name ? ` — ${label}` : ''}{isSubscriptionModel(m) ? ' [Subscription]' : ''}
                          {isPrimary ? (secondaryUnset ? ' (Primary)' : ' (Swap with Primary)') : ''}
                        </option>
                      );
                    })}
                  </optgroup>
                ))}
              </select>
            </div>
          </div>
        )}

        {draft.approvedModels.length > 0 && (
          <div className="space-y-2 pt-3 border-t border-slate-100 dark:border-slate-800">
            <p className="text-xs text-slate-500 dark:text-slate-400">
              You can choose another approved model for these kinds of work. If it does not answer, the current model is tried next.
            </p>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {WORK_MODEL_CHOICES.map(({ kind, label, hint }) => (
                <label key={kind} className="block space-y-1.5 p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                  <span className="text-xs font-bold text-slate-800 dark:text-slate-200 block">{label}</span>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400 block">{hint}</span>
                  <select
                    data-work-model={kind}
                    value={draft.modelsByWork?.[kind] ?? ''}
                    onChange={(e) => setDraft(selectWorkModel(draft, kind, e.target.value))}
                    disabled={!canEditModels || savingModels}
                    className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg p-2 text-xs font-mono text-slate-800 dark:text-slate-200 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                  >
                    <option value="">Same as the current model</option>
                    {approvedGroups.map((g) => (
                      <optgroup key={g.provider} label={g.provider}>
                        {g.models.map((m) => (
                          <option key={m.name} value={m.name}>{m.name}</option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </label>
              ))}
            </div>
          </div>
        )}

        {modelsError ? <ErrorBanner error={modelsError} /> : null}
        {modelsSavedAt && !modelsError && (
          <div className="flex items-center space-x-2 text-xs text-emerald-600 dark:text-emerald-400">
            <CheckCircle className="w-4 h-4 shrink-0" />
            <span>Models saved at {modelsSavedAt}. Change is in the ledger.</span>
          </div>
        )}

        {!canEditModels && (
          // GAP-438 (d5): the greyed-out model choices say why.
          <p data-disabled-reason="models" className="text-[11px] text-slate-500 dark:text-slate-400">{cannotReason('models', agent)}</p>
        )}

        {canEditModels && (
          <div className="flex items-center justify-end space-x-2 pt-2 border-t border-slate-100 dark:border-slate-800">
            <button
              type="button"
              onClick={handleDiscardModels}
              disabled={savingModels || !modelsDirty}
              className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-40 flex items-center space-x-1.5"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Discard changes</span>
            </button>
            <button
              type="button"
              onClick={handleSaveModels}
              disabled={
                savingModels ||
                !modelsDirty ||
                (draft.approvedModels.length > 0 && draft.currentModel === null)
              }
              className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-40 flex items-center space-x-1.5"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{savingModels ? 'Saving…' : 'Save models'}</span>
            </button>
          </div>
        )}
      </div>

      {/* ========================================================================= */}
      {/* 3. BOTTOM: Collapsible "Model Access" Card                                 */}
      {/* ========================================================================= */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden shadow-sm">
        <button
          type="button"
          onClick={() => setModelAccessExpanded(!modelAccessExpanded)}
          aria-expanded={modelAccessExpanded}
          className="w-full p-4 flex items-center justify-between text-left hover:bg-slate-50 dark:hover:bg-slate-800/40 transition"
        >
          <div className="flex items-center space-x-2.5">
            {modelAccessExpanded ? (
              <ChevronDown className="w-4 h-4 text-slate-500" />
            ) : (
              <ChevronRight className="w-4 h-4 text-slate-500" />
            )}
            <div>
              <h4 className="text-sm font-bold text-slate-900 dark:text-white">Model Access</h4>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Catalog models granted to this agent. Checking adds to approved list; unchecking cascades slot fallbacks.
              </p>
            </div>
          </div>
          <div className="flex items-center space-x-2 shrink-0">
            <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
              {draft.approvedModels.length} approved
            </span>
            {modelsState?.usesDefault && !modelsDirty && (
              <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300">
                Factory default
              </span>
            )}
          </div>
        </button>

        {modelAccessExpanded && (
          <div className="p-5 border-t border-slate-100 dark:border-slate-800 space-y-5">
            {catalogGroups.length === 0 ? (
              <p className={hintStyle}>Add a model in Models and Providers, then approve it here.</p>
            ) : (
              catalogGroups.map((group) => (
                <div key={group.provider} className="space-y-2">
                  <h5 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 border-b border-slate-100 dark:border-slate-800 pb-1">
                    {group.provider}
                  </h5>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                    {group.models.map((m) => {
                      const status = restrictedStatus(m, access);
                      const badge = restrictedBadge(status);
                      const grant = access?.access.find((g) => g.model === m.name);
                      const isApproved = draft.approvedModels.includes(m.name);
                      const isCurrent = m.name === draft.currentModel;
                      const isPrimary = m.name === draft.primaryModel;
                      const isSecondary = m.name === draft.secondaryModel;

                      return (
                        <label
                          key={m.name}
                          className={`flex items-center justify-between p-2 rounded-lg border text-xs cursor-pointer transition ${
                            isApproved
                              ? 'bg-slate-50 dark:bg-slate-800/60 border-slate-300 dark:border-slate-700'
                              : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
                          }`}
                        >
                          <div className="flex items-center space-x-2.5 min-w-0">
                            <input
                              type="checkbox"
                              checked={isApproved}
                              onChange={(e) => setDraft(toggleApprovedModel(draft, m.name, e.target.checked))}
                              disabled={!canEditModels || savingModels || (!isApproved && !canChooseModel(status))}
                              className="rounded text-emerald-600 focus:ring-emerald-500 shrink-0"
                            />
                            <div className="min-w-0">
                              <div className="font-mono font-medium text-slate-800 dark:text-slate-200 flex items-center gap-1.5 flex-wrap">
                                <span>{m.name}</span>
                                {isSubscriptionModel(m) && (
                                  <span className="inline-flex items-center gap-0.5 text-[9px] font-sans font-semibold px-1.5 py-0.5 rounded bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300">
                                    <Sparkles className="w-2.5 h-2.5" />
                                    {isPersonalByomModel(m) ? 'Your own plan ($0)' : 'Subscription'}
                                  </span>
                                )}
                              </div>
                              <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate">
                                {modelDisplayLabel(m)}
                              </div>
                              {badge ? (
                                <div className="text-[10px] font-sans font-semibold text-amber-700 dark:text-amber-300">{badge}</div>
                              ) : null}
                              {grant ? <div className="text-[10px] text-slate-500 dark:text-slate-400">{approvedForLine(grant)}</div> : null}
                              {status === 'needs-approval' && canEditModels ? (
                                askingFor === m.name ? (
                                  <div className="mt-1 space-y-1" onClick={(e) => e.preventDefault()}>
                                    <p className="text-[10px] text-slate-500 dark:text-slate-400">{needsApprovalLine(m.name)}</p>
                                    <textarea
                                      aria-label={`What ${agentName} will use ${m.name} for`}
                                      value={useCase}
                                      onChange={(e) => setUseCase(e.target.value)}
                                      placeholder={USE_CASE_PLACEHOLDER}
                                      className="w-full text-xs p-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
                                      rows={2}
                                    />
                                    <div className="flex gap-2">
                                      <button
                                        type="button"
                                        disabled={asking || Boolean(useCaseProblem(useCase))}
                                        title={useCaseProblem(useCase) ?? undefined}
                                        onClick={() => void askForAccess(m.name)}
                                        className="text-[10px] font-semibold px-2 py-1 rounded bg-emerald-600 text-white disabled:opacity-50"
                                      >
                                        Send request
                                      </button>
                                      <button type="button" onClick={() => setAskingFor(null)} className="text-[10px] px-2 py-1 rounded border border-slate-300 dark:border-slate-700">
                                        Cancel
                                      </button>
                                    </div>
                                  </div>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.preventDefault();
                                      setAskingFor(m.name);
                                      setUseCase('');
                                    }}
                                    className="mt-1 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300 underline"
                                  >
                                    Ask for access
                                  </button>
                                )
                              ) : null}
                            </div>
                          </div>

                          <div className="flex items-center space-x-1.5">
                            {isCurrent && (
                              <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300">
                                Current
                              </span>
                            )}
                            {isPrimary && (
                              <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300">
                                Primary
                              </span>
                            )}
                            {isSecondary && (
                              <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-purple-100 text-purple-800 dark:bg-purple-900/40 dark:text-purple-300">
                                Secondary
                              </span>
                            )}
                            {m.price && (
                              <span className="text-[10px] font-mono text-slate-400">
                                ${m.price.inputPerMTok}/${m.price.outputPerMTok}
                              </span>
                            )}
                          </div>
                        </label>
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
};
