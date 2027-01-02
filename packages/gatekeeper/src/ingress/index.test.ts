import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { createGatekeeperIngress, fakeDiscordClient } from './index.js';
import { NotStartedError, WakeRefusedError, UnauthorizedCallerError, createWakePath } from './wake.js';
import { discordRequester } from './discord.js';

describe('gatekeeper-ingress', () => {
  it('stays idle when no Discord token is bound', async () => {
    const gw = fakeDiscordClient();
    const woken: string[] = [];
    const door = createGatekeeperIngress({
      discord: gw,
      providers: [envProvider({})],
      wake: async (id) => {
        woken.push(id);
      },
      handoff: async () => {},
    });
    await door.reconcile([{ agentId: 'echo-agent', secretRef: 'DISCORD_BOT_TOKEN' }]);
    assert.equal(door.status().discord, 'idle');
    assert.equal(gw.connected, false);
    assert.equal(woken.length, 0);
  });

  const msg = (messageId: string, content: string) => ({ agentId: 'echo-agent', channelId: 'c1', messageId, content, authorId: 'u1' });

  async function connected(wake: (id: string) => Promise<void> = async () => {}) {
    const gw = fakeDiscordClient();
    const woken: string[] = [];
    const handed: string[] = [];
    const door = createGatekeeperIngress({
      discord: gw,
      providers: [envProvider({ DISCORD_BOT_TOKEN: 'bot-token' })],
      wake: async (id) => {
        woken.push(id);
        await wake(id);
      },
      handoff: async (m) => {
        handed.push(m.content);
      },
    });
    await door.reconcile([{ agentId: 'echo-agent', secretRef: 'DISCORD_BOT_TOKEN' }]);
    return { gw, door, woken, handed };
  }

  it('P1: a message to a sleeping agent wakes it and shows starting, not available', async () => {
    const { gw, door, woken, handed } = await connected();
    assert.equal(door.status().discord, 'connected');
    assert.equal(gw.presence, 'offline');

    await door.receive(msg('m1', 'hello'));
    assert.deepEqual(woken, ['echo-agent']);
    assert.deepEqual(handed, []);
    assert.equal(gw.presence, 'starting', 'a wake request is not readiness');
    assert.equal(gw.connected, true);
  });

  it('P1: messages while the agent is starting go to its run, without a second wake', async () => {
    const { gw, door, woken, handed } = await connected();
    await door.receive(msg('m1', 'hello'));
    await door.receive(msg('m2', 'are you there?'));
    assert.deepEqual(woken, ['echo-agent'], 'must NOT wake again while starting');
    assert.deepEqual(handed, ['are you there?']);
    assert.equal(gw.presence, 'starting');
  });

  it('P1: only the control plane readiness signal makes the agent available; idle takes it offline', async () => {
    const { gw, door, woken, handed } = await connected();
    await door.receive(msg('m1', 'hello'));
    await door.onAgentWorking('echo-agent');
    assert.equal(gw.presence, 'available');

    // Reconcile runs in background while agent is warm and working
    await door.reconcile([{ agentId: 'echo-agent', secretRef: 'DISCORD_BOT_TOKEN' }]);
    assert.equal(gw.presence, 'available', 'reconcile must NOT clobber available presence back to offline');

    await door.receive(msg('m2', 'how are you?'));
    assert.deepEqual(woken, ['echo-agent'], 'must NOT wake again while available');
    assert.deepEqual(handed, ['how are you?']);

    await door.onAgentIdle('echo-agent');
    assert.equal(gw.presence, 'offline');
    assert.equal(gw.connected, true);
  });

  it('P1: a wake from elsewhere shows starting, and a late starting notice never hides a ready agent', async () => {
    const { gw, door, woken, handed } = await connected();
    await door.onAgentStarting('echo-agent');
    assert.equal(gw.presence, 'starting', 'a dashboard or cron wake also shows starting');
    await door.receive(msg('m1', 'hello'));
    assert.deepEqual(woken, [], 'the starting run takes the message; no second run is queued');
    assert.deepEqual(handed, ['hello']);

    await door.onAgentWorking('echo-agent');
    await door.onAgentStarting('echo-agent');
    assert.equal(gw.presence, 'available');
  });

  it('P1: a refused wake returns presence to offline so the next message wakes again', async () => {
    let refuse = true;
    const { gw, door, woken } = await connected(async () => {
      if (refuse) throw new Error('factory answered 412');
    });
    await door.receive(msg('m1', 'hello'));
    assert.equal(gw.presence, 'offline');
    refuse = false;
    await door.receive(msg('m2', 'hello again'));
    assert.deepEqual(woken, ['echo-agent', 'echo-agent']);
    assert.equal(gw.presence, 'starting');
  });

  it('a wake refused over budget tells the channel once and shows offline; other failures do not', async () => {
    let failure: Error = new WakeRefusedError('perDay');
    const { gw, door } = await connected(async () => {
      throw failure;
    });
    await door.receive(msg('m1', 'hello'));
    assert.deepEqual(gw.refusals, [{ channelId: 'c1', window: 'perDay', kind: 'wake' }]);
    assert.equal(gw.presence, 'offline');

    failure = new Error('factory answered 412');
    await door.receive(msg('m2', 'hello again'));
    assert.equal(gw.refusals.length, 1, 'a generic failure keeps the existing path');
    assert.equal(gw.presence, 'offline');
  });

  it('a message into a live run that is refused over budget is answered by the Gatekeeper, and presence is unchanged', async () => {
    const gw = fakeDiscordClient();
    const door = createGatekeeperIngress({
      discord: gw,
      providers: [envProvider({ DISCORD_BOT_TOKEN: 'bot-token' })],
      wake: async () => {},
      handoff: async () => {
        throw new WakeRefusedError('perDay', 'handoff');
      },
    });
    await door.reconcile([{ agentId: 'echo-agent', secretRef: 'DISCORD_BOT_TOKEN', initialPresence: 'available' }]);
    await door.receive(msg('m1', 'how many steps did I get?'));
    assert.deepEqual(gw.refusals, [{ channelId: 'c1', window: 'perDay', kind: 'handoff' }]);
    assert.equal(gw.presence, 'available');
  });

  it('a failed handoff that is not a budget refusal says nothing in the channel', async () => {
    const gw = fakeDiscordClient();
    const door = createGatekeeperIngress({
      discord: gw,
      providers: [envProvider({ DISCORD_BOT_TOKEN: 'bot-token' })],
      wake: async () => {},
      handoff: async () => {
        throw new Error('network down');
      },
    });
    await door.reconcile([{ agentId: 'echo-agent', secretRef: 'DISCORD_BOT_TOKEN', initialPresence: 'available' }]);
    await door.receive(msg('m2', 'hello'));
    assert.deepEqual(gw.refusals, []);
  });

  it('RT6 a wake that could not start the agent tells the channel and resets presence to offline', async () => {
    const { gw, door } = await connected(async () => {
      throw new NotStartedError();
    });
    await door.receive(msg('m1', 'hello'));
    assert.deepEqual(gw.notStarted, ['c1']);
    assert.equal(gw.presence, 'offline');
  });

  it('RT6 a hand-off that could not start the agent tells the channel', async () => {
    const gw = fakeDiscordClient();
    const door = createGatekeeperIngress({
      discord: gw,
      providers: [envProvider({ DISCORD_BOT_TOKEN: 'bot-token' })],
      wake: async () => {},
      handoff: async () => {
        throw new NotStartedError();
      },
    });
    await door.reconcile([{ agentId: 'echo-agent', secretRef: 'DISCORD_BOT_TOKEN', initialPresence: 'available' }]);
    await door.receive(msg('m1', 'hello'));
    assert.deepEqual(gw.notStarted, ['c1']);
  });

  it('a wake refused for unauthorized caller tells the channel and resets presence to offline', async () => {
    const { gw, door } = await connected(async () => {
      throw new UnauthorizedCallerError('Identity link not found');
    });
    await door.receive(msg('m1', 'hello'));
    assert.deepEqual(gw.unauthorizedRefusals, ['c1']);
    assert.equal(gw.presence, 'offline');
  });

  it('a message into a live run refused for unauthorized caller tells the channel and leaves presence available', async () => {
    const gw = fakeDiscordClient();
    const door = createGatekeeperIngress({
      discord: gw,
      providers: [envProvider({ DISCORD_BOT_TOKEN: 'bot-token' })],
      wake: async () => {},
      handoff: async () => {
        throw new UnauthorizedCallerError('Identity link not found');
      },
    });
    await door.reconcile([{ agentId: 'echo-agent', secretRef: 'DISCORD_BOT_TOKEN', initialPresence: 'available' }]);
    await door.receive(msg('m1', 'who are you?'));
    assert.deepEqual(gw.unauthorizedRefusals, ['c1']);
    assert.equal(gw.presence, 'available');
  });

  it('binds turn runId on both cold wake and warm/queued handoff (#345)', async () => {
    const gw = fakeDiscordClient();
    const door = createGatekeeperIngress({
      discord: gw,
      providers: [envProvider({ DISCORD_BOT_TOKEN: 'bot-token' })],
      wake: async () => ({ runId: 'run-wake-1', woke: true }),
      handoff: async () => ({ runId: 'run-handoff-2', woke: true }),
    });
    await door.reconcile([{ agentId: 'echo-agent', secretRef: 'DISCORD_BOT_TOKEN' }]);
    await door.receive(msg('m1', 'cold start'));
    await door.onAgentWorking('echo-agent');
    await door.receive(msg('m2', 'queued behind schedule'));
    assert.deepEqual(gw.boundRuns, [
      { channelId: 'c1', runId: 'run-wake-1', woke: true },
      { channelId: 'c1', runId: 'run-handoff-2', woke: true },
    ]);
  });

  describe('Discord as the first adapter on the shared wake path', () => {
    function viaWakePath(answers: Array<{ status: number; body: unknown }>) {
      const calls: Array<{ url: string; body: any }> = [];
      const fakeFetch = (async (url: string, init: { body?: string }) => {
        calls.push({ url, body: init.body ? JSON.parse(init.body) : undefined });
        const a = answers[Math.min(calls.length - 1, answers.length - 1)];
        const text = JSON.stringify(a.body);
        return { ok: a.status < 300, status: a.status, text: async () => text, json: async () => a.body };
      }) as unknown as typeof fetch;
      const path = createWakePath({ factoryUrl: 'http://factory', fetch: fakeFetch });
      const gw = fakeDiscordClient();
      const door = createGatekeeperIngress({
        discord: gw,
        providers: [envProvider({ DISCORD_BOT_TOKEN: 'bot-token' })],
        wake: (agentId, m) => path.wake(agentId, m, discordRequester(m)),
        handoff: (m) => path.handoff(m.agentId, m, discordRequester(m)),
      });
      return { gw, door, calls };
    }

    it('a Discord message to a sleeping agent wakes it as the Discord author', async () => {
      const { gw, door, calls } = viaWakePath([{ status: 200, body: { runId: 'r1' } }]);
      await door.reconcile([{ agentId: 'echo-agent', secretRef: 'DISCORD_BOT_TOKEN' }]);
      await door.receive(msg('m1', 'hello'));
      assert.equal(calls[0].url, 'http://factory/api/v1/agents/echo-agent/wake');
      assert.deepEqual(calls[0].body.requestedBy, { provider: 'discord', id: 'u1' });
      assert.equal(gw.presence, 'starting');
      assert.deepEqual(gw.boundRuns, [{ channelId: 'c1', runId: 'r1', woke: true }]);
    });

    it('the same budget and authorization refusals reach the channel, and presence goes back to offline', async () => {
      const over = viaWakePath([{ status: 402, body: { error: 'budget_exceeded', window: 'perDay' } }]);
      await over.door.reconcile([{ agentId: 'echo-agent', secretRef: 'DISCORD_BOT_TOKEN' }]);
      await over.door.receive(msg('m1', 'hello'));
      assert.deepEqual(over.gw.refusals, [{ channelId: 'c1', window: 'perDay', kind: 'wake' }]);
      assert.equal(over.gw.presence, 'offline');

      const denied = viaWakePath([{ status: 403, body: { error: 'unauthorized_caller' } }]);
      await denied.door.reconcile([{ agentId: 'echo-agent', secretRef: 'DISCORD_BOT_TOKEN' }]);
      await denied.door.receive(msg('m1', 'hello'));
      assert.equal(denied.gw.unauthorizedRefusals.length, 1);
      assert.equal(denied.gw.presence, 'offline');
    });

    it('a Discord message to a running agent is handed off as the Discord author', async () => {
      const { gw, door, calls } = viaWakePath([{ status: 200, body: { runId: 'r2', woke: false } }]);
      await door.reconcile([{ agentId: 'echo-agent', secretRef: 'DISCORD_BOT_TOKEN' }]);
      await door.onAgentStarting('echo-agent');
      await door.receive(msg('m2', 'again'));
      assert.equal(calls[0].url, 'http://factory/api/v1/agents/echo-agent/conversation');
      assert.deepEqual(calls[0].body.requestedBy, { provider: 'discord', id: 'u1' });
      assert.equal(gw.presence, 'starting');
    });

    it('a message with no Discord author wakes with no requester, as before', () => {
      assert.equal(discordRequester({ content: 'hi' }), undefined);
      assert.deepEqual(discordRequester({ authorId: '42' }), { provider: 'discord', id: '42' });
      assert.equal(discordRequester(undefined), undefined);
    });
  });
});
