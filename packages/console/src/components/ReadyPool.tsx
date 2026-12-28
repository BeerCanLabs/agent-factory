import React, { useEffect, useState } from 'react';
import { factoryApi, type ReadyPoolView } from '../api/client.js';
import { useAuth } from '../auth/CloudflareAuth.js';
import { isAdmin } from '../auth/privileges.js';
import { failed } from './friendly-error.js';
import { ErrorBanner } from './ErrorBanner.js';

/** SK4: what keeping `size` ready costs. An estimate, and said to be one. */
export const poolCostLine = (each: number, size: number): string =>
  each > 0 ? `Costs about $${each * size} a month at this number, whether or not they are used. This is an estimate from list prices.` : 'Costs nothing extra: it uses this computer.';

/** RT4: how long agents took to start thinking, from a cold start and from here. */
export const poolSpeedLine = (s: ReadyPoolView['secondsToFirstModelCall']): string | undefined => {
  const parts = [...(s.cold === undefined ? [] : [`${s.cold} seconds when they had to start up`]), ...(s.ready === undefined ? [] : [`${s.ready} seconds when a place was ready`])];
  return parts.length ? `Measured on their latest work, agents started thinking after ${parts.join(', and ')}.` : undefined;
};

/** SK4: the ready pool's switch and number. Only a factory admin sees it. */
export const ReadyPool: React.FC = () => {
  const { whoami } = useAuth();
  const may = isAdmin(whoami);
  const [now, setNow] = useState<ReadyPoolView | null>(null);
  const [size, setSize] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (!may) return;
    let live = true;
    factoryApi.getReadyPool().then(
      (v) => {
        if (!live || typeof v?.size !== 'number') return;
        setNow(v);
        setSize(String(v.size));
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [may]);

  if (!may || !now) return null;
  const wanted = Number(size);
  const fits = Number.isInteger(wanted) && wanted >= 1 && wanted <= now.maxSize;
  const save = async (change: { enabled?: boolean; size?: number }) => {
    setBusy(true);
    setError(null);
    try {
      const v = await factoryApi.setReadyPool(change);
      setNow(v);
      setSize(String(v.size));
    } catch (e) {
      setError(failed('change this', e));
    } finally {
      setBusy(false);
    }
  };
  const speed = poolSpeedLine(now.secondsToFirstModelCall);
  return (
    <section data-ready-pool={now.enabled ? 'on' : 'off'} className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 text-xs space-y-2">
      <label className="flex items-center gap-2 font-semibold text-slate-900 dark:text-white">
        <input type="checkbox" checked={now.enabled} disabled={busy || (!now.enabled && !now.supported)} onChange={() => void save({ enabled: !now.enabled })} />
        Keep places ready for agents
      </label>
      <p>An agent that finds a ready place answers sooner. A place belongs to no agent until one needs it, serves it once, and is then replaced. An agent built from its own code cannot use these: turn on Always ready for it instead.</p>
      {now.supported ? (
        <>
          <form
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (fits) void save({ size: wanted });
            }}
          >
            <label className="flex items-center gap-2">
              How many
              <input type="number" min={1} max={now.maxSize} value={size} onChange={(e) => setSize(e.target.value)} className="w-16 rounded border border-slate-300 dark:border-slate-700 bg-transparent px-2 py-1" />
            </label>
            <button type="submit" disabled={busy || !fits || wanted === now.size} className="px-2 py-1 rounded font-semibold bg-indigo-600 text-white disabled:opacity-50">
              Save
            </button>
          </form>
          <p data-pool-cost>{poolCostLine(now.estMonthlyUsdPerContainer, fits ? wanted : now.size)}</p>
        </>
      ) : (
        <p>This factory cannot keep places ready.</p>
      )}
      {speed && <p data-pool-speed>{speed}</p>}
      {now.enabled && <p role="status">{`${now.waiting} ready now${now.starting ? `, ${now.starting} getting ready` : ''}.`}</p>}
      {error !== null && <ErrorBanner error={error} />}
    </section>
  );
};
