import React, { useState } from 'react';
import type { AgentRecord } from '../api/types.js';
import { factoryApi } from '../api/client.js';
import { useAuth } from '../auth/CloudflareAuth.js';
import { usePermissions } from '../auth/usePermissions.js';
import { mayOnAgent } from '../auth/privileges.js';
import { Dialog } from './Dialog.js';
import { ErrorBanner } from './ErrorBanner.js';
import { failed } from './friendly-error.js';
import { BUDGET_PERIODS, budgetAmountProblem, saveBudget, startingPeriod, type BudgetPeriod } from './budget-model.js';
import { budgetLine, formatSpend, hasBudget } from './spend-model.js';

/** Whether this person may set this agent's budget: an admin, or whoami says they hold it on the agent (GAP-438 helper). */
export function useMaySetBudget(): (agent: Pick<AgentRecord, 'id' | 'isBuiltin' | 'category' | 'budgetExempt'>) => boolean {
  const permissions = usePermissions();
  const { whoami } = useAuth();
  return (agent) =>
    !(agent.isBuiltin || agent.category === 'builtin' || agent.budgetExempt) &&
    Boolean(permissions.canSetBudget || mayOnAgent(whoami, 'budget', agent.id));
}

/**
 * GAP-443 (TSK-538, round 2 d17 demo d1): the one budget editor. Costs, the Agents row and the agent page all open this.
 * The amount starts empty, so nothing is saved unless a person types one. Save sets one budget, a day's or a month's
 * (a new period replaces the old one); Remove clears it.
 */
export const BudgetEditor: React.FC<{
  agent: AgentRecord;
  onClose: () => void;
  /** Called after a save or a remove, with what happened in a sentence. */
  onSaved: (message: string) => void;
}> = ({ agent, onClose, onSaved }) => {
  const [amount, setAmount] = useState('');
  const [period, setPeriod] = useState<BudgetPeriod>(() => startingPeriod(agent));
  const [problem, setProblem] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const had = hasBudget(agent);
  const amountId = `budget-amount-${agent.id}`;
  const periodId = `budget-period-${agent.id}`;

  const run = async (save: boolean) => {
    if (save) {
      const p = budgetAmountProblem(amount);
      if (p) return setProblem(p);
    }
    setBusy(true);
    setError(null);
    try {
      await saveBudget(factoryApi, agent.id, save ? { amountUsd: Number(amount), period } : null);
      onSaved(save ? `${agent.name}'s budget is now ${formatSpend(Number(amount))} a ${period}.` : `${agent.name}'s budget was removed.`);
    } catch (e) {
      setError(failed(save ? `set ${agent.name}'s budget` : `remove ${agent.name}'s budget`, e));
    } finally {
      setBusy(false);
    }
  };

  const field = 'rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-emerald-500';
  const label = 'block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1';

  return (
    <Dialog
      title={`Budget for ${agent.name}`}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          {had && (
            <button
              type="button"
              data-budget-remove
              onClick={() => run(false)}
              disabled={busy}
              className="mr-auto px-3 py-1.5 rounded-lg text-xs font-semibold text-rose-700 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 disabled:opacity-50"
            >
              Remove
            </button>
          )}
          <button type="button" onClick={onClose} disabled={busy} className="px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800">
            Cancel
          </button>
          <button
            type="button"
            data-budget-save
            onClick={() => run(true)}
            disabled={busy || !amount.trim()}
            className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            {busy ? 'Saving…' : 'Save'}
          </button>
        </>
      }
    >
      <p data-budget-now className="text-slate-500 dark:text-slate-400">
        Now: {budgetLine(agent).budget}. An agent has one budget, for a day or for a month. Saving replaces the one it has.
      </p>
      <div className="flex items-end gap-2">
        <div>
          <label className={label} htmlFor={amountId}>Amount (USD)</label>
          <input
            id={amountId}
            type="number"
            min="0"
            step="any"
            inputMode="decimal"
            className={`${field} w-28`}
            value={amount}
            onChange={(e) => {
              setAmount(e.target.value);
              setProblem(null);
            }}
            placeholder="5"
          />
        </div>
        <div>
          <label className={label} htmlFor={periodId}>Period</label>
          <select id={periodId} className={field} value={period} onChange={(e) => setPeriod(e.target.value as BudgetPeriod)}>
            {BUDGET_PERIODS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        </div>
      </div>
      {problem && (
        <p role="alert" className="text-amber-700 dark:text-amber-400">
          {problem}
        </p>
      )}
      <ErrorBanner error={error} onDismiss={() => setError(null)} />
    </Dialog>
  );
};
