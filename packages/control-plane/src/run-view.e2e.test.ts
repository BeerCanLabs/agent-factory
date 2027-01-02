// TSK-681 (GAP-521, AM5, E9): what was said to an agent is shown to the people it belongs to; everyone else sees metadata.
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type http from 'node:http';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { MemoryRunStore, noopRuntime, type Run } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { ScheduleStore } from '@beercanlabs/factory-timekeeper';
import { VersionedConfigStore, type ConfigRecord } from '@beercanlabs/factory-registrar';
import { createFactoryServer, type FactoryState } from './app.js';
import { IdentityLinkStore } from './identity-links.js';

const T = (n: string) => `${n}-run-view-token`;
const ROLES = { alice: 'viewer', owner: 'viewer', dave: 'viewer', oper: 'operator', admin: 'admin' } as const;
const WORDS = 'words only alice and the owner may read';
/** Everything a run without content may say. */
const METADATA = new Set(['runId', 'agentId', 'state', 'actor', 'trigger', 'createdAt', 'updatedAt', 'startedAt', 'readyAt', 'lastHeartbeatAt', 'model', 'exitCode', 'missing', 'rssMb', 'parentRunId', 'parentAgentId', 'contentHidden']);
/** Shown when the factory, not the agent, wrote it. */
const FACTORY_REASON = 'task lost: control plane restarted';

