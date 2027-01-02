import React from 'react';

/**
 * TSK-522 (GAP-427): what a screen shows when it has nothing to show, so the main area is never blank.
 * `action` is an optional next step: a button label and what it does, or any node (a link).
 */
export const EmptyState: React.FC<{
  title: string;
  body?: React.ReactNode;
  action?: { label: string; onClick: () => void } | React.ReactNode;
}> = ({ title, body, action }) => {
  const isButton = !!action && typeof action === 'object' && 'label' in (action as object) && 'onClick' in (action as object);
  return (
    <div data-empty-state className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-10 text-center text-xs text-slate-500">
      <p className="font-semibold text-sm text-slate-700 dark:text-slate-300">{title}</p>
      {body ? <div className="text-slate-500 text-[11px] mt-1">{body}</div> : null}
      {action ? (
        <div className="mt-3">
          {isButton ? (
            <button
              type="button"
              onClick={(action as { onClick: () => void }).onClick}
              className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold"
            >
              {(action as { label: string }).label}
            </button>
          ) : (
            (action as React.ReactNode)
          )}
        </div>
      ) : null}
    </div>
  );
};
