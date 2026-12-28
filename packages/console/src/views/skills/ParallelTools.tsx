import React from 'react';

/** RT8: the tools the skill says may run at the same time, so whoever approves the version sees them. Nothing when it names none. */
export const ParallelTools: React.FC<{ names?: string[] }> = ({ names }) =>
  names?.length ? (
    <p className="text-[11px] text-slate-600 dark:text-slate-400">
      These read-only tools may run at the same time: <span className="font-mono font-semibold text-slate-800 dark:text-slate-200">{names.join(', ')}</span>
    </p>
  ) : null;
