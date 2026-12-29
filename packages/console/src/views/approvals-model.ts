// #520: what the Approvals page shows for a GAP-259 decision hold. The payload shape is whatever the
// conductor already sends (a budget object, or a bare number). Richer fields (stories, DoR, rates, a
// FinOps link) are rendered when they are present. Fields the conductor does not send stay on
// BeerCanLabs/agentic-sdlc#136; this module does not invent them.
import type { AgentRecord, ApprovalItem } from '../api/types.js';
import { agentDisplayName } from '../copy/plain-state.js';

/** The page subtitle for an egress hold or a tool call. Kept identical to the pre-#520 copy. */
export const EGRESS_PAGE_INTRO =
  'Waiting for your approval: nothing here has been sent. Approving sends exactly what you see, once.';

/** The page subtitle while a decision hold is selected. The run is not paused, and approving sends nothing. */
export const DECISION_PAGE_INTRO = 'A decision the agent asked for. The run is not paused, and approving sends nothing.';

/** The page subtitle while a pending skill version or adoption is selected. */
export const SKILL_PAGE_INTRO = 'A skill version or adoption waiting for an admin.';

/** GAP-446: the page subtitle when nothing is waiting, so it never says "nothing here has been sent" over an empty list. */
export const NOTHING_WAITING_INTRO = 'Nothing waiting for you.';

/** GAP-446: the page subtitle on the Decided tab. */
export const DECIDED_PAGE_INTRO = 'What was decided here, by whom and when, newest first.';

/** GAP-446: the subtitle under the heading follows what is waiting (and what is selected). */
export function pageIntro(tab: 'waiting' | 'decided', waiting: number, selected: ApprovalItem | null | undefined): string {
  if (tab === 'decided') return DECIDED_PAGE_INTRO;
  if (waiting === 0 || !selected) return NOTHING_WAITING_INTRO;
  return isDecisionHold(selected) ? DECISION_PAGE_INTRO : EGRESS_PAGE_INTRO;
}

/** GAP-446: how many recent decisions the Decided tab lists. */
export const DECIDED_LIMIT = 50;

/** GAP-446: the approvals a person decided (approved, rejected, or approved and then used), newest decision first. */
export function decidedApprovals(all: ReadonlyArray<ApprovalItem>, limit = DECIDED_LIMIT): ApprovalItem[] {
  return all
    .filter((a) => (a.state === 'approved' || a.state === 'rejected' || a.state === 'consumed') && Boolean(a.decidedAt))
    .sort((x, y) => (y.decidedAt ?? '').localeCompare(x.decidedAt ?? ''))
    .slice(0, limit);
}

export type DecisionResultTone = 'approved' | 'rejected' | 'sent';

/**
 * GAP-446: the result of a decision, in words. `consumed` means the factory used the approval: a held request was sent,
 * a tool call was made, a change was applied. An approved held request not used yet reads APPROVED_WAITING (GAP-455), and
 * the Decided entry says when it goes and where to check (sendHint).
 */
export function decisionResult(a: ApprovalItem): { label: string; tone: DecisionResultTone } {
  if (a.state === 'rejected') {
    if (a.kind === 'held' && a.notes) return { label: 'Sent back with notes', tone: 'rejected' };
    return { label: 'Rejected', tone: 'rejected' };
  }
  if (a.state === 'consumed') {
    if (a.kind === 'held') return { label: 'Sent', tone: 'sent' };
    if (a.kind === 'change') return { label: 'Applied', tone: 'sent' };
    return { label: 'Done', tone: 'sent' };
  }
  if (a.kind === 'held') return { label: APPROVED_WAITING, tone: 'approved' };
  const cap = a.kind === 'decision' && typeof a.capUsd === 'number' ? ` with a cap of ${formatUsd(a.capUsd)}` : '';
  return { label: `Approved${cap}`, tone: 'approved' };
}

/** GAP-451 (d6): how often the page reads the decided list again while an approved held request is not sent yet. */
export const SEND_RECHECK_MS = 10_000;

/** GAP-455: the Decided badge for an approved held request the factory has not sent yet. */
export const APPROVED_WAITING = 'Approved, waiting to send';

/** E9: how the factory said it told the agent of a decision (POST /approvals/:id `delivered`). */
export type DecisionDelivery = 'mailbox' | 'run' | 'not_delivered';

/**
 * GAP-456 (d17 r5 d2): the one sentence about when an approved held request goes and where it shows Sent. The banner after
 * Approve and the Decided card both say it, so they cannot disagree. It is what the factory does (control plane
 * `deliverDecision`, E9): on approval it hands the decision to the agent at once, into its live run's mailbox, or by
 * starting a new run with it; the agent then sends the identical request again and the factory releases it. Only when that
 * start fails (`not_delivered`) does the request not go. The card, read later without the factory's answer, says the
 * usual case unless this page saw the start fail.
 */
