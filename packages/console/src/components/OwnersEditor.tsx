import React, { useEffect, useState } from 'react';
import { CheckCircle, Users, X } from 'lucide-react';
import type { AgentRecord } from '../api/types.js';
import { factoryApi, type PrincipalView } from '../api/client.js';
import { useAuth } from '../auth/CloudflareAuth.js';
import { canonicalPrincipal, displayPrincipal } from '../api/principal.js';
import { failed } from './friendly-error.js';
import { ErrorBanner } from './ErrorBanner.js';

/** Canonical principal actor regex supporting canonical user:<id>, agent:<id>, token, service and legacy formats (the forms the factory's identity parser accepts). */
export const ACTOR_RE = /^(user|cloudflare|oidc|token|service|cloudflare-service|agent):\S+$/i;

/** Stored owners (legacy cloudflare:/oidc: spellings included) as shown and edited: canonical `user:<email>`, unique, sorted. */
export const ownersFromStored = (stored: readonly string[]): string[] => [...new Set(stored.map((o) => displayPrincipal(o)))].sort();

/**
 * What a save sends. An owner the admin did not touch (it still matches a stored entry once both are canonical) is sent
 * exactly as stored, so a legacy `cloudflare:` or opaque `oidc:` entry is never rewritten by an unrelated change. Only
 * owners the admin added or edited are canonicalised.
 */
export const ownersForSave = (owners: readonly string[], stored: readonly string[] = []): string[] => {
  const asStored = new Map<string, string>();
  for (const s of stored) if (!asStored.has(displayPrincipal(s))) asStored.set(displayPrincipal(s), s);
  return [...new Set(owners.map((o) => asStored.get(displayPrincipal(o)) ?? displayPrincipal(o)))].sort();
};

/** GAP-438 (#1378): how an owner is shown: the person's email or user name, without the `user:` id prefix. */
export const ownerLabel = (stored: string): string => displayPrincipal(stored).replace(/^user:/, '');

/** What a typed owner becomes: an email or a bare user name is a person (`user:`); anything with a prefix stays as typed. */
export const ownerFromInput = (typed: string): string => {
  const t = typed.trim();
  return canonicalPrincipal(t && !t.includes(':') && !t.includes('@') ? `user:${t}` : t);
};

/**
 * GAP-457 (#1417): how many owners the factory lets this agent have. The control plane's `PUT .../owners`
 * (`handleOwners` in packages/control-plane/src/config-store.ts) refuses a second owner for every agent: one content
 * owner for an agent of one person (D11, S2b), one named owner beside its lead for a team agent (#440). So the limit is
 * one, and the console offers Change owner instead of a second Add.
 */
export const ownerLimit = (_agent: Pick<AgentRecord, 'kind'>): number => 1;

/**
 * GAP-454 (#1413), GAP-457 (#1417): one plain sentence saying how many owners this agent can have and how to give it
 * to someone else, by its name. The rule shows before anything is tried, so no error is the first place it appears.
 */
export const ownersRule = (agent: Pick<AgentRecord, 'name' | 'kind'>): string =>
  (agent.kind ?? 'personal') === 'personal'
    ? `${agent.name} has one owner at a time. To give ${agent.name} to someone else, use Change owner.`
    : `${agent.name} is a team agent: its team lead answers for it, and it can have one named owner at a time. To give it to someone else, use Change owner.`;

/** A person the owner picker offers: their sign-in id, and how they are shown ("Sam (sam@example.com)"). */
export type OwnerChoice = { id: string; label: string };

