import React, { useEffect, useState } from 'react';
import {
  Cpu,
  Sparkles,
  RefreshCw,
  Plus,
  Trash2,
  CheckCircle,
  Layers,
  ArrowRight,
  DollarSign,
  Search,
  Cloud,
} from 'lucide-react';
import { factoryApi } from '../api/client.js';
import { failed } from '../components/friendly-error.js';
import { ErrorBanner } from '../components/ErrorBanner.js';
import type { StoredModel, StagedModel, AiProviderTemplate, ModelsCatalogResponse, CloudProviderInfo, ModelAccessGrant, ConnectedProvider, ProviderPreview } from '../api/types.js';
import { CAPABILITY_FILTERS, capabilityText, filterModels, nextSort, sortMark, sortModels, type CatalogSortDir, type CatalogSortKey } from './models-catalog-model.js';
import { RESTRICT_LABEL, approvedAgentsLine, restrictConfirm, restrictResultLine, revokeConfirm } from './model-access-model.js';
import { recommendedCloudProvider } from '../components/cloud-onboarding-model.js';
import { OnboardVendorModal } from '../components/OnboardVendorModal.js';
import { HelperModelsPanel } from '../components/HelperModelsPanel.js';
import { isPersonalByomModel, isSubscriptionModel, modelDisplayLabel } from '../components/models-model.js';
import { screenTitle } from '../copy/screen-names.js';
import { useAuth } from '../auth/CloudflareAuth.js';
import { canManageCatalogModels, canOwnSubscriptions } from '../auth/access-gate.js';

interface ExecutiveOfficeViewProps {
  onOpenSubscriptions?: () => void;
  /** E5-S8: called after the catalog (and so the default model) was loaded or changed; the setup guide re-reads the probe. */
  onCatalogChanged?: () => void;
  /**
   * GAP-440, GAP-444: Get started's "Connect a model" asks for the add-a-model window here. It opens once per request and
   * `onOnboardOpened` spends the request, so showing this view again (Details) never reopens it.
   */
  openOnboard?: boolean;
  onOnboardOpened?: () => void;
  /** GAP-444: open the window by itself when no model is listed. Get started opens it only from its own button. */
  openWhenEmpty?: boolean;
  /**
   * GAP-454 (#1413): the factory's default model as the page around this table last read it. When it changes (Get
   * started made a model the default and tested it), the table reads the models again, so it never says "none set" beside
   * a passed test.
   */
  defaultModel?: string | null;
}