export function sendHint(who: string, delivered?: DecisionDelivery | string): string {
  const seconds = Math.max(1, Math.round(SEND_RECHECK_MS / 1000));
  const where = `the Decided tab checks every ${seconds} seconds and shows Sent once it has gone.`;
  if (delivered === 'not_delivered') {
    return `The factory could not start ${who} to send it, so it has not gone. It shows as ${APPROVED_WAITING} until ${who} sends it; ${where}`;
  }
  return `The factory gives ${who} your approval at once, starting ${who} if it is not working, and ${who} sends it then. Until it has gone it shows as ${APPROVED_WAITING}; ${where}`;
}

/** GAP-451 (d6): true while a decided held request is approved but the factory has not recorded its send. */
export function awaitingSend(a: Pick<ApprovalItem, 'kind' | 'state'>): boolean {
  return a.kind === 'held' && a.state === 'approved';
}

/**
 * GAP-451 (d6): the line shown after a decision. It never claims a send: an approved held request "will" be sent, and
 * the line says when it goes and where to check (sendHint), then "Sent" once the factory used it.
 */
export function decisionNotice(opts: {
  decision: 'approve' | 'reject';
  approval: Pick<ApprovalItem, 'kind' | 'state'> & { hold?: unknown };
  decisionHold: boolean;
  who: string;
  notes?: string;
  delivered?: string;
}): string {
  const { decision, approval, decisionHold, who, notes, delivered } = opts;
  const heard = decisionHold
    ? delivered === 'mailbox'
      ? `${who} has the decision`
      : delivered === 'run'
        ? `${who} was started with the decision`
        : delivered === 'not_delivered'
          ? `${who} could not be told (see the ledger)`
          : undefined
    : delivered === 'mailbox'
      ? `${who} has it now`
      : delivered === 'run'
        ? `${who} was started to send it`
        : delivered === 'not_delivered'
          ? `${who} could not be told (see the ledger)`
          : undefined;
  if (decision === 'approve' && approval.kind === 'held' && !decisionHold) {
    // GAP-456: the same sentence the Decided card shows (sendHint).
    return `Approved. ${sendHint(who, delivered)}`;
  }
  const what =
    decision === 'approve'
      ? decisionHold
        ? 'Approved. The run was not paused, and nothing was sent'
        : 'Approved'
      : decisionHold
        ? 'Rejected. Nothing was sent'
        : notes
          ? `Sent back to ${who} with your notes`
          : 'Rejected. Nothing was sent';
  return heard ? `${what}; ${heard}.` : `${what}.`;
}

/** GAP-451 (d6): the line once the factory has recorded the send of the held request just approved. */
export function sentNotice(who: string): string {
  return `Sent. ${who} sent it, exactly as you approved it.`;
}

/** GAP-446: who decided, in words. The signed-in person reads as their name and "(you)"; anyone else by their sign-in. */
export function deciderName(decidedBy: string | undefined, me: { actor?: string; name?: string } = {}): string {
  if (!decidedBy) return 'someone';
  if (me.actor && decidedBy === me.actor) return me.name?.trim() ? `${me.name.trim()} (you)` : 'You';
  const i = decidedBy.indexOf(':');
  const rest = i >= 0 ? decidedBy.slice(i + 1) : decidedBy;
  return rest.trim() || decidedBy;
}

/** Shown when the payload has no story list. Exact copy from the #520 plan. */
export const STORIES_NOT_FILED = 'stories not filed yet';

/**
 * A cap in USD, from a number or the text a person types. `null` when it is not one.
 * Same amounts the control plane accepts (`parseCapUsd` in `packages/control-plane/src/decision-holds.ts`):
 * `2500`, `2500.5`, `$2,500.00`.
 */
const CAP_TEXT = /^\$?\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?$/;

export function parseCapUsd(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 && v <= 1e9 ? v : null;
  if (typeof v !== 'string') return null;
  const m = v.trim().match(CAP_TEXT);
  if (!m) return null;
  const n = Number(`${m[1].replace(/,/g, '')}${m[2] ?? ''}`);
  return Number.isFinite(n) && n <= 1e9 ? n : null;
}

/** The text to put in the cap field for a payload number, or '' when it is not a usable cap. */
export function capInputFromNumber(n: number): string {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 1e9) return '';
  const plain = String(n);
  const parsed = parseCapUsd(plain);
  if (parsed !== null && Math.abs(parsed - n) < 1e-9) return plain;
  const text = (Math.round(n * 100) / 100).toFixed(2);
  return parseCapUsd(text) === null ? '' : text;
}

