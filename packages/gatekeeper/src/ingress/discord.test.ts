import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Events, ChannelType } from 'discord.js';
import { createDiscordClient } from './discord.js';

function createMockClient() {
  const emitter = new EventEmitter();
  const activities: Array<{ name: string; options?: unknown }> = [];
  let presenceStatus = 'online';

  const mockUser = {
    id: 'bot-id-123',
    tag: 'TestBot#0001',
    setStatus(status: string) {
      presenceStatus = status;
    },
    setActivity(name: string, options?: unknown) {
      activities.push({ name, options });
    },
    setPresence(data: { status?: string; activities?: unknown[] }) {
      if (data.status) presenceStatus = data.status;
      if (data.activities && data.activities.length === 0) {
        activities.length = 0;
      }
    },
  };

  const mockClient = Object.assign(emitter, {
    user: mockUser,
    isReady: () => true,
    channels: {
      fetch: async () => undefined,
    },
    login: async () => 'token',
    destroy: async () => {},
  });

  return { mockClient, activities, getStatus: () => presenceStatus };
}

describe('gatekeeper-ingress discord client', () => {
  it('starts active turn and pulses sendTyping on incoming user message', async () => {
    const { mockClient } = createMockClient();
    const discord = createDiscordClient(mockClient as any);
    await discord.setPresence('available');

    let typingCalls = 0;
    const channel = {
      sendTyping: async () => {
        typingCalls++;
      },
    };

    const userMessage = {
      id: 'm1',
      channelId: 'ch1',
      guildId: null, // DM
      author: { id: 'u1', bot: false },
      channel,
      mentions: { has: () => false },
      content: 'hello',
    };

    // User sends a message
    mockClient.emit(Events.MessageCreate, userMessage);
    assert.equal(typingCalls, 1, 'immediately pulses typing');
    await discord.destroy();
  });

  it('#769: signals audienceKind direct only for a DM channel; guild, thread, group DM and unknown shapes are group', async () => {
    const cases: Array<[string, unknown, string | null, string]> = [
      ['dm', ChannelType.DM, null, 'direct'],
      ['group dm', ChannelType.GroupDM, null, 'group'],
      ['guild text', ChannelType.GuildText, 'g1', 'group'],
      ['public thread', ChannelType.PublicThread, 'g1', 'group'],
      ['unknown type', undefined, null, 'group'],
    ];
    for (const [name, type, guildId, want] of cases) {
      const { mockClient } = createMockClient();
      const discord = createDiscordClient(mockClient as any);
      await discord.setPresence('available');
      const seen: Array<{ audienceKind?: string }> = [];
      discord.onMessage((m) => seen.push(m));
      mockClient.emit(Events.MessageCreate, {
        id: `m-${name}`,
        channelId: '123',
        guildId,
        author: { id: 'u1', bot: false },
        channel: { type, sendTyping: async () => {} },
        mentions: { has: () => true },
        content: 'hi',
      });
      await new Promise((r) => setImmediate(r));
      assert.equal(seen.length, 1, name);
      assert.equal(seen[0].audienceKind, want, name);
      await discord.destroy();
    }
  });

  it('updates bot activity to Tool: <name>... and pulses typing on tool start', async () => {
    const { mockClient, activities } = createMockClient();
    const discord = createDiscordClient(mockClient as any);
    await discord.setPresence('available');

    let typingCalls = 0;
    const channel = {
      sendTyping: async () => {
        typingCalls++;
      },
    };

    mockClient.emit(Events.MessageCreate, {
      id: 'm1',
      channelId: 'ch1',
      guildId: null,
      author: { id: 'u1', bot: false },
      channel,
      mentions: { has: () => false },
      content: 'search something',
    });
    assert.equal(typingCalls, 1);

    // Agent calls tool via gatekeeper
    await discord.recordActivity?.({
      route: 'tavily',
      kind: 'call.start',
    });

    assert.equal(activities.length, 1);
    assert.equal(activities[0].name, 'Tool: tavily...');

    // Tool finishes -> thinking
    await discord.recordActivity?.({
      route: 'tavily',
      kind: 'call.end',
    });
    assert.equal(activities.length, 2);
    assert.equal(activities[1].name, 'Thinking...');

    await discord.destroy();
  });

  it('sets activity to Thinking... for model routes and LLM calls', async () => {
    const { mockClient, activities } = createMockClient();
    const discord = createDiscordClient(mockClient as any);
    await discord.setPresence('available');

    mockClient.emit(Events.MessageCreate, {
      id: 'm1',
      channelId: 'ch1',
      guildId: null,
      author: { id: 'u1', bot: false },
      channel: { sendTyping: async () => {} },
      mentions: { has: () => false },
      content: 'think',
    });

    await discord.recordActivity?.({
      route: 'models',
      model: 'claude-sonnet-4-5',
      kind: 'call.start',
    });

    assert.equal(activities.length, 1);
    assert.equal(activities[0].name, 'Thinking...');

    await discord.destroy();
  });

  it('clears active turn and resets custom activity when bot replies', async () => {
    const { mockClient, activities } = createMockClient();
    const discord = createDiscordClient(mockClient as any);
    await discord.setPresence('available');

    const channel = {
      sendTyping: async () => {},
    };

    mockClient.emit(Events.MessageCreate, {
      id: 'm1',
      channelId: 'ch1',
      guildId: null,
      author: { id: 'u1', bot: false },
      channel,
      mentions: { has: () => false },
      content: 'do work',
    });

    await discord.recordActivity?.({
      route: 'github',
      kind: 'call.start',
    });
    assert.equal(activities.length, 1);
    assert.equal(activities[0].name, 'Tool: github...');

    // Agent bot sends its reply
    mockClient.emit(Events.MessageCreate, {
      id: 'bot-reply-1',
      channelId: 'ch1',
      guildId: null,
      author: { id: 'bot-id-123', bot: true }, // bot's own id
      channel,
      content: 'Here is the answer!',
    });

    // Activities should be cleared
    assert.equal(activities.length, 0);

    await discord.destroy();
  });

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const userMsg = (channel: unknown, id = 'm1', channelId = 'ch1') => ({
    id,
    channelId,
    guildId: null,
    author: { id: 'u1', bot: false },
    channel,
    mentions: { has: () => false },
    content: 'work',
  });

  it('ignores a late activity event when no turn is open, so no status is left behind', async () => {
    const { mockClient, activities } = createMockClient();
    const discord = createDiscordClient(mockClient as any);
    await discord.setPresence('available');

    await discord.recordActivity?.({ route: 'github', kind: 'call.start' });
    assert.equal(activities.length, 0);

    // The same after the agent has replied: a late call.end must not bring "Thinking..." back.
    mockClient.emit(Events.MessageCreate, userMsg({ sendTyping: async () => {} }));
    mockClient.emit(Events.MessageCreate, { id: 'r1', channelId: 'ch1', guildId: null, author: { id: 'bot-id-123', bot: true }, channel: {}, content: 'done' });
    await discord.recordActivity?.({ route: 'github', kind: 'call.end' });
    assert.equal(activities.length, 0);

    await discord.destroy();
  });

  it('goes silent and clears the status when the lease lapses with no activity', async () => {
    const { mockClient, activities } = createMockClient();
    const discord = createDiscordClient(mockClient as any, { turnLeaseMs: 40, typingIntervalMs: 10 });
    await discord.setPresence('available');

    let typingCalls = 0;
    mockClient.emit(Events.MessageCreate, userMsg({ sendTyping: async () => { typingCalls++; } }));
    await discord.recordActivity?.({ route: 'github', kind: 'call.start' });
    assert.equal(activities.length, 1);

    await sleep(150);
    assert.equal(activities.length, 0, 'status cleared');
    const after = typingCalls;
    await sleep(50);
    assert.equal(typingCalls, after, 'typing stopped');

    // The lapsed turn owns nothing, so a straggler sets nothing.
    await discord.recordActivity?.({ route: 'github', kind: 'call.start' });
    assert.equal(activities.length, 0);
    await discord.destroy();
  });

  it('activity keeps the lease alive past its nominal length', async () => {
    const { mockClient, activities } = createMockClient();
    const discord = createDiscordClient(mockClient as any, { turnLeaseMs: 60, typingIntervalMs: 10 });
    await discord.setPresence('available');
    mockClient.emit(Events.MessageCreate, userMsg({ sendTyping: async () => {} }));
    for (let i = 0; i < 5; i++) {
      await sleep(30);
      await discord.recordActivity?.({ route: 'github', kind: i % 2 ? 'call.end' : 'call.start' });
    }
    assert.ok(activities.length >= 5, 'still active after 150 ms with a 60 ms lease');
    await discord.destroy();
  });

  it('a standby (cold wake) turn is not cut off by the lease while the agent starts', async () => {
    const { mockClient, activities } = createMockClient();
    const discord = createDiscordClient(mockClient as any, { turnLeaseMs: 30, typingIntervalMs: 10 });
    // Presence stays offline, so the message starts a standby session.
    const channel = { sendTyping: async () => {}, send: async () => ({ id: 'standby-1' }) };
    mockClient.emit(Events.MessageCreate, userMsg(channel));
    await sleep(100);

    // The turn is still open after the lease length, so activity once the agent is up is shown.
    await discord.recordActivity?.({ route: 'github', kind: 'call.start' });
    assert.equal(activities.at(-1)?.name, 'Tool: github...');
    await discord.destroy();
  });

  it('a call.start for a model route shows Thinking... and never the route name', async () => {
    const { mockClient, activities } = createMockClient();
    const discord = createDiscordClient(mockClient as any);
    await discord.setPresence('available');
    mockClient.emit(Events.MessageCreate, userMsg({ sendTyping: async () => {} }));
    await discord.recordActivity?.({ route: 'model:anthropic', kind: 'call.start' });
    assert.equal(activities.at(-1)?.name, 'Thinking...');
    await discord.destroy();
  });

  it('posts in-channel progress message and updates it to summary on reply', async () => {
    const { mockClient } = createMockClient();
    const discord = createDiscordClient(mockClient as any);
    await discord.setPresence('available');

    let sentMessage: any = null;
    const edits: string[] = [];
    const channel = {
      sendTyping: async () => {},
      send: async (options: any) => {
        sentMessage = {
          id: 'progress-msg-1',
          content: typeof options === 'string' ? options : options.content,
          edit: async (c: string) => {
            edits.push(c);
            sentMessage.content = c;
          },
        };
        return sentMessage;
      },
    };

    mockClient.emit(Events.MessageCreate, userMsg(channel));
    assert.ok(sentMessage, 'posted progress message');
    assert.equal(sentMessage.content, '⏳ Working…');

    // Agent executes tool and model call
    await discord.recordActivity?.({ route: 'google-calendar', kind: 'call.start' });
    await discord.recordActivity?.({ route: 'google-calendar', kind: 'call.end', durationMs: 1200, outcome: 'ok' });
    await discord.recordActivity?.({ route: 'models', model: 'claude-sonnet-4-6', kind: 'call.start' });
    await discord.recordActivity?.({
      route: 'models',
      model: 'claude-sonnet-4-6',
      kind: 'call.end',
      durationMs: 3200,
      outcome: 'ok',
      inputTokens: 1200,
      outputTokens: 180,
    });

    // Wait for throttled edit
    await sleep(1100);
    assert.ok(sentMessage.content.includes('🔧 google-calendar ✓ 1.2s'), sentMessage.content);
    assert.ok(sentMessage.content.includes('🧠 claude-sonnet-4-6 ✓ 3.2s'), sentMessage.content);

    // Bot replies
    mockClient.emit(Events.MessageCreate, {
      id: 'bot-reply-1',
      channelId: 'ch1',
      guildId: null,
      author: { id: 'bot-id-123', bot: true },
      channel,
      content: 'Here is your calendar.',
    });

    assert.equal(
      sentMessage.content,
      '✓ Thought for 3.2s, called 1 tool, spent 1,200 input tokens and 180 output tokens',
    );
    await discord.destroy();
  });

  it('does not treat discord messaging egress or internal routes as tool calls', async () => {
    const { mockClient } = createMockClient();
    const discord = createDiscordClient(mockClient as any);
    await discord.setPresence('available');

    let sentMessage: any = null;
    const channel = {
      sendTyping: async () => {},
      send: async (options: any) => {
        sentMessage = {
          id: 'progress-msg-1',
          content: typeof options === 'string' ? options : options.content,
          edit: async (c: string) => {
            sentMessage.content = c;
          },
        };
        return sentMessage;
      },
    };

    mockClient.emit(Events.MessageCreate, userMsg(channel));

    // Agent executes model call, then posts to discord route
    await discord.recordActivity?.({ route: 'models', model: 'haiku', kind: 'call.end', durationMs: 500, inputTokens: 100, outputTokens: 20 });
    await discord.recordActivity?.({ route: 'discord', kind: 'call.start' });
    await discord.recordActivity?.({ route: 'discord', kind: 'call.end', durationMs: 200, outcome: 'ok' });
    await discord.recordActivity?.({ route: 'control-plane', kind: 'call.start' });
    await discord.recordActivity?.({ route: 'control-plane', kind: 'call.end', durationMs: 50 });

    // Bot replies
    mockClient.emit(Events.MessageCreate, {
      id: 'bot-reply-1',
      channelId: 'ch1',
      guildId: null,
      author: { id: 'bot-id-123', bot: true },
      channel,
      content: 'Hello!',
    });

    // Tool calls count must remain 0
    assert.equal(
      sentMessage.content,
      '✓ Thought for 0.5s, called 0 tools, spent 100 input tokens and 20 output tokens',
    );
    await discord.destroy();
  });

  it('standby session transitions to summary when agent replies', async () => {
    const { mockClient } = createMockClient();
    const discord = createDiscordClient(mockClient as any);
    // Offline presence triggers standby session
    let standbyMessage: any = null;
    const channel = {
      sendTyping: async () => {},
      send: async (options: any) => {
        standbyMessage = {
          id: 'standby-msg-1',
          content: typeof options === 'string' ? options : options.content,
          edit: async (c: string) => {
            standbyMessage.content = c;
          },
          delete: async () => {},
        };
        return standbyMessage;
      },
    };

    mockClient.emit(Events.MessageCreate, userMsg(channel));
    await sleep(20);
    assert.ok(standbyMessage.content.includes('Standby while I get'));

    // Agent wakes and makes a call
    await discord.recordActivity?.({
      route: 'models',
      model: 'haiku',
      kind: 'call.end',
      durationMs: 800,
      outcome: 'ok',
      inputTokens: 400,
      outputTokens: 50,
    });

    // Bot replies
    mockClient.emit(Events.MessageCreate, {
      id: 'bot-reply-1',
      channelId: 'ch1',
      guildId: null,
      author: { id: 'bot-id-123', bot: true },
      channel,
      content: 'Hello!',
    });

    assert.equal(
      standbyMessage.content,
      '✓ Thought for 0.8s, called 0 tools, spent 400 input tokens and 50 output tokens',
    );
    await discord.destroy();
  });

  it('turn lease expiration updates progress message with warning', async () => {
    const { mockClient } = createMockClient();
    const discord = createDiscordClient(mockClient as any, { turnLeaseMs: 40, typingIntervalMs: 10 });
    await discord.setPresence('available');

    let sentMessage: any = null;
    const channel = {
      sendTyping: async () => {},
      send: async (options: any) => {
        sentMessage = {
          id: 'progress-msg-1',
          content: typeof options === 'string' ? options : options.content,
          edit: async (c: string) => {
            sentMessage.content = c;
          },
        };
        return sentMessage;
      },
    };

    mockClient.emit(Events.MessageCreate, userMsg(channel));
    await discord.recordActivity?.({ route: 'tavily', kind: 'call.end', durationMs: 500 });

    await sleep(150);
    assert.ok(sentMessage.content.startsWith('⚠️'), sentMessage.content);
    assert.ok(sentMessage.content.toLowerCase().includes('called 1 tool'), sentMessage.content);
    await discord.destroy();
  });

  describe('CF4 approval answers on the real client', () => {
    it('hands every message to the interceptor first, with whether it is a direct message, and an answered message gets no standby, no typing and no hand-off', async () => {
      const { mockClient } = createMockClient();
      const discord = createDiscordClient(mockClient as any);
      const seen: Array<{ content: string; direct?: boolean }> = [];
      const handled: string[] = [];
      discord.onMessage((m) => handled.push(m.content));
      discord.setInterceptor?.(async (m) => {
        seen.push({ content: m.content, direct: m.direct });
        return m.content === 'approve ABCDEF';
      });
      let typing = 0;
      let sent = 0;
      const channel = { sendTyping: async () => void typing++, send: async () => (sent++, { id: 's' }), messages: { fetch: async () => undefined } };
      const msg = (id: string, content: string, guildId: string | null) => ({ id, channelId: 'ch', guildId, author: { id: 'u1', bot: false }, channel, mentions: { has: () => true }, content });
      mockClient.emit(Events.MessageCreate, msg('a', 'approve ABCDEF', null));
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(handled, [], 'the agent never sees it');
      assert.equal(typing, 0);
      assert.equal(sent, 0, 'no standby message either');
      mockClient.emit(Events.MessageCreate, msg('b', 'hello', 'guild-1'));
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(handled, ['hello']);
      assert.deepEqual(seen, [{ content: 'approve ABCDEF', direct: true }, { content: 'hello', direct: false }]);
      await discord.destroy();
    });

    it('posts a question without letting anything in it ping anyone', async () => {
      const { mockClient } = createMockClient();
      const posts: unknown[] = [];
      (mockClient as any).channels.fetch = async () => ({ send: async (o: unknown) => void posts.push(o) });
      const discord = createDiscordClient(mockClient as any);
      assert.equal(await discord.send?.('ch', 'hello @everyone'), true);
      assert.deepEqual(posts, [{ content: 'hello @everyone', allowedMentions: { parse: [] } }]);
      (mockClient as any).channels.fetch = async () => undefined;
      assert.equal(await discord.send?.('ch', 'x'), false);
      await discord.destroy();
    });
  });

  describe('per-run activity attribution (#345)', () => {
    it('ignores schedule/cron/smoke activity and isolates turn footer stats strictly to the bound runId', async () => {
      const { mockClient } = createMockClient();
      const discord = createDiscordClient(mockClient as any);
      await discord.setPresence('available');

      let sentMessage: any = null;
      const channel = {
        sendTyping: async () => {},
        send: async (options: any) => {
          sentMessage = {
            id: 'progress-msg-iso',
            content: typeof options === 'string' ? options : options.content,
            edit: async (c: string) => {
              sentMessage.content = c;
            },
          };
          return sentMessage;
        },
      };

      // User starts an interactive turn in ch1 while a background scheduled run (run-sched) is finishing
      mockClient.emit(Events.MessageCreate, userMsg(channel));

      // 1) Scheduled run emits tool & token events (both with trigger='schedule' and before bindTurnRun resolves)
      await discord.recordActivity?.({ runId: 'run-sched', trigger: 'schedule', route: 'google-gmail', kind: 'call.start' });
      await discord.recordActivity?.({ runId: 'run-sched', trigger: 'schedule', route: 'google-gmail', kind: 'call.end', durationMs: 900 });
      await discord.recordActivity?.({
        runId: 'run-sched',
        trigger: 'schedule',
        route: 'models',
        model: 'claude-sonnet-4-6',
        kind: 'call.end',
        durationMs: 4000,
        inputTokens: 59000,
        outputTokens: 600,
      });

      // Even an untagged-trigger event from another runId arriving before bindTurnRun is discarded once bound
      await discord.recordActivity?.({ runId: 'run-other', route: 'tavily', kind: 'call.end', durationMs: 700 });
      await discord.recordActivity?.({ runId: 'run-other', route: 'models', kind: 'call.end', durationMs: 1000, inputTokens: 9999, outputTokens: 999 });

      // Wake/handoff binds ch1's turn to 'run-interactive' (queued behind run-sched)
      discord.bindTurnRun?.('ch1', 'run-interactive', true);

      // F1 defense-in-depth: a transient 'offline' presence notification while 'run-interactive' is queuedWake must NOT wipe activeTurns
      await discord.setPresence('offline');
      await discord.setPresence('starting');
      await discord.setPresence('available');

      // Straggler event from 'run-other' after binding is also ignored
      await discord.recordActivity?.({ runId: 'run-other', route: 'github', kind: 'call.end', durationMs: 300 });

      // Actual interactive run executes 1 tool and 1 LLM call
      await discord.recordActivity?.({ runId: 'run-interactive', trigger: 'conversation', route: 'google-calendar', kind: 'call.end', durationMs: 600, outcome: 'ok' });
      await discord.recordActivity?.({
        runId: 'run-interactive',
        trigger: 'conversation',
        route: 'models',
        model: 'claude-sonnet-4-6',
        kind: 'call.end',
        durationMs: 1500,
        outcome: 'ok',
        inputTokens: 2100,
        outputTokens: 140,
      });

      // Bot replies
      mockClient.emit(Events.MessageCreate, {
        id: 'bot-reply-iso',
        channelId: 'ch1',
        guildId: null,
        author: { id: 'bot-id-123', bot: true },
        channel,
        content: 'Good morning! Your calendar is clear.',
      });

      assert.equal(
        sentMessage.content,
        '✓ Thought for 1.5s, called 1 tool, spent 2,100 input tokens and 140 output tokens',
      );
      await discord.destroy();
    });
  });

  describe('progress message finalization (#676)', () => {
    function progressChannel(id = 'progress-msg-1') {
      const sent: { id: string; content: string; edit: (c: string) => Promise<void> }[] = [];
      const edits: string[] = [];
      const channel = {
        sendTyping: async () => {},
        send: async (options: any) => {
          const msg = {
            id: `${id}-${sent.length + 1}`,
            content: typeof options === 'string' ? options : options.content,
            edit: async (c: string) => {
              edits.push(c);
              msg.content = c;
            },
          };
          sent.push(msg);
          return msg;
        },
      };
      return { channel, sent, edits };
    }

    const botMsg = (channel: unknown, content: string, id = 'bot-reply-1') => ({
      id,
      channelId: 'ch1',
      guildId: null,
      author: { id: 'bot-id-123', bot: true },
      channel,
      content,
    });

    it('replaces Working… with the token summary when the agent goes idle without a reply', async () => {
      const { mockClient } = createMockClient();
      const discord = createDiscordClient(mockClient as any);
      await discord.setPresence('available');
      const { channel, sent } = progressChannel();
      mockClient.emit(Events.MessageCreate, userMsg(channel));
      await sleep(20);
      await discord.recordActivity?.({
        route: 'models',
        model: 'haiku',
        kind: 'call.end',
        durationMs: 9400,
        outcome: 'ok',
        inputTokens: 22998,
        outputTokens: 1101,
      });
      await discord.setPresence('offline');
      assert.equal(
        sent[0].content,
        '✓ Thought for 9.4s, called 0 tools, spent 22,998 input tokens and 1,101 output tokens',
      );
      await discord.destroy();
    });

    it('finalizes on an empty-content bot reply', async () => {
      const { mockClient } = createMockClient();
      const discord = createDiscordClient(mockClient as any);
      await discord.setPresence('available');
      const { channel, sent } = progressChannel();
      mockClient.emit(Events.MessageCreate, userMsg(channel));
      await sleep(20);
      await discord.recordActivity?.({
        route: 'models',
        model: 'haiku',
        kind: 'call.end',
        durationMs: 500,
        inputTokens: 100,
        outputTokens: 20,
      });
      mockClient.emit(Events.MessageCreate, botMsg(channel, ''));
      await sleep(20);
      assert.equal(
        sent[0].content,
        '✓ Thought for 0.5s, called 0 tools, spent 100 input tokens and 20 output tokens',
      );
      await discord.destroy();
    });

    it('finalizes when the agent edits an existing message instead of posting a new one', async () => {
      const { mockClient } = createMockClient();
      const discord = createDiscordClient(mockClient as any);
      await discord.setPresence('available');
      const { channel, sent } = progressChannel();
      mockClient.emit(Events.MessageCreate, userMsg(channel));
      await sleep(20);
      await discord.recordActivity?.({
        route: 'models',
        model: 'haiku',
        kind: 'call.end',
        durationMs: 800,
        inputTokens: 400,
        outputTokens: 50,
      });
      const edited = botMsg(channel, 'updated answer', 'bot-edit-1');
      mockClient.emit(Events.MessageUpdate, { ...edited, content: 'old' }, edited);
      await sleep(20);
      assert.equal(
        sent[0].content,
        '✓ Thought for 0.8s, called 0 tools, spent 400 input tokens and 50 output tokens',
      );
      await discord.destroy();
    });

    it('finalizes the previous Working… message when a follow-up turn starts', async () => {
      const { mockClient } = createMockClient();
      const discord = createDiscordClient(mockClient as any);
      await discord.setPresence('available');
      const { channel, sent } = progressChannel();
      mockClient.emit(Events.MessageCreate, userMsg(channel, 'm1'));
      await sleep(20);
      await discord.recordActivity?.({
        route: 'models',
        model: 'haiku',
        kind: 'call.end',
        durationMs: 500,
        inputTokens: 100,
        outputTokens: 20,
      });
      mockClient.emit(Events.MessageCreate, userMsg(channel, 'm2'));
      await sleep(20);
      assert.equal(sent.length, 2, 'a new progress message is posted for the follow-up');
      assert.equal(
        sent[0].content,
        '✓ Thought for 0.5s, called 0 tools, spent 100 input tokens and 20 output tokens',
      );
      assert.equal(sent[1].content, '⏳ Working…');
      await discord.destroy();
    });

    it('does not let a late Working… edit overwrite the final summary', async () => {
      const { mockClient } = createMockClient();
      const discord = createDiscordClient(mockClient as any);
      await discord.setPresence('available');

      let releaseEdit: () => void = () => {};
      let startEdit: () => void = () => {};
      const started = new Promise<void>((r) => {
        startEdit = r;
      });
      const released = new Promise<void>((r) => {
        releaseEdit = r;
      });
      let sentMessage: any = null;
      const edits: string[] = [];
      const channel = {
        sendTyping: async () => {},
        send: async (options: any) => {
          sentMessage = {
            id: 'progress-msg-race',
            content: typeof options === 'string' ? options : options.content,
            edit: async (c: string) => {
              if (c.includes('⏳')) {
                startEdit();
                await released;
              }
              edits.push(c);
              sentMessage.content = c;
            },
          };
          return sentMessage;
        },
      };

      mockClient.emit(Events.MessageCreate, userMsg(channel));
      await sleep(20);
      await discord.recordActivity?.({ route: 'tavily', kind: 'call.start' });
      await started;
      mockClient.emit(Events.MessageCreate, botMsg(channel, 'Here is the answer!'));
      await sleep(20);
      assert.match(sentMessage.content, /^✓ /);
      releaseEdit();
      await sleep(20);
      assert.match(sentMessage.content, /^✓ /);
      assert.equal(edits.at(-1)?.startsWith('✓'), true, `last edit must be the summary, got ${edits.at(-1)}`);
      await discord.destroy();
    });

    it('retries a failed progress-message edit and then lands the summary', async () => {
      const { mockClient } = createMockClient();
      const discord = createDiscordClient(mockClient as any);
      await discord.setPresence('available');
      let attempts = 0;
      let sentMessage: any = null;
      const channel = {
        sendTyping: async () => {},
        send: async (options: any) => {
          sentMessage = {
            id: 'progress-msg-retry',
            content: typeof options === 'string' ? options : options.content,
            edit: async (c: string) => {
              attempts++;
              if (attempts < 3) throw new Error('rate limited');
              sentMessage.content = c;
            },
          };
          return sentMessage;
        },
      };
      mockClient.emit(Events.MessageCreate, userMsg(channel));
      await sleep(20);
      await discord.recordActivity?.({
        route: 'models',
        model: 'haiku',
        kind: 'call.end',
        durationMs: 500,
        inputTokens: 10,
        outputTokens: 5,
      });
      mockClient.emit(Events.MessageCreate, botMsg(channel, 'done'));
      await sleep(800);
      assert.equal(attempts, 3);
      assert.equal(
        sentMessage.content,
        '✓ Thought for 0.5s, called 0 tools, spent 10 input tokens and 5 output tokens',
      );
      await discord.destroy();
    });

    it('does not treat the Working… post itself as the agent reply', async () => {
      const { mockClient } = createMockClient();
      const discord = createDiscordClient(mockClient as any);
      await discord.setPresence('available');
      let sentMessage: any = null;
      const channel = {
        sendTyping: async () => {},
        send: async (options: any) => {
          const content = typeof options === 'string' ? options : options.content;
          sentMessage = {
            id: 'progress-msg-self',
            content,
            edit: async (c: string) => {
              sentMessage.content = c;
            },
          };
          mockClient.emit(Events.MessageCreate, {
            id: 'progress-msg-self',
            channelId: 'ch1',
            guildId: null,
            author: { id: 'bot-id-123', bot: true },
            channel,
            content,
          });
          return sentMessage;
        },
      };
      mockClient.emit(Events.MessageCreate, userMsg(channel));
      await sleep(20);
      assert.equal(sentMessage.content, '⏳ Working…');
      await discord.recordActivity?.({
        route: 'models',
        model: 'haiku',
        kind: 'call.end',
        durationMs: 500,
        inputTokens: 100,
        outputTokens: 20,
      });
      mockClient.emit(Events.MessageCreate, botMsg(channel, 'Hello!'));
      await sleep(20);
      assert.equal(
        sentMessage.content,
        '✓ Thought for 0.5s, called 0 tools, spent 100 input tokens and 20 output tokens',
      );
      await discord.destroy();
    });

    it('#786 AC3/AC6: resolves DM, group DM, and small guild readable members fresh per turn and marks large/unresolvable incomplete', async () => {
      const { mockClient } = createMockClient();
      const discord = createDiscordClient(mockClient as any, { progressMessage: false });
      await discord.setPresence('available');
      const seen: Array<{ audienceParticipants?: string[]; audienceComplete?: boolean; audienceKind?: string }> = [];
      discord.onMessage((m) => seen.push(m));

      // 1. 1:1 DM -> recipient + author excluding bot, complete=true.
      mockClient.emit(Events.MessageCreate, {
        id: 'dm-1',
        channelId: 'ch-dm',
        guildId: null,
        author: { id: '1001', bot: false },
        channel: { type: ChannelType.DM, recipient: { id: '1001' }, sendTyping: async () => {} },
        mentions: { has: () => true },
        content: 'hi',
      });
      await sleep(20);
      assert.deepEqual(seen.at(-1), {
        channelId: 'ch-dm',
        messageId: 'dm-1',
        content: 'hi',
        authorId: '1001',
        direct: true,
        audienceKind: 'direct',
        audienceParticipants: ['1001'],
        audienceComplete: true,
      });

      // 2. Small guild channel: fresh members.fetch() + ViewChannel permission filter; turn 2 includes newly joined member.
      const guildMembers = [
        { id: 'bot-id-123', user: { id: 'bot-id-123', bot: true } },
        { id: '1001', user: { id: '1001', bot: false } },
        { id: '1002', user: { id: '1002', bot: false } },
        { id: '1003', user: { id: '1003', bot: false } }, // cannot view channel
      ];
      let cacheMap = new Map(guildMembers.map((m) => [m.id, m]));
      const guildChannel = {
        type: ChannelType.GuildText,
        guild: {
          get memberCount() {
            return cacheMap.size;
          },
          members: {
            get cache() {
              return cacheMap;
            },
            fetch: async () => cacheMap,
          },
        },
        permissionsFor: (member: { id: string }) => ({
          has: () => member.id !== '1003',
        }),
        sendTyping: async () => {},
      };
      mockClient.emit(Events.MessageCreate, {
        id: 'g-1',
        channelId: 'ch-guild',
        guildId: 'g1',
        author: { id: '1001', bot: false },
        channel: guildChannel,
        mentions: { has: () => true },
        content: 'room 1',
      });
      await sleep(20);
      assert.equal(seen.at(-1)?.audienceComplete, true);
      assert.deepEqual([...(seen.at(-1)?.audienceParticipants ?? [])].sort(), ['1001', '1002']);

      // Member 1004 joins with ViewChannel between turns -> included on next turn.
      const m4 = { id: '1004', user: { id: '1004', bot: false } };
      cacheMap = new Map([...cacheMap.entries(), ['1004', m4]]);
      mockClient.emit(Events.MessageCreate, {
        id: 'g-2',
        channelId: 'ch-guild',
        guildId: 'g1',
        author: { id: '1001', bot: false },
        channel: guildChannel,
        mentions: { has: () => true },
        content: 'room 2',
      });
      await sleep(20);
      assert.equal(seen.at(-1)?.audienceComplete, true);
      assert.deepEqual([...(seen.at(-1)?.audienceParticipants ?? [])].sort(), ['1001', '1002', '1004']);

      // 1b. Group DM -> recipient list + author excluding bot, complete=true.
      mockClient.emit(Events.MessageCreate, {
        id: 'dm-group-1',
        channelId: 'ch-gdm',
        guildId: null,
        author: { id: '1001', bot: false },
        channel: {
          type: ChannelType.GroupDM,
          recipients: new Map([
            ['1002', { id: '1002', bot: false }],
            ['bot-id-123', { id: 'bot-id-123', bot: true }],
          ]),
          sendTyping: async () => {},
        },
        mentions: { has: () => true },
        content: 'group dm',
      });
      await sleep(20);
      assert.equal(seen.at(-1)?.audienceKind, 'group');
      assert.equal(seen.at(-1)?.audienceComplete, true);
      assert.deepEqual([...(seen.at(-1)?.audienceParticipants ?? [])].sort(), ['1001', '1002']);

      // 3. Large guild (> 250 members) -> audienceComplete=false.
      mockClient.emit(Events.MessageCreate, {
        id: 'g-large',
        channelId: 'ch-large',
        guildId: 'g-big',
        author: { id: '1001', bot: false },
        channel: {
          type: ChannelType.GuildText,
          guild: { memberCount: 500, members: { cache: cacheMap } },
          permissionsFor: () => ({ has: () => true }),
          sendTyping: async () => {},
        },
        mentions: { has: () => true },
        content: 'large room',
      });
      await sleep(20);
      assert.equal(seen.at(-1)?.audienceComplete, false);
      assert.deepEqual(seen.at(-1)?.audienceParticipants, ['1001']);

      // 4. Guild fetch error -> fails closed with audienceComplete=false.
      mockClient.emit(Events.MessageCreate, {
        id: 'g-err',
        channelId: 'ch-err',
        guildId: 'g-err',
        author: { id: '1001', bot: false },
        channel: {
          type: ChannelType.GuildText,
          guild: {
            memberCount: 5,
            members: {
              cache: cacheMap,
              fetch: async () => {
                throw new Error('transient API timeout');
              },
            },
          },
          permissionsFor: () => ({ has: () => true }),
          sendTyping: async () => {},
        },
        mentions: { has: () => true },
        content: 'fetch failed',
      });
      await sleep(20);
      assert.equal(seen.at(-1)?.audienceComplete, false);
      assert.deepEqual(seen.at(-1)?.audienceParticipants, ['1001']);
      await discord.destroy();
    });
  });
});
