import { failed, friendlyText } from '../components/friendly-error.js';
import { ErrorBanner } from '../components/ErrorBanner.js';
import React, { useState, useEffect, useCallback } from 'react';
import {
  Server,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Plus,
  RefreshCw,
  ChevronDown,
  ChevronRight,
  ShieldCheck,
  ShieldAlert,
  ExternalLink,
  Lock,
  Globe,
} from 'lucide-react';
import { factoryApi } from '../api/client.js';
import type { AgentRecord, ConnectorPackageView, SystemSummary, SystemDefinition, SystemStatus } from '../api/types.js';
import { useAuth } from '../auth/CloudflareAuth.js';
import { Dialog } from '../components/Dialog.js';
import type { SystemTemplateView } from '../api/types.js';
import {
  ADD_FROM_TEMPLATE_LABEL,
  CREDENTIAL_NOT_SHOWN_TEXT,
  SYSTEMS_EMPTY_TEXT,
  emptyText,
  addErrorText,
  afterSave,
  canSaveAdd,
  emptyAddForm,
  offeredTemplates,
  toAddRequest,
  type AddFromTemplateForm,
} from './systems-model.js';
import {
  CONNECTORS_HEADING,
  CONNECTORS_INTRO,
  CONNECTOR_ADD_LABEL,
  CONNECTOR_ADDED_LABEL,
  CONNECTOR_AVAILABLE_LABEL,
  CONNECTOR_GRANT_LABEL,
  addConnectorBody,
  connectorAdded,
  grantRoutesFor,
  grantableAgents,
  policyWithGrantedRoutes,
} from './connectors-model.js';
import { screenTitle } from '../copy/screen-names.js';
import { Disclosure } from '../components/Disclosure.js';

const STATUS_BADGE: Record<SystemStatus, { label: string; className: string; icon: React.ReactNode }> = {
  approved: {
    label: 'Approved',
    className: 'bg-emerald-50 text-emerald-800 border-emerald-300 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800',
    icon: <CheckCircle2 className="w-3 h-3" />,
  },
  proposed: {
    label: 'Proposed',
    className: 'bg-amber-50 text-amber-800 border-amber-300 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800',
    icon: <AlertTriangle className="w-3 h-3" />,
  },
  rejected: {
    label: 'Rejected',
    className: 'bg-rose-50 text-rose-800 border-rose-300 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-800',
    icon: <XCircle className="w-3 h-3" />,
  },
};

/** E4-S5: pick a template, enter its one credential. The credential field is write-only and cleared after save. */
export const NO_TEMPLATES_TEXT = 'No templates are available right now. Close this dialog and try again, or check the console connection.';

/** Templates are admin-only on the server; other viewers must not call it (a 403 marks grants stale). */
export async function loadTemplatesFor(
  isAdmin: boolean,
  list: () => Promise<SystemTemplateView[]>,
): Promise<SystemTemplateView[]> {
  if (!isAdmin) return [];
  return list().catch(() => []);
}

/** Send the add request; on success clear the credential, on failure return redacted error text. */
export async function submitAdd(
  form: AddFromTemplateForm,
  onSave: (req: ReturnType<typeof toAddRequest>) => Promise<void>,
): Promise<{ ok: true; form: AddFromTemplateForm } | { ok: false; error: string }> {
  const req = toAddRequest(form);
  try {
    await onSave(req);
    return { ok: true, form: afterSave(form) };
  } catch (err: any) {
    return { ok: false, error: addErrorText(friendlyText(failed('add the system', err)), form.value.trim()) };
  }
}

export const AddFromTemplateDialog: React.FC<{
  templates: SystemTemplateView[];
  onSave: (req: ReturnType<typeof toAddRequest>) => Promise<void>;
  onClose: () => void;
}> = ({ templates, onSave, onClose }) => {
  const offered = offeredTemplates(templates);
  const [form, setForm] = useState<AddFromTemplateForm>(emptyAddForm(offered[0]?.id ?? ''));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const chosen = offered.find((t) => t.id === form.template);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSaveAdd(form, busy)) return;
    setBusy(true);
    setError(null);
    const out = await submitAdd(form, onSave);
    setForm((f) => (out.ok ? out.form : { ...f, value: '' }));
    if (out.ok) onClose();
    else setError(out.error);
    setBusy(false);
  };
  return (
    <Dialog
      title={ADD_FROM_TEMPLATE_LABEL}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" onClick={onClose} disabled={busy} className="px-4 py-2 text-sm border border-slate-300 dark:border-slate-700 rounded-lg">Cancel</button>
          <button type="submit" form="add-from-template-form" disabled={!canSaveAdd(form, busy)} className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-sm font-medium disabled:opacity-50">
            {busy ? 'Saving...' : 'Save'}
          </button>
        </>
      }
    >
      <form id="add-from-template-form" onSubmit={save} className="space-y-4">
        <ErrorBanner error={error} />
        {offered.length === 0 && <div role="status" className="text-xs text-amber-700 dark:text-amber-300">{NO_TEMPLATES_TEXT}</div>}
        <div>
          <label htmlFor="template-pick" className="block text-xs font-medium mb-1">Template</label>
          <select id="template-pick" value={form.template} onChange={(e) => setForm(emptyAddForm(e.target.value))} className="w-full px-3 py-1.5 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-sm">
            {offered.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
          {chosen?.description && <p className="text-xs text-slate-500 mt-1">{chosen.description}</p>}
        </div>
        <div>
          <label htmlFor="template-credential" className="block text-xs font-medium mb-1">Credential</label>
          <input
            id="template-credential"
            type="password"
            autoComplete="off"
            value={form.value}
            onChange={(e) => setForm((f) => ({ ...f, value: e.target.value }))}
            className="w-full px-3 py-1.5 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-sm font-mono"
          />
          <p className="text-xs text-slate-500 mt-1">{CREDENTIAL_NOT_SHOWN_TEXT}</p>
        </div>
      </form>
    </Dialog>
  );
};

