import React, { useEffect, useMemo, useState } from 'react';
import { Check, X } from 'lucide-react';
import type { SkillSummary, SkillVersion } from '../../api/types.js';
import { factoryApi } from '../../api/client.js';
import { displayPrincipal } from '../../api/principal.js';
import { AdoptionDialog, DecisionDialog, type AdoptionAction, type Decision } from './dialogs.js';
import {
  actionsSummary,
  applyVersionRecord,
  filterSkillReview,
  nextSkillReviewId,
  requiresSummary,
  skillReviewItems,
  type SkillReviewFilter,
  type SkillReviewItem,
} from './skills-model.js';
import { card } from './ui.js';

/** Load the selected version's full record. List rows have no id and no manifest. */
export function useLoadedSkillReviewItem(item: SkillReviewItem | null): SkillReviewItem | null {
  const [record, setRecord] = useState<SkillVersion | null>(null);
  useEffect(() => {
    setRecord(null);
    if (!item) return;
    let live = true;
    factoryApi.getSkillVersion(item.skillId, item.version).then(
      (loaded) => {
        if (live) setRecord(loaded);
      },
      () => {
        if (live) setRecord(null);
      },
    );
    return () => {
      live = false;
    };
  }, [item?.id, item?.skillId, item?.version]);
  if (!item) return null;
  if (item.recordLoaded && item.versionRecord?.manifest) return item;
  return applyVersionRecord(item, record);
}

