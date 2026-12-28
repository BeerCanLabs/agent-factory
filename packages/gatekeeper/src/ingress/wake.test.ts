import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { NotStartedError, TeamRefusedError, teamRefusedText, WakeRefusedError, UnauthorizedCallerError, createWakePath, wakeBody, wakeFailure, wakeRefusedText, unauthorizedCallerText, wakeRequester } from './wake.js';

describe('wake refusal', () => {
  it('a 402 budget_exceeded body becomes a typed refusal carrying the window', () => {
    const err = wakeFailure(402, JSON.stringify({ error: 'budget_exceeded', window: 'perDay' }));
    assert.ok(err instanceof WakeRefusedError);
    assert.equal((err as WakeRefusedError).window, 'perDay');
  });

  it('a 403 unauthorized_caller body becomes a typed UnauthorizedCallerError', () => {
    const err = wakeFailure(403, JSON.stringify({ error: 'unauthorized_caller', reason: 'Identity link not found' }));
    assert.ok(err instanceof UnauthorizedCallerError);
    assert.equal((err as UnauthorizedCallerError).reason, 'Identity link not found');
  });

  it('RT9 a message for no team the factory could settle on becomes a refusal the person can act on', () => {
    for (const [status, error] of [[409, 'team_required'], [403, 'team_not_allowed'], [403, 'agent_does_not_serve_team']] as const) {
      const err = wakeFailure(status, JSON.stringify({ error, teams: ['secret-team'] }));
      assert.ok(err instanceof TeamRefusedError, error);
      assert.equal((err as TeamRefusedError).code, error);
      assert.match(teamRefusedText('Donna', error), /Donna/);
      assert.doesNotMatch(teamRefusedText('Donna', error), /secret-team/, 'a channel may be open to others');
    }
  });

  it('any other failure keeps the generic error', () => {
    for (const [status, body] of [[412, '{}'], [500, ''], [402, 'not json'], [402, JSON.stringify({ error: 'other' })], [402, JSON.stringify({ error: 'budget_exceeded' })], [403, 'not json'], [403, JSON.stringify({ error: 'forbidden' })]] as const) {
      const err = wakeFailure(status, body);
      assert.ok(!(err instanceof WakeRefusedError), `${status} ${body}`);
      assert.ok(!(err instanceof UnauthorizedCallerError), `${status} ${body}`);
      assert.equal(err.message, `factory answered ${status}`);
    }
  });

  it('the channel sentence names the window and carries no spend figures', () => {
    assert.equal(wakeRefusedText('Donna', 'perDay'), '🚫 *Donna is over its daily budget (perDay), so it was not started.*');
    assert.match(wakeRefusedText('Donna', 'perMonth'), /monthly budget \(perMonth\)/);
    assert.doesNotMatch(wakeRefusedText('Donna', 'perDay'), /\$|\d/);
  });

  it('the channel sentence for unauthorized caller refuses politely', () => {
    assert.equal(unauthorizedCallerText('Donna'), '⛔ *You are not authorized to interact with Donna. Please contact the factory administrator.*');
  });

  it('a refused handoff is typed as a handoff and says the message was not delivered', () => {
    const err = wakeFailure(402, JSON.stringify({ error: 'budget_exceeded', window: 'blocked' }), 'handoff');
    assert.ok(err instanceof WakeRefusedError);
    assert.equal((err as WakeRefusedError).kind, 'handoff');
    assert.equal(wakeRefusedText('Donna', 'perMonth', 'handoff'), '🚫 *Donna is over its monthly budget (perMonth), so your message was not delivered.*');
    assert.equal(wakeRefusedText('Donna', 'blocked', 'handoff'), '🚫 *Donna is over its budget, so your message was not delivered.*');
  });
});

