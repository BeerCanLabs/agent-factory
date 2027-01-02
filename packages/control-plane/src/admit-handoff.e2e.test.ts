// E7-S9 (#1220): admit sets the Manager's handoffAgents to the installed builders; hand-off and hand-back end to end.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { FileConfigBackend, VersionedConfigStore } from '@beercanlabs/factory-registrar';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from './app.js';
import { recordModelProbe } from './model-probe-state.js';
import { DEFAULT_SOUL, AGENT_BUILDER_SOUL, SKILL_BUILDER_SOUL, CHUCK_HANDOFF_SOUL_ADDITION } from './factory-manager-admit.js';
import { FINLEY_SOUL } from './finley-admit.js';

const ADMIN = 'admin-handoff-admit-token';
const MODEL = 'model-one.example.com';
const MANAGER = 'factory-manager';
const KEY = 'handoff-admit-run-token-key-0123456789ab';
const PERSON = 'token:admin';

describe('E7-S9 (#1220): the Manager hands off to the builders and takes the conversation back', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let port = 0;
  let state: FactoryState;
  const tokens = new RunTokens(KEY);

  const call = async (path: string, method = 'POST', token = ADMIN, body: unknown = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: method === 'GET' ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  // The fake model: a run for an agent, with the person as caller, that calls the hand-off tools the way the runtime does.
  const mkRun = async (agentId: string) => {
    const run = state.runs.create({
      agentId, state: 'WORKING', actor: 'test', trigger: 'api',
      caller: { actor: PERSON, channel: 'console', role: 'agent-owner', verified: true },
    } as never);
    return { runId: run.runId, token: await tokens.mint({ runId: run.runId, agentId }) };
  };
  const tool = (r: { runId: string; token: string }, kind: 'handoff' | 'handback', body: unknown = {}) => call(`/api/v1/runs/${r.runId}/${kind}`, 'POST', r.token, body);
  const handoffs = () => ((state.policies.get(MANAGER).handoffAgents ?? []) as string[]);
  const say = (content: string) => call(`/api/v1/agents/${MANAGER}/conversation`, 'POST', ADMIN, { content });

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-admit-handoff-'));
    state = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger: new MemoryLedger(),
      auth: bearerAuth([{ name: 'admin', token: ADMIN, roles: ['admin'] }]),
      version: '0.1.0',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: tokens,
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
      defaultModel: MODEL,
      sharedRuntime: { repo: 'https://github.com/example/agent-factory', commit: 'd'.repeat(40), image: 'registry.example.com/factory-agent-runtime:test' },
    } as unknown as FactoryState;
    state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
    recordModelProbe(state.policies, MODEL, { ok: true, code: 200 });
  });
  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('builders not installed: the Manager has no hand-off, refuses one, and its soul offers to admit them without claiming a hand-off', async () => {
    assert.equal((await call('/api/v1/factory-manager/admit')).status, 200);
    assert.deepEqual(handoffs(), []);
    assert.match(DEFAULT_SOUL, /not installed/);
    assert.match(DEFAULT_SOUL, /offer to admit it/);
    assert.match(DEFAULT_SOUL, /Never claim a hand-off you did not make/);
    const manager = await mkRun(MANAGER);
    const refused = await tool(manager, 'handoff', { to: 'agent-builder', summary: 'build me an agent' });
    assert.equal(refused.status, 403);
    assert.equal(state.ledger.query({}).filter((e) => e.action === 'HANDOFF').length, 0);
  });

  it('admitting the builders sets the Manager handoffAgents, and a second admit adds nothing twice', async () => {
    assert.equal((await call('/api/v1/agent-builder/admit')).status, 200);
    assert.deepEqual(handoffs(), ['agent-builder']);
    assert.equal((await call('/api/v1/skill-builder/admit')).status, 200);
    assert.deepEqual(handoffs(), ['agent-builder', 'skill-builder']);
    assert.equal((await call('/api/v1/agent-builder/admit')).status, 200);
    assert.deepEqual(handoffs(), ['agent-builder', 'skill-builder']);
    assert.equal((await call('/api/v1/factory-manager/admit')).status, 200);
    assert.deepEqual(handoffs(), ['agent-builder', 'skill-builder']);
  });

  it('the builders souls tell them to hand back', () => {
    assert.match(AGENT_BUILDER_SOUL, /handback_conversation/);
    assert.match(SKILL_BUILDER_SOUL, /handback_conversation/);
  });

  it('"build me an agent" routes to the Agent Builder, and the conversation returns to the Manager when it is done', async () => {
    const manager = await mkRun(MANAGER);
    const builder = await mkRun('agent-builder');
    const ho = await tool(manager, 'handoff', { to: 'agent-builder', summary: 'wants to build an agent' });
    assert.equal(ho.status, 200, JSON.stringify(ho.body));
    const turn = await say('build me an agent');
    assert.equal(turn.status < 300, true, JSON.stringify(turn.body));
    const builderSeen = JSON.stringify((await call(`/api/v1/runs/${builder.runId}/mailbox`, 'GET', builder.token)).body);
    assert.match(builderSeen, /wants to build an agent/);
    const managerSeen = JSON.stringify((await call(`/api/v1/runs/${manager.runId}/mailbox`, 'GET', manager.token)).body);
    assert.doesNotMatch(managerSeen, /build me an agent/);

    assert.equal((await tool(builder, 'handback')).status, 200);
    const back = await say('thanks, what next?');
    assert.equal(back.status < 300, true, JSON.stringify(back.body));
    const managerAfter = JSON.stringify((await call(`/api/v1/runs/${manager.runId}/mailbox`, 'GET', manager.token)).body);
    assert.match(managerAfter, /what next/);
    assert.equal(state.ledger.query({}).filter((e) => e.action === 'HANDBACK').length, 1);
  });

  it('an admin-set entry stays when a builder is admitted again', async () => {
    state.policies.set(MANAGER, { ...state.policies.get(MANAGER), handoffAgents: ['agent-builder', 'skill-builder', 'extra-agent'] });
    assert.equal((await call('/api/v1/skill-builder/admit')).status, 200);
    assert.deepEqual(handoffs(), ['agent-builder', 'skill-builder', 'extra-agent']);
  });

  it('a builder admitted before the hand-back line has its soul refreshed on the next admit; an edited soul stays; a removed builder returns on a Manager admit', async () => {
    const hb = 'call handback_conversation';
    const old = AGENT_BUILDER_SOUL.split('\n').filter((l) => !l.includes(hb)).join('\n');
    const cfg = (id: string) => state.configs!.current(id)!;
    await state.configs!.put({ ...cfg('agent-builder'), agent: { ...cfg('agent-builder').agent, soul: old } }, { updatedBy: 'test', reason: 'simulate an older admit', replaces: ['agent'] });
    assert.doesNotMatch(cfg('agent-builder').agent?.soul ?? '', /handback_conversation/);
    assert.equal((await call('/api/v1/agent-builder/admit')).status, 200);
    assert.equal(cfg('agent-builder').agent?.soul, AGENT_BUILDER_SOUL);

    const edited = `${old}\nAn admin line.`;
    await state.configs!.put({ ...cfg('skill-builder'), agent: { ...cfg('skill-builder').agent, soul: edited } }, { updatedBy: 'test', reason: 'admin edit', replaces: ['agent'] });
    assert.equal((await call('/api/v1/skill-builder/admit')).status, 200);
    assert.equal(cfg('skill-builder').agent?.soul, edited);

    state.policies.set(MANAGER, { ...state.policies.get(MANAGER), handoffAgents: ['skill-builder', 'extra-agent'] });
    assert.equal((await call('/api/v1/factory-manager/admit')).status, 200);
    assert.deepEqual(handoffs(), ['skill-builder', 'extra-agent', 'agent-builder']);
  });

  it('GAP-409: admitting Chuck lets the Manager hand budgets, budget approvers, and roles to him, and Chuck hands back', async () => {
    assert.match(DEFAULT_SOUL, /hand budgets, budget approvers, and roles to Chuck Finley/);
    assert.ok(DEFAULT_SOUL.includes(CHUCK_HANDOFF_SOUL_ADDITION));
    assert.match(FINLEY_SOUL, /take over the opening guide for budgets, budget approvers, and roles/);
    assert.match(FINLEY_SOUL, /setup_action/);
    assert.match(FINLEY_SOUL, /get_spend_budgets/);
    assert.match(FINLEY_SOUL, /handback_conversation/);
    assert.equal((await call('/api/v1/finley/admit')).status, 200);
    assert.ok(handoffs().includes('finley'), 'Chuck is on the Manager hand-off list');
    const manager = await mkRun(MANAGER);
    const chuck = await mkRun('finley');
    const ho = await tool(manager, 'handoff', { to: 'finley', summary: 'set budgets, name budget approvers, and grant roles' });
    assert.equal(ho.status, 200, JSON.stringify(ho.body));
    const turn = await say('set a budget for the first agent');
    assert.equal(turn.status < 300, true, JSON.stringify(turn.body));
    const chuckSeen = JSON.stringify((await call(`/api/v1/runs/${chuck.runId}/mailbox`, 'GET', chuck.token)).body);
    assert.match(chuckSeen, /set budgets, name budget approvers, and grant roles/);
    const managerSeen = JSON.stringify((await call(`/api/v1/runs/${manager.runId}/mailbox`, 'GET', manager.token)).body);
    assert.doesNotMatch(managerSeen, /set a budget for the first agent/);
    assert.equal((await tool(chuck, 'handback')).status, 200);
    const back = await say('thanks, what next?');
    assert.equal(back.status < 300, true, JSON.stringify(back.body));
    const managerAfter = JSON.stringify((await call(`/api/v1/runs/${manager.runId}/mailbox`, 'GET', manager.token)).body);
    assert.match(managerAfter, /what next/);
  });
});
