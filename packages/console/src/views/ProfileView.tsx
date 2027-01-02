import React, { useEffect, useState } from 'react';
import { ApiError, factoryApi } from '../api/client.js';
import { IDENTITY_PROVIDERS, type IdentityProvider } from '../api/types.js';
import { OPTIONAL_PROVIDERS, PROVIDER_LABELS, addRefusal, channelsNotice, confirmUnlinkText, profileRows, withoutLink, type ProfileLink } from './profile-model.js';
import { failed } from '../components/friendly-error.js';
import { ErrorBanner } from '../components/ErrorBanner.js';
import { screenTitle } from '../copy/screen-names.js';

const btn = 'px-2 py-1 rounded border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 transition';

/** ORDER (#1256): said when no channel is set up. An admin also gets a link to the channel setup step. */
export const NoChannelsNotice: React.FC<{ channels: ReadonlyArray<string> | null; isAdmin: boolean; onOpenChannelSetup?: () => void }> = ({ channels, isAdmin, onOpenChannelSetup }) => {
  const n = channelsNotice(channels, isAdmin);
  if (!n) return null;
  return (
    <p role="status" data-testid="no-channels" className="text-amber-600">
      {n.text}
      {n.adminLink && onOpenChannelSetup ? (
        <>
          . <button className="underline" onClick={onOpenChannelSetup}>Set up a channel</button>
        </>
      ) : (
        '.'
      )}
    </p>
  );
};

/** E6-S4: the signed-in person's own linked channels. */
export const ProfileView: React.FC<{
  isAdmin?: boolean;
  onOpenChannelSetup?: () => void;
  onOpenChannels?: () => void;
  /** GAP-438: a person's own API keys and sessions, for someone whose menu has no Security item. */
  onOpenKeys?: () => void;
  /** GAP-438: a person's own AI plan, for someone whose menu has no AI subscriptions item. */
  onOpenOwnPlan?: () => void;
}> = ({ isAdmin = false, onOpenChannelSetup, onOpenChannels, onOpenKeys, onOpenOwnPlan }) => {
  const [links, setLinks] = useState<ProfileLink[]>([]);
  const [channels, setChannels] = useState<string[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState('');
  const [provider, setProvider] = useState<IdentityProvider>('discord');
  const [id, setId] = useState('');

  const load = async () => {
    try {
      const read = await factoryApi.readMyIdentities();
      setLinks(read.identities);
      setChannels(read.channels);
    } catch (e) {
      setError(failed('load your linked channels', e));
    }
  };
  useEffect(() => void load(), []);

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice('');
    try {
      await factoryApi.addMyIdentity(provider, id.trim());
      setId('');
      await load();
    } catch (err) {
      if (err instanceof ApiError) setNotice(addRefusal(provider, err.status, err.body?.error));
      else setError(failed('link the channel', err));
    }
  };

  const unlink = async (row: ReturnType<typeof profileRows>[number]) => {
    if (!window.confirm(confirmUnlinkText(row))) return;
    setError(null);
    try {
      await factoryApi.unlinkMyIdentity(row.provider, row.id);
      setLinks((cur) => withoutLink(cur, row.provider, row.id));
    } catch (err) {
      setError(failed('unlink the channel', err));
    }
  };

  return (
    <div className="space-y-4 text-sm">
      <h2 className="text-lg font-semibold">{screenTitle('profile')}</h2>
      {error ? <ErrorBanner error={error} /> : null}
      <section aria-label="Linked channels">
        <h3 className="font-medium mb-2">Linked channels</h3>
        <ul className="space-y-1">
          {profileRows(links).map((row) => (
            <li key={row.key} className="flex items-center gap-2">
              <span className="font-medium">{row.label}</span>
              <span className="text-slate-500">{row.id}</span>
              {row.badge && <span className="text-[11px] px-1.5 rounded bg-slate-200 dark:bg-slate-800">{row.badge}</span>}
              {row.canUnlink && (
                <button className={btn} onClick={() => void unlink(row)}>
                  Unlink
                </button>
              )}
            </li>
          ))}
          {links.length === 0 && <li className="text-slate-500">No linked channels.</li>}
        </ul>
        {onOpenChannels && profileRows(links).every((r) => r.builtIn) && (
          <p className="mt-2 text-xs text-slate-500" data-testid="profile-channels-link">
            No channel to link to yet? An admin sets them up on the{' '}
            <button className="underline" onClick={onOpenChannels}>Channels screen</button>.
          </p>
        )}
      </section>
      <NoChannelsNotice channels={channels} isAdmin={isAdmin} onOpenChannelSetup={onOpenChannelSetup} />
      <form onSubmit={add} className="flex items-center gap-2" aria-label="Add a channel">
        <select value={provider} onChange={(e) => setProvider(e.target.value as IdentityProvider)} className="border rounded px-1 py-1 bg-transparent">
          {OPTIONAL_PROVIDERS.filter((p) => (IDENTITY_PROVIDERS as readonly string[]).includes(p)).map((p) => (
            <option key={p} value={p}>
              {PROVIDER_LABELS[p]}
            </option>
          ))}
        </select>
        <input value={id} onChange={(e) => setId(e.target.value)} placeholder="Your id on that channel" className="border rounded px-2 py-1 bg-transparent" />
        <button className={btn} type="submit" disabled={!id.trim()}>
          Add
        </button>
      </form>
      {notice && <p role="status" className="text-amber-600">{notice}</p>}
      {(onOpenKeys || onOpenOwnPlan) && (
        <section aria-label="Your sign-in and AI plan" data-testid="profile-own-tools" className="space-y-1">
          <h3 className="font-medium">Your sign-in and AI plan</h3>
          {onOpenKeys && (
            <p>
              <button className="underline" onClick={onOpenKeys}>Your API keys and sessions</button>: keys that sign in as you from scripts and tools, and where you are signed in.
            </p>
          )}
          {onOpenOwnPlan && (
            <p>
              <button className="underline" onClick={onOpenOwnPlan}>Connect your own AI plan</button>: use a model plan you pay for with your agents.
            </p>
          )}
        </section>
      )}
    </div>
  );
};