export const SkillReviewDetails: React.FC<{ item: SkillReviewItem }> = ({ item }) => {
  const checks = item.kind === 'version' ? (item.tests === 'passed' ? 'Checks passed.' : 'Checks have not passed.') : null;
  const pendingRecord = !item.recordLoaded;
  return (
    <div className="space-y-3" data-skill-review-detail={item.id}>
      <div>
        <h3 className="text-base font-bold text-slate-900 dark:text-white">
          {item.kind === 'version' ? `${item.skillName} ${item.version}` : `${item.agentId}: ${item.skillName}`}
        </h3>
        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
          {item.kind === 'version' ? 'Skill version' : 'Skill adoption'}
        </p>
      </div>
      {item.description && <p className="text-sm text-slate-800 dark:text-slate-100">{item.description}</p>}
      {item.kind === 'version' ? (
        <div className="text-sm text-slate-800 dark:text-slate-100 space-y-1">
          <p>
            Registered by {displayPrincipal(item.registeredBy)}. {checks}
          </p>
          <p>
            {pendingRecord ? 'Loading the version record.' : `${requiresSummary(item.requires)} ${actionsSummary(item.actions)}`}
          </p>
        </div>
      ) : (
        <div className="text-sm text-slate-800 dark:text-slate-100 space-y-1">
          <p>
            {item.agentId} wants {item.skillName} {item.version}
            {item.requestedBy ? `, asked by ${displayPrincipal(item.requestedBy)}` : ''}.
          </p>
          <p>Approving adds this skill to {item.agentId} at the systems its rules already allow.</p>
          <p>{pendingRecord ? 'Loading the version record.' : requiresSummary(item.requires)}</p>
        </div>
      )}
      <details key={item.id} className="rounded-lg border border-slate-200 dark:border-slate-800 p-3 text-xs" data-skill-details>
        <summary className="cursor-pointer font-semibold text-slate-700 dark:text-slate-200">Details</summary>
        <div className="mt-2 space-y-2 text-slate-600 dark:text-slate-400">
          {item.kind === 'version' ? (
            <>
              <p>
                {item.skillId}@{item.version}
                {item.versionRecord?.commit ? ` · ${item.versionRecord.commit.slice(0, 7)}` : ''}
              </p>
              <p>{pendingRecord ? 'Loading the version record.' : requiresSummary(item.requires)}</p>
              {(item.actions ?? []).length > 0 && (
                <ul className="list-disc pl-4 space-y-0.5">
                  {(item.actions ?? []).map((a) => (
                    <li key={a.id}>
                      {a.id}: {a.method} {a.path}
                      {a.hold ? ' (waits for a person)' : ''}
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <>
              <p>
                Agent {item.agentId} asked for {item.skillId}@{item.version}.
              </p>
              <p>{pendingRecord ? 'Loading the version record.' : requiresSummary(item.requires)}</p>
            </>
          )}
        </div>
      </details>
    </div>
  );
};

export const SkillReviewActions: React.FC<{
  item: SkillReviewItem;
  canDecide: boolean;
  onDecide: (d: Decision) => void;
  onAdoption: (a: AdoptionAction) => void;
}> = ({ item, canDecide, onDecide, onAdoption }) => {
  if (!canDecide) return null;
  const versionReady = item.kind !== 'version' || Boolean(item.versionRecord?.id && item.recordLoaded);
  const approve = () => {
    if (item.kind === 'version' && item.versionRecord && versionReady) onDecide({ kind: 'approve', skill: item.skill, version: item.versionRecord });
    if (item.kind === 'adoption' && item.adopter) onAdoption({ kind: 'approve', skill: item.skill, adopter: item.adopter });
  };
  const reject = () => {
    if (item.kind === 'version' && item.versionRecord?.id) onDecide({ kind: 'reject', skill: item.skill, version: item.versionRecord });
    if (item.kind === 'adoption' && item.adopter) onAdoption({ kind: 'reject', skill: item.skill, adopter: item.adopter });
  };
  return (
    <div className="flex flex-wrap items-center justify-end gap-2" data-skill-review-actions>
      <button type="button" onClick={approve} disabled={item.kind === 'version' && !versionReady} className="px-5 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5 shadow">
        <Check className="w-3.5 h-3.5" /> Approve
      </button>
      <button type="button" onClick={reject} disabled={item.kind === 'version' && !item.versionRecord?.id} className="px-4 py-2 bg-red-100 hover:bg-red-200 dark:bg-red-900/60 dark:hover:bg-red-800 disabled:opacity-40 text-red-700 dark:text-red-200 border border-red-300 dark:border-red-700/80 rounded-lg text-xs font-semibold flex items-center gap-1.5">
        <X className="w-3.5 h-3.5" /> Reject
      </button>
    </div>
  );
};

export const SkillReviewQueue: React.FC<{
  skills: SkillSummary[];
  canDecide: boolean;
  onChanged: () => void;
  selectedId?: string | null;
  onSelect?: (id: string) => void;
}> = ({ skills, canDecide, onChanged, selectedId: selectedGiven, onSelect }) => {
  const items = useMemo(() => skillReviewItems(skills), [skills]);
  const [filter, setFilter] = useState<SkillReviewFilter>('all');
  const shown = filterSkillReview(items, filter);
  const [selectedLocal, setSelectedLocal] = useState<string | null>(shown[0]?.id ?? null);
  const selectedId = selectedGiven ?? selectedLocal;
  const setSelectedId = (id: string) => {
    setSelectedLocal(id);
    onSelect?.(id);
  };
  const selectedListed = shown.find((i) => i.id === selectedId) ?? shown[0] ?? null;
  const selected = useLoadedSkillReviewItem(selectedListed);
  const [decision, setDecision] = useState<Decision | null>(null);
  const [adoption, setAdoption] = useState<AdoptionAction | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (selected && selected.id !== selectedId) setSelectedId(selected.id);
  }, [selected?.id]);

  const afterDecision = (message: string, decidedId: string) => {
    setDecision(null);
    setAdoption(null);
    setNotice(message);
    const next = nextSkillReviewId(items, decidedId);
    if (next) setSelectedId(next);
    onChanged();
  };

  if (!canDecide) {
    return <p className="text-xs text-slate-500 dark:text-slate-400">Only admins review pending skill versions and adoption requests.</p>;
  }

  if (!items.length) {
    return (
      <div className={`${card} p-8 text-center space-y-2`}>
        <h3 className="text-base font-bold text-slate-900 dark:text-white">Nothing waiting for review</h3>
        <p className="text-xs text-slate-500 dark:text-slate-400">Pending skill versions and adoption requests appear here.</p>
      </div>
    );
  }

  return (
    <div className="space-y-3" data-skill-review-queue>
      {notice && (
        <div className="text-xs font-semibold text-emerald-800 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-300 dark:border-emerald-800 rounded-lg px-3 py-2">{notice}</div>
      )}
      <div className="flex flex-wrap gap-1 text-xs font-semibold">
        {([
          ['all', `All ${items.length}`],
          ['versions', `Versions ${items.filter((i) => i.kind === 'version').length}`],
          ['adoptions', `Adoptions ${items.filter((i) => i.kind === 'adoption').length}`],
        ] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setFilter(id)}
            className={`px-3 py-1.5 rounded-lg border ${filter === id ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700'}`}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="space-y-2 overflow-y-auto max-h-[28rem]">
          {shown.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setSelectedId(item.id)}
              className={`w-full text-left p-3 rounded-xl border transition ${
                selectedListed?.id === item.id
                  ? 'bg-amber-500/10 border-amber-500 shadow-md'
                  : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
              }`}
            >
              <div className="text-xs font-bold text-slate-900 dark:text-white truncate">
                {item.kind === 'version' ? `${item.skillName} ${item.version}` : `${item.agentId}: ${item.skillName}`}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                {item.kind === 'version' ? 'Skill version' : 'Skill adoption'}
              </div>
            </button>
          ))}
        </div>
        {selected && (
          <div className={`${card} lg:col-span-2 p-5 space-y-4`}>
            <SkillReviewDetails item={selected} />
            <div className="pt-3 border-t border-slate-200 dark:border-slate-800">
              <SkillReviewActions item={selected} canDecide={canDecide} onDecide={setDecision} onAdoption={setAdoption} />
            </div>
          </div>
        )}
      </div>
      {decision && (
        <DecisionDialog
          decision={decision}
          onClose={() => setDecision(null)}
          onDone={(message) => afterDecision(message, selected?.id ?? '')}
        />
      )}
      {adoption && (
        <AdoptionDialog
          action={adoption}
          onClose={() => setAdoption(null)}
          onDone={(message) => afterDecision(message, selected?.id ?? '')}
        />
      )}
    </div>
  );
};