export const GrantConnectorDialog: React.FC<{
  pkg: ConnectorPackageView;
  routes: string[];
  agents: AgentRecord[];
  onGrant: (agentId: string) => Promise<void>;
  onClose: () => void;
}> = ({ pkg, routes, agents, onGrant, onClose }) => {
  const [agentId, setAgentId] = useState(agents[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!agentId || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onGrant(agentId);
      onClose();
    } catch (err: any) {
      setError(failed('give the agent this connection', err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={`${CONNECTOR_GRANT_LABEL}: ${pkg.name}`}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" onClick={onClose} disabled={busy} className="px-4 py-2 text-sm border border-slate-300 dark:border-slate-700 rounded-lg">Cancel</button>
          <button type="submit" form="grant-connector-form" disabled={!agentId || busy || routes.length === 0} className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-sm font-medium disabled:opacity-50">
            {busy ? 'Granting...' : 'Grant routes'}
          </button>
        </>
      }
    >
      <form id="grant-connector-form" onSubmit={save} className="space-y-4">
        <ErrorBanner error={error} />
        <p className="text-xs text-slate-600 dark:text-slate-300">
          This grants {pkg.name} routes on the chosen agent. It does not store an API key or OAuth client. Those stay on Credentials after you add them yourself.
        </p>
        <div>
          <div className="text-xs font-medium mb-1">Routes</div>
          <div className="font-mono text-xs text-slate-700 dark:text-slate-200">{routes.join(', ') || 'None'}</div>
        </div>
        <div>
          <label htmlFor="grant-connector-agent" className="block text-xs font-medium mb-1">Agent</label>
          <select id="grant-connector-agent" value={agentId} onChange={(e) => setAgentId(e.target.value)} className="w-full px-3 py-1.5 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-sm">
            {agents.length === 0 && <option value="">No owner-built agent yet</option>}
            {agents.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.id})</option>)}
          </select>
        </div>
      </form>
    </Dialog>
  );
};

