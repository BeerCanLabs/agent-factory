import { failed, friendlyText } from '../components/friendly-error.js';
import { ErrorBanner } from '../components/ErrorBanner.js';
import React, { useEffect, useRef, useState } from 'react';
import { HouseStaffPanel } from '../components/HouseStaffPanel.js';
import {
  Cpu,
  Database,
  Clock,
  Send,
  Play,
  Square,
  Pause,
  AlertTriangle,
  RotateCcw,
  Trash2,
  Sliders,
  DollarSign,
  Shield,
  Users,
  Layers,
  UploadCloud,
  Puzzle,
  Sparkles,
  MessageSquare,
} from 'lucide-react';
import type { AgentRecord, ConsoleHandoff, ConsoleReplyCause, ConsoleReplyItem, OfferedModel } from '../api/types.js';
import { ChatMarkdown } from '../components/ChatMarkdown.js';
import {
  activeHandoff,
  conversationsAnswerFrom,
  conversationsLine,
  displayChatText,
  formatChatTimestamp,
  NO_REPLY_AFTER_MS,
  nextPollDelay,
  noReplyReason,
  POLL_MIN_MS,
  resolveAgentName,
  speakerLabel,
  stampOperatorTurnId,
  visibleChatEntries,
  type ConversationsAnswer,
} from '../components/chat-model.js';
import { usePermissions } from '../auth/usePermissions.js';
import { agentGroup, agentTabsFor, cannotReason, holdsOn, mayOnAgent, ownerLabel, showsFactoryInternals, type AgentGroup } from '../auth/privileges.js';
import { useAuth } from '../auth/CloudflareAuth.js';
import { factoryApi } from '../api/client.js';
import { PolicyEditor } from '../components/PolicyEditor.js';
import { deployStillInProgress } from '../components/rules-model.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { memorySizeLabel } from '../components/agent-facts.js';
import { ModelsView } from '../components/ModelsView.js';
import { isPersonalByomModel, isSubscriptionModel, modelDisplayLabel } from '../components/models-model.js';
import { outOfBudgetDetail, rowSpend } from '../components/fleet-model.js';
import { budgetLine, needsFirstBudget, noBudgetYetText } from '../components/spend-model.js';
import { BudgetEditor, useMaySetBudget } from '../components/BudgetEditor.js';
import { AlwaysWarm } from '../components/AlwaysWarm.js';
import { OwnersEditor, ACTOR_RE } from '../components/OwnersEditor.js';
export { ACTOR_RE };
import { AgentSkillsTab } from './skills/AgentSkillsTab.js';
import {
  chatHeaderLine,
  initialInfoEntry,
  isDmReplyItem,
  mergeConversationReplies,
  normalizeUnreadCount,
  unreadDmAriaLabel,
  type ConversationEntry,
  type LocalConversationEntry,
} from '../components/unread-dm-model.js';
import { agentDisplayName, agentState, houseStaffJob } from '../copy/plain-state.js';
import { forgetOwnTurn, loadOwnTurns, rememberOwnTurn, withOwnTurns } from '../components/own-turns.js';

/** Slice 4 (TSK-528, decision 5): Chat (id `terminal`, the default), Status, Models, Skills, Rules (id `policy`), Owners, Retire. */
export type WorkbenchTab = 'terminal' | 'status' | 'models' | 'skills' | 'policy' | 'owners' | 'retire';

export const WORKBENCH_TABS: ReadonlyArray<{ id: WorkbenchTab; label: string }> = [
  { id: 'terminal', label: 'Chat' },
  { id: 'status', label: 'Status' },
  { id: 'models', label: 'Models' },
  { id: 'skills', label: 'Skills' },
  { id: 'policy', label: 'Rules' },
  { id: 'owners', label: 'Owners' },
  { id: 'retire', label: 'Retire' },
];

const TAB_ICONS: Record<WorkbenchTab, React.ReactNode> = {
  terminal: <MessageSquare className="w-3.5 h-3.5" />,
  status: <Cpu className="w-3.5 h-3.5" />,
  models: <Layers className="w-3.5 h-3.5" />,
  skills: <Puzzle className="w-3.5 h-3.5" />,
  policy: <Shield className="w-3.5 h-3.5" />,
  owners: <Users className="w-3.5 h-3.5" />,
  retire: <AlertTriangle className="w-3.5 h-3.5" />,
};

/** GAP-445: the agent picker's groups, in the Agents tabs' order. */
const PICKER_GROUPS: ReadonlyArray<{ group: AgentGroup; label: string }> = [
  { group: 'mine', label: 'Your agents' },
  { group: 'helpers', label: 'Factory helpers' },
  { group: 'others', label: 'Other agents' },
  { group: 'builtin', label: 'Built-in' },
];

/** E5-S2 (#1161): the sentence and the next action shown for each cause the control plane names. */
const REPLY_CAUSE_NOTICES: Record<ConsoleReplyCause, { sentence: (name: string, shownState: string) => string; action: (state: string) => { text: string; tab?: WorkbenchTab } }> = {
  no_agent_running: {
    sentence: (name, shownState) => `No agent is running: ${name} is not running right now (${shownState}), so it cannot answer.`,
    action: (state) =>
      state === 'PENDING_BUDGET'
        ? { text: 'It needs a budget: an admin uses Set budget at the top of this page' }
        : { text: 'Open Status to see why it is not running', tab: 'status' },
  },
  no_model_route: {
    sentence: (name) => `${name} has no AI model to use, so it has nothing to think with.`,
    action: () => ({ text: 'Open Models to choose a model', tab: 'models' }),
  },
  agent_unreachable: {
    sentence: (name) => `No reply from ${name} after a minute. It may not be able to reach its AI model.`,
    action: () => ({ text: 'Open Status to check it, then send again', tab: 'status' }),
  },
};

/** GAP-453 (d1): how often the page reads the agent again while its state is about to change (Working, being deployed). */
export const STATE_REREAD_MS = 3_000;
/** GAP-453: after a send, a reply or a deploy, read that often for this long; after it, every fifth tick (15 s). */
export const STATE_FOLLOW_MS = 120_000;
/** GAP-453 (d2): the states a deploy ends in when it worked: the agent is deployed and can be talked to. */
const DEPLOYED_STATES: readonly string[] = ['SLEEPING', 'IDLE', 'RUNNING', 'WORKING'];
/** GAP-453 (d2): the one message a finished deploy leaves, in plain words. */
/**
 * The deployed message. Round 5 check: an agent deployed with no budget was told "deployed and ready" while it could
 * not work, so the words follow agentState(): a deployed agent with no budget (or out of budget) says what it still needs.
 */
export const deployedText = (name: string, state?: string): string =>
  state === 'No budget yet'
    ? `${name} is deployed, but it has no budget yet, so it can't work. Set a budget on this page to let it work.`
    : state === 'Out of budget'
      ? `${name} is deployed, but its budget is used up, so it can't work until the budget is raised or the day resets.`
      : `${name} is deployed and ready.`;

interface AgentWorkbenchProps {
  agent: AgentRecord;
  agents: AgentRecord[];
  catalogModels?: OfferedModel[];
  onSelectAgent: (id: string) => void;
  onRefresh: () => void;
  unreadCount?: number;
  onDmsRead?: () => void;
  openConversationSignal?: number;
  initialTab?: WorkbenchTab;
  initialReplies?: ReadonlyArray<ConsoleReplyItem>;
  /** E5-S2: a cause already known when the tab opens (tests). */
  initialCause?: ConsoleReplyCause;
  /** #1329 / #1330: active hand-off already known when the tab opens (tests). */
  initialHandoff?: ConsoleHandoff | null;
  /**
   * GAP-458 (d5): the agent's own page, opened with Open on Agents. The page's title names the agent (App), so the header
   * has no agent picker; Talk to an agent keeps the picker.
   */
  agentPage?: boolean;
}

