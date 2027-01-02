import React, { useEffect, useState } from 'react';
import {
  Sparkles,
  KeyRound,
  CheckCircle,
  ArrowRight,
  ArrowLeft,
  X,
  Server,
  DollarSign,
  Cpu,
  Layers,
  RefreshCw,
  Cloud,
  ExternalLink,
} from 'lucide-react';
import { factoryApi } from '../api/client.js';
import type { StagedModel, AiProviderTemplate, CloudModel, CloudProviderInfo } from '../api/types.js';
import {
  accessBadge,
  cloudModelAlreadyAdmitted,
  accessCounts,
  cloudAdmitName,
  cloudAdmitRequest,
  cloudProviderIdOf,
  cloudVendorKey,
  initialCloudSelection,
  isCloudModelSelectable,
  recommendedCloudProvider,
} from './cloud-onboarding-model.js';
import { failed } from './friendly-error.js';
import { ErrorBanner } from './ErrorBanner.js';
import { TOKENS_EXPLAINED } from './spend-model.js';

interface OnboardVendorModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
  templates: Record<string, AiProviderTemplate>;
  /** Catalog names already taken, so cloud picks get a non-colliding name. */
  existingModelNames?: string[];
  /** Models already in the catalog, so a cloud model the factory has is shown as added and never admitted twice (GAP-461). */
  existingModels?: Array<{ id?: string; provider?: string; region?: string; credentialMode?: string }>;
  /** Open straight at this cloud provider's model scan (the empty state's one-click button). */
  initialCloudProvider?: CloudProviderInfo['id'];
}

