import React, { useEffect, useState } from 'react';
import { HouseStaffPanel } from '../components/HouseStaffPanel.js';
import { Disclosure } from '../components/Disclosure.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import type { AgentRecord } from '../api/types.js';
import { factoryApi, type GrantView, type PrincipalView } from '../api/client.js';
import { useAuth } from '../auth/CloudflareAuth.js';
import { validActAs } from '../auth/access-gate.js';
import { AGENT_ROLES, clearRetiredSubject, FLEET_ROLES, filterAccess, grantsToCreate, groupGrants, pickerPrincipals, retireConfirmCopy, retireErrorMessage, retiredSelf, retiredSelfMessage, visibleAccess, visiblePrincipals } from './people-model.js';
import { failed } from '../components/friendly-error.js';
import { ErrorBanner } from '../components/ErrorBanner.js';
import { screenTitle } from '../copy/screen-names.js';

/** Slice 4 (TSK-528): end every browser session and every stay-signed-in token of one person. */
export async function signOutEverywhere(owner: string, api: Pick<typeof factoryApi, 'listAccountSessions' | 'listRefreshFamilies' | 'revokeAccountSession' | 'revokeRefreshFamily'> = factoryApi): Promise<number> {
  const [s, f] = await Promise.all([api.listAccountSessions(owner), api.listRefreshFamilies(owner)]);
  for (const x of s.sessions) await api.revokeAccountSession(x.sid, owner);
  for (const x of f.refreshFamilies) await api.revokeRefreshFamily(x.familyId, owner);
  return s.sessions.length + f.refreshFamilies.length;
}

const box = 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 text-xs';
const input = 'border border-slate-300 dark:border-slate-700 rounded px-2 py-1 bg-transparent';
const btn = 'px-2 py-1 rounded border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800';

