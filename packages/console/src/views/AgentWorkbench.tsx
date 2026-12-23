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
  displayChatText,
  formatChatTimestamp,
  resolveAgentName,
  speakerLabel,
  stampOperatorTurnId,
  visibleChatEntries,
} from '../components/chat-model.js';
import { usePermissions } from '../auth/usePermissions.js';
import { factoryApi } from '../api/client.js';
import { PolicyEditor } from '../components/PolicyEditor.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { memorySizeLabel } from '../components/agent-facts.js';
import { ModelsView } from '../components/ModelsView.js';
import { isPersonalByomModel, isSubscriptionModel, modelDisplayLabel } from '../components/models-model.js';
import { outOfBudgetDetail, rowSpend } from '../components/fleet-model.js';
import { OwnersEditor, ACTOR_RE } from '../components/OwnersEditor.js';
export { ACTOR_RE };
import { AgentSkillsTab } from './skills/AgentSkillsTab.js';
import {
  initialInfoEntry,
  isDmReplyItem,
  mergeConversationReplies,
  normalizeUnreadCount,
  unreadDmAriaLabel,
  type ConversationEntry,
  type LocalConversationEntry,
} from '../components/unread-dm-model.js';
import { agentDisplayName, houseStaffJob, plainAgentState, plainState } from '../copy/plain-state.js';
import { screenTitle } from '../copy/screen-names.js';

type WorkbenchTab = 'runtime' | 'terminal' | 'memory' | 'models' | 'skills' | 'policy' | 'owners' | 'lifecycle';

