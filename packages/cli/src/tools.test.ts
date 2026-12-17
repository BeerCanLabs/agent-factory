import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TOOLS, ToolArgumentError, redact, toolsFor, trim } from './tools.js';
import { FactoryClient } from './client.js';
import { fakeFactory } from './testing.js';
import { findCommand } from './commands.js';

const names = (roles: string[]) => toolsFor(roles).map((t) => t.spec.name);

describe('§6.17 CL3 the person\'s roles decide what is offered', () => {
  it('CL3 a viewer is offered reads and nothing fleet-wide that changes state', () => {
    const viewer = names(['viewer']);
    for (const n of ['list_agents', 'get_spend', 'factory_metrics', 'list_approvals']) assert.ok(viewer.includes(n), n);
    for (const n of ['set_factory_budgets', 'set_agent_budget', 'retire_agent', 'isolate_agent', 'reset_agent']) assert.ok(!viewer.includes(n), n);
  });

  it('CL3 an admin is offered the budget and lifecycle tools', () => {
    const admin = names(['admin']);
    for (const n of ['set_factory_budgets', 'set_agent_budget', 'pause_agent', 'retire_agent']) assert.ok(admin.includes(n), n);
  });

  it('CL3 an agent-scoped tool is offered to anyone, because an owner holds it on their own agent and the factory decides', () => {
    assert.ok(names(['viewer']).includes('pause_agent'));
  });

  it('CL3 every tool that changes state says so, so the CLI asks first (CL4)', () => {
    const changing = [
      'set_factory_budgets',
      'set_agent_budget',
      'decide_approval',
      'pause_agent',
      'resume_agent',
      'isolate_agent',
      'wake_agent',
      'reset_agent',
      'cancel_run',
      'retire_agent',
      'reinstate_agent',
      'grant_role',
      'revoke_grant',
      'retire_principal',
      'restore_principal',
      'connect_subscription',
      'reconnect_subscription',
      'rename_subscription',
      'set_subscription_cap',
      'discover_subscription_models',
      'add_subscription_model',
      'retire_subscription_model',
      'disconnect_subscription',
      'add_channel',
      'remove_channel',
      'test_channel',
    ];
    for (const t of TOOLS) assert.equal(t.spec.mutating, changing.includes(t.spec.name), t.spec.name);
  });

  it('CL6 offers no tool that supplies or reads a credential, or registers, deploys or purges', () => {
    for (const t of TOOLS) assert.doesNotMatch(t.spec.name, /credential|secret|key|token|purge|deploy|register/, t.spec.name);
  });
});

describe('§6.17 CL4 tools make one factory call as the person', () => {
  it('CL4 set_agent_budget sends the limit and period to the registry route', async () => {
    const f = fakeFactory();
    f.routes.set('PUT /api/v1/registry/agents/donna/budget', (b) => ({ status: 200, body: { ok: true, got: b } }));
    const c = new FactoryClient({ baseUrl: 'https://f.example.com', fetch: f.fetch, credential: async () => 'good-token' });
    const tool = TOOLS.find((t) => t.spec.name === 'set_agent_budget')!;
    const r = await tool.run(c, { id: 'donna', spendLimitUsd: 5, period: 'daily' });
    assert.equal(r.status, 200);
    assert.deepEqual(f.seen.at(-1)?.body, { spendLimitUsd: 5, period: 'daily' });
  });

  it('CL4 refuses malformed arguments before any request', async () => {
    const f = fakeFactory();
    const c = new FactoryClient({ baseUrl: 'https://f.example.com', fetch: f.fetch, credential: async () => 'good-token' });
    const budget = TOOLS.find((t) => t.spec.name === 'set_agent_budget')!;
    await assert.rejects(budget.run(c, { id: '../x', spendLimitUsd: 5, period: 'daily' }), ToolArgumentError);
    await assert.rejects(budget.run(c, { id: 'a', spendLimitUsd: -1, period: 'daily' }), ToolArgumentError);
    await assert.rejects(budget.run(c, { id: 'a', spendLimitUsd: 1, period: 'hourly' }), ToolArgumentError);
    assert.equal(f.seen.length, 0);
  });
});

describe('#1196 list_principals retired flag', () => {
  it('sends includeRetired only when asked, and the --retired flag reaches the route', async () => {
    const f = fakeFactory();
    f.routes.set('GET /api/v1/principals', () => ({ status: 200, body: { principals: [] } }));
    const c = new FactoryClient({ baseUrl: 'https://f.example.com', fetch: f.fetch, credential: async () => 'good-token' });
    const tool = TOOLS.find((t) => t.spec.name === 'list_principals')!;
    await tool.run(c, {});
    assert.equal(f.seen.at(-1)?.path, '/api/v1/principals');
    const args = findCommand('principals')!.parse([], { retired: true } as never);
    await tool.run(c, args);
    assert.equal(f.seen.at(-1)?.path, '/api/v1/principals?includeRetired=true');
  });
});