/** #434: the Add person form is ready when there is a name (1..256) and one plausible email. */
export function validNewPerson(name: string, email: string): boolean {
  const n = name.trim();
  return n.length > 0 && n.length <= 256 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

/** #1196: the badge on a retired person, saying who retired them and when. */
export function RetiredBadge({ at, by }: { at: string; by: string }) {
  return <span className="ml-1 px-1.5 py-0.5 rounded bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200">Retired by {by} on {new Date(at).toLocaleDateString()}</span>;
}

/** #1196: the confirm card before a retire. It says what is revoked and that the action is recorded. */
export function RetireConfirmCard({ name, id, onConfirm, onCancel }: { name: string; id: string; onConfirm: () => void; onCancel: () => void }) {
  return (
    <div role="alertdialog" aria-label={`Retire ${name}`} className="mt-1 border border-red-300 dark:border-red-800 rounded p-2 space-y-1">
      <p>{retireConfirmCopy(name, id)}</p>
      <button className={`${btn} text-red-700 dark:text-red-400`} onClick={onConfirm}>Retire person</button>{' '}
      <button className={btn} onClick={onCancel}>Cancel</button>
    </div>
  );
}

/** S9: principals (1..N emails), domain grants and role grants; Act-As. Shown only to holders of `grants.manage`. */
/**
 * Slice 4 (TSK-528): People has tabs. `people` is everyone and the house staff, with each person's sign-in actions;
 * `roles` is access by person (grant and remove). Without `section` both show (older callers and tests).
 */
export const PeopleView: React.FC<{ section?: 'people' | 'roles'; onSeeSessions?: (owner: string) => void }> = ({ section, onSeeSessions }) => {
  const showPeople = section !== 'roles';
  const showRoles = section !== 'people';
  const { setActAs, whoami } = useAuth();
  const [principals, setPrincipals] = useState<PrincipalView[]>([]);
  const [grants, setGrants] = useState<GrantView[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [form, setForm] = useState<{ subject: string; role: string; scope: 'fleet' | 'agents'; agents: string[] }>({ subject: '', role: 'viewer', scope: 'fleet', agents: [] });
  const [agents, setAgents] = useState<AgentRecord[]>([]);
  const [q, setQ] = useState('');
  const [email, setEmail] = useState<Record<string, string>>({});
  const [person, setPerson] = useState({ name: '', email: '' });
  const [showRetired, setShowRetired] = useState(false);
  const [retiring, setRetiring] = useState<string | null>(null);
  const [rename, setRename] = useState<{ id: string; name: string } | null>(null);
  const [signOut, setSignOut] = useState<{ owner: string; name: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = async () => {
    setError(null);
    try {
      const [p, g, a] = await Promise.all([factoryApi.listPrincipals({ includeRetired: true }), factoryApi.listGrants(), factoryApi.listAgents().catch(() => [])]);
      setPrincipals(p.principals);
      setGrants(g.grants);
      setAgents(a.map((x) => ({ ...x, name: x.name || x.id })));
    } catch (e) {
      setError(failed('load people and access', e));
    }
  };
  useEffect(() => void load(), []);
  const act = async (f: () => Promise<unknown>) => {
    try {
      await f();
      await load();
    } catch (e) {
      setError(failed('make the change', e));
    }
  };
  /** #1196: retire and restore show the server's reason in plain words (last admin, email taken). */
  const actPlain = async (f: () => Promise<unknown>, onDone?: () => void, retiredId?: string) => {
    try {
      await f();
      onDone?.();
      setRetiring(null);
      if (retiredId && retiredSelf(whoami?.principal ?? whoami?.actor, retiredId)) {
        setError(retiredSelfMessage());
        return;
      }
      await load();
    } catch (e) {
      setRetiring(null);
      setError(retireErrorMessage(e));
    }
  };
  const agentNames = Object.fromEntries(agents.map((a) => [a.id, a.name]));
  const access = visibleAccess(filterAccess(groupGrants(principals, grants, agentNames), q), showRetired);
  const listed = visiblePrincipals(principals, showRetired);
  const retiredCount = principals.filter((p) => p.retiredAt).length;
  const toCreate = grantsToCreate(form.subject, form.role, form.scope, form.agents);
  // GAP-425: removing a role chip asks first and says what is lost.
  const [roleRemoval, setRoleRemoval] = useState<{ grantId: string; who: string; what: string } | null>(null);
  const revokeAll = (id: string, name: string) => {
    if (!window.confirm(`Revoke ALL access for ${name} (${id})?\n\nRemoves every grant and group membership and ends their sign-in sessions and CLI logins. Their API keys stay but have no power without grants.`)) return;
    void act(() => factoryApi.revokeAllAccess(id));
  };

  return (
    <div className="space-y-4">
      {section === undefined && <h1 className="text-lg font-semibold">{screenTitle('people')}</h1>}
      {signOut && (
        <ConfirmDialog
          title={`Sign ${signOut.name} out everywhere?`}
          confirmLabel="Sign out everywhere"
          onCancel={() => setSignOut(null)}
          onConfirm={async () => {
            const { owner, name } = signOut;
            setSignOut(null);
            setNotice(null);
            try {
              const n = await signOutEverywhere(owner);
              setNotice(n ? `${name} is signed out everywhere.` : `${name} was not signed in anywhere.`);
            } catch (e) {
              setError(failed(`sign ${name} out`, e));
            }
          }}
        >
          <p>Every browser and app where {signOut.name} is signed in is signed out now. Their roles stay; they can sign in again.</p>
        </ConfirmDialog>
      )}
      {notice && <p role="status" className="text-xs text-emerald-700 dark:text-emerald-400">{notice}</p>}
      {roleRemoval && (
        <ConfirmDialog
          title={`Remove ${roleRemoval.what} from ${roleRemoval.who}?`}
          confirmLabel="Remove role"
          onCancel={() => setRoleRemoval(null)}
          onConfirm={async () => {
            const grantId = roleRemoval.grantId;
            setRoleRemoval(null);
            await act(() => factoryApi.revokeGrant(grantId));
          }}
        >
          <p>{roleRemoval.who} loses {roleRemoval.what} now. Anything they could do only through it stops working. You can grant it again later.</p>
        </ConfirmDialog>
      )}
      {error ? <ErrorBanner error={error} /> : null}
      {showPeople && agents.some((a) => a.houseStaff) && (
        <section className={box} aria-label="Factory helpers">
          <Disclosure label="Factory helpers" count={agents.filter((a) => a.houseStaff).length} className="text-xs">
            {agents.filter((a) => a.houseStaff).map((a) => <HouseStaffPanel key={a.id} agent={a} />)}
          </Disclosure>
        </section>
      )}
      {showPeople && <section className={box}>
        <h2 className="font-semibold mb-2">Everyone</h2>
        <form
          className="flex gap-2 mb-2"
          aria-label="Add person"
          onSubmit={(e) => {
            e.preventDefault();
            if (!validNewPerson(person.name, person.email)) return;
            void act(async () => {
              await factoryApi.createPrincipal(person.name, person.email);
              setPerson({ name: '', email: '' });
            });
          }}
        >
          <input className={input} placeholder="Display name" aria-label="Display name" value={person.name} onChange={(e) => setPerson({ ...person, name: e.target.value })} />
          <input className={input} type="email" placeholder="email@example.com" aria-label="Email" value={person.email} onChange={(e) => setPerson({ ...person, email: e.target.value })} />
          <button type="submit" className={btn} disabled={!validNewPerson(person.name, person.email)}>Add person</button>
        </form>
        <label className="flex items-center gap-1 mb-2"><input type="checkbox" checked={showRetired} onChange={(e) => setShowRetired(e.target.checked)} />Show retired{retiredCount > 0 ? ` (${retiredCount})` : ''}</label>
        <table className="w-full"><tbody>
          {listed.map((p) => (
            <tr key={p.id} className="border-t border-slate-100 dark:border-slate-800">
              <td className="py-1">
                {rename?.id === p.id ? (
                  <span className="space-x-1">
                    <input className={input} aria-label="New display name" value={rename.name} onChange={(e) => setRename({ id: p.id, name: e.target.value })} />
                    <button className={btn} disabled={!rename.name.trim() || rename.name.trim().length > 256} onClick={() => act(async () => { await factoryApi.renamePrincipal(p.id, rename.name); setRename(null); })}>Save</button>
                    <button className={btn} onClick={() => setRename(null)}>Cancel</button>
                  </span>
                ) : (
                  <>
                    <span className="font-medium">{p.displayName || p.id}</span>{' '}
                    <span className="font-mono text-slate-500">{p.id}</span>{' '}
                    {p.retiredAt ? <RetiredBadge at={p.retiredAt} by={p.retiredBy ?? 'unknown'} /> : <button className={btn} onClick={() => setRename({ id: p.id, name: p.displayName ?? '' })}>Edit</button>}
                    {retiring === p.id && <RetireConfirmCard name={p.displayName || p.id} id={p.id} onConfirm={() => void actPlain(() => factoryApi.retirePrincipal(p.id), () => setForm((f) => clearRetiredSubject(f, p.id)), p.id)} onCancel={() => setRetiring(null)} />}
                  </>
                )}
              </td>
              <td>{(p.emails ?? []).join(', ')}</td>
              <td className="text-right space-x-1">
                {p.retiredAt ? <button className={btn} onClick={() => void actPlain(() => factoryApi.restorePrincipal(p.id))}>Restore</button> : <>
                <input className={input} placeholder="add email" value={email[p.id] ?? ''} onChange={(e) => setEmail({ ...email, [p.id]: e.target.value })} />
                <button className={btn} disabled={!email[p.id]} onClick={() => act(() => factoryApi.addPrincipalEmail(p.id, email[p.id]))}>Add</button>
                {validActAs(p.id) && <button className={btn} onClick={() => setActAs(p.id)}>Act as</button>}
                {p.id.startsWith('user:') && onSeeSessions && <button className={btn} onClick={() => onSeeSessions(p.id)}>See sessions</button>}
                {p.id.startsWith('user:') && <button className={btn} onClick={() => setSignOut({ owner: p.id, name: p.displayName || p.id })}>Sign out everywhere</button>}
                {p.id.startsWith('user:') && <button className={`${btn} text-red-700 dark:text-red-400`} onClick={() => setRetiring(p.id)}>Retire person</button>}
                </>}
              </td>
            </tr>
          ))}
        </tbody></table>
      </section>}
      {showRoles && <section className={box}>
        <h2 className="font-semibold mb-2">Access by person</h2>
        <form
          className="flex flex-wrap gap-2 mb-3 items-start"
          aria-label="Grant access"
          onSubmit={(e) => {
            e.preventDefault();
            if (!toCreate.length) return;
            void act(async () => {
              for (const g of toCreate) await factoryApi.createGrant(g.subject, g.role, g.scope);
              setForm({ ...form, agents: [] });
            });
          }}
        >
          <select className={input} aria-label="Person" value={form.subject} onChange={(e) => setForm({ ...form, subject: e.target.value })}>
            <option value="">Person…</option>
            {pickerPrincipals(principals).map((p) => <option key={p.id} value={p.id}>{p.displayName || p.id} ({p.id})</option>)}
          </select>
          <select className={input} aria-label="Scope" value={form.scope} onChange={(e) => { const scope = e.target.value as 'fleet' | 'agents'; setForm({ ...form, scope, role: scope === 'fleet' ? 'viewer' : 'member' }); }}>
            <option value="fleet">Fleet</option>
            <option value="agents">Agents</option>
          </select>
          <select className={input} aria-label="Role" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
            {(form.scope === 'fleet' ? FLEET_ROLES : AGENT_ROLES).map((r) => <option key={r} value={r}>{r}</option>)}
          </select>
          {form.scope === 'agents' && (
            <select className={input} aria-label="Agents" multiple size={Math.min(6, Math.max(2, agents.length))} value={form.agents} onChange={(e) => setForm({ ...form, agents: [...e.target.selectedOptions].map((o) => o.value) })}>
              {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          )}
          <button type="submit" className={btn} disabled={!toCreate.length}>Grant{toCreate.length > 1 ? ` (${toCreate.length})` : ''}</button>
        </form>
        <input className={`${input} mb-2 w-full`} placeholder="Search people, roles or agents" aria-label="Search access" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="space-y-2">
          {access.map((p) => (
            <div key={p.subject} className="border-t border-slate-100 dark:border-slate-800 pt-2">
              <div className="flex items-center justify-between">
                <div><span className="font-medium">{p.name}</span> <span className="font-mono text-slate-500">{p.subject}</span>{p.retired && <RetiredBadge at={p.retired.at} by={p.retired.by} />} <span className={p.noRole ? 'text-amber-700 dark:text-amber-400' : 'text-slate-500'}>{p.roleLabel}</span>{p.noRole && !p.retired && <button className={`${btn} ml-2`} onClick={() => setForm({ ...form, subject: p.subject, scope: 'fleet', role: 'viewer' })}>Grant a role</button>}</div>
                {p.subject.startsWith('user:') && !p.retired && <button className={`${btn} text-red-700 dark:text-red-400`} onClick={() => revokeAll(p.subject, p.name)}>Revoke all access</button>}
              </div>
              {p.fleet.length > 0 && (
                <div className="mt-1">Fleet: {p.fleet.map((f) => (
                  <span key={f.grantId} className="inline-flex items-center mr-2">{f.role}<button className="ml-1 text-slate-400 hover:text-red-600" aria-label={`Revoke ${f.role}`} onClick={() => setRoleRemoval({ grantId: f.grantId, who: p.name, what: `the ${f.role} role on the whole fleet` })}>×</button></span>
                ))}</div>
              )}
              {p.agents.map((r) => (
                <div key={r.role} className="mt-1">{r.role} on: {r.items.map((i) => (
                  <span key={i.grantId} className="inline-flex items-center mr-2">{i.name}<button className="ml-1 text-slate-400 hover:text-red-600" aria-label={`Revoke ${r.role} on ${i.name}`} onClick={() => setRoleRemoval({ grantId: i.grantId, who: p.name, what: `the ${r.role} role on ${i.name}` })}>×</button></span>
                ))}</div>
              ))}
              {p.other.map((o) => (
                <div key={o.grantId} className="mt-1">{o.role} on {o.scope}<button className="ml-1 text-slate-400 hover:text-red-600" aria-label={`Revoke ${o.role} on ${o.scope}`} onClick={() => setRoleRemoval({ grantId: o.grantId, who: p.name, what: `the ${o.role} role on ${o.scope}` })}>×</button></div>
              ))}
            </div>
          ))}
          {access.length === 0 && <p className="text-slate-500">No matching access.</p>}
        </div>
      </section>}
    </div>
  );
};