/** E5-S2 (#1161): the sentence and the next action shown for each cause the control plane names. */
const REPLY_CAUSE_NOTICES: Record<ConsoleReplyCause, { sentence: (name: string, state: string) => string; action: (state: string) => { text: string; tab?: WorkbenchTab } }> = {
  no_agent_running: {
    sentence: (name, state) => `No agent is running: ${name} is not running right now (${plainState(state)}), so it cannot answer.`,
    action: (state) =>
      state === 'PENDING_BUDGET'
        ? { text: `See the budget notice on this agent: raise its budget on ${screenTitle('fleet')} or ${screenTitle('finops')}` }
        : { text: 'Open Lifecycle to see why it is not running', tab: 'lifecycle' },
  },
  no_model_route: {
    sentence: (name) => `There is no model route for ${name}, so it has nothing to think with.`,
    action: () => ({ text: 'Open Models to choose a model', tab: 'models' }),
  },
  agent_unreachable: {
    sentence: (name) => `No reply from ${name} within a minute, so it may be unreachable.`,
    action: () => ({ text: 'Open Runtime to check the run, then send again', tab: 'runtime' }),
  },
};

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
}) => {
  const permissions = usePermissions();
  const normalizedUnread = normalizeUnreadCount(unreadCount);
  const [activeTab, setActiveTab] = useState<WorkbenchTab>(
    initialTab ?? (normalizedUnread > 0 ? 'terminal' : 'runtime'),
  );
  const [convoPrompt, setConvoPrompt] = useState('');
  const [isSendingConvo, setIsSendingConvo] = useState(false);
  const [entriesByAgent, setEntriesByAgent] = useState<Record<string, ConversationEntry[]>>(() => ({
    [agent.id]: mergeConversationReplies(
      [initialInfoEntry(agent.id, agent.name, agent.state)],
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
  const onDmsReadRef = useRef(onDmsRead);
  const unreadCountRef = useRef(normalizedUnread);
  onDmsReadRef.current = onDmsRead;
  unreadCountRef.current = normalizedUnread;

  useEffect(() => {
    if (openConversationSignal > 0) setActiveTab('terminal');
  }, [openConversationSignal]);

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
      [agentId]: [...(prev[agentId] ?? [initialInfoEntry(agentId, agentName, agentState)]), nextEntry],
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
    // The bubble for exactly this send: its turn id is stamped onto this entry, whatever else is in flight.
    const operatorEntryId = appendLocalEntry(agentId, agent.name, agent.state, {
      kind: 'operator',
      at: now,
      text,
      orderSeq: baselineSeq,
    });
    try {
      const out = await factoryApi.converse(agentId, text);
      if (out.woke) {
        appendLocalEntry(agentId, agent.name, agent.state, {
          kind: 'system',
          at: new Date().toISOString(),
          text: `Waking ${agent.name}…`,
          orderSeq: baselineSeq,
        });
      }
      onRefresh();
      if (out.cause) setCause(agentId, out.cause);
      if (out.turnId) {
        const turnId = out.turnId;
        setEntriesByAgent((prev) => ({
          ...prev,
          [agentId]: stampOperatorTurnId(prev[agentId] ?? [], turnId, operatorEntryId),
        }));
        pendingTurns.current.set(turnId, { agentId, since: Date.now(), kind: 'turn' });
        setAwaitingByAgent((prev) => ({ ...prev, [agentId]: true }));
      }
    } catch (err: any) {
      if (err?.body?.cause) setCause(agentId, err.body.cause);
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
  type Pending = { agentId: string; since: number; kind: 'turn' | 'list' | 'turns' };
  const pendingTurns = useRef(new Map<string, Pending>());
  const replyCursor = useRef(new Map<string, number>());
  const awaitReply = (turnId: string, kind: Pending['kind'] = 'turn') => pendingTurns.current.set(turnId, { agentId: agent.id, since: Date.now(), kind });
  // AM5: the person's conversations with this agent, as the agent listed them.
  const [conversations, setConversations] = useState<Array<{ id: string; name: string; is_active?: boolean; turn_count?: number }> | null>(null);
  useEffect(() => setConversations(null), [agent.id]);

  const askConversations = async (body: { op: 'list' | 'turns'; conversation?: string; limit?: number }) => {
    try {
      const out = await factoryApi.requestConversations(agent.id, body);
      if (out.turnId) awaitReply(out.turnId, body.op);
    } catch (err: any) {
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
      appendLocalEntry(agentId, name, agentState, {
        kind: 'error',
        at: r.at,
        text: `[ERROR] ${name} answered the conversation request with something other than JSON.`,
        orderSeq: r.seq,
      });
      return;
    }
    if (kind === 'list') {
      setConversations(Array.isArray(answer.conversations) ? answer.conversations : []);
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
        ...(prev[agentId] ?? [initialInfoEntry(agentId, name, agentState)]),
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
  useEffect(() => {
    const agentId = agent.id;
    const name = agent.name;
    const agentState = agent.state;
    let busy = false;
    let stopped = false;

    const syncReplies = async () => {
      if (busy || stopped) return;
      const waiting = [...pendingTurns.current].filter(([, t]) => t.agentId === agentId);
      if (activeTab !== 'terminal' && !waiting.length) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden' && !waiting.length) return;

      busy = true;
      try {
        const { replies, cause, handoff } = await factoryApi.replies(agentId, replyCursor.current.get(agentId) ?? 0);
        if (stopped) return; // the agent on screen changed while this was in flight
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
        if (maxSeq > (latestSeqByAgent.current.get(agentId) ?? 0)) {
          latestSeqByAgent.current.set(agentId, maxSeq);
        }
        if (transcriptItems.length > 0) {
          setEntriesByAgent((prev) => ({
            ...prev,
            [agentId]: mergeConversationReplies(
              prev[agentId] ?? [initialInfoEntry(agentId, name, agentState)],
              transcriptItems,
              name,
            ),
          }));
        }
        if (unreadCountRef.current > 0 || replies.some((r) => isDmReplyItem(r))) {
          onDmsReadRef.current?.();
        }
        const stillWaiting = [...pendingTurns.current.values()].some((t) => t.agentId === agentId);
        setAwaitingByAgent((prev) => (prev[agentId] === stillWaiting ? prev : { ...prev, [agentId]: stillWaiting }));
      } catch {
        // keep waiting; a transient error is not the agent's answer
      } finally {
        busy = false;
      }
      for (const [turnId, t] of waiting) {
        if (pendingTurns.current.has(turnId) && Date.now() - t.since > 180_000) {
          pendingTurns.current.delete(turnId);
          appendLocalEntry(agentId, name, agentState, {
            kind: 'system',
            at: new Date().toISOString(),
            text: `No reply from ${name} yet (it may answer on another channel, or not support console replies).`,
          });
        }
      }
      const stillWaiting = [...pendingTurns.current.values()].some((t) => t.agentId === agentId);
      setAwaitingByAgent((prev) => (prev[agentId] === stillWaiting ? prev : { ...prev, [agentId]: stillWaiting }));
    };

    if (activeTab === 'terminal') void syncReplies();
    const timer = setInterval(() => {
      void syncReplies();
    }, 2_000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [agent.id, agent.name, agent.state, activeTab]);

  const currentEntries = visibleChatEntries(entriesByAgent[agent.id] ?? [initialInfoEntry(agent.id, agent.name, agent.state)]);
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
            prev[agentId] ?? [initialInfoEntry(agentId, agent.name, agent.state)],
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
  // TSK-522 (d6): lifecycle results show inline, never in a browser alert.
  const [lifecycleNotice, setLifecycleNotice] = useState<string | null>(null);
  const [lifecycleError, setLifecycleError] = useState<unknown>(null);
  const lifecycleOk = (text: string) => {
    setLifecycleError(null);
    setLifecycleNotice(text);
  };
  const lifecycleFailed = (action: string, err: unknown) => {
    setLifecycleNotice(null);
    setLifecycleError(failed(action, err));
  };
  useEffect(() => {
    setLifecycleNotice(null);
    setLifecycleError(null);
  }, [agent.id]);

  const handleRetire = async () => {
    setConfirming(null);
    try {
      await factoryApi.retireAgent(agent.id);
      lifecycleOk(`${agent.name} has entered RETIRED_PENDING_PURGE (Scream Test).`);
      onRefresh();
    } catch (err: any) {
      lifecycleFailed(`retire ${agent.name}`, err);
    }
  };

  const handleReinstate = async () => {
    try {
      await factoryApi.reinstateAgent(agent.id);
      lifecycleOk(`${agent.name} reinstated. It is asleep until someone messages it.`);
      onRefresh();
    } catch (err: any) {
      lifecycleFailed(`bring ${agent.name} back`, err);
    }
  };

  const handleDeploy = async () => {
    try {
      await factoryApi.deployAgent(agent.id);
      const now = new Date().toISOString();
      appendLocalEntry(agent.id, agent.name, agent.state, {
        kind: 'system',
        at: now,
        text: `[${now}] Deploy started.`,
      });
      lifecycleOk(`Deployment initiated for ${agent.name}. It will transition to SLEEPING once compute registration finishes.`);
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
      {lifecycleNotice && (
        <div role="status" className="flex items-center justify-between rounded-lg border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/30 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200">
          <span>{lifecycleNotice}</span>
          <button type="button" onClick={() => setLifecycleNotice(null)} aria-label="Dismiss" className="ml-3">✕</button>
        </div>
      )}
      {/* Top Agent Selector Bar */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex flex-col md:flex-row md:items-center justify-between gap-4 shadow-sm transition-colors">
        <div className="flex items-center space-x-3">
          <div className="w-10 h-10 rounded-xl bg-blue-500/20 border border-blue-500/40 flex items-center justify-center text-blue-600 dark:text-blue-400 font-bold text-lg">
            {agent.name.charAt(0)}
          </div>
          <div>
            <div className="flex items-center space-x-2">
              <select
                value={agent.id}
                onChange={(e) => onSelectAgent(e.target.value)}
                className="bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-white font-bold text-base rounded px-2 py-1 border border-slate-300 dark:border-slate-800 cursor-pointer focus:outline-none focus:border-emerald-500"
              >
                <optgroup label="Your agents">
                  {agents.filter((a) => !a.isBuiltin && a.category !== 'builtin').map((a) => (
                    <option key={a.id} value={a.id}>
                      {agentDisplayName(a)} ({a.id})
                    </option>
                  ))}
                </optgroup>
                <optgroup label="Built-in">
                  {agents.filter((a) => a.isBuiltin || a.category === 'builtin').map((a) => (
                    <option key={a.id} value={a.id}>
                      {agentDisplayName(a)} ({a.id})
                    </option>
                  ))}
                </optgroup>
              </select>
              {agent.isBuiltin || agent.category === 'builtin' ? (
                <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border border-slate-300 dark:border-slate-700">
                  Built-in
                </span>
              ) : (
                <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-400 border border-indigo-200 dark:border-indigo-800">
                  Your agent
                </span>
              )}
              <span className="text-xs font-semibold px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                v{agent.version}
              </span>
              {(() => {
                const cat = catalogModels.find((m) => m.name === agent.model);
                return (
                  <span className="inline-flex items-center gap-1 text-[11px] font-mono px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300">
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
        <div className="flex items-center space-x-4 text-xs">
          {agent.state === 'PENDING_DEPLOY' && (
            <button
              onClick={handleDeploy}
              disabled={!permissions.canDeploy}
              className="px-3 py-1.5 bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white rounded-lg font-semibold text-xs flex items-center space-x-1.5 shadow-sm transition"
              title="Deploy Agent: Provision Cloud Compute & IAM"
            >
              <UploadCloud className="w-3.5 h-3.5" />
              <span>Deploy to Cloud</span>
            </button>
          )}

          {agent.state === 'DEPLOYING' && (
            <div className="px-3 py-1.5 bg-indigo-100 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-300 rounded-lg font-semibold text-xs flex items-center space-x-1.5 border border-indigo-300 dark:border-indigo-800">
              <span className="w-2 h-2 rounded-full bg-indigo-500 animate-ping" />
              <span>Deploying Compute...</span>
            </div>
          )}

          <div className="text-right">
            <div className="text-[10px] text-slate-400 dark:text-slate-500 uppercase font-semibold">State</div>
            <div className={`font-bold ${agent.state === 'PENDING_DEPLOY' ? 'text-blue-600 dark:text-blue-400' : 'text-emerald-600 dark:text-emerald-400'}`}>{plainAgentState(agent)}</div>
          </div>
          <div className="h-6 w-px bg-slate-200 dark:bg-slate-800" />
          <div className="text-right">
            <div className="text-[10px] text-slate-400 dark:text-slate-500 uppercase font-semibold">Spend ({rowSpend(agent).period})</div>
            <div className="font-bold text-slate-900 dark:text-white">${rowSpend(agent).usd.toFixed(2)}</div>
          </div>
          <div className="h-6 w-px bg-slate-200 dark:bg-slate-800" />
          <div className="text-right">
            <div className="text-[10px] text-slate-400 dark:text-slate-500 uppercase font-semibold">Spend Cap</div>
            <div className="font-bold text-slate-700 dark:text-slate-300">
              {agent.isBuiltin || agent.category === 'builtin' || agent.budgetExempt
                ? 'No budget applies'
                : agent.spendLimitMonthlyUsd && agent.spendLimitUsd
                ? `$${agent.spendLimitMonthlyUsd}/mo ($${agent.spendLimitUsd}/day)`
                : agent.spendLimitMonthlyUsd
                ? `$${agent.spendLimitMonthlyUsd}/mo`
                : agent.spendLimitUsd
                ? `$${agent.spendLimitUsd}/day`
                : 'Not set'}
            </div>
          </div>
        </div>
      </div>

      <HouseStaffPanel agent={agent} />

      {/* Out-of-budget banner: the factory's computed standing (it outranks the stored state). */}
      {(() => {
        const detail = outOfBudgetDetail(agent);
        if (!detail) return null;
        return (
          <div
            role="alert"
            data-budget-banner={agent.id}
            className="flex items-start space-x-2 bg-red-50 dark:bg-red-950/60 border border-red-300 dark:border-red-800 text-red-800 dark:text-red-300 rounded-xl px-4 py-3 text-xs"
          >
            <span className="font-bold whitespace-nowrap">{agent.name} is out of budget.</span>
            <span>{detail} Raise it with the budget control on {screenTitle('fleet')} or {screenTitle('finops')}.</span>
          </div>
        );
      })()}

      {/* Tabs Header */}
      <div className="border-b border-slate-200 dark:border-slate-800 flex space-x-2 text-xs font-semibold">
        {[
          { id: 'runtime', label: 'Runtime & Health', icon: <Cpu className="w-3.5 h-3.5" /> },
          { id: 'terminal', label: 'Chat', icon: <MessageSquare className="w-3.5 h-3.5" /> },
          { id: 'memory', label: 'Memory & Persistence', icon: <Database className="w-3.5 h-3.5" /> },
          { id: 'models', label: 'Models', icon: <Layers className="w-3.5 h-3.5" /> },
          { id: 'skills', label: 'Skills', icon: <Puzzle className="w-3.5 h-3.5" /> },
          { id: 'policy', label: 'Policy', icon: <Shield className="w-3.5 h-3.5" /> },
          { id: 'owners', label: 'Owners', icon: <Users className="w-3.5 h-3.5" /> },
          { id: 'lifecycle', label: 'Lifecycle & Decommission', icon: <AlertTriangle className="w-3.5 h-3.5" /> },
        ].map((tab) => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id as any)}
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

      {/* Tab 1: Runtime & Health. GAP-425: only what the factory returned for this agent, or "Not reported". */}
      {activeTab === 'runtime' && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div data-runtime-facts={agent.id} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4 shadow-sm transition-colors">
            <h4 className="text-sm font-bold text-slate-900 dark:text-white flex items-center space-x-2">
              <Cpu className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
              <span>What the factory reports</span>
            </h4>
            <div className="space-y-2 text-xs">
              <div className="flex justify-between gap-4 py-1.5 border-b border-slate-100 dark:border-slate-800/80">
                <span className="text-slate-500 dark:text-slate-400">State</span>
                <span className="text-slate-700 dark:text-slate-200 text-right">{plainAgentState(agent)}</span>
              </div>
              <div className="flex justify-between gap-4 py-1.5 border-b border-slate-100 dark:border-slate-800/80">
                <span className="text-slate-500 dark:text-slate-400">Last state change</span>
                <span className="font-mono text-slate-700 dark:text-slate-200 text-right">{agent.lastStateChange ? formatChatTimestamp(agent.lastStateChange) || agent.lastStateChange : 'Not reported'}</span>
              </div>
              <div className="flex justify-between gap-4 py-1.5 border-b border-slate-100 dark:border-slate-800/80">
                <span className="text-slate-500 dark:text-slate-400">Model</span>
                <span className="font-mono text-slate-700 dark:text-slate-200 text-right">{agent.model || 'Not set'}</span>
              </div>
              <div className="flex justify-between gap-4 py-1.5 border-b border-slate-100 dark:border-slate-800/80">
                <span className="text-slate-500 dark:text-slate-400">Warm-down time</span>
                <span className="font-mono text-slate-700 dark:text-slate-200 text-right">{typeof agent.warmDownSeconds === 'number' ? `${agent.warmDownSeconds} seconds` : 'Not reported'}</span>
              </div>
              {agent.pausedBy && (
                <div className="flex justify-between gap-4 py-1.5 border-b border-slate-100 dark:border-slate-800/80">
                <span className="text-slate-500 dark:text-slate-400">Stopped by</span>
                <span className="font-mono text-slate-700 dark:text-slate-200 text-right">{agent.pausedBy === 'watchdog' ? 'The factory (it kept failing)' : 'A person'}{agent.pausedAt ? ` · ${formatChatTimestamp(agent.pausedAt) || agent.pausedAt}` : ''}</span>
              </div>
              )}
            </div>
          </div>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-3 shadow-sm transition-colors">
            <h4 className="text-sm font-bold text-slate-900 dark:text-white flex items-center space-x-2">
              <Shield className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
              <span>How it is connected</span>
            </h4>
            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
              Every outside connection this agent makes goes through the factory's gatekeeper, which allows only what an admin
              granted and records each call. The agent never holds the real keys.
            </p>
          </div>
        </div>
      )}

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
                <span>{notice.sentence(agent.name, agent.state)}</span>
                {action.tab ? (
                  <button type="button" onClick={() => setActiveTab(action.tab!)} className="font-semibold underline hover:no-underline">
                    {action.text}
                  </button>
                ) : (
                  <span className="font-semibold">{action.text}</span>
                )}
              </div>
            );
          })()}

          <div className="bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl p-4 min-h-[28rem] max-h-[36rem] overflow-y-auto space-y-3">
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
              disabled={!permissions.canDispatchPrompt}
              className="px-3 py-1.5 border border-slate-300 dark:border-slate-700 rounded-lg text-slate-700 dark:text-slate-300 hover:border-emerald-500 disabled:opacity-40"
            >
              My conversations
            </button>
            {conversations?.length === 0 && <span className="text-slate-400">No conversations with {agent.name} yet.</span>}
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
                if (e.key === 'Enter' && !isSendingConvo && permissions.canDispatchPrompt) void handleSendPrompt();
              }}
              className="flex-1 bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-800 rounded-lg px-3 py-2 text-sm text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:border-emerald-500"
            />
            <button
              onClick={handleSendPrompt}
              disabled={isSendingConvo || !permissions.canDispatchPrompt}
              className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white rounded-lg text-xs font-semibold flex items-center space-x-1.5 transition shadow"
            >
              <Send className="w-3.5 h-3.5" />
              <span>Send Turn</span>
            </button>
          </div>
        </div>
      )}

      {/* Tab 3: Memory & Persistence. GAP-425: no storage claims the factory did not report. */}
      {activeTab === 'memory' && (
        <div data-memory-facts={agent.id} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4 shadow-sm transition-colors">
          <div className="flex items-center space-x-2">
            <Database className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
            <h4 className="text-sm font-bold text-slate-900 dark:text-white">Memory</h4>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
            {agent.name} keeps its own notes in its memory folder. The factory saves them when it goes to sleep and gives them
            back when it wakes.
          </p>
          <div className="bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-lg p-3 text-xs">
            <span className="text-slate-500">Memory size</span>
            <div className="text-lg font-bold text-slate-900 dark:text-white mt-1">{memorySizeLabel(agent.sqliteSizeKb)}</div>
          </div>
        </div>
      )}

      {/* Tab 4: Models */}
      {activeTab === 'models' && <ModelsView agent={agent} onRefresh={onRefresh} />}

      {/* Skills (SK3 to SK6, TSK-161): what the agent runs and may be given; changes are configuration, never a pull request */}
      {activeTab === 'skills' && <AgentSkillsTab key={agent.id} agent={agent} onRefresh={onRefresh} />}

      {/* Tab 5: Policy */}
      {activeTab === 'policy' && (
        <PolicyEditor
          agent={agent}
          canEdit={permissions.canSetPolicy}
          onOpenModels={() => setActiveTab('models')}
        />
      )}

      {/* Tab 6: Owners */}
      {activeTab === 'owners' && <OwnersEditor agent={agent} canEdit={permissions.canSetOwners} />}

      {/* Tab 7: Lifecycle & Decommission */}
      {activeTab === 'lifecycle' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-6 shadow-sm transition-colors">
          <div>
            <h4 className="text-sm font-bold text-slate-900 dark:text-white">Two-Stage Retirement & Purge Lifecycle</h4>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              Guarantees zero-cost cloud compute while protecting against accidental infrastructure deletion.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            {/* Stage 1: Soft-Retire */}
            <div className="bg-slate-50 dark:bg-slate-950 border border-amber-300 dark:border-amber-800/40 rounded-xl p-4 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-amber-600 dark:text-amber-400 uppercase tracking-wider">
                  Stage 1: Soft-Retire ("Scream Test")
                </span>
                <span className="text-[10px] bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300 px-1.5 py-0.5 rounded border border-amber-300 dark:border-amber-800">
                  Zero Compute Cost
                </span>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                Immediately drops active compute to $0 and severs its gatekeeper-ingress presence. Mind storage and vault secrets are preserved
                during the 7-day holding period in case reinstatement is requested.
              </p>
              {agent.state === 'RETIRED_PENDING_PURGE' ? (
                <button
                  onClick={handleReinstate}
                  disabled={!permissions.canRetire}
                  className="w-full py-2 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold rounded-lg flex items-center justify-center space-x-1.5 transition"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Abort Retirement & Reinstate</span>
                </button>
              ) : (
                <button
                  onClick={() => setConfirming('retire')}
                  disabled={!permissions.canRetire}
                  className="w-full py-2 bg-amber-600 hover:bg-amber-500 text-white text-xs font-semibold rounded-lg flex items-center justify-center space-x-1.5 transition"
                >
                  <AlertTriangle className="w-3.5 h-3.5" />
                  <span>Trigger Soft-Retirement</span>
                </button>
              )}
            </div>

            {/* Stage 2: Permanent Purge */}
            <div className="bg-slate-50 dark:bg-slate-950 border border-red-300 dark:border-red-800/40 rounded-xl p-4 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-red-600 dark:text-red-400 uppercase tracking-wider">
                  Stage 2: Permanent Purge & Archival
                </span>
                <span className="text-[10px] bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300 px-1.5 py-0.5 rounded border border-red-300 dark:border-red-800">
                  Irreversible
                </span>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                Permanently removes the agent: its compute, its stored keys, its memory and its settings. The activity log keeps
                its records. Offered only after the agent is retired.
              </p>
              <button
                onClick={() => setConfirming('purge')}
                disabled={!permissions.canPurge || agent.state !== 'RETIRED_PENDING_PURGE'}
                title={agent.state !== 'RETIRED_PENDING_PURGE' ? 'Retire the agent first' : undefined}
                className="w-full py-2 bg-red-700 hover:bg-red-600 text-white text-xs font-semibold rounded-lg flex items-center justify-center space-x-1.5 transition"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Execute Permanent Purge</span>
              </button>
            </div>
          </div>
          {confirming === 'retire' && (
            <ConfirmDialog title={`Retire ${agent.name}?`} confirmLabel="Retire" onConfirm={handleRetire} onCancel={() => setConfirming(null)}>
              <p>
                {agent.name} stops answering everywhere and its compute is turned off. Its memory, keys and settings are kept, so
                you can reinstate it until it is deleted.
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
                This removes {agent.name}'s compute, stored keys, memory and settings. It cannot be undone. The activity log keeps
                its records.
              </p>
            </ConfirmDialog>
          )}
        </div>
      )}
    </div>
  );
};
