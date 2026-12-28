import { Client, GatewayIntentBits, Partials, Events, ActivityType, ChannelType, PermissionFlagsBits } from 'discord.js';
import type { DiscordClient, Conversation, Presence, AgentActivity } from './index.js';
import { notStartedText, teamRefusedText, type TeamRefusedError, wakeRefusedText, unauthorizedCallerText, wakeRequester, type WakeRequester } from './wake.js';
import {
  TYPING_MIN_GAP_MS,
  applyActivityToStats,
  emptyRunStats,
  formatSummary,
  isBackgroundTrigger,
  isInternalActivity,
  isMessagingActivity,
  isModelActivity,
  renderProgressText,
  type ProgressStats,
  type RunStatsCounters,
} from './progress.js';

/**
 * The Discord adapter's part of the shared wake path (wake.ts): the provider it speaks for, and who wrote, as Discord
 * verified it (the message author's id). Everything else a wake needs is the same for every head.
 */
export const DISCORD_PROVIDER = 'discord';

export function discordRequester(msg: unknown): WakeRequester | undefined {
  return wakeRequester(DISCORD_PROVIDER, (msg as { authorId?: unknown } | undefined)?.authorId);
}

/** A Discord DM channel (type DM). Group DMs, guild text channels and threads are not. Unknown shapes are not. */
function isOneToOneDmChannel(channel: unknown): boolean {
  return (channel as { type?: unknown } | undefined)?.type === ChannelType.DM;
}

const LARGE_GUILD_MEMBER_LIMIT = 250;

/**
 * #786: resolve every Discord user ID who can read this channel fresh per turn.
 * Large guilds (>250 members) and channels without complete member/permission visibility fail closed (`audienceComplete: false`).
 */
async function resolveDiscordAudience(
  channel: any,
  authorId: string,
  botId?: string,
): Promise<{ audienceParticipants: string[]; audienceComplete: boolean }> {
  const participants = new Set<string>();
  const addId = (raw: unknown) => {
    if (typeof raw === 'string' && raw.trim() && raw !== botId) participants.add(raw.trim());
  };

  const chType = channel?.type;
  if (chType === ChannelType.DM) {
    addId(channel?.recipient?.id);
    addId(authorId);
    return { audienceParticipants: [...participants].sort(), audienceComplete: true };
  }

  if (chType === ChannelType.GroupDM) {
    const recs = channel?.recipients;
    const iter =
      typeof recs?.values === 'function' ? recs.values() : Array.isArray(recs) ? recs : undefined;
    if (iter) {
      for (const u of iter) addId(typeof u === 'string' ? u : u?.id);
    }
    if (participants.size > 0) {
      addId(authorId);
      return { audienceParticipants: [...participants].sort(), audienceComplete: true };
    }
    addId(authorId);
    return { audienceParticipants: [...participants], audienceComplete: false };
  }

  const guild = channel?.guild;
  if (guild && typeof guild.memberCount === 'number' && guild.memberCount <= LARGE_GUILD_MEMBER_LIMIT && chType !== ChannelType.PrivateThread) {
    if (typeof guild.members?.fetch === 'function') {
      try {
        await guild.members.fetch();
      } catch {
        addId(authorId);
        return { audienceParticipants: [...participants], audienceComplete: false };
      }
    }
    const cache = guild.members?.cache;
    const cacheSize = typeof cache?.size === 'number' ? cache.size : 0;
    if (cacheSize >= guild.memberCount && typeof cache?.values === 'function' && typeof channel?.permissionsFor === 'function') {
      for (const member of cache.values()) {
        const perms = channel.permissionsFor(member);
        if (perms && (perms.has?.(PermissionFlagsBits.ViewChannel) || perms.has?.('ViewChannel'))) {
          addId(member?.id ?? member?.user?.id);
        }
      }
      if (participants.size > 0) {
        addId(authorId);
        return { audienceParticipants: [...participants].sort(), audienceComplete: true };
      }
    }
  }

  addId(authorId);
  return { audienceParticipants: [...participants], audienceComplete: false };
}