/** One Status row: shown only when the factory reported the value (GAP-425, decision 5). */
export function statusRows(agent: AgentRecord): Array<{ label: string; value: string }> {
  const when = (iso?: string) => (iso ? formatChatTimestamp(iso) || iso : '');
  const rows: Array<{ label: string; value: string }> = [];
  const since = when(agent.lastStateChange);
  rows.push({ label: 'State', value: since ? `${agentState(agent)} since ${since}` : agentState(agent) });
  if (agent.model) rows.push({ label: 'Model', value: agent.model });
  if (typeof agent.warmDownSeconds === 'number') rows.push({ label: 'Goes to sleep', value: `after ${agent.warmDownSeconds} seconds with no work` });
  if (agent.pausedBy) rows.push({ label: 'Stopped by', value: `${agent.pausedBy === 'watchdog' ? 'The factory (it kept failing)' : agent.pausedBy === 'recovery' ? "The factory (this month's spending could not be read back, so check its budget before you resume it)" : 'A person'}${agent.pausedAt ? `, ${when(agent.pausedAt)}` : ''}` });
  const memory = memorySizeLabel(agent.sqliteSizeKb);
  if (memory !== 'Not reported') rows.push({ label: 'Memory', value: `${memory} saved` });
  const spend = rowSpend(agent);
  const reported = spend.period === 'month to date' ? agent.currentSpendMonthlyUsd : agent.currentSpendUsd;
  if (typeof reported === 'number' && Number.isFinite(reported)) rows.push({ label: 'Spent', value: budgetLine(agent).spent });
  if (agent.retiredAt) rows.push({ label: 'Retired', value: when(agent.retiredAt) });
  return rows;
}

/**
 * The Retire tab's sentence, by consequence. The factory notes a date a week after retiring, but nothing deletes a retired
 * agent on its own (no job acts on that date), so the console promises no countdown: it can come back until someone
 * deletes it permanently.
 */
export function retireConsequence(agent: Pick<AgentRecord, 'name' | 'state' | 'retiredAt'>): string {
  if (agent.state === 'RETIRED_PENDING_PURGE') {
    const since = agent.retiredAt ? ` since ${formatChatTimestamp(agent.retiredAt) || agent.retiredAt}` : '';
    return `${agent.name} has been retired${since}. It does not answer and its runs are stopped. Its memory, saved logins and settings are kept: bring it back and it answers again. Nothing is deleted until someone chooses Delete permanently.`;
  }
  return `It stops answering and its runs stop. Its memory, saved logins and settings are kept, so you can bring it back from this tab at any time until someone deletes it permanently.`;
}