export function formatUsd(n: number): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '';
  const sign = n < 0 ? '-' : '';
  const [whole, frac] = (Math.round(Math.abs(n) * 100) / 100).toFixed(2).split('.');
  return `${sign}$${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${frac}`;
}

export interface RoleCostRow {
  stage: string;
  role: string;
  model: string;
  costUsd?: number;
}

export interface StoryRow {
  title: string;
  dor?: string;
  dod?: string;
  costUsd?: number;
}

export interface EpicRow {
  title: string;
  dor?: string;
  dod?: string;
}

export interface StageCostRow {
  stage: string;
  costUsd?: number;
}

export interface ModelRateRow {
  model: string;
  inputPerMTok?: number;
  outputPerMTok?: number;
}

export interface BudgetView {
  /** Set when `payload.budget` is a number rather than an estimate object. */
  amountOnly?: number;
  expectedUsd?: number;
  p90Usd?: number;
  modelCostUsd?: number;
  infraCostUsd?: number;
  method?: string;
  uncertainty?: string;
  estimate?: string;
  effortPasses?: number;
  passesPerStory?: number;
  byAgent: RoleCostRow[];
  byStage: StageCostRow[];
  byStory: StoryRow[];
  rates: ModelRateRow[];
}

export interface DecisionCard {
  title: string;
  summary: string;
  link?: string;
  requestKey?: string;
  agentId: string;
  runId: string;
  approvers: string[];
  requiresCap: boolean;
  budget?: BudgetView;
  stories: StoryRow[];
  /** True when at least one story row was present (possibly with DoR / DoD). */
  storiesFiled: boolean;
  epics: EpicRow[];
  finopsUrl?: string;
}

export function isDecisionHold(a: ApprovalItem | undefined | null): a is ApprovalItem & { kind: 'decision' } {
  return a?.kind === 'decision';
}

export function isChangeApproval(a: ApprovalItem | undefined | null): a is ApprovalItem & { kind: 'change' } {
  return a?.kind === 'change';
}

export function changeSummary(a: ApprovalItem): { heading: string; detail: string; expiresAt?: string } | null {
  if (!isChangeApproval(a)) return null;
  const c = a.change;
  if (!c && a.tool === 'change:model-access') {
    return { heading: 'Use a model kept for approved agents', detail: 'Only an admin can see and decide this request.', expiresAt: a.expiresAt };
  }
  if (!c) {
    return {
      heading: a.tool || 'Configuration change',
      detail: 'Only an owner of this agent or a fleet admin can view and decide this change.',
      expiresAt: a.expiresAt,
    };
  }
  if (c.type === 'model-access') {
    return {
      heading: `Use ${c.model}`,
      detail: `Use: ${c.useCase}`,
      expiresAt: a.expiresAt,
    };
  }
  if (c.type === 'privacy-unprotect') {
    return {
      heading: `Unprotect source ${c.source}`,
      detail: `Allows ${a.agentId} to use ${c.source} without group-protection restrictions once approved.`,
      expiresAt: a.expiresAt,
    };
  }
  if (c.type === 'privacy-share') {
    return {
      heading: `Share ${c.categories.join(', ')} with ${c.role}`,
      detail: `Allows ${a.agentId} to share ${c.categories.join(', ')} in complete rooms where every participant holds ${c.role} (or is owner).`,
      expiresAt: a.expiresAt,
    };
  }
  return {
    heading: `Assign roles to ${c.provider}:${c.identity}`,
    detail: c.roles.length ? `Set agent roles to: ${c.roles.join(', ')}.` : 'Remove agent roles for this person.',
    expiresAt: a.expiresAt,
  };
}

/** Approve stays off while a requiresCap hold has no usable cap. Reject is never blocked by this. */
export function approveBlocked(a: ApprovalItem, capText: string): boolean {
  if (!isDecisionHold(a) || !a.hold?.requiresCap) return false;
  return parseCapUsd(capText) === null;
}

/** What Approve / Reject hand to `decideApproval`. Egress Reject drops notes, matching the button that clears them. */
export function decisionSubmit(
  a: ApprovalItem,
  decision: 'approve' | 'reject',
  notes: string,
  capText: string,
): { blocked: true } | { blocked: false; notes?: string; capUsd?: number } {
  if (decision === 'approve' && approveBlocked(a, capText)) return { blocked: true };
  const trimmed = notes.trim();
  const sendNotes = decision === 'reject' && !isDecisionHold(a) ? undefined : trimmed || undefined;
  const capUsd = decision === 'approve' && isDecisionHold(a) && a.hold?.requiresCap ? (parseCapUsd(capText) ?? undefined) : undefined;
  return { blocked: false, notes: sendNotes, capUsd };
}

