import React, { useEffect, useState } from 'react';
import { useAuth } from '../auth/CloudflareAuth.js';
import { factoryApi, type AccountSession, type KeyView, type OAuthClientAdminView, type OAuthConsentView, type RefreshFamily } from '../api/client.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { connectedAppCopy, connectedAppsIntro, factoryIssuerInfo, keysAccessTokenCopy, oauthClientToggleCopy, oauthClientsAdminIntro, sessionLifetimeCopy, type FactoryIssuerInfo } from './keys-model.js';
import { failed } from '../components/friendly-error.js';
import { ErrorBanner } from '../components/ErrorBanner.js';
import { screenTitle } from '../copy/screen-names.js';
import { Disclosure } from '../components/Disclosure.js';

const btn = 'px-2 py-1 rounded border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 transition';
const dangerBtn = 'px-2 py-1 rounded border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/60 disabled:opacity-50 transition';

export type KeysPart = 'sign-in' | 'sessions' | 'api-keys';

/**
 * S9 / TSK-340: your own API keys and connected MCP OAuth apps. Slice 4 (TSK-528): Security shows one `part` per tab:
 * `sign-in` (the factory issuer and the apps allowed to sign in, admin), `sessions` (the one session list, for you or,
 * for an admin, the person in `owner`) and `api-keys` (your keys and connected apps). Without `part` all of it shows.
 */