describe('AM5, E9: run content belongs to its people (TSK-681)', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  let state: FactoryState;
  const runTokens = new RunTokens('run-view-run-token-key-0123456789abcdef');

  const call = async (who: keyof typeof ROLES, method: string, path: string, body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${T(who)}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    return { status: r.status, text, body: text ? JSON.parse(text) : null };
  };
  const tool = async (who: keyof typeof ROLES, name: string, args: Record<string, unknown>) =>
    (await call(who, 'POST', '/mcp/x/all', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).text;
  const reads = () => state.ledger.query().filter((e) => e.action?.startsWith('CONVERSATION_READ_BY_'));
  const run = (over: Partial<Run> = {}) =>
    state.runs.create({ agentId: 'ada', state: 'FAILED', actor: 'token:alice', trigger: 'conversation', input: { text: WORDS }, result: WORDS, error: WORDS, callbackUrl: `http://x/${encodeURIComponent(WORDS)}`, taskHandle: 'task-1', caller: { actor: 'token:alice', name: WORDS, role: 'viewer', roles: ['viewer'] }, ...over } as Omit<Run, 'runId' | 'createdAt' | 'updatedAt'>);
  const onlyMetadata = (shown: Record<string, unknown>) => {
    assert.deepEqual(Object.keys(shown).filter((k) => !METADATA.has(k)), []);
    assert.equal(shown.contentHidden, true);
  };

  before(async () => {
    const records: ConfigRecord[] = [];
    state = {
      agents: new Map(),
      ledger: new MemoryLedger(),
      auth: bearerAuth(Object.entries(ROLES).map(([name, role]) => ({ name, token: T(name), roles: [role] }))),
      version: 'test',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens,
      callbacks: { allowedProtocols: ['http:'], allowedHostnames: [], allowPrivateIps: true },
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      schedules: new ScheduleStore(),
      identityLinks: new IdentityLinkStore(),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
      deployProvider: { readRunLogs: async () => ({ lines: [{ ts: '2026-12-27T00:00:00.000Z', message: WORDS }] }) },
    } as unknown as FactoryState;
    state.agents.set('ada', { id: 'ada', name: 'Ada', role: 'Agent', state: 'SLEEPING', provider: 'local', artifact: '', requires: [], ungated: [], gated: [], triggers: [{ type: 'http', path: '/run' }], warmDownSeconds: 60, dir: '/agents/ada' } as never);
    state.configs = await VersionedConfigStore.open({ description: 'memory', loadAll: async () => records, write: async (r) => void records.push(r), remove: async () => {} });
    await state.configs.put({ agentId: 'ada', source: {}, skills: [], policy: null, owners: ['token:owner'] }, { updatedBy: 'test', reason: 'owners' });
    state.identityLinks!.link('discord', '42', 'token:alice', 'test');
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
  });
  after(() => { cp.closeAllConnections(); cp.close(); });
  beforeEach(() => { for (const r of state.runs.list({ active: true })) state.runs.update(r.runId, { state: 'CANCELLED' }); });

  it('AM5 d2.1: a viewer or an operator sees metadata only, on every route and tool', async () => {
    const r = run();
    const before = reads().length;
    for (const who of ['dave', 'oper'] as const) {
      onlyMetadata((await call(who, 'GET', `/api/v1/runs/${r.runId}`)).body);
      const listed = await call(who, 'GET', '/api/v1/runs?agent=ada');
      onlyMetadata(listed.body.find((x: Run) => x.runId === r.runId));
      const logs = await call(who, 'GET', `/api/v1/runs/${r.runId}/logs`);
      assert.deepEqual([logs.status, logs.body.error], [403, 'run_content_private']);
      const texts = [
        listed.text,
        (await call(who, 'GET', '/api/v1/triage')).text,
        await tool(who, 'get_run', { id: r.runId }),
        await tool(who, 'list_runs', {}),
        await tool(who, 'get_run_logs', { id: r.runId }),
      ];
      for (const t of texts) {
        assert.equal(t.includes(WORDS), false, t.slice(0, 300));
        assert.ok(t.includes(r.runId) || t.includes('inc-') || t.includes('run_content_private'), t.slice(0, 300));
      }
    }
    assert.equal(reads().length, before);
  });

  it('why the factory itself ended a run stays visible', async () => {
    const r = run({ error: FACTORY_REASON });
    assert.equal((await call('dave', 'GET', `/api/v1/runs/${r.runId}`)).body.error, FACTORY_REASON);
    assert.equal((await call('dave', 'GET', '/api/v1/triage')).body.find((i: { id: string }) => i.id === `inc-${r.runId.slice(0, 8)}`).message, FACTORY_REASON);
  });

  it('cancelling a run does not show what it was asked', async () => {
    const r = run({ state: 'WORKING' });
    const out = await call('oper', 'POST', `/api/v1/runs/${r.runId}/cancel`);
    assert.equal(out.status, 200);
    assert.equal(out.body.state, 'CANCELLED');
    onlyMetadata(out.body);
  });

  it('the person who asked sees their run, whichever way they asked, and nothing is recorded', async () => {
    const before = reads().length;
    const viaDiscord = run({ actor: 'token:ingress', requestedBy: { provider: 'discord', id: '42' } });
    const helper = run({ actor: 'agent:ada', caller: undefined, trigger: 'subagent', parentRunId: viaDiscord.runId, parentAgentId: 'ada' });
    for (const r of [run(), viaDiscord, helper]) {
      const got = (await call('alice', 'GET', `/api/v1/runs/${r.runId}`)).body;
      assert.deepEqual([got.input, got.result], [{ text: WORDS }, WORDS]);
      assert.equal((await call('alice', 'GET', `/api/v1/runs/${r.runId}/logs`)).body.lines[0].message, WORDS);
      assert.equal((await call('alice', 'GET', '/api/v1/runs')).body.find((x: Run) => x.runId === r.runId).result, WORDS);
    }
    assert.equal(reads().length, before);
  });

  it('d2.2: the owner still sees everything, and an owner or admin opening another person\'s run is recorded', async () => {
    const r = run();
    for (const [who, action] of [['owner', 'CONVERSATION_READ_BY_OWNER'], ['admin', 'CONVERSATION_READ_BY_ADMIN']] as const) {
      const before = reads().length;
      onlyMetadata((await call(who, 'GET', '/api/v1/runs')).body.find((x: Run) => x.runId === r.runId));
      assert.equal(reads().length, before, 'a list shows metadata and records nothing');
      const got = (await call(who, 'GET', `/api/v1/runs/${r.runId}`)).body;
      assert.deepEqual([got.input, got.result, got.error, got.contentHidden], [{ text: WORDS }, WORDS, WORDS, undefined]);
      assert.equal((await call(who, 'GET', `/api/v1/runs/${r.runId}/logs`)).status, 200);
      const rows = reads().slice(before);
      assert.deepEqual(rows.map((e) => [e.action, e.actor, e.subject, e.runId, e.agentId]), Array(2).fill([action, `token:${who}`, 'token:alice', r.runId, 'ada']));
      assert.equal(JSON.stringify(rows).includes(WORDS), false);
    }
  });

  it('an owner sees their agent\'s own work in the list, unrecorded', async () => {
    const r = run({ actor: 'webhook:ada', trigger: 'webhook', caller: undefined });
    const before = reads().length;
    assert.equal((await call('owner', 'GET', '/api/v1/runs')).body.find((x: Run) => x.runId === r.runId).result, WORDS);
    assert.equal((await call('owner', 'GET', `/api/v1/runs/${r.runId}`)).body.result, WORDS);
    assert.equal(reads().length, before);
    assert.equal((await call('admin', 'GET', '/api/v1/runs')).body.find((x: Run) => x.runId === r.runId).result, WORDS, 'no person speaks in it');
    onlyMetadata((await call('dave', 'GET', `/api/v1/runs/${r.runId}`)).body);
  });

  it('a run two people spoke in is neither one\'s to read alone', async () => {
    const say = (who: 'oper' | 'admin', message: string) => call(who, 'POST', '/api/v1/agents/ada/conversation', { message });
    const first = await say('oper', 'first words');
    assert.equal(first.status, 202, first.text);
    const id = first.body.runId as string;
    assert.ok(JSON.stringify((await call('oper', 'GET', `/api/v1/runs/${id}`)).body.input).includes('first words'));
    state.runs.update(id, { state: 'WORKING' });
    assert.equal((await say('oper', 'more of mine')).body.runId, id);
    assert.equal((await call('oper', 'GET', `/api/v1/runs/${id}`)).body.contentHidden, undefined, 'still one person');
    assert.equal((await say('admin', 'someone else')).body.runId, id);
    onlyMetadata((await call('oper', 'GET', `/api/v1/runs/${id}`)).body);
    const owner = await call('owner', 'GET', `/api/v1/runs/${id}`);
    assert.ok(owner.body.input);
    assert.equal(owner.text.includes('sharedByPeople'), false);
  });

  it('a schedule\'s prompt follows the same rule', async () => {
    const made = await call('admin', 'POST', '/api/v1/schedules', { agentId: 'ada', cron: '0 9 * * *', prompt: WORDS, requestedBy: { kind: 'identity', provider: 'discord', id: '42' } });
    assert.equal(made.status, 200, made.text);
    const listed = async (who: keyof typeof ROLES) => (await call(who, 'GET', '/api/v1/schedules')).body.schedules[0];
    for (const who of ['alice', 'owner', 'admin'] as const) assert.equal((await listed(who)).prompt, WORDS, who);
    for (const who of ['dave', 'oper'] as const) {
      const s = await listed(who);
      assert.deepEqual([s.prompt, s.requestedBy, s.contentHidden, s.cron], [undefined, undefined, true, '0 9 * * *'], who);
    }
  });

  it('E9: a held message is shown to those who may decide it, the owner and the person who asked', async () => {
    const r = run({ state: 'WORKING' });
    const { approval } = state.approvals.hold({ runId: r.runId, agentId: 'ada', route: 'mail', tool: 'POST /send', argsSha256: 'a'.repeat(64), request: { method: 'POST', path: '/send', headers: {}, body: WORDS, bodyEncoding: 'utf8' } });
    const both = async (who: keyof typeof ROLES) => [
      (await call(who, 'GET', '/api/v1/approvals')).body.find((a: { approvalId: string }) => a.approvalId === approval.approvalId),
      (await call(who, 'GET', `/api/v1/approvals/${approval.approvalId}`)).body,
    ];
    for (const who of ['alice', 'owner', 'admin'] as const) for (const a of await both(who)) assert.equal(a.request.body, WORDS, who);
    for (const who of ['dave', 'oper'] as const) {
      for (const a of await both(who)) assert.deepEqual([a.request, a.contentHidden, a.state, a.tool], [undefined, true, 'pending', 'POST /send'], who);
      assert.equal((await tool(who, 'list_approvals', {})).includes(WORDS), false);
    }
  });

  it('TSK-743: keepReply reaches the agent with the wake, and the kept answer is shown only to those the run belongs to', async () => {
    const woke = await call('oper', 'POST', '/api/v1/agents/ada/wake', { input: { event: { type: 'product-saved' }, source: 'product-portal', startKey: 'k', message: 'go', keepReply: true } });
    assert.equal(woke.status, 202, woke.text);
    const id = woke.body.runId as string;
    const token = await runTokens.mint({ runId: id, agentId: 'ada' });
    const asRun = (method: string, what: string, body?: unknown) => fetch(`http://127.0.0.1:${port}/api/v1/runs/${id}/${what}`, {
      method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const { input } = (await (await asRun('GET', 'input')).json()) as { input: Record<string, any> };
    assert.equal(input.keepReply, true);
    assert.ok(input.caller?.actor, 'the runtime sees who woke it');
    assert.deepEqual([input.replyTo, input.turnId, input.factoryKind], [undefined, undefined, undefined]);
    const kept = 'the answer kept for oper';
    const reply = `${kept}\n${'"quoted" '.repeat(10_000)}`;
    const done = await asRun('POST', 'result', { status: 'succeeded', output: { summary: 'handled 1 turn(s)', reply } });
    assert.equal(done.status, 200, await done.text());
    for (const who of ['oper', 'owner', 'admin'] as const) assert.equal((await call(who, 'GET', `/api/v1/runs/${id}`)).body.result.reply, reply, who);
    for (const who of ['alice', 'dave'] as const) {
      onlyMetadata((await call(who, 'GET', `/api/v1/runs/${id}`)).body);
      assert.equal((await call(who, 'GET', '/api/v1/runs?agent=ada')).text.includes(kept), false, who);
    }
    assert.equal(JSON.stringify(state.ledger.query()).includes(kept), false, 'the ledger keeps no answer');
  });
});