/**
 * `passes_per_story` is the revision assumption. `effort_passes` is the total
 * (stories times that assumption), not the assumption itself.
 */
export function revisionLines(budget: BudgetView): string[] {
  const out: string[] = [];
  if (budget.passesPerStory !== undefined) out.push(`Passes per story: ${budget.passesPerStory}`);
  if (budget.effortPasses !== undefined) out.push(`Effort passes: ${budget.effortPasses}`);
  return out;
}

/** Confirm-dialog body. Decision holds never say the run is paused or that an egress request will be sent. */
export function approveConfirm(a: ApprovalItem, opts: { capUsd?: number; linkedIn?: boolean; agentName?: string } = {}): string {
  const who = opts.agentName || a.agentId;
  if (isChangeApproval(a) && a.change?.type === 'model-access') {
    return `${who} may then use ${a.change.model}. Its owner still chooses when.`;
  }
  if (isChangeApproval(a)) {
    return `This does not pause the run. Approving applies this change to ${who}.`;
  }
  if (isDecisionHold(a)) {
    const cap = opts.capUsd !== undefined ? ` with a cap of ${formatUsd(opts.capUsd)}` : '';
    return `The run is not paused. Approving records this decision${cap}. Nothing is sent.`;
  }
  if (a.kind === 'held') {
    return `${who} will send exactly what you reviewed, once${opts.linkedIn ? ', and it goes live on your LinkedIn profile' : ''}. Any change would need your approval again.`;
  }
  return 'The run continues and makes this tool call once.';
}

export function rejectConfirm(a: ApprovalItem, notes: string, agentName?: string): string {
  const who = agentName || a.agentId;
  if (isChangeApproval(a) && a.change?.type === 'model-access') {
    return `${who} cannot use ${a.change.model}.${notes.trim() ? ' Your notes are saved with the decision.' : ''}`;
  }
  if (isChangeApproval(a)) {
    return `Rejecting changes nothing on ${who}.${notes.trim() ? ' Your notes are saved with the decision.' : ''}`;
  }
  if (isDecisionHold(a)) return `Nothing is sent. ${who} is told it was rejected${notes.trim() ? ', with your notes' : ''}.`;
  if (notes.trim()) return `Nothing is sent. ${who} gets your notes and can submit a revised version for you to review.`;
  return `Nothing is sent, and ${who} is told it was rejected.`;
}

const DOR_KEYS = ['dor', 'dor_status', 'dorStatus', 'definition_of_ready', 'ready'];
const DOD_KEYS = ['dod', 'dod_status', 'dodStatus', 'definition_of_done', 'done'];
const FINOPS_KEYS = ['finops_url', 'finops_link', 'estimate_url', 'estimate_link', 'estimate_comment_url', 'comment_url', 'commit_url'];

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function text(v: unknown): string {
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  return '';
}

function num(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim())) {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function httpsUrl(v: unknown): string | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined;
  try {
    const u = new URL(v.trim());
    if (u.protocol !== 'https:' || u.username || u.password) return undefined;
    return u.toString();
  } catch {
    return undefined;
  }
}

function statusText(v: unknown): string | undefined {
  if (typeof v === 'boolean') return v ? 'pass' : 'not passed';
  const direct = text(v);
  if (direct && typeof v !== 'object') return direct;
  const rec = asRecord(v);
  if (!rec) return undefined;
  const nested = text(rec.status ?? rec.state ?? rec.result);
  return nested || undefined;
}

function pick(rec: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const s = statusText(rec[k]);
    if (s) return s;
  }
  return undefined;
}

function storyRow(v: unknown): StoryRow {
  if (typeof v === 'string') return { title: v.trim() };
  const rec = asRecord(v) ?? {};
  return {
    title: text(rec.title ?? rec.name ?? rec.summary ?? rec.story ?? rec.id),
    dor: pick(rec, DOR_KEYS),
    dod: pick(rec, DOD_KEYS),
    costUsd: num(rec.cost_usd ?? rec.costUsd),
  };
}

function epicRow(v: unknown): EpicRow {
  if (typeof v === 'string') return { title: v.trim() };
  const rec = asRecord(v) ?? {};
  return {
    title: text(rec.title ?? rec.name ?? rec.summary ?? rec.id),
    dor: pick(rec, DOR_KEYS),
    dod: pick(rec, DOD_KEYS),
  };
}

function listOf(v: unknown): unknown[] | undefined {
  return Array.isArray(v) ? v : undefined;
}

