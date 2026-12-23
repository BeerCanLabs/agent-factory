import React from 'react';

/** Slice 4 (TSK-528): the tab row of a merged screen (People, Security). Only the tabs passed in are shown. */
export function ScreenTabs<T extends string>({ tabs, active, onSelect, label }: { tabs: ReadonlyArray<{ id: T; label: string; note?: string }>; active: T; onSelect: (id: T) => void; label: string }) {
  return (
    <div role="tablist" aria-label={label} className="border-b border-slate-200 dark:border-slate-800 flex flex-wrap gap-1 text-xs font-semibold" data-testid="screen-tabs">
      {tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          aria-selected={t.id === active}
          data-tab={t.id}
          onClick={() => onSelect(t.id)}
          className={`px-4 py-2.5 border-b-2 transition ${
            t.id === active
              ? 'border-indigo-500 text-indigo-700 dark:text-indigo-300'
              : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
          }`}
        >
          {t.label}
          {t.note ? <span className="ml-1 text-[10px] font-normal text-slate-400">{t.note}</span> : null}
        </button>
      ))}
    </div>
  );
}
