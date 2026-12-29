import React from 'react';

/**
 * Shared collapsed disclosure (console-declutter slice 4). Closed by default; the summary is a label
 * and an optional count; the body opens in place. Used for long reference lists so each page's main
 * content stays on the first screen.
 */
export const Disclosure: React.FC<{
  label: string;
  count?: string | number;
  children: React.ReactNode;
  /** Tests and rare cases that must start open. Default is closed. */
  defaultOpen?: boolean;
  /** When set, the parent owns open/closed so a later request can reopen it after the person closed it. */
  open?: boolean;
  /** Called when the person opens or closes the disclosure. */
  onToggle?: (open: boolean) => void;
  testId?: string;
  className?: string;
  summaryClassName?: string;
}> = ({ label, count, children, defaultOpen = false, open, onToggle, testId, className, summaryClassName }) => {
  const text = count === undefined || count === '' ? label : `${label} (${count})`;
  return (
    <details
      className={className ?? 'rounded-xl border border-slate-200 dark:border-slate-800 p-3 text-xs'}
      data-disclosure={label}
      data-testid={testId}
      {...(open !== undefined ? { open } : defaultOpen ? { open: true } : {})}
      onToggle={onToggle ? (event) => onToggle(event.currentTarget.open) : undefined}
    >
      <summary className={summaryClassName ?? 'cursor-pointer font-semibold text-slate-700 dark:text-slate-300'}>{text}</summary>
      <div className="mt-2">{children}</div>
    </details>
  );
};
