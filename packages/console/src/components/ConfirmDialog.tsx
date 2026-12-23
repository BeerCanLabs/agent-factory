import React, { useState } from 'react';
import { Dialog } from './Dialog.js';

/**
 * Asks before a destructive action (GAP-425). The body says, in plain words, what stops working. With `typeToConfirm`
 * the confirm button stays disabled until that exact text is typed. Cancel calls nothing.
 */
export const ConfirmDialog: React.FC<{
  title: string;
  confirmLabel: string;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
  typeToConfirm?: string;
  children: React.ReactNode;
}> = ({ title, confirmLabel, onConfirm, onCancel, typeToConfirm, children }) => {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const ready = !typeToConfirm || typed.trim() === typeToConfirm;
  const confirm = async () => {
    if (!ready || busy) return;
    setBusy(true);
    try {
      await onConfirm();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={title}
      tone="danger"
      busy={busy}
      onClose={onCancel}
      footer={
        <>
          <button
            type="button"
            data-autofocus
            onClick={onCancel}
            disabled={busy}
            className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
          >
            Cancel
          </button>
          <button
            type="button"
            data-confirm-action
            onClick={() => void confirm()}
            disabled={!ready || busy}
            className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-semibold disabled:opacity-40"
          >
            {confirmLabel}
          </button>
        </>
      }
    >
      <div data-confirm-consequence>{children}</div>
      {typeToConfirm && (
        <label className="block space-y-1">
          <span>
            Type <strong className="font-mono">{typeToConfirm}</strong> to confirm.
          </span>
          <input
            type="text"
            data-confirm-type
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            className="w-full bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-rose-500"
          />
        </label>
      )}
    </Dialog>
  );
};
