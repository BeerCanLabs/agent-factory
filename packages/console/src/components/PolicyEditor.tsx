import React, { useEffect, useId, useMemo, useState } from 'react';
import { ArrowRight, CheckCircle, Shield, Sparkles, UploadCloud } from 'lucide-react';
import type { AgentPolicy, AgentRecord, OfferedModel, AgentModelsState, SystemSummary } from '../api/types.js';
import { factoryApi } from '../api/client.js';
import { isPersonalByomModel, isSubscriptionModel, modelSourceLabel } from './models-model.js';
import { failed } from './friendly-error.js';
import { ErrorBanner } from './ErrorBanner.js';
import { ActionGrantsPanel } from './ActionGrantsPanel.js';
import { agentState } from '../copy/plain-state.js';
import { awaitsDeploy, connectionRows, deployProblem, deployStillInProgress, MODELS_LABEL, MODELS_ROUTE, noModelConnectionText, policyForSave } from './rules-model.js';
import { budgetLine } from './spend-model.js';

interface PolicyEditorProps {
  agent: AgentRecord;
  canEdit: boolean;
  onOpenModels?: () => void;
  /** GAP-437: whether this person may deploy the agent (the Deploy button on this tab). */
  canDeploy?: boolean;
  /** Called after a deploy starts, so the agent's state is read again. */
  onRefresh?: () => void;
  /** GAP-443: opens the one budget editor; absent when this person may not set budgets. */
  onSetBudget?: () => void;
  /**
   * GAP-450 (d4): the agent page's latest action. When another part of the page acts (a budget, owners, retire), this
   * tab's own message is no longer the latest and goes, so only one action's message shows at a time.
   */
  lastAction?: { by: string; n: number };
  /** Called as this tab saves or deploys, so the page clears the other parts' messages. */
  onAction?: () => void;
  /** GAP-458 (d5): called when this tab's Deploy has started, so the page shows the deploy's result here. */
  onDeployStarted?: () => void;
  /**
   * GAP-458 (d5): the page's one message once a deploy pressed here has finished ("Ada is deployed and ready."). It shows
   * beside this tab's buttons, where the person pressed Deploy, instead of at the top of the page.
   */
  deployedNotice?: string | null;
  onDismissDeployed?: () => void;
}

/**
 * The company's policy for one agent (E7, L4): the Rules tab.
 * GAP-437 (d17 d2): it lists the factory's connections (routes) with an Allow switch each, the budget (GAP-443: shown
 * here and set with the one budget editor, never saved by this tab), and a
 * Deploy button that names the connection to allow when none is. A repository agent's hosts and routes can be granted
 * only from its declarations (E8).
 * Models and budget are managed in the Models tab (GAP-062, TSK-169).
 * When saving Routes & Hosts, existing budgetUsd, models, currentModel, primaryModel, and secondaryModel
 * are strictly preserved.
 */