function epicSource(payload: Record<string, unknown> | undefined, budget: Record<string, unknown> | undefined): unknown[] | undefined {
  return listOf(payload?.epics) ?? listOf(budget?.epics);
}

function storySource(payload: Record<string, unknown> | undefined, budget: Record<string, unknown> | undefined, epics: unknown[] | undefined): unknown[] | undefined {
  const direct = listOf(payload?.stories) ?? listOf(budget?.stories);
  if (direct) return direct;
  if (!epics) return undefined;
  const nested: unknown[] = [];
  let any = false;
  for (const epic of epics) {
    const stories = listOf(asRecord(epic)?.stories);
    if (stories) {
      any = true;
      nested.push(...stories);
    }
  }
  return any ? nested : undefined;
}

function roleRows(v: unknown): RoleCostRow[] {
  const list = listOf(v);
  if (!list) return [];
  return list.map((item) => {
    const rec = asRecord(item) ?? {};
    return {
      stage: text(rec.stage),
      role: text(rec.role),
      model: text(rec.model),
      costUsd: num(rec.cost_usd ?? rec.costUsd),
    };
  });
}

function stageRows(v: unknown): StageCostRow[] {
  const list = listOf(v);
  if (list) {
    return list.map((item) => {
      const rec = asRecord(item) ?? {};
      return { stage: text(rec.stage ?? rec.name), costUsd: num(rec.cost_usd ?? rec.costUsd ?? rec.cost) };
    });
  }
  const rec = asRecord(v);
  if (!rec) return [];
  return Object.entries(rec).map(([stage, val]) => ({
    stage,
    costUsd: num(val) ?? num(asRecord(val)?.cost_usd),
  }));
}

function rateRows(v: unknown): ModelRateRow[] {
  const list = listOf(v);
  if (list) {
    return list
      .map((item) => {
        const rec = asRecord(item) ?? {};
        return {
          model: text(rec.model ?? rec.name ?? rec.id),
          inputPerMTok: num(rec.input_per_mtok ?? rec.input_per_1m ?? rec.inputPerMTok ?? rec.input),
          outputPerMTok: num(rec.output_per_mtok ?? rec.output_per_1m ?? rec.outputPerMTok ?? rec.output),
        };
      })
      .filter((r) => r.model || r.inputPerMTok !== undefined || r.outputPerMTok !== undefined);
  }
  const rec = asRecord(v);
  if (!rec) return [];
  return Object.entries(rec).map(([model, val]) => {
    const inner = asRecord(val);
    if (!inner) return { model, inputPerMTok: num(val) };
    return {
      model,
      inputPerMTok: num(inner.input_per_mtok ?? inner.input_per_1m ?? inner.input),
      outputPerMTok: num(inner.output_per_mtok ?? inner.output_per_1m ?? inner.output),
    };
  });
}

function finopsFrom(rec: Record<string, unknown> | undefined): string | undefined {
  if (!rec) return undefined;
  for (const key of FINOPS_KEYS) {
    const url = httpsUrl(rec[key]);
    if (url) return url;
  }
  return undefined;
}

function readBudget(payload: Record<string, unknown> | undefined): { budget?: BudgetView; finopsUrl?: string } {
  const finopsOnPayload = finopsFrom(payload);
  const raw = payload?.budget;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return { budget: emptyBudget({ amountOnly: raw }), finopsUrl: finopsOnPayload };
  }
  const b = asRecord(raw);
  if (!b) return { finopsUrl: finopsOnPayload };
  const estimateRaw = b.estimate;
  const estimateUrl = httpsUrl(estimateRaw);
  const estimate = typeof estimateRaw === 'string' && !estimateUrl ? estimateRaw.trim() : undefined;
  const budget = emptyBudget({
    expectedUsd: num(b.total_expected_usd),
    p90Usd: num(b.total_p90_usd),
    modelCostUsd: num(b.model_cost_usd),
    infraCostUsd: num(b.infra_cost_usd),
    method: text(b.method) || undefined,
    uncertainty: text(b.uncertainty) || undefined,
    estimate: estimate || undefined,
    effortPasses: num(b.effort_passes ?? payload?.effort_passes),
    passesPerStory: num(b.passes_per_story ?? payload?.passes_per_story),
    byAgent: roleRows(b.by_agent),
    byStage: stageRows(b.by_stage),
    byStory: (listOf(b.by_story) ?? []).map(storyRow),
    rates: rateRows(b.model_rates ?? b.rates ?? payload?.model_rates),
  });
  const finopsUrl = finopsFrom(b) ?? estimateUrl ?? finopsOnPayload;
  const has =
    budget.expectedUsd !== undefined ||
    budget.p90Usd !== undefined ||
    budget.modelCostUsd !== undefined ||
    budget.infraCostUsd !== undefined ||
    budget.method ||
    budget.uncertainty ||
    budget.estimate ||
    budget.effortPasses !== undefined ||
    budget.passesPerStory !== undefined ||
    budget.byAgent.length > 0 ||
    budget.byStage.length > 0 ||
    budget.byStory.length > 0 ||
    budget.rates.length > 0;
  return { budget: has ? budget : undefined, finopsUrl };
}

