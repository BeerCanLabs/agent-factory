import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { RunTokens } from '@beercanlabs/factory-auth';
import type { ChatRequest, ModelAdapter } from '@beercanlabs/factory-executive';
import { createGatekeeperEgress, type ControlClient, type Policy, type RunContext } from './gatekeeper-egress.js';
import {
  GROUNDING_NOTE,
  GROUNDING_RETRY_NOTICE,
  NO_MODEL_FOOTNOTE,
  NO_TOOLS_FOOTNOTE,
  ReplyBook,
  failoverFootnote,
  footnoteDiscordBody,
  stripFootnote,
  READ_WINDOW_MS,
  isDiscordReply,
  isDiscordRoute,
  isReadMethod,
  mcpResultOk,
  replySha256,
  toolResultsInTurn,
  newToolResults,
  withGroundingNote,
} from './grounding.js';

describe('AP3 grounding pieces', () => {
  it('a turn is grounded only by tool results after the last user message', () => {
    assert.equal(toolResultsInTurn([{ role: 'user' }]), false);
    assert.equal(toolResultsInTurn([{ role: 'user' }, { role: 'assistant' }, { role: 'tool' }]), true);
    assert.equal(toolResultsInTurn([{ role: 'user' }, { role: 'tool' }, { role: 'user' }]), false, 'an earlier turn does not count');
  });

  it('the standing note goes after the leading system messages', () => {
    const out = withGroundingNote({ model: 'x', messages: [{ role: 'system', content: 'You are Rosie.' }, { role: 'user', content: 'hi' }] });
    assert.deepEqual(out.messages, [{ role: 'system', content: 'You are Rosie.' }, { role: 'system', content: GROUNDING_NOTE }, { role: 'user', content: 'hi' }]);
  });

  it('a reply takes its answer footnote; a split answer only on its last chunk; anything else is not from the model', () => {
    const book = new ReplyBook();
    book.sawModelApiCall('run-1');
    book.remember('run-1', 'The litter box is clean.', NO_TOOLS_FOOTNOTE);
    book.remember('run-1', 'Grounded answer from a tool. It goes on for quite a while.');
    assert.equal(book.footnoteFor('run-1', 'The litter box is clean.'), NO_TOOLS_FOOTNOTE);
    assert.equal(book.footnoteFor('run-1', '<@123> The litter box is clean.'), NO_TOOLS_FOOTNOTE, 'decorated reply');
    assert.equal(book.footnoteFor('run-1', 'Grounded answer from a tool.'), undefined, 'middle chunk');
    assert.equal(book.footnoteFor('run-1', 'It goes on for quite a while.'), undefined, 'grounded last chunk');
    assert.equal(book.footnoteFor('run-1', 'Beep boop! I could not reach Home Assistant.'), NO_MODEL_FOOTNOTE);
    assert.equal(book.footnoteFor('run-2', 'The litter box is clean.'), undefined, 'a run this process never saw use the model API is not judged');
  });

  it('review #198: short answers match only exactly; an edit is not footnoted twice; a native-route run is never called model-less', () => {
    const book = new ReplyBook();
    book.sawModelApiCall('r');
    book.remember('r', 'OK', NO_TOOLS_FOOTNOTE);
    assert.equal(book.footnoteFor('r', 'OK'), NO_TOOLS_FOOTNOTE);
    assert.equal(book.footnoteFor('r', 'Beep boop! OK, I will try later.'), NO_MODEL_FOOTNOTE, 'a short answer inside a canned message is no match');
    book.remember('r', 'The kitchen lights are off and the doors are locked.', NO_TOOLS_FOOTNOTE);
    assert.equal(book.footnoteFor('r', `The kitchen lights are off and the doors are locked.\n-# ${NO_TOOLS_FOOTNOTE}`), NO_TOOLS_FOOTNOTE);
    const edited = footnoteDiscordBody(Buffer.from(JSON.stringify({ content: `The kitchen lights are off and the doors are locked.\n-# ${NO_TOOLS_FOOTNOTE}` })), () => NO_TOOLS_FOOTNOTE)!;
    assert.equal(JSON.parse(edited.body.toString()).content, `The kitchen lights are off and the doors are locked.\n-# ${NO_TOOLS_FOOTNOTE}`, 'one footnote, not two');
    book.sawNativeModelCall('r');
    assert.equal(book.footnoteFor('r', 'Anything else'), undefined);
  });

  it('recognises Discord message creates and edits only', () => {
    const discord = { id: 'discord', upstream: 'http://127.0.0.1:1/discord' };
    const byHost = { id: 'chat', upstream: 'https://discord.com/api/v10' };
    assert.equal(isDiscordReply(discord, 'POST', '/channels/123/messages'), true);
    assert.equal(isDiscordReply(byHost, 'PATCH', '/channels/123/messages/456'), true);
    assert.equal(isDiscordReply(byHost, 'GET', '/channels/123/messages'), false);
    assert.equal(isDiscordReply(byHost, 'POST', '/channels/123/typing'), false);
    assert.equal(isDiscordReply({ id: 'github', upstream: 'https://api.github.com' }, 'POST', '/channels/1/messages'), false);
  });

  it('the footnote is Discord subtext and the message stays within the limit', () => {
    const out = footnoteDiscordBody(Buffer.from(JSON.stringify({ content: 'hello', tts: false })), () => NO_TOOLS_FOOTNOTE)!;
    assert.deepEqual(JSON.parse(out.body.toString()), { content: `hello\n-# ${NO_TOOLS_FOOTNOTE}`, tts: false });
    const raw = Buffer.from(JSON.stringify({ content: 'x'.repeat(2000) }));
    const long = footnoteDiscordBody(raw, () => NO_MODEL_FOOTNOTE, 2000)!;
    assert.equal(long.skipped, true, 'content is never cut to fit a footnote');
    assert.equal(long.body, raw);
    assert.equal(footnoteDiscordBody(Buffer.from(JSON.stringify({ embeds: [] })), () => NO_MODEL_FOOTNOTE), undefined, 'no content, nothing to mark');
  });

  it('failover footnote formatting, stripFootnote stripping, and ReplyBook one-time consumption', () => {
    assert.equal(failoverFootnote('m1', 'm2'), '[model failed over: m1 -> m2]');

    // stripFootnote covers standard, failover, and combined footnotes
    assert.equal(stripFootnote('hello\n-# [no tools called]'), 'hello');
    assert.equal(stripFootnote('hello\n-# [no model or tools used]'), 'hello');
    assert.equal(stripFootnote('hello\n-# [model failed over: m1 -> m2]'), 'hello');
    assert.equal(stripFootnote('hello\n-# [model failed over: m1 -> m2] [no tools called]'), 'hello');
    assert.equal(stripFootnote('hello\n-# [model failed over: m1 -> m2] [no model or tools used]'), 'hello');

    // Case 1: single-turn answer with failover footnote
    const b1 = new ReplyBook();
    b1.sawModelApiCall('r1');
    b1.recordFailover('r1', 'm1', 'm2');
    b1.remember('r1', 'Clean single-turn grounded answer.');
    assert.equal(b1.footnoteFor('r1', 'Clean single-turn grounded answer.'), '[model failed over: m1 -> m2]');
    // Next answer in same run does not carry failover footnote
    b1.remember('r1', 'Subsequent turn answer without failover.');
    assert.equal(b1.footnoteFor('r1', 'Subsequent turn answer without failover.'), undefined);

    // Case 2: multi-step turn where failover happens during tool-calling turn
    const b2 = new ReplyBook();
    b2.sawModelApiCall('r2');
    b2.recordFailover('r2', 'm1', 'm2');
    // Tool calls occur: no remember called yet!
    // Follow-up turn succeeds on m2 (no new failover): final text answer remembered
    b2.remember('r2', 'Final answer after tool execution.');
    assert.equal(b2.footnoteFor('r2', 'Final answer after tool execution.'), '[model failed over: m1 -> m2]');
    // Following turn has no failover footnote
    b2.remember('r2', 'Another turn later in run.');
    assert.equal(b2.footnoteFor('r2', 'Another turn later in run.'), undefined);

    // Case 3: ungrounded reply combined footnote
    const b3 = new ReplyBook();
    b3.sawModelApiCall('r3');
    b3.recordFailover('r3', 'primary-model', 'secondary-model');
    b3.remember('r3', 'Ungrounded reply.', NO_TOOLS_FOOTNOTE);
    assert.equal(b3.footnoteFor('r3', 'Ungrounded reply.'), '[model failed over: primary-model -> secondary-model] [no tools called]');

    // Case 4: chained failovers (m1 -> m2 -> m3) before final answer
    const b4 = new ReplyBook();
    b4.sawModelApiCall('r4');
    b4.recordFailover('r4', 'm1', 'm2');
    b4.recordFailover('r4', 'm2', 'm3');
    b4.remember('r4', 'Answer after chain.');
    assert.equal(b4.footnoteFor('r4', 'Answer after chain.'), '[model failed over: m1 -> m3]');
  });
});