export const KeysView: React.FC<{ part?: KeysPart; owner?: string }> = ({ part, owner }) => {
  const { hasRole } = useAuth();
  const isAdmin = hasRole('admin');
  const showSignIn = !part || part === 'sign-in';
  const showSessions = !part || part === 'sessions';
  const showKeys = !part || part === 'api-keys';
  // Another person's sessions are an admin's to see; anyone else sees their own.
  const sessionOwner = isAdmin && owner ? owner : undefined;
  const [keys, setKeys] = useState<KeyView[]>([]);
  const [consents, setConsents] = useState<OAuthConsentView[]>([]);
  const [oauthClients, setOauthClients] = useState<OAuthClientAdminView[]>([]);
  const [secret, setSecret] = useState('');
  const [family, setFamily] = useState('cli');
  const [error, setError] = useState<unknown>(null);
  const [revokingClientId, setRevokingClientId] = useState<string | null>(null);
  const [updatingOAuthClientId, setUpdatingOAuthClientId] = useState<string | null>(null);
  const [issuer, setIssuer] = useState<FactoryIssuerInfo>(() =>
    factoryIssuerInfo(typeof window !== 'undefined' ? window.location.origin : ''),
  );
  const [sessions, setSessions] = useState<AccountSession[]>([]);
  const [families, setFamilies] = useState<RefreshFamily[]>([]);
  // GAP-425: revoke key, rotate key and revoke refresh family ask first and say what stops working.
  const [pending, setPending] = useState<{ title: string; confirmLabel: string; consequence: string; act: () => Promise<unknown> } | null>(null);

  const load = async () => {
    try {
      const origin = window.location.origin;
      const [keysRes, consentsRes, sessionRes, familyRes, clientsRes, discovery] = await Promise.all([
        factoryApi.listKeys(),
        factoryApi.listOAuthConsents().catch(() => ({ consents: [] })),
        factoryApi.listAccountSessions(sessionOwner).catch(() => ({ sessions: [] as AccountSession[] })),
        factoryApi.listRefreshFamilies(sessionOwner).catch(() => ({ refreshFamilies: [] as RefreshFamily[] })),
        isAdmin
          ? factoryApi.listOAuthClients().catch(() => ({ clients: [] as OAuthClientAdminView[] }))
          : Promise.resolve({ clients: [] as OAuthClientAdminView[] }),
        fetch(`${origin}/.well-known/openid-configuration`)
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
      ]);
      setKeys(keysRes.keys);
      setConsents(consentsRes.consents || []);
      setSessions(sessionRes.sessions || []);
      setFamilies(familyRes.refreshFamilies || []);
      setOauthClients(clientsRes.clients || []);
      setIssuer(factoryIssuerInfo(origin, discovery));
    } catch (e) {
      setError(failed('load your keys', e));
    }
  };

  useEffect(() => void load(), [isAdmin, sessionOwner]);

  const run = async (f: () => Promise<{ secret?: string } | unknown>) => {
    setError(null);
    try {
      const out = (await f()) as { secret?: string };
      setSecret(out?.secret ?? '');
      await load();
    } catch (e) {
      setError(failed('make the change', e));
    }
  };

  const handleRevokeConsent = async (clientId: string) => {
    setError(null);
    setRevokingClientId(clientId);
    try {
      await factoryApi.revokeOAuthConsent(clientId);
      await load();
    } catch (e) {
      setError(failed('disconnect the app', e));
    } finally {
      setRevokingClientId(null);
    }
  };

  const handleToggleOAuthClient = async (clientId: string, patch: { firstParty?: boolean; blocked?: boolean }) => {
    setError(null);
    setUpdatingOAuthClientId(clientId);
    try {
      await factoryApi.updateOAuthClient(clientId, patch);
      await load();
    } catch (e) {
      setError(failed('update the app', e));
    } finally {
      setUpdatingOAuthClientId(null);
    }
  };

  return (
    <div className="space-y-8 text-xs max-w-5xl">
      {error ? <ErrorBanner error={error} /> : null}
      {pending && (
        <ConfirmDialog
          title={pending.title}
          confirmLabel={pending.confirmLabel}
          onCancel={() => setPending(null)}
          onConfirm={async () => {
            const act = pending.act;
            setPending(null);
            await run(act);
          }}
        >
          <p>{pending.consequence}</p>
        </ConfirmDialog>
      )}
      {showSignIn && (
      <Disclosure label="Issuer details" className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/40 p-4 text-xs">
        <div className="space-y-3">
        <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Factory issuer</h2>
        <p className="text-slate-500 dark:text-slate-400">{keysAccessTokenCopy().issuer}</p>
        <dl className="grid gap-2 sm:grid-cols-1 font-mono text-[11px]">
          <div>
            <dt className="text-slate-500 dark:text-slate-400 uppercase tracking-wide text-[10px] font-sans">Issuer</dt>
            <dd className="break-all text-slate-800 dark:text-slate-200">{issuer.issuer || '—'}</dd>
          </div>
          <div>
            <dt className="text-slate-500 dark:text-slate-400 uppercase tracking-wide text-[10px] font-sans">OpenID configuration</dt>
            <dd className="break-all text-slate-800 dark:text-slate-200">{issuer.discoveryUrl || '—'}</dd>
          </div>
          <div>
            <dt className="text-slate-500 dark:text-slate-400 uppercase tracking-wide text-[10px] font-sans">JWKS</dt>
            <dd className="break-all text-slate-800 dark:text-slate-200">{issuer.jwksUri || '—'}</dd>
          </div>
        </dl>
        </div>
      </Disclosure>
      )}

      {showSessions && (<>
      <div className="space-y-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
        <h2 className="text-sm font-semibold text-slate-900 dark:text-white">{sessionOwner ? `Where ${sessionOwner} is signed in` : 'Where you are signed in'}</h2>
        <p className="text-slate-500 dark:text-slate-400">{sessionLifetimeCopy()}</p>
        <table className="w-full text-left">
          <thead className="text-[11px] font-semibold text-slate-500">
            <tr>
              <th className="px-2 py-1">Session</th>
              <th className="px-2 py-1">Signed in with</th>
              <th className="px-2 py-1">Last used</th>
              <th className="px-2 py-1 text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {sessions.length === 0 ? (
              <tr><td colSpan={4} className="px-2 py-3 text-slate-500">No browser sessions.</td></tr>
            ) : sessions.map((s) => (
              <tr key={s.sid} className="border-t border-slate-100 dark:border-slate-800">
                <td className="px-2 py-2 font-mono text-[11px]">{s.sid}{s.current ? ' (this browser)' : ''}</td>
                <td className="px-2 py-2">{s.idp}</td>
                <td className="px-2 py-2 text-slate-500">{new Date(s.lastSeenAt).toLocaleString()}</td>
                <td className="px-2 py-2 text-right">
                  <button className={dangerBtn} onClick={() => run(() => factoryApi.revokeAccountSession(s.sid, sessionOwner))}>Revoke</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="space-y-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
        <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Stay-signed-in tokens</h2>
        <p className="text-slate-500 dark:text-slate-400">People: 30-day sliding refresh. Devices: 90-day sliding refresh. Revoking a family signs that app out.</p>
        <table className="w-full text-left">
          <thead className="text-[11px] font-semibold text-slate-500">
            <tr>
              <th className="px-2 py-1">App</th>
              <th className="px-2 py-1">Holder</th>
              <th className="px-2 py-1">Expires</th>
              <th className="px-2 py-1 text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {families.length === 0 ? (
              <tr><td colSpan={4} className="px-2 py-3 text-slate-500">No refresh families.</td></tr>
            ) : families.map((f) => (
              <tr key={f.familyId} className="border-t border-slate-100 dark:border-slate-800">
                <td className="px-2 py-2">{f.clientName}</td>
                <td className="px-2 py-2">{f.holder === 'device' ? 'device (90-day)' : 'person (30-day)'}</td>
                <td className="px-2 py-2 text-slate-500">{new Date(f.expiresAt).toLocaleString()}</td>
                <td className="px-2 py-2 text-right">
                  <button
                    className={dangerBtn}
                    onClick={() =>
                      setPending({
                        title: `Sign ${f.clientName} out?`,
                        confirmLabel: 'Revoke',
                        consequence: `${f.clientName} is signed out and can no longer renew its sign-in. Whoever uses it must sign in again.`,
                        act: () => factoryApi.revokeRefreshFamily(f.familyId, sessionOwner),
                      })
                    }
                  >
                    Revoke
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      </>)}

      {/* API Keys Section */}
      {showKeys && (
      <div className="space-y-4">
        <div>
          {part ? (
            <h2 className="text-base font-semibold text-slate-900 dark:text-white">{screenTitle('keys')}</h2>
          ) : (
            <h1 className="text-lg font-semibold text-slate-900 dark:text-white">{screenTitle('keys')}</h1>
          )}
          <p className="text-slate-500 dark:text-slate-400 text-xs mt-0.5">{keysAccessTokenCopy().keys}</p>
        </div>

        {secret && (
          <div className="border border-amber-400 bg-amber-50 dark:bg-amber-950/50 rounded-xl p-4 space-y-2">
            <p className="font-semibold text-amber-900 dark:text-amber-200">Copy this key now. It will not be shown again.</p>
            <code className="block break-all font-mono text-[11px] bg-white dark:bg-slate-900 p-2 rounded border border-amber-300 dark:border-amber-800 select-all">
              {secret}
            </code>
            <div>
              <button className={btn} onClick={() => setSecret('')}>
                Done
              </button>
            </div>
          </div>
        )}

        <div className="flex items-center gap-2">
          <select
            className="border border-slate-300 dark:border-slate-700 rounded px-2.5 py-1 bg-white dark:bg-slate-900 text-slate-900 dark:text-white"
            value={family}
            onChange={(e) => setFamily(e.target.value)}
          >
            {['cli', 'mcp', 'service', 'automation'].map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
          <button className={btn} onClick={() => run(() => factoryApi.issueKey(family))}>
            Issue key
          </button>
        </div>

        <div className="border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden bg-white dark:bg-slate-900">
          <table className="w-full text-left">
            <thead className="bg-slate-50 dark:bg-slate-950/50 border-b border-slate-200 dark:border-slate-800 text-[11px] font-semibold text-slate-500">
              <tr>
                <th className="px-3 py-2">Key ID</th>
                <th className="px-3 py-2">Device Family</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2">Last Used</th>
                <th className="px-3 py-2 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {keys.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-3 py-4 text-center text-slate-500">
                    No active API keys issued yet.
                  </td>
                </tr>
              ) : (
                keys.map((k) => (
                  <tr key={k.id} className="hover:bg-slate-50/50 dark:hover:bg-slate-800/40">
                    <td className="px-3 py-2 font-mono text-[11px] text-slate-800 dark:text-slate-200">{k.id}</td>
                    <td className="px-3 py-2">{k.deviceFamily}</td>
                    <td className="px-3 py-2">
                      <span
                        className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                          k.revokedAt
                            ? 'bg-slate-100 dark:bg-slate-800 text-slate-500'
                            : 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400'
                        }`}
                      >
                        {k.revokedAt ? 'revoked' : 'active'}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-slate-500">{k.lastUsedAt ?? 'never'}</td>
                    <td className="px-3 py-2 text-right space-x-1">
                      {!k.revokedAt && (
                        <>
                          <button
                            className={btn}
                            onClick={() =>
                              setPending({
                                title: `Rotate key ${k.id}?`,
                                confirmLabel: 'Rotate',
                                consequence: 'The current key stops working now. You get a new key once, here. Anything that uses the old key fails until you give it the new one.',
                                act: () => factoryApi.rotateKey(k.id),
                              })
                            }
                          >
                            Rotate
                          </button>
                          <button
                            className={dangerBtn}
                            onClick={() =>
                              setPending({
                                title: `Revoke key ${k.id}?`,
                                confirmLabel: 'Revoke',
                                consequence: 'This key stops working now and cannot be turned back on. Anything that uses it fails until you give it a new key.',
                                act: () => factoryApi.revokeKey(k.id),
                              })
                            }
                          >
                            Revoke
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
      )}

      {/* Connected apps */}
      {showKeys && (
      <div className="space-y-4 pt-4 border-t border-slate-200 dark:border-slate-800">
        <div>
          <h2 className="text-base font-semibold text-slate-900 dark:text-white">Connected apps</h2>
          <p className="text-slate-500 dark:text-slate-400 text-xs mt-0.5">{connectedAppsIntro()}</p>
        </div>

        <div className="border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden bg-white dark:bg-slate-900">
          <table className="w-full text-left">
            <thead className="bg-slate-50 dark:bg-slate-950/50 border-b border-slate-200 dark:border-slate-800 text-[11px] font-semibold text-slate-500">
              <tr>
                <th className="px-3 py-2">App Name</th>
                <th className="px-3 py-2">Client ID</th>
                <th className="px-3 py-2">Authorized Scopes</th>
                <th className="px-3 py-2">Connected At</th>
                <th className="px-3 py-2 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {consents.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-3 py-6 text-center text-slate-500">
                    No external MCP apps connected. When you connect Claude Desktop, Cursor, or VS Code via OAuth 2.1, they will appear here.
                  </td>
                </tr>
              ) : (
                consents.map((c) => {
                  const copy = connectedAppCopy(c);
                  return (
                  <tr key={c.clientId} className="hover:bg-slate-50/50 dark:hover:bg-slate-800/40">
                    <td className="px-3 py-2 font-medium text-slate-900 dark:text-white">
                      {c.clientName}
                      {c.firstParty ? (
                        <span className="ml-2 rounded border border-sky-300 bg-sky-50 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-sky-800 dark:border-sky-800 dark:bg-sky-950/50 dark:text-sky-300">First-party</span>
                      ) : null}
                      {c.blocked ? (
                        <span className="ml-2 rounded border border-rose-300 bg-rose-50 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-rose-800 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-300">Blocked</span>
                      ) : null}
                    </td>
                    <td className="px-3 py-2 font-mono text-[11px] text-slate-600 dark:text-slate-400">
                      {c.clientId}
                      {copy.origin ? <div className="mt-0.5 font-sans text-slate-500">{copy.origin}</div> : null}
                      <div className="mt-0.5 font-sans text-slate-500">{copy.kind}</div>
                    </td>
                    <td className="px-3 py-2 text-[11px] text-slate-600 dark:text-slate-400">{copy.scopes}</td>
                    <td className="px-3 py-2 text-slate-500">{new Date(c.createdAt).toLocaleString()}</td>
                    <td className="px-3 py-2 text-right">
                      <button
                        className={dangerBtn}
                        disabled={revokingClientId === c.clientId}
                        onClick={() => handleRevokeConsent(c.clientId)}
                      >
                        {revokingClientId === c.clientId ? 'Revoking...' : 'Revoke'}
                      </button>
                    </td>
                  </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
      )}

      {showSignIn && isAdmin && (
        <div className="space-y-4 pt-4 border-t border-slate-200 dark:border-slate-800">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-white">OAuth clients</h2>
            <p className="text-slate-500 dark:text-slate-400 text-xs mt-0.5">{oauthClientsAdminIntro()}</p>
          </div>

          <div className="border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden bg-white dark:bg-slate-900">
            <table className="w-full text-left">
              <thead className="bg-slate-50 dark:bg-slate-950/50 border-b border-slate-200 dark:border-slate-800 text-[11px] font-semibold text-slate-500">
                <tr>
                  <th className="px-3 py-2">Client Name</th>
                  <th className="px-3 py-2">Client ID</th>
                  <th className="px-3 py-2">Redirect URIs</th>
                  <th className="px-3 py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {oauthClients.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="px-3 py-6 text-center text-slate-500">
                      No OAuth clients registered yet.
                    </td>
                  </tr>
                ) : (
                  oauthClients.map((client) => {
                    const copy = oauthClientToggleCopy(client);
                    const busy = updatingOAuthClientId === client.clientId;
                    return (
                      <tr key={client.clientId} className="hover:bg-slate-50/50 dark:hover:bg-slate-800/40">
                        <td className="px-3 py-2 font-medium text-slate-900 dark:text-white">
                          {client.clientName}
                          {client.firstParty ? (
                            <span className="ml-2 rounded border border-sky-300 bg-sky-50 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-sky-800 dark:border-sky-800 dark:bg-sky-950/50 dark:text-sky-300">First-party</span>
                          ) : null}
                          {client.blocked ? (
                            <span className="ml-2 rounded border border-rose-300 bg-rose-50 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-rose-800 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-300">Blocked</span>
                          ) : null}
                        </td>
                        <td className="px-3 py-2 font-mono text-[11px] text-slate-600 dark:text-slate-400">
                          {client.clientId}
                          <div className="mt-0.5 font-sans text-slate-500">{copy.kindLabel}</div>
                        </td>
                        <td className="px-3 py-2 font-mono text-[11px] text-slate-600 dark:text-slate-400 break-all">
                          {copy.redirectSummary || '—'}
                        </td>
                        <td className="px-3 py-2 text-right space-x-1 whitespace-nowrap">
                          <button
                            className={btn}
                            disabled={busy}
                            onClick={() => handleToggleOAuthClient(client.clientId, { firstParty: copy.nextFirstParty })}
                          >
                            {copy.firstPartyButton}
                          </button>
                          <button
                            className={client.blocked ? btn : dangerBtn}
                            disabled={busy}
                            onClick={() => handleToggleOAuthClient(client.clientId, { blocked: copy.nextBlocked })}
                          >
                            {copy.blockButton}
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