function emptyBudget(over: Omit<BudgetView, 'byAgent' | 'byStage' | 'byStory' | 'rates'> & Partial<Pick<BudgetView, 'byAgent' | 'byStage' | 'byStory' | 'rates'>>): BudgetView {
  return {
    byAgent: [],
    byStage: [],
    byStory: [],
    rates: [],
    ...over,
  };
}

/** GAP-441: plain names for the connections an agent sends through, instead of the factory's route id. */
const CONNECTION_NAMES: Record<string, string> = {
  models: 'the AI model connection',
  mcp: "the factory's tools",
  linkedin: 'LinkedIn',
  github: 'GitHub',
  slack: 'Slack',
  discord: 'Discord',
  gmail: 'Gmail',
  google: 'Google',
};

/** The plain name of the connection a request goes through. An unknown one reads as its name in words. */
export function connectionName(route: string | undefined): string {
  if (!route) return 'a connection';
  return CONNECTION_NAMES[route.toLowerCase()] ?? route.replace(/[-_]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
}

/** GAP-448: a held request in plain words, for the Approvals default view (the exact request is behind Technical details). */
export interface RequestSummary {
  sentence: string;
  /** The simple fields the request sends, by a readable name. */
  fields: Array<[string, string]>;
  /** The other parts it sends, named, when there are any. */
  more?: string;
}

const VERBS: Record<string, string> = { GET: 'read something', POST: 'send something', PUT: 'change something', PATCH: 'change something', DELETE: 'delete something' };
/** A method in plain words, with the method itself for whoever fixes the skill: "Send something (POST)". */
export const actionWords = (method: string) => {
  const words = VERBS[method.toUpperCase()] ?? 'send something';
  return `${words.charAt(0).toUpperCase()}${words.slice(1)} (${method.toUpperCase()})`;
};
const readable = (key: string) => {
  const words = key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

export function requestSummary(who: string, route: string | undefined, method: string, body: string): RequestSummary {
  const verb = VERBS[method.toUpperCase()] ?? 'send something';
  const sentence = `${who} asks to ${verb} through ${connectionName(route)}. Nothing is sent until you approve.`;
  let parsed: unknown;
  try {
    parsed = body.trim() ? JSON.parse(body) : undefined;
  } catch {
    parsed = undefined;
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const fields: Array<[string, string]> = [];
    const other: string[] = [];
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') fields.push([readable(k), clip(String(v), 500)]);
      else if (v !== null && v !== undefined) other.push(readable(k).toLowerCase());
    }
    return { sentence, fields, ...(other.length ? { more: `It also sends: ${other.join(', ')}.` } : {}) };
  }
  return { sentence, fields: body.trim() ? [['Message', clip(body.trim(), 1000)]] : [] };
}

/** The name a person reads for the agent behind an approval: its display name when the fleet has it, else its id. */
export function approvalAgentName(agentId: string, agents: ReadonlyArray<Pick<AgentRecord, 'id' | 'name' | 'houseStaff'>> = []): string {
  const agent = agents.find((a) => a.id === agentId);
  return agent ? agentDisplayName(agent) : agentId;
}

/** The list label. LinkedIn posts and held requests keep the wording they had before decision holds. */
export function approvalLabel(a: ApprovalItem): string {
  if (a.request?.preview === 'linkedin-post') return 'LinkedIn post';
  if (a.kind === 'held') return `Request to ${connectionName(a.route)}`;
  if (a.kind === 'decision') return a.hold?.title?.trim() || a.tool;
  if (a.kind === 'change') {
    const summary = changeSummary(a);
    if (summary) return summary.heading;
  }
  return a.tool;
}

export function decisionCard(a: ApprovalItem): DecisionCard | null {
  if (!isDecisionHold(a)) return null;
  const hold = a.hold;
  const payload = asRecord(hold?.payload);
  const budgetRec = asRecord(payload?.budget);
  const epics = (epicSource(payload, budgetRec) ?? []).map(epicRow).filter((e) => e.title || e.dor || e.dod);
  const storiesRaw = storySource(payload, budgetRec, epicSource(payload, budgetRec));
  const stories = (storiesRaw ?? []).map(storyRow).filter((s) => s.title || s.dor || s.dod || s.costUsd !== undefined);
  const { budget, finopsUrl } = readBudget(payload);
  return {
    title: hold?.title?.trim() || a.tool,
    summary: hold?.summary?.trim() ?? '',
    link: httpsUrl(hold?.link),
    requestKey: hold?.requestKey,
    agentId: a.agentId,
    runId: a.runId,
    approvers: (hold?.approvers ?? []).filter((x): x is string => typeof x === 'string' && x.trim() !== ''),
    requiresCap: Boolean(hold?.requiresCap),
    budget,
    stories,
    storiesFiled: stories.length > 0,
    epics,
    finopsUrl,
  };
}

/** Cap field default: the payload P90 when this hold requires a cap and that number is usable. */
export function defaultCapText(a: ApprovalItem | undefined | null): string {
  if (!a) return '';
  const card = decisionCard(a);
  if (!card?.requiresCap || card.budget?.p90Usd === undefined) return '';
  return capInputFromNumber(card.budget.p90Usd);
}

/** One labeled choice on a decision hold. Each still records approve or reject on the existing endpoint. */
export interface DecisionChoice {
  name: string;
  recommended: boolean;
  records: 'approve' | 'reject';
}

/** What the Approvals card leads with. `readable` is false when the brief cannot be mapped safely. */
export interface DecisionBriefView {
  readable: boolean;
  question: string;
  whyNow: string;
  choices: DecisionChoice[];
  details: string;
}

const FALLBACK_CHOICES: DecisionChoice[] = [
  { name: 'Approve', recommended: false, records: 'approve' },
  { name: 'Reject', recommended: false, records: 'reject' },
];

function approveFirst(choices: DecisionChoice[]): DecisionChoice[] {
  return [...choices].sort((a, b) => Number(b.records === 'approve') - Number(a.records === 'approve'));
}

/** First sentence only, so the card never leads with a paragraph. */
export function firstSentence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const match = trimmed.match(/^(.+?[.!?])(?:\s|$)/);
  return (match ? match[1] : trimmed).trim();
}