describe('wake body', () => {
  const msg = { agentId: 'castle', channelId: 'c1', messageId: 'm1', content: 'hello', authorId: '42' };

  it('carries the message as input and the requester the head proved', () => {
    assert.deepEqual(JSON.parse(wakeBody(msg, { provider: 'discord', id: '42' })!), { input: msg, requestedBy: { provider: 'discord', id: '42' } });
    assert.deepEqual(JSON.parse(wakeBody(msg, { provider: 'slack', id: 'U42' })!), { input: msg, requestedBy: { provider: 'slack', id: 'U42' } });
  });

  it('never reads an identity out of the message: no requester means no requestedBy', () => {
    assert.equal(wakeBody(undefined), undefined);
    assert.deepEqual(JSON.parse(wakeBody(msg)!), { input: msg });
    assert.deepEqual(JSON.parse(wakeBody({ content: 'hi' })!), { input: { content: 'hi' } });
  });
});

describe('wake requester', () => {
  it('is the provider and the verified id', () => {
    assert.deepEqual(wakeRequester('github', 'octocat'), { provider: 'github', id: 'octocat' });
  });

  it('is absent when the head verified no id, as a message with no author was before', () => {
    for (const id of [undefined, '', 42, null]) assert.equal(wakeRequester('discord', id), undefined);
  });

  it('refuses an adapter that names no provider or sends a field the control plane would reject', () => {
    assert.throws(() => wakeRequester('', '42'), TypeError);
    assert.throws(() => wakeRequester('x'.repeat(129), '42'), TypeError);
    assert.throws(() => wakeRequester('slack', 'u'.repeat(129)), TypeError);
    assert.doesNotThrow(() => wakeRequester('slack', 'u'.repeat(128)));
  });
});

type Call = { url: string; method?: string; headers: Record<string, string>; body?: string };

/** A control plane stand-in: records each call and answers with the next canned response. */
function fakeFactory(...answers: Array<{ status: number; body?: unknown }>) {
  const calls: Call[] = [];
  const fakeFetch = (async (url: string, init: { method?: string; headers: Record<string, string>; body?: string }) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    const a = answers[Math.min(calls.length - 1, answers.length - 1)];
    const text = typeof a.body === 'string' ? a.body : JSON.stringify(a.body ?? {});
    return { ok: a.status >= 200 && a.status < 300, status: a.status, text: async () => text, json: async () => JSON.parse(text) };
  }) as unknown as typeof fetch;
  return { calls, fakeFetch };
}