interface StandbySession {
  messageId: string;
  message?: any;
  typingInterval: NodeJS.Timeout;
  warnTimer: NodeJS.Timeout;
  failTimer: NodeJS.Timeout;
}

interface ActiveTurnSession {
  channelId: string;
  channel: {
    sendTyping: () => Promise<unknown>;
    send?: (options: any) => Promise<any>;
    messages?: { fetch: (id: string) => Promise<any> };
  };
  userMessageId?: string;
  progressMessageId?: string;
  progressMessage?: any;
  runId?: string;
  queuedWake?: boolean;
  statsByRunId: Map<string, RunStatsCounters>;
  stats: ProgressStats;
  typingInterval?: NodeJS.Timeout;
  lastActivityAt: number;
  lastTypingAt: number;
  editTimer?: NodeJS.Timeout;
  lastEditAt: number;
  dirty: boolean;
  finalized?: boolean;
  finalizeFailed?: boolean;
  postingProgress?: boolean;
}

export type DiscordClientOptions = {
  /** How long a turn may go without activity before the ingress goes silent. Default: `GATEKEEPER_INGRESS_TURN_LEASE_MS` or 30 s. */
  turnLeaseMs?: number;
  /** How often typing is re-sent (Discord expires it after ~10 s). Default 7 s. */
  typingIntervalMs?: number;
  /** Whether to post and update an in-channel progress message. Default: true. */
  progressMessage?: boolean;
};

function renderProgressContent(turn: ActiveTurnSession): string {
  return renderProgressText(turn.stats.recentLines);
}

async function safeSend(channel: any, content: string, replyToId?: string): Promise<any> {
  if (!channel || typeof channel.send !== 'function') return undefined;
  if (replyToId) {
    try {
      return await channel.send({
        content,
        reply: { messageReference: replyToId, failIfNotExists: false },
        allowedMentions: { repliedUser: false },
      });
    } catch {
      // fallback to plain send if replying is not supported
    }
  }
  try {
    return await channel.send(content);
  } catch (err) {
    console.warn('[gatekeeper-ingress] Failed to send progress message:', err);
    return undefined;
  }
}

const EDIT_RETRY_DELAYS_MS = [200, 400];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function editOnce(msg: any, channel: any, content: string, msgId?: string): Promise<boolean> {
  if (msg && typeof msg.edit === 'function') {
    await msg.edit(content);
    return true;
  }
  const id = msgId || msg?.id;
  if (id && channel?.messages && typeof channel.messages.fetch === 'function') {
    const fetched = await channel.messages.fetch(id);
    if (fetched && typeof fetched.edit === 'function') {
      await fetched.edit(content);
      return true;
    }
  }
  return false;
}

/** Edit a progress message, retrying transient Discord API failures. Returns whether the edit landed. */
async function safeEdit(msg: any, channel: any, content: string, msgId?: string): Promise<boolean> {
  const attempts = [0, ...EDIT_RETRY_DELAYS_MS];
  let lastErr: unknown;
  for (let i = 0; i < attempts.length; i++) {
    if (attempts[i] > 0) await sleep(attempts[i]);
    try {
      if (await editOnce(msg, channel, content, msgId)) return true;
      return false;
    } catch (err) {
      lastErr = err;
      console.warn('[gatekeeper-ingress] Failed to edit progress message:', err);
    }
  }
  console.warn('[gatekeeper-ingress] Exhausted retries editing progress message:', lastErr);
  return false;
}

/** Editing a Discord message takes the instance or fetches by id; typing/thinking helpers are shared in `./progress.js`. */