/** Known producer pairs. First names approve, second names reject. Order in the brief is not used. */
const KNOWN_CHOICES: Record<string, 'approve' | 'reject'> = {
  'accept and plan it': 'approve',
  'reject and close it': 'reject',
  'approve with a cap': 'approve',
  'do not approve': 'reject',
  'raise the cap': 'approve',
  'leave it paused': 'reject',
  approve: 'approve',
  reject: 'reject',
  yes: 'approve',
  no: 'reject',
};

function normalizeChoice(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

function recommendationName(raw: unknown): string | undefined {
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  const rec = asRecord(raw);
  const option = rec ? text(rec.option) : '';
  return option || undefined;
}

/**
 * Map a choice name to approve or reject. Returns null when the name is not a clear yes or no,
 * so the card can fall back instead of recording the wrong outcome.
 * Known pairs win over keyword matching. A negated approve is a reject. Unknown names stay unmapped.
 */
export function mapChoiceOutcome(name: string, explicit?: unknown): 'approve' | 'reject' | null {
  const fromField =
    explicit === 'approve' || explicit === 'reject'
      ? explicit
      : typeof explicit === 'string' && /^(approve|approved|yes)$/i.test(explicit.trim())
        ? 'approve'
        : typeof explicit === 'string' && /^(reject|rejected|no)$/i.test(explicit.trim())
          ? 'reject'
          : null;
  const n = normalizeChoice(name);
  const known = n ? KNOWN_CHOICES[n] : undefined;
  const negated = /^(do not|don't|dont|never)\s+(approve|accept)\b/.test(n);
  const fromName = known ?? (negated ? 'reject' : null);
  if (fromField && fromName && fromField !== fromName) return null;
  return fromField ?? fromName;
}

function asChoiceList(raw: unknown): Array<{ name: string; recommended: boolean; explicit?: unknown }> | null {
  if (!Array.isArray(raw) || raw.length < 2) return null;
  const out: Array<{ name: string; recommended: boolean; explicit?: unknown }> = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      const recommended = /\(\s*recommended\s*\)/i.test(item);
      const name = item.replace(/\(\s*recommended\s*\)/i, '').replace(/[:.].*$/, '').trim();
      if (!name) return null;
      out.push({ name, recommended });
      continue;
    }
    const rec = asRecord(item);
    if (!rec) return null;
    const name = text(rec.name ?? rec.label ?? rec.title ?? rec.choice);
    if (!name) return null;
    const recommended = rec.recommended === true || /\(\s*recommended\s*\)/i.test(name) || text(rec.mark).toLowerCase() === 'recommended';
    out.push({
      name: name.replace(/\(\s*recommended\s*\)/i, '').trim(),
      recommended,
      explicit: rec.records ?? rec.decision ?? rec.outcome ?? rec.recordsAs,
    });
  }
  return out;
}

