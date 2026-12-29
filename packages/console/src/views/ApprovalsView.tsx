import React, { useEffect, useState } from 'react';
import { CheckSquare, Check, X, Clock, FileCode, MessageSquare, Globe, Lock, Send, Eye } from 'lucide-react';
import type { AgentRecord, ApprovalItem, HeldRequestCopy, SkillSummary } from '../api/types.js';
import { canDecideApproval, whoCanDecide } from '../auth/decide-model.js';
import { useAuth } from '../auth/CloudflareAuth.js';
import { usePermissions } from '../auth/usePermissions.js';
import { factoryApi } from '../api/client.js';
import { SkillReviewActions, SkillReviewDetails, useLoadedSkillReviewItem } from './skills/SkillReviewQueue.js';
import { AdoptionDialog, DecisionDialog, type AdoptionAction, type Decision as SkillDecision } from './skills/dialogs.js';
import { nextSkillReviewId, skillReviewItems } from './skills/skills-model.js';
import { Dialog } from '../components/Dialog.js';
import { ErrorBanner } from '../components/ErrorBanner.js';
import {
  STORIES_NOT_FILED,
  approvalAgentName,
  approvalLabel,
  approveBlocked,
  approveConfirm,
  awaitingSend,
  changeSummary,
  connectionName,
  decidedApprovals,
  deciderName,
  SKILL_PAGE_INTRO,
  decisionBrief,
  decisionCard,
  decisionNotice,
  decisionResult,
  decisionSubmit,
  defaultCapText,
  formatUsd,
  isChangeApproval,
  isDecisionHold,
  pageIntro,
  rejectConfirm,
  requestSummary,
  revisionLines,
  sentNotice,
  SEND_RECHECK_MS,
  sendHint,
  type RequestSummary,
  type DecisionCard,
  type StoryRow,
} from './approvals-model.js';
import { screenTitle } from '../copy/screen-names.js';

interface ApprovalsViewProps {
  approvals: ApprovalItem[];
  onRefresh: () => void;
  /** The fleet, so each approval names its agent by display name rather than id. */
  agents?: ReadonlyArray<Pick<AgentRecord, 'id' | 'name' | 'houseStaff'>>;
}

type ApprovalsTab = 'waiting' | 'decided';

interface ApprovalsPanelProps extends ApprovalsViewProps {
  canDecide: boolean;
  /** GAP-446: the signed-in person, so their own decisions read as their name and "(you)". */
  me?: { actor?: string; name?: string };
  /** GAP-446: which tab opens first. */
  initialTab?: ApprovalsTab;
  /** GAP-446: decided approvals to show instead of reading them (tests render this way). */
  decided?: ApprovalItem[];
  /** GAP-446: reads every approval this person may list; the Decided tab keeps the decided ones. */
  loadAll?: () => Promise<ApprovalItem[]>;
  canDecideFor?: (a: ApprovalItem) => boolean;
  /** When set, the cap field starts as this text instead of the P90 default. */
  initialCap?: string;
  /** GAP-451 (d6): how often to read the decided list again while a send is still to come (tests shorten it). */
  recheckMs?: number;
  /** Pending skill versions and adoption requests, shown only to admins. */
  skills?: SkillSummary[];
  canDecideSkills?: boolean;
  loadSkills?: () => Promise<SkillSummary[]>;
}

/** LinkedIn's limit for a post's text. */
const LINKEDIN_POST_LIMIT = 3000;

type Decision = { approval: ApprovalItem; decision: 'approve' | 'reject'; notes: string; capUsd?: number; choiceName?: string };

function bodyText(req: HeldRequestCopy): string {
  if (req.bodyEncoding === 'utf8') return req.body;
  try {
    return atob(req.body);
  } catch {
    return req.body;
  }
}