export const ExecutiveOfficeView: React.FC<ExecutiveOfficeViewProps> = ({ onOpenSubscriptions, onCatalogChanged, openOnboard = false, onOnboardOpened, openWhenEmpty = true, defaultModel }) => {
  const [catalog, setCatalog] = useState<ModelsCatalogResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [isOnboardModalOpen, setIsOnboardModalOpen] = useState(false);
  // Epic #1002 item 17: the empty state offers the factory's own cloud AI service (Bedrock / Vertex AI) in one click.
  const [cloudProviders, setCloudProviders] = useState<CloudProviderInfo[]>([]);
  const [onboardCloud, setOnboardCloud] = useState<CloudProviderInfo['id'] | undefined>(undefined);
  const [search, setSearch] = useState('');
  const [capabilityFilter, setCapabilityFilter] = useState('all');
  const [sortKey, setSortKey] = useState<CatalogSortKey | null>(null);
  const [sortDir, setSortDir] = useState<CatalogSortDir>('asc');
  const [providers, setProviders] = useState<ConnectedProvider[]>([]);
  const [editingProvider, setEditingProvider] = useState<ProviderPreview | null>(null);
  const [removingProvider, setRemovingProvider] = useState<ProviderPreview | null>(null);
  const [replacements, setReplacements] = useState<Record<string, string>>({});
  const [newDefault, setNewDefault] = useState('');
  const [takingOut, setTakingOut] = useState<string | null>(null);
  const [takeOutPreview, setTakeOutPreview] = useState<ProviderPreview | null>(null);
  const [actionMenu, setActionMenu] = useState<string | null>(null);
  const [providerBusy, setProviderBusy] = useState(false);
  const [retiringModel, setRetiringModel] = useState<string | null>(null);
  const [settingDefault, setSettingDefault] = useState<string | null>(null);
  // M6: models kept for approved agents, and which agents are approved.
  const [accessGrants, setAccessGrants] = useState<ModelAccessGrant[]>([]);
  const [restricting, setRestricting] = useState<string | null>(null);
  // GAP-438 (d3): changing the factory's models is an admin's (models.manage). Others see the list without those buttons;
  // a person may still retire a model from their own AI plan. The control plane refuses the rest either way.
  const { whoami } = useAuth();
  const manages = canManageCatalogModels(whoami);
  const ownsPlans = canOwnSubscriptions(whoami);

  const loadCatalog = async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await factoryApi.getDynamicModelCatalog();
      setCatalog(data);
      factoryApi
        .listModelProviders()
        .then((r) => setProviders(r.providers ?? []))
        .catch(() => setProviders([]));
      if (canManageCatalogModels(whoami) && (data.models ?? []).some((m) => m.restricted)) {
        factoryApi
          .listModelAccess()
          .then((r) => setAccessGrants(r.access ?? []))
          .catch(() => setAccessGrants([]));
      }
      onCatalogChanged?.();
    } catch (e: any) {
      setError(e);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadCatalog();
  }, []);

  // GAP-454: the default changed outside this table; read the models again unless the table already shows it.
  useEffect(() => {
    if (defaultModel === undefined || catalog === null) return;
    if ((catalog.default || null) === (defaultModel || null)) return;
    void loadCatalog();
  }, [defaultModel]);

  useEffect(() => {
    if (!openOnboard) return;
    setIsOnboardModalOpen(true);
    onOnboardOpened?.();
  }, [openOnboard]);

  const catalogEmpty = Boolean(catalog) && (catalog?.models ?? []).length === 0;
  // An empty catalog starts the add-a-model flow. No empty-state sentence about missing models.
  useEffect(() => {
    if (catalogEmpty && openWhenEmpty) setIsOnboardModalOpen(true);
  }, [catalogEmpty, openWhenEmpty]);
  useEffect(() => {
    if (!catalogEmpty) return;
    factoryApi
      .cloudModelProviders()
      .then((r) => setCloudProviders(r.providers ?? []))
      .catch(() => setCloudProviders([]));
  }, [catalogEmpty]);
  const recommendedCloud = recommendedCloudProvider(cloudProviders);

  const handleSetDefault = async (name: string) => {
    setSettingDefault(name);
    try {
      await factoryApi.setDefaultModel(name);
      setSuccessMsg(`Set "${name}" as the factory default model.`);
      void loadCatalog();
    } catch (e: any) {
      setError(failed('set the default model', e));
    } finally {
      setSettingDefault(null);
    }
  };

  const handleRestrict = async (model: StoredModel, restricted: boolean) => {
    if (!confirm(restrictConfirm(model.name, restricted, catalog?.default))) return;
    setRestricting(model.name);
    try {
      const res = await factoryApi.setModelRestricted(model.name, restricted);
      setSuccessMsg(restrictResultLine(model.name, restricted, res.movedAgents ?? []));
      void loadCatalog();
    } catch (e: any) {
      setError(failed(restricted ? 'keep the model for approved agents' : 'open the model to every agent', e));
    } finally {
      setRestricting(null);
    }
  };

  const handleRevoke = async (g: ModelAccessGrant) => {
    if (!confirm(revokeConfirm(g.model, g.agentId))) return;
    try {
      await factoryApi.revokeModelAccess(g.agentId, g.model);
      setSuccessMsg(`${g.agentId} can no longer use ${g.model}.`);
      setAccessGrants((all) => all.filter((x) => !(x.agentId === g.agentId && x.model === g.model)));
    } catch (e: any) {
      setError(failed('take the access away', e));
    }
  };

  const handleRetire = async (model: StoredModel) => {
    if (!confirm(`Are you sure you want to retire model "${model.name}"? It will be removed from all agent policies.`)) {
      return;
    }
    setRetiringModel(model.name);
    try {
      if (model.connection && isSubscriptionModel(model)) {
        const res = await factoryApi.retireSubscriptionModel(model.connection, model.name);
        setSuccessMsg(
          `Subscription model "${model.name}" retired. Affected agents: ${res.affectedAgents?.join(', ') || 'none'}.`,
        );
      } else {
        const res = await factoryApi.deleteModel(model.name);
        setSuccessMsg(`Model "${model.name}" retired. Affected agents: ${res.affectedAgents.join(', ') || 'none'}.`);
      }
      void loadCatalog();
    } catch (e: any) {
      setError(failed('retire the model', e));
    } finally {
      setRetiringModel(null);
    }
  };

  const handleQuickAdmit = async (staged: StagedModel) => {
    try {
      await factoryApi.admitModel({
        name: staged.suggestedFriendlyName || staged.rawId,
        id: staged.rawId,
        vendorId: staged.vendorId,
        price: staged.suggestedPrice ?? { inputPerMTok: 2.0, outputPerMTok: 10.0 },
      });
      setSuccessMsg(`Added ${staged.suggestedFriendlyName} to the models agents can use.`);
      void loadCatalog();
    } catch (e: any) {
      setError(failed('add the model', e));
    }
  };

  const filteredOffered = sortModels(filterModels(catalog?.models ?? [], search, capabilityFilter), sortKey, sortDir);

  const clickSort = (key: CatalogSortKey) => {
    const next = nextSort(sortKey, sortDir, key);
    setSortKey(next.key);
    setSortDir(next.dir);
  };

  const openEdit = async (id: string) => {
    setError(null);
    try {
      const preview = await factoryApi.getModelProvider(id);
      setEditingProvider(preview);
      setRemovingProvider(null);
      setTakingOut(null);
      setReplacements({});
      setNewDefault('');
    } catch (e: unknown) {
      setError(failed('open the provider', e));
    }
  };

  const openRemove = async (id: string) => {
    setError(null);
    try {
      const preview = await factoryApi.getModelProvider(id);
      setRemovingProvider(preview);
      setEditingProvider(null);
      setTakingOut(null);
      setReplacements({});
      setNewDefault('');
    } catch (e: unknown) {
      setError(failed('open the provider', e));
    }
  };

  const closeProviderDialogs = () => {
    setEditingProvider(null);
    setRemovingProvider(null);
    setTakingOut(null);
    setTakeOutPreview(null);
    setReplacements({});
    setNewDefault('');
  };

  const replacementReady = (preview: ProviderPreview, modelName?: string) => {
    const affected = modelName
      ? preview.affectedAgents.filter((a) => a.models.includes(modelName))
      : preview.affectedAgents;
    if (affected.some((a) => !replacements[a.agentId])) return false;
    const removingDefault = modelName ? preview.default === modelName : preview.suppliesDefault;
    if (removingDefault && !newDefault) return false;
    return true;
  };

  return (
    <div className="space-y-4 animate-fade-in">
      {/* Office Header Card */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="flex items-start gap-4">
          <div className="w-12 h-12 rounded-xl bg-purple-50 dark:bg-purple-950/60 border border-purple-200 dark:border-purple-800 flex items-center justify-center text-purple-600 dark:text-purple-400 shrink-0">
            <Cpu className="w-6 h-6" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-lg font-bold text-slate-900 dark:text-white">{screenTitle('models')}</h1>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 max-w-2xl leading-relaxed">
              The AI models your agents can use. Sort or filter the table, or manage a connected provider.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3 flex-wrap">
          <button
            onClick={() => void loadCatalog()}
            disabled={loading}
            className="p-2.5 text-slate-500 hover:text-slate-700 dark:hover:text-slate-200 bg-slate-100 dark:bg-slate-800/80 rounded-xl hover:bg-slate-200 dark:hover:bg-slate-700 transition-colors"
            title="Refresh models"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
          {onOpenSubscriptions && (
            <button
              onClick={onOpenSubscriptions}
              className="px-4 py-2.5 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 rounded-xl text-xs font-semibold flex items-center gap-2 transition-colors border border-slate-200 dark:border-slate-700"
            >
              <Sparkles className="w-4 h-4 text-purple-500" /> {screenTitle('subscriptions')}
            </button>
          )}
          {manages && (
            <button
              onClick={() => setIsOnboardModalOpen(true)}
              className="px-4 py-2.5 bg-purple-600 hover:bg-purple-700 text-white rounded-xl text-xs font-semibold flex items-center gap-2 shadow-sm transition-colors"
            >
              <Plus className="w-4 h-4" /> Add an AI provider
            </button>
          )}
        </div>
      </div>

      {/* Notifications */}
      {successMsg && (
        <div className="p-4 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 rounded-xl text-xs text-emerald-800 dark:text-emerald-300 flex items-center justify-between">
          <span className="flex items-center gap-2">
            <CheckCircle className="w-4 h-4 text-emerald-600" /> {successMsg}
          </span>
          <button onClick={() => setSuccessMsg(null)} className="text-emerald-600 hover:underline">
            Dismiss
          </button>
        </div>
      )}

      {error ? <ErrorBanner error={error} onDismiss={() => setError(null)} /> : null}

      {manages && providers.length > 0 && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl px-4 py-3 shadow-sm" data-testid="connected-providers">
          <h2 className="text-sm font-bold text-slate-900 dark:text-white mb-1">Connected providers</h2>
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {providers.map((p) => (
              <div key={p.id} className="py-1 flex items-center justify-between gap-3 text-xs">
                <div className="flex items-baseline gap-2 min-w-0">
                  <div className="font-semibold text-slate-900 dark:text-white truncate">{p.name}</div>
                  <div className="text-[11px] text-slate-500 shrink-0">{p.modelCount} {p.modelCount === 1 ? 'model' : 'models'}{p.kind === 'subscription' ? ' · subscription' : ''}</div>
                </div>
                <div className="flex items-center gap-2">
                  <button type="button" onClick={() => void openEdit(p.id)} className="px-2.5 py-1 text-[11px] font-medium text-purple-600 dark:text-purple-400 hover:bg-purple-50 dark:hover:bg-purple-950/40 rounded">
                    Edit models
                  </button>
                  <button type="button" onClick={() => void openRemove(p.id)} className="px-2.5 py-1 text-[11px] font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded">
                    Remove provider
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Offered Models Section */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 shadow-sm space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
              <Layers className="w-4 h-4 text-purple-600" />
              Models agents can use ({filteredOffered.length})
            </h2>
            <p className="text-xs text-slate-500">
              An admin lets an agent use any of these models in its rules. Default:{' '}
              <code className="font-mono text-purple-600 dark:text-purple-400 font-semibold" data-testid="default-model">
                {catalog?.default || 'none set'}
              </code>
            </p>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <label className="text-[11px] text-slate-500 flex items-center gap-1">
              Capability
              <select
                value={capabilityFilter}
                onChange={(e) => setCapabilityFilter(e.target.value)}
                className="text-xs bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg px-2 py-1.5 text-slate-900 dark:text-white"
                data-testid="capability-filter"
              >
                <option value="all">All</option>
                {CAPABILITY_FILTERS.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </label>
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
              <input
                type="text"
                placeholder="Search models..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="pl-8 pr-3 py-1.5 text-xs bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg text-slate-900 dark:text-white w-64"
              />
            </div>
          </div>
        </div>

        {loading && !catalog ? (
          <div className="p-12 text-center text-xs text-slate-400">Loading models...</div>
        ) : (catalog?.models ?? []).length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500 border border-dashed rounded-xl space-y-3" data-testid="catalog-empty">
            <p>{manages ? 'Connect an AI provider to discover its models and choose which ones this factory offers.' : 'No AI models yet. An admin connects an AI provider and chooses the models.'}</p>
            {manages && recommendedCloud && (
              <div className="space-y-1" data-testid="catalog-empty-cloud">
                <button
                  onClick={() => {
                    setOnboardCloud(recommendedCloud.id);
                    setIsOnboardModalOpen(true);
                  }}
                  className="px-4 py-2 bg-sky-600 hover:bg-sky-700 text-white rounded-xl text-xs font-semibold inline-flex items-center gap-2 transition-colors"
                >
                  <Cloud className="w-4 h-4" /> Set up {recommendedCloud.name}
                </button>
                <p className="text-[11px]">One click, no API key: the factory uses its own {recommendedCloud.cloud === 'aws' ? 'AWS role' : 'Google Cloud service account'}.</p>
              </div>
            )}
            {manages && (
            <button
              onClick={() => {
                setOnboardCloud(undefined);
                setIsOnboardModalOpen(true);
              }}
              className={`px-4 py-2 rounded-xl text-xs font-semibold inline-flex items-center gap-2 transition-colors ${
                recommendedCloud ? 'bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100' : 'bg-purple-600 hover:bg-purple-700 text-white'
              }`}
            >
              <Plus className="w-4 h-4" /> {recommendedCloud ? 'Other providers (API key)' : 'Add an AI provider'}
            </button>
            )}
          </div>
        ) : filteredOffered.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500 border border-dashed rounded-xl">
            No models matched your criteria.
          </div>
        ) : (
          <div className="border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 dark:bg-slate-950/80 border-b border-slate-200 dark:border-slate-800 text-[11px] font-semibold text-slate-500">
                <tr>
                  <th className="px-3 py-2" aria-sort={sortKey === 'name' ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                    <button type="button" onClick={() => clickSort('name')} className="font-semibold" data-testid="sort-name" title="Sort by model name">
                      Model name{sortMark(sortKey === 'name', sortDir)}
                    </button>
                  </th>
                  <th className="px-3 py-2" aria-sort={sortKey === 'provider' ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                    <button type="button" onClick={() => clickSort('provider')} className="font-semibold" data-testid="sort-provider" title="Sort by provider">
                      Provider{sortMark(sortKey === 'provider', sortDir)}
                    </button>
                  </th>
                  <th className="px-3 py-2" aria-sort={sortKey === 'capabilities' ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                    <button type="button" onClick={() => clickSort('capabilities')} className="font-semibold" data-testid="sort-capabilities" title="Sort by capabilities">
                      Capabilities{sortMark(sortKey === 'capabilities', sortDir)}
                    </button>
                  </th>
                  <th className="px-3 py-2">Provider's model name</th>
                  <th className="px-3 py-2 text-right" aria-sort={sortKey === 'price' ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                    <button type="button" onClick={() => clickSort('price')} className="font-semibold" data-testid="sort-price" title="Sort by price">
                      Price per million tokens (a token is about three quarters of a word){sortMark(sortKey === 'price', sortDir)}
                    </button>
                  </th>
                  <th className="px-3 py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60">
                {filteredOffered.map((model) => (
                  <tr key={model.name} className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                    <td className="px-3 py-1.5">
                      <div className="font-semibold text-slate-900 dark:text-white flex items-center gap-1.5 flex-wrap">
                        <span>{model.name}</span>
                        {model.name === catalog?.default && (
                          <span className="px-1.5 py-0.5 text-[9px] bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300 font-semibold rounded">
                            Default
                          </span>
                        )}
                        {model.restricted && (
                          <span className="px-1.5 py-0.5 text-[9px] bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300 font-semibold rounded">
                            {RESTRICT_LABEL}
                          </span>
                        )}
                        {isSubscriptionModel(model) && (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[9px] bg-indigo-100 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300 font-semibold rounded">
                            <Sparkles className="w-2.5 h-2.5" />
                            {isPersonalByomModel(model)
                              ? 'Your own plan'
                              : `Subscription${model.connectionName ? ` · ${model.connectionName}` : ''}`}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                        {modelDisplayLabel(model)}
                      </div>
                      {model.restricted && manages && (
                        <div className="mt-1 space-y-0.5" data-testid={`approved-agents-${model.name}`}>
                          <div className="text-[10px] text-slate-500 dark:text-slate-400">
                            {approvedAgentsLine(accessGrants.filter((g) => g.model === model.name).length)}
                          </div>
                          {accessGrants
                            .filter((g) => g.model === model.name)
                            .map((g) => (
                              <div key={g.agentId} className="text-[10px] text-slate-600 dark:text-slate-300 flex items-center gap-2">
                                <span>
                                  {g.agentId}: {g.useCase}
                                </span>
                                <button onClick={() => void handleRevoke(g)} className="text-rose-600 dark:text-rose-400 underline">
                                  Take access away
                                </button>
                              </div>
                            ))}
                        </div>
                      )}
                      <div className="text-[10px] text-slate-400">Added {model.admittedAt ? new Date(model.admittedAt).toLocaleDateString() : 'when the factory was set up'}</div>
                    </td>
                    <td className="px-3 py-1.5">
                      <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                        {model.vendorId ?? model.provider}
                      </span>
                    </td>
                    <td className="px-3 py-1.5 text-slate-600 dark:text-slate-400" data-testid={`capabilities-${model.name}`}>
                      {capabilityText(model)}
                    </td>
                    <td className="px-3 py-1.5 font-mono text-slate-600 dark:text-slate-400 text-[11px]">
                      {model.id}
                    </td>
                    <td className="px-3 py-1.5 text-right font-mono text-slate-700 dark:text-slate-300">
                      {model.price ? (
                        <>
                          <div>${model.price.inputPerMTok.toFixed(2)} in</div>
                          <div className="text-[10px] text-slate-400">${model.price.outputPerMTok.toFixed(2)} out</div>
                        </>
                      ) : (
                        <span className="text-slate-400 italic">Unpriced</span>
                      )}
                    </td>
                    <td className="px-3 py-1.5 text-right relative">
                      {(manages || (ownsPlans && isPersonalByomModel(model))) && (
                        <>
                          <button
                            type="button"
                            className="px-2 py-0.5 text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded"
                            aria-haspopup="menu"
                            aria-expanded={actionMenu === model.name}
                            data-testid={`actions-${model.name}`}
                            onClick={() => setActionMenu((cur) => (cur === model.name ? null : model.name))}
                          >
                            Actions
                          </button>
                          {actionMenu === model.name && (
                            <div role="menu" className="absolute right-2 z-20 mt-1 w-48 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-lg py-1 text-left">
                              {manages && model.name !== catalog?.default && !isPersonalByomModel(model) && !model.restricted && (
                                <button type="button" role="menuitem" className="block w-full px-3 py-1 text-[11px] text-purple-600" onClick={() => { setActionMenu(null); void handleSetDefault(model.name); }}>
                                  {settingDefault === model.name ? 'Setting...' : 'Set as Default'}
                                </button>
                              )}
                              {manages && !isPersonalByomModel(model) && (model.restricted || model.name !== catalog?.default) && (
                                <button type="button" role="menuitem" className="block w-full px-3 py-1 text-[11px] text-amber-700" onClick={() => { setActionMenu(null); void handleRestrict(model, !model.restricted); }}>
                                  {restricting === model.name ? 'Saving...' : model.restricted ? 'Open to every agent' : 'Keep for approved agents'}
                                </button>
                              )}
                              <button type="button" role="menuitem" className="block w-full px-3 py-1 text-[11px] text-rose-600" onClick={() => { setActionMenu(null); void handleRetire(model); }}>
                                {retiringModel === model.name ? 'Retiring...' : 'Retire'}
                              </button>
                            </div>
                          )}
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Staged / Discovered Models Section */}
      {manages && catalog && catalog.staged && catalog.staged.length > 0 && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 shadow-sm space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-amber-500" />
                Models found, not added yet ({catalog.staged.length})
              </h2>
              <p className="text-xs text-slate-500">
                Models your providers offer. Add one, with its price, before an agent can use it.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
            {catalog.staged.map((staged) => (
              <div
                key={`${staged.vendorId}-${staged.rawId}`}
                className="p-4 border border-slate-200 dark:border-slate-800 rounded-xl bg-slate-50/50 dark:bg-slate-950/40 flex flex-col justify-between gap-3"
              >
                <div>
                  <div className="flex items-center justify-between">
                    <span className="px-2 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                      {staged.vendorId}
                    </span>
                    <span className="text-[10px] text-slate-400">
                      {new Date(staged.discoveredAt).toLocaleDateString()}
                    </span>
                  </div>
                  <h3 className="font-semibold text-xs text-slate-900 dark:text-white mt-2">
                    {staged.suggestedFriendlyName}
                  </h3>
                  <p className="font-mono text-[10px] text-slate-500 truncate mt-0.5">{staged.rawId}</p>
                </div>

                <div className="flex items-center justify-between pt-2 border-t border-slate-200/60 dark:border-slate-800/60 text-[10px]">
                  <span className="text-slate-500 font-mono">
                    ${staged.suggestedPrice?.inputPerMTok ?? 2.0} / ${staged.suggestedPrice?.outputPerMTok ?? 10.0}
                  </span>
                  <button
                    onClick={() => void handleQuickAdmit(staged)}
                    className="px-2.5 py-1 bg-purple-600 hover:bg-purple-700 text-white rounded font-medium flex items-center gap-1 shadow-sm transition-colors"
                  >
                    <Plus className="w-3 h-3" /> Add
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {manages && <HelperModelsPanel />}

      {(editingProvider || removingProvider) && (
        <div className="fixed inset-0 z-40 bg-slate-950/50 flex items-center justify-center p-4" role="dialog" aria-modal="true" data-testid="provider-dialog">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 w-full max-w-2xl max-h-[80vh] overflow-auto space-y-3 text-xs">
            {editingProvider && (
              <>
                <h2 className="text-sm font-bold text-slate-900 dark:text-white">Edit models · {editingProvider.provider.name}</h2>
                <div>
                  <div className="font-semibold mb-1">Already brought in</div>
                  {editingProvider.models.map((m) => (
                    <div key={m.name} className="flex items-center justify-between py-1">
                      <span>{m.name}</span>
                      <button type="button" className="text-rose-600" onClick={() => {
                        setTakingOut(m.name);
                        setReplacements({});
                        setNewDefault('');
                        void factoryApi.getModelRetirePreview(m.name).then((preview) => {
                          setTakeOutPreview({
                            provider: editingProvider.provider,
                            models: editingProvider.models,
                            offered: editingProvider.offered,
                            affectedAgents: preview.affectedAgents,
                            suppliesDefault: preview.suppliesDefault,
                            replacements: preview.replacements,
                            default: preview.default,
                          });
                        }).catch((e: unknown) => setError(failed('see who uses the model', e)));
                      }}>
                        Take out
                      </button>
                    </div>
                  ))}
                </div>
                <div>
                  <div className="font-semibold mb-1">Offered, not added yet</div>
                  {editingProvider.offered.length === 0 ? (
                    <p className="text-slate-500">No other models are listed for this provider right now.</p>
                  ) : (
                    editingProvider.offered.map((s) => (
                      <div key={s.rawId} className="flex items-center justify-between py-1">
                        <span>{s.suggestedFriendlyName || s.rawId}</span>
                        <button
                          type="button"
                          className="text-purple-600"
                          disabled={providerBusy}
                          onClick={() => {
                            setProviderBusy(true);
                            factoryApi
                              .editModelProvider(editingProvider.provider.id, {
                                add: [{ name: s.suggestedFriendlyName || s.rawId, id: s.rawId, price: s.suggestedPrice }],
                              })
                              .then(() => {
                                setSuccessMsg(`Added ${s.suggestedFriendlyName || s.rawId}.`);
                                closeProviderDialogs();
                                void loadCatalog();
                              })
                              .catch((e: unknown) => setError(failed('add the model', e)))
                              .finally(() => setProviderBusy(false));
                          }}
                        >
                          Add
                        </button>
                      </div>
                    ))
                  )}
                </div>
                {takingOut && takeOutPreview && (
                  <div className="border border-slate-200 dark:border-slate-800 rounded-xl p-3 space-y-2" data-testid="take-out-confirm">
                    <p>Taking out {takingOut}. Pick a replacement for each agent that uses it.</p>
                    {takeOutPreview.affectedAgents.map((a) => (
                      <label key={a.agentId} className="flex items-center justify-between gap-2">
                        <span>{a.agentId}{a.helper ? ' (helper)' : ''}</span>
                        <select
                          value={replacements[a.agentId] ?? ''}
                          onChange={(e) => setReplacements((cur) => ({ ...cur, [a.agentId]: e.target.value }))}
                          className="border rounded px-2 py-1 bg-slate-50 dark:bg-slate-950"
                        >
                          <option value="">Pick a model</option>
                          {(a.replacements ?? takeOutPreview.replacements.map((m) => m.name)).map((name) => (
                            <option key={name} value={name}>{name}</option>
                          ))}
                        </select>
                      </label>
                    ))}
                    {takeOutPreview.default === takingOut && (
                      <label className="flex items-center justify-between gap-2">
                        <span>New default model</span>
                        <select value={newDefault} onChange={(e) => setNewDefault(e.target.value)} className="border rounded px-2 py-1 bg-slate-50 dark:bg-slate-950">
                          <option value="">Pick a default</option>
                          {takeOutPreview.replacements.map((m) => (
                            <option key={m.name} value={m.name}>{m.name}</option>
                          ))}
                        </select>
                      </label>
                    )}
                    <div className="flex justify-end gap-2">
                      <button type="button" onClick={() => setTakingOut(null)}>Cancel</button>
                      <button
                        type="button"
                        disabled={!takeOutPreview || !replacementReady(takeOutPreview) || providerBusy}
                        className="px-3 py-1 bg-rose-600 text-white rounded disabled:opacity-50"
                        onClick={() => {
                          setProviderBusy(true);
                          factoryApi
                            .editModelProvider(editingProvider.provider.id, {
                              remove: [takingOut],
                              replacements,
                              ...(newDefault ? { newDefault } : {}),
                            })
                            .then(() => {
                              setSuccessMsg(`Took out ${takingOut}.`);
                              closeProviderDialogs();
                              void loadCatalog();
                            })
                            .catch((e: unknown) => setError(failed('take the model out', e)))
                            .finally(() => setProviderBusy(false));
                        }}
                      >
                        Confirm
                      </button>
                    </div>
                  </div>
                )}
                <div className="flex justify-end">
                  <button type="button" onClick={closeProviderDialogs}>Close</button>
                </div>
              </>
            )}
            {removingProvider && (
              <>
                <h2 className="text-sm font-bold text-slate-900 dark:text-white">Remove provider · {removingProvider.provider.name}</h2>
                <p>This retires these models: {removingProvider.models.map((m) => m.name).join(', ') || 'none'}.</p>
                {removingProvider.affectedAgents.length > 0 && (
                  <div className="space-y-2" data-testid="remove-replacements">
                    <p>These agents use them. Pick a replacement for each so none is left without a working model.</p>
                    {removingProvider.affectedAgents.map((a) => (
                      <label key={a.agentId} className="flex items-center justify-between gap-2">
                        <span>{a.agentId}{a.helper ? ' (helper)' : ''} ({a.models.join(', ')})</span>
                        <select
                          value={replacements[a.agentId] ?? ''}
                          onChange={(e) => setReplacements((cur) => ({ ...cur, [a.agentId]: e.target.value }))}
                          className="border rounded px-2 py-1 bg-slate-50 dark:bg-slate-950"
                        >
                          <option value="">Pick a model</option>
                          {(a.replacements ?? removingProvider.replacements.map((m) => m.name)).map((name) => (
                            <option key={name} value={name}>{name}</option>
                          ))}
                        </select>
                      </label>
                    ))}
                  </div>
                )}
                {removingProvider.suppliesDefault && (
                  <label className="flex items-center justify-between gap-2">
                    <span>New default model</span>
                    <select value={newDefault} onChange={(e) => setNewDefault(e.target.value)} className="border rounded px-2 py-1 bg-slate-50 dark:bg-slate-950" data-testid="new-default">
                      <option value="">Pick a default</option>
                      {removingProvider.replacements.map((m) => (
                        <option key={m.name} value={m.name}>{m.name}</option>
                      ))}
                    </select>
                  </label>
                )}
                <div className="flex justify-end gap-2">
                  <button type="button" onClick={closeProviderDialogs} data-testid="cancel-remove-provider">Cancel</button>
                  <button
                    type="button"
                    disabled={!replacementReady(removingProvider) || providerBusy}
                    className="px-3 py-1 bg-rose-600 text-white rounded disabled:opacity-50"
                    data-testid="confirm-remove-provider"
                    onClick={() => {
                      setProviderBusy(true);
                      factoryApi
                        .removeModelProvider(removingProvider.provider.id, {
                          replacements,
                          ...(newDefault ? { newDefault } : {}),
                        })
                        .then((out: { message?: string }) => {
                          setSuccessMsg(out.message ? `Removed ${removingProvider.provider.name}. ${out.message}` : `Removed ${removingProvider.provider.name}.`);
                          closeProviderDialogs();
                          void loadCatalog();
                        })
                        .catch((e: unknown) => setError(failed('remove the provider', e)))
                        .finally(() => setProviderBusy(false));
                    }}
                  >
                    Remove provider
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* Onboard Vendor Modal */}
      <OnboardVendorModal
        isOpen={isOnboardModalOpen}
        onClose={() => {
          setIsOnboardModalOpen(false);
          setOnboardCloud(undefined);
        }}
        onSuccess={() => {
          setSuccessMsg('Successfully onboarded new AI provider and models!');
          void loadCatalog();
        }}
        templates={catalog?.templates ?? {}}
        existingModelNames={(catalog?.models ?? []).map((m) => m.name)}
        existingModels={catalog?.models ?? []}
        initialCloudProvider={onboardCloud}
      />
    </div>
  );
};
