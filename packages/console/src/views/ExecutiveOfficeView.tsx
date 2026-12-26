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
import type { StoredModel, StagedModel, AiProviderTemplate, ModelsCatalogResponse, CloudProviderInfo, ModelAccessGrant } from '../api/types.js';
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

  const filteredOffered = (catalog?.models ?? []).filter((m) => {
    const q = search.toLowerCase();
    return (
      m.name.toLowerCase().includes(q) ||
      m.id.toLowerCase().includes(q) ||
      (m.vendorId ?? '').toLowerCase().includes(q) ||
      (m.connectionName ?? '').toLowerCase().includes(q) ||
      modelDisplayLabel(m).toLowerCase().includes(q)
    );
  });

  return (
    <div className="space-y-6 animate-fade-in">
      {/* Office Header Card */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex items-start gap-4">
          <div className="w-12 h-12 rounded-xl bg-purple-50 dark:bg-purple-950/60 border border-purple-200 dark:border-purple-800 flex items-center justify-center text-purple-600 dark:text-purple-400 shrink-0">
            <Cpu className="w-6 h-6" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-lg font-bold text-slate-900 dark:text-white">{screenTitle('models')}</h1>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 max-w-2xl leading-relaxed">
              The AI models your agents can use. Connect a provider, choose its models and set the default. Each model shows whether it is paid by an API key or a subscription.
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

      {/* Offered Models Section */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 shadow-sm space-y-4">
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
                  <th className="p-3">Model name</th>
                  <th className="p-3">Provider</th>
                  <th className="p-3">Provider's model name</th>
                  <th className="p-3 text-right">Price per million tokens (a token is about three quarters of a word)</th>
                  <th className="p-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60">
                {filteredOffered.map((model) => (
                  <tr key={model.name} className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                    <td className="p-3">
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
                    <td className="p-3">
                      <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                        {model.vendorId ?? model.provider}
                      </span>
                    </td>
                    <td className="p-3 font-mono text-slate-600 dark:text-slate-400 text-[11px]">
                      {model.id}
                    </td>
                    <td className="p-3 text-right font-mono text-slate-700 dark:text-slate-300">
                      {model.price ? (
                        <>
                          <div>${model.price.inputPerMTok.toFixed(2)} in</div>
                          <div className="text-[10px] text-slate-400">${model.price.outputPerMTok.toFixed(2)} out</div>
                        </>
                      ) : (
                        <span className="text-slate-400 italic">Unpriced</span>
                      )}
                    </td>
                    <td className="p-3 text-right space-x-2">
                      {manages && model.name !== catalog?.default && !isPersonalByomModel(model) && !model.restricted && (
                        <button
                          onClick={() => void handleSetDefault(model.name)}
                          disabled={settingDefault === model.name}
                          className="px-2.5 py-1 text-[11px] font-medium text-purple-600 dark:text-purple-400 hover:bg-purple-50 dark:hover:bg-purple-950/40 rounded transition-colors"
                        >
                          {settingDefault === model.name ? 'Setting...' : 'Set as Default'}
                        </button>
                      )}
                      {manages && !isPersonalByomModel(model) && (model.restricted || model.name !== catalog?.default) && (
                        <button
                          onClick={() => void handleRestrict(model, !model.restricted)}
                          disabled={restricting === model.name}
                          className="px-2.5 py-1 text-[11px] font-medium text-amber-700 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/40 rounded transition-colors"
                        >
                          {restricting === model.name ? 'Saving...' : model.restricted ? 'Open to every agent' : 'Keep for approved agents'}
                        </button>
                      )}
                      {(manages || (ownsPlans && isPersonalByomModel(model))) && (
                        <button
                          onClick={() => void handleRetire(model)}
                          disabled={retiringModel === model.name}
                          className="px-2.5 py-1 text-[11px] font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded transition-colors"
                        >
                          {retiringModel === model.name ? 'Retiring...' : 'Retire'}
                        </button>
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
