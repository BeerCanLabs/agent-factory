import React, { useEffect, useState } from 'react';
import { factoryApi, type GroupMapping, type IdpGroupMappings, type IdpProviderView, type IdpTestState } from '../api/client.js';
import { useAuth } from '../auth/CloudflareAuth.js';
import { MAPPING_NOTE, MAPPING_ROLES, PROVIDER_KINDS, PROVIDER_LABELS, NO_EXTRA_REQUIREMENTS, emptyForm, entraConsentRequest, formFor, needsEntraConsent, requirementsView, providerFromForm, saveMappings, withMapping, withoutMapping, withoutProvider, type ProviderForm, type ProviderKind } from './sign-in-providers-model.js';

const btn = 'px-2 py-1 rounded border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 transition';
const dangerBtn = 'px-2 py-1 rounded border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/60 disabled:opacity-50 transition';
const input = 'w-full px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950';

/** E2-S4: one provider's group to role mappings. Only an admin sees the editor; the server enforces it too. */
export const GroupMappingsPanel: React.FC<{
  provider: string;
  claim: string;
  mappings: GroupMapping[];
  canEdit: boolean;
  busy?: boolean;
  error?: string;
  onSave?: (mappings: GroupMapping[]) => void;
  /** Set when the mappings could not be loaded: nothing is shown or editable, so a save cannot overwrite them. */
  loadError?: string;
}> = ({ provider, claim, mappings, canEdit, busy, error, onSave, loadError }) => {
  const [group, setGroup] = useState('');
  const [role, setRole] = useState<GroupMapping['role']>('viewer');
  const [localError, setLocalError] = useState('');
  const add = () => {
    const next = withMapping(mappings, group, role);
    if (!next.ok) return setLocalError(next.error);
    setLocalError('');
    setGroup('');
    onSave?.(next.mappings);
  };
  const shown = localError || error;
  if (loadError) {
    return (
      <div className="rounded border border-rose-300 dark:border-rose-800 p-3 max-w-xl text-rose-700 dark:text-rose-400" data-testid={`group-mappings-${provider}`}>
        Group mappings could not be loaded, so they cannot be edited now: {loadError}
      </div>
    );
  }
  return (
    <div className="rounded border border-slate-200 dark:border-slate-800 p-3 space-y-2 max-w-xl" data-testid={`group-mappings-${provider}`}>
      <h3 className="font-semibold">{PROVIDER_LABELS[provider as IdpProviderView['id']] ?? provider}: groups to roles</h3>
      <p className="text-xs text-slate-500">Groups come from the <code>{claim}</code> claim. {MAPPING_NOTE}</p>
      <ul>
        {mappings.map((m) => (
          <li key={`${m.group}:${m.role}`} className="flex justify-between border-t border-slate-200 dark:border-slate-800 py-1">
            <span><code>{m.group}</code> maps to {m.role}</span>
            {canEdit && <button className={dangerBtn} disabled={busy} onClick={() => onSave?.(withoutMapping(mappings, m.group, m.role))}>Remove</button>}
          </li>
        ))}
        {mappings.length === 0 && <li className="text-slate-500">No group is mapped.</li>}
      </ul>
      {canEdit && (
        <div className="space-y-2">
          {shown && <div className="rounded border border-rose-300 dark:border-rose-800 p-2 text-rose-700 dark:text-rose-400">{shown}</div>}
          <label className="block">Group<input className={input} value={group} onChange={(e) => setGroup(e.target.value)} /></label>
          <label className="block">Role
            <select className={input} value={role} onChange={(e) => setRole(e.target.value as GroupMapping['role'])}>
              {MAPPING_ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
          </label>
          <button className={btn} disabled={busy} onClick={add}>Add and save</button>
        </div>
      )}
    </div>
  );
};

/** One panel per provider. Only an admin gets them: a non-admin never loads the mappings, so a panel would wrongly say none are mapped. */
export const ProviderMappingPanels: React.FC<{
  providers: Pick<IdpProviderView, 'id'>[];
  maps: IdpGroupMappings;
  isAdmin: boolean;
  busy?: boolean;
  mapError: { provider: string; message: string } | null;
  loadError?: string;
  onSave: (provider: string, mappings: GroupMapping[]) => void;
}> = ({ providers, maps, isAdmin, busy, mapError, loadError, onSave }) => {
  if (!isAdmin) return null;
  return (
    <>
      {providers.map((p) => (
        <GroupMappingsPanel key={p.id} provider={p.id} claim={maps.claim} canEdit busy={busy} error={mapError?.provider === p.id ? mapError.message : ''} loadError={loadError}
          mappings={maps.mappings.filter((m) => m.provider === p.id).map(({ group, role }) => ({ group, role }))} onSave={(m) => onSave(p.id, m)} />
      ))}
    </>
  );
};

/** E3-S6: the exact permission and the request text to send the Entra tenant admin. */
export const EntraConsentRequest: React.FC<{ clientId?: string; tenant?: string }> = ({ clientId, tenant }) => {
  const c = entraConsentRequest(clientId ?? '', tenant ?? '');
  return (
    <div className="rounded border border-amber-300 p-2 text-xs text-amber-700 dark:text-amber-400" data-testid="entra-consent-request">
      <p>Sign-in stopped because the tenant has not granted consent. Ask the Entra tenant admin to grant: <strong>{c.permission}</strong></p>
      <p>Send them this request:</p>
      <blockquote className="font-mono">{c.text}</blockquote>
    </div>
  );
};

/** E3-S6: what the provider needs (redirect URI, scopes, hosts, extras) and, when consent is needed, what to ask the Entra tenant admin. */
export const ProviderRequirementsPanel: React.FC<{ kind: string; loginBase: string | readonly string[]; issuer?: string; clientId?: string; tenant?: string; consentNeeded?: boolean }> = ({ kind, loginBase, issuer, clientId, tenant, consentNeeded }) => {
  const r = requirementsView(kind, loginBase, issuer);
  return (
    <div className="rounded border border-slate-200 dark:border-slate-800 p-2 space-y-1 text-xs" data-testid="provider-requirements">
      <h4 className="font-semibold">What this provider needs</h4>
      <p>{r.redirectUris.length > 1 ? 'Redirect URIs (register every one):' : 'Redirect URI:'} {r.redirectUris.length ? r.redirectUris.map((u) => <code key={u} className="mr-2">{u}</code>) : 'not known until the factory public URL is set'}</p>
      {r.redirectUris.length > 1 && <p className="text-slate-500">Sign-in that starts on the factory host uses the factory-host callback; sign-in that starts on the auth host uses the auth-host callback.</p>}
      <p>Scopes: <code>{r.scopes.join(' ')}</code></p>
      <p>Hosts to allow: {r.hosts.length ? r.hosts.map((h) => <code key={h} className="mr-2">{h}</code>) : 'none'}{r.hostNote && <span className="block text-slate-500">{r.hostNote}</span>}</p>
      {r.extra.length ? r.extra.map((x) => <p key={x}>{x}</p>) : <p>{NO_EXTRA_REQUIREMENTS}</p>}
    </div>
  );
};

/**
 * #944: admin view of the factory's sign-in providers. Adding or changing one stages it and sends you through a test
 * sign-in; it goes live only if that works. Removing one is a plain save that the factory refuses when no
 * active admin could sign in afterwards.
 */
export const SignInProvidersView: React.FC = () => {
  const [providers, setProviders] = useState<IdpProviderView[]>([]);
  const [test, setTest] = useState<IdpTestState>({ pending: null, lastTest: null });
  const [form, setForm] = useState<ProviderForm>(emptyForm());
  const [clientSecret, setClientSecret] = useState('');
  const [editing, setEditing] = useState<IdpProviderView['id'] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [maps, setMaps] = useState<IdpGroupMappings>({ claim: 'groups', roles: [], mappings: [] });
  const [mapError, setMapError] = useState<{ provider: string; message: string } | null>(null);
  const [mapLoadError, setMapLoadError] = useState('');
  const { hasRole } = useAuth();
  const isAdmin = hasRole('admin');
  const loginBase = (test.callbackBases && test.callbackBases.length ? test.callbackBases : test.callbackBase) ?? '';

  const load = async () => {
    try {
      const [cfg, t] = await Promise.all([factoryApi.getIdpConfig(), factoryApi.getIdpTest()]);
      setProviders(cfg.providers ?? []);
      setTest(t);
      if (isAdmin) {
        try {
          setMaps(await factoryApi.getGroupMappings());
          setMapLoadError('');
        } catch (e) {
          setMapLoadError(e instanceof Error ? e.message : String(e));
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  useEffect(() => void load(), [isAdmin]);

  const run = async (f: () => Promise<unknown>) => {
    setError('');
    setBusy(true);
    try {
      await f();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const startTest = async () => {
    const built = providerFromForm(form);
    if (!built.ok) return setError(built.error);
    setError('');
    setBusy(true);
    try {
      const out = await factoryApi.startIdpTest({ provider: built.provider, ...(clientSecret ? { clientSecret } : {}), returnOrigin: window.location.origin });
      setClientSecret('');
      window.location.assign(out.startUrl);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  const remove = (id: IdpProviderView['id']) => {
    if (!window.confirm(`Remove ${PROVIDER_LABELS[id]}? People who sign in with it will need another provider.`)) return;
    void run(() => factoryApi.putIdpConfig(withoutProvider(providers, id)));
  };

  const saveFor = (provider: string) => async (mappings: GroupMapping[]) => {
    setMapError(null);
    setBusy(true);
    const out = await saveMappings(factoryApi.putGroupMappings, provider, mappings);
    if (out.ok) setMaps((m) => ({ ...m, mappings: [...m.mappings.filter((x) => x.provider !== provider), ...out.mappings.map((x) => ({ provider, ...x }))] }));
    else setMapError({ provider, message: out.error });
    setBusy(false);
  };

  const set = (k: keyof ProviderForm) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setForm({ ...form, [k]: e.target.value });

  return (
    <div className="space-y-6 text-sm">
      <div>
        <h2 className="text-lg font-semibold">Sign-in providers</h2>
        <p className="text-slate-500 text-xs mt-1">
          Who can sign in to this factory, and how. A new or changed provider goes live only after a test sign-in through it works. Whoever completes that sign-in needs a verified email the provider accepts (its allowed domains); it does not have to be yours.
        </p>
      </div>

      {error && <div className="rounded border border-rose-300 dark:border-rose-800 p-2 text-rose-700 dark:text-rose-400">{error}</div>}

      {test.lastTest && (
        <div className={`rounded border p-2 ${test.lastTest.outcome === 'ok' ? 'border-emerald-300 text-emerald-700 dark:text-emerald-400' : 'border-amber-300 text-amber-700 dark:text-amber-400'}`}>
          {test.lastTest.message}
          {test.lastTest.cause && <span className="block text-xs mt-1">Cause: <code>{test.lastTest.cause}</code>{test.lastTest.host && <> (host <code>{test.lastTest.host}</code>)</>}</span>}
        </div>
      )}

      {needsEntraConsent(test.lastTest?.kind, test.lastTest?.cause) && (
        <EntraConsentRequest clientId={(test.pending?.provider.id === 'entra' ? test.pending.provider : providers.find((p) => p.id === 'entra'))?.clientId}
          tenant={(test.pending?.provider.id === 'entra' ? test.pending.provider : providers.find((p) => p.id === 'entra'))?.tenant} />
      )}

      <table className="w-full text-left">
        <thead className="text-xs text-slate-500">
          <tr><th className="py-1">Provider</th><th>Client ID</th><th>Issuer / tenant</th><th>Allowed domains</th><th /></tr>
        </thead>
        <tbody>
          {providers.map((p) => (
            <tr key={p.id} className="border-t border-slate-200 dark:border-slate-800">
              <td className="py-1">{PROVIDER_LABELS[p.id]}</td>
              <td className="font-mono text-xs">{p.clientId}</td>
              <td className="font-mono text-xs">{p.issuer ?? p.tenant ?? ''}</td>
              <td className="text-xs">{p.allowedDomains?.join(', ') || 'any verified email'}</td>
              <td className="text-right space-x-2 whitespace-nowrap">
                <button className={btn} disabled={busy} onClick={() => { setEditing(p.id); setForm(formFor(p)); setClientSecret(''); }}>Change</button>
                <button className={dangerBtn} disabled={busy || providers.length < 2} title={providers.length < 2 ? 'Add another provider before removing the last one' : ''} onClick={() => remove(p.id)}>Remove</button>
              </td>
            </tr>
          ))}
          {providers.length === 0 && <tr><td colSpan={5} className="py-2 text-slate-500">No provider is configured.</td></tr>}
        </tbody>
      </table>

      {test.pending && (
        <div className="rounded border border-slate-300 dark:border-slate-700 p-3 space-y-2">
          <p>
            <strong>{PROVIDER_LABELS[test.pending.provider.id]}</strong> is waiting for a test sign-in (started by {test.pending.testerEmail}). Nothing has changed yet.
          </p>
          <button className={btn} disabled={busy} onClick={() => void run(() => factoryApi.cancelIdpTest())}>Cancel the change</button>
        </div>
      )}

      <ProviderMappingPanels providers={providers} maps={maps} isAdmin={isAdmin} busy={busy} mapError={mapError} loadError={mapLoadError} onSave={(prov, m) => void saveFor(prov)(m)} />

      <div className="rounded border border-slate-200 dark:border-slate-800 p-3 space-y-2 max-w-xl">
        <h3 className="font-semibold">{editing ? `Change ${PROVIDER_LABELS[editing]}` : 'Add a provider'}</h3>
        <label className="block">Provider
          <select className={input} value={form.kind} disabled={Boolean(editing)} onChange={(e) => setForm(emptyForm(e.target.value as ProviderKind))}>
            {PROVIDER_KINDS.map((k) => <option key={k} value={k}>{PROVIDER_LABELS[k]}</option>)}
          </select>
        </label>
        <ProviderRequirementsPanel kind={form.kind} loginBase={loginBase} issuer={form.issuer} />
        <label className="block">Client ID<input className={input} value={form.clientId} onChange={set('clientId')} autoComplete="off" /></label>
        {(form.kind === 'oidc' || form.kind === 'cloudflare') && (
          <label className="block">{form.kind === 'cloudflare' ? 'Team domain (https URL)' : 'Issuer (https URL)'}<input className={input} value={form.issuer} onChange={set('issuer')} /></label>
        )}
        {form.kind === 'entra' && <label className="block">Tenant (directory ID or domain)<input className={input} value={form.tenant} onChange={set('tenant')} /></label>}
        <label className="block">Client secret {editing && <span className="text-xs text-slate-500">(leave empty to keep the current one)</span>}
          <input className={input} type="password" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} autoComplete="new-password" />
        </label>
        <label className="block">Allowed email domains <span className="text-xs text-slate-500">(optional, comma-separated)</span><input className={input} value={form.allowedDomains} onChange={set('allowedDomains')} /></label>
        <div className="space-x-2">
          <button className={btn} disabled={busy} onClick={() => void startTest()}>Test sign-in and save</button>
          {editing && <button className={btn} disabled={busy} onClick={() => { setEditing(null); setForm(emptyForm()); setClientSecret(''); }}>Cancel</button>}
        </div>
        <p className="text-xs text-slate-500">The test sign-in can be completed by anyone whose verified email the provider accepts. If it works, the provider goes live and the ledger records who completed it; if not, nothing changes.</p>
      </div>
    </div>
  );
};