export const OnboardVendorModal: React.FC<OnboardVendorModalProps> = ({
  isOpen,
  onClose,
  onSuccess,
  templates,
  existingModelNames = [],
  existingModels = [],
  initialCloudProvider,
}) => {
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [vendorId, setVendorId] = useState('openai');
  const [customName, setCustomName] = useState('');
  const [customUpstream, setCustomUpstream] = useState('');
  const [customAdapter, setCustomAdapter] = useState('openAiCompatible');

  const [apiKey, setApiKey] = useState('');
  const [isScanning, setIsScanning] = useState(false);
  const [stagedModels, setStagedModels] = useState<StagedModel[]>([]);
  const [selectedRawIds, setSelectedRawIds] = useState<Set<string>>(new Set());
  const [admittingPrices, setAdmittingPrices] = useState<Record<string, { input: number; output: number }>>({});

  const [error, setError] = useState<unknown>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Epic #1002 item 17: Bedrock / Vertex AI with the factory's own cloud identity (no API key).
  const [cloudProviders, setCloudProviders] = useState<CloudProviderInfo[]>([]);
  const [cloudModels, setCloudModels] = useState<CloudModel[]>([]);
  const [cloudScanInfo, setCloudScanInfo] = useState<CloudProviderInfo | null>(null);

  const runCloudScan = async (provider: CloudProviderInfo['id']) => {
    setIsScanning(true);
    setError(null);
    setCloudModels([]);
    try {
      const res = await factoryApi.scanCloudModels(provider);
      setCloudScanInfo(res.provider);
      setCloudModels(res.models);
      setSelectedRawIds(initialCloudSelection(res.models.filter((m) => !cloudModelAlreadyAdmitted(m, existingModels))));
      const prices: Record<string, { input: number; output: number }> = {};
      for (const m of res.models) {
        prices[m.id] = { input: m.suggestedPrice?.inputPerMTok ?? 2.0, output: m.suggestedPrice?.outputPerMTok ?? 10.0 };
      }
      setAdmittingPrices(prices);
    } catch (e: any) {
      setError(failed('scan the cloud models', e));
    } finally {
      setIsScanning(false);
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    factoryApi
      .cloudModelProviders()
      .then((r) => {
        if (cancelled) return;
        const providers = r.providers ?? [];
        setCloudProviders(providers);
        // The cloud the factory runs on is the easy default when the admin has not picked a provider yet.
        const recommended = recommendedCloudProvider(providers);
        if (!initialCloudProvider && recommended) setVendorId((v) => (v === 'openai' ? cloudVendorKey(recommended.id) : v));
      })
      .catch(() => {
        if (!cancelled) setCloudProviders([]);
      });
    // Each opening starts fresh (a finished or cancelled run left its step and picks behind).
    setError(null);
    setSelectedRawIds(new Set());
    if (initialCloudProvider) {
      setVendorId(cloudVendorKey(initialCloudProvider));
      setStep(3);
      void runCloudScan(initialCloudProvider);
    } else {
      setStep(1);
    }
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, initialCloudProvider]);

  if (!isOpen) return null;

  const cloudId = cloudProviderIdOf(vendorId);
  const isCloud = cloudId !== undefined;
  const cloudInfo = cloudProviders.find((p) => p.id === cloudId) ?? (cloudScanInfo?.id === cloudId ? cloudScanInfo : undefined);

  const currentTemplate = isCloud ? undefined : templates[vendorId];
  const isCustom = vendorId === 'custom';
  const customId = customName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'custom-provider';
  const systemId = isCustom ? customId : vendorId;
  const heldSecret = currentTemplate?.heldSecret || `${systemId.toUpperCase().replace(/-/g, '_')}_API_KEY`;

  const handleStep1Next = async () => {
    setError(null);
    if (cloudId) {
      // No key to hand the Keymaster: the gatekeeper-egress calls the cloud with its own identity.
      setStep(3);
      void runCloudScan(cloudId);
      return;
    }
    if (isCustom) {
      if (!customName.trim() || !customUpstream.trim()) {
        setError('Please provide a name and upstream URL for custom endpoint');
        return;
      }
      try {
        const u = new URL(customUpstream.trim());
        if (u.protocol !== 'https:') {
          setError('The provider\'s web address must start with https://');
          return;
        }
      } catch {
        setError('The provider\'s web address must be a full address, such as https://api.deepseek.com');
        return;
      }
      try {
        const proposed = await factoryApi.proposeSystem({
          id: customId,
          name: customName.trim(),
          kind: 'ai-provider',
          upstream: customUpstream.trim(),
          aiProvider: {
            adapter: 'openAiCompatible',
            discoveryPath: '/v1/models',
          },
          credential: { secret: heldSecret, header: 'authorization', format: 'Bearer {}' },
        });
        await factoryApi.approveSystem(customId, proposed.system.version, 'Custom AI provider admitted via Console');
      } catch (e: any) {
        setError(failed('register the provider', e));
        return;
      }
    }
    setStep(2);
  };

  const handleStep2Next = async () => {
    setError(null);
    if (!apiKey.trim()) {
      setError('An API key or bearer token is required to authenticate with the vendor');
      return;
    }
    try {
      await factoryApi.submitPlatformCredential(heldSecret, apiKey.trim());
    } catch (e: any) {
      setError(failed('save the key', e));
      return;
    }
    setStep(3);
    void runDiscovery();
  };

  const runDiscovery = async () => {
    setIsScanning(true);
    setError(null);
    try {
      const res = await factoryApi.scanVendorModels({
        vendorId: isCustom ? customId : vendorId,
      });
      setStagedModels(res.staged);
      // Pre-select top recommended models
      const initialSelected = new Set(res.staged.slice(0, 5).map((m) => m.rawId));
      setSelectedRawIds(initialSelected);

      // Initialize pricing
      const prices: Record<string, { input: number; output: number }> = {};
      for (const m of res.staged) {
        prices[m.rawId] = {
          input: m.suggestedPrice?.inputPerMTok ?? 2.0,
          output: m.suggestedPrice?.outputPerMTok ?? 10.0,
        };
      }
      setAdmittingPrices(prices);
    } catch (e: any) {
      setError(failed('find the provider\'s models', e));
    } finally {
      setIsScanning(false);
    }
  };

  const handleToggleModel = (rawId: string) => {
    const next = new Set(selectedRawIds);
    if (next.has(rawId)) {
      next.delete(rawId);
    } else {
      next.add(rawId);
    }
    setSelectedRawIds(next);
  };

  const handleStep3Next = () => {
    if (selectedRawIds.size === 0) {
      setError('Select at least one model to add to the factory');
      return;
    }
    setError(null);
    setStep(4);
  };

  const handleAdmitAll = async () => {
    setIsSubmitting(true);
    setError(null);
    if (isCloud) {
      try {
        const taken = new Set(existingModelNames);
        for (const rawId of Array.from(selectedRawIds)) {
          const m = cloudModels.find((x) => x.id === rawId);
          if (!m || cloudModelAlreadyAdmitted(m, existingModels)) continue;
          const name = cloudAdmitName(m, taken);
          taken.add(name);
          await factoryApi.admitModel(cloudAdmitRequest(m, name, admittingPrices[rawId] ?? { input: 1.0, output: 5.0 }));
        }
        onSuccess();
        onClose();
      } catch (e: any) {
        setError(failed('add the models', e));
      } finally {
        setIsSubmitting(false);
      }
      return;
    }
    try {
      const selected = Array.from(selectedRawIds)
        .map((rawId) => stagedModels.find((m) => m.rawId === rawId))
        .filter(Boolean) as StagedModel[];

      // Disambiguate friendly name collisions across the admitted set
      const usedNames = new Set<string>();

      for (const staged of selected) {
        const rawId = staged.rawId;
        let modelName = staged.suggestedFriendlyName || rawId;
        if (usedNames.has(modelName)) {
          modelName = rawId;
        }
        if (usedNames.has(modelName)) {
          modelName = `${rawId}-${Math.random().toString(36).substring(2, 6)}`;
        }
        usedNames.add(modelName);

        const price = admittingPrices[rawId] ?? { input: 1.0, output: 5.0 };
        // GAP-182: the factory takes provider, endpoint and credential from the vendor.
        await factoryApi.admitModel({
          name: modelName,
          id: rawId,
          vendorId: isCustom ? customId : vendorId,
          price: {
            inputPerMTok: price.input,
            outputPerMTok: price.output,
          },
        });
      }
      onSuccess();
      onClose();
    } catch (e: any) {
      setError(failed('add the models', e));
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    // GAP-444: a real modal: it says so to assistive tech, Escape closes it, and closed it renders nothing (no overlay left).
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm animate-fade-in"
      role="dialog"
      aria-modal="true"
      aria-label="Connect an AI provider"
      data-testid="onboard-modal"
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
    >
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl max-w-2xl w-full max-h-[90vh] flex flex-col overflow-hidden">
        {/* Modal Header */}
        <div className="p-6 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-purple-50 dark:bg-purple-950/50 border border-purple-200 dark:border-purple-800 flex items-center justify-center text-purple-600 dark:text-purple-400">
              <Sparkles className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base font-bold text-slate-900 dark:text-white">
                Connect an AI provider
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Pick a provider, add its key, choose models, then check prices
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 p-1.5 rounded-lg"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Step Progress Tracker */}
        <div className="px-6 py-3 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs font-medium">
          <div className={`flex items-center gap-2 ${step >= 1 ? 'text-indigo-600 dark:text-indigo-400 font-semibold' : 'text-slate-400'}`}>
            <span className="w-5 h-5 rounded-full border flex items-center justify-center text-[10px]">1</span>
            <span>Pick a provider</span>
          </div>
          <div className="h-px w-6 bg-slate-300 dark:bg-slate-700" />
          <div className={`flex items-center gap-2 ${step >= 2 ? 'text-amber-600 dark:text-amber-400 font-semibold' : 'text-slate-400'}`}>
            <span className="w-5 h-5 rounded-full border flex items-center justify-center text-[10px]">2</span>
            <span>{isCloud ? 'Cloud sign-in' : 'Add its key'}</span>
          </div>
          <div className="h-px w-6 bg-slate-300 dark:bg-slate-700" />
          <div className={`flex items-center gap-2 ${step >= 3 ? 'text-purple-600 dark:text-purple-400 font-semibold' : 'text-slate-400'}`}>
            <span className="w-5 h-5 rounded-full border flex items-center justify-center text-[10px]">3</span>
            <span>Choose models</span>
          </div>
          <div className="h-px w-6 bg-slate-300 dark:bg-slate-700" />
          <div className={`flex items-center gap-2 ${step >= 4 ? 'text-emerald-600 dark:text-emerald-400 font-semibold' : 'text-slate-400'}`}>
            <span className="w-5 h-5 rounded-full border flex items-center justify-center text-[10px]">4</span>
            <span>Check prices</span>
          </div>
        </div>

        {/* Error Banner */}
        {error ? <ErrorBanner error={error} className="mx-6 mt-4" /> : null}

        {/* Modal Body */}
        <div className="p-6 flex-1 overflow-y-auto space-y-4">
          {/* STEP 1: REGISTRAR */}
          {step === 1 && (
            <div className="space-y-4">
              <div className="p-4 bg-indigo-50/50 dark:bg-indigo-950/20 border border-indigo-200/60 dark:border-indigo-800/60 rounded-xl space-y-1">
                <p className="text-xs font-semibold text-indigo-900 dark:text-indigo-300 flex items-center gap-2">
                  <Server className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                  Pick a provider
                </p>
                <p className="text-[11px] text-slate-600 dark:text-slate-400">
                  Choose a known AI provider, or add your own by its web address.
                </p>
              </div>

              {cloudProviders.length > 0 && (
                <div className="space-y-2" data-testid="cloud-providers">
                  <label className="text-xs font-semibold text-slate-700 dark:text-slate-300 flex items-center gap-1.5">
                    <Cloud className="w-3.5 h-3.5 text-sky-600" /> Your cloud's AI service (no API key needed)
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    {cloudProviders.map((p) => {
                      const key = cloudVendorKey(p.id);
                      return (
                        <button
                          key={key}
                          type="button"
                          disabled={!p.configured}
                          onClick={() => setVendorId(key)}
                          title={p.configured ? undefined : p.reason}
                          className={`p-3 rounded-xl border text-left flex flex-col gap-1 transition-all disabled:opacity-50 disabled:cursor-not-allowed ${
                            vendorId === key
                              ? 'border-sky-600 bg-sky-50/40 dark:bg-sky-950/30 text-sky-900 dark:text-sky-200 ring-2 ring-sky-500/20'
                              : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/50 text-slate-700 dark:text-slate-300'
                          }`}
                        >
                          <span className="font-semibold text-xs flex items-center gap-1.5">
                            {p.name}
                            {p.native && p.configured && (
                              <span className="text-[9px] px-1.5 py-0.5 rounded bg-sky-100 dark:bg-sky-900/60 text-sky-700 dark:text-sky-300 font-bold uppercase">Recommended</span>
                            )}
                          </span>
                          <span className="text-[10px] text-slate-500 dark:text-slate-400">
                            {p.configured
                              ? `Uses this factory's ${p.cloud === 'aws' ? 'AWS role' : 'Google Cloud service account'}${p.region ? ` · ${p.region}` : ''}`
                              : p.reason}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="space-y-2">
                <label className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                  {cloudProviders.length > 0 ? 'Or connect a provider with an API key' : 'Provider'}
                </label>
                <div className="grid grid-cols-2 gap-2">
                  {Object.entries(templates).map(([key, t]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setVendorId(key)}
                      className={`p-3 rounded-xl border text-left flex flex-col gap-1 transition-all ${
                        vendorId === key
                          ? 'border-indigo-600 bg-indigo-50/40 dark:bg-indigo-950/30 text-indigo-900 dark:text-indigo-200 ring-2 ring-indigo-500/20'
                          : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/50 text-slate-700 dark:text-slate-300'
                      }`}
                    >
                      <span className="font-semibold text-xs">{t.name}</span>
                      <span className="text-[10px] text-slate-500 dark:text-slate-400 truncate">{t.description}</span>
                    </button>
                  ))}
                </div>
              </div>

              {isCustom && (
                <div className="space-y-3 pt-2">
                  <div>
                    <label className="text-xs font-semibold text-slate-700 dark:text-slate-300">Display Name</label>
                    <input
                      type="text"
                      value={customName}
                      onChange={(e) => setCustomName(e.target.value)}
                      placeholder="e.g. DeepSeek Local vLLM"
                      className="mt-1 w-full px-3 py-2 text-xs bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-white"
                    />
                  </div>
                  <div>
                    <label className="text-xs font-semibold text-slate-700 dark:text-slate-300">Provider's web address</label>
                    <input
                      type="text"
                      value={customUpstream}
                      onChange={(e) => setCustomUpstream(e.target.value)}
                      placeholder="https://api.deepseek.com"
                      className="mt-1 w-full px-3 py-2 text-xs bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-white font-mono"
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          {/* STEP 2: KEYMASTER */}
          {step === 2 && (
            <div className="space-y-4">
              <div className="p-4 bg-amber-50/50 dark:bg-amber-950/20 border border-amber-200/60 dark:border-amber-800/60 rounded-xl space-y-1">
                <p className="text-xs font-semibold text-amber-900 dark:text-amber-300 flex items-center gap-2">
                  <KeyRound className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                  Add its key
                </p>
                <p className="text-[11px] text-slate-600 dark:text-slate-400">
                  Provide the API key for <strong className="font-semibold">{currentTemplate?.name || customName || vendorId}</strong>. It will be stored write-only as a gatekeeper-held platform credential (<code className="font-mono text-[10px]">{heldSecret}</code>) and never logged or exposed to agents.
                </p>
              </div>

              <div className="space-y-2">
                <label className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Provider API key or token
                </label>
                <input
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder="sk-..."
                  className="w-full px-3 py-2 text-xs bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-900 dark:text-white font-mono"
                  autoFocus
                />
                <p className="text-[10px] text-slate-500">
                  The factory stores this key straight away and uses it only to list the provider's models and to call them.
                </p>
              </div>
            </div>
          )}

          {/* STEP 3 (cloud): the models the factory's cloud identity can see, and which are usable now */}
          {step === 3 && isCloud && (
            <div className="space-y-4" data-testid="cloud-scan">
              <div className="p-4 bg-sky-50/50 dark:bg-sky-950/20 border border-sky-200/60 dark:border-sky-800/60 rounded-xl space-y-1">
                <p className="text-xs font-semibold text-sky-900 dark:text-sky-300 flex items-center gap-2">
                  <Cloud className="w-4 h-4 text-sky-600 dark:text-sky-400" />
                  {cloudInfo?.name ?? 'Cloud AI service'} · no API key
                </p>
                <p className="text-[11px] text-slate-600 dark:text-slate-400">
                  The factory asked {cloudInfo?.cloud === 'aws' ? 'Bedrock' : 'Vertex AI'} with its own cloud identity
                  {cloudScanInfo?.region ? ` in ${cloudScanInfo.region}` : ''}. Pick the models this factory offers. Models that need access must be turned on in your cloud console first.
                </p>
              </div>

              {isScanning ? (
                <div className="p-8 text-center space-y-2">
                  <RefreshCw className="w-6 h-6 animate-spin mx-auto text-sky-600" />
                  <p className="text-xs font-semibold text-slate-700 dark:text-slate-300">Listing models and checking access...</p>
                </div>
              ) : cloudModels.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-500 border border-dashed rounded-xl">
                  No models found.
                  <button
                    onClick={() => cloudId && void runCloudScan(cloudId)}
                    className="mt-3 block mx-auto px-3 py-1.5 text-xs bg-sky-600 text-white rounded-lg hover:bg-sky-700"
                  >
                    Scan again
                  </button>
                </div>
              ) : (
                <div className="space-y-2 max-h-[340px] overflow-y-auto pr-1">
                  {(() => {
                    const c = accessCounts(cloudModels);
                    return (
                      <div className="flex items-center justify-between text-[11px] text-slate-500 px-1">
                        <span>
                          {c.available} ready to use{c.unknown ? ` · ${c.unknown} to check` : ''}{c.needs_access ? ` · ${c.needs_access} need access` : ''}
                        </span>
                        <span>{selectedRawIds.size} selected</span>
                      </div>
                    );
                  })()}
                  <div className="divide-y divide-slate-100 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
                    {cloudModels.map((m) => {
                      const already = cloudModelAlreadyAdmitted(m, existingModels);
                      const selectable = !already && isCloudModelSelectable(m);
                      const badge = already ? { label: 'Already added', tone: 'blocked' as const } : accessBadge(m.access);
                      const tone =
                        badge.tone === 'ok'
                          ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-300'
                          : badge.tone === 'warn'
                            ? 'bg-amber-100 text-amber-700 dark:bg-amber-900/50 dark:text-amber-300'
                            : 'bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-400';
                      return (
                        <label
                          key={m.id}
                          className={`p-3 flex items-start gap-3 ${selectable ? 'hover:bg-slate-50 dark:hover:bg-slate-800/40 cursor-pointer' : 'opacity-75 cursor-default'}`}
                        >
                          <input
                            type="checkbox"
                            disabled={!selectable}
                            checked={selectedRawIds.has(m.id)}
                            onChange={() => handleToggleModel(m.id)}
                            className="mt-0.5 rounded text-sky-600 focus:ring-sky-500 h-4 w-4"
                          />
                          <div className="flex-1 min-w-0">
                            <p className="text-xs font-semibold text-slate-900 dark:text-white truncate flex items-center gap-2">
                              {m.name}
                              <span className={`text-[9px] px-1.5 py-0.5 rounded font-bold ${tone}`}>{badge.label}</span>
                            </p>
                            <p className="text-[10px] text-slate-500 font-mono truncate">
                              {m.vendor} · {m.id} · {m.region}
                            </p>
                            {m.accessNote && m.access !== 'available' && (
                              <p className="text-[10px] text-slate-600 dark:text-slate-400 mt-1">
                                {m.accessNote}{' '}
                                {m.enableUrl && (
                                  <a href={m.enableUrl} target="_blank" rel="noreferrer" className="text-sky-600 hover:underline inline-flex items-center gap-0.5">
                                    How to turn it on <ExternalLink className="w-3 h-3" />
                                  </a>
                                )}
                              </p>
                            )}
                          </div>
                          {m.suggestedPrice && (
                            <div className="text-right text-[10px] text-slate-600 dark:text-slate-400">
                              <div>${m.suggestedPrice.inputPerMTok.toFixed(2)}/M in</div>
                              <div>${m.suggestedPrice.outputPerMTok.toFixed(2)}/M out</div>
                            </div>
                          )}
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* STEP 3: EXECUTIVE */}
          {step === 3 && !isCloud && (
            <div className="space-y-4">
              <div className="p-4 bg-purple-50/50 dark:bg-purple-950/20 border border-purple-200/60 dark:border-purple-800/60 rounded-xl space-y-1">
                <p className="text-xs font-semibold text-purple-900 dark:text-purple-300 flex items-center gap-2">
                  <Cpu className="w-4 h-4 text-purple-600 dark:text-purple-400" />
                  Choose models
                </p>
                <p className="text-[11px] text-slate-600 dark:text-slate-400">
                  These are the models the provider offers. Pick the ones your agents may use.
                </p>
              </div>

              {isScanning ? (
                <div className="p-8 text-center space-y-2">
                  <RefreshCw className="w-6 h-6 animate-spin mx-auto text-purple-600" />
                  <p className="text-xs font-semibold text-slate-700 dark:text-slate-300">Querying vendor models endpoint...</p>
                  <p className="text-[11px] text-slate-500">Connecting to {isCustom ? customUpstream : currentTemplate?.upstream}</p>
                </div>
              ) : stagedModels.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-500 border border-dashed rounded-xl">
                  No models discovered. Check credentials or refresh the scan.
                  <button
                    onClick={() => void runDiscovery()}
                    className="mt-3 block mx-auto px-3 py-1.5 text-xs bg-purple-600 text-white rounded-lg hover:bg-purple-700"
                  >
                    Retry Discovery Scan
                  </button>
                </div>
              ) : (
                <div className="space-y-2 max-h-[300px] overflow-y-auto pr-1">
                  <div className="flex items-center justify-between text-[11px] text-slate-500 px-1">
                    <span>Discovered {stagedModels.length} models</span>
                    <button
                      type="button"
                      onClick={() => {
                        if (selectedRawIds.size === stagedModels.length) {
                          setSelectedRawIds(new Set());
                        } else {
                          setSelectedRawIds(new Set(stagedModels.map((m) => m.rawId)));
                        }
                      }}
                      className="text-purple-600 dark:text-purple-400 hover:underline"
                    >
                      {selectedRawIds.size === stagedModels.length ? 'Deselect All' : 'Select All'}
                    </button>
                  </div>

                  <div className="divide-y divide-slate-100 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
                    {stagedModels.map((model) => (
                      <label
                        key={model.rawId}
                        className="p-3 flex items-center gap-3 hover:bg-slate-50 dark:hover:bg-slate-800/40 cursor-pointer"
                      >
                        <input
                          type="checkbox"
                          checked={selectedRawIds.has(model.rawId)}
                          onChange={() => handleToggleModel(model.rawId)}
                          className="rounded text-purple-600 focus:ring-purple-500 h-4 w-4"
                        />
                        <div className="flex-1 min-w-0">
                          <p className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                            {model.suggestedFriendlyName}
                          </p>
                          <p className="text-[10px] text-slate-500 font-mono truncate">{model.rawId}</p>
                        </div>
                        {model.suggestedPrice && (
                          <div className="text-right text-[10px] text-slate-600 dark:text-slate-400">
                            <div>${model.suggestedPrice.inputPerMTok.toFixed(2)}/M in</div>
                            <div>${model.suggestedPrice.outputPerMTok.toFixed(2)}/M out</div>
                          </div>
                        )}
                      </label>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* STEP 4: ACCOUNTANT */}
          {step === 4 && (
            <div className="space-y-4">
              <div className="p-4 bg-emerald-50/50 dark:bg-emerald-950/20 border border-emerald-200/60 dark:border-emerald-800/60 rounded-xl space-y-1">
                <p className="text-xs font-semibold text-emerald-900 dark:text-emerald-300 flex items-center gap-2">
                  <DollarSign className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                  Check prices
                </p>
                <p className="text-[11px] text-slate-600 dark:text-slate-400">
                  Check the price per million tokens for each model you picked. {TOKENS_EXPLAINED} The factory uses these prices to track what agents spend.
                </p>
              </div>

              <div className="space-y-3 max-h-[300px] overflow-y-auto pr-1">
                {Array.from(selectedRawIds).map((rawId) => {
                  const staged = stagedModels.find((m) => m.rawId === rawId) ?? (() => {
                    const c = cloudModels.find((m) => m.id === rawId);
                    return c ? { suggestedFriendlyName: c.suggestedFriendlyName } : undefined;
                  })();
                  const price = admittingPrices[rawId] ?? { input: 1.0, output: 5.0 };
                  return (
                    <div
                      key={rawId}
                      className="p-3 border border-slate-200 dark:border-slate-800 rounded-xl bg-white dark:bg-slate-950 flex items-center justify-between gap-4"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                          {staged?.suggestedFriendlyName || rawId}
                        </p>
                        <p className="text-[10px] text-slate-500 font-mono truncate">{rawId}</p>
                      </div>
                      <div className="flex items-center gap-2">
                        <div>
                          <label className="text-[9px] uppercase font-bold text-slate-400 block">Input $/M</label>
                          <input
                            type="number"
                            step="0.01"
                            value={price.input}
                            onChange={(e) =>
                              setAdmittingPrices({
                                ...admittingPrices,
                                [rawId]: { ...price, input: parseFloat(e.target.value) || 0 },
                              })
                            }
                            className="w-20 px-2 py-1 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded text-right font-mono"
                          />
                        </div>
                        <div>
                          <label className="text-[9px] uppercase font-bold text-slate-400 block">Output $/M</label>
                          <input
                            type="number"
                            step="0.01"
                            value={price.output}
                            onChange={(e) =>
                              setAdmittingPrices({
                                ...admittingPrices,
                                [rawId]: { ...price, output: parseFloat(e.target.value) || 0 },
                              })
                            }
                            className="w-20 px-2 py-1 text-xs bg-slate-50 dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded text-right font-mono"
                          />
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Modal Footer Controls */}
        <div className="p-4 bg-slate-50 dark:bg-slate-950 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between">
          {step > 1 ? (
            <button
              type="button"
              onClick={() => setStep((isCloud && step === 3 ? 1 : step - 1) as any)}
              disabled={isSubmitting}
              className="px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800 rounded-lg flex items-center gap-1.5 transition-colors"
            >
              <ArrowLeft className="w-3.5 h-3.5" /> Back
            </button>
          ) : (
            <div />
          )}

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white"
            >
              Cancel
            </button>

            {step === 1 && (
              <button
                type="button"
                onClick={handleStep1Next}
                className="px-4 py-2 text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg flex items-center gap-1.5 shadow-sm"
              >
                {isCloud ? 'Find models (no key needed)' : 'Next: add its key'} <ArrowRight className="w-3.5 h-3.5" />
              </button>
            )}

            {step === 2 && (
              <button
                type="button"
                onClick={handleStep2Next}
                className="px-4 py-2 text-xs font-semibold bg-amber-600 hover:bg-amber-700 text-white rounded-lg flex items-center gap-1.5 shadow-sm"
              >
                Save and find models <ArrowRight className="w-3.5 h-3.5" />
              </button>
            )}

            {step === 3 && (
              <button
                type="button"
                onClick={handleStep3Next}
                disabled={isScanning || selectedRawIds.size === 0}
                className="px-4 py-2 text-xs font-semibold bg-purple-600 hover:bg-purple-700 disabled:opacity-50 text-white rounded-lg flex items-center gap-1.5 shadow-sm"
              >
                Next: check prices <ArrowRight className="w-3.5 h-3.5" />
              </button>
            )}

            {step === 4 && (
              <button
                type="button"
                onClick={handleAdmitAll}
                disabled={isSubmitting}
                className="px-5 py-2 text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white rounded-lg flex items-center gap-1.5 shadow-sm"
              >
                {isSubmitting ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" /> Adding models...
                  </>
                ) : (
                  <>
                    <CheckCircle className="w-3.5 h-3.5" /> Add {selectedRawIds.size} models
                  </>
                )}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