describe('the shared wake path', () => {
  const wakeAnswer = { status: 200, body: { runId: 'r1' } };

  it('wakes a sleeping agent for any head, with the head\'s own provider as requestedBy (not a hard-coded discord)', async () => {
    const f = fakeFactory(wakeAnswer);
    const path = createWakePath({ factoryUrl: 'http://factory:8088/', token: 'tok', fetch: f.fakeFetch });
    // A non-Discord adapter (a test double): it only proves who wrote.
    const out = await path.wake('castle', { agentId: 'castle', content: 'hi' }, wakeRequester('slack', 'U42'));
    assert.deepEqual(out, { runId: 'r1', woke: true });
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].url, 'http://factory:8088/api/v1/agents/castle/wake');
    assert.equal(f.calls[0].method, 'POST');
    assert.equal(f.calls[0].headers.Authorization, 'Bearer tok');
    assert.deepEqual(JSON.parse(f.calls[0].body!).requestedBy, { provider: 'slack', id: 'U42' });
  });

  it('two heads wake the same agent through the same path and the same route', async () => {
    const f = fakeFactory(wakeAnswer);
    const path = createWakePath({ factoryUrl: 'http://factory:8088', fetch: f.fakeFetch });
    await path.wake('castle', { content: 'a' }, wakeRequester('discord', '1'));
    await path.wake('castle', { content: 'b' }, wakeRequester('github', 'octocat'));
    assert.deepEqual(f.calls.map((c) => c.url), ['http://factory:8088/api/v1/agents/castle/wake', 'http://factory:8088/api/v1/agents/castle/wake']);
    assert.deepEqual(f.calls.map((c) => JSON.parse(c.body!).requestedBy.provider), ['discord', 'github']);
    assert.equal(f.calls[0].headers.Authorization, undefined);
  });

  it('keeps a Discord wake exactly as it was: same body, same route, same refusals', async () => {
    const msg = { agentId: 'castle', channelId: 'c1', messageId: 'm1', content: 'hello', authorId: '42' };
    const f = fakeFactory(wakeAnswer);
    await createWakePath({ factoryUrl: 'http://factory:8088', fetch: f.fakeFetch }).wake('castle', msg, wakeRequester('discord', msg.authorId));
    assert.equal(f.calls[0].body, JSON.stringify({ input: msg, requestedBy: { provider: 'discord', id: '42' } }));
  });

  it('refuses a wake the same typed way for every head: over budget, and not authorized', async () => {
    const budget = fakeFactory({ status: 402, body: { error: 'budget_exceeded', window: 'perDay' } });
    await assert.rejects(createWakePath({ factoryUrl: 'http://f', fetch: budget.fakeFetch }).wake('a', { c: 1 }, wakeRequester('slack', 'U1')), (e: unknown) => e instanceof WakeRefusedError && e.window === 'perDay' && e.kind === 'wake');
    const denied = fakeFactory({ status: 403, body: { error: 'unauthorized_caller', reason: 'Identity link not found' } });
    await assert.rejects(createWakePath({ factoryUrl: 'http://f', fetch: denied.fakeFetch }).wake('a', { c: 1 }, wakeRequester('slack', 'U1')), (e: unknown) => e instanceof UnauthorizedCallerError && e.reason === 'Identity link not found');
    const down = fakeFactory({ status: 500, body: '' });
    await assert.rejects(createWakePath({ factoryUrl: 'http://f', fetch: down.fakeFetch }).wake('a', { c: 1 }), /factory answered 500/);
  });

  it('hands a message to a live run and reports the run, and whether the factory started one', async () => {
    const f = fakeFactory({ status: 200, body: { runId: 'r2', woke: true } }, { status: 200, body: { runId: 'r3' } }, { status: 200, body: {} });
    const path = createWakePath({ factoryUrl: 'http://f', fetch: f.fakeFetch });
    assert.deepEqual(await path.handoff('a', { c: 1 }, wakeRequester('imessage', '+15555550100')), { runId: 'r2', woke: true });
    assert.deepEqual(await path.handoff('a', { c: 2 }, wakeRequester('imessage', '+15555550100')), { runId: 'r3', woke: false });
    assert.equal(await path.handoff('a', { c: 3 }), undefined);
    assert.equal(f.calls[0].url, 'http://f/api/v1/agents/a/conversation');
    assert.deepEqual(JSON.parse(f.calls[0].body!).requestedBy, { provider: 'imessage', id: '+15555550100' });
    assert.equal(JSON.parse(f.calls[2].body!).requestedBy, undefined);
  });

  it('refuses a hand-off with typed errors, and only logs any other failure', async () => {
    const budget = fakeFactory({ status: 402, body: { error: 'budget_exceeded', window: 'perMonth' } });
    await assert.rejects(createWakePath({ factoryUrl: 'http://f', fetch: budget.fakeFetch }).handoff('a', { c: 1 }, wakeRequester('web', 's1')), (e: unknown) => e instanceof WakeRefusedError && e.kind === 'handoff');
    const denied = fakeFactory({ status: 403, body: { error: 'unauthorized_caller' } });
    await assert.rejects(createWakePath({ factoryUrl: 'http://f', fetch: denied.fakeFetch }).handoff('a', { c: 1 }, wakeRequester('web', 's1')), UnauthorizedCallerError);
    const down = fakeFactory({ status: 500, body: '' });
    const logged: unknown[][] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => void logged.push(a);
    try {
      assert.equal(await createWakePath({ factoryUrl: 'http://f', fetch: down.fakeFetch }).handoff('a', { c: 1 }), undefined);
    } finally {
      console.error = orig;
    }
    assert.equal(logged.length, 1);
  });

  it('deliver wakes an asleep agent and hands off to one with a run', async () => {
    const f = fakeFactory(wakeAnswer);
    const path = createWakePath({ factoryUrl: 'http://f', fetch: f.fakeFetch });
    const who = wakeRequester('github', 'octocat');
    await path.deliver('a', { c: 1 }, who, { asleep: true });
    await path.deliver('a', { c: 2 }, who, { asleep: false });
    assert.deepEqual(f.calls.map((c) => c.url), ['http://f/api/v1/agents/a/wake', 'http://f/api/v1/agents/a/conversation']);
  });
});