const tokens = new RunTokens('grounding-test-run-token-key-0123456789');

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('no port');
  return a.port;
}

function call(port: number, path: string, token: string, body: unknown, method = 'POST'): Promise<{ status: number; json: () => any }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port, path, method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, json: () => JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

describe('AP3.2 what counts as consulting', () => {
  it('AP3 reads count, writes and Discord traffic do not; MCP failures inside a 200 do not; old reads expire', () => {
    assert.equal(isReadMethod('GET'), true);
    assert.equal(isReadMethod('POST'), false);
    assert.equal(isDiscordRoute({ id: 'discord' }), true);
    assert.equal(isDiscordRoute({ id: 'chat', upstream: 'https://discord.com/api/v10' }), true);
    assert.equal(isDiscordRoute({ id: 'health', upstream: 'https://health.example' }), false);
    assert.equal(mcpResultOk('{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"ok"}]}}'), true);
    assert.equal(mcpResultOk('{"jsonrpc":"2.0","id":1,"result":{"isError":true,"content":[]}}'), false);
    assert.equal(mcpResultOk('{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"x"}}'), false);
    assert.equal(mcpResultOk('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[]}}\n\n'), true);
    const book = new ReplyBook();
    book.sawDataRead('r', 0);
    const mark = book.readMark('r', 1);
    assert.equal(book.consultedBefore('r', mark, 1000), true);
    assert.equal(book.consultedBefore('r', mark, READ_WINDOW_MS + 1), false, 'a read older than the window grounds nothing');
    book.answered('r', mark);
    assert.equal(book.consultedBefore('r', book.readMark('r', 2), 3), false, 'an answer uses its reads up');
  });
});