export function createDiscordClient(
  client: Client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Channel, Partials.Message],
  }),
  opts: DiscordClientOptions = {},
): DiscordClient {
  const handlers: Array<(msg: Omit<Conversation, 'agentId'>) => void> = [];
  let interceptor: ((msg: Omit<Conversation, 'agentId'>) => Promise<boolean>) | undefined;
  const standbySessions = new Map<string, StandbySession>(); // channelId -> StandbySession
  const activeTurns = new Map<string, ActiveTurnSession>(); // channelId -> ActiveTurnSession
  const turnLeaseMs = opts.turnLeaseMs ?? (Number(process.env.GATEKEEPER_INGRESS_TURN_LEASE_MS) || 30_000);
  const typingIntervalMs = opts.typingIntervalMs ?? 7000;
  let currentPresence: Presence = 'offline';
  let agentName = 'your agent';
  const seenMessageIds = new Set<string>();
  const recentUnauthorized = new Map<string, number>();
  /** Discord shows starting as idle (yellow): a wake is in progress, the agent cannot take a turn yet. */
  const discordStatus = (p: Presence) => (p === 'offline' ? 'invisible' : p === 'starting' ? 'idle' : 'online');

  function clearStandbySession(channelId: string) {
    const session = standbySessions.get(channelId);
    if (!session) return;
    clearInterval(session.typingInterval);
    clearTimeout(session.warnTimer);
    clearTimeout(session.failTimer);
    standbySessions.delete(channelId);
  }

  /** When the last turn ends nothing owns the bot's custom status, so it returns to plain presence. */
  function resetIdlePresence() {
    if (activeTurns.size > 0) return;
    client.user?.setPresence({ status: discordStatus(currentPresence), activities: [] });
  }

  function clearActiveTurn(channelId: string) {
    const turn = activeTurns.get(channelId);
    if (!turn) return;
    if (turn.typingInterval) clearInterval(turn.typingInterval);
    if (turn.editTimer) clearTimeout(turn.editTimer);
    activeTurns.delete(channelId);
  }

  /**
   * #676: every turn must leave a final status on the in-channel progress message
   * (success summary, error, or timeout). A late "Working…" edit cannot overwrite it.
   */
  async function finalizeTurn(channelId: string, failed = false): Promise<void> {
    const turn = activeTurns.get(channelId);
    if (!turn) return;
    if (turn.finalized) {
      clearActiveTurn(channelId);
      resetIdlePresence();
      return;
    }
    turn.finalized = true;
    turn.finalizeFailed = failed;
    if (turn.editTimer) {
      clearTimeout(turn.editTimer);
      turn.editTimer = undefined;
    }
    // Close the turn and clear the bot status before awaiting Discord, so a reply with
    // no progress message still resets presence synchronously (#676, existing tests).
    const msg = turn.progressMessage;
    const msgId = turn.progressMessageId;
    const channel = turn.channel;
    const summary = formatSummary(turn.stats, failed);
    const hasIndicator = Boolean(msg || msgId);
    clearActiveTurn(channelId);
    resetIdlePresence();
    if (hasIndicator) {
      const ok = await safeEdit(msg, channel, summary, msgId);
      if (!ok) {
        console.warn(`[gatekeeper-ingress] Could not finalize progress message in channel ${channelId}`);
      }
    }
  }

  function pulseTyping(turn: ActiveTurnSession) {
    turn.lastTypingAt = Date.now();
    void turn.channel.sendTyping().catch(() => {});
  }

  /**
   * One tick of a turn's heartbeat. A standby session has its own typing loop and its own failure timer (a cold wake
   * legitimately has no activity for a while), so the lease is enforced, and typing sent here, only outside standby.
   */
  function heartbeat(channelId: string) {
    const turn = activeTurns.get(channelId);
    if (!turn) return;
    if (standbySessions.has(channelId)) return;
    const effectiveLeaseMs = turn.queuedWake ? Math.max(turnLeaseMs, 180_000) : turnLeaseMs;
    if (Date.now() - turn.lastActivityAt > effectiveLeaseMs) {
      console.log(`[gatekeeper-ingress] Turn lease expired for channel ${channelId}, going silent.`);
      void finalizeTurn(channelId, true).then(() => resetIdlePresence());
      return;
    }
    pulseTyping(turn);
  }

  async function startActiveTurn(channelId: string, channel: any, userMessageId?: string) {
    const prior = activeTurns.get(channelId);
    if (prior && !prior.finalized) {
      await finalizeTurn(channelId, false);
    } else {
      clearActiveTurn(channelId);
    }
    const now = Date.now();
    const stats: ProgressStats = {
      startedAt: now,
      ...emptyRunStats(),
    };
    const turn: ActiveTurnSession = {
      channelId,
      channel,
      userMessageId,
      statsByRunId: new Map(),
      stats,
      lastActivityAt: now,
      lastTypingAt: now,
      lastEditAt: 0,
      dirty: false,
    };
    if (!standbySessions.has(channelId)) void channel.sendTyping().catch(() => {});
    turn.typingInterval = setInterval(() => heartbeat(channelId), typingIntervalMs);
    activeTurns.set(channelId, turn);

    const standby = standbySessions.get(channelId);
    if (standby) {
      turn.progressMessageId = standby.messageId;
      turn.progressMessage = standby.message;
    } else if (opts.progressMessage !== false && typeof channel.send === 'function') {
      turn.postingProgress = true;
      try {
        const sent = await safeSend(channel, '⏳ Working…', userMessageId);
        if (sent) {
          turn.progressMessage = sent;
          turn.progressMessageId = sent.id;
        }
      } catch (err) {
        console.warn('[gatekeeper-ingress] Could not post progress message:', err);
      } finally {
        turn.postingProgress = false;
      }
    }
  }

  function scheduleEdit(turn: ActiveTurnSession) {
    if (!turn.progressMessage && !turn.progressMessageId) return;
    turn.dirty = true;
    if (turn.editTimer) return;
    const now = Date.now();
    const waitMs = Math.max(0, turn.lastEditAt + 1000 - now);
    turn.editTimer = setTimeout(async () => {
      turn.editTimer = undefined;
      if (turn.finalized || !turn.dirty) return;
      turn.dirty = false;
      turn.lastEditAt = Date.now();
      const content = renderProgressContent(turn);
      await safeEdit(turn.progressMessage, turn.channel, content, turn.progressMessageId);
      // #676: a late Working… write must not land after the final status.
      if (turn.finalized && (turn.progressMessage || turn.progressMessageId)) {
        await safeEdit(
          turn.progressMessage,
          turn.channel,
          formatSummary(turn.stats, turn.finalizeFailed === true),
          turn.progressMessageId,
        );
      }
    }, waitMs);
  }

  function isOwnIndicator(message: { id: string; channelId: string }): boolean {
    const session = standbySessions.get(message.channelId);
    const turn = activeTurns.get(message.channelId);
    if (session && message.id === session.messageId) return true;
    if (turn && turn.progressMessageId && message.id === turn.progressMessageId) return true;
    if (turn?.postingProgress) return true;
    return false;
  }

  /** Agent output in the channel (a new message or an edit) ends the turn with a final status. Empty content still counts. */
  async function onBotMessage(message: { id: string; channelId: string; channel: any }): Promise<void> {
    const turn = activeTurns.get(message.channelId);
    if (isOwnIndicator(message)) {
      // The Working… post may emit MessageCreate before startActiveTurn has stored the id.
      if (turn?.postingProgress && !turn.progressMessageId) {
        turn.progressMessageId = message.id;
        turn.progressMessage = message;
      }
      return;
    }

    const session = standbySessions.get(message.channelId);
    if (turn) {
      if (session) {
        clearStandbySession(message.channelId);
        if (currentPresence === 'starting') {
          currentPresence = 'available';
        }
      }
      await finalizeTurn(message.channelId, false);
    } else if (session) {
      clearStandbySession(message.channelId);
      if (currentPresence === 'starting') {
        currentPresence = 'available';
      }
      try {
        const standbyMsg = await message.channel.messages?.fetch(session.messageId);
        if (standbyMsg) {
          await standbyMsg.delete();
        }
      } catch {
        // ignore delete errors (e.g. already deleted or missing perm)
      }
    }
    resetIdlePresence();
  }

  client.on(Events.MessageCreate, async (message) => {
    // If it's a message from this bot
    if (message.author.id === client.user?.id) {
      await onBotMessage(message);
      return;
    }

    // Ignore messages from other bots
    if (message.author.bot) return;

    // Check if it's a DM or if we were mentioned in a guild
    const isDM = message.guildId === null;
    const isMentioned = client.user && message.mentions.has(client.user.id);

    if (isDM || isMentioned) {
      if (seenMessageIds.has(message.id)) {
        return;
      }
      seenMessageIds.add(message.id);
      if (seenMessageIds.size > 2000) {
        const first = seenMessageIds.values().next().value;
        if (first) seenMessageIds.delete(first);
      }

      console.log(`[gatekeeper-ingress] Discord message received in channel ${message.channelId} from ${message.author.id}`);

      // CF4: an answer to an approval question is the factory's, not the agent's: consumed here, before any standby or wake.
      if (interceptor) {
        try {
          if (await interceptor({ channelId: message.channelId, messageId: message.id, content: message.content, authorId: message.author.id, direct: isDM })) return;
        } catch (err) {
          console.warn('[gatekeeper-ingress] approval interceptor failed:', err);
        }
      }

      // If the agent cannot take a turn yet (asleep or still starting), start a standby session with recurring
      // typing and timers; the agent's first reply in the channel clears it.
      if (currentPresence !== 'available' && !standbySessions.has(message.channelId)) {
        try {
          // 1. Immediately trigger typing indicator and repeat every 7s so it doesn't expire
          void message.channel.sendTyping().catch(() => {});
          const typingInterval = setInterval(() => {
            void message.channel.sendTyping().catch(() => {});
          }, 7000);

          client.user?.setActivity(`Getting ${agentName} (up to 90s)...`, { type: ActivityType.Custom });
          const sent = await message.channel.send(
            `⏳ *Standby while I get ${agentName} for you — this can take up to 90 seconds...*`
          );

          // 2. Warning at 90 seconds if the agent has not yet responded. A cold wake measured 40-50 s on 2026-10-02
          // (Fargate provisioning, image pull, memory download, first model call), so 30 s warned on every wake.
          const warnTimer = setTimeout(async () => {
            try {
              const current = standbySessions.get(message.channelId);
              if (current && current.messageId === sent.id) {
                const msg = await message.channel.messages.fetch(sent.id);
                if (msg) {
                  await msg.edit(`⏳ *This is taking longer than expected. Still waiting on ${agentName}...*`);
                }
              }
            } catch (err) {
              console.warn('[gatekeeper-ingress] Failed to update 90s standby message:', err);
            }
          }, 90_000);

          // 3. Failure trigger (default 180s, configurable via GATEKEEPER_INGRESS_STANDBY_TIMEOUT_MS) if agent completely fails to load
          const failureTimeoutMs = Number(process.env.GATEKEEPER_INGRESS_STANDBY_TIMEOUT_MS) || 180_000;
          const failTimer = setTimeout(async () => {
            try {
              const current = standbySessions.get(message.channelId);
              if (current && current.messageId === sent.id) {
                const msg = await message.channel.messages.fetch(sent.id);
                if (msg) {
                  await msg.edit(`❌ *${agentName} failed to load — please contact your support staff or try again later.*`);
                }
              }
            } catch (err) {
              console.warn('[gatekeeper-ingress] Failed to update failure standby message:', err);
            }
            const turning = activeTurns.get(message.channelId);
            if (turning) turning.finalized = true;
            clearStandbySession(message.channelId);
            clearActiveTurn(message.channelId);
            resetIdlePresence();
          }, failureTimeoutMs);

          standbySessions.set(message.channelId, {
            messageId: sent.id,
            message: sent,
            typingInterval,
            warnTimer,
            failTimer,
          });
        } catch (err) {
          console.warn('[gatekeeper-ingress] Failed to start standby session:', err);
        }
      }
      // Typing and the activity lease (the standby session, if any, carries its own typing and timers)
      await startActiveTurn(message.channelId, message.channel, message.id);
      const { audienceParticipants, audienceComplete } = await resolveDiscordAudience(
        message.channel,
        message.author.id,
        client.user?.id,
      );

      for (const handler of handlers) {
        handler({
          channelId: message.channelId,
          messageId: message.id,
          content: message.content,
          authorId: message.author.id,
          direct: isDM,
          // #769: a bot DM (no guild, type DM) is strictly the user and the agent; guild channels, threads and group DMs are groups.
          audienceKind: isDM && isOneToOneDmChannel(message.channel) ? 'direct' : 'group',
          audienceParticipants,
          audienceComplete,
        });
      }
    }
  });

  client.on(Events.MessageUpdate, async (_oldMessage, message) => {
    if (message.partial) {
      try {
        message = await message.fetch();
      } catch {
        return;
      }
    }
    if (message.author?.id !== client.user?.id) return;
    await onBotMessage(message);
  });

  client.on(Events.ClientReady, () => {
    console.log(`[gatekeeper-ingress] Discord ready as ${client.user?.tag}`);
    client.user?.setStatus(discordStatus(currentPresence));
  });

  /** The message was not handled: say why in the channel, in place of the standby or progress message. */
  async function endTurnWith(channelId: string, text: string): Promise<void> {
    const session = standbySessions.get(channelId);
    const turn = activeTurns.get(channelId);
    const indicatorId = turn?.progressMessageId || session?.messageId;
    if (turn) {
      turn.finalized = true;
      turn.finalizeFailed = true;
      if (turn.editTimer) {
        clearTimeout(turn.editTimer);
        turn.editTimer = undefined;
      }
    }
    clearStandbySession(channelId);
    clearActiveTurn(channelId);
    resetIdlePresence();
    try {
      const channel = await client.channels.fetch(channelId);
      if (channel && 'send' in channel && 'messages' in channel) {
        if (indicatorId) await (await channel.messages.fetch(indicatorId)).edit(text);
        else await channel.send(text);
      }
    } catch (err) {
      console.warn('[gatekeeper-ingress] Failed to post the wake refusal:', err);
    }
  }

  return {
    get connected() {
      return client.isReady();
    },
    get presence(): Presence {
      return currentPresence;
    },
    setAgentName(name: string) {
      if (name) agentName = name;
    },
    bindTurnRun(channelId: string, runId: string, woke?: boolean) {
      const turn = activeTurns.get(channelId);
      if (!turn || !runId) return;
      const priorLines = turn.stats.recentLines.join('\n');
      turn.runId = runId;
      if (woke) turn.queuedWake = true;
      // #345: if events arrived while wake/handoff was in flight, keep ONLY events belonging to `runId` and drop other runs.
      if (turn.statsByRunId.size > 0) {
        const mine = turn.statsByRunId.get(runId) ?? emptyRunStats();
        turn.stats = {
          startedAt: turn.stats.startedAt,
          thoughtMs: mine.thoughtMs,
          toolCallsCount: mine.toolCallsCount,
          inputTokens: mine.inputTokens,
          outputTokens: mine.outputTokens,
          recentLines: [...mine.recentLines],
        };
        turn.statsByRunId.clear();
        if (turn.stats.recentLines.join('\n') !== priorLines) {
          scheduleEdit(turn);
        }
      }
    },
    async login(token: string) {
      if (client.isReady()) return;
      await client.login(token);
    },
    async recordActivity(activity: AgentActivity) {
      // #345: background scheduled/cron/smoke runs never update Discord status, typing, or interactive reply footers.
      if (isBackgroundTrigger(activity.trigger)) return;
      // A late event (after the reply, after the lease lapsed) has no turn to belong to; setting a status now would
      // leave it on the bot with nothing to clear it.
      if (activeTurns.size === 0) return;

      // Progress names the route (an identifier, E3), not the tool inside it.
      const isModel = isModelActivity(activity);
      const isMessaging = isMessagingActivity(activity);
      const isInternal = isInternalActivity(activity);
      const isTool = !isModel && !isMessaging && !isInternal && Boolean(activity.route);
      const routeName = isTool ? activity.route : undefined;

      const now = Date.now();
      let matchedAnyTurn = false;
      for (const turn of activeTurns.values()) {
        // #345: once a turn is bound to a runId, ignore activity belonging to any other runId.
        if (turn.runId !== undefined && activity.runId !== undefined && turn.runId !== activity.runId) {
          continue;
        }
        matchedAnyTurn = true;
        if (turn.runId !== undefined && activity.runId === turn.runId) {
          turn.queuedWake = false;
        }
        if (turn.runId === undefined && activity.runId !== undefined) {
          let perRun = turn.statsByRunId.get(activity.runId);
          if (!perRun) {
            perRun = emptyRunStats();
            turn.statsByRunId.set(activity.runId, perRun);
          }
          applyActivityToStats(perRun, activity, isModel, isMessaging, isInternal, isTool);
        }

        turn.lastActivityAt = now;
        if (!standbySessions.has(turn.channelId) && now - turn.lastTypingAt > TYPING_MIN_GAP_MS) pulseTyping(turn);

        applyActivityToStats(turn.stats, activity, isModel, isMessaging, isInternal, isTool);

        if (!isMessaging && !isInternal) {
          scheduleEdit(turn);
        }
      }

      if (!matchedAnyTurn) return;

      let text: string;
      if (activity.kind === 'call.end') {
        text = 'Thinking...';
      } else if (routeName) {
        text = `Tool: ${routeName}...`;
      } else if (isModel) {
        text = 'Thinking...';
      } else {
        text = 'Working...';
      }
      if (text.length > 120) text = text.slice(0, 117) + '...';

      client.user?.setActivity(text, { type: ActivityType.Custom });
    },
    async refuseWake(channelId: string, window: string, kind: 'wake' | 'handoff' = 'wake') {
      await endTurnWith(channelId, wakeRefusedText(agentName, window, kind));
    },
    async refuseTeam(channelId: string, code: TeamRefusedError['code']) {
      await endTurnWith(channelId, teamRefusedText(agentName, code));
    },
    async tellNotStarted(channelId: string) {
      await endTurnWith(channelId, notStartedText(agentName));
    },
    setInterceptor(fn: (msg: Omit<Conversation, 'agentId'>) => Promise<boolean>) {
      interceptor = fn;
    },
    async send(channelId: string, text: string) {
      try {
        const channel = await client.channels.fetch(channelId);
        if (!channel || !('send' in channel)) return false;
        // Nothing in the text pings anyone, whatever it quotes from a request.
        await channel.send({ content: text, allowedMentions: { parse: [] } });
        return true;
      } catch (err) {
        console.warn('[gatekeeper-ingress] Failed to post an approval message:', err);
        return false;
      }
    },
    async refuseUnauthorized(channelId: string) {
      const session = standbySessions.get(channelId);
      const turn = activeTurns.get(channelId);
      const indicatorId = turn?.progressMessageId || session?.messageId;
      const hadIndicator = Boolean(indicatorId);
      if (turn) {
        turn.finalized = true;
        turn.finalizeFailed = true;
        if (turn.editTimer) {
          clearTimeout(turn.editTimer);
          turn.editTimer = undefined;
        }
      }
      clearStandbySession(channelId);
      clearActiveTurn(channelId);
      resetIdlePresence();
      const last = recentUnauthorized.get(channelId);
      if (last && Date.now() - last < 15_000 && !hadIndicator) {
        return;
      }
      recentUnauthorized.set(channelId, Date.now());
      const text = unauthorizedCallerText(agentName);
      try {
        const channel = await client.channels.fetch(channelId);
        if (channel && 'send' in channel && 'messages' in channel) {
          if (indicatorId) await (await channel.messages.fetch(indicatorId)).edit(text);
          else await channel.send(text);
        }
      } catch (err) {
        console.warn('[gatekeeper-ingress] Failed to post the unauthorized refusal:', err);
      }
    },
    async setPresence(status: Presence) {
      currentPresence = status;
      if (!client.isReady()) return;
      client.user?.setStatus(discordStatus(status));
      if (status === 'offline') {
        for (const [channelId, turn] of [...activeTurns.entries()]) {
          // #345: preserve queued interactive wakes across transient offline presence notifications while a prior run tears down.
          if (turn.queuedWake) continue;
          // #676: going idle must still leave a final status; clearing the turn used to leave "⏳ Working…" stuck.
          await finalizeTurn(channelId, false);
        }
        if (activeTurns.size === 0) {
          client.user?.setPresence({ activities: [] });
        }
      }
    },
    onMessage(handler) {
      handlers.push(handler);
    },
    async destroy() {
      for (const channelId of [...standbySessions.keys()]) {
        clearStandbySession(channelId);
      }
      for (const channelId of [...activeTurns.keys()]) {
        await finalizeTurn(channelId, true);
      }
      await client.destroy();
    },
  };
}