function choicesFromMapped(raw: Array<{ name: string; recommended: boolean; explicit?: unknown }>, recommendation?: string): DecisionChoice[] | null {
  const mapped: DecisionChoice[] = [];
  for (const item of raw) {
    const records = mapChoiceOutcome(item.name, item.explicit);
    if (!records) return null;
    const recommended = item.recommended || Boolean(recommendation && item.name.toLowerCase() === recommendation.trim().toLowerCase());
    mapped.push({ name: item.name, recommended, records });
  }
  const outcomes = new Set(mapped.map((c) => c.records));
  if (!outcomes.has('approve') || !outcomes.has('reject')) return null;
  if (mapped.filter((c) => c.recommended).length > 1) {
    return mapped.map((c) => ({ ...c, recommended: false }));
  }
  return mapped;
}

function structuredBrief(payload: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!payload) return undefined;
  const nested = asRecord(payload.brief);
  if (nested) return nested;
  if (payload.decision || payload.options || payload.choices) return payload;
  return undefined;
}

const PLAIN_SECTION = /^(MY RECOMMENDATION|WHAT I NEED FROM YOU|ALSO RELEVANT|THE DECISION|WHY NOW|WHAT HAPPENS NEXT)\b/i;

function parsePlainBrief(summary: string): { question: string; whyNow: string; options: Array<{ name: string; recommended: boolean }>; recommendation?: string } | null {
  const textBlock = summary.replace(/\r\n/g, '\n');
  const decision = textBlock.match(/THE DECISION:\s*(.+)/i);
  const question = decision?.[1]?.trim() ?? '';
  const why = textBlock.match(/WHY NOW:\s*(.+)/i);
  const whyNow = why ? firstSentence(why[1]) : '';
  const optionsAt = textBlock.search(/YOUR OPTIONS/i);
  if (!question || optionsAt < 0) return null;
  const block = textBlock.slice(optionsAt).split('\n').slice(1);
  const options: Array<{ name: string; recommended: boolean }> = [];
  for (const line of block) {
    if (PLAIN_SECTION.test(line.trim())) break;
    const m = line.match(/^\s*(?:[-*]|\d+[.)])\s+(.+)$/);
    if (!m) continue;
    const raw = m[1].trim();
    if (/^to choose\b/i.test(raw)) continue;
    const recommended = /\(\s*recommended\s*\)/i.test(raw);
    const name = raw.replace(/\(\s*recommended\s*\)/i, '').split(':')[0].trim();
    if (name) options.push({ name, recommended });
  }
  if (options.length < 2) return null;
  const rec = textBlock.match(/MY RECOMMENDATION:\s*([^,\n]+)/i);
  return { question, whyNow, options, recommendation: rec?.[1]?.trim() };
}

function fallbackBrief(question: string, details: string): DecisionBriefView {
  return { readable: false, question, whyNow: '', choices: FALLBACK_CHOICES, details };
}

/**
 * Lay out a decision hold from `payload.brief` when it is stored, otherwise from the stored brief text.
 * A brief that cannot be mapped with certainty falls back to Approve and Reject.
 */
export function decisionBrief(a: ApprovalItem): DecisionBriefView | null {
  if (!isDecisionHold(a)) return null;
  const hold = a.hold;
  const summary = hold?.summary?.trim() ?? '';
  const title = hold?.title?.trim() || a.tool;
  const payload = asRecord(hold?.payload);
  const structured = structuredBrief(payload);
  if (structured) {
    const question = text(structured.decision ?? structured.question) || title;
    const whyNow = firstSentence(text(structured.whyNow ?? structured.why_now ?? structured.why));
    const listed = asChoiceList(structured.options ?? structured.choices);
    const mapped = listed ? choicesFromMapped(listed, recommendationName(structured.recommendation)) : null;
    if (question && mapped) {
      return { readable: true, question, whyNow, choices: approveFirst(mapped), details: summary || text(structured.details) };
    }
  }
  const parsed = summary ? parsePlainBrief(summary) : null;
  if (parsed) {
    const mapped = choicesFromMapped(parsed.options, parsed.recommendation);
    if (mapped) return { readable: true, question: parsed.question, whyNow: parsed.whyNow, choices: approveFirst(mapped), details: summary };
  }
  return fallbackBrief(title, summary);
}
