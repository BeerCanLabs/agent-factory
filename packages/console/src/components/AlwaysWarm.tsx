import React, { useEffect, useState } from 'react';
import type { AgentRecord } from '../api/types.js';
import { factoryApi, type WarmSettings } from '../api/client.js';
import { useAuth } from '../auth/CloudflareAuth.js';
import { holdsOn, isAdmin, isBuiltinAgent } from '../auth/privileges.js';
import { failed } from './friendly-error.js';
import { ErrorBanner } from './ErrorBanner.js';

/** RT7: what keeping one ready costs, in a sentence. An estimate, and said to be one. */
export const warmCostLine = (usd: number): string =>
  usd > 0 ? `Costs about $${usd} a month, whether or not it is used. This is an estimate from list prices and does not count against its budget.` : 'Costs nothing extra: it uses this computer.';

/** RT4: how long it took to start thinking, measured on its latest work. Undefined until there is something to say. */
export const warmSpeedLine = (s: WarmSettings['warm']['secondsToFirstModelCall']): string | undefined => {
  const parts = [
    ...(s.cold === undefined ? [] : [`${s.cold} seconds when it had to start up`]),
    ...(s.ready === undefined ? [] : [`${s.ready} seconds when it was ready`]),
  ];
  return parts.length ? `Measured on its latest work, it started thinking after ${parts.join(', and ')}.` : undefined;
};

/** RT7: the always-ready switch, with its cost beside it. Shown to people who may change this agent's settings. */
export const AlwaysWarm: React.FC<{ agent: Pick<AgentRecord, 'id' | 'name' | 'isBuiltin' | 'category'> }> = ({ agent }) => {
  const { whoami } = useAuth();
  const may = !isBuiltinAgent(agent) && (isAdmin(whoami) || holdsOn(whoami, 'agents.settings.set', agent.id));
  const [now, setNow] = useState<WarmSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (!may) return;
    let live = true;
    setNow(null);
    factoryApi.getWarmSettings(agent.id).then(
      (s) => live && setNow(s),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [agent.id, may]);

  if (!may || !now?.warm) return null;
  const { alwaysWarm: on, warm } = now;
  const change = async () => {
    setBusy(true);
    setError(null);
    try {
      setNow(await factoryApi.setAlwaysWarm(agent.id, !on));
    } catch (e) {
      setError(failed(`change this for ${agent.name}`, e));
    } finally {
      setBusy(false);
    }
  };
  const speed = warmSpeedLine(warm.secondsToFirstModelCall);
  return (
    <section data-always-warm={on ? 'on' : 'off'} className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 text-xs space-y-2">
      <label className="flex items-center gap-2 font-semibold text-slate-900 dark:text-white">
        <input type="checkbox" checked={on} disabled={busy || (!on && !warm.supported)} onChange={() => void change()} />
        Keep {agent.name} always ready
      </label>
      <p>{agent.name} answers sooner because it does not have to start up first. While it waits it uses no AI model.</p>
      {warm.supported ? <p data-warm-cost>{warmCostLine(warm.estMonthlyUsd)}</p> : <p>This factory cannot keep an agent ready.</p>}
      {speed && <p data-warm-speed>{speed}</p>}
      {on && (
        <p role="status">
          {warm.waiting ? `${agent.name} is ready now.` : `${agent.name} is not waiting right now. It gets ready again by itself unless it is paused, blocked, retired or out of budget.`}
        </p>
      )}
      {error !== null && <ErrorBanner error={error} />}
    </section>
  );
};