describe('AP3 through the gatekeeper-egress', { concurrency: false }, () => {
  async function setup(policy: Policy, answers: Array<{ content: string; toolCalls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> }>) {
    const runId = `ap3-${Math.random().toString(36).slice(2)}`;
    const ctx: RunContext = { run: { runId, agentId: 'rosie', state: 'WORKING', live: true }, agentState: 'WORKING', policy, spend: { run: 0, day: 0, month: 0 } };
    const ledger: Array<Record<string, any>> = [];
    const progressEvents: Array<Record<string, any>> = [];
    const seenRequests: ChatRequest[] = [];
    const posted: string[] = [];
    const discord = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        // A data system on the same test server: /data/fail answers 500, anything else 200.
        if (req.url?.startsWith('/data')) {
          res.writeHead(req.url.startsWith('/data/fail') ? 500 : 200, { 'content-type': 'application/json' });
          res.end('{"steps":4200}');
          return;
        }
        const content = b ? JSON.parse(b).content : undefined;
        if (typeof content === 'string') posted.push(content);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    const dPort = await listen(discord);
    let release: (content: string) => void = () => {};
    const gated = (() => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => (resolve = r));
      return { promise, resolve };
    })();
    const adapter: ModelAdapter = {
      async complete(_entry, req) {
        seenRequests.push(req);
        let a = answers.shift() ?? { content: 'done' };
        if (a.content === '__THROW__') throw new Error('upstream down');
        if (a.content === '__GATED__') {
          gated.resolve();
          a = { content: await new Promise<string>((r) => (release = r)) };
        }
        return { content: a.content, finishReason: a.toolCalls ? 'tool_calls' : 'stop', usage: { input: 10, output: 2 }, ...(a.toolCalls ? { toolCalls: a.toolCalls } : {}) };
      },
    };
    const control: ControlClient = {
      async runContext(id) { return id === runId ? structuredClone(ctx) : null; },
      async requestApproval() { throw new Error('unused'); },
      async consumeApproval() { return false; },
      async ledger(e) { ledger.push(e); return true; },
      async progress(events) { progressEvents.push(...events); },
    } as ControlClient;
    const gk = createGatekeeperEgress({
      progress: { flushMs: 5 },
      routes: [{ id: 'models', kind: 'models' }, { id: 'discord', kind: 'http', upstream: `http://127.0.0.1:${dPort}/discord` }, { id: 'health', kind: 'http', upstream: `http://127.0.0.1:${dPort}/data` }],
      prices: {},
      runTokens: tokens,
      control,
      contextTtlMs: 0,
      modelCatalog: { 'fake-model': { provider: 'fake', id: 'fake-model', price: { inputPerMTok: 1, outputPerMTok: 1 } } },
      modelAdapters: { fake: adapter },
    });
    const port = await listen(gk);
    const token = await tokens.mint({ runId, agentId: 'rosie' });
    const close = async () => {
      await new Promise<void>((r) => gk.close(() => r()));
      await new Promise<void>((r) => discord.close(() => r()));
    };
    return { port, token, ledger, progressEvents, seenRequests, posted, close, waitGated: () => gated.promise, release: (c: string) => release(c) };
  }
  const TOOLS = [{ type: 'function', function: { name: 'get_kitty_litter_status', parameters: { type: 'object', properties: {} } } }];
  const settle = () => new Promise((r) => setTimeout(r, 20));

  it('AP3 an answer given without tools is recorded and its Discord reply footnoted; a canned reply is footnoted too', async () => {
    const t = await setup({ routes: ['models', 'discord'], models: ['fake-model'] }, [{ content: 'The litter box is clean.' }]);
    try {
      const res = await call(t.port, '/models/v1/chat/completions', t.token, { messages: [{ role: 'system', content: 'You are Rosie.' }, { role: 'user', content: 'hey' }], tools: TOOLS });
      assert.equal(res.status, 200);
      assert.equal(res.json().choices[0].message.content, 'The litter box is clean.');
      assert.ok(t.seenRequests[0].messages.some((m) => m.role === 'system' && m.content === GROUNDING_NOTE), 'the standing note reached the model');
      await settle();
      const ungrounded = t.ledger.find((e) => e.action === 'UNGROUNDED_REPLY');
      assert.equal(ungrounded?.replySha256, replySha256('The litter box is clean.'));
      assert.equal(JSON.stringify(t.ledger).includes('litter box'), false, 'the answer text never reaches the ledger');

      assert.equal((await call(t.port, '/discord/channels/123/messages', t.token, { content: 'The litter box is clean.' })).status, 200);
      assert.equal((await call(t.port, '/discord/channels/123/messages', t.token, { content: 'Beep boop! Try again.' })).status, 200);
      assert.deepEqual(t.posted, [`The litter box is clean.\n-# ${NO_TOOLS_FOOTNOTE}`, `Beep boop! Try again.\n-# ${NO_MODEL_FOOTNOTE}`]);
      await settle();
      assert.equal(t.ledger.filter((e) => e.action === 'REPLY_FOOTNOTED').length, 2);
    } finally {
      await t.close();
    }
  });

  it('AP3 an answer built from tool results is not footnoted, and a request without tools gets no note', async () => {
    const t = await setup({ routes: ['models', 'discord'], models: ['fake-model'] }, [{ content: 'Clean, per the sensor.' }, { content: 'Plain chat.' }]);
    try {
      const turn = [
        { role: 'user', content: 'hey' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_kitty_litter_status', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: '{"level":"clean"}' },
      ];
      await call(t.port, '/models/v1/chat/completions', t.token, { messages: turn, tools: TOOLS });
      await call(t.port, '/models/v1/chat/completions', t.token, { messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(t.seenRequests[1].messages.some((m) => m.content === GROUNDING_NOTE), false);
      await call(t.port, '/discord/channels/123/messages', t.token, { content: 'Clean, per the sensor.' });
      assert.deepEqual(t.posted, ['Clean, per the sensor.']);
      await settle();
      assert.equal(t.ledger.filter((e) => e.action === 'MODEL_REPLY').length, 2);
      assert.equal(t.ledger.some((e) => e.action === 'UNGROUNDED_REPLY'), false);
    } finally {
      await t.close();
    }
  });

  it('GAP-325 tools the agent ran in its own container are reported once each: progress for the turn summary, a ledger row by name', async () => {
    const t = await setup({ routes: ['models', 'discord'], models: ['fake-model'] }, [{ content: 'next' }, { content: 'From the knowledge base.' }]);
    try {
      const round1 = [
        { role: 'user', content: 'tell me about the architecture' },
        { role: 'assistant', content: null, tool_calls: [
          { id: 'k1', type: 'function', function: { name: 'search_knowledge', arguments: '{"query":"architecture"}' } },
          { id: 'k2', type: 'function', function: { name: 'get_concept', arguments: '{"id":"x"}' } },
        ] },
        { role: 'tool', tool_call_id: 'k1', content: '{"results":[{"id":"agent-factory"}]}' },
        { role: 'tool', tool_call_id: 'k2', content: 'error: not found' },
      ];
      await call(t.port, '/models/v1/chat/completions', t.token, { messages: round1, tools: TOOLS });
      // The next round carries the same results again, then one newer result: only the newer one is reported.
      const round2 = [
        ...round1,
        { role: 'assistant', content: null, tool_calls: [{ id: 'k3', type: 'function', function: { name: 'search knowledge; rm -rf', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'k3', content: '{"results":[]}' },
      ];
      await call(t.port, '/models/v1/chat/completions', t.token, { messages: round2, tools: TOOLS });
      // A follow-up turn whose history holds earlier results reports nothing new.
      await call(t.port, '/models/v1/chat/completions', t.token, { messages: [...round2, { role: 'assistant', content: 'From the knowledge base.' }, { role: 'user', content: 'thanks' }], tools: TOOLS });
      await new Promise((r) => setTimeout(r, 60));
      const rows = t.ledger.filter((e) => e.action === 'AGENT_TOOL_RESULT' || e.action === 'AGENT_TOOL_ERROR').map((e) => `${e.action}:${e.mcpName}`);
      assert.deepEqual(rows, ['AGENT_TOOL_RESULT:search_knowledge', 'AGENT_TOOL_ERROR:get_concept', 'AGENT_TOOL_RESULT:tool']);
      assert.equal(JSON.stringify(t.ledger).includes('architecture'), false, 'tool arguments never reach the ledger');
      assert.equal(JSON.stringify(t.ledger).includes('agent-factory'), false, 'tool results never reach the ledger');
      const ends = t.progressEvents.filter((e) => e.kind === 'call.end' && String(e.route).startsWith('tool:'));
      assert.deepEqual(ends.map((e) => [e.route, e.outcome]), [['tool:search_knowledge', 'ok'], ['tool:get_concept', 'error'], ['tool:tool', 'ok']]);
    } finally {
      await t.close();
    }
  });

  it('GAP-325 newToolResults: only results after the last tool request in this turn, named from the tool call', () => {
    assert.deepEqual(newToolResults([{ role: 'user', content: 'hi' }]), []);
    assert.deepEqual(newToolResults('nope'), []);
    const msgs = [
      { role: 'user', content: 'a' },
      { role: 'assistant', tool_calls: [{ id: 'x', function: { name: 'old_tool' } }] },
      { role: 'tool', tool_call_id: 'x', content: 'ok' },
      { role: 'user', content: 'b' },
      { role: 'assistant', tool_calls: [{ id: 'y', function: { name: 'factory_get_models' } }, { id: 'z', function: { name: 'recall_conversation' } }] },
      { role: 'tool', tool_call_id: 'y', content: '{}' },
      { role: 'tool', tool_call_id: 'z', content: '{"error":"nothing"}' },
    ];
    assert.deepEqual(newToolResults(msgs, ['factory_get_models']), [{ name: 'recall_conversation', ok: false }]);
    assert.deepEqual(newToolResults(msgs.slice(0, 4)), [], 'a result from an earlier turn is not new');
  });

  it('AP3 a read the run made through a data route grounds its next answer, once; failures, writes and Discord traffic do not', async () => {
    const t = await setup({ routes: ['models', 'discord', 'health'], models: ['fake-model'] }, [
      { content: 'Nothing fetched yet.' },
      { content: 'You have 4,200 steps today.' },
      { content: 'Still 4,200, I believe.' },
      { content: 'Wrote it down.' },
      { content: 'Typed first, then answered.' },
    ]);
    const ask = (q: string) => call(t.port, '/models/v1/chat/completions', t.token, { messages: [{ role: 'system', content: 'Health data: {"steps":4200}' }, { role: 'user', content: q }], tools: TOOLS });
    try {
      // A read the upstream refused grounds nothing, even on a fresh run.
      assert.equal((await call(t.port, '/health/fail', t.token, undefined, 'GET')).status, 500);
      await ask('steps?');
      // The agent's own code reads the data and gives it to the model as text (no tool messages).
      assert.equal((await call(t.port, '/health/steps', t.token, undefined, 'GET')).status, 200);
      await ask('steps?');
      await call(t.port, '/discord/channels/123/messages', t.token, { content: 'You have 4,200 steps today.' });
      // That answer used the read up: the next one, with nothing new read, is ungrounded.
      await ask('and now?');
      // A successful write consults nothing.
      assert.equal((await call(t.port, '/health/log', t.token, { steps: 1 })).status, 200);
      await ask('log it');
      // Nothing on the Discord route is a lookup: typing, reads of the channel, deletes.
      await call(t.port, '/discord/channels/123/typing', t.token, {});
      await call(t.port, '/discord/channels/123/messages', t.token, undefined, 'GET');
      await call(t.port, '/discord/channels/123/messages/9', t.token, undefined, 'DELETE');
      await ask('one more');
      await settle();
      const kinds = t.ledger.filter((e) => e.action === 'MODEL_REPLY' || e.action === 'UNGROUNDED_REPLY').map((e) => e.action);
      assert.deepEqual(kinds, ['UNGROUNDED_REPLY', 'MODEL_REPLY', 'UNGROUNDED_REPLY', 'UNGROUNDED_REPLY', 'UNGROUNDED_REPLY']);
      assert.equal(t.posted[0], 'You have 4,200 steps today.', 'a grounded answer reaches Discord without a footnote');
    } finally {
      await t.close();
    }
  });

  it('AP3 a helper call without tools uses up no reads; a read landing during a model call grounds the next answer, not that one', async () => {
    const t = await setup({ routes: ['models', 'discord', 'health'], models: ['fake-model'] }, [
      { content: 'summary' },
      { content: 'Grounded after the summary.' },
      { content: '__GATED__' },
      { content: 'Built on the read that landed late.' },
    ]);
    const ask = (q: string, tools = true) => call(t.port, '/models/v1/chat/completions', t.token, { messages: [{ role: 'user', content: q }], ...(tools ? { tools: TOOLS } : {}) });
    try {
      await call(t.port, '/health/steps', t.token, undefined, 'GET');
      await ask('summarise this', false);
      await ask('answer');
      // The model call is in flight when the read lands: that read cannot be in its prompt.
      const inFlight = ask('slow answer');
      await t.waitGated();
      await call(t.port, '/health/steps', t.token, undefined, 'GET');
      t.release('Answered before the read landed.');
      await inFlight;
      await ask('next');
      await settle();
      const kinds = t.ledger.filter((e) => e.action === 'MODEL_REPLY' || e.action === 'UNGROUNDED_REPLY').map((e) => e.action);
      assert.deepEqual(kinds, ['MODEL_REPLY', 'MODEL_REPLY', 'UNGROUNDED_REPLY', 'MODEL_REPLY']);
    } finally {
      await t.close();
    }
  });

  it('AP3 warn-once: a retry that answers in text replaces the answer; a failed retry keeps the first and is ledgered', async () => {
    const t = await setup({ routes: ['models'], models: ['fake-model'], grounding: 'warn-once' }, [{ content: 'Probably clean.' }, { content: 'I could not check: no live data.' }]);
    try {
      const res = await call(t.port, '/models/v1/chat/completions', t.token, { messages: [{ role: 'user', content: 'hey' }], tools: TOOLS });
      assert.equal(res.json().choices[0].message.content, 'I could not check: no live data.');
      await settle();
      assert.equal(t.ledger.find((e) => e.action === 'UNGROUNDED_REPLY')?.replySha256, replySha256('I could not check: no live data.'));
    } finally {
      await t.close();
    }
    const f = await setup({ routes: ['models'], models: ['fake-model'], grounding: 'warn-once' }, [{ content: 'Probably clean.' }, { content: '__THROW__' }]);
    try {
      const res = await call(f.port, '/models/v1/chat/completions', f.token, { messages: [{ role: 'user', content: 'hey' }], tools: TOOLS });
      assert.equal(res.json().choices[0].message.content, 'Probably clean.');
      await settle();
      assert.ok(f.ledger.some((e) => e.action === 'GROUNDING_RETRY_FAILED'));
    } finally {
      await f.close();
    }
  });

  it('AP3 grounding warn-once gives the model one more turn with the notice; both calls are metered', async () => {
    const t = await setup({ routes: ['models'], models: ['fake-model'], grounding: 'warn-once' }, [
      { content: 'Probably clean.' },
      { content: '', toolCalls: [{ id: 'c9', type: 'function', function: { name: 'get_kitty_litter_status', arguments: '{}' } }] },
    ]);
    try {
      const res = await call(t.port, '/models/v1/chat/completions', t.token, { messages: [{ role: 'user', content: 'hey' }], tools: TOOLS });
      assert.equal(res.status, 200);
      assert.equal(res.json().choices[0].message.tool_calls[0].function.name, 'get_kitty_litter_status', 'the retry called the tool');
      assert.equal(t.seenRequests.length, 2);
      assert.equal(t.seenRequests[1].messages.at(-1)?.content, GROUNDING_RETRY_NOTICE);
      await settle();
      assert.equal(t.ledger.filter((e) => e.type === 'llm').length, 2, 'both calls metered');
      const retry = t.ledger.find((e) => e.action === 'GROUNDING_RETRY');
      assert.equal(retry?.toolCalled, true);
      assert.equal(t.ledger.some((e) => e.action === 'UNGROUNDED_REPLY'), false, 'the turn continues with a tool call');
    } finally {
      await t.close();
    }
  });
});