describe('RT3 a message rides through a control-plane restart', () => {
  const retry = { forMs: 400, firstWaitMs: 5, maxWaitMs: 20 };
  const msg = (messageId: string) => ({ agentId: 'castle', channelId: 'c1', messageId, content: messageId, authorId: '42' });
  /** A factory that is away (a refused connection, then 502, 503, 504) for the first `away` calls. */
  function restarting(away: number) {
    const sent: Array<{ url: string; id: string }> = [];
    let n = 0;
    const doFetch = (async (url: string, init: { body: string }) => {
      const i = n++;
      if (i < away) {
        if (i % 4 === 0) throw new TypeError('fetch failed');
        return new Response('', { status: 501 + (i % 4) });
      }
      sent.push({ url, id: JSON.parse(init.body).input.messageId });
      return Response.json({ runId: 'r1' });
    }) as unknown as typeof fetch;
    return { sent, doFetch, tries: () => n };
  }

  it('RT3 sends it again under its own id until the factory answers, for a wake and for a live run', async () => {
    for (const kind of ['wake', 'handoff'] as const) {
      const f = restarting(5);
      const out = await createWakePath({ factoryUrl: 'http://f', fetch: f.doFetch, retry })[kind]('castle', msg('m1'));
      assert.equal((out as { runId?: string }).runId, 'r1');
      assert.deepEqual(f.sent.map((s) => s.id), ['m1']);
    }
  });

  it('RT3 later messages wait behind the one being tried again, so they arrive in order', async () => {
    const f = restarting(6);
    const path = createWakePath({ factoryUrl: 'http://f', fetch: f.doFetch, retry });
    const first = path.wake('castle', msg('m1'));
    await new Promise((r) => setTimeout(r, 8));
    await Promise.all([first, path.handoff('castle', msg('m2')), path.handoff('castle', msg('m3'))]);
    assert.deepEqual(f.sent.map((s) => s.id), ['m1', 'm2', 'm3']);
  });

  it('RT3 gives up after the limit, and then says so', async () => {
    const f = restarting(10_000);
    const t0 = Date.now();
    await assert.rejects(createWakePath({ factoryUrl: 'http://f', fetch: f.doFetch, retry }).wake('castle', msg('m1')));
    assert.ok(Date.now() - t0 < 2000);
    assert.ok(f.tries() > 3);
  });

  it('RT3 a message with no id is sent once, and a refusal is never tried again', async () => {
    const f = restarting(3);
    await assert.rejects(createWakePath({ factoryUrl: 'http://f', fetch: f.doFetch, retry }).wake('castle', { content: 'x' }));
    assert.equal(f.tries(), 1);
    const refused = fakeFactory({ status: 402, body: { error: 'budget_exceeded', window: 'perDay' } });
    await assert.rejects(createWakePath({ factoryUrl: 'http://f', fetch: refused.fakeFetch, retry }).wake('castle', msg('m1')), WakeRefusedError);
    assert.equal(refused.calls.length, 1);
  });
});

describe('RT6 the person is told when the agent could not be started', () => {
  it('RT6 a wake whose start failed is a typed error; a run that ended for another reason is not', async () => {
    const failed = fakeFactory({ status: 202, body: { runId: 'r1', state: 'FAILED', error: 'start failed: RunTask failed: Capacity is unavailable' } });
    await assert.rejects(createWakePath({ factoryUrl: 'http://f', fetch: failed.fakeFetch }).wake('a', { c: 1 }), NotStartedError);
    const other = fakeFactory({ status: 202, body: { runId: 'r1', state: 'FAILED', error: 'exit 1' } });
    assert.deepEqual(await createWakePath({ factoryUrl: 'http://f', fetch: other.fakeFetch }).wake('a', { c: 1 }), { runId: 'r1', woke: true });
  });
  it('RT6 so is a hand-off that had to start the agent and could not', async () => {
    const failed = fakeFactory({ status: 202, body: { ok: true, woke: true, runId: 'r1', state: 'FAILED', error: 'start failed' } });
    await assert.rejects(createWakePath({ factoryUrl: 'http://f', fetch: failed.fakeFetch }).handoff('a', { c: 1 }), NotStartedError);
  });
});