/** GAP-457: the people an admin can pick as the new owner, by name, without the ones already owners. */
export const ownerChoices = (people: ReadonlyArray<PrincipalView>, current: readonly string[]): OwnerChoice[] => {
  const taken = new Set(current.map((o) => canonicalPrincipal(o)));
  return people
    .filter((p) => !p.retiredAt && !taken.has(canonicalPrincipal(p.id)))
    .map((p) => {
      const email = p.emails?.[0];
      const name = p.displayName?.trim() || email || ownerLabel(p.id);
      return { id: p.id, label: email && email !== name ? `${name} (${email})` : name };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
};

/** The owner rows. Every owner goes through displayPrincipal; nothing stored is rendered raw. */
export const OwnersList: React.FC<{ owners: readonly string[]; canEdit: boolean; busy?: boolean; onRemove?: (o: string) => void }> = ({ owners, canEdit, busy, onRemove }) => (
  <>
    {owners.length === 0 && <p className="text-xs text-slate-500">No owners.</p>}
    {owners.map((stored) => {
      const o = ownerLabel(stored);
      return (
        <div key={stored} className="flex items-center justify-between py-1.5 border-b border-slate-100 dark:border-slate-800/80 text-xs">
          <span className="text-slate-800 dark:text-slate-200">{o}</span>
          {canEdit && (
            <button
              onClick={() => onRemove?.(stored)}
              disabled={busy}
              aria-label={`Remove ${o}`}
              className="text-slate-400 hover:text-rose-500 disabled:opacity-50"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      );
    })}
  </>
);

/**
 * TSK-103: an agent's owners, as principal actors (`user:alice@example.com`). An owner is the person the agent
 * treats as its owner: the factory puts `isOwner` on their caller badge, which is what lets the cartridge answer them
 * (RBAC fails closed for anyone else). An admin sets them; each change is a new, ledgered configuration version.
 * GAP-457 (#1417): an agent has at most `ownerLimit` owners, so at the limit the card offers Change owner (pick a
 * person, press it, done) and never a second Add; below it, Add owner. Each press saves at once.
 */
export const OwnersEditor: React.FC<{
  agent: AgentRecord;
  canEdit: boolean;
  /** GAP-450 (d4): the stored owners after a save, so the agent page's owner badge changes at once. */
  onSaved?: (owners: string[]) => void;
  /** GAP-450 (d4): the agent page's latest action; when another part of the page acts, this card's message goes. */
  lastAction?: { by: string; n: number };
  /** Called as this card saves, so the page clears the other parts' messages. */
  onAction?: () => void;
}> = ({ agent, canEdit, onSaved, lastAction, onAction }) => {
  const { user } = useAuth();
  const [owners, setOwners] = useState<string[] | null>(null);
  const [people, setPeople] = useState<PrincipalView[] | null>(null);
  const [pick, setPick] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [savedText, setSavedText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setError(null);
    setSavedText(null);
    setOwners(null);
    setPick('');
    factoryApi
      .getOwners(agent.id)
      .then((stored) => setOwners(ownersFromStored(stored.length ? stored : agent.kind !== 'team' && agent.activeOwnerPrincipalId ? [agent.activeOwnerPrincipalId] : [])))
      .catch((e) => setError(failed('load the owners', e)));
  }, [agent.id]);

  // GAP-457: the people to pick from. Listing people is an admin's read; anyone else, or a failed read, types an email.
  useEffect(() => {
    if (!canEdit) return;
    let live = true;
    factoryApi
      .listPrincipals()
      .then((r) => live && setPeople(Array.isArray(r?.principals) ? r.principals : null))
      .catch(() => live && setPeople(null));
    return () => {
      live = false;
    };
  }, [canEdit]);

  useEffect(() => {
    if (lastAction && lastAction.by !== 'owners') setSavedText(null);
  }, [lastAction?.n]);

  const nameOf = (owner: string): string => {
    const hit = people?.find((p) => canonicalPrincipal(p.id) === canonicalPrincipal(owner));
    return hit?.displayName?.trim() || hit?.emails?.[0] || ownerLabel(owner);
  };

  const write = async (next: string[], done: string) => {
    onAction?.();
    setSavedText(null);
    setBusy(true);
    setError(null);
    try {
      const stored = await factoryApi.setOwners(agent.id, ownersForSave(next), `console: owners of ${agent.id} set by ${user.email || 'admin'}`);
      setOwners(ownersFromStored(stored));
      setPick('');
      setSavedText(`${done} Saved at ${new Date().toLocaleTimeString()}.`);
      onSaved?.(stored);
    } catch (e) {
      setError(failed('save the owner', e));
    } finally {
      setBusy(false);
    }
  };

  const card = 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-3 shadow-sm';
  const hint = 'text-xs text-slate-500 dark:text-slate-400';

  if (owners === null && !error) return <div className={hint}>Loading owners…</div>;

  const list = owners ?? [];
  const limit = ownerLimit(agent);
  const atLimit = list.length >= limit;
  // At the limit the one control replaces the owner (Change owner); below it, it adds one (Add owner).
  const replacing = atLimit && limit === 1;
  const canPick = !atLimit || replacing;
  const choices = people ? ownerChoices(people, list) : null;
  const chosen = choices ? pick : ownerFromInput(pick);
  const valid = Boolean(chosen) && ACTOR_RE.test(chosen);
  const actionLabel = replacing ? 'Change owner' : 'Add owner';
  const submit = () => {
    if (!valid) {
      setError("Pick a person, or type the new owner's email or user name, such as alice@example.com.");
      return;
    }
    const next = replacing ? [chosen] : [...list, chosen];
    void write(next, `${nameOf(chosen)} now ${replacing ? 'owns' : 'is an owner of'} ${agent.name}.`);
  };

  return (
    <div className="space-y-4">
      <div className="flex items-start space-x-2 text-xs text-slate-600 dark:text-slate-300">
        <Users className="w-4 h-4 text-emerald-500 shrink-0" />
        <p>
          The owner gets full access to {agent.name}: on every message the owner sends, the factory tells {agent.name} it
          comes from its owner. Anyone else who talks to {agent.name} gets only what it offers everyone. With no owner,
          nobody gets owner access.
          {!canEdit && ' Only an admin can change the owner.'}
          {' '}
          <span data-owners-rule>{ownersRule(agent)}</span>
        </p>
      </div>

      <div className={card}>
        <h4 className="text-sm font-bold text-slate-900 dark:text-white">{limit === 1 ? 'Owner' : 'Owners'}</h4>
        {list.length === 0 && <p className="text-xs text-slate-500" data-owner-none>{agent.name} has no owner yet.</p>}
        {list.map((stored) => (
          <div key={stored} data-owner-row={stored} className="flex items-center justify-between py-1.5 border-b border-slate-100 dark:border-slate-800/80 text-xs">
            <span className="text-slate-800 dark:text-slate-200">{nameOf(stored)}</span>
            {canEdit && (
              <button
                onClick={() => void write(list.filter((x) => x !== stored), `${agent.name} has no owner now.`)}
                disabled={busy}
                aria-label={`Remove ${nameOf(stored)} as owner`}
                className="text-slate-400 hover:text-rose-500 disabled:opacity-50"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        ))}

        {canEdit && canPick && (
          <div className="flex flex-wrap items-center gap-2 pt-2 text-xs" data-owner-picker={replacing ? 'change' : 'add'}>
            <span className="font-semibold text-slate-700 dark:text-slate-300">{replacing ? 'New owner' : 'Add an owner'}</span>
            {choices ? (
              <select
                value={pick}
                onChange={(e) => setPick(e.target.value)}
                aria-label={replacing ? 'New owner' : 'Owner to add'}
                className="flex-1 min-w-[16rem] rounded border border-slate-300 dark:border-slate-700 bg-transparent px-2 py-1"
              >
                <option value="">Pick a person</option>
                {choices.map((c) => (
                  <option key={c.id} value={c.id}>{c.label}</option>
                ))}
              </select>
            ) : (
              <input
                value={pick}
                onChange={(e) => setPick(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && submit()}
                placeholder="alice@example.com"
                aria-label="Owner's email or user name"
                className="flex-1 min-w-[16rem] rounded border border-slate-300 dark:border-slate-700 bg-transparent px-2 py-1"
              />
            )}
            <button onClick={submit} disabled={busy || !pick.trim()} data-owner-action={replacing ? 'change' : 'add'} className="px-3 py-1 rounded bg-emerald-600 text-white font-semibold disabled:opacity-50">
              {busy ? 'Saving…' : actionLabel}
            </button>
          </div>
        )}
        {canEdit && choices && choices.length === 0 && canPick && <p className={hint}>Nobody else is signed up yet. Add people on the People page first.</p>}
      </div>

      {error ? <ErrorBanner error={error} /> : null}
      {savedText && !error && (
        <div data-owners-saved className="flex items-center space-x-2 text-xs text-emerald-600 dark:text-emerald-400">
          <CheckCircle className="w-4 h-4" />
          <span>{savedText}</span>
        </div>
      )}
    </div>
  );
};