function bodyJson(req: HeldRequestCopy): Record<string, any> | undefined {
  try {
    const v = JSON.parse(bodyText(req));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** LinkedIn "little text": reserved characters arrive backslash-escaped; show them as the reader will see them. */
const unescapeLittleText = (s: string) =>
  s
    .replace(/\{hashtag\|\\?#\|([^}]+)\}/g, '#$1')
    .replace(/\\([\\|{}@[\]()<>#*_~])/g, '$1');

/** E9: the held post as it will appear on LinkedIn: text, link card, audience. */
const LinkedInPostPreview: React.FC<{ approval: ApprovalItem; post: Record<string, any>; who: string; when?: string; status?: string }> = ({ approval, post, who, when, status }) => {
  const text = unescapeLittleText(typeof post.commentary === 'string' ? post.commentary : '');
  const article = post.content?.article as { source?: string; title?: string; description?: string } | undefined;
  const media = post.content?.media || post.content?.multiImage;
  const isPublic = (post.visibility ?? 'PUBLIC') === 'PUBLIC';
  const tooLong = text.length > LINKEDIN_POST_LIMIT;
  return (
    <div className="max-w-xl mx-auto bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg shadow-sm">
      <div className="flex items-center gap-3 px-4 pt-4">
        <div className="w-11 h-11 rounded-full bg-sky-700 text-white flex items-center justify-center text-sm font-bold">in</div>
        <div className="min-w-0">
          <div className="text-sm font-semibold text-slate-900 dark:text-white">Your LinkedIn profile</div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center gap-1">
            Drafted by <strong className="text-slate-700 dark:text-slate-300">{who}</strong> · {when ?? 'Now'} ·
            {isPublic ? <Globe className="w-3 h-3" aria-label="Anyone" /> : <Lock className="w-3 h-3" aria-label="Connections only" />}
            <span>{isPublic ? 'Anyone' : 'Connections only'}</span>
          </div>
        </div>
      </div>
      <div className="px-4 py-3 text-sm text-slate-900 dark:text-slate-100 whitespace-pre-wrap break-words leading-relaxed">
        {text.split(/(#[\p{L}\p{N}_]+)/u).map((part, i) =>
          part.startsWith('#') ? (
            <span key={i} className="text-sky-700 dark:text-sky-400 font-semibold">{part}</span>
          ) : (
            <React.Fragment key={i}>{part}</React.Fragment>
          ),
        )}
        {!text && <span className="italic text-slate-400">(no text)</span>}
      </div>
      {article?.source && (
        <a href={article.source} target="_blank" rel="noreferrer noopener" className="block border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 px-4 py-3 hover:bg-slate-100 dark:hover:bg-slate-800">
          <div className="text-sm font-semibold text-slate-900 dark:text-white">{article.title || article.source}</div>
          {article.description && <div className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">{article.description}</div>}
          <div className="text-[11px] text-slate-500 mt-1 truncate">{article.source}</div>
        </a>
      )}
      {media && <div className="border-t border-slate-200 dark:border-slate-800 px-4 py-3 text-xs text-slate-500">Includes media (shown as attached on LinkedIn).</div>}
      <div className="flex items-center justify-between border-t border-slate-200 dark:border-slate-800 px-4 py-2 text-[11px] text-slate-500 dark:text-slate-400">
        <span className={tooLong ? 'text-rose-600 dark:text-rose-400 font-semibold' : ''}>
          {text.length.toLocaleString()} / {LINKEDIN_POST_LIMIT.toLocaleString()} characters{tooLong ? ': LinkedIn will refuse this' : ''}
        </span>
        <span>{status ?? (post.lifecycleState === 'DRAFT' ? 'Saved as a LinkedIn draft' : 'Publishes when approved')}</span>
      </div>
    </div>
  );
};

/** GAP-448: a held request in plain words: what the agent asks to do, where, and the fields it sends. */
const RequestSummaryView: React.FC<{ summary: RequestSummary }> = ({ summary }) => (
  <div className="text-xs text-slate-700 dark:text-slate-300 space-y-2 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg p-4" data-request-summary>
    <p className="font-semibold">{summary.sentence}</p>
    {summary.fields.length > 0 && (
      <dl className="space-y-1">
        {summary.fields.map(([label, value]) => (
          <div key={label}>
            <dt className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">{label}</dt>
            <dd className="whitespace-pre-wrap break-words">{value}</dd>
          </div>
        ))}
      </dl>
    )}
    {summary.more && <p className="text-[11px] text-slate-500 dark:text-slate-400">{summary.more}</p>}
  </div>
);

/** The exact request, shown only when a person opens Technical details. */
const RawRequest: React.FC<{ request: HeldRequestCopy }> = ({ request }) => {
  const parsed = bodyJson(request);
  return (
    <pre data-raw-request aria-label="The exact request, for an engineer" className="bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg p-3 text-xs font-mono text-emerald-700 dark:text-emerald-300 overflow-x-auto max-h-80">
      {`${request.method} ${request.path}\n`}
      {Object.entries(request.headers).map(([k, v]) => `${k}: ${v}\n`).join('')}
      {'\n'}
      {parsed ? JSON.stringify(parsed, null, 2) : bodyText(request)}
    </pre>
  );
};

function money(n: number | undefined): string {
  return n === undefined ? '' : formatUsd(n);
}

const ColumnTable: React.FC<{ caption: string; headers: string[]; rows: string[][]; moneyColumn?: number }> = ({ caption, headers, rows, moneyColumn }) => {
  if (!rows.length) return null;
  return (
    <div className="space-y-1">
      <h4 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">{caption}</h4>
      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr>
              {headers.map((h) => (
                <th key={h} className="py-1 pr-3 text-[11px] font-semibold text-slate-500 dark:text-slate-400">{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              <tr key={i} className="border-t border-slate-200 dark:border-slate-800">
                {row.map((cell, j) => (
                  <td key={j} className={`py-1 pr-3 ${j === moneyColumn ? 'text-right font-mono' : ''}`}>{cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

function storyCells(row: StoryRow, withCost: boolean): string[] {
  const cells = [row.title, row.dor ?? '', row.dod ?? ''];
  if (withCost) cells.push(money(row.costUsd));
  return cells;
}

/** GAP-259: the context Dale needs before approving a spend. Nothing here is an egress request. */
const DecisionHoldBody: React.FC<{ card: DecisionCard }> = ({ card }) => {
  const budget = card.budget;
  const storyCost = card.stories.some((s) => s.costUsd !== undefined);
  return (
    <div className="space-y-4 text-xs text-slate-700 dark:text-slate-300">
      {card.summary && <p className="text-sm text-slate-800 dark:text-slate-100 whitespace-pre-wrap">{card.summary}</p>}
      {card.link && (
        <a href={card.link} target="_blank" rel="noreferrer noopener" className="inline-block text-sky-700 dark:text-sky-400 font-semibold hover:underline">
          Plan pull request
        </a>
      )}
      {card.requestKey && <p className="font-mono text-[10px] text-slate-400">request {card.requestKey}</p>}
      {card.approvers.length > 0 && <p>Approvers: {card.approvers.join(', ')}</p>}
      {budget && (
        <div className="space-y-3">
          {budget.amountOnly !== undefined && (
            <p>
              <span className="text-[11px] uppercase tracking-wide text-slate-500">Estimate </span>
              <span className="text-sm font-semibold text-slate-900 dark:text-white">{formatUsd(budget.amountOnly)}</span>
            </p>
          )}
          {(budget.expectedUsd !== undefined || budget.p90Usd !== undefined) && (
            <dl className="grid grid-cols-2 gap-3 max-w-sm">
              {budget.expectedUsd !== undefined && (
                <div>
                  <dt className="text-[11px] uppercase tracking-wide text-slate-500">Expected</dt>
                  <dd className="text-sm font-semibold text-slate-900 dark:text-white">{formatUsd(budget.expectedUsd)}</dd>
                </div>
              )}
              {budget.p90Usd !== undefined && (
                <div>
                  <dt className="text-[11px] uppercase tracking-wide text-slate-500">P90</dt>
                  <dd className="text-sm font-semibold text-slate-900 dark:text-white">{formatUsd(budget.p90Usd)}</dd>
                </div>
              )}
            </dl>
          )}
          {(budget.modelCostUsd !== undefined || budget.infraCostUsd !== undefined) && (
            <p className="text-[11px] text-slate-500">
              {budget.modelCostUsd !== undefined && <span>Model {formatUsd(budget.modelCostUsd)}</span>}
              {budget.modelCostUsd !== undefined && budget.infraCostUsd !== undefined && <span> · </span>}
              {budget.infraCostUsd !== undefined && <span>Infrastructure {formatUsd(budget.infraCostUsd)}</span>}
            </p>
          )}
          {(budget.method || budget.uncertainty) && (
            <p className="text-[11px] text-slate-500">
              {budget.method && <span>Method: {budget.method}</span>}
              {budget.method && budget.uncertainty && <span> · </span>}
              {budget.uncertainty && <span>Uncertainty: {budget.uncertainty}</span>}
            </p>
          )}
          {budget.estimate && <p className="whitespace-pre-wrap">{budget.estimate}</p>}
          {revisionLines(budget).length > 0 && <p>{revisionLines(budget).join(' · ')}</p>}
          <ColumnTable
            caption="Per role"
            headers={['Stage', 'Role', 'Model', 'Cost']}
            moneyColumn={3}
            rows={budget.byAgent.map((r) => [r.stage, r.role, r.model, money(r.costUsd)])}
          />
          <ColumnTable
            caption="Per stage"
            headers={['Stage', 'Cost']}
            moneyColumn={1}
            rows={budget.byStage.map((r) => [r.stage, money(r.costUsd)])}
          />
          <ColumnTable
            caption="Per story"
            headers={['Story', 'Cost']}
            moneyColumn={1}
            rows={budget.byStory.map((r) => [r.title, money(r.costUsd)])}
          />
          <ColumnTable
            caption="Model rates"
            headers={['Model', 'Input / 1M', 'Output / 1M']}
            rows={budget.rates.map((r) => [r.model, money(r.inputPerMTok), money(r.outputPerMTok)])}
          />
        </div>
      )}
      {card.finopsUrl && (
        <a href={card.finopsUrl} target="_blank" rel="noreferrer noopener" className="inline-block text-sky-700 dark:text-sky-400 font-semibold hover:underline">
          Cost estimate
        </a>
      )}
      {card.epics.length > 0 && (
        <ColumnTable
          caption="Epics"
          headers={['Epic', 'DoR', 'DoD']}
          rows={card.epics.map((e) => [e.title, e.dor ?? '', e.dod ?? ''])}
        />
      )}
      {card.storiesFiled ? (
        <ColumnTable
          caption="Stories"
          headers={storyCost ? ['Story', 'DoR', 'DoD', 'Cost'] : ['Story', 'DoR', 'DoD']}
          moneyColumn={storyCost ? 3 : undefined}
          rows={card.stories.map((s) => storyCells(s, storyCost))}
        />
      ) : (
        <p>{STORIES_NOT_FILED}</p>
      )}
    </div>
  );
};

const RESULT_TONE: Record<string, string> = {
  approved: 'bg-emerald-50 text-emerald-800 border-emerald-300 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800',
  sent: 'bg-sky-50 text-sky-800 border-sky-300 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-800',
  rejected: 'bg-rose-50 text-rose-800 border-rose-300 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-800',
};

/** GAP-446: one decided approval: what was held (the same preview), whose it was, who decided, when, and the result. */
const DecidedEntry: React.FC<{ approval: ApprovalItem; nameOf: (agentId: string) => string; me?: { actor?: string; name?: string }; delivered?: string }> = ({ approval: a, nameOf, me, delivered }) => {
  const result = decisionResult(a);
  const when = a.decidedAt ? new Date(a.decidedAt).toLocaleString() : '';
  const post = a.request?.preview === 'linkedin-post' ? bodyJson(a.request) : undefined;
  const verb = a.state === 'rejected' ? 'Rejected' : 'Approved';
  const card = isDecisionHold(a) ? decisionCard(a) : null;
  const change = isChangeApproval(a) ? changeSummary(a) : null;
  return (
    <li data-testid="decided-entry" className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-3 shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-bold text-slate-900 dark:text-white truncate">{approvalLabel(a)}</h3>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
            From <strong className="text-slate-700 dark:text-slate-200">{nameOf(a.agentId)}</strong> · {verb} by{' '}
            <strong className="text-slate-700 dark:text-slate-200">{deciderName(a.decidedBy, me)}</strong>
            {when ? ` · ${when}` : ''}
          </p>
        </div>
        <span className={`shrink-0 text-[11px] font-semibold px-2 py-1 rounded-md border ${RESULT_TONE[result.tone]}`}>{result.label}</span>
      </div>
      {awaitingSend(a) && <p className="text-[11px] text-slate-600 dark:text-slate-400" data-send-hint={a.approvalId}>{sendHint(nameOf(a.agentId), delivered)}</p>}
      {post ? (
        <LinkedInPostPreview approval={a} post={post} who={nameOf(a.agentId)} when={a.requestedAt ? new Date(a.requestedAt).toLocaleString() : undefined} status={result.label} />
      ) : card ? (
        card.summary ? <p className="text-xs text-slate-700 dark:text-slate-300 whitespace-pre-wrap">{card.summary}</p> : null
      ) : change ? (
        <p className="text-xs text-slate-700 dark:text-slate-300">{change.detail}</p>
      ) : a.request ? (
        <p className="text-xs text-slate-700 dark:text-slate-300">Through {connectionName(a.route)}.</p>
      ) : null}
      {a.notes && (
        <p className="text-xs text-slate-600 dark:text-slate-400">
          <span className="font-semibold">Notes: </span>
          {a.notes}
        </p>
      )}
    </li>
  );
};

const DecidedList: React.FC<{ decided: ApprovalItem[] | null; error: unknown; nameOf: (agentId: string) => string; me?: { actor?: string; name?: string }; deliveredById?: Record<string, string> }> = ({ decided, error, nameOf, me, deliveredById }) => {
  if (error) return <ErrorBanner error={error} />;
  if (!decided) return <p className="text-xs text-slate-500 dark:text-slate-400">Loading decisions…</p>;
  if (decided.length === 0) {
    return (
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-12 text-center space-y-2 shadow-sm">
        <h3 className="text-base font-bold text-slate-900 dark:text-white">No decisions yet</h3>
        <p className="text-xs text-slate-500 dark:text-slate-400 max-w-sm mx-auto">When you approve or reject something, it is listed here with who decided, when, and what happened.</p>
      </div>
    );
  }
  return (
    <ul className="space-y-3">
      {decided.map((a) => (
        <DecidedEntry key={a.approvalId} approval={a} nameOf={nameOf} me={me} delivered={deliveredById?.[a.approvalId]} />
      ))}
    </ul>
  );
};

export const ApprovalsPanel: React.FC<ApprovalsPanelProps> = ({
  approvals: given,
  onRefresh,
  canDecide,
  canDecideFor,
  initialCap,
  agents = [],
  me,
  initialTab = 'waiting',
  decided: decidedGiven,
  loadAll = factoryApi.listAllApprovals,
  recheckMs = SEND_RECHECK_MS,
  skills: skillsGiven,
  canDecideSkills = false,
  loadSkills = factoryApi.listSkills,
}) => {
  const nameOf = (agentId: string) => approvalAgentName(agentId, agents);
  // GAP-448: an item decided here leaves Waiting at once, so the heading never says "nothing here has been sent" over
  // something just approved while the list is read again.
  const [doneIds, setDoneIds] = useState<string[]>([]);
  const approvals = given.filter((a) => !doneIds.includes(a.approvalId));
  const [tab, setTab] = useState<ApprovalsTab>(initialTab);
  const [decidedRead, setDecidedRead] = useState<ApprovalItem[] | null>(null);
  const [decidedError, setDecidedError] = useState<unknown>(null);
  const [decidedVersion, setDecidedVersion] = useState(0);
  const decided = decidedGiven ?? decidedRead;
  const [selectedId, setSelectedId] = useState<string | null>(approvals[0]?.approvalId ?? null);
  const [notes, setNotes] = useState('');
  const [showRaw, setShowRaw] = useState(false);
  const [pending, setPending] = useState<Decision | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [sendWatch, setSendWatch] = useState<string | null>(null);
  // GAP-456: how the factory told the agent of each decision made on this page, so the Decided card says the banner's sentence.
  const [deliveredById, setDeliveredById] = useState<Record<string, string>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [skillsRead, setSkillsRead] = useState<SkillSummary[] | null>(skillsGiven ?? null);
  const skills = skillsGiven ?? skillsRead ?? [];
  const skillItems = canDecideSkills ? skillReviewItems(skills) : [];
  const [skillDecision, setSkillDecision] = useState<SkillDecision | null>(null);
  const [skillAdoption, setSkillAdoption] = useState<AdoptionAction | null>(null);
  const waitingCount = approvals.length + skillItems.length;

  useEffect(() => {
    if (skillsGiven || !canDecideSkills) return;
    let live = true;
    loadSkills()
      .then((list) => {
        if (live) setSkillsRead(list);
      })
      .catch(() => {
        if (live) setSkillsRead([]);
      });
    return () => {
      live = false;
    };
  }, [skillsGiven, canDecideSkills, loadSkills, decidedVersion]);

  const selectedSkillListed = skillItems.find((item) => item.id === selectedId) ?? (!approvals.length ? skillItems[0] ?? null : null);
  const selectedSkill = useLoadedSkillReviewItem(selectedSkillListed);
  const selected = selectedSkill ? null : (approvals.find((a) => a.approvalId === selectedId) ?? approvals[0] ?? null);
  const shownCap = !selected
    ? ''
    : Object.prototype.hasOwnProperty.call(drafts, selected.approvalId)
      ? drafts[selected.approvalId]
      : initialCap !== undefined
        ? initialCap
        : defaultCapText(selected);
  const card = selected && isDecisionHold(selected) ? decisionCard(selected) : null;
  const brief = selected && isDecisionHold(selected) ? decisionBrief(selected) : null;
  const change = selected && isChangeApproval(selected) ? changeSummary(selected) : null;
  const canDecideSelected = selected ? (canDecideFor ? canDecideFor(selected) : canDecide) : canDecide;
  useEffect(() => {
    setNotes('');
    setShowRaw(false);
    setError(null);
  }, [selected?.approvalId]);

  const post = selected?.request?.preview === 'linkedin-post' ? bodyJson(selected.request) : undefined;

  // GAP-446: the Decided tab reads the same list as the waiting one, without the pending filter, each time it opens or a decision is made.
  // GAP-451 (d6): the held request just approved, as the factory now records it, and whether a send is still to come.
  const watched = sendWatch ? (decided ?? []).find((a) => a.approvalId === sendWatch) : undefined;
  const watchedSent = watched?.state === 'consumed';
  const sendStillToCome = (sendWatch !== null && !watchedSent) || (tab === 'decided' && (decided ?? []).some(awaitingSend));
  const shownNotice = watchedSent && watched ? sentNotice(nameOf(watched.agentId)) : notice;
  useEffect(() => {
    if (decidedGiven || !sendStillToCome) return;
    const timer = setTimeout(() => setDecidedVersion((v) => v + 1), recheckMs);
    return () => clearTimeout(timer);
  }, [decidedGiven, sendStillToCome, decidedVersion, recheckMs]);

  useEffect(() => {
    if ((tab !== 'decided' && sendWatch === null) || decidedGiven) return;
    let live = true;
    setDecidedError(null);
    loadAll()
      .then((all) => {
        if (live) setDecidedRead(decidedApprovals(all));
      })
      .catch((err) => {
        if (live) setDecidedError(err);
      });
    return () => {
      live = false;
    };
  }, [tab, decidedVersion, sendWatch]);

  const submit = async () => {
    if (!pending) return;
    setBusy(true);
    setError(null);
    try {
      const out = await factoryApi.decideApproval(pending.approval.approvalId, pending.decision, pending.notes || undefined, pending.capUsd);
      const who = nameOf(pending.approval.agentId);
      const decisionHold = isDecisionHold(pending.approval);
      setNotice(decisionNotice({ decision: pending.decision, approval: pending.approval, decisionHold, who, notes: pending.notes, delivered: out.delivered }));
      if (out.delivered) setDeliveredById((m) => ({ ...m, [pending.approval.approvalId]: out.delivered! }));
      // GAP-451 (d6): watch an approved held request until the factory records its send, then say Sent.
      setSendWatch(pending.decision === 'approve' && pending.approval.kind === 'held' && !decisionHold ? pending.approval.approvalId : null);
      setDoneIds((ids) => [...ids, pending.approval.approvalId]);
      setPending(null);
      setNotes('');
      setDecidedVersion((v) => v + 1);
      onRefresh();
    } catch (err: any) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const capBlocks = selected ? approveBlocked(selected, shownCap) : false;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-bold text-slate-900 dark:text-white flex items-center space-x-2">
            <CheckSquare className="w-5 h-5 text-amber-500 dark:text-amber-400" />
            <span>{screenTitle('approvals')}</span>
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">{tab === 'waiting' && selectedSkill ? SKILL_PAGE_INTRO : pageIntro(tab, waitingCount, selected)}</p>
        </div>
        {/* GAP-452: nothing waiting is not an alert; the badge is neutral then. */}
        <div
          data-waiting-badge={waitingCount > 0 ? 'alert' : 'neutral'}
          className={`text-xs font-semibold px-3 py-1.5 rounded-lg border ${
            waitingCount > 0
              ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-400 border-amber-300 dark:border-amber-800'
              : 'bg-slate-100 text-slate-600 dark:bg-slate-900 dark:text-slate-400 border-slate-200 dark:border-slate-800'
          }`}
        >
          {waitingCount} waiting
        </div>
      </div>

      <div role="tablist" aria-label="Approvals" className="flex gap-1 border-b border-slate-200 dark:border-slate-800">
        {(['waiting', 'decided'] as const).map((t) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
            className={`px-3 py-2 text-xs font-semibold border-b-2 -mb-px ${
              tab === t ? 'border-amber-500 text-slate-900 dark:text-white' : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
            }`}
          >
            {t === 'waiting' ? `Waiting (${waitingCount})` : 'Decided'}
          </button>
        ))}
      </div>

      {shownNotice && (
        <div data-decision-notice className="text-xs font-semibold text-emerald-800 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-300 dark:border-emerald-800 rounded-lg px-3 py-2">{shownNotice}</div>
      )}

      {tab === 'decided' ? (
        <DecidedList decided={decided} error={decidedError} nameOf={nameOf} me={me} deliveredById={deliveredById} />
      ) : waitingCount === 0 || (!selected && !selectedSkill) ? (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-12 text-center space-y-2 shadow-sm">
          <h3 className="text-base font-bold text-slate-900 dark:text-white">Nothing waiting for you</h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 max-w-sm mx-auto">Posts and other actions an agent takes in your name appear here before anything is sent.</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 lg:h-[calc(100vh-14rem)]">
          <div className="space-y-2 overflow-y-auto min-h-0">
            {approvals.map((a) => (
              <button
                key={a.approvalId}
                onClick={() => setSelectedId(a.approvalId)}
                className={`w-full text-left p-3 rounded-xl border transition ${
                  selected?.approvalId === a.approvalId
                    ? 'bg-amber-500/10 border-amber-500 shadow-md'
                    : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
                }`}
              >
                <div className="text-xs font-bold text-slate-900 dark:text-white mb-1 truncate">{approvalLabel(a)}</div>
                <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                  <span>From <strong className="text-slate-700 dark:text-slate-200">{nameOf(a.agentId)}</strong></span>
                  <span className="flex items-center space-x-1">
                    <Clock className="w-3 h-3" />
                    <span>{new Date(a.requestedAt).toLocaleString()}</span>
                  </span>
                </div>
              </button>
            ))}
            {skillItems.map((item) => (
              <button
                key={item.id}
                onClick={() => setSelectedId(item.id)}
                data-skill-item={item.kind}
                className={`w-full text-left p-3 rounded-xl border transition ${
                  selectedSkillListed?.id === item.id
                    ? 'bg-amber-500/10 border-amber-500 shadow-md'
                    : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
                }`}
              >
                <div className="text-xs font-bold text-slate-900 dark:text-white mb-1 truncate">
                  {item.kind === 'version' ? `${item.skillName} ${item.version}` : `${item.agentId}: ${item.skillName}`}
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">{item.kind === 'version' ? 'Skill version' : 'Skill adoption'}</div>
              </button>
            ))}
          </div>

          <div className="lg:col-span-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-sm flex flex-col min-h-0">
            {selectedSkill ? (
              <>
                <SkillReviewDetails item={selectedSkill} />
                <div className="pt-3 mt-3 border-t border-slate-200 dark:border-slate-800">
                  <SkillReviewActions item={selectedSkill} canDecide={canDecideSkills} onDecide={setSkillDecision} onAdoption={setSkillAdoption} />
                </div>
              </>
            ) : selected ? (
              <>
            <div className="flex items-start justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
              <div>
                <h3 className="text-base font-bold text-slate-900 dark:text-white">{approvalLabel(selected)}</h3>
                {isDecisionHold(selected) ? (
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    <strong className="text-slate-700 dark:text-slate-200">{nameOf(selected.agentId)}</strong> asked in run <code className="font-mono">{selected.runId}</code>. The run is not paused.
                  </p>
                ) : change ? (
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    <strong className="text-slate-700 dark:text-slate-200">{nameOf(selected.agentId)}</strong> configuration change · Does not pause the run.
                  </p>
                ) : (
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    From {nameOf(selected.agentId)}, through {connectionName(selected.route)}
                    {selected.kind === 'held' ? '' : ` · run ${selected.runId}`}
                  </p>
                )}
              </div>
              {(selected.request || (!card && !change)) && (
                <button onClick={() => setShowRaw((v) => !v)} data-technical-toggle aria-expanded={showRaw} className="text-[11px] font-semibold text-slate-600 dark:text-slate-300 flex items-center gap-1 hover:underline">
                  {showRaw ? <Eye className="w-3.5 h-3.5" /> : <FileCode className="w-3.5 h-3.5" />}
                  {showRaw ? 'Hide technical details' : 'Technical details'}
                </button>
              )}
            </div>

            <div className="space-y-3 pt-3">
            {brief ? (
              <div className="space-y-2" data-decision-brief={brief.readable ? 'readable' : 'fallback'}>
                <p className="text-sm font-semibold text-slate-900 dark:text-white">{brief.question}</p>
                {brief.whyNow && <p className="text-sm text-slate-700 dark:text-slate-300">{brief.whyNow}</p>}
              </div>
            ) : change ? (
              <div className="text-xs text-slate-700 dark:text-slate-300 space-y-2 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg p-4">
                <div>{change.detail}</div>
                <div className="text-[11px] text-slate-500">
                  Does not pause the run.
                  {change.expiresAt ? ` Expires ${new Date(change.expiresAt).toLocaleString()}.` : ''}
                </div>
              </div>
            ) : selected.request ? (
              <p className="text-sm text-slate-800 dark:text-slate-100">
                {post ? `${nameOf(selected.agentId)} asks to post on LinkedIn. Nothing is sent until you decide.` : `${nameOf(selected.agentId)} asks to send something through ${connectionName(selected.route)}. Nothing is sent until you decide.`}
              </p>
            ) : (
              <div className="text-xs text-slate-600 dark:text-slate-400 space-y-1">
                <div>
                  {selected.kind === 'held'
                    ? `${nameOf(selected.agentId)} asks to send something through ${connectionName(selected.route)}. Nothing is sent until you decide.`
                    : `${nameOf(selected.agentId)} wants to use one of its tools. Its run is paused until you decide.`}
                </div>
                {selected.contentHidden && <div data-content-hidden>Only the people who can decide this, the agent's owners and the person who asked can see the message.</div>}
                {showRaw && <div className="font-mono text-[10px] text-slate-400" data-raw-request>{selected.tool} · {selected.argsSha256}</div>}
              </div>
            )}
            </div>

            <div className="space-y-2 pt-3 mt-2 border-t border-slate-200 dark:border-slate-800">
              {isDecisionHold(selected) && selected.hold?.requiresCap && (
                <div className="space-y-1">
                  <label htmlFor="approval-cap" className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Spending cap (USD)
                  </label>
                  <input
                    id="approval-cap"
                    inputMode="decimal"
                    autoComplete="off"
                    value={shownCap}
                    aria-invalid={capBlocks}
                    onChange={(e) => setDrafts((d) => ({ ...d, [selected.approvalId]: e.target.value }))}
                    className="w-full max-w-xs bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none focus:border-emerald-500"
                  />
                  {shownCap !== '' && shownCap === defaultCapText(selected) && (
                    <p className="text-[11px] text-slate-500">Defaults to the P90 estimate.</p>
                  )}
                  {capBlocks && <p className="text-[11px] text-rose-600 dark:text-rose-400">Enter a dollar amount, such as 16.63, to approve.</p>}
                </div>
              )}
              {!canDecideSelected && (
                <p className="text-[11px] text-slate-500">
                  {whoCanDecide(selected)}
                </p>
              )}
              <div className="flex flex-wrap items-center justify-end gap-2 pt-1" data-approval-actions>
                {(brief?.choices ?? [{ name: post ? 'Approve and post' : 'Approve', recommended: false, records: 'approve' as const }, { name: 'Reject', recommended: false, records: 'reject' as const }]).map((choice) => (
                  <button
                    key={`${choice.records}:${choice.name}`}
                    onClick={() => {
                      const req = decisionSubmit(selected, choice.records, notes, shownCap);
                      if (req.blocked) return;
                      setPending({ approval: selected, decision: choice.records, notes: req.notes ?? '', capUsd: req.capUsd, choiceName: brief?.readable ? choice.name : undefined });
                    }}
                    disabled={!canDecideSelected || (choice.records === 'approve' && capBlocks)}
                    className={
                      choice.records === 'approve'
                        ? 'px-5 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5 shadow whitespace-nowrap'
                        : 'px-4 py-2 bg-red-100 hover:bg-red-200 dark:bg-red-900/60 dark:hover:bg-red-800 disabled:opacity-40 text-red-700 dark:text-red-200 border border-red-300 dark:border-red-700/80 rounded-lg text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap'
                    }
                  >
                    {choice.records === 'approve' ? <Check className="w-3.5 h-3.5" /> : <X className="w-3.5 h-3.5" />}
                    {choice.name}
                    {choice.recommended ? <span className="ml-1 text-[10px] font-semibold uppercase tracking-wide">Recommended</span> : null}
                  </button>
                ))}
                {selected.kind === 'held' && !brief && (
                  <button
                    onClick={() => setPending({ approval: selected, decision: 'reject', notes: notes.trim() })}
                    disabled={!canDecideSelected || !notes.trim()}
                    title={notes.trim() ? undefined : 'Write notes first'}
                    className="px-4 py-2 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 disabled:opacity-40 text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg text-xs font-semibold flex items-center gap-1.5"
                  >
                    <Send className="w-3.5 h-3.5" /> Send back with notes
                  </button>
                )}
              </div>
              <label htmlFor="approval-notes" className="text-xs font-semibold text-slate-700 dark:text-slate-300 flex items-center gap-1.5">
                <MessageSquare className="w-3.5 h-3.5" /> Notes for {nameOf(selected.agentId)} (optional)
              </label>
              <textarea
                id="approval-notes"
                rows={1}
                placeholder="What to change, or why. Sent with your decision."
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                className="w-full bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none focus:border-emerald-500"
              />
              {brief && (
                <details key={selected.approvalId} className="rounded-lg border border-slate-200 dark:border-slate-800 p-3 text-xs" data-approval-details>
                  <summary className="cursor-pointer font-semibold text-slate-700 dark:text-slate-200">Details</summary>
                  <div className="mt-2">
                    {card ? <DecisionHoldBody card={card} /> : <p className="whitespace-pre-wrap">{brief.details}</p>}
                  </div>
                </details>
              )}
              {selected.request && (
                <div className="space-y-3">
                  {post ? <LinkedInPostPreview approval={selected} post={post} who={nameOf(selected.agentId)} /> : <RequestSummaryView summary={requestSummary(nameOf(selected.agentId), selected.route, selected.request.method, bodyText(selected.request))} />}
                  {showRaw && <RawRequest request={selected.request} />}
                </div>
              )}
            </div>
              </>
            ) : null}
          </div>
        </div>
      )}

      {pending && (
        <Dialog
          title={
            pending.choiceName
              ? `${pending.choiceName}?`
              : pending.decision === 'approve'
              ? isDecisionHold(pending.approval)
                ? pending.approval.hold?.requiresCap
                  ? 'Approve this spend?'
                  : 'Approve this decision?'
                : post
                  ? 'Post this to LinkedIn?'
                  : 'Approve this?'
              : isDecisionHold(pending.approval)
                ? 'Reject this?'
                : pending.notes
                  ? 'Send back with notes?'
                  : 'Reject this?'
          }
          tone={pending.decision === 'approve' ? 'default' : 'danger'}
          busy={busy}
          onClose={() => setPending(null)}
          footer={
            <>
              <button onClick={() => setPending(null)} disabled={busy} className="px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40">
                Cancel
              </button>
              <button
                data-autofocus
                onClick={submit}
                disabled={busy}
                className={`px-4 py-1.5 rounded-lg text-xs font-semibold text-white disabled:opacity-40 ${pending.decision === 'approve' ? 'bg-emerald-600 hover:bg-emerald-500' : 'bg-rose-600 hover:bg-rose-500'}`}
              >
                {busy
                  ? 'Sending…'
                  : pending.decision === 'approve'
                    ? post && !isDecisionHold(pending.approval)
                      ? 'Approve and post'
                      : 'Approve'
                    : isDecisionHold(pending.approval)
                      ? 'Reject'
                      : pending.notes
                        ? 'Send back'
                        : 'Reject'}
              </button>
            </>
          }
        >
          <p>
            {pending.choiceName ? `${pending.choiceName}. ` : ''}
            {pending.decision === 'approve'
              ? approveConfirm(pending.approval, { capUsd: pending.capUsd, linkedIn: Boolean(post) && !isDecisionHold(pending.approval), agentName: nameOf(pending.approval.agentId) })
              : rejectConfirm(pending.approval, pending.notes, nameOf(pending.approval.agentId))}
          </p>
          {pending.notes && <blockquote className="border-l-2 border-slate-300 dark:border-slate-700 pl-3 italic">{pending.notes}</blockquote>}
          {error ? <ErrorBanner error={error} /> : null}
        </Dialog>
      )}

      {skillDecision && (
        <DecisionDialog
          decision={skillDecision}
          onClose={() => setSkillDecision(null)}
          onDone={(message) => {
            const decidedId = selectedSkillListed?.id;
            setSkillDecision(null);
            setNotice(message);
            if (decidedId) {
              const next = nextSkillReviewId(skillItems, decidedId);
              if (next) setSelectedId(next);
            }
            setDecidedVersion((v) => v + 1);
            onRefresh();
          }}
        />
      )}
      {skillAdoption && (
        <AdoptionDialog
          action={skillAdoption}
          onClose={() => setSkillAdoption(null)}
          onDone={(message) => {
            const decidedId = selectedSkillListed?.id;
            setSkillAdoption(null);
            setNotice(message);
            if (decidedId) {
              const next = nextSkillReviewId(skillItems, decidedId);
              if (next) setSelectedId(next);
            }
            setDecidedVersion((v) => v + 1);
            onRefresh();
          }}
        />
      )}
    </div>
  );
};

export const ApprovalsView: React.FC<ApprovalsViewProps> = ({ approvals, onRefresh, agents }) => {
  const { whoami, user } = useAuth();
  const { canDecideSkills } = usePermissions();
  // X1203: no fleet-wide approver role. An admin, the agent's owner, or a person named on a decision hold decides.
  const canDecideFor = (a: ApprovalItem): boolean => canDecideApproval(whoami, a);
  return <ApprovalsPanel approvals={approvals} onRefresh={onRefresh} canDecide={false} canDecideFor={canDecideFor} agents={agents} me={{ actor: whoami?.actor, name: user?.name }} canDecideSkills={canDecideSkills} />;
};
