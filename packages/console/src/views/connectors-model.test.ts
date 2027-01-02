import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentPolicy, AgentRecord, ConnectorPackageView, SystemSummary } from '../api/types.js';
import {
  addConnectorBody,
  addConnectorSendsSecret,
  connectorAdded,
  grantRoutesFor,
  grantableAgents,
  policyWithGrantedRoutes,
} from './connectors-model.js';

const gmail: ConnectorPackageView = {
  id: 'gmail',
  name: 'Gmail',
  description: 'Read Gmail',
  status: 'ready',
  ingress: null,
  skill: { id: 'gmail', present: true },
  systems: ['google', 'google-oauth', 'google-gmail'],
  setup: ['Grant the agent the google-gmail route.'],
};

const tavily: ConnectorPackageView = {
  id: 'tavily-search',
  name: 'Web search',
  description: 'Search the live web',
  status: 'ready',
  ingress: null,
  skill: { id: 'tavily-search', present: true },
  systems: ['tavily'],
  setup: ['Grant the agent the tavily route.'],
};

const buzz: ConnectorPackageView = {
  id: 'buzz',
  name: 'Buzz',
  description: 'Buzz relay',
  status: 'ready',
  ingress: 'buzz',
  skill: null,
  systems: ['buzz'],
  setup: [],
};

const sys = (id: string, extra: Partial<SystemSummary> & { connection?: string; credential?: { secret: string; header: string }; oauth?: unknown } = {}): SystemSummary => ({
  id,
  name: id,
  kind: 'http',
  upstream: 'https://example.com',
  status: 'approved',
  latestVersion: 1,
  approvedVersion: 1,
  activeDefinition: {
    id,
    name: id,
    kind: 'http',
    upstream: 'https://example.com',
    version: 1,
    status: 'approved',
    proposedBy: 'admin',
    proposedAt: '2026-12-21T00:00:00Z',
    hash: 'h',
    ...(extra.connection ? { connection: extra.connection } : {}),
    ...(extra.credential ? { credential: extra.credential } : {}),
    ...(extra.oauth ? { oauth: extra.oauth as never } : {}),
  },
  versions: [],
  ...extra,
});

const agent = (over: Partial<AgentRecord>): AgentRecord => ({
  id: 'owner-bot',
  name: 'Owner Bot',
  version: '1.0.0',
  state: 'SLEEPING',
  model: 'test',
  ...over,
});

describe('GAP-403 connector console model', () => {
  it('a fresh catalog has not added Gmail or Tavily search', () => {
    assert.equal(connectorAdded(gmail, []), false);
    assert.equal(connectorAdded(tavily, []), false);
    assert.equal(connectorAdded(gmail, [{ id: 'google' }, { id: 'google-oauth' }]), false);
    assert.equal(connectorAdded(gmail, [{ id: 'google' }, { id: 'google-oauth' }, { id: 'google-gmail' }]), true);
    assert.equal(connectorAdded(tavily, [{ id: 'tavily' }]), true);
  });

  it('grant routes are the agent-facing systems, not the OAuth provider records', () => {
    const systems = [
      sys('google', { oauth: { kind: 'oauth-user' } }),
      sys('google-oauth'),
      sys('google-gmail', { connection: 'google' }),
      sys('tavily', { credential: { secret: 'TAVILY_API_KEY', header: 'authorization' } }),
      sys('buzz'),
    ];
    assert.deepEqual(grantRoutesFor(gmail, systems), ['google-gmail']);
    assert.deepEqual(grantRoutesFor(tavily, systems), ['tavily']);
    assert.deepEqual(grantRoutesFor(buzz, systems), ['buzz']);
  });

  it('granting keeps the rest of the policy and does not invent routes', () => {
    const policy: AgentPolicy = { routes: ['models'], models: ['claude-sonnet-4-6'], budgetUsd: { perDay: 5 } };
    const next = policyWithGrantedRoutes(policy, ['tavily']);
    assert.deepEqual(next.routes, ['models', 'tavily']);
    assert.deepEqual(next.models, ['claude-sonnet-4-6']);
    assert.deepEqual(next.budgetUsd, { perDay: 5 });
    assert.deepEqual(policy.routes, ['models']);
  });

  it('only owner-built fleet agents are offered for a grant', () => {
    const list = grantableAgents([
      agent({ id: 'owner-bot' }),
      agent({ id: 'factory-manager', houseStaff: true }),
      agent({ id: 'echo', isBuiltin: true, category: 'builtin' }),
      agent({ id: 'fixture', fixture: true }),
      agent({ id: 'gone', state: 'PURGED' }),
    ]);
    assert.deepEqual(list.map((a) => a.id), ['owner-bot']);
  });

  it('the add body never carries a secret, including for Buzz', () => {
    assert.deepEqual(addConnectorBody('gmail'), {});
    assert.deepEqual(addConnectorBody('tavily-search'), {});
    assert.deepEqual(addConnectorBody('buzz', 'https://relay.example'), { buzzUpstream: 'https://relay.example' });
    assert.equal(addConnectorSendsSecret(addConnectorBody('gmail')), false);
    assert.equal(addConnectorSendsSecret(addConnectorBody('tavily-search')), false);
    assert.equal(addConnectorSendsSecret({ value: 'tvly-secret' }), true);
  });
});