/** Optional packages from GET /api/v1/connectors. A fresh install lists them as available, not added. */
export const ConnectorPackagesPanel: React.FC<{
  connectors: ConnectorPackageView[];
  systems: SystemSummary[];
  isAdmin: boolean;
  busyId?: string | null;
  onAdd: (id: string) => void;
  onGrant: (pkg: ConnectorPackageView) => void;
}> = ({ connectors, systems, isAdmin, busyId, onAdd, onGrant }) => (
  <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden shadow-sm">
    <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800">
      <h2 className="text-sm font-bold text-slate-900 dark:text-white">{CONNECTORS_HEADING}</h2>
      <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">{CONNECTORS_INTRO}</p>
    </div>
    {connectors.length === 0 ? (
      <div className="px-4 py-6 text-sm text-slate-500">No optional connector packages are available.</div>
    ) : (
      <ul className="divide-y divide-slate-200 dark:divide-slate-800">
        {connectors.map((pkg) => {
          const added = connectorAdded(pkg, systems);
          return (
            <li key={pkg.id} className="px-4 py-3 flex flex-col md:flex-row md:items-center gap-3" data-connector={pkg.id}>
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-slate-900 dark:text-slate-100">{pkg.name}</span>
                  <span className="text-[11px] font-mono text-slate-500">{pkg.id}</span>
                  <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded ${added ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300' : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'}`}>
                    {added ? CONNECTOR_ADDED_LABEL : CONNECTOR_AVAILABLE_LABEL}
                  </span>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">{pkg.description}</p>
                {added && pkg.setup.length > 0 && (
                  <p className="text-[11px] text-slate-500 mt-1">{pkg.setup[pkg.setup.length - 1]}</p>
                )}
              </div>
              {isAdmin && (
                <div className="flex items-center gap-2 shrink-0">
                  {!added && (
                    <button
                      type="button"
                      onClick={() => onAdd(pkg.id)}
                      disabled={busyId === pkg.id}
                      className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-medium disabled:opacity-50"
                    >
                      {busyId === pkg.id ? 'Adding...' : CONNECTOR_ADD_LABEL}
                    </button>
                  )}
                  {added && (
                    <button
                      type="button"
                      onClick={() => onGrant(pkg)}
                      className="px-3 py-1.5 border border-indigo-600 text-indigo-700 dark:text-indigo-300 rounded-lg text-xs font-medium"
                    >
                      {CONNECTOR_GRANT_LABEL}
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    )}
  </div>
);

/** The Systems body for a list: the empty state offers Add from template. */
export const SystemsEmptyState: React.FC<{ onAdd: () => void }> = ({ onAdd }) => (
  <div className="py-8 text-center text-slate-500">
    <p>{SYSTEMS_EMPTY_TEXT}</p>
    <button onClick={onAdd} className="mt-3 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-medium rounded-lg text-sm">{ADD_FROM_TEMPLATE_LABEL}</button>
  </div>
);

export const SystemsView: React.FC = () => {
  const { hasRole } = useAuth();
  const isAdmin = hasRole('admin');

  const [systems, setSystems] = useState<SystemSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [isProposeOpen, setIsProposeOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  // TSK-522 (d6): approve and reject failures show on the page, never in a browser alert.
  const [pageError, setPageError] = useState<unknown>(null);
  const [templates, setTemplates] = useState<SystemTemplateView[]>([]);
  const [isAddOpen, setIsAddOpen] = useState(false);
  const [connectors, setConnectors] = useState<ConnectorPackageView[]>([]);
  const [agents, setAgents] = useState<AgentRecord[]>([]);
  const [connectorBusy, setConnectorBusy] = useState<string | null>(null);
  const [grantPkg, setGrantPkg] = useState<ConnectorPackageView | null>(null);
  const [connectorError, setConnectorError] = useState<unknown>(null);

  // Proposal form state
  const [formId, setFormId] = useState('');
  const [formName, setFormName] = useState('');
  const [formDesc, setFormDesc] = useState('');
  const [formKind, setFormKind] = useState<'http' | 'mcp'>('http');
  const [formUpstream, setFormUpstream] = useState('');
  const [credKind, setCredKind] = useState<'none' | 'static' | 'connection'>('none');
  const [secretName, setSecretName] = useState('');
  const [secretHeader, setSecretHeader] = useState('authorization');
  const [secretFormat, setSecretFormat] = useState('Bearer {}');
  const [secretFallback, setSecretFallback] = useState(true);
  const [secretBasic, setSecretBasic] = useState(false);
  const [connectionName, setConnectionName] = useState('');
  const [connectionScopes, setConnectionScopes] = useState('');
  const [holdPost, setHoldPost] = useState(false);
  const [holdPreview, setHoldPreview] = useState('');
  const [stripLinks, setStripLinks] = useState(false);
  const [maxContent, setMaxContent] = useState('');

  // OAuth Provider configuration state (TSK-067)
  const [oauthEnabled, setOauthEnabled] = useState(false);
  const [oauthKind, setOauthKind] = useState<'oauth-user' | 'jwt-bearer'>('oauth-user');
  const [oauthAuthUrl, setOauthAuthUrl] = useState('');
  const [oauthTokenUrl, setOauthTokenUrl] = useState('');
  const [oauthClientSecret, setOauthClientSecret] = useState('');
  const [oauthKeySecret, setOauthKeySecret] = useState('');
  const [oauthRefresh, setOauthRefresh] = useState(true);
  const [oauthDefaultScopes, setOauthDefaultScopes] = useState('');

  const loadData = useCallback(async () => {
    try {
      setLoading(true);
      const list = await factoryApi.listSystems();
      setSystems(list);
      setPageError(null);
      setTemplates(await loadTemplatesFor(isAdmin, () => factoryApi.listSystemTemplates()));
      setConnectors(await factoryApi.listConnectors().catch(() => []));
      setAgents(isAdmin ? grantableAgents(await factoryApi.listAgents().catch(() => [])) : []);
    } catch (err) {
      setPageError(failed('load the connected systems', err));
    } finally {
      setLoading(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const openProposeModal = (initial?: SystemSummary) => {
    if (initial) {
      const active = initial.activeDefinition ?? initial.versions[initial.versions.length - 1];
      setFormId(initial.id);
      setFormName(initial.name);
      setFormDesc(initial.description || '');
      setFormKind(initial.kind);
      setFormUpstream(initial.upstream);
      if (active?.connection) {
        setCredKind('connection');
        setConnectionName(active.connection);
        setConnectionScopes((active.scopes || []).join(', '));
      } else if (active?.credential) {
        setCredKind('static');
        setSecretName(active.credential.secret);
        setSecretHeader(active.credential.header);
        setSecretFormat(active.credential.format || 'Bearer {}');
        setSecretFallback(active.credential.fallback ?? true);
        setSecretBasic(active.credential.encoding === 'basic');
      } else {
        setCredKind('none');
      }
      setHoldPost(Boolean(active?.hold?.methods?.includes('POST')));
      setHoldPreview(active?.hold?.preview || '');
      setStripLinks(Boolean(active?.stripSignInLinks));
      setMaxContent(active?.maxContentChars ? String(active.maxContentChars) : '');

      if (active?.oauth) {
        setOauthEnabled(true);
        setOauthKind(active.oauth.kind);
        setOauthTokenUrl(active.oauth.tokenUrl);
        setOauthDefaultScopes((active.oauth.defaultScopes || []).join(', '));
        if (active.oauth.kind === 'oauth-user') {
          setOauthAuthUrl(active.oauth.authUrl);
          setOauthClientSecret(active.oauth.clientSecret ?? '');
          setOauthRefresh(active.oauth.refresh !== false);
          setOauthKeySecret('');
        } else {
          setOauthKeySecret(active.oauth.keySecret ?? '');
          setOauthAuthUrl('');
          setOauthClientSecret('');
          setOauthRefresh(true);
        }
      } else {
        setOauthEnabled(false);
        setOauthKind('oauth-user');
        setOauthAuthUrl('');
        setOauthTokenUrl('');
        setOauthClientSecret('');
        setOauthKeySecret('');
        setOauthRefresh(true);
        setOauthDefaultScopes('');
      }
    } else {
      setFormId('');
      setFormName('');
      setFormDesc('');
      setFormKind('http');
      setFormUpstream('');
      setCredKind('none');
      setSecretName('');
      setSecretHeader('authorization');
      setSecretFormat('Bearer {}');
      setSecretFallback(true);
      setSecretBasic(false);
      setConnectionName('');
      setConnectionScopes('');
      setHoldPost(false);
      setHoldPreview('');
      setStripLinks(false);
      setMaxContent('');
      setOauthEnabled(false);
      setOauthKind('oauth-user');
      setOauthAuthUrl('');
      setOauthTokenUrl('');
      setOauthClientSecret('');
      setOauthKeySecret('');
      setOauthRefresh(true);
      setOauthDefaultScopes('');
    }
    setActionError(null);
    setIsProposeOpen(true);
  };

  const handleProposeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setActionError(null);

    const payload: any = {
      id: formId.trim(),
      name: formName.trim(),
      kind: formKind,
      upstream: formUpstream.trim(),
    };
    if (formDesc.trim()) payload.description = formDesc.trim();

    if (credKind === 'static') {
      payload.credential = {
        secret: secretName.trim(),
        header: secretHeader.trim(),
        format: secretFormat.trim() || undefined,
        fallback: secretFallback,
        ...(secretBasic ? { encoding: 'basic' } : {}),
      };
    } else if (credKind === 'connection') {
      payload.connection = connectionName.trim();
      if (connectionScopes.trim()) {
        payload.scopes = connectionScopes.split(',').map((s) => s.trim()).filter(Boolean);
      }
    }

    if (holdPost) {
      payload.hold = {
        methods: ['POST', 'PUT', 'PATCH', 'DELETE'],
        ...(holdPreview.trim() ? { preview: holdPreview.trim() } : {}),
      };
    }

    if (stripLinks) {
      payload.stripSignInLinks = true;
    }

    if (maxContent.trim()) {
      const n = Number(maxContent);
      if (!Number.isInteger(n) || n <= 0) {
        setActionError('Maximum message length must be a positive whole number of characters (Discord: 2000), or empty for no limit.');
        setSubmitting(false);
        return;
      }
      payload.maxContentChars = n;
    }

    if (oauthEnabled) {
      if (oauthKind === 'oauth-user') {
        payload.oauth = {
          kind: 'oauth-user',
          authUrl: oauthAuthUrl.trim(),
          tokenUrl: oauthTokenUrl.trim(),
          ...(oauthClientSecret.trim() ? { clientSecret: oauthClientSecret.trim() } : {}),
          refresh: oauthRefresh,
          ...(oauthDefaultScopes.trim() ? { defaultScopes: oauthDefaultScopes.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
        };
      } else {
        payload.oauth = {
          kind: 'jwt-bearer',
          tokenUrl: oauthTokenUrl.trim(),
          ...(oauthKeySecret.trim() ? { keySecret: oauthKeySecret.trim() } : {}),
          ...(oauthDefaultScopes.trim() ? { defaultScopes: oauthDefaultScopes.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
        };
      }
    }

    try {
      await factoryApi.proposeSystem(payload);
      setIsProposeOpen(false);
      await loadData();
    } catch (err: any) {
      setActionError(failed('propose the system', err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleApprove = async (id: string, version?: number) => {
    try {
      await factoryApi.approveSystem(id, version);
      await loadData();
    } catch (err: any) {
      setPageError(failed('approve the system', err));
    }
  };

  const handleReject = async (id: string, version?: number) => {
    try {
      await factoryApi.rejectSystem(id, version, 'Rejected by admin');
      await loadData();
    } catch (err: any) {
      setPageError(failed('reject the system', err));
    }
  };


  const addFromTemplate = async (req: Parameters<typeof factoryApi.addSystemFromTemplate>[0]) => {
    await factoryApi.addSystemFromTemplate(req);
    await loadData();
  };

  const addConnector = async (id: string) => {
    setConnectorBusy(id);
    setConnectorError(null);
    try {
      await factoryApi.addConnector(id, addConnectorBody(id));
      await loadData();
    } catch (err: any) {
      setConnectorError(failed('add the connector package', err));
    } finally {
      setConnectorBusy(null);
    }
  };

  const grantConnector = async (agentId: string) => {
    if (!grantPkg) return;
    const routes = grantRoutesFor(grantPkg, systems);
    const policy = await factoryApi.getPolicy(agentId);
    await factoryApi.setPolicy(agentId, policyWithGrantedRoutes(policy, routes));
    await loadData();
  };

  return (
    <div className="space-y-6">
      {isAddOpen && <AddFromTemplateDialog templates={templates} onSave={addFromTemplate} onClose={() => setIsAddOpen(false)} />}
      {grantPkg && (
        <GrantConnectorDialog
          pkg={grantPkg}
          routes={grantRoutesFor(grantPkg, systems)}
          agents={agents}
          onGrant={grantConnector}
          onClose={() => setGrantPkg(null)}
        />
      )}
      {/* Page Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold flex items-center gap-2">
            <Server className="w-6 h-6 text-indigo-500" />
            {screenTitle('systems')}
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
            The outside services agents can reach. An admin adds and approves each one; agents start using it without a redeploy.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <button
            onClick={() => void loadData()}
            className="p-2 border border-slate-300 dark:border-slate-700 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 transition-colors"
            title="Refresh systems"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
          {isAdmin && (
            <button
              onClick={() => setIsAddOpen(true)}
              className="px-4 py-2 border border-indigo-600 text-indigo-700 dark:text-indigo-300 font-medium rounded-lg flex items-center gap-2 transition-colors"
            >
              <Plus className="w-4 h-4" />
              {ADD_FROM_TEMPLATE_LABEL}
            </button>
          )}
          <button
            onClick={() => openProposeModal()}
            className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-medium rounded-lg shadow-sm flex items-center gap-2 transition-colors"
          >
            <Plus className="w-4 h-4" />
            Propose System
          </button>
        </div>
      </div>

      <ErrorBanner error={pageError} onDismiss={() => setPageError(null)} />
      <ErrorBanner error={connectorError} />
      <Disclosure
        label="Optional connector packages"
        count={connectors.length}
        defaultOpen={connectors.some((pkg) => !connectorAdded(pkg, systems))}
      >
      <ConnectorPackagesPanel
        connectors={connectors}
        systems={systems}
        isAdmin={isAdmin}
        busyId={connectorBusy}
        onAdd={(id) => void addConnector(id)}
        onGrant={setGrantPkg}
      />
      </Disclosure>

      {/* Systems List */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden shadow-sm">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/50 text-xs font-semibold text-slate-500 uppercase tracking-wider">
                <th className="py-3 px-4 w-8"></th>
                <th className="py-3 px-4">System</th>
                <th className="py-3 px-4">Kind</th>
                <th className="py-3 px-4">Upstream</th>
                <th className="py-3 px-4">Credential / Connection</th>
                <th className="py-3 px-4">Governance</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-sm">
              {systems.length === 0 && !loading && (
                <tr>
                  <td colSpan={8}>
                    {isAdmin ? <SystemsEmptyState onAdd={() => setIsAddOpen(true)} /> : <div className="py-8 text-center text-slate-500">{emptyText(isAdmin)}</div>}
                  </td>
                </tr>
              )}
              {systems.map((sys) => {
                const isExpanded = expandedIds.has(sys.id);
                const active = sys.activeDefinition ?? sys.versions[sys.versions.length - 1];
                const badge = STATUS_BADGE[sys.status];

                return (
                  <React.Fragment key={sys.id}>
                    <tr className="hover:bg-slate-50 dark:hover:bg-slate-800/50 transition-colors">
                      <td className="py-3 px-4 text-center">
                        <button
                          onClick={() => toggleExpand(sys.id)}
                          className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 p-1"
                        >
                          {isExpanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                        </button>
                      </td>
                      <td className="py-3 px-4">
                        <div className="font-semibold text-slate-900 dark:text-slate-100">{sys.name}</div>
                        <div className="text-xs font-mono text-slate-500">{sys.id}</div>
                      </td>
                      <td className="py-3 px-4">
                        <span className="px-2 py-0.5 rounded text-xs font-medium uppercase bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                          {sys.kind}
                        </span>
                      </td>
                      <td className="py-3 px-4 font-mono text-xs text-slate-600 dark:text-slate-400 max-w-xs truncate" title={sys.upstream}>
                        {sys.upstream}
                      </td>
                      <td className="py-3 px-4 text-xs">
                        {active?.oauth ? (
                          <div className="space-y-1.5">
                            <div className="flex items-center gap-1.5 text-purple-600 dark:text-purple-400 font-medium">
                              <Lock className="w-3.5 h-3.5" />
                              OAuth Provider ({active.oauth.kind})
                            </div>
                            {sys.status === 'approved' && (
                              <ProviderClient systemId={sys.id} kind={active.oauth.kind} canEdit={isAdmin} />
                            )}
                          </div>
                        ) : active?.connection ? (
                          <div className="flex items-center gap-1.5 text-indigo-600 dark:text-indigo-400 font-medium">
                            <Lock className="w-3.5 h-3.5" />
                            OAuth: {active.connection}
                          </div>
                        ) : active?.credential ? (
                          <div className="flex items-center gap-1.5 text-slate-700 dark:text-slate-300 font-mono">
                            <Lock className="w-3.5 h-3.5 text-amber-500" />
                            {active.credential.secret}
                          </div>
                        ) : (
                          <span className="text-slate-400">None</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-xs space-y-1">
                        {active?.hold ? (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-800">
                            <ShieldAlert className="w-3 h-3" />
                            Asks a person first ({active.hold.methods.join(',')})
                          </span>
                        ) : (
                          <span className="text-slate-400">Direct</span>
                        )}
                        {active?.maxContentChars && (
                          <div>
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-800">
                              Max {active.maxContentChars} chars
                            </span>
                          </div>
                        )}
                        {active?.stripSignInLinks && (
                          <div>
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium bg-sky-100 dark:bg-sky-950 text-sky-800 dark:text-sky-300 border border-sky-300 dark:border-sky-800">
                              Hides sign-in links
                            </span>
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border ${badge.className}`}>
                          {badge.icon}
                          {badge.label} (v{active?.version ?? sys.latestVersion})
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right space-x-2">
                        {sys.status === 'proposed' && isAdmin && (
                          <>
                            <button
                              onClick={() => handleApprove(sys.id, active?.version)}
                              className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded text-xs font-medium transition-colors"
                            >
                              Approve
                            </button>
                            <button
                              onClick={() => handleReject(sys.id, active?.version)}
                              className="px-2.5 py-1 border border-rose-300 dark:border-rose-800 text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 rounded text-xs font-medium transition-colors"
                            >
                              Reject
                            </button>
                          </>
                        )}
                        <button
                          onClick={() => openProposeModal(sys)}
                          className="px-2.5 py-1 border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded text-xs font-medium text-slate-700 dark:text-slate-300 transition-colors"
                        >
                          Edit
                        </button>
                      </td>
                    </tr>

                    {/* Version History Drawer */}
                    {isExpanded && (
                      <tr className="bg-slate-50/70 dark:bg-slate-950/30">
                        <td colSpan={8} className="p-4 pl-12">
                          <h4 className="text-xs font-semibold text-slate-500 uppercase tracking-wider mb-2">Version History</h4>
                          <div className="space-y-2">
                            {sys.versions.map((ver) => (
                              <div
                                key={ver.version}
                                className="flex items-center justify-between p-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg text-xs"
                              >
                                <div className="flex items-center gap-3">
                                  <span className="font-bold">v{ver.version}</span>
                                  <span className={`px-2 py-0.5 rounded text-[11px] border ${STATUS_BADGE[ver.status].className}`}>
                                    {ver.status}
                                  </span>
                                  <span className="font-mono text-slate-500 truncate max-w-xs">{ver.upstream}</span>
                                  {ver.oauth && (
                                    <span className="px-2 py-0.5 rounded text-[11px] bg-purple-50 dark:bg-purple-950 text-purple-700 dark:text-purple-300 border border-purple-300 dark:border-purple-800 font-mono">
                                      OAuth ({ver.oauth.kind})
                                    </span>
                                  )}
                                  {ver.reason && <span className="text-slate-500 italic">"{ver.reason}"</span>}
                                </div>
                                <div className="flex items-center gap-3 text-slate-400">
                                  <span>by {ver.proposedBy}</span>
                                  <span>{new Date(ver.proposedAt).toLocaleString()}</span>
                                  {ver.status === 'proposed' && isAdmin && (
                                    <button
                                      onClick={() => handleApprove(sys.id, ver.version)}
                                      className="px-2 py-0.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded text-[11px] font-medium"
                                    >
                                      Approve v{ver.version}
                                    </button>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Propose System Modal */}
      {isProposeOpen && (
        <Dialog
          title={formId ? `Propose System Definition: ${formId}` : 'Propose New System Definition'}
          onClose={() => setIsProposeOpen(false)}
          busy={submitting}
          footer={
            <>
              <button
                type="button"
                onClick={() => setIsProposeOpen(false)}
                className="px-4 py-2 border border-slate-300 dark:border-slate-700 rounded-lg text-sm text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                Cancel
              </button>
              <button
                type="submit"
                form="propose-system-form"
                disabled={submitting}
                className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-sm font-medium shadow-sm transition-colors disabled:opacity-50"
              >
                {submitting ? 'Submitting...' : 'Submit Proposal'}
              </button>
            </>
          }
        >
          <form id="propose-system-form" onSubmit={handleProposeSubmit} className="space-y-4">

            <ErrorBanner error={actionError} />

            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">System ID</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. discord, notion, x-api"
                  value={formId}
                  onChange={(e) => setFormId(e.target.value.toLowerCase())}
                  className="w-full px-3 py-1.5 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-sm font-mono"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Human Name</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. X (Twitter) API"
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  className="w-full px-3 py-1.5 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-sm"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Description</label>
              <input
                type="text"
                placeholder="Optional description"
                value={formDesc}
                onChange={(e) => setFormDesc(e.target.value)}
                className="w-full px-3 py-1.5 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-sm"
              />
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Kind</label>
                <select
                  value={formKind}
                  onChange={(e) => setFormKind(e.target.value as 'http' | 'mcp')}
                  className="w-full px-3 py-1.5 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-sm"
                >
                  <option value="http">HTTP Service</option>
                  <option value="mcp">MCP Server</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Upstream URL</label>
                <input
                  type="url"
                  required
                  placeholder="https://api.example.com"
                  value={formUpstream}
                  onChange={(e) => setFormUpstream(e.target.value)}
                  className="w-full px-3 py-1.5 border border-slate-300 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 text-sm font-mono"
                />
              </div>
            </div>

            <div className="border-t border-slate-200 dark:border-slate-800 pt-3">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-2">How agents sign in to this service</label>
              <div className="flex gap-4 mb-3">
                <label className="flex items-center gap-1.5 text-xs cursor-pointer">
                  <input
                    type="radio"
                    name="credKind"
                    checked={credKind === 'none'}
                    onChange={() => setCredKind('none')}
                  />
                  None / Public
                </label>
                <label className="flex items-center gap-1.5 text-xs cursor-pointer">
                  <input
                    type="radio"
                    name="credKind"
                    checked={credKind === 'static'}
                    onChange={() => setCredKind('static')}
                  />
                  Static Secret (Vault)
                </label>
                <label className="flex items-center gap-1.5 text-xs cursor-pointer">
                  <input
                    type="radio"
                    name="credKind"
                    checked={credKind === 'connection'}
                    onChange={() => setCredKind('connection')}
                  />
                  Sign-in connection (OAuth)
                </label>
              </div>

              {credKind === 'static' && (
                <div className="grid grid-cols-2 gap-3 p-3 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-500 mb-1">Secret Key / Template</label>
                    <input
                      type="text"
                      required
                      placeholder="e.g. {agent}_GITHUB_TOKEN or API_KEY"
                      value={secretName}
                      onChange={(e) => setSecretName(e.target.value)}
                      className="w-full px-2 py-1 text-xs border border-slate-300 dark:border-slate-700 rounded font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-500 mb-1">Header Name</label>
                    <input
                      type="text"
                      required
                      placeholder="authorization or x-api-key"
                      value={secretHeader}
                      onChange={(e) => setSecretHeader(e.target.value)}
                      className="w-full px-2 py-1 text-xs border border-slate-300 dark:border-slate-700 rounded font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-500 mb-1">Format</label>
                    <input
                      type="text"
                      placeholder="Bearer {} or Bot {}"
                      value={secretFormat}
                      onChange={(e) => setSecretFormat(e.target.value)}
                      className="w-full px-2 py-1 text-xs border border-slate-300 dark:border-slate-700 rounded font-mono"
                    />
                  </div>
                  <div className="flex items-center pt-4">
                    <label className="flex items-center gap-1.5 text-xs cursor-pointer">
                      <input
                        type="checkbox"
                        checked={secretFallback}
                        onChange={(e) => setSecretFallback(e.target.checked)}
                      />
                      Shared Secret Fallback
                    </label>
                    <label className="flex items-center gap-1.5 text-xs cursor-pointer ml-4" title="Send the formatted value as HTTP Basic credentials (git over HTTPS uses x-access-token:{})">
                      <input
                        type="checkbox"
                        checked={secretBasic}
                        onChange={(e) => setSecretBasic(e.target.checked)}
                      />
                      HTTP Basic
                    </label>
                  </div>
                </div>
              )}

              {credKind === 'connection' && (
                <div className="grid grid-cols-2 gap-3 p-3 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-500 mb-1">Connection Name</label>
                    <input
                      type="text"
                      required
                      placeholder="e.g. google, linkedin"
                      value={connectionName}
                      onChange={(e) => setConnectionName(e.target.value)}
                      className="w-full px-2 py-1 text-xs border border-slate-300 dark:border-slate-700 rounded font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-500 mb-1">Scopes (comma-separated)</label>
                    <input
                      type="text"
                      placeholder="e.g. read, write"
                      value={connectionScopes}
                      onChange={(e) => setConnectionScopes(e.target.value)}
                      className="w-full px-2 py-1 text-xs border border-slate-300 dark:border-slate-700 rounded font-mono"
                    />
                  </div>
                </div>
              )}
            </div>

            <div className="border-t border-slate-200 dark:border-slate-800 pt-3">
              <label className="flex items-center gap-2 text-xs font-medium cursor-pointer mb-2">
                <input
                  type="checkbox"
                  checked={oauthEnabled}
                  onChange={(e) => setOauthEnabled(e.target.checked)}
                />
                Set up a sign-in provider (OAuth) for this service
              </label>

              {oauthEnabled && (
                <div className="space-y-3 p-3 bg-purple-50/50 dark:bg-purple-950/20 border border-purple-200 dark:border-purple-800 rounded-lg">
                  <div className="flex gap-4">
                    <label className="flex items-center gap-1.5 text-xs cursor-pointer">
                      <input
                        type="radio"
                        name="oauthKind"
                        checked={oauthKind === 'oauth-user'}
                        onChange={() => setOauthKind('oauth-user')}
                      />
                      User OAuth (Authorization Code)
                    </label>
                    <label className="flex items-center gap-1.5 text-xs cursor-pointer">
                      <input
                        type="radio"
                        name="oauthKind"
                        checked={oauthKind === 'jwt-bearer'}
                        onChange={() => setOauthKind('jwt-bearer')}
                      />
                      Service Account (JWT Bearer)
                    </label>
                  </div>

                  {oauthKind === 'oauth-user' && (
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[11px] font-medium text-slate-500 mb-1">Authorization URL</label>
                        <input
                          type="url"
                          required
                          placeholder="https://accounts.google.com/o/oauth2/v2/auth"
                          value={oauthAuthUrl}
                          onChange={(e) => setOauthAuthUrl(e.target.value)}
                          className="w-full px-2 py-1 text-xs border border-slate-300 dark:border-slate-700 rounded font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-medium text-slate-500 mb-1">Token URL</label>
                        <input
                          type="url"
                          required
                          placeholder="https://oauth2.googleapis.com/token"
                          value={oauthTokenUrl}
                          onChange={(e) => setOauthTokenUrl(e.target.value)}
                          className="w-full px-2 py-1 text-xs border border-slate-300 dark:border-slate-700 rounded font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-medium text-slate-500 mb-1">Client entry name (optional)</label>
                        <input
                          type="text"
                          placeholder="Leave blank: the factory names it"
                          value={oauthClientSecret}
                          onChange={(e) => setOauthClientSecret(e.target.value)}
                          className="w-full px-2 py-1 text-xs border border-slate-300 dark:border-slate-700 rounded font-mono"
                        />
                      </div>
                      <div className="flex items-center pt-4">
                        <label className="flex items-center gap-1.5 text-xs cursor-pointer">
                          <input
                            type="checkbox"
                            checked={oauthRefresh}
                            onChange={(e) => setOauthRefresh(e.target.checked)}
                          />
                          Issues Refresh Tokens
                        </label>
                      </div>
                    </div>
                  )}

                  {oauthKind === 'jwt-bearer' && (
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[11px] font-medium text-slate-500 mb-1">Token URL</label>
                        <input
                          type="url"
                          required
                          placeholder="https://oauth2.googleapis.com/token"
                          value={oauthTokenUrl}
                          onChange={(e) => setOauthTokenUrl(e.target.value)}
                          className="w-full px-2 py-1 text-xs border border-slate-300 dark:border-slate-700 rounded font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-medium text-slate-500 mb-1">Key entry name (optional)</label>
                        <input
                          type="text"
                          placeholder="Leave blank: the factory names it"
                          value={oauthKeySecret}
                          onChange={(e) => setOauthKeySecret(e.target.value)}
                          className="w-full px-2 py-1 text-xs border border-slate-300 dark:border-slate-700 rounded font-mono"
                        />
                      </div>
                    </div>
                  )}

                  <div>
                    <label className="block text-[11px] font-medium text-slate-500 mb-1">Default Scopes (comma-separated)</label>
                    <input
                      type="text"
                      placeholder="e.g. https://www.googleapis.com/auth/devstorage.read_write"
                      value={oauthDefaultScopes}
                      onChange={(e) => setOauthDefaultScopes(e.target.value)}
                      className="w-full px-2 py-1 text-xs border border-slate-300 dark:border-slate-700 rounded font-mono"
                    />
                  </div>
                </div>
              )}
            </div>

            <div className="border-t border-slate-200 dark:border-slate-800 pt-3 space-y-3">
              <label className="flex items-center gap-2 text-xs font-medium cursor-pointer">
                <input
                  type="checkbox"
                  checked={holdPost}
                  onChange={(e) => setHoldPost(e.target.checked)}
                />
                Ask a person before posting or changing anything (POST, PUT, PATCH and DELETE wait for review)
              </label>

              {holdPost && (
                <div>
                  <label className="block text-[11px] font-medium text-slate-500 mb-1">Hold Preview Kind</label>
                  <input
                    type="text"
                    placeholder="e.g. linkedin-post, tweet"
                    value={holdPreview}
                    onChange={(e) => setHoldPreview(e.target.value)}
                    className="w-full px-2 py-1 text-xs border border-slate-300 dark:border-slate-700 rounded font-mono"
                  />
                </div>
              )}

              <label className="flex items-center gap-2 text-xs font-medium cursor-pointer">
                <input
                  type="checkbox"
                  checked={stripLinks}
                  onChange={(e) => setStripLinks(e.target.checked)}
                />
                Hide sign-in links in agent replies (sign-in links from the service point to this factory instead)
              </label>

              <label className="flex items-center gap-2 text-xs font-medium">
                Max message length (characters; a longer message is refused, never split; Discord is 2000)
                <input
                  type="number"
                  min={1}
                  value={maxContent}
                  onChange={(e) => setMaxContent(e.target.value)}
                  className="w-24 px-2 py-1 border rounded text-xs"
                  placeholder="none"
                />
              </label>
            </div>
          </form>
        </Dialog>

      )}
    </div>
  );
};

/**
 * TSK-067, K5.3: an OAuth provider's app credentials, entered once and never shown again. The client ID and secret
 * the provider issued go straight to the Keymaster, which stores them under its own name for this provider.
 */
function ProviderClient({ systemId, kind, canEdit }: { systemId: string; kind: 'oauth-user' | 'jwt-bearer'; canEdit: boolean }) {
  const [present, setPresent] = useState<boolean | null>(null);
  const [open, setOpen] = useState(false);
  const [clientId, setClientId] = useState('');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    factoryApi.getProviderClient(systemId).then((r) => setPresent(r.present)).catch(() => setPresent(null));
  }, [systemId]);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await factoryApi.setProviderClient(systemId, kind === 'oauth-user' ? { client_id: clientId.trim(), client_secret: secret } : { value: secret });
      setPresent(true);
      setOpen(false);
    } catch (err: any) {
      setError(failed('save', err));
    } finally {
      // The value leaves the page as soon as it is sent.
      setSecret('');
      setBusy(false);
    }
  };

  return (
    <div className="text-[11px]">
      <span className={present ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}>
        {present === null ? 'Client: unknown' : present ? 'Client: set' : 'Client: not set'}
      </span>
      {canEdit && !open && (
        <button type="button" onClick={() => setOpen(true)} className="ml-2 underline text-indigo-600 dark:text-indigo-400">
          {present ? 'Replace client' : 'Set client'}
        </button>
      )}
      {open && (
        <form onSubmit={save} className="mt-1 space-y-1">
          {kind === 'oauth-user' && (
            <input
              type="text"
              required
              autoComplete="off"
              placeholder="Application (client) ID"
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              className="w-full px-2 py-1 border border-slate-300 dark:border-slate-700 rounded font-mono"
            />
          )}
          <input
            type="password"
            required
            autoComplete="new-password"
            placeholder={kind === 'oauth-user' ? 'Client secret (write-only)' : 'Service-account key JSON (write-only)'}
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            className="w-full px-2 py-1 border border-slate-300 dark:border-slate-700 rounded font-mono"
          />
          <ErrorBanner error={error} />
          <div className="flex gap-2">
            <button type="submit" disabled={busy} className="px-2 py-0.5 rounded bg-indigo-600 text-white disabled:opacity-50">
              {busy ? 'Saving...' : 'Save'}
            </button>
            <button type="button" onClick={() => { setOpen(false); setSecret(''); }} className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700">
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