export const AgentWorkbench: React.FC<AgentWorkbenchProps> = ({
  agent,
  agents,
  catalogModels = [],
  onSelectAgent,
  onRefresh,
  unreadCount = 0,
  onDmsRead,
  openConversationSignal = 0,
  initialTab,
  initialReplies = [],
  initialCause,
  initialHandoff,
  agentPage = false,
}) => {
  const permissions = usePermissions();
  const { whoami } = useAuth();
  // GAP-435 rehearsal (d17): an agent's owner chats with it on a per-agent grant (agents.converse), as the server allows,
  // without holding the fleet-wide operator role.
  const canChat = permissions.canDispatchPrompt || Boolean(whoami?.privileges?.agents?.[agent.id]?.includes('agents.converse'));
  // GAP-438 (d5): a greyed-out control says why, in one line beside it.
  const chatReason = canChat ? '' : cannotReason('chat', agent);
  const normalizedUnread = normalizeUnreadCount(unreadCount);
  // GAP-445 (d6): the tabs this person may use on this agent; an owner sees Chat, Status and Owners, not the admin tabs.
  const visibleTabs = agentTabsFor(whoami, agent.id, showsFactoryInternals(whoami, permissions.canWake));
  const [chosenTab, setActiveTab] = useState<WorkbenchTab>(
    // Decision 5 / demo d12: the agent page opens on Chat.
    initialTab ?? 'terminal',
  );
  const activeTab: WorkbenchTab = visibleTabs.includes(chosenTab) ? chosenTab : 'terminal';
  const [convoPrompt, setConvoPrompt] = useState('');
  const [isSendingConvo, setIsSendingConvo] = useState(false);
  // GAP-451 (d5): the person's own sent messages come back from this tab's store, so leaving and returning keeps both sides.
  const actor = whoami?.actor;
  const startEntries = (agentId: string, agentName: string, agentState: string): ConversationEntry[] => [
    initialInfoEntry(agentId, agentName, agentState),
    ...loadOwnTurns(actor, agentId),
  ];
  const [entriesByAgent, setEntriesByAgent] = useState<Record<string, ConversationEntry[]>>(() => ({
    [agent.id]: mergeConversationReplies(
      startEntries(agent.id, agent.name, agent.state),
      initialReplies,
      agent.name,
    ),
  }));
  // E5-S2: why no reply can arrive, per agent; cleared when the person sends again or a reply lands.
  const [causeByAgent, setCauseByAgent] = useState<Record<string, ConsoleReplyCause | undefined>>(() => (initialCause ? { [agent.id]: initialCause } : {}));
  const setCause = (agentId: string, cause: ConsoleReplyCause | undefined) => setCauseByAgent((prev) => (prev[agentId] === cause ? prev : { ...prev, [agentId]: cause }));
  const [handoffByAgent, setHandoffByAgent] = useState<Record<string, ConsoleHandoff | null>>(() =>
    initialHandoff !== undefined ? { [agent.id]: initialHandoff } : {},
  );
  const [awaitingByAgent, setAwaitingByAgent] = useState<Record<string, boolean>>({});
  const [handbackBusy, setHandbackBusy] = useState(false);
  const latestSeqByAgent = useRef(new Map<string, number>());
  // GAP-439: the "Waking…" lines on screen, per agent; they go as soon as the agent replies or the chat stops waiting.
  const wakingIds = useRef(new Map<string, Set<string>>());
  const clearWaking = (agentId: string) => {
    const ids = wakingIds.current.get(agentId);
    if (!ids?.size) return;
    wakingIds.current.delete(agentId);
    setEntriesByAgent((prev) => ({ ...prev, [agentId]: (prev[agentId] ?? []).filter((e) => !ids.has(e.id)) }));
  };
  // GAP-439: the poll loop's "look again soon" hook, so a send does not wait out an idle back-off.
  const pollSoon = useRef<() => void>(() => {});
  const causeRef = useRef(causeByAgent);
  causeRef.current = causeByAgent;
  const onDmsReadRef = useRef(onDmsRead);
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const unreadCountRef = useRef(normalizedUnread);
  // GAP-453 (d1, d2): while the agent is Working, a reply is awaited or a deploy is under way, read it again every few
  // seconds, so the chat header, this page's state and Agents (one fleet read) move on together with no reload. Fast for
  // a while after a send, a reply or a deploy, then slower; never while the browser tab is hidden.
  const [followUntil, setFollowUntil] = useState(0);
  const follow = () => setFollowUntil(Date.now() + STATE_FOLLOW_MS);
  const followRef = useRef(follow);
  followRef.current = follow;
  const following = followUntil > Date.now();
  const settling =
    agentState(agent) === 'Working' ||
    agent.state === 'DEPLOYING' ||
    (following && (agent.state === 'PENDING_DEPLOY' || Boolean(awaitingByAgent[agent.id])));
  useEffect(() => {
    if (!settling) return;
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (Date.now() > followUntil && ticks % 5 !== 0) return;
      onRefreshRef.current();
    }, STATE_REREAD_MS);
    return () => clearInterval(timer);
  }, [settling, agent.id, followUntil]);
  onDmsReadRef.current = onDmsRead;
  unreadCountRef.current = normalizedUnread;

  useEffect(() => {
    if (openConversationSignal > 0) setActiveTab('terminal');
  }, [openConversationSignal]);

  // GAP-451 (d5): another agent opened on this page, or the sign-in arrived after it opened: bring back its sent messages.
  useEffect(() => {
    const kept = loadOwnTurns(actor, agent.id);
    setEntriesByAgent((prev) => {
      const current = prev[agent.id];
      if (!current) return { ...prev, [agent.id]: startEntries(agent.id, agent.name, agent.state) };
      const next = withOwnTurns(current, kept);
      return next.length === current.length ? prev : { ...prev, [agent.id]: next };
    });
  }, [agent.id, actor]);

  const appendLocalEntry = (
    agentId: string,
    agentName: string,
    agentState: string,
    entry: Omit<LocalConversationEntry, 'id'>,
  ): string => {
    const id = `${entry.kind}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const orderSeq = entry.orderSeq ?? (latestSeqByAgent.current.get(agentId) ?? 0);
    const nextEntry: LocalConversationEntry = { ...entry, id, orderSeq };
    setEntriesByAgent((prev) => ({
      ...prev,
      [agentId]: [...(prev[agentId] ?? startEntries(agentId, agentName, agentState)).filter((e) => e.id !== id), nextEntry],
    }));
    return id;
  };

  const handleSendPrompt = async () => {
    const text = convoPrompt;
    if (!text.trim() || isSendingConvo) return;
    const agentId = agent.id;
    setIsSendingConvo(true);
    // Clear at send time so a slow answer never wipes what the person typed next; restored below if delivery fails.
    setConvoPrompt('');
    const now = new Date().toISOString();
    const baselineSeq = latestSeqByAgent.current.get(agentId) ?? 0;
    setCause(agentId, undefined);
    follow();
    // The bubble for exactly this send: its turn id is stamped onto this entry, whatever else is in flight.
    const operatorEntryId = appendLocalEntry(agentId, agent.name, agent.state, {
      kind: 'operator',
      at: now,
      text,
      orderSeq: baselineSeq,
    });
    rememberOwnTurn(actor, agentId, { id: operatorEntryId, text, at: now, orderSeq: baselineSeq });
    try {
      const out = await factoryApi.converse(agentId, text);
      if (out.turnId) rememberOwnTurn(actor, agentId, { id: operatorEntryId, text, at: now, orderSeq: baselineSeq, turnId: out.turnId });
      if (out.woke) {
        const wakingId = appendLocalEntry(agentId, agent.name, agent.state, {
          kind: 'system',
          at: new Date().toISOString(),
          text: `Waking ${agent.name}…`,
          orderSeq: baselineSeq,
        });
        wakingIds.current.set(agentId, new Set([...(wakingIds.current.get(agentId) ?? []), wakingId]));
      }
      onRefresh();
      if (out.cause) setCause(agentId, out.cause);
      if (out.turnId) {
        const turnId = out.turnId;
        setEntriesByAgent((prev) => ({
          ...prev,
          [agentId]: stampOperatorTurnId(prev[agentId] ?? [], turnId, operatorEntryId),
        }));
        pendingTurns.current.set(turnId, { agentId, since: Date.now(), kind: 'turn', ...(out.runId ? { runId: out.runId } : {}) });
        setAwaitingByAgent((prev) => ({ ...prev, [agentId]: true }));
      }
      pollSoon.current();
    } catch (err: any) {
      if (err?.body?.cause) setCause(agentId, err.body.cause);
      // Not delivered: it is not kept, so it never comes back without the error that explains it.
      forgetOwnTurn(actor, agentId, operatorEntryId);
      setConvoPrompt((current) => (current === '' ? text : current));
      appendLocalEntry(agentId, agent.name, agent.state, {
        kind: 'error',
        at: new Date().toISOString(),
        text: friendlyText(failed('send your message', err)),
        orderSeq: baselineSeq,
      });
    } finally {
      setIsSendingConvo(false);
    }
  };

  // AM2: turns awaiting the agent's answer, per agent, and how far this console has read each agent's replies.
  type Pending = { agentId: string; since: number; kind: 'turn' | 'list' | 'turns'; runId?: string };
  const pendingTurns = useRef(new Map<string, Pending>());
  const replyCursor = useRef(new Map<string, number>());
  const awaitReply = (turnId: string, kind: Pending['kind'] = 'turn') => {
    pendingTurns.current.set(turnId, { agentId: agent.id, since: Date.now(), kind });
    pollSoon.current();
  };
  // GAP-439: when the last replies poll started, shared by every run of the poll effect, so no re-render can poll faster.
  const lastPollAt = useRef(0);
  // AM5: the person's conversations with this agent, as the agent listed them.
  // GAP-451 (d5): the answer is kept with the agent it is for, and always reads as a list or a plain sentence.
  const [conversationsAnswer, setConversationsAnswer] = useState<{ agentId: string; answer: ConversationsAnswer } | null>(null);
  const conversationsFor = (agentId: string, answer: ConversationsAnswer) => setConversationsAnswer({ agentId, answer });
  const shownConversations = conversationsAnswer?.agentId === agent.id ? conversationsAnswer.answer : null;
  const conversations = shownConversations?.status === 'listed' ? shownConversations.items : null;

  const askConversations = async (body: { op: 'list' | 'turns'; conversation?: string; limit?: number }) => {
    const agentId = agent.id;
    if (body.op === 'list') conversationsFor(agentId, { status: 'asking' });
    try {
      const out = await factoryApi.requestConversations(agentId, body);
      if (out.turnId) awaitReply(out.turnId, body.op);
      else if (body.op === 'list') conversationsFor(agentId, { status: 'unanswered' });
    } catch (err: any) {
      if (body.op === 'list') {
        conversationsFor(agentId, { status: 'unanswered' });
        return;
      }
      appendLocalEntry(agent.id, agent.name, agent.state, {
        kind: 'error',
        at: new Date().toISOString(),
        text: friendlyText(failed(`ask ${agent.name} for your conversations`, err)),
      });
    }
  };

  /** Resume: show the conversation's last turns (from any channel), then make it the active one with the agent. */
  const resumeConversation = async (conversation: { id: string; name: string }) => {
    await askConversations({ op: 'turns', conversation: conversation.id, limit: 10 });
    try {
      const out = await factoryApi.converse(agent.id, `/resume ${conversation.id}`);
      if (out.turnId) awaitReply(out.turnId);
    } catch (err: any) {
      appendLocalEntry(agent.id, agent.name, agent.state, {
        kind: 'error',
        at: new Date().toISOString(),
        text: friendlyText(failed('resume the conversation', err)),
      });
    }
  };

  /** Handle structured conversation list/turns responses cleanly outside the DM/reply feed. */
  const showStructuredReply = (
    agentId: string,
    agentState: string,
    kind: 'list' | 'turns',
    name: string,
    r: { at: string; content: string; seq: number },
  ) => {
    let answer: any;
    try {
      answer = JSON.parse(r.content);
    } catch {
      if (kind === 'list') {
        conversationsFor(agentId, { status: 'unanswered' });
        return;
      }
      appendLocalEntry(agentId, name, agentState, {
        kind: 'error',
        at: r.at,
        text: `${name} sent back something this page cannot read as your conversation.`,
        orderSeq: r.seq,
      });
      return;
    }
    if (kind === 'list') {
      conversationsFor(agentId, conversationsAnswerFrom(answer));
      return;
    }
    const title = answer.conversation?.name ?? 'conversation';
    const turns: Array<{ role: string; content: string; channel?: string; at?: string }> = Array.isArray(answer.turns) ? answer.turns : [];
    const lines = [
      `[${r.at}] — last ${turns.length} turn(s) of "${title}" —`,
      ...turns.map((t) => `[${t.at ?? ''}] ${t.role === 'user' ? 'You' : name}${t.channel ? ` (${t.channel})` : ''} >> ${t.content}`),
    ];
    setEntriesByAgent((prev) => ({
      ...prev,
      [agentId]: [
        ...(prev[agentId] ?? startEntries(agentId, name, agentState)),
        ...lines.map((text, idx) => ({
          id: `turns-${r.seq}-${idx}`,
          kind: 'system' as const,
          at: r.at,
          text,
          orderSeq: r.seq,
        })),
      ],
    }));
  };

  // Fetch replies & console DMs immediately upon opening the conversation tab, and keep polling while visible.
  // GAP-439: one timer that backs off (1 s up to 8 s while a reply is awaited, up to 30 s when idle) instead of a fixed
  // loop, never more often than once a second however often this effect re-runs, and reading on from the last reply seen.
  useEffect(() => {
    const agentId = agent.id;
    const name = agent.name;
    const agentState = agent.state;
    let busy = false;
    let stopped = false;
    let delay = POLL_MIN_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const giveUp = async (agentIdToCheck: string, turnId: string, t: Pending) => {
      pendingTurns.current.delete(turnId);
      clearWaking(agentIdToCheck);
      // GAP-451 (d5): no list came within a minute: say so beside My conversations instead of showing nothing.
      if (t.kind === 'list') conversationsFor(agentIdToCheck, { status: 'unanswered' });
      if (t.kind !== 'turn') return;
      let run: { state?: string; error?: string } | null = null;
      if (t.runId) {
        try {
          run = await factoryApi.getRun(t.runId);
        } catch {
          run = null;
        }
      }
      if (stopped) return;
      // A cause from the factory already says why, with its next step; do not say it twice.
      if (causeRef.current[agentIdToCheck]) return;
      appendLocalEntry(agentIdToCheck, name, agentState, {
        kind: 'error',
        at: new Date().toISOString(),
        text: noReplyReason(name, run),
      });
    };

    const syncReplies = async (): Promise<boolean> => {
      if (busy || stopped) return false;
      const waiting = [...pendingTurns.current].filter(([, t]) => t.agentId === agentId);
      if (activeTab !== 'terminal' && !waiting.length) return false;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden' && !waiting.length) return false;
      if (Date.now() - lastPollAt.current < POLL_MIN_MS) return false;

      busy = true;
      lastPollAt.current = Date.now();
      let gotNew = false;
      try {
        const { replies, cause, handoff } = await factoryApi.replies(agentId, replyCursor.current.get(agentId) ?? 0);
        if (stopped) return false; // the agent on screen changed while this was in flight
        if (handoff !== undefined) {
          setHandoffByAgent((prev) => ({ ...prev, [agentId]: handoff ?? null }));
        }
        if (cause) setCause(agentId, cause);
        else if (replies.some((r) => !isDmReplyItem(r))) setCause(agentId, undefined);
        const transcriptItems: ConsoleReplyItem[] = [];
        let maxSeq = latestSeqByAgent.current.get(agentId) ?? 0;
        for (const r of replies) {
          replyCursor.current.set(agentId, Math.max(replyCursor.current.get(agentId) ?? 0, r.seq));
          if (r.seq > maxSeq) maxSeq = r.seq;
          const pending = r.turnId ? pendingTurns.current.get(r.turnId) : undefined;
          if (pending && r.turnId && pendingTurns.current.delete(r.turnId) && (pending.kind === 'list' || pending.kind === 'turns')) {
            showStructuredReply(agentId, agentState, pending.kind, name, r);
            continue;
          }
          transcriptItems.push(r);
        }
        gotNew = replies.length > 0;
        if (maxSeq > (latestSeqByAgent.current.get(agentId) ?? 0)) {
          latestSeqByAgent.current.set(agentId, maxSeq);
        }
        const answered = transcriptItems.some((r) => !isDmReplyItem(r));
        if (answered) clearWaking(agentId);
        if (transcriptItems.length > 0) {
          setEntriesByAgent((prev) => ({
            ...prev,
            [agentId]: mergeConversationReplies(
              prev[agentId] ?? startEntries(agentId, name, agentState),
              transcriptItems,
              name,
            ),
          }));
        }
        // The agent's state changed with its answer: read it again so Agents, this page and the chat header move together.
        if (answered) {
          onRefreshRef.current();
          followRef.current();
        }
        if (unreadCountRef.current > 0 || replies.some((r) => isDmReplyItem(r))) {
          onDmsReadRef.current?.();
        }
        // The factory named why no reply can come: stop waiting for this agent's chat turns.
        if (cause) {
          for (const [turnId, t] of waiting) if (t.kind === 'turn' && pendingTurns.current.has(turnId)) {
            pendingTurns.current.delete(turnId);
            clearWaking(agentId);
          } else if (t.kind === 'list' && pendingTurns.current.has(turnId)) {
            pendingTurns.current.delete(turnId);
            conversationsFor(agentId, { status: 'unanswered' });
          }
        }
      } catch {
        // keep waiting; a transient error is not the agent's answer
      } finally {
        busy = false;
      }
      for (const [turnId, t] of waiting) {
        if (pendingTurns.current.has(turnId) && Date.now() - t.since >= NO_REPLY_AFTER_MS) {
          await giveUp(agentId, turnId, t);
          if (!stopped) onRefreshRef.current();
        }
      }
      const stillWaiting = [...pendingTurns.current.values()].some((t) => t.agentId === agentId);
      setAwaitingByAgent((prev) => (prev[agentId] === stillWaiting ? prev : { ...prev, [agentId]: stillWaiting }));
      return gotNew;
    };

    const schedule = (ms: number) => {
      if (stopped) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(async () => {
        const gotNew = await syncReplies();
        const awaiting = [...pendingTurns.current.values()].some((t) => t.agentId === agentId);
        delay = nextPollDelay(delay, { gotNew, awaiting });
        schedule(delay);
      }, ms);
    };
    pollSoon.current = () => {
      delay = POLL_MIN_MS;
      schedule(POLL_MIN_MS);
    };

    if (activeTab === 'terminal') void syncReplies();
    schedule(delay);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      pollSoon.current = () => {};
    };
  }, [agent.id, agent.name, agent.state, activeTab]);

  const currentEntries = visibleChatEntries(entriesByAgent[agent.id] ?? startEntries(agent.id, agent.name, agent.state));
  const currentHandoff = activeHandoff(handoffByAgent[agent.id], agent.id);
  const holderName = currentHandoff ? resolveAgentName(currentHandoff.holder, agents, currentHandoff.holder) : '';
  // #1330 contract: the feed's `handoff.frontDoor` is the agent the conversation returns to, and
  // `POST /api/v1/agents/:frontDoor/handback` is the call that returns it.
  const frontDoorId = currentHandoff?.frontDoor || agent.id;
  const frontDoorName = frontDoorId === agent.id ? agent.name : resolveAgentName(frontDoorId, agents, frontDoorId);

  const handleHandback = async () => {
    const agentId = agent.id;
    const target = frontDoorId;
    const targetName = frontDoorName;
    setHandbackBusy(true);
    try {
      await factoryApi.handback(target);
      setHandoffByAgent((prev) => ({ ...prev, [agentId]: null }));
      const feed = await factoryApi.replies(agentId, 0);
      if (feed.handoff !== undefined) setHandoffByAgent((prev) => ({ ...prev, [agentId]: feed.handoff ?? null }));
      if (feed.cause) setCause(agentId, feed.cause);
      let maxSeq = latestSeqByAgent.current.get(agentId) ?? 0;
      for (const r of feed.replies) {
        if (r.seq > maxSeq) maxSeq = r.seq;
      }
      latestSeqByAgent.current.set(agentId, maxSeq);
      replyCursor.current.set(agentId, Math.max(replyCursor.current.get(agentId) ?? 0, maxSeq));
      if (feed.replies.length > 0) {
        // Merge by seq into what is on screen: local bubbles (sent turns, errors, notices) stay.
        setEntriesByAgent((prev) => ({
          ...prev,
          [agentId]: mergeConversationReplies(
            prev[agentId] ?? startEntries(agentId, agent.name, agent.state),
            feed.replies,
            agent.name,
          ),
        }));
      }
      // Chat turns the holder never answered will not be answered now: stop showing "typing".
      for (const [turnId, pending] of pendingTurns.current) {
        if (pending.agentId === agentId && pending.kind === 'turn') pendingTurns.current.delete(turnId);
      }
      setAwaitingByAgent((prev) => (prev[agentId] ? { ...prev, [agentId]: false } : prev));
      onRefresh();
    } catch (err: any) {
      appendLocalEntry(agentId, agent.name, agent.state, {
        kind: 'error',
        at: new Date().toISOString(),
        text: friendlyText(failed(`return to ${targetName}`, err)),
      });
    } finally {
      setHandbackBusy(false);
    }
  };

  // GAP-425: retiring and purging ask first in an in-page confirm; purge needs the agent's name typed.
  const [confirming, setConfirming] = useState<'retire' | 'purge' | null>(null);
  // GAP-443 (d1): the one budget editor, opened from the header, the banner and the Rules tab.
  const [editingBudget, setEditingBudget] = useState(false);
  const [budgetNotice, setBudgetNotice] = useState<string | null>(null);
  const maySetBudget = useMaySetBudget();
  const canSetThisBudget = maySetBudget(agent);
  // TSK-522 (d6): lifecycle results show inline, never in a browser alert.
  const [lifecycleNotice, setLifecycleNotice] = useState<string | null>(null);
  const [lifecycleError, setLifecycleError] = useState<unknown>(null);
  // GAP-450 (d4): one message at a time. Each part of the page that acts (the budget, the Rules tab, the owners, the
  // lifecycle buttons) says so here; the others' messages go, so an old message never sits beside a new one.
  const [lastAction, setLastAction] = useState<{ by: string; n: number }>({ by: '', n: 0 });
  const acted = (by: 'budget' | 'rules' | 'owners' | 'lifecycle') => {
    if (by !== 'budget') setBudgetNotice(null);
    if (by !== 'lifecycle') {
      setLifecycleNotice(null);
      setLifecycleProgress(false);
    }
    setLastAction((prev) => ({ by, n: prev.n + 1 }));
    // GAP-453: the Rules tab's Deploy reads the agent again until the deploy is done.
    if (by === 'rules') follow();
  };
  /** Whether the lifecycle message is a deploy's progress, which goes once the state moves on. */
  const [lifecycleProgress, setLifecycleProgress] = useState(false);
  /**
   * GAP-458 (d5): where the one lifecycle message shows: at the top of the page, or beside the Rules tab's buttons when
   * the deploy was pressed there (the top is out of view when Rules is scrolled). Still one message, in one place.
   */
  const [lifecycleWhere, setLifecycleWhere] = useState<'top' | 'rules'>('top');
  /** GAP-458: where the deploy under way was pressed, so its result shows there. */
  const deployFrom = useRef<'top' | 'rules'>('top');
  const lifecycleOk = (text: string, progress = false, where: 'top' | 'rules' = 'top') => {
    acted('lifecycle');
    setLifecycleError(null);
    setLifecycleNotice(text);
    setLifecycleProgress(progress);
    setLifecycleWhere(where);
  };
  const lifecycleFailed = (action: string, err: unknown) => {
    acted('lifecycle');
    setLifecycleNotice(null);
    setLifecycleProgress(false);
    setLifecycleError(failed(action, err));
  };
  useEffect(() => {
    setLifecycleNotice(null);
    setLifecycleProgress(false);
    setLifecycleWhere('top');
    deployFrom.current = 'top';
    setLifecycleError(null);
    setBudgetNotice(null);
  }, [agent.id]);
  // GAP-453 (d2): a deploy that finished, from the header or the Rules tab, ends with one plain message in the page's
  // one notice; it goes when dismissed or when the next action replaces it. A deploy that ended any other way drops
  // its progress message: the state says what happened.
  const seenState = useRef({ id: agent.id, state: agent.state });
  useEffect(() => {
    const before = seenState.current;
    seenState.current = { id: agent.id, state: agent.state };
    if (before.id !== agent.id || before.state === agent.state) return;
    // GAP-458: any not-yet-deployed state (a new agent reads PENDING_BUDGET until its budget is set) counts.
    const wasDeploying = deployStillInProgress({ state: before.state });
    if (wasDeploying && DEPLOYED_STATES.includes(agent.state)) {
      // GAP-458: the result shows where the deploy was pressed (the header, or beside the Rules tab's buttons).
      lifecycleOk(deployedText(agent.name, agentState(agent)), false, deployFrom.current);
      deployFrom.current = 'top';
    }
    else if (lifecycleProgress && !deployStillInProgress(agent)) {
      setLifecycleNotice(null);
      setLifecycleProgress(false);
    }
  }, [agent.id, agent.state, lifecycleProgress]);
  // GAP-450 (d4): the owners just saved, so the badge reads them before the agent record is read again.
  const [savedOwners, setSavedOwners] = useState<{ id: string; owners: string[] } | null>(null);
  const ownersKey = JSON.stringify(agent.owners ?? null);
  useEffect(() => setSavedOwners(null), [agent.id, ownersKey]);
  const ownersSaved = (owners: string[]) => {
    setSavedOwners({ id: agent.id, owners });
    onRefresh();
    // GAP-453 (d2): saving owners moves the owner grant, so the sign-in's grants are read again (Agents follows too).
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('factory-grants-stale'));
  };
  const justSaved = savedOwners !== null && savedOwners.id === agent.id;
  const badgeAgent = justSaved ? { ...agent, owners: savedOwners.owners, activeOwnerPrincipalId: null } : agent;
  // GAP-453 (d2): until the sign-in is read again it still carries the owner grant the save just moved, so the badge
  // decides from the saved owners alone, not from that grant (#1412: "Your agent" stayed after Sam became the owner).
  const badgeWho =
    justSaved && whoami
      ? {
          ...whoami,
          grants: (Array.isArray(whoami.grants) ? whoami.grants : []).filter((g) => {
            const scope = (g as { scope?: { kind?: string; id?: string } }).scope;
            return !(scope?.kind === 'agent' && scope.id === agent.id);
          }),
        }
      : whoami;

  const handleRetire = async () => {
    setConfirming(null);
    try {
      await factoryApi.retireAgent(agent.id);
      lifecycleOk(`${agent.name} is retired. It no longer answers. You can bring it back from this tab.`);
      onRefresh();
    } catch (err: any) {
      lifecycleFailed(`retire ${agent.name}`, err);
    }
  };

  const handleReinstate = async () => {
    try {
      await factoryApi.reinstateAgent(agent.id);
      lifecycleOk(`${agent.name} is back. It answers the next time someone messages it.`);
      onRefresh();
    } catch (err: any) {
      lifecycleFailed(`bring ${agent.name} back`, err);
    }
  };

  const handleDeploy = async () => {
    deployFrom.current = 'top';
    try {
      await factoryApi.deployAgent(agent.id);
      const now = new Date().toISOString();
      appendLocalEntry(agent.id, agent.name, agent.state, {
        kind: 'system',
        at: now,
        text: `[${now}] Deploy started.`,
      });
      // GAP-450: a progress message in plain words; it goes once the state moves on.
      lifecycleOk(`${agent.name} is being deployed. It is ready when its state shows ${agentState({ state: 'SLEEPING' })}.`, true);
      follow();
      onRefresh();
    } catch (err: any) {
      lifecycleFailed(`deploy ${agent.name}`, err);
    }
  };

  const handlePurge = async () => {
    setConfirming(null);
    try {
      await factoryApi.purgeAgent(agent.id);
      lifecycleOk(`${agent.name} has been permanently purged.`);
      onRefresh();
    } catch (err: any) {
      lifecycleFailed(`purge ${agent.name}`, err);
    }
  };

  return (
    <div className="space-y-6">
      <ErrorBanner error={lifecycleError} onDismiss={() => setLifecycleError(null)} />
      {lifecycleNotice && (lifecycleWhere === 'top' || activeTab !== 'policy') && (
        <div role="status" data-lifecycle-notice className="flex items-center justify-between rounded-lg border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/30 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200">
          <span>{lifecycleNotice}</span>
          <button type="button" onClick={() => setLifecycleNotice(null)} aria-label="Dismiss" className="ml-3">✕</button>
        </div>
      )}
      {/* Top Agent Selector Bar */}
      {/* GAP-458 (d5): the header wraps as a whole: the name and its labels take the room they need, and the state and
          spend move under them when the page is narrow, instead of squeezing each label into a narrow column. */}
      <div data-agent-header={agent.id} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex flex-wrap items-center justify-between gap-x-6 gap-y-4 shadow-sm transition-colors">
        <div data-agent-header-name className="flex items-center gap-3 min-w-0 flex-1 basis-80">
          <div className="shrink-0 w-10 h-10 rounded-xl bg-blue-500/20 border border-blue-500/40 flex items-center justify-center text-blue-600 dark:text-blue-400 font-bold text-lg">
            {agent.name.charAt(0)}
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              {agentPage ? null : (
              <select
                aria-label="Agent to talk to"
                value={agent.id}
                onChange={(e) => onSelectAgent(e.target.value)}
                className="max-w-full bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-white font-bold text-base rounded px-2 py-1 border border-slate-300 dark:border-slate-800 cursor-pointer focus:outline-none focus:border-emerald-500"
              >
                {/* GAP-445: the same groups as the Agents tabs; an empty group is left out. */}
                {PICKER_GROUPS.map(({ group, label }) => {
                  const inGroup = agents.filter((a) => agentGroup(whoami, a) === group);
                  if (!inGroup.length) return null;
                  return (
                    <optgroup key={group} label={label}>
                      {inGroup.map((a) => (
                        <option key={a.id} value={a.id}>
                          {agentDisplayName(a)} ({a.id})
                        </option>
                      ))}
                    </optgroup>
                  );
                })}
              </select>
              )}
              {(() => {
                // GAP-445 (d5): "Your agent" only for its owner; anyone else reads who owns it ("Owned by Sam").
                const owner = ownerLabel(badgeWho, badgeAgent);
                return (
                  <span
                    data-owner-label={agent.id}
                    className={`whitespace-nowrap text-[10px] font-semibold px-2 py-0.5 rounded border ${
                      owner.kind === 'yours'
                        ? 'bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-400 border-indigo-200 dark:border-indigo-800'
                        : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border-slate-300 dark:border-slate-700'
                    }`}
                  >
                    {owner.text}
                  </span>
                );
              })()}
              {(() => {
                const cat = catalogModels.find((m) => m.name === agent.model);
                return (
                  <span data-agent-model-label className="whitespace-nowrap inline-flex items-center gap-1 text-[11px] font-mono px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300">
                    {cat && isSubscriptionModel(cat) && <Sparkles className="w-3 h-3 text-purple-500" />}
                    <span>{cat ? modelDisplayLabel(cat) : agent.model}</span>
                    {cat && isPersonalByomModel(cat) && (
                      <span className="font-sans text-[9px] font-semibold text-purple-600 dark:text-purple-400">
                        (your own plan)
                      </span>
                    )}
                  </span>
                );
              })()}
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{agent.role || houseStaffJob(agent) || 'Agent'}</p>
          </div>
        </div>

        {/* State Pill & Quick Stats */}
        <div data-agent-header-stats className="shrink-0 flex flex-wrap items-center gap-4 text-xs">
          {agent.state === 'PENDING_DEPLOY' && (
            <button
              onClick={handleDeploy}
              disabled={!permissions.canDeploy}
              className="px-3 py-1.5 bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white rounded-lg font-semibold text-xs flex items-center space-x-1.5 shadow-sm transition"
              title={permissions.canDeploy ? 'Deploy: start this agent so it can work' : cannotReason('deploy', agent)}
            >
              <UploadCloud className="w-3.5 h-3.5" />
              <span>Deploy</span>
            </button>
          )}
          {agent.state === 'PENDING_DEPLOY' && !permissions.canDeploy && (
            <span data-disabled-reason="deploy" className="text-[11px] text-slate-500 dark:text-slate-400">{cannotReason('deploy', agent)}</span>
          )}

          {agent.state === 'DEPLOYING' && (
            <div className="px-3 py-1.5 bg-indigo-100 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-300 rounded-lg font-semibold text-xs flex items-center space-x-1.5 border border-indigo-300 dark:border-indigo-800">
              <span className="w-2 h-2 rounded-full bg-indigo-500 animate-ping" />
              <span>Deploying Compute...</span>
            </div>
          )}

          <div className="text-right">
            <div className="whitespace-nowrap text-[10px] text-slate-400 dark:text-slate-500 uppercase font-semibold">State</div>
            <div data-agent-state={agent.id} data-state-tone={agent.state === 'SLEEPING' ? 'calm' : undefined} className={`whitespace-nowrap font-bold ${agent.state === 'PENDING_DEPLOY' ? 'text-blue-600 dark:text-blue-400' : agent.state === 'SLEEPING' ? 'text-sky-700 dark:text-sky-300' : 'text-emerald-600 dark:text-emerald-400'}`}>{agentState(agent)}</div>
          </div>
          <div className="h-6 w-px bg-slate-200 dark:bg-slate-800" />
          {/* GAP-443 (d1): the one budget line, the same words as Agents and Costs, and Set budget for whoever may. */}
          <div className="text-right" data-agent-budget={agent.id}>
            <div className="whitespace-nowrap text-[10px] text-slate-400 dark:text-slate-500 uppercase font-semibold">Spend and budget</div>
            <div className="whitespace-nowrap font-bold text-slate-900 dark:text-white">{budgetLine(agent).spent}</div>
            <div className="whitespace-nowrap text-[11px] text-slate-600 dark:text-slate-300">
              {budgetLine(agent).budget}
              {canSetThisBudget && (
                <button
                  type="button"
                  data-set-budget={agent.id}
                  onClick={() => setEditingBudget(true)}
                  className="ml-2 text-[11px] font-semibold text-emerald-600 dark:text-emerald-400 hover:underline"
                >
                  {budgetLine(agent).budget.startsWith('Budget ') ? 'Change' : 'Set budget'}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* GAP-443 (d2): never had a budget, so the factory refuses its wakes: say so and offer Set budget. */}
      {needsFirstBudget(agent) && (
        <div
          role="alert"
          data-no-budget-banner={agent.id}
          className="flex flex-wrap items-center gap-2 bg-amber-50 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200 rounded-xl px-4 py-3 text-xs"
        >
          <span className="font-bold">{noBudgetYetText(agent.name)}.</span>
          {canSetThisBudget ? (
            <button type="button" onClick={() => setEditingBudget(true)} className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold">
              Set budget
            </button>
          ) : (
            <span>Ask an admin to set one.</span>
          )}
        </div>
      )}

      {/* Out-of-budget banner: the factory's computed standing (it outranks the stored state). */}
      {(() => {
        const detail = outOfBudgetDetail(agent);
        if (!detail) return null;
        return (
          <div
            role="alert"
            data-budget-banner={agent.id}
            className="flex flex-wrap items-center gap-2 bg-red-50 dark:bg-red-950/60 border border-red-300 dark:border-red-800 text-red-800 dark:text-red-300 rounded-xl px-4 py-3 text-xs"
          >
            <span className="font-bold whitespace-nowrap">{agent.name} is out of budget.</span>
            <span>{detail}</span>
            {canSetThisBudget ? (
              <button type="button" onClick={() => setEditingBudget(true)} className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold">
                Change budget
              </button>
            ) : (
              <span>Ask an admin to raise it.</span>
            )}
          </div>
        );
      })()}
      {budgetNotice && (
        <p role="status" data-budget-saved className="text-xs text-emerald-700 dark:text-emerald-400">
          {budgetNotice}
        </p>
      )}
      {editingBudget && (
        <BudgetEditor
          agent={agent}
          onClose={() => setEditingBudget(false)}
          onSaved={(message) => {
            setEditingBudget(false);
            acted('budget');
            setBudgetNotice(message);
            onRefresh();
          }}
        />
      )}

      {/* Tabs Header */}
      <div className="border-b border-slate-200 dark:border-slate-800 flex space-x-2 text-xs font-semibold">
        {WORKBENCH_TABS.filter((t) => visibleTabs.includes(t.id)).map((t) => ({ ...t, icon: TAB_ICONS[t.id] })).map((tab) => (
          <button
            key={tab.id}
            role="tab"
            aria-selected={activeTab === tab.id}
            data-tab={tab.id}
            onClick={() => setActiveTab(tab.id)}
            className={`flex items-center space-x-2 px-4 py-2.5 border-b-2 transition ${
              activeTab === tab.id
                ? 'border-emerald-500 text-emerald-600 dark:text-emerald-400 bg-white/60 dark:bg-slate-900/60'
                : 'border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
            }`}
          >
            {tab.icon}
            <span>{tab.label}</span>
            {tab.id === 'terminal' && normalizedUnread > 0 && activeTab !== 'terminal' && (
              <span
                aria-label={unreadDmAriaLabel(normalizedUnread, agent.name)}
                title={unreadDmAriaLabel(normalizedUnread, agent.name)}
                data-unread-badge={agent.id}
                className="text-[10px] font-bold px-1.5 py-0.2 rounded-full bg-indigo-600 text-white"
              >
                <span aria-hidden="true">{normalizedUnread}</span>
                <span className="sr-only">{unreadDmAriaLabel(normalizedUnread, agent.name)}</span>
              </span>
            )}
          </button>
        ))}
      </div>

      {/* Status (decision 5): Runtime and Memory in one tab. GAP-425: a row shows only when the factory reported it. */}
      {activeTab === 'status' && (
        <div data-status-facts={agent.id} data-runtime-facts={agent.id} data-memory-facts={agent.id} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-3 shadow-sm transition-colors max-w-2xl">
          <h4 className="text-sm font-bold text-slate-900 dark:text-white">What the factory reports</h4>
          <dl className="text-xs divide-y divide-slate-100 dark:divide-slate-800/80">
            {statusRows(agent).map((r) => (
              <div key={r.label} className="flex justify-between gap-4 py-1.5" data-status-row={r.label}>
                <dt className="text-slate-500 dark:text-slate-400">{r.label}</dt>
                <dd className="text-slate-700 dark:text-slate-200 text-right">{r.value}</dd>
              </div>
            ))}
          </dl>
          <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
            {agent.name} keeps its own notes. The factory saves them when it goes to sleep and gives them back when it wakes.
            It can reach only the outside services an admin allows on its Rules tab, always through the factory. The factory keeps the passwords and keys for those services, so the agent never sees them.
          </p>
        </div>
      )}

      {activeTab === 'status' && (
        <div className="max-w-2xl">
          <AlwaysWarm agent={agent} />
        </div>
      )}

      {activeTab === 'status' && <HouseStaffPanel agent={agent} />}

      {/* Tab 2: Chat (tab id stays `terminal` for existing tests and unread-DM routing) */}
      {activeTab === 'terminal' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-4 shadow-sm transition-colors" data-chat-panel={agent.id}>
          <div className="flex items-center justify-between text-xs">
            <div className="flex items-center space-x-2">
              <div className="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse" />
              <span className="font-bold text-slate-900 dark:text-white">Chat with {agent.name}</span>
            </div>
          </div>

          {causeByAgent[agent.id] && (() => {
            const notice = REPLY_CAUSE_NOTICES[causeByAgent[agent.id]!];
            const action = notice.action(agent.state);
            return (
              <div
                role="alert"
                data-reply-cause={causeByAgent[agent.id]}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 p-3 text-xs text-amber-900 dark:text-amber-200"
              >
                <span>{notice.sentence(agent.name, agentState(agent))}</span>
                {action.tab && visibleTabs.includes(action.tab) ? (
                  <button type="button" onClick={() => setActiveTab(action.tab!)} className="font-semibold underline hover:no-underline">
                    {action.text}
                  </button>
                ) : (
                  <span className="font-semibold">{action.text}</span>
                )}
              </div>
            );
          })()}

          <div className="bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl p-4 min-h-[12rem] max-h-[min(22rem,calc(100vh-28rem))] overflow-y-auto space-y-3">
            {currentEntries.map((entry) => {
              const stamp = formatChatTimestamp(entry.at);
              if (entry.kind === 'error') {
                return (
                  <div key={entry.id} data-entry-kind="error" className="text-sm text-red-600 dark:text-red-400">
                    {displayChatText(entry.text)}
                  </div>
                );
              }
              if (entry.kind === 'operator') {
                return (
                  <div key={entry.id} data-entry-kind="operator" className="flex justify-end">
                    <div className="max-w-[85%] rounded-2xl rounded-br-md bg-emerald-600 text-white px-3.5 py-2.5 shadow-sm">
                      <div className="flex items-baseline justify-between gap-3 text-[11px] text-emerald-100 mb-1">
                        <span className="font-semibold">You</span>
                        {stamp && <time dateTime={entry.at}>{stamp}</time>}
                      </div>
                      <div className="text-sm whitespace-pre-wrap leading-relaxed">{entry.text}</div>
                    </div>
                  </div>
                );
              }
              if (entry.kind === 'dm' || entry.kind === 'reply') {
                const label = speakerLabel({
                  replyAgentId: entry.agentId,
                  openAgentId: agent.id,
                  openAgentName: agent.name,
                  fleet: agents,
                  fallbackName: entry.agentName,
                });
                return (
                  <div key={entry.id} data-entry-kind={entry.kind} className="flex justify-start">
                    <div className={`max-w-[85%] rounded-2xl rounded-bl-md px-3.5 py-2.5 shadow-sm ${entry.kind === 'dm' ? 'bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800 text-slate-900 dark:text-indigo-50' : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100'}`}>
                      <div className="flex items-baseline justify-between gap-3 text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                        <span className="font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-2">
                          {label}
                          {entry.kind === 'dm' && (
                            <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-indigo-600 text-white">
                              sent to you
                            </span>
                          )}
                        </span>
                        {stamp && <time dateTime={entry.at}>{stamp}</time>}
                      </div>
                      <div className="text-sm leading-relaxed">
                        <ChatMarkdown text={displayChatText(entry.text, entry.footnote)} />
                      </div>
                    </div>
                  </div>
                );
              }
              if (entry.kind === 'info') {
                // GAP-439: the header reads the live agent record (agentState), not the state when the chat opened.
                return (
                  <div key={entry.id} data-entry-kind="info" data-agent-state={agent.id} className="text-xs text-slate-500 dark:text-slate-400 text-center">
                    {chatHeaderLine(agent)}
                  </div>
                );
              }
              return (
                <div key={entry.id} data-entry-kind={entry.kind} className="text-xs text-slate-500 dark:text-slate-400 text-center">
                  {displayChatText(entry.text)}
                </div>
              );
            })}
            {(awaitingByAgent[agent.id] || isSendingConvo) && (
              <div data-chat-waiting={agent.id} className="flex justify-start">
                <div className="rounded-2xl rounded-bl-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 px-3.5 py-2 text-xs text-slate-500 dark:text-slate-400">
                  {agent.name} is typing…
                </div>
              </div>
            )}
          </div>

          {/* AM5: your conversations with this agent, read through the agent; resume one to continue it here. */}
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <button
              onClick={() => askConversations({ op: 'list' })}
              disabled={!canChat}
              title={chatReason || undefined}
              className="px-3 py-1.5 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-700 dark:text-slate-300 hover:border-emerald-500 disabled:opacity-40"
            >
              My conversations
            </button>
            {shownConversations && conversationsLine(agent.name, shownConversations) && (
              <span data-conversations-line={shownConversations.status} className="text-slate-500 dark:text-slate-400">
                {conversationsLine(agent.name, shownConversations)}
              </span>
            )}
            {conversations?.map((c) => (
              <button
                key={c.id}
                onClick={() => resumeConversation(c)}
                title={`Resume: show its last turns and continue it`}
                className={`px-2.5 py-1 rounded-full border ${c.is_active ? 'border-emerald-500 text-emerald-700 dark:text-emerald-400' : 'border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-400'} hover:border-emerald-500`}
              >
                {c.name}
                {typeof c.turn_count === 'number' ? ` · ${c.turn_count}` : ''}
              </button>
            ))}
          </div>

          {currentHandoff && (
            <div
              data-handoff-banner={agent.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-300 dark:border-indigo-800 bg-indigo-50 dark:bg-indigo-950/40 px-3 py-2 text-xs text-indigo-900 dark:text-indigo-100"
            >
              <span>You're talking with {holderName}</span>
              <button
                type="button"
                onClick={() => void handleHandback()}
                disabled={handbackBusy}
                className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white font-semibold"
              >
                Return to {frontDoorName}
              </button>
            </div>
          )}

          <div className="flex items-center space-x-2">
            <input
              type="text"
              placeholder={`Message ${agent.name}...`}
              value={convoPrompt}
              onChange={(e) => setConvoPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !isSendingConvo && canChat) void handleSendPrompt();
              }}
              className="flex-1 bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-800 rounded-lg px-3 py-2 text-sm text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-emerald-500"
            />
            <button
              onClick={handleSendPrompt}
              disabled={isSendingConvo || !canChat}
              title={chatReason || undefined}
              aria-describedby={chatReason ? 'chat-reason' : undefined}
              className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white rounded-lg text-xs font-semibold flex items-center space-x-1.5 transition shadow"
            >
              <Send className="w-3.5 h-3.5" />
              <span>Send</span>
            </button>
          </div>
          {chatReason && (
            <p id="chat-reason" data-disabled-reason="chat" className="text-[11px] text-slate-500 dark:text-slate-400">
              {chatReason}
            </p>
          )}
        </div>
      )}

      {/* Tab 4: Models */}
      {activeTab === 'models' && <ModelsView agent={agent} onRefresh={onRefresh} onSetBudget={canSetThisBudget ? () => setEditingBudget(true) : undefined} />}

      {/* Skills (SK3 to SK6, TSK-161): what the agent runs and may be given; changes are configuration, never a pull request */}
      {activeTab === 'skills' && <AgentSkillsTab key={agent.id} agent={agent} onRefresh={onRefresh} />}

      {/* Tab 5: Policy */}
      {/* GAP-437 (d17 d2): connections, the budget (GAP-443: the one budget editor), and Deploy in one place; owners are on their own tab (GAP-454). */}
      {activeTab === 'policy' && (
        <div className="space-y-6">
          <PolicyEditor
            agent={agent}
            // GAP-438: the Rules tab's edit and Deploy read the same whoami helper as every other control.
            canEdit={permissions.canSetPolicy || holdsOn(whoami, 'policy.set', agent.id)}
            canDeploy={permissions.canDeploy || mayOnAgent(whoami, 'deploy', agent.id)}
            onRefresh={onRefresh}
            onOpenModels={() => setActiveTab('models')}
            onSetBudget={canSetThisBudget ? () => setEditingBudget(true) : undefined}
            lastAction={lastAction}
            onAction={() => acted('rules')}
            onDeployStarted={() => {
              deployFrom.current = 'rules';
            }}
            deployedNotice={lifecycleWhere === 'rules' ? lifecycleNotice : null}
            onDismissDeployed={() => setLifecycleNotice(null)}
          />
          {/* GAP-454 (#1413): owners are set on the Owners tab only. */}
        </div>
      )}

      {/* Tab 6: Owners */}
      {activeTab === 'owners' && (
        <OwnersEditor
          agent={agent}
          canEdit={permissions.canSetOwners || holdsOn(whoami, 'agents.owners.set', agent.id)}
          onSaved={ownersSaved}
          lastAction={lastAction}
          onAction={() => acted('owners')}
        />
      )}

      {/* Retire (decision 5): worded by what happens. The factory deletes nothing on its own: a retired agent stays until someone deletes it. */}
      {activeTab === 'retire' && (
        <div data-retire-tab={agent.id} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-5 shadow-sm transition-colors max-w-3xl">
          <div className="space-y-3">
            <h4 className="text-sm font-bold text-slate-900 dark:text-white">{agent.state === 'RETIRED_PENDING_PURGE' ? `${agent.name} is retired` : 'Retire this agent'}</h4>
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed" data-testid="retire-consequence">{retireConsequence(agent)}</p>
            {!permissions.canRetire && (
              <p data-disabled-reason="retire" className="text-[11px] text-slate-500 dark:text-slate-400">{cannotReason('retire', agent)}</p>
            )}
            {agent.state === 'RETIRED_PENDING_PURGE' ? (
              <button
                onClick={handleReinstate}
                disabled={!permissions.canRetire}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-xs font-semibold rounded-lg inline-flex items-center space-x-1.5 transition"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Bring {agent.name} back</span>
              </button>
            ) : (
              <button
                onClick={() => setConfirming('retire')}
                disabled={!permissions.canRetire}
                className="px-4 py-2 bg-amber-600 hover:bg-amber-500 disabled:opacity-40 text-white text-xs font-semibold rounded-lg inline-flex items-center space-x-1.5 transition"
              >
                <AlertTriangle className="w-3.5 h-3.5" />
                <span>Retire {agent.name}</span>
              </button>
            )}
          </div>
          <div className="space-y-3 border-t border-slate-200 dark:border-slate-800 pt-4">
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed" data-testid="purge-consequence">
              <strong>Delete permanently</strong> removes its memory, saved logins and settings now, and turns its compute off for good.
              This cannot be undone. The activity log keeps its records. You can delete an agent only after it is retired.
            </p>
            <button
              onClick={() => setConfirming('purge')}
              disabled={!permissions.canPurge || agent.state !== 'RETIRED_PENDING_PURGE'}
              title={!permissions.canPurge ? cannotReason('delete', agent) : agent.state !== 'RETIRED_PENDING_PURGE' ? 'Retire the agent first' : undefined}
              className="px-4 py-2 bg-red-700 hover:bg-red-600 disabled:opacity-40 text-white text-xs font-semibold rounded-lg inline-flex items-center space-x-1.5 transition"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Delete permanently</span>
            </button>
            {!permissions.canPurge && (
              <p data-disabled-reason="delete" className="text-[11px] text-slate-500 dark:text-slate-400">{cannotReason('delete', agent)}</p>
            )}
          </div>
          {confirming === 'retire' && (
            <ConfirmDialog title={`Retire ${agent.name}?`} confirmLabel="Retire" onConfirm={handleRetire} onCancel={() => setConfirming(null)}>
              <p>
                {agent.name} stops answering everywhere and its runs stop. Its memory, saved logins and settings are kept, so you can
                bring it back from this tab until someone deletes it permanently.
              </p>
            </ConfirmDialog>
          )}
          {confirming === 'purge' && (
            <ConfirmDialog
              title={`Delete ${agent.name} permanently?`}
              confirmLabel="Delete permanently"
              typeToConfirm={agent.name}
              onConfirm={handlePurge}
              onCancel={() => setConfirming(null)}
            >
              <p>
                This removes {agent.name}'s memory, saved logins and settings now. It cannot be undone. The activity log keeps
                its records.
              </p>
            </ConfirmDialog>
          )}
        </div>
      )}
    </div>
  );
};
