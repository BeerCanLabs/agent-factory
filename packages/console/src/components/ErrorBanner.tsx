import React, { useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { friendlyError } from './friendly-error.js';

/**
 * TSK-522 (GAP-427): the one inline error banner. It shows friendlyError's sentence and next step, with the raw code
 * under a Details toggle. It replaces browser `alert()` and raw `err.message` text on every console screen.
 */
export const ErrorBanner: React.FC<{ error: unknown; onDismiss?: () => void; className?: string }> = ({ error, onDismiss, className = '' }) => {
  const [open, setOpen] = useState(false);
  if (error === null || error === undefined || error === '' || error === false) return null;
  const f = friendlyError(error);
  return (
    <div role="alert" className={`flex items-start gap-2 rounded-lg border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/30 px-3 py-2 text-xs text-rose-800 dark:text-rose-200 ${className}`}>
      <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
      <div className="flex-1 min-w-0">
        <p>
          <span className="font-semibold">{f.sentence}</span>
          {f.nextStep ? <span> {f.nextStep}</span> : null}
        </p>
        {f.details && f.details !== f.sentence ? (
          <>
            <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="mt-1 text-[11px] underline text-rose-700 dark:text-rose-300">
              {open ? 'Hide details' : 'Details'}
            </button>
            {open ? <p className="mt-1 font-mono text-[11px] break-all text-rose-700/80 dark:text-rose-300/80">{f.details}</p> : null}
          </>
        ) : null}
      </div>
      {onDismiss ? (
        <button type="button" onClick={onDismiss} aria-label="Dismiss" className="shrink-0 text-rose-600 dark:text-rose-300">
          <X className="w-3.5 h-3.5" />
        </button>
      ) : null}
    </div>
  );
};