export const PolicyEditor: React.FC<PolicyEditorProps> = ({ agent, canEdit, onOpenModels, canDeploy = false, onRefresh, onSetBudget, lastAction, onAction, onDeployStarted, deployedNotice, onDismissDeployed }) => {
  const idBase = useId();
  const [policy, setPolicy] = useState<AgentPolicy | null>(null);
  const [modelsState, setModelsState] = useState<AgentModelsState | null>(null);
  const [catalog, setCatalog] = useState<OfferedModel[]>([]);
  const [routes, setRoutes] = useState<string[]>([]);
  const [hosts, setHosts] = useState<string[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [systems, setSystems] = useState<SystemSummary[]>([]);
  const [deployNote, setDeployNote] = useState<string | null>(null);
  const [deployed, setDeployed] = useState<string | null>(null);
  const [deploying, setDeploying] = useState(false);
  /** GAP-450: the warning shown after a save that left the AI model connection off. */
  const [savedWithoutModels, setSavedWithoutModels] = useState(false);

  const clearMessages = () => {
    setSaved(null);
    setDeployNote(null);
    setDeployed(null);
    setSavedWithoutModels(false);
  };
  // GAP-450 (d4): another part of the page acted, so this tab's message is no longer the latest.
  useEffect(() => {
    if (lastAction && lastAction.by !== 'rules') clearMessages();
  }, [lastAction?.n]);
  // GAP-450 (d4): "being deployed" goes once the state has moved on (Asleep, Working or Needs attention).
  useEffect(() => {
    if (deployed && !deployStillInProgress(agent)) setDeployed(null);
  }, [agent.state, deployed]);

  const declaredHosts = agent.egress?.hosts ?? [];
  const isBuiltin = Boolean(agent.isBuiltin || agent.category === 'builtin' || agent.budgetExempt);

  useEffect(() => {
    setError(null);
    setSaved(null);
    setDeployNote(null);
    setDeployed(null);
    Promise.allSettled([
      factoryApi.getPolicy(agent.id),
      factoryApi.getAgentModels(agent.id),
      factoryApi.modelCatalog(),
      factoryApi.listSystems(),
    ]).then(([pRes, mRes, cRes, sRes]) => {
      if (sRes.status === 'fulfilled') setSystems(sRes.value ?? []);
      if (pRes.status === 'fulfilled') {
        const p = pRes.value;
        setPolicy(p);
        setRoutes(p.routes ?? []);
        setHosts(p.hosts ?? []);
      } else {
        setError(failed('load the policy', pRes.reason));
      }
      if (mRes.status === 'fulfilled') {
        setModelsState(mRes.value);
      }
      if (cRes.status === 'fulfilled') {
        setCatalog(cRes.value.models ?? []);
      }
    });
  }, [agent.id]);

  const routeRows = useMemo(() => connectionRows(agent, systems, policy?.routes ?? []), [agent, systems, policy]);
  const hostRows = useMemo(
    () => [...new Set([...declaredHosts, ...(policy?.hosts ?? [])])],
    [declaredHosts, policy],
  );

  const toggle = (list: string[], set: (v: string[]) => void, item: string) =>
    set(list.includes(item) ? list.filter((x) => x !== item) : [...list, item]);

  const dirty =
    policy !== null &&
    (JSON.stringify([...routes].sort()) !== JSON.stringify([...(policy.routes ?? [])].sort()) ||
      JSON.stringify([...hosts].sort()) !== JSON.stringify([...(policy.hosts ?? [])].sort()));

  /** Saves the rules and answers the stored policy, or null when the save failed. */
  const save = async (): Promise<AgentPolicy | null> => {
    if (!policy) return null;
    onAction?.();
    clearMessages();
    setSaving(true);
    setError(null);
    try {
      // Every field but the connections (models, the budget, env) stays as stored. GAP-443: read again first, so a budget
      // the budget editor saved since this tab opened is kept, never put back to what it was.
      const updated = await factoryApi.changePolicy(agent.id, (current) => policyForSave(current, routes, hosts, null));
      setPolicy(updated);
      setRoutes(updated.routes ?? []);
      setHosts(updated.hosts ?? []);
      setSaved(new Date().toLocaleTimeString());
      setSavedWithoutModels(!(updated.routes ?? []).includes(MODELS_ROUTE));
      // The budget shows in the agent's header, which reads the agent record again.
      onRefresh?.();
      return updated;
    } catch (e) {
      setError(failed(`save ${agent.name}'s rules`, e));
      return null;
    } finally {
      setSaving(false);
    }
  };

  const deploy = async () => {
    onAction?.();
    clearMessages();
    const current = dirty ? await save() : policy;
    if (!current) return;
    const problem = deployProblem(agent.name, current.routes ?? []);
    if (problem) {
      setDeployNote(problem);
      return;
    }
    setDeploying(true);
    setError(null);
    try {
      await factoryApi.deployAgent(agent.id);
      onDeployStarted?.();
      // GAP-439: the ready state is named with the one agent-state vocabulary. GAP-450: the deploy's message replaces
      // the save's.
      setSaved(null);
      setSavedWithoutModels(false);
      setDeployed(`${agent.name} is being deployed. It is ready when its state shows ${agentState({ state: 'SLEEPING' })}.`);
      onRefresh?.();
    } catch (e) {
      setError(failed(`deploy ${agent.name}`, e));
    } finally {
      setDeploying(false);
    }
  };

  // GAP-450 (d3): the name and the word Allow are real labels for the box (htmlFor), so clicking either ticks it.
  const row = (key: string, label: string, checked: boolean, onChange: () => void, note?: React.ReactNode, disabled = false) => {
    const inputId = `${idBase}-allow-${key.replace(/[^A-Za-z0-9_-]/g, '-')}`;
    return (
    <div key={key} data-connection={key} className="flex items-center justify-between py-1.5 border-b border-slate-100 dark:border-slate-800/80 text-xs">
      <label htmlFor={inputId} className="text-slate-800 dark:text-slate-200">{label}</label>
      <span className="flex items-center space-x-2">
        {note}
        <label htmlFor={inputId} data-allow-label={key} className="text-slate-500 dark:text-slate-400 cursor-pointer">Allow</label>
        <input
          id={inputId}
          type="checkbox"
          role="switch"
          aria-label={`Allow ${label}`}
          checked={checked}
          onChange={onChange}
          disabled={!canEdit || disabled}
          className="rounded text-emerald-600 focus:ring-emerald-500"
        />
      </span>
    </div>
    );
  };

  const tag = (text: string, tone: 'ok' | 'warn' | 'muted') => (
    <span
      className={`text-[10px] font-semibold px-1.5 py-0.5 rounded ${
        tone === 'ok'
          ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'
          : tone === 'warn'
          ? 'bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300'
          : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
      }`}
    >
      {text}
    </span>
  );

  const card = 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-3 shadow-sm';
  const heading = 'text-sm font-bold text-slate-900 dark:text-white';
  const hint = 'text-xs text-slate-500 dark:text-slate-400';

  if (!policy && !error) return <div className={hint}>Loading rules…</div>;

  const catalogMap = new Map<string, OfferedModel>();
  for (const m of catalog) catalogMap.set(m.name, m);
  for (const m of modelsState?.models ?? []) {
    if (!catalogMap.has(m.name)) catalogMap.set(m.name, m);
  }
  const grantedModels = modelsState?.approvedModels ?? policy?.models ?? [];
  const usesDefault = Boolean(modelsState?.usesDefault ?? (policy && !policy.models));

  return (
    <div className="space-y-4">
      <div className="flex items-start space-x-2 text-xs text-slate-600 dark:text-slate-300">
        <Shield className="w-4 h-4 text-emerald-500 shrink-0" />
        <p>
          What {agent.name} is allowed to use, and how much it may spend each day. It can reach only the connections allowed
          here.
          {!canEdit && ' Only an admin can change these rules.'}
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {/* Routes & Hosts Column */}
        <div className={card}>
          <h4 className={heading}>Connections {agent.name} may use</h4>
          {/* GAP-448: the AI model connection first, said to be how the agent thinks, then the connected services. */}
          {routeRows.filter((r) => r.kind === 'model').map((r) =>
            row(
              r.id,
              r.label,
              routes.includes(r.id),
              () => toggle(routes, setRoutes, r.id),
              <span className="text-[10px] text-slate-500 dark:text-slate-400" data-connection-about={r.id}>How {agent.name} thinks and replies. Needed.</span>,
            ),
          )}
          {/* GAP-450 (d3): with the AI model connection off, say what that means before anyone saves or deploys. */}
          {policy && !isBuiltin && !routes.includes(MODELS_ROUTE) && (
            <p data-no-model-connection className="text-xs text-amber-700 dark:text-amber-400">
              {noModelConnectionText(agent.name)}
            </p>
          )}
          {routeRows.some((r) => r.kind === 'service') && (
            <p className={`${hint} pt-2`} data-services-intro>
              Connected services: other systems {agent.name} may reach directly, such as an account at OpenAI or GitHub. {agent.name}'s AI model does not need these.
            </p>
          )}
          {routeRows.filter((r) => r.kind === 'service').map((r) =>
            row(
              r.id,
              r.label,
              routes.includes(r.id),
              () => toggle(routes, setRoutes, r.id),
              r.locked ? tag(r.locked, 'warn') : undefined,
              Boolean(r.locked) && !routes.includes(r.id),
            ),
          )}

          {policy && !isBuiltin && (
            <ActionGrantsPanel agentId={agent.id} agentName={agent.name} canEdit={canEdit} labels={new Map(routeRows.map((r) => [r.id, r.label]))} rulesVersion={policy} />
          )}

          {policy?.workspace && (
            <div className="pt-3 space-y-1" data-workspace-repositories>
              <h4 className={heading}>Code repositories</h4>
              <p className={hint}>
                {policy.workspace.repositories.length
                  ? `${agent.name} may copy these, push branches to them and open pull requests: ${policy.workspace.repositories.join(', ')}.`
                  : `${agent.name} reaches no repository until a product is added. Then it reaches only that product's repositories, and only on jobs for that product's team.`}
              </p>
            </div>
          )}

          {hostRows.length > 0 && <h4 className={`${heading} pt-3`}>Web addresses</h4>}
          {hostRows.map((h) =>
            row(
              `host:${h}`,
              h,
              hosts.includes(h),
              () => toggle(hosts, setHosts, h),
              declaredHosts.includes(h) ? undefined : tag(`${agent.name} doesn't ask for this one`, 'warn'),
              !declaredHosts.includes(h) && !hosts.includes(h),
            ),
          )}

          {!isBuiltin && (
            <div className="pt-3 space-y-1" data-rules-budget={agent.id}>
              <div className={heading}>Budget</div>
              <div className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
                <span>{budgetLine(agent).budget}</span>
                {onSetBudget && (
                  <button type="button" onClick={onSetBudget} className="text-xs font-semibold text-emerald-600 dark:text-emerald-400 hover:underline">
                    {budgetLine(agent).budget.startsWith('Budget ') ? 'Change' : 'Set budget'}
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Granted Models Column (Read-Only Summary) */}
        <div className={card}>
          <div className="flex items-center justify-between pb-1 border-b border-slate-100 dark:border-slate-800">
            <h4 className={heading}>AI models</h4>
            {onOpenModels && (
              <button
                type="button"
                onClick={onOpenModels}
                className="text-xs font-semibold text-emerald-600 dark:text-emerald-400 hover:underline flex items-center space-x-1"
              >
                <span>Manage in Models</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <p className={hint}>
            Which AI models {agent.name} may use, and which one it tries next when one fails, are set in the Models tab.
          </p>

          {usesDefault ? (
            <div className="p-3 bg-slate-50 dark:bg-slate-950 rounded-lg border border-slate-200 dark:border-slate-800 text-xs space-y-1">
              <div className="font-semibold text-slate-800 dark:text-slate-200">Factory default model</div>
              <p className="text-slate-500 dark:text-slate-400">
                No models are chosen for {agent.name}, so it uses the factory's default model:{' '}
                <span className="font-mono font-bold text-emerald-600 dark:text-emerald-400">
                  {modelsState?.defaultModel ?? 'none configured'}
                </span>
                .
              </p>
            </div>
          ) : grantedModels.length === 0 ? (
            <div className="p-3 bg-amber-50 dark:bg-amber-950/20 rounded-lg border border-amber-200 dark:border-amber-800/40 text-xs text-amber-700 dark:text-amber-400">
              No models granted. Every model call will be refused.
            </div>
          ) : (
            <div className="space-y-1.5">
              {grantedModels.map((m) => {
                const cat = catalogMap.get(m);
                const isCurrent = m === modelsState?.currentModel;
                const isPrimary = m === modelsState?.primaryModel;
                const isSecondary = m === modelsState?.secondaryModel;

                return (
                  <div
                    key={m}
                    className="flex items-center justify-between py-1.5 px-2 rounded bg-slate-50 dark:bg-slate-950 border border-slate-100 dark:border-slate-800/80 text-xs"
                  >
                    <span className="flex items-center space-x-2 min-w-0">
                      <CheckCircle className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                      <span className="min-w-0">
                        <span className="font-mono text-slate-800 dark:text-slate-200">{m}</span>
                        {cat && (
                          <span className="block text-[10px] text-slate-500 dark:text-slate-400 truncate">
                            {modelSourceLabel(cat)}
                          </span>
                        )}
                      </span>
                    </span>
                    <div className="flex items-center space-x-1.5 shrink-0">
                      {cat && isSubscriptionModel(cat) && (
                        <span className="inline-flex items-center gap-0.5 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300">
                          <Sparkles className="w-2.5 h-2.5" />
                          {isPersonalByomModel(cat) ? 'Own plan $0' : 'Subscription'}
                        </span>
                      )}
                      {isCurrent && tag('Current', 'ok')}
                      {isPrimary && tag('Primary', 'muted')}
                      {isSecondary && tag('Secondary', 'muted')}
                      {cat?.price && (
                        <span className="text-[10px] font-mono text-slate-400">
                          ${cat.price.inputPerMTok}/${cat.price.outputPerMTok}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {error ? <ErrorBanner error={error} /> : null}
      {saved && !error && (
        <div data-rules-saved className="flex items-center space-x-2 text-xs text-emerald-600 dark:text-emerald-400">
          <CheckCircle className="w-4 h-4" />
          <span>Saved at {saved}. The change is in the activity log.</span>
        </div>
      )}
      {saved && !error && savedWithoutModels && !isBuiltin && (
        <p role="alert" data-saved-without-models className="text-xs font-semibold text-amber-700 dark:text-amber-400">
          Saved, but the {MODELS_LABEL} is not allowed. {noModelConnectionText(agent.name)}
        </p>
      )}
      {deployNote && (
        <p role="alert" data-deploy-note className="text-xs text-amber-700 dark:text-amber-400">
          {deployNote}
        </p>
      )}
      {/* GAP-458 (d5): the deploy's progress and its result show here, beside the buttons the person pressed. */}
      <div className="flex flex-wrap items-center gap-2" data-rules-actions>
        {canEdit && (
          <button
            onClick={() => void save()}
            disabled={saving || deploying || !policy}
            className="px-4 py-2 rounded-lg text-xs font-semibold bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50"
          >
            {saving ? 'Saving…' : 'Save rules'}
          </button>
        )}
        {canDeploy && awaitsDeploy(agent) && (
          <button
            data-rules-deploy
            onClick={() => void deploy()}
            disabled={saving || deploying || !policy}
            className="px-4 py-2 rounded-lg text-xs font-semibold bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-50 flex items-center space-x-1.5"
          >
            <UploadCloud className="w-3.5 h-3.5" />
            <span>{deploying ? 'Deploying…' : `Deploy ${agent.name}`}</span>
          </button>
        )}
        {deployed && !error && (
          <p role="status" data-deploy-started className="text-xs text-emerald-600 dark:text-emerald-400">
            {deployed}
          </p>
        )}
        {deployedNotice && (
          <div role="status" data-deployed className="flex items-center gap-2 rounded-lg border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/30 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200">
            <CheckCircle className="w-4 h-4" />
            <span>{deployedNotice}</span>
            {onDismissDeployed && (
              <button type="button" onClick={onDismissDeployed} aria-label="Dismiss" className="ml-1">
                ✕
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
