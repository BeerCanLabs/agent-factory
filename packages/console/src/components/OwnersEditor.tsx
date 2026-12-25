import React, { useEffect, useState } from 'react';
import { CheckCircle, UserPlus, Users, X } from 'lucide-react';
import type { AgentRecord } from '../api/types.js';
import { factoryApi } from '../api/client.js';
import { useAuth } from '../auth/CloudflareAuth.js';
import { canonicalPrincipal, displayPrincipal } from '../api/principal.js';
import { failed } from './friendly-error.js';
import { ErrorBanner } from './ErrorBanner.js';

const MAX_OWNERS = 10;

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
 * GAP-454 (#1413): one plain sentence saying whether this agent has one owner or can have several, by its name. The
 * factory keeps a personal agent to one owner (D11) and a team agent to at most MAX_OWNERS.
 */
export const ownersRule = (agent: Pick<AgentRecord, 'name' | 'kind'>): string =>
  (agent.kind ?? 'personal') === 'personal'
    ? `${agent.name} has one owner. To give ${agent.name} to someone else, remove its owner and add theirs.`
    : `${agent.name} is a team agent: it can have several owners, up to ${MAX_OWNERS}.`;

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
  const [saved, setSaved] = useState<string[] | null>(null);
  const [owners, setOwners] = useState<string[]>([]);
  const [rawStored, setRawStored] = useState<string[]>([]);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = (stored: string[]) => {
    const list = ownersFromStored(stored);
    setRawStored(stored);
    setSaved(list);
    setOwners(list);
  };

  useEffect(() => {
    setError(null);
    setSavedAt(null);
    setSaved(null);
    factoryApi.getOwners(agent.id).then(load).catch((e) => setError(failed('load the owners', e)));
  }, [agent.id]);

  useEffect(() => {
    if (lastAction && lastAction.by !== 'owners') setSavedAt(null);
  }, [lastAction?.n]);

  // The actor the factory knows this signed-in person by (from /api/auth/me), for the "add me" shortcut.
  const myActor = canonicalPrincipal(user.actor);

  const add = (raw: string) => {
    const actor = ownerFromInput(raw);
    if (!actor) return;
    if (!ACTOR_RE.test(actor)) {
      setError("Type the owner's email or user name, such as alice@example.com.");
      return;
    }
    if (owners.length >= MAX_OWNERS) {
      setError(`An agent has at most ${MAX_OWNERS} owners.`);
      return;
    }
    setError(null);
    if (!owners.includes(actor)) setOwners([...owners, actor].sort());
    setDraft('');
  };

  const dirty = saved !== null && JSON.stringify([...owners].sort()) !== JSON.stringify([...saved].sort());

  const save = async () => {
    onAction?.();
    setSavedAt(null);
    setBusy(true);
    setError(null);
    try {
      const stored = await factoryApi.setOwners(agent.id, ownersForSave(owners, rawStored), `console: owners of ${agent.id} set by ${user.email || 'admin'}`);
      load(stored);
      setSavedAt(new Date().toLocaleTimeString());
      onSaved?.(stored);
    } catch (e) {
      setError(failed('save the owners', e));
    } finally {
      setBusy(false);
    }
  };

  const card = 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-3 shadow-sm';
  const hint = 'text-xs text-slate-500 dark:text-slate-400';

  if (saved === null && !error) return <div className={hint}>Loading owners…</div>;

  return (
    <div className="space-y-4">
      <div className="flex items-start space-x-2 text-xs text-slate-600 dark:text-slate-300">
        <Users className="w-4 h-4 text-emerald-500 shrink-0" />
        <p>
          Owners get full access to {agent.name}: on every message an owner sends, the factory tells {agent.name} it comes from
          its owner. Anyone else who talks to {agent.name} gets only what it offers everyone. With no owners, nobody gets owner
          access.
          {!canEdit && ' Only an admin can change owners.'}
          {' '}
          <span data-owners-rule>{ownersRule(agent)}</span>
        </p>
      </div>

      <div className={card}>
        <h4 className="text-sm font-bold text-slate-900 dark:text-white">Owners</h4>
        <OwnersList owners={owners} canEdit={canEdit} busy={busy} onRemove={(o) => setOwners(owners.filter((x) => x !== o))} />

        {canEdit && (
          <div className="flex flex-wrap items-center gap-2 pt-2 text-xs">
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && add(draft)}
              placeholder="alice@example.com"
              aria-label="Owner's email or user name"
              className="flex-1 min-w-[16rem] rounded border border-slate-300 dark:border-slate-700 bg-transparent px-2 py-1"
            />
            <button onClick={() => add(draft)} disabled={busy || !draft.trim()} className="px-3 py-1 rounded border border-slate-300 dark:border-slate-700 font-semibold disabled:opacity-50">
              Add
            </button>
            {myActor && !owners.includes(myActor) && (
              <button onClick={() => add(myActor)} disabled={busy} className="flex items-center space-x-1 px-3 py-1 rounded border border-emerald-500 text-emerald-600 dark:text-emerald-400 font-semibold disabled:opacity-50">
                <UserPlus className="w-3.5 h-3.5" />
                <span>Add me</span>
              </button>
            )}
          </div>
        )}
      </div>

      {error ? <ErrorBanner error={error} /> : null}
      {savedAt && !error && !dirty && (
        <div data-owners-saved className="flex items-center space-x-2 text-xs text-emerald-600 dark:text-emerald-400">
          <CheckCircle className="w-4 h-4" />
          <span>Saved at {savedAt}.</span>
        </div>
      )}
      {canEdit && (
        <div className="flex items-center space-x-2">
          <button onClick={save} disabled={busy || !dirty} className="px-4 py-1.5 rounded bg-emerald-600 text-white text-xs font-semibold disabled:opacity-50">
            {busy ? 'Saving…' : 'Save owners'}
          </button>
          {dirty && !busy && (
            <button onClick={() => setOwners(saved ?? [])} className="px-3 py-1.5 rounded text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200">
              Discard changes
            </button>
          )}
        </div>
      )}
    </div>
  );
};