describe('§6.17 CL6 nothing sensitive reaches the terminal', () => {
  it('CL6 text under a secret-looking name is hidden whatever its container, while counts stay visible', () => {
    const out = redact({ tokens: ['abc'], secrets: { a: 'xyz' }, credentials: [{ v: 's' }], webhookSecret: 'x', inputTokens: 1200, tokensIn: 5, tokenUsage: { in: 3, out: 4 }, apiKey: 123, password: false, note: 'fine', nothing_token: null, empty_secret: '' }) as Record<string, unknown>;
    assert.deepEqual(out, { tokens: '[hidden]', secrets: '[hidden]', credentials: '[hidden]', webhookSecret: '[hidden]', inputTokens: 1200, tokensIn: 5, tokenUsage: { in: 3, out: 4 }, apiKey: 123, password: false, note: 'fine', nothing_token: null, empty_secret: '' });
    assert.doesNotMatch(JSON.stringify(out), /abc|xyz/);
  });

  it('CL6 hides string values under secret-looking names, at any depth, and keeps numbers and credentialMode enum', () => {
    const out = redact({ id: 'a', credentialMode: 'subscription', apiKey: 'sk-123', nested: [{ client_secret: 'x', tokensIn: 5, authorization: 'Bearer y' }], password: 'p' });
    assert.deepEqual(out, { id: 'a', credentialMode: 'subscription', apiKey: '[hidden]', nested: [{ client_secret: '[hidden]', tokensIn: 5, authorization: '[hidden]' }], password: '[hidden]' });
  });

  it('§6.9 M5 subscription tools enforce attestation and cap invariants before calling the factory', async () => {
    const f = fakeFactory();
    const c = new FactoryClient({ baseUrl: 'https://f.example.com', fetch: f.fetch, credential: async () => 'good-token' });
    const connect = TOOLS.find((t) => t.spec.name === 'connect_subscription')!;
    const setCap = TOOLS.find((t) => t.spec.name === 'set_subscription_cap')!;
    const addModel = TOOLS.find((t) => t.spec.name === 'add_subscription_model')!;
    const retireModel = TOOLS.find((t) => t.spec.name === 'retire_subscription_model')!;
    await assert.rejects(connect.run(c, { templateId: 'xai-subscription', subscriberAttested: false }), ToolArgumentError);
    await assert.rejects(setCap.run(c, { id: 'sub_1', cap: 0 }), ToolArgumentError);
    await assert.rejects(addModel.run(c, { id: 'sub_1', name: 'grok-sub', modelId: 'grok-4.6', inputPerMTok: 1 }), ToolArgumentError);
    await assert.rejects(addModel.run(c, { id: 'sub_1', name: '$bad-name', modelId: 'grok-4.6' }), ToolArgumentError);
    await assert.rejects(retireModel.run(c, { id: 'sub_1', model: '$bad-model' }), ToolArgumentError);
    assert.equal(f.seen.length, 0);

    // Names with @ and / are accepted and URL-encoded properly
    await addModel.run(c, { id: 'sub_1', name: 'grok-4.6@dale/sub', modelId: 'grok-4.6' });
    assert.equal(f.seen.length, 1);
    assert.equal(f.seen[0].path, '/api/v1/subscriptions/sub_1/models');
    assert.equal(f.seen[0].method, 'POST');
    assert.equal(f.seen[0].body?.name, 'grok-4.6@dale/sub');

    await retireModel.run(c, { id: 'sub_1', model: 'grok-4.6@dale/sub' });
    assert.equal(f.seen.length, 2);
    assert.equal(f.seen[1].path, '/api/v1/subscriptions/sub_1/models/grok-4.6%40dale%2Fsub');
    assert.equal(f.seen[1].method, 'DELETE');
  });

  it('CL4 trims a long list for the manager and says it did', () => {
    const rows = Array.from({ length: 5000 }, (_, i) => ({ i, pad: 'x'.repeat(50) }));
    const t = trim(rows, 2000) as { truncated: boolean; total: number; shown: number };
    assert.equal(t.truncated, true);
    assert.equal(t.total, 5000);
    assert.ok(t.shown < 5000);
    assert.deepEqual(trim({ a: 1 }), { a: 1 });
  });
});

describe('list_agents hides the factory\'s test fixtures unless asked', () => {
  const rows = [{ id: 'donna' }, { id: 'echo-agent', fixture: true }, { id: 'llm-summarizer', fixture: true }];
  const run = async (args: Record<string, unknown>) => {
    const f = fakeFactory();
    f.routes.set('GET /api/v1/agents', () => ({ status: 200, body: rows }));
    const c = new FactoryClient({ baseUrl: 'https://f.example.com', fetch: f.fetch, credential: async () => 'good-token' });
    return (await TOOLS.find((t) => t.spec.name === 'list_agents')!.run(c, args)).body as Array<{ id: string }>;
  };
  it('leaves fixtures out by default', async () => assert.deepEqual((await run({})).map((a) => a.id), ['donna']));
  it('lists them with includeFixtures', async () => assert.equal((await run({ includeFixtures: true })).length, 3));
});
