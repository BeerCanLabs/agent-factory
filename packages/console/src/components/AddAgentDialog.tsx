import React, { useEffect, useState } from 'react';
import type { AgentRecord, OfferedModel } from '../api/types.js';
import { factoryApi } from '../api/client.js';
import { Dialog } from './Dialog.js';
import { ErrorBanner } from './ErrorBanner.js';
import { failed } from './friendly-error.js';
import { modelDisplayLabel } from './models-model.js';
import { addAgentBody, addAgentBudget, addAgentProblem, type AddAgentForm } from './add-agent-model.js';
import { BUDGET_PERIODS, saveBudget, type BudgetPeriod } from './budget-model.js';
import { useMaySetBudget } from './BudgetEditor.js';

/**
 * GAP-437 (d17 demo d1): add an agent from a short form. It creates the agent from a configuration (CF6); no manifest,
 * no repository. The model starts on the factory default. GAP-443: a budget (GAP-450: said to be needed for the agent to work) is saved right after, with the
 * same rules as the budget editor; without one the agent reads "No budget yet".
 */
export const AddAgentDialog: React.FC<{
  takenIds: readonly string[];
  onClose: () => void;
  /** `budgetProblem`: the agent was added but its budget was not saved, in a sentence. */
  onAdded: (agent: AgentRecord, budgetProblem?: string) => void;
}> = ({ takenIds, onClose, onAdded }) => {
  const [form, setForm] = useState<AddAgentForm>({ name: '', purpose: '', model: '', budget: '', budgetPeriod: 'day' });
  const asksBudget = useMaySetBudget()({ id: '' });
  const [models, setModels] = useState<OfferedModel[]>([]);
  const [defaultModel, setDefaultModel] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    factoryApi
      .modelCatalog()
      .then((c) => {
        setModels(c.models ?? []);
        setDefaultModel(c.default);
        setForm((f) => (f.model ? f : { ...f, model: c.default ?? c.models?.[0]?.name ?? '' }));
      })
      .catch(() => setModels([]));
  }, []);

  const set = (k: keyof AddAgentForm) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
    setForm({ ...form, [k]: e.target.value });
    setProblem(null);
  };

  const name = form.name.trim() || 'the agent';

  const add = async () => {
    const p = addAgentProblem(form, takenIds);
    if (p) return setProblem(p);
    setBusy(true);
    setError(null);
    try {
      const created = await factoryApi.createAgent(addAgentBody(form));
      const budget = asksBudget ? addAgentBudget(form) : null;
      if (!budget) return onAdded(created);
      try {
        onAdded(await saveBudget(factoryApi, created.id, budget));
      } catch {
        onAdded(created, `Its budget was not saved: set it with Set budget.`);
      }
    } catch (e) {
      setError(failed(`add ${name}`, e));
    } finally {
      setBusy(false);
    }
  };

  const input =
    'w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-indigo-500';
  const label = 'block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1';

  return (
    <Dialog
      title="Add an agent"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" onClick={onClose} disabled={busy} className="px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800">
            Cancel
          </button>
          <button
            type="button"
            data-add-agent-submit
            onClick={add}
            disabled={busy}
            className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            {busy ? 'Adding…' : `Add ${form.name.trim() || 'agent'}`}
          </button>
        </>
      }
    >
      <div>
        <label className={label} htmlFor="add-agent-name">Name</label>
        <input id="add-agent-name" className={input} value={form.name} onChange={set('name')} placeholder="e.g. Ada" maxLength={120} />
      </div>
      <div>
        <label className={label} htmlFor="add-agent-purpose">What it does</label>
        <textarea
          id="add-agent-purpose"
          className={`${input} min-h-[72px]`}
          value={form.purpose}
          onChange={set('purpose')}
          placeholder="e.g. A friendly helper for the team"
          maxLength={4000}
        />
      </div>
      <div>
        <label className={label} htmlFor="add-agent-model">AI model</label>
        {models.length === 0 ? (
          <p className="text-slate-500 dark:text-slate-400">The factory's default model.</p>
        ) : (
          <select id="add-agent-model" className={input} value={form.model} onChange={set('model')}>
            {models.map((m) => (
              <option key={m.name} value={m.name}>
                {modelDisplayLabel(m)}
                {m.name === defaultModel ? ' (default)' : ''}
              </option>
            ))}
          </select>
        )}
      </div>
      {asksBudget && (
        <div className="flex items-end gap-2" data-add-agent-budget>
          <div>
            <label className={label} htmlFor="add-agent-budget">Budget (USD)</label>
            <input
              id="add-agent-budget"
              type="number"
              min="0"
              step="any"
              inputMode="decimal"
              className={`${input} w-28`}
              value={form.budget ?? ''}
              onChange={set('budget')}
              placeholder="e.g. 5"
            />
          </div>
          <div>
            <label className={label} htmlFor="add-agent-budget-period">Period</label>
            <select
              id="add-agent-budget-period"
              className={input}
              value={form.budgetPeriod ?? 'day'}
              onChange={(e) => setForm({ ...form, budgetPeriod: e.target.value as BudgetPeriod })}
            >
              {BUDGET_PERIODS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}
      {asksBudget && !form.budget?.trim() && (
        <p data-add-agent-budget-needed className="text-slate-500 dark:text-slate-400">{name.charAt(0).toUpperCase() + name.slice(1)} needs a budget to work. Left empty, it is added with no budget: it shows No budget yet and waits, doing nothing, until someone sets one on its page.</p>
      )}
      <p className="text-slate-500 dark:text-slate-400">
        You become its owner. It can't do anything until you allow it a connection and deploy it on its Rules tab.
      </p>
      {problem && (
        <p role="alert" className="text-amber-700 dark:text-amber-400">
          {problem}
        </p>
      )}
      <ErrorBanner error={error} onDismiss={() => setError(null)} />
    </Dialog>
  );
};
