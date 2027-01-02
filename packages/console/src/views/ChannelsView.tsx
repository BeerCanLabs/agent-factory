import React, { useCallback, useEffect, useState } from 'react';
import { factoryApi } from '../api/client.js';
import {
  CHANNEL_KINDS,
  EMPTY_TEXT,
  KIND_LABELS,
  confirmRemoveText,
  emptyForm,
  failureText,
  formProblem,
  byDisplayName,
  testMessage,
  type ChannelForm,
  type ChannelKind,
  type ChannelRow,
  type ChannelsClient,
} from './channels-model.js';
import { screenTitle } from '../copy/screen-names.js';

const btn = 'px-2 py-1 rounded border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 transition';
const dangerBtn = 'px-2 py-1 rounded border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/60 disabled:opacity-50 transition';
const input = 'w-full px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950';

/** The drawn screen. Pure, so a test can render each state. */
export const ChannelsPanel: React.FC<{
  channels: ChannelRow[] | null;
  adding?: boolean;
  form?: ChannelForm;
  onForm?: (f: ChannelForm) => void;
  onStartAdd?: () => void;
  onCancelAdd?: () => void;
  onSubmit?: () => void;
  onTest?: (c: ChannelRow) => void;
  removing?: ChannelRow | null;
  onAskRemove?: (c: ChannelRow | null) => void;
  onConfirmRemove?: () => void;
  results?: Record<string, string>;
  error?: string;
  busy?: boolean;
}> = ({ channels, adding = false, form = emptyForm(), onForm, onStartAdd, onCancelAdd, onSubmit, onTest, removing = null, onAskRemove, onConfirmRemove, results = {}, error, busy }) => (
  <div className="space-y-4 text-sm" data-testid="channels-view">
    <h2 className="text-lg font-semibold">{screenTitle('channels')}</h2>
    <p className="text-xs text-slate-500">A channel is where agents talk to people, such as Slack or Discord. Name a credential already stored in the vault; its value is never shown here.</p>
    {error && <p role="alert" className="text-rose-600">{error}</p>}
    {channels === null && !error && <p className="text-slate-500">Loading channels...</p>}
    {channels !== null && channels.length === 0 && (
      <p data-testid="channels-empty" className="text-slate-500">{EMPTY_TEXT}</p>
    )}
    {channels !== null && channels.length > 0 && (
      <ul className="space-y-2" aria-label="Channels">
        {byDisplayName(channels).map((c) => (
          <li key={c.id} className="flex flex-wrap items-center gap-2" data-channel={c.id}>
            <span className="font-medium">{c.displayName}</span>
            <span className="text-slate-500">{KIND_LABELS[c.kind]}</span>
            <span className="text-slate-500">credential: <code>{c.credentialRef}</code></span>
            <button className={btn} disabled={busy} onClick={() => onTest?.(c)}>Test</button>
            <button className={dangerBtn} disabled={busy} onClick={() => onAskRemove?.(c)}>Remove</button>
            {results[c.id] && <span role="status" data-testid={`channel-result-${c.id}`}>{results[c.id]}</span>}
          </li>
        ))}
      </ul>
    )}
    {removing && (
      <div role="alertdialog" aria-label="Remove channel" className="rounded border border-rose-300 dark:border-rose-800 p-3 max-w-xl" data-testid="channel-remove-confirm">
        <p>{confirmRemoveText(removing)}</p>
        <div className="mt-2 flex gap-2">
          <button className={dangerBtn} disabled={busy} onClick={onConfirmRemove}>Remove channel</button>
          <button className={btn} onClick={() => onAskRemove?.(null)}>Keep it</button>
        </div>
      </div>
    )}
    {channels !== null && !adding && (
      <button className={btn} onClick={onStartAdd}>Add channel</button>
    )}
    {adding && (
      <form
        aria-label="Add a channel"
        className="space-y-2 max-w-md"
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit?.();
        }}
      >
        <label className="block">Kind
          <select className={input} value={form.kind} onChange={(e) => onForm?.({ ...form, kind: e.target.value as ChannelKind })}>
            {CHANNEL_KINDS.map((k) => <option key={k} value={k}>{KIND_LABELS[k]}</option>)}
          </select>
        </label>
        <label className="block">Display name
          <input className={input} value={form.displayName} onChange={(e) => onForm?.({ ...form, displayName: e.target.value })} />
        </label>
        <label className="block">Credential reference
          <input className={input} type="text" autoComplete="off" placeholder="SLACK_BOT_TOKEN" value={form.credentialRef} onChange={(e) => onForm?.({ ...form, credentialRef: e.target.value })} />
        </label>
        <p className="text-xs text-slate-500">This is the name of a stored credential, not the secret. Store the token in Credentials and Vault first.</p>
        <div className="flex gap-2">
          <button className={btn} type="submit" disabled={busy}>Add</button>
          <button className={btn} type="button" onClick={onCancelAdd}>Cancel</button>
        </div>
      </form>
    )}
  </div>
);

/** CH-CONSOLE: an admin sets up, tests and removes channels. The client is a prop so tests can pass a fake. */
export const ChannelsView: React.FC<{ client?: ChannelsClient; onChanged?: (count: number) => void }> = ({ client = factoryApi, onChanged }) => {
  const [channels, setChannels] = useState<ChannelRow[] | null>(null);
  const [error, setError] = useState('');
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState<ChannelForm>(emptyForm());
  const [removing, setRemoving] = useState<ChannelRow | null>(null);
  const [results, setResults] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const rows = await client.listChannels();
      setChannels(rows);
      onChanged?.(rows.length);
    } catch (e) {
      setError(failureText(e as { status?: number; message?: string }));
    }
  }, [client, onChanged]);
  useEffect(() => void load(), [load]);

  const guard = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(failureText(e as { status?: number; message?: string; body?: Record<string, unknown> | null }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ChannelsPanel
      channels={channels}
      adding={adding}
      form={form}
      onForm={setForm}
      onStartAdd={() => setAdding(true)}
      onCancelAdd={() => { setAdding(false); setForm(emptyForm()); }}
      onSubmit={() => {
        const problem = formProblem(form);
        if (problem) return setError(problem);
        void guard(async () => {
          await client.addChannel({ kind: form.kind, displayName: form.displayName.trim(), credentialRef: form.credentialRef.trim() });
          setForm(emptyForm()); // the reference is cleared as soon as it is sent
          setAdding(false);
          await load();
        });
      }}
      onTest={(c) =>
        void guard(async () => {
          const r = await client.testChannel(c.id);
          setResults((cur) => ({ ...cur, [c.id]: testMessage(c.displayName, r) }));
        })
      }
      removing={removing}
      onAskRemove={setRemoving}
      onConfirmRemove={() => {
        const c = removing;
        if (!c) return;
        void guard(async () => {
          await client.removeChannel(c.id);
          setRemoving(null);
          setResults(({ [c.id]: _gone, ...rest }) => rest);
          await load();
        });
      }}
      results={results}
      error={error}
      busy={busy}
    />
  );
};
