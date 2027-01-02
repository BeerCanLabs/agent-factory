// DESIGN_AUTHORITY.md GAP-087, TSK-099: a characterization of who may call every control-plane route today (the
// privilege census). For each credential (a token for each of the six roles, and none) it asserts whether a request is
// 401, 403 or neither (any other status means the request passed authentication and authorization, whatever the handler
// then says), and on a 403 which role the answer names. It passes before and after routes ask the Bouncer.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth, RunTokens, type Role } from '@beercanlabs/factory-auth';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { GroupStore } from '@beercanlabs/factory-registrar';
import { createFactoryServer, type FactoryState } from './app.js';
import { createInspector } from '@beercanlabs/factory-inspector';
import { attachEventStream } from './stream.js';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { McpOAuthStore } from './mcp-oauth.js';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createTreasury } from './spend.js';

const ROLES: Role[] = ['viewer', 'operator', 'approver', 'ingest', 'gatekeeper-egress', 'gatekeeper-ingress', 'admin'];
const TOKEN = (r: Role) => `${r}-route-privileges-e2e`;
type Credential = Role | 'none';
const CREDENTIALS: Credential[] = ['none', ...ROLES];

// The old rule (`hasRole` in auth), copied: this file must not depend on it, because it is deleted later.
function oldHasRole(roles: Role[], role: Role): boolean {
  if (roles.includes('admin') || roles.includes(role)) return true;
  if (role === 'viewer') return roles.includes('operator') || roles.includes('approver');
  if (role === 'ingest') return roles.includes('gatekeeper-egress');
  return false;
}

type RouteRow = {
  method: string;
  path: string;
  /** The privilege the route asks the Bouncer for (the census). */
  privilege: string;
  /** The role the route names today. */
  role: Role;
  /** A role the route asks for first, before `role` (the schedule routes ask for a viewer, then for an operator). */
  firstRole?: Role;
  /** Held by its role alone (the row's `role`, a service role): an admin gets a 403 after authentication. */
  exclusive?: boolean;
  /** An exclusive privilege that a second service role also holds (TSK-387: `buzz.sign` is the ingress's and the egress's). */
  alsoExclusive?: Role;
  /** Asked after `role`, and held by this service role alone: no single-role credential passes, so the credentials that pass `role` are named this role. The requester.e2e test covers the credential that passes both. */
  thenExclusive?: Role;
  body?: unknown;
  /** S4, D27: a second role that also passes (the approver admits content through `content.admit`). */
  alsoRole?: Role;
};

// Asked outside a row: the WebSocket upgrade and the ledger's attestation of the run as the actor.
const WEBSOCKET = { privilege: 'events.subscribe', role: 'viewer' as Role };
const ATTESTATION = { privilege: 'ledger.attest-run-actor', role: 'gatekeeper-egress' as Role };

const SKILL = 'x';
const ROUTES: RouteRow[] = [
  // viewer
  { method: 'GET', path: '/api/v1/ready-pool', privilege: 'agents.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/runtime', privilege: 'agents.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/agents', privilege: 'agents.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/registry/agents', privilege: 'agents.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/registry/agents/castle', privilege: 'agents.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/registry/subagents', privilege: 'agents.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/registry/subagents/nope', privilege: 'agents.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/agents/castle/policy', privilege: 'policy.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/agents/castle/models', privilege: 'agents.models.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/agents/castle/roles', privilege: 'agents.roles.read', role: 'admin' },
  { method: 'POST', path: '/api/v1/agents', privilege: 'agents.create', role: 'operator', body: {} },
  { method: 'POST', path: '/api/v1/agents/import', privilege: 'agents.create', role: 'operator', body: {} },
  { method: 'GET', path: '/api/v1/agents/castle/bundle', privilege: 'config.export.agent', role: 'admin' },
  { method: 'GET', path: '/api/v1/agents/castle/settings', privilege: 'agents.settings.read', role: 'admin' },
  { method: 'POST', path: '/api/v1/agents/castle/memory/turns', privilege: 'agents.memory.append', role: 'admin', body: { speaker: 'user:dale', source: 'reachy-edge', turns: [{ role: 'user', content: 'hi' }] } },
  { method: 'GET', path: '/api/v1/agents/castle/memory/summary', privilege: 'agents.memory.read', role: 'admin' },
  { method: 'GET', path: '/api/v1/agents/castle/role-assignments', privilege: 'agents.roles.assign', role: 'admin' },
  { method: 'PUT', path: '/api/v1/agents/castle/role-assignments/discord/1', privilege: 'agents.roles.assign', role: 'admin', body: { roles: [] } },
  { method: 'PUT', path: '/api/v1/agents/castle/settings', privilege: 'agents.settings.set', role: 'admin', body: {} },
  { method: 'PUT', path: '/api/v1/agents/castle/name', privilege: 'agents.settings.set', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/agents/castle/convert', privilege: 'agents.settings.set', role: 'admin', body: {} },
  { method: 'GET', path: '/api/v1/agents/castle/config', privilege: 'config.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/agents/castle/config/history', privilege: 'config.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/agents/castle/config/versions/1', privilege: 'config.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/runs', privilege: 'runs.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/runs/nope', privilege: 'runs.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/runs/nope/logs', privilege: 'runs.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/registry/agents/nope/builds', privilege: 'agents.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/registry/agents/nope/builds/missing', privilege: 'agents.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/registry/agents/nope/identity', privilege: 'agents.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/ledger', privilege: 'ledger.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/ledger/verify', privilege: 'ledger.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/auth/legacy-credentials', privilege: 'ledger.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/egress/undeclared-actions', privilege: 'policy.set', role: 'admin' },
  { method: 'GET', path: '/api/v1/agents/castle/action-grants', privilege: 'policy.read', role: 'viewer' },
  { method: 'PUT', path: '/api/v1/agents/nope/action-grants', privilege: 'policy.set', role: 'admin', body: {} },
  { method: 'GET', path: '/api/v1/models', privilege: 'models.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/models/probe', privilege: 'models.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/metrics', privilege: 'metrics.read', role: 'viewer' },
  { method: 'GET', path: '/metrics', privilege: 'metrics.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/triage', privilege: 'triage.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/spend', privilege: 'spend.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/spend/report', privilege: 'spend.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/spend/work', privilege: 'spend.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/spend/compute', privilege: 'spend.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/spend/budgets', privilege: 'spend.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/approvals', privilege: 'approvals.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/approvals/nope', privilege: 'approvals.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/agents/castle/holds/plan-budget', privilege: 'approvals.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/fleet/state', privilege: 'agents.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/me/unread', privilege: 'agents.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/skills', privilege: 'skills.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/skills/defaults', privilege: 'skills.read', role: 'viewer' },
  { method: 'PUT', path: '/api/v1/skills/defaults', privilege: 'skills.defaults.set', role: 'admin', body: { skills: [] } },
  { method: 'GET', path: `/api/v1/skills/${SKILL}`, privilege: 'skills.read', role: 'viewer' },
  { method: 'GET', path: `/api/v1/skills/${SKILL}/versions/1`, privilege: 'skills.read', role: 'viewer' },
  { method: 'POST', path: '/api/v1/registry/skills', privilege: 'skills.register', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/registry/skills', privilege: 'skills.version.add', role: 'admin', body: {} },
  { method: 'GET', path: `/api/v1/skills/${SKILL}/adopters`, privilege: 'skills.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/agents/castle/skills', privilege: 'config.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/connectors', privilege: 'systems.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/connectors/gmail', privilege: 'systems.read', role: 'viewer' },
  { method: 'POST', path: '/api/v1/connectors/gmail/add', privilege: 'systems.decide', role: 'admin', body: {} },
  { method: 'GET', path: '/api/v1/systems', privilege: 'systems.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/systems/nope', privilege: 'systems.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/system-templates', privilege: 'systems.decide', role: 'admin' },
  { method: 'POST', path: '/api/v1/systems', privilege: 'systems.propose', role: 'viewer', body: {} },
  { method: 'GET', path: '/api/v1/connections/castle', privilege: 'connections.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/keymaster/providers/p/client', privilege: 'credentials.provider.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/schedules', privilege: 'schedules.read', role: 'viewer' },
  { method: 'POST', path: '/mcp', privilege: 'mcp.use', role: 'viewer', body: { jsonrpc: '2.0', id: 1, method: 'ping' } },
  { method: 'POST', path: '/mcp/readonly', privilege: 'mcp.use', role: 'viewer', body: { jsonrpc: '2.0', id: 1, method: 'ping' } },
  { method: 'POST', path: '/mcp/x/all', privilege: 'mcp.use', role: 'viewer', body: { jsonrpc: '2.0', id: 1, method: 'ping' } },
  { method: 'GET', path: '/api/v1/mcp/confirm/c1', privilege: 'mcp.use', role: 'viewer' },
  { method: 'POST', path: '/api/v1/mcp/confirm/c1', privilege: 'mcp.use', role: 'viewer', body: {} },
  { method: 'GET', path: '/api/v1/mcp/handoff/h1', privilege: 'mcp.use', role: 'viewer' },
  { method: 'POST', path: '/api/v1/mcp/handoff/h1', privilege: 'mcp.use', role: 'viewer', body: {} },
  // operator
  { method: 'POST', path: '/api/v1/agents/nope/runs', privilege: 'agents.wake', role: 'operator', body: {} },
  { method: 'POST', path: '/api/v1/ingress/approval-prompts', privilege: 'approvals.channel', role: 'gatekeeper-ingress', exclusive: true, body: {} },
  { method: 'POST', path: '/api/v1/ingress/approvals/nope/asked', privilege: 'approvals.channel', role: 'gatekeeper-ingress', exclusive: true, body: {} },
  { method: 'POST', path: '/api/v1/ingress/approvals/decision', privilege: 'approvals.channel', role: 'gatekeeper-ingress', exclusive: true, body: {} },
  { method: 'GET', path: '/api/v1/gatekeeper/buzz/pubkey/nope', privilege: 'buzz.sign', role: 'gatekeeper-egress', exclusive: true, alsoExclusive: 'gatekeeper-ingress' },
  { method: 'POST', path: '/api/v1/gatekeeper/buzz/sign', privilege: 'buzz.sign', role: 'gatekeeper-egress', exclusive: true, alsoExclusive: 'gatekeeper-ingress', body: {} },
  { method: 'GET', path: `/api/v1/gatekeeper/buzz/links/${'a'.repeat(64)}`, privilege: 'buzz.sign', role: 'gatekeeper-egress', exclusive: true, alsoExclusive: 'gatekeeper-ingress' },
  { method: 'POST', path: '/api/v1/agents/nope/buzz/provision', privilege: 'buzz.provision', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/agents/nope/wake', privilege: 'agents.wake', role: 'operator', body: {} },
  { method: 'POST', path: '/api/v1/agents/nope/pause', privilege: 'agents.pause', role: 'operator', body: {} },
  { method: 'POST', path: '/api/v1/agents/nope/resume', privilege: 'agents.resume', role: 'operator', body: {} },
  { method: 'POST', path: '/api/v1/agents/nope/reset', privilege: 'agents.reset', role: 'operator', body: {} },
  { method: 'POST', path: '/api/v1/agents/nope/isolate', privilege: 'agents.isolate', role: 'operator', body: {} },
  { method: 'POST', path: '/api/v1/agents/nope/updates/check', privilege: 'agents.update.read', role: 'operator', body: {} },
  { method: 'POST', path: '/api/v1/agents/nope/updates/install', privilege: 'agents.update.install', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/runs/nope/cancel', privilege: 'runs.cancel', role: 'operator', body: {} },
  { method: 'POST', path: '/api/v1/agents/nope/conversation', privilege: 'agents.converse', role: 'operator', body: {} },
  { method: 'GET', path: '/api/v1/agents/nope/replies', privilege: 'agents.converse', role: 'operator' },
  { method: 'POST', path: '/api/v1/agents/nope/handback', privilege: 'agents.converse', role: 'operator', body: {} },
  { method: 'GET', path: '/api/v1/agents/nope/pending-actions', privilege: 'agents.converse', role: 'operator' },
  { method: 'POST', path: '/api/v1/agents/nope/pending-actions/pa_nope', privilege: 'agents.converse', role: 'operator', body: { decision: 'confirm' } },
  { method: 'POST', path: '/api/v1/agents/nope/conversation-requests', privilege: 'agents.converse', role: 'operator', body: {} },
  { method: 'POST', path: '/mcp/agents/castle', privilege: 'agents.converse', role: 'operator', body: { jsonrpc: '2.0', id: 1, method: 'ping' } },
  { method: 'POST', path: '/api/v1/agents/nope/conversation-requests', privilege: 'conversations.read-others', role: 'admin', firstRole: 'operator', body: { op: 'list', subject: 'cloudflare:someone@example.com' } },
  { method: 'POST', path: '/api/v1/agents/nope/wake', privilege: 'runs.attest-requester', role: 'operator', thenExclusive: 'gatekeeper-ingress', body: { requestedBy: { provider: 'discord', id: '1' } } },
  { method: 'POST', path: '/api/v1/schedules', privilege: 'schedules.write', role: 'operator', firstRole: 'viewer', body: {} },
  { method: 'PATCH', path: '/api/v1/schedules/nope', privilege: 'schedules.write', role: 'operator', firstRole: 'viewer', body: {} },
  { method: 'PUT', path: '/api/v1/schedules/nope', privilege: 'schedules.write', role: 'operator', firstRole: 'viewer', body: {} },
  { method: 'DELETE', path: '/api/v1/schedules/nope', privilege: 'schedules.write', role: 'operator', firstRole: 'viewer' },
  { method: 'POST', path: '/api/v1/schedules/nope/run', privilege: 'schedules.write', role: 'operator', firstRole: 'viewer' },
  // approver
  { method: 'GET', path: '/api/v1/submissions', privilege: 'content.submit', role: 'viewer' },
  { method: 'GET', path: '/api/v1/submissions/nope', privilege: 'content.submit', role: 'viewer' },
  { method: 'GET', path: '/api/v1/submissions/interview', privilege: 'content.submit', role: 'viewer' },
  { method: 'POST', path: '/api/v1/submissions/nope/admit', privilege: 'content.admit', role: 'approver', body: {} },
  { method: 'PUT', path: '/api/v1/budget/submissions/nope', privilege: 'budget.allocate', role: 'admin', body: { budgetUsd: { perDay: 1 } } },
  { method: 'PUT', path: '/api/v1/budget/agents/castle', privilege: 'budget.allocate', role: 'admin', body: { budgetUsd: { perDay: 1 } } },
  { method: 'POST', path: '/api/v1/approvals/nope', privilege: 'approvals.decide', role: 'admin', body: { decision: 'approved' } },
  { method: 'GET', path: '/api/v1/subscriptions', privilege: 'subscriptions.own', role: 'viewer' },
  { method: 'GET', path: '/api/v1/subscriptions?scope=factory', privilege: 'subscriptions.read', role: 'admin' },
  { method: 'GET', path: '/api/v1/subscriptions/spend', privilege: 'subscriptions.own', role: 'viewer' },
  { method: 'POST', path: '/api/v1/subscriptions', privilege: 'subscriptions.own', role: 'viewer', body: {} },
  { method: 'POST', path: '/api/v1/subscriptions', privilege: 'subscriptions.manage', role: 'admin', firstRole: 'viewer', body: { scope: 'factory' } },
  { method: 'POST', path: '/api/v1/subscriptions/connect', privilege: 'subscriptions.own', role: 'viewer', body: {} },
  { method: 'POST', path: '/api/v1/subscriptions/connect', privilege: 'subscriptions.manage', role: 'admin', firstRole: 'viewer', body: { scope: 'factory' } },
  { method: 'GET', path: '/api/v1/subscriptions/sign-ins/nope', privilege: 'subscriptions.own', role: 'viewer' },
  { method: 'POST', path: '/api/v1/subscriptions/nope/reconnect', privilege: 'subscriptions.own', role: 'viewer', body: {} },
  { method: 'POST', path: '/api/v1/subscriptions/nope/discover', privilege: 'subscriptions.own', role: 'viewer', body: {} },
  { method: 'POST', path: '/api/v1/subscriptions/nope/models', privilege: 'subscriptions.own', role: 'viewer', body: {} },
  { method: 'DELETE', path: '/api/v1/subscriptions/nope/models/m', privilege: 'subscriptions.own', role: 'viewer' },
  { method: 'POST', path: '/api/v1/models/admit', privilege: 'subscriptions.own', role: 'viewer', body: { credentialMode: 'subscription', connection: 'sub_nope', name: 'm', id: 'i' } },
  { method: 'PATCH', path: '/api/v1/subscriptions/nope', privilege: 'subscriptions.own', role: 'viewer', body: {} },
  { method: 'POST', path: '/api/v1/subscriptions/nope/rename', privilege: 'subscriptions.own', role: 'viewer', body: {} },
  { method: 'DELETE', path: '/api/v1/subscriptions/nope', privilege: 'subscriptions.own', role: 'viewer' },
  // ingest
  { method: 'POST', path: '/api/v1/ledger', privilege: 'ledger.ingest', role: 'ingest', body: {} },
  // gatekeeper-egress
  { method: 'GET', path: '/api/v1/gatekeeper-egress/runs/nope', privilege: 'egress.run.read', role: 'gatekeeper-egress' },
  { method: 'POST', path: '/api/v1/gatekeeper-egress/approvals', privilege: 'egress.approvals.request', role: 'gatekeeper-egress', body: {} },
  { method: 'POST', path: '/api/v1/gatekeeper-egress/holds', privilege: 'egress.holds.create', role: 'gatekeeper-egress', body: {} },
  { method: 'POST', path: '/api/v1/gatekeeper-egress/approvals/nope/consume', privilege: 'egress.approvals.consume', role: 'gatekeeper-egress', body: {} },
  { method: 'POST', path: '/api/v1/gatekeeper-egress/keymaster/checkout', privilege: 'egress.keymaster.checkout', role: 'gatekeeper-egress', exclusive: true, body: {} },
  { method: 'POST', path: '/api/v1/gatekeeper-egress/progress', privilege: 'egress.progress.report', role: 'gatekeeper-egress', body: {} },
  { method: 'GET', path: '/api/v1/gatekeeper-egress/routes', privilege: 'egress.routes.read', role: 'gatekeeper-egress' },
  { method: 'GET', path: '/api/v1/models/internal/catalog', privilege: 'egress.models.read', role: 'gatekeeper-egress' },
  { method: 'POST', path: '/api/v1/gatekeeper-egress/connections/token', privilege: 'egress.connections.token', role: 'gatekeeper-egress', exclusive: true, body: {} },
  { method: 'POST', path: '/api/v1/gatekeeper-egress/subscriptions/token', privilege: 'egress.connections.token', role: 'gatekeeper-egress', exclusive: true, body: {} },
  { method: 'GET', path: '/api/v1/gatekeeper-egress/subscription-windows', privilege: 'egress.subscription-windows.read', role: 'gatekeeper-egress', exclusive: true },
  { method: 'PUT', path: '/api/v1/gatekeeper-egress/subscription-windows/nope', privilege: 'egress.subscription-windows.write', role: 'gatekeeper-egress', exclusive: true, body: {} },
  { method: 'POST', path: '/api/v1/gatekeeper-egress/runs/nope/failover', privilege: 'egress.models.failover', role: 'gatekeeper-egress', exclusive: true, body: {} },
  { method: 'POST', path: '/api/v1/gatekeeper-egress/addons/assertion', privilege: 'egress.addons.assertion', role: 'gatekeeper-egress', exclusive: true, body: {} },
  // admin
  { method: 'PUT', path: '/api/v1/ready-pool', privilege: 'runtime.set', role: 'admin', body: {} },
  { method: 'PUT', path: '/api/v1/runtime', privilege: 'runtime.set', role: 'admin', body: {} },
  { method: 'PUT', path: '/api/v1/fleet/state', privilege: 'fleet.state.set', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/registry/agents', privilege: 'registry.register', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/registry/subagents', privilege: 'registry.register', role: 'admin', body: {} },
  { method: 'GET', path: '/api/v1/addons', privilege: 'addons.read', role: 'admin' },
  { method: 'GET', path: '/api/v1/addons/nope', privilege: 'addons.read', role: 'admin' },
  { method: 'PUT', path: '/api/v1/addons/nope', privilege: 'addons.manage', role: 'admin', body: {} },
  { method: 'DELETE', path: '/api/v1/addons/nope', privilege: 'addons.manage', role: 'admin' },
  { method: 'PUT', path: '/api/v1/addons/nope/setup-approval', privilege: 'policy.set', role: 'admin', body: {} },
  { method: 'DELETE', path: '/api/v1/addons/nope/setup-approval', privilege: 'policy.set', role: 'admin' },
  { method: 'POST', path: '/api/v1/addons/nope/setup-approval/resume', privilege: 'policy.set', role: 'admin' },
  { method: 'PUT', path: '/api/v1/registry/subagents/x/models', privilege: 'registry.register', role: 'admin', body: {} },
  { method: 'PUT', path: '/api/v1/registry/agents/nope/budget', privilege: 'registry.budget.set', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/registry/agents/nope/retire', privilege: 'registry.retire', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/registry/agents/nope/reinstate', privilege: 'registry.reinstate', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/registry/agents/nope/purge', privilege: 'registry.purge', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/registry/agents/nope/deploy', privilege: 'registry.deploy', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/registry/agents/nope/identity/reconcile', privilege: 'registry.deploy', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/registry/agents/nope/model', privilege: 'registry.model.set', role: 'admin', body: {} },
  { method: 'PUT', path: '/api/v1/registry/agents/nope/model', privilege: 'registry.model.set', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/registry/agents/nope/models/approve', privilege: 'registry.model.set', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/models/scan', privilege: 'models.manage', role: 'admin', body: { vendorId: 'openai' } },
  { method: 'GET', path: '/api/v1/models/cloud-providers', privilege: 'models.manage', role: 'admin' },
  { method: 'POST', path: '/api/v1/models/cloud-scan', privilege: 'models.manage', role: 'admin', body: { provider: 'vertex' } },
  { method: 'POST', path: '/api/v1/models/probe', privilege: 'models.manage', role: 'admin', body: { model: 'claude-haiku-4-5', kind: 'json' } },
  { method: 'GET', path: '/api/v1/first-run/steps', privilege: 'policy.budget.read', role: 'admin' },
  { method: 'POST', path: '/api/v1/factory-manager/admit', privilege: 'registry.register', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/agent-builder/admit', privilege: 'registry.register', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/skill-builder/admit', privilege: 'registry.register', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/finley/admit', privilege: 'registry.register', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/models/admit', privilege: 'models.manage', role: 'admin', body: { name: 'm', provider: 'p', id: 'i' } },
  { method: 'PUT', path: '/api/v1/models/m/pricing', privilege: 'models.manage', role: 'admin', body: { price: { inputPerMTok: 1, outputPerMTok: 2 } } },
  { method: 'DELETE', path: '/api/v1/models/m', privilege: 'models.manage', role: 'admin' },
  { method: 'GET', path: '/api/v1/models/providers', privilege: 'models.read', role: 'viewer' },
  { method: 'GET', path: '/api/v1/models/providers/vendor:openai', privilege: 'models.manage', role: 'admin' },
  { method: 'POST', path: '/api/v1/models/providers/vendor:openai/models', privilege: 'models.manage', role: 'admin', body: { add: [] } },
  { method: 'DELETE', path: '/api/v1/models/providers/vendor:openai', privilege: 'models.manage', role: 'admin', body: { replacements: {} } },
  { method: 'GET', path: '/api/v1/models/m/retire-preview', privilege: 'models.manage', role: 'admin' },
  { method: 'PUT', path: '/api/v1/models/default', privilege: 'models.manage', role: 'admin', body: { model: 'm' } },
  { method: 'GET', path: '/api/v1/model-access', privilege: 'models.manage', role: 'admin' },
  { method: 'PUT', path: '/api/v1/models/m/restricted', privilege: 'models.manage', role: 'admin', body: { restricted: true } },
  { method: 'GET', path: '/api/v1/agents/castle/model-access', privilege: 'agents.models.read', role: 'viewer' },
  { method: 'POST', path: '/api/v1/agents/nope/model-access', privilege: 'agents.models.set', role: 'admin', body: {} },
  { method: 'DELETE', path: '/api/v1/agents/nope/model-access/m', privilege: 'models.manage', role: 'admin' },
  { method: 'PUT', path: '/api/v1/agents/nope/policy', privilege: 'policy.set', role: 'admin', body: {} },
  { method: 'PUT', path: '/api/v1/agents/nope/models', privilege: 'agents.models.set', role: 'admin', body: {} },
  { method: 'GET', path: '/api/v1/policies/budget', privilege: 'policy.budget.read', role: 'admin' },
  { method: 'PUT', path: '/api/v1/policies/budget', privilege: 'policy.budget.set', role: 'admin', body: {} },
  { method: 'PUT', path: '/api/v1/spend/budgets', privilege: 'spend.budget.set', role: 'admin', body: { totalMonthUsd: 300 } },
  { method: 'GET', path: '/api/v1/config/export', privilege: 'config.export', role: 'admin' },
  { method: 'POST', path: '/api/v1/config/import', privilege: 'config.import', role: 'admin', body: { exportedAt: '2026-01-01T00:00:00.000Z', store: 'x', agents: [] } },
  { method: 'GET', path: '/api/v1/identity-links', privilege: 'identity.links.read', role: 'admin' },
  { method: 'PUT', path: '/api/v1/identity-links/discord/1', privilege: 'identity.links.set', role: 'admin', body: { actor: 'token:x' } },
  { method: 'PUT', path: '/api/v1/identity-links/slack/U1', privilege: 'identity.links.set', role: 'admin', body: { principalName: 'Dale' } },
  { method: 'DELETE', path: '/api/v1/identity-links/discord/1', privilege: 'identity.links.set', role: 'admin' },
  { method: 'GET', path: '/api/v1/channels', privilege: 'identity.links.read', role: 'admin' },
  { method: 'POST', path: '/api/v1/channels', privilege: 'identity.links.set', role: 'admin', body: { kind: 'slack', displayName: 'Ops', credentialRef: 'NOT_STORED' } },
  { method: 'DELETE', path: '/api/v1/channels/slack-ops', privilege: 'identity.links.set', role: 'admin' },
  { method: 'POST', path: '/api/v1/channels/slack-ops/test', privilege: 'identity.links.set', role: 'admin', body: {} },
  { method: 'GET', path: '/api/v1/me/tour', privilege: 'identity.self', role: 'viewer' },
  { method: 'GET', path: '/api/v1/me/sign-in-context', privilege: 'identity.self', role: 'viewer' },
  { method: 'PUT', path: '/api/v1/me/tour', privilege: 'identity.self', role: 'viewer', body: { welcome: true } },
  { method: 'GET', path: '/api/v1/me/identities', privilege: 'identity.self', role: 'viewer' },
  { method: 'POST', path: '/api/v1/me/identities', privilege: 'identity.self', role: 'viewer', body: { provider: 'discord', id: '1' } },
  { method: 'DELETE', path: '/api/v1/me/identities/discord/1', privilege: 'identity.self', role: 'viewer' },
  { method: 'GET', path: '/api/v1/config/export?agent=castle', privilege: 'config.export.agent', role: 'admin' },
  { method: 'PUT', path: '/api/v1/agents/nope/owners', privilege: 'agents.owners.set', role: 'admin', body: {} },
  { method: 'GET', path: '/api/v1/keymaster/outstanding', privilege: 'credentials.outstanding.read', role: 'admin' },
  { method: 'GET', path: '/api/v1/keymaster/platform/credentials', privilege: 'credentials.platform.read', role: 'admin' },
  { method: 'POST', path: '/api/v1/keymaster/platform/credentials/n', privilege: 'credentials.platform.set', role: 'admin', body: {} },
  { method: 'PUT', path: '/api/v1/keymaster/platform/credentials/n', privilege: 'credentials.platform.set', role: 'admin', body: {} },
  { method: 'GET', path: '/api/v1/keymaster/agents/castle/credentials', privilege: 'credentials.agent.read', role: 'admin' },
  { method: 'POST', path: '/api/v1/keymaster/agents/castle/credentials/n', privilege: 'credentials.agent.set', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/keymaster/agents/castle/github-app/start', privilege: 'credentials.agent.set', role: 'admin', body: {} },
  { method: 'GET', path: '/api/v1/keymaster/agents/castle/discord-app', privilege: 'credentials.agent.read', role: 'admin' },
  { method: 'GET', path: '/api/v1/keymaster/agents/castle/app-setup', privilege: 'credentials.agent.read', role: 'admin' },
  { method: 'POST', path: '/api/v1/keymaster/agents/castle/app-setup/p/s', privilege: 'credentials.agent.set', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/keymaster/agents/castle/discord-app/token', privilege: 'credentials.agent.set', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/keymaster/agents/castle/github-app/installations', privilege: 'credentials.agent.set', role: 'admin', body: {} },
  { method: 'GET', path: '/api/v1/keymaster/github-registration-app', privilege: 'credentials.provider.read', role: 'viewer' },
  { method: 'POST', path: '/api/v1/keymaster/github-registration-app/start', privilege: 'credentials.provider.set', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/keymaster/github-registration-app/conversions', privilege: 'credentials.provider.set', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/keymaster/github-app/conversions', privilege: 'credentials.agent.set', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/keymaster/agents/castle/github-app/link', privilege: 'credentials.agent.set', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/gatekeeper-egress/github-app/token', privilege: 'egress.connections.token', role: 'gatekeeper-egress', exclusive: true, body: {} },
  { method: 'PUT', path: '/api/v1/keymaster/agents/castle/credentials/n', privilege: 'credentials.agent.set', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/keymaster/providers/p/client', privilege: 'credentials.provider.set', role: 'admin', body: {} },
  { method: 'GET', path: '/api/v1/connections/castle/p/start', privilege: 'connections.start', role: 'admin' },
  { method: 'POST', path: '/api/v1/connections/castle/p/import', privilege: 'connections.import', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/systems/nope/approve', privilege: 'systems.decide', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/systems/nope/reject', privilege: 'systems.decide', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/systems/from-template', privilege: 'systems.decide', role: 'admin', body: {} },
  { method: 'POST', path: `/api/v1/registry/skills/${SKILL}/versions/1/approve`, privilege: 'skills.decide', role: 'admin', alsoRole: 'approver', body: {} },
  // S4, D27: content admission; denials name admin because the route falls back to `skills.decide`.
  { method: 'POST', path: `/api/v1/registry/skills/${SKILL}/versions/1/approve`, privilege: 'content.admit', role: 'admin', alsoRole: 'approver', body: {} },
  { method: 'POST', path: `/api/v1/registry/skills/${SKILL}/versions/1/reject`, privilege: 'skills.decide', role: 'admin', alsoRole: 'approver', body: {} },
  // CF5: asked instead of `skills.decide` for a version private to an agent; an unknown version asks for the admin one first.
  { method: 'POST', path: `/api/v1/registry/skills/${SKILL}/versions/1/approve`, privilege: 'skills.decide.private', role: 'admin', alsoRole: 'approver', body: {} },
  { method: 'POST', path: `/api/v1/registry/skills/${SKILL}/versions/1/checks`, privilege: 'skills.checks.run', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/agents/castle/skills', privilege: 'skills.adopt.request', role: 'admin', body: {} },
  { method: 'PATCH', path: `/api/v1/agents/castle/skills/${SKILL}`, privilege: 'skills.adopt.request', role: 'admin', body: {} },
  { method: 'PUT', path: `/api/v1/agents/castle/skills/${SKILL}/holds`, privilege: 'skills.adopt.request', role: 'admin', body: {} },
  { method: 'PATCH', path: `/api/v1/agents/castle/skills/${SKILL}/holds`, privilege: 'skills.adopt.request', role: 'admin', body: {} },
  { method: 'DELETE', path: `/api/v1/agents/castle/skills/${SKILL}`, privilege: 'skills.adopt.remove', role: 'admin' },
  { method: 'POST', path: `/api/v1/agents/castle/skills/${SKILL}/adoption/approve`, privilege: 'skills.adopt.decide', role: 'admin', body: {} },
  { method: 'POST', path: `/api/v1/agents/castle/skills/${SKILL}/adoption/reject`, privilege: 'skills.adopt.decide', role: 'admin', body: {} },
  { method: 'POST', path: `/api/v1/registry/skills/${SKILL}/retire`, privilege: 'skills.retire', role: 'admin', body: {} },
  { method: 'GET', path: `/api/v1/skills/${SKILL}/training`, privilege: 'skills.training.run', role: 'admin' },
  { method: 'PUT', path: `/api/v1/skills/${SKILL}/training-account`, privilege: 'skills.training.fund', role: 'admin', body: {} },
  { method: 'PUT', path: `/api/v1/skills/${SKILL}/training-baseline`, privilege: 'skills.training.run', role: 'admin', body: {} },
  { method: 'POST', path: `/api/v1/skills/${SKILL}/training-runs`, privilege: 'skills.training.run', role: 'admin', body: {} },
  { method: 'POST', path: `/api/v1/skills/${SKILL}/training-recommendation`, privilege: 'skills.training.run', role: 'admin', body: {} },
  // TSK-277 (Slice 3a): Groups management (A8, A10)
  { method: 'GET', path: '/api/v1/groups', privilege: 'groups.manage', role: 'admin' },
  { method: 'POST', path: '/api/v1/groups', privilege: 'groups.manage', role: 'admin', body: {} },
  { method: 'GET', path: '/api/v1/groups/nope', privilege: 'groups.manage', role: 'admin' },
  { method: 'PUT', path: '/api/v1/groups/nope', privilege: 'groups.manage', role: 'admin', body: {} },
  { method: 'DELETE', path: '/api/v1/groups/nope', privilege: 'groups.manage', role: 'admin' },
  { method: 'POST', path: '/api/v1/groups/nope/members', privilege: 'groups.manage', role: 'admin', body: {} },
  { method: 'DELETE', path: '/api/v1/groups/nope/members', privilege: 'groups.manage', role: 'admin', body: {} },
  // RT9: teams
  { method: 'GET', path: '/api/v1/teams', privilege: 'groups.manage', role: 'admin' },
  { method: 'POST', path: '/api/v1/teams', privilege: 'groups.manage', role: 'admin', body: {} },
  { method: 'GET', path: '/api/v1/teams/nope', privilege: 'groups.manage', role: 'admin' },
  { method: 'PUT', path: '/api/v1/teams/nope', privilege: 'groups.manage', role: 'admin', body: {} },
  { method: 'DELETE', path: '/api/v1/teams/nope', privilege: 'groups.manage', role: 'admin' },
  // TSK-277 (Slice 3b): Skill ownership, transfer, group assignment, package inspection (A8, A9, A18, A21, A24)
  { method: 'POST', path: `/api/v1/skills/${SKILL}/transfer`, privilege: 'skills.transfer', role: 'admin', body: {} },
  { method: 'POST', path: `/api/v1/skills/${SKILL}/transfer/accept`, privilege: 'skills.register', role: 'admin', body: {} },
  { method: 'POST', path: `/api/v1/skills/${SKILL}/transfer/cancel`, privilege: 'skills.transfer', role: 'admin', body: {} },
  { method: 'POST', path: `/api/v1/skills/${SKILL}/transfer/admin`, privilege: 'skills.decide', role: 'admin', body: {} },
  { method: 'PUT', path: `/api/v1/skills/${SKILL}/group`, privilege: 'skills.assign', role: 'admin', body: {} },
  { method: 'DELETE', path: `/api/v1/skills/${SKILL}/group`, privilege: 'skills.assign', role: 'admin' },
  { method: 'GET', path: `/api/v1/skills/${SKILL}/versions/1/package/files`, privilege: 'skills.package.read', role: 'admin' },
  { method: 'GET', path: `/api/v1/skills/${SKILL}/model`, privilege: 'skills.package.read', role: 'admin' },
  { method: 'PUT', path: `/api/v1/skills/${SKILL}/model`, privilege: 'skills.version.add', role: 'admin', body: {} },
  { method: 'GET', path: `/api/v1/skills/${SKILL}/versions/1/package/file`, privilege: 'skills.package.read', role: 'admin' },
  // TSK-278 (Slice 4): Publishing workflow and retirement (H8, H9, A8, A13)
  { method: 'POST', path: `/api/v1/skills/${SKILL}/publish`, privilege: 'skills.publish.request', role: 'admin', body: {} },
  { method: 'POST', path: `/api/v1/skills/${SKILL}/publish/decide`, privilege: 'skills.decide', role: 'admin', body: {} },
  { method: 'POST', path: `/api/v1/skills/${SKILL}/unpublish`, privilege: 'skills.unpublish', role: 'admin', body: {} },
  // TSK-300 (S3): Principals & Grants management (R4, D7, D10-D15, D32)
  { method: 'POST', path: '/api/v1/auth-migration/import', privilege: 'grants.manage', role: 'admin', body: {} },
  { method: 'GET', path: '/api/v1/auth-migration/readiness', privilege: 'grants.manage', role: 'admin' },
  { method: 'POST', path: '/api/v1/auth-migration/cutover', privilege: 'grants.manage', role: 'admin', body: {} },
  { method: 'GET', path: '/api/v1/principals', privilege: 'grants.manage', role: 'admin' },
  { method: 'POST', path: '/api/v1/principals', privilege: 'grants.manage', role: 'admin', body: {} },
  { method: 'GET', path: '/api/v1/principals/user:nope', privilege: 'grants.manage', role: 'admin' },
  { method: 'POST', path: '/api/v1/principals/user:nope/emails', privilege: 'grants.manage', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/principals/user:nope/revoke-access', privilege: 'grants.manage', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/principals/user:nope/retire', privilege: 'grants.manage', role: 'admin' },
  { method: 'POST', path: '/api/v1/principals/user:nope/restore', privilege: 'grants.manage', role: 'admin' },
  { method: 'PATCH', path: '/api/v1/principals/user:nope', privilege: 'grants.manage', role: 'admin', body: {} },
  { method: 'DELETE', path: '/api/v1/principals/user:nope/emails/a@b.co', privilege: 'grants.manage', role: 'admin' },
  { method: 'GET', path: '/api/v1/grants', privilege: 'grants.manage', role: 'admin' },
  { method: 'POST', path: '/api/v1/grants', privilege: 'grants.manage', role: 'admin', body: {} },
  { method: 'DELETE', path: '/api/v1/grants/g_nope', privilege: 'grants.manage', role: 'admin' },
  { method: 'GET', path: '/api/v1/agents/nope/transfer', privilege: 'grants.manage', role: 'admin' },
  { method: 'POST', path: '/api/v1/agents/nope/transfer', privilege: 'grants.manage', role: 'admin', body: {} },
  { method: 'POST', path: '/api/v1/agents/nope/transfer/accept', privilege: 'grants.manage', role: 'admin', body: {} },
  // S6: IdP setup (D16)
  { method: 'GET', path: '/api/v1/setup/idp', privilege: 'grants.manage', role: 'admin' },
  { method: 'PUT', path: '/api/v1/setup/idp', privilege: 'grants.manage', role: 'admin', body: {} },
  // #944: test-before-save for a new or changed provider
  { method: 'GET', path: '/api/v1/setup/idp/group-mappings', privilege: 'grants.manage', role: 'admin' },
  { method: 'PUT', path: '/api/v1/setup/idp/group-mappings/oidc', privilege: 'grants.manage', role: 'admin', body: {} },
  { method: 'GET', path: '/api/v1/setup/idp/test', privilege: 'grants.manage', role: 'admin' },
  { method: 'POST', path: '/api/v1/setup/idp/test', privilege: 'grants.manage', role: 'admin', body: {} },
  { method: 'DELETE', path: '/api/v1/setup/idp/test', privilege: 'grants.manage', role: 'admin' },
  { method: 'POST', path: `/api/v1/skills/${SKILL}/retire`, privilege: 'skills.retire.force', role: 'admin', body: { force: true } },
  // Speak-as grants (household voice / errands)
  { method: 'GET', path: '/api/v1/speak-as/callable-agents', privilege: 'agents.converse', role: 'operator' },
  { method: 'GET', path: '/api/v1/speak-as-grants', privilege: 'grants.manage', role: 'admin' },
  { method: 'POST', path: '/api/v1/speak-as-grants', privilege: 'grants.manage', role: 'admin', body: { client: 'agent:rosie' } },
  { method: 'GET', path: '/api/v1/speak-as-grants/sag_nope', privilege: 'grants.manage', role: 'admin' },
  { method: 'DELETE', path: '/api/v1/speak-as-grants/sag_nope', privilege: 'grants.manage', role: 'admin' },
  { method: 'POST', path: '/api/v1/speak-as-grants/sag_nope/members', privilege: 'grants.manage', role: 'admin', body: { principalId: 'user:dale.sackrider' } },
  { method: 'DELETE', path: '/api/v1/speak-as-grants/sag_nope/members/user:dale.sackrider', privilege: 'grants.manage', role: 'admin' },
];

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('no port');
  return a.port;
}

async function call(port: number, method: string, path: string, cred: Credential, body?: unknown, extraHeaders?: Record<string, string>) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(cred === 'none' ? {} : { authorization: `Bearer ${TOKEN(cred)}` }), ...extraHeaders },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed as Record<string, unknown> | null };
}

/** The WebSocket upgrade: 101 (it upgraded) or the status line it refused with. */
function upgrade(port: number, cred: Credential): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/api/v1/events',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': Buffer.from('route-privileges').toString('base64'),
        ...(cred === 'none' ? {} : { authorization: `Bearer ${TOKEN(cred)}` }),
      },
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', () => resolve(401));
    req.end();
  });
}

describe('who may call each route (GAP-087, TSK-099)', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  let state: FactoryState;
  let tmpDir: string;

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'route-priv-groups-'));
    state = {
      agents: new Map(),
      ledger: new MemoryLedger(),
      inspector: createInspector(),
      auth: bearerAuth(ROLES.map((r) => ({ name: r, token: TOKEN(r), roles: [r] }))),
      version: '0.1.0-test',
      providers: [],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('route-privileges-e2e-run-token-key-0123456789'),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      treasury: createTreasury(),
      approvals: new ApprovalStore(),
      mcpOAuthStore: await McpOAuthStore.open(),
      groups: await GroupStore.open(join(tmpDir, 'groups')),
      idleMs: 0,
      idleTimers: new Map(),
      secretValues: new Set<string>(),
    } as unknown as FactoryState;
    state.agents.set('castle', { id: 'castle', name: 'Castle', role: 'Agent', state: 'SLEEPING', provider: 'local', artifact: '', requires: [], ungated: [], gated: [], triggers: [], dir: '/agents/castle' } as never);
    state.agents.set('hooked', { id: 'hooked', name: 'Hooked', role: 'Agent', state: 'SLEEPING', provider: 'local', artifact: '', requires: [], ungated: [], gated: [], triggers: [{ type: 'webhook' }], dir: '/agents/hooked' } as never);
    state.agents.set('secret-hook', { id: 'secret-hook', name: 'Secret hook', role: 'Agent', state: 'SLEEPING', provider: 'local', artifact: '', requires: [], ungated: [], gated: [], triggers: [{ type: 'webhook', secretRef: 'HOOK_SECRET' }], dir: '/agents/secret-hook' } as never);
    cp = createFactoryServer(state);
    attachEventStream(cp, state, state.inspector);
    port = await listen(cp);
  });

  after(async () => {
    cp.closeAllConnections?.();
    await new Promise<void>((r) => cp.close(() => r()));
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('covers every route of the census', () => {
    assert.ok(ROUTES.length >= 59);
  });

  it('each route is 401 without a credential, and for a credential 403 (naming its role) or neither', async () => {
    const failures: string[] = [];
    for (const row of ROUTES) {
      for (const cred of CREDENTIALS) {
        const roles: Role[] = cred === 'none' ? [] : [cred];
        const r = await call(port, row.method, row.path, cred, row.body);
        const label = `${row.method} ${row.path} as ${cred}: ${r.status}`;
        if (cred === 'none') {
          if (r.status !== 401) failures.push(`${label} (want 401)`);
          continue;
        }
        const allowed = row.thenExclusive ? false : row.exclusive ? cred === row.role || cred === row.alsoExclusive : oldHasRole(roles, row.role) || row.alsoRole === cred;
        const named = row.firstRole && !oldHasRole(roles, row.firstRole) ? row.firstRole : row.thenExclusive && oldHasRole(roles, row.role) ? row.thenExclusive : row.role;
        if (allowed) {
          if (r.status === 401 || r.status === 403) failures.push(`${label} (want it to pass)`);
        } else if (r.status !== 403 || r.body?.error !== 'forbidden' || r.body?.required !== named) {
          failures.push(`${label} ${JSON.stringify(r.body)} (want 403 requiring ${named})`);
        }
      }
    }
    assert.deepEqual(failures, []);
  });

  it('GAP-572: the repo setup routes need agents.wake, and then a person signed in through the add-on', async () => {
    for (const [method, path] of [
      ['GET', '/api/v1/keymaster/agents/castle/github-app/repo-setup'],
      ['GET', '/api/v1/keymaster/agents/castle/github-app/repo-setup/apps'],
      ['POST', '/api/v1/keymaster/agents/castle/github-app/repo-setup/start'],
      ['POST', '/api/v1/keymaster/github-app/repo-setup/finish'],
    ] as const) {
      for (const cred of CREDENTIALS) {
        const r = await call(port, method, path, cred, method === 'POST' ? {} : undefined);
        assert.equal(r.status, cred === 'none' ? 401 : 403, `${method} ${path} as ${cred}`);
      }
    }
  });

  it('the WebSocket upgrade needs a viewer, an operator, an approver or an admin', async () => {
    for (const cred of CREDENTIALS) {
      const status = await upgrade(port, cred);
      const expected = cred !== 'none' && oldHasRole([cred], WEBSOCKET.role) ? 101 : 401;
      assert.equal(status, expected, `/api/v1/events as ${cred}`);
    }
  });

  it('S5: API key routes need a signed-in caller (the handler scopes them to the caller or an admin)', async () => {
    for (const [method, path] of [
      ['GET', '/api/v1/keys'],
      ['POST', '/api/v1/keys'],
      ['POST', '/api/v1/keys/key_nope/rotate'],
      ['DELETE', '/api/v1/keys/key_nope'],
      ['GET', '/api/v1/setup/status'],
    ] as const) {
      assert.equal((await call(port, method, path, 'none')).status, 401, `${method} ${path} without a credential`);
    }
  });

  it('S16 AC1: health on the main port needs a verified principal; browsers get the login page at /', async () => {
    for (const path of ['/healthz', '/', '/api/v1/health', '/metrics', '/api/v1/metrics']) {
      const r = await call(port, 'GET', path, 'none');
      assert.equal(r.status, 401, `${path} without a credential`);
      assert.ok(!JSON.stringify(r.body).includes('uptime'), `${path} leaks status`);
    }
    for (const cred of CREDENTIALS.filter((c) => c !== 'none')) {
      for (const path of ['/healthz', '/api/v1/health']) assert.equal((await call(port, 'GET', path, cred)).status, 200, `${path} as ${cred}`);
    }
    const page = await call(port, 'GET', '/', 'none', undefined, { accept: 'text/html' });
    assert.equal(page.status, 200);
    assert.match(String(page.body), /Agent Factory/);
    assert.ok(!String(page.body).includes('uptime') && !String(page.body).includes('version'));
  });

  it('CL11 GAP-249: schema endpoints need a verified principal and answer 200 with OpenAPI and MCP catalogs', async () => {
    for (const path of ['/api/v1/openapi.json', '/api/v1/mcp/schema.json']) {
      const unauth = await call(port, 'GET', path, 'none');
      assert.equal(unauth.status, 401, `${path} without a credential`);
    }
    for (const cred of CREDENTIALS.filter((c) => c !== 'none')) {
      const oas = await call(port, 'GET', '/api/v1/openapi.json', cred);
      assert.equal(oas.status, 200, `/api/v1/openapi.json as ${cred}`);
      assert.equal((oas.body as { openapi?: string })?.openapi, '3.1.0');

      const mcp = await call(port, 'GET', '/api/v1/mcp/schema.json', cred);
      assert.equal(mcp.status, 200, `/api/v1/mcp/schema.json as ${cred}`);
      assert.equal((mcp.body as { version?: string })?.version, '2024-11-05');
    }
  });

  it('#638 GAP-296: the Overworld topology needs only a verified principal, like whoami', async () => {
    assert.equal((await call(port, 'GET', '/api/v1/topology', 'none')).status, 401, '/api/v1/topology without a credential');
    for (const cred of CREDENTIALS.filter((c) => c !== 'none')) {
      const r = await call(port, 'GET', '/api/v1/topology', cred);
      assert.equal(r.status, 200, `/api/v1/topology as ${cred}`);
      assert.equal((r.body as { version?: number })?.version, 1);
    }
  });

  it('E5-S4 (#1163): the readiness route needs only a verified principal, like whoami', async () => {
    assert.equal((await call(port, 'GET', '/api/v1/readiness', 'none')).status, 401, '/api/v1/readiness without a credential');
    for (const cred of CREDENTIALS.filter((c) => c !== 'none')) {
      const r = await call(port, 'GET', '/api/v1/readiness', cred);
      assert.equal(r.status, 200, `/api/v1/readiness as ${cred}`);
      assert.ok(Array.isArray((r.body as { rows?: unknown[] })?.rows));
    }
  });

  it('E7-S4 (#1215): the docs lookup route needs only a verified principal; a path outside the allow-list is refused', async () => {
    const lookup = '/api/v1/docs/lookup';
    assert.equal((await call(port, 'GET', `${lookup}?q=model`, 'none')).status, 401, `${lookup} without a credential`);
    for (const cred of CREDENTIALS.filter((c) => c !== 'none')) {
      const r = await call(port, 'GET', `${lookup}?q=model`, cred);
      assert.equal(r.status, 200, `${lookup} as ${cred}`);
      assert.ok(Array.isArray((r.body as { results?: unknown[] })?.results));
      assert.equal((await call(port, 'GET', `${lookup}?path=package.json`, cred)).status, 403);
    }
  });

  it('AS7: an add-on\'s teams take only a sign-in through that add-on, and its approval is read with addons.read', async () => {
    for (const cred of CREDENTIALS) {
      const want = cred === 'none' ? 401 : 403;
      assert.equal((await call(port, 'GET', '/api/v1/addons/nope/teams', cred)).status, want, `list its teams as ${cred}`);
      assert.equal((await call(port, 'PUT', '/api/v1/addons/nope/teams/nope-a', cred, {})).status, want, `set a team as ${cred}`);
      assert.equal((await call(port, 'DELETE', '/api/v1/addons/nope/teams/nope-a', cred)).status, want, `remove a team as ${cred}`);
      assert.equal((await call(port, 'GET', '/api/v1/addons/nope/setup-approval', cred)).status, cred === 'admin' ? 404 : want, `read the approval as ${cred}`);
    }
  });

  it('S12: logout needs no credential and only clears the cookie', async () => {
    for (const cred of CREDENTIALS) assert.equal((await call(port, 'POST', '/api/v1/auth/logout', cred)).status, 200, `logout as ${cred}`);
  });

  it('S13: the CLI key exchange needs no credential and refuses a code it never issued', async () => {
    for (const cred of CREDENTIALS) assert.equal((await call(port, 'POST', '/api/v1/auth/cli/token', cred, { code: 'never-issued-code-0123', verifier: 'v' })).status, 400, `cli token as ${cred}`);
  });

  it('#865: the first-admin bootstrap route takes no credential, and answers 404 to every caller while no bootstrap token is configured', async () => {
    for (const cred of CREDENTIALS) assert.equal((await call(port, 'POST', '/api/v1/setup/bootstrap', cred, { token: 'x', email: 'a@b.co' })).status, 404, `bootstrap as ${cred}`);
  });

  it('#940: first-run setup routes ignore the bearer: state is public, claim needs the setup code, the session needs the setup cookie', async () => {
    for (const cred of CREDENTIALS) {
      const st = await call(port, 'GET', '/api/v1/setup/state', cred);
      assert.equal(st.status, 200, `setup state as ${cred}`);
      assert.deepEqual(Object.keys(st.body ?? {}).sort(), ['recoveryOpen', 'reissueCommand', 'state'], 'the state says only the phase and the public reissue command text');
      assert.equal((await call(port, 'POST', '/api/v1/setup/claim', cred, 'code=x', { 'content-type': 'application/x-www-form-urlencoded' })).status, 415, `claim as a form, as ${cred}`);
      assert.equal((await call(port, 'GET', '/api/v1/setup/session', cred)).status, 401, `setup session as ${cred}`);
      assert.equal((await call(port, 'PUT', '/api/v1/setup/session/provider', cred, { kind: 'google' })).status, 401, `set the setup provider as ${cred}`);
      assert.equal((await call(port, 'POST', '/api/v1/setup/session/test', cred, {})).status, 401, `start the setup test sign-in as ${cred}`);
      assert.equal((await call(port, 'DELETE', '/api/v1/setup/session', cred)).status, 200, `ending a setup session only clears the cookie, as ${cred}`);
    }
    assert.equal((await call(port, 'POST', '/api/v1/setup/claim', 'admin', { code: 'ABCDE-FGHJK-MNPQR-STVWX' })).status, 403, 'a bearer is not a setup code');
  });

  it('#623: the BFF browser token exchange needs the caller\'s own session', async () => {
    for (const cred of CREDENTIALS) assert.equal((await call(port, 'POST', '/api/v1/auth/bff/token', cred)).status, 401, `bff token as ${cred}`);
  });

  it('CL9 S17 AC1: the retired CLI discovery endpoint answers 404 to anyone', async () => {
    for (const cred of CREDENTIALS) {
      const r = await call(port, 'GET', '/.well-known/factory-cli', cred);
      assert.ok(r.status === 404 || r.status === 401, `/.well-known/factory-cli as ${cred}: ${r.status}`);
    }
  });

  it('S16 AC2: the private probe listener answers /healthz with 200 and nothing else', async () => {
    const { createProbeServer } = await import('./app.js');
    const probe = createProbeServer();
    const p = await listen(probe);
    try {
      const ok = await call(p, 'GET', '/healthz', 'none');
      assert.equal(ok.status, 200);
      assert.deepEqual(ok.body, { status: 'ok' });
      assert.equal((await call(p, 'GET', '/api/v1/agents', 'none')).status, 404);
      assert.equal((await call(p, 'POST', '/healthz', 'none')).status, 404);
    } finally {
      await new Promise<void>((r) => probe.close(() => r()));
    }
  });

  it('GAP-288: the probe answers 503 "starting" until the factory is ready, then 200', async () => {
    const { createProbeServer } = await import('./app.js');
    let ready = false;
    const probe = createProbeServer(() => ready);
    const p = await listen(probe);
    try {
      const early = await call(p, 'GET', '/healthz', 'none');
      assert.equal(early.status, 503);
      assert.deepEqual(early.body, { status: 'starting' });
      assert.equal((await call(p, 'GET', '/api/v1/agents', 'none')).status, 404, 'still nothing else while starting');
      ready = true;
      assert.equal((await call(p, 'GET', '/healthz', 'none')).status, 200);
    } finally {
      await new Promise<void>((r) => probe.close(() => r()));
    }
  });

  it('public routes and the OAuth callback answer every credential alike, and whoami needs only a verified principal', async () => {
    for (const path of ['/ui', '/login', '/api/v1/auth/oidc/start', '/api/v1/auth/oidc/callback', '/api/v1/connections/p/callback', '/api/v1/keymaster/github-app/callback', '/api/v1/addons/routes']) {
      for (const cred of CREDENTIALS) {
        const r = await call(port, 'GET', path, cred);
        assert.ok(r.status !== 401 && r.status !== 403, `${path} as ${cred}: ${r.status}`);
      }
    }
    for (const cred of CREDENTIALS) {
      const r = await call(port, 'GET', '/api/v1/whoami', cred);
      assert.equal(r.status, cred === 'none' ? 401 : 200, `whoami as ${cred}`);
      const cMissing = await call(port, 'GET', '/api/v1/authz/check', cred);
      assert.equal(cMissing.status, cred === 'none' ? 401 : 400, `authz/check (no privilege) as ${cred}`);
      const c = await call(port, 'GET', '/api/v1/authz/check?privilege=agents.read', cred);
      assert.equal(c.status, cred === 'none' ? 401 : 200, `authz/check as ${cred}`);
    }
    // GAP-211, TSK-285: without a valid signature every credential, including admin, gets 401.
    for (const ghPath of ['/api/v1/hooks/github', '/hooks/github', '/api/v1/webhooks/github', '/webhooks/github']) {
      for (const cred of CREDENTIALS) {
        const r = await call(port, 'POST', ghPath, cred, {});
        assert.equal(r.status, 401, `${ghPath} without signature as ${cred}`);
        assert.deepEqual(r.body, { error: 'bad_webhook_signature' });
      }
    }
    // With a valid signature every credential, including none and admin, is accepted.
    const secret = 'test-github-webhook-secret';
    state.providers = [envProvider({ FACTORY_GITHUB_WEBHOOK_SECRET: secret })];
    try {
      const payload = JSON.stringify({});
      const sig = 'sha256=' + createHmac('sha256', secret).update(payload).digest('hex');
      for (const ghPath of ['/api/v1/hooks/github', '/hooks/github', '/api/v1/webhooks/github', '/webhooks/github']) {
        for (const cred of CREDENTIALS) {
          const r = await call(port, 'POST', ghPath, cred, payload, { 'x-hub-signature-256': sig });
          assert.equal(r.status, 200, `${ghPath} with valid signature as ${cred}`);
          assert.deepEqual(r.body, { ok: true, ignored: true });
        }
      }
    } finally {
      state.providers = [];
    }
  });

  it('TSK-339: OAuth 2.1 AS discovery metadata, registration, authorize, token, revoke, and consents routes', async () => {
    // Discovery metadata
    for (const path of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-authorization-server',
      '/.well-known/openid-configuration',
      '/.well-known/jwks.json',
      '/jwks',
    ]) {
      const r = await call(port, 'GET', path, 'none');
      assert.equal(r.status, 200, `${path} unauthenticated discovery`);
    }

    // Public / unauthenticated registration, authorize, token, revoke
    for (const path of [
      '/api/v1/auth/register',
      '/register',
      '/authorize',
      '/api/v1/auth/oauth/authorize',
      '/token',
      '/api/v1/auth/oauth/token',
      '/device_authorization',
      '/api/v1/auth/oauth/device_authorization',
      '/revoke',
      '/api/v1/auth/oauth/revoke',
    ]) {
      const isGet = path.includes('authorize');
      const r = await call(port, isGet ? 'GET' : 'POST', path, 'none', isGet ? undefined : {});
      assert.ok(r.status !== 404, `${path} route responds`);
    }

    // Consents management (requires sign-in / verified principal; API keys cannot manage)
    for (const path of [
      '/api/v1/oauth/consents',
      '/api/v1/oauth/consents/client1',
      '/api/v1/oauth/clients',
      '/api/v1/auth/legacy-credentials',
      '/api/v1/account/sessions',
      '/api/v1/account/sessions/sess_x',
      '/api/v1/account/refresh-families',
      '/api/v1/account/refresh-families/fam_x',
    ]) {
      const method = path.endsWith('/oauth/clients')
        ? 'PUT'
        : path.endsWith('client1') || path.includes('sess_') || path.includes('fam_')
          ? 'DELETE'
          : 'GET';
      const none = await call(port, method, path, 'none');
      assert.equal(none.status, 401, `${path} without credential`);
    }
  });

  it('GAP-211 / TSK-285: wrong signature, missing header, tampered body and unconfigured secret are refused and leave agent records unchanged', async () => {
    const agentRecord = {
      id: 'gh-release-agent',
      name: 'GH Release Agent',
      role: 'Agent',
      state: 'SLEEPING',
      provider: 'local',
      artifact: '',
      requires: [],
      ungated: [],
      gated: [],
      triggers: [],
      dir: '/agents/gh-release-agent',
      repo: 'https://github.com/BeerCanLabs/test-repo',
      installedVersion: '1.0.0',
    } as never;
    state.agents.set('gh-release-agent', agentRecord);

    state.releaseFetch = (async () => new Response('deadbeef'.repeat(5))) as typeof fetch;
    const secret = 'release-webhook-secret';
    const payloadObj = {
      action: 'published',
      repository: { html_url: 'https://github.com/BeerCanLabs/test-repo' },
      release: { tag_name: 'v2.0.0', target_commitish: 'main' },
    };
    const validBody = JSON.stringify(payloadObj);
    const validSig = 'sha256=' + createHmac('sha256', secret).update(validBody).digest('hex');

    const assertUnchanged = () => {
      const curr = state.agents.get('gh-release-agent')!;
      assert.equal(curr.offeredVersion, undefined);
      assert.equal(curr.offeredCommit, undefined);
      assert.equal(curr.updateAvailable, undefined);
    };

    // 1. Unconfigured secret: secret not in providers
    state.providers = [];
    const rUnconfigured = await call(port, 'POST', '/api/v1/hooks/github', 'none', validBody, {
      'x-github-event': 'release',
      'x-hub-signature-256': validSig,
    });
    assert.equal(rUnconfigured.status, 401);
    assert.deepEqual(rUnconfigured.body, { error: 'bad_webhook_signature' });
    assertUnchanged();

    // Now configure secret
    state.providers = [envProvider({ FACTORY_GITHUB_WEBHOOK_SECRET: secret })];
    try {
      // 2. Missing header
      const rMissing = await call(port, 'POST', '/api/v1/hooks/github', 'none', validBody, {
        'x-github-event': 'release',
      });
      assert.equal(rMissing.status, 401);
      assert.deepEqual(rMissing.body, { error: 'bad_webhook_signature' });
      assertUnchanged();

      // 3. Malformed header (not sha256=...)
      const rMalformed = await call(port, 'POST', '/api/v1/hooks/github', 'none', validBody, {
        'x-github-event': 'release',
        'x-hub-signature-256': 'md5=abcd',
      });
      assert.equal(rMalformed.status, 401);
      assert.deepEqual(rMalformed.body, { error: 'bad_webhook_signature' });
      assertUnchanged();

      // 4. Wrong signature
      const rWrong = await call(port, 'POST', '/api/v1/hooks/github', 'none', validBody, {
        'x-github-event': 'release',
        'x-hub-signature-256': 'sha256=' + '0'.repeat(64),
      });
      assert.equal(rWrong.status, 401);
      assert.deepEqual(rWrong.body, { error: 'bad_webhook_signature' });
      assertUnchanged();

      // 5. Tampered body (signature valid for validBody, but sending modified payload)
      const tamperedBody = JSON.stringify({ ...payloadObj, action: 'published', extra: 'tampered' });
      const rTampered = await call(port, 'POST', '/api/v1/hooks/github', 'none', tamperedBody, {
        'x-github-event': 'release',
        'x-hub-signature-256': validSig,
      });
      assert.equal(rTampered.status, 401);
      assert.deepEqual(rTampered.body, { error: 'bad_webhook_signature' });
      assertUnchanged();

      // 6. Valid signature succeeds and updates agent record
      const rValid = await call(port, 'POST', '/api/v1/hooks/github', 'none', validBody, {
        'x-github-event': 'release',
        'x-hub-signature-256': validSig,
      });
      assert.equal(rValid.status, 200);
      assert.deepEqual(rValid.body, {
        ok: true,
        agentId: 'gh-release-agent',
        offeredVersion: '2.0.0',
        updateAvailable: true,
      });
      const updated = state.agents.get('gh-release-agent')!;
      assert.equal(updated.offeredVersion, '2.0.0');
      assert.equal(updated.offeredCommit, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef');
      assert.equal(updated.updateAvailable, true);
    } finally {
      state.providers = [];
      state.agents.delete('gh-release-agent');
    }
  });

  it('GAP-211 / TSK-285: payload with multi-byte UTF-8 split across request chunks verifies and preserves releaseNotes', async () => {
    const agentRecord = {
      id: 'gh-utf8-agent',
      name: 'GH UTF8 Agent',
      role: 'Agent',
      state: 'SLEEPING',
      provider: 'local',
      artifact: '',
      requires: [],
      ungated: [],
      gated: [],
      triggers: [],
      dir: '/agents/gh-utf8-agent',
      repo: 'https://github.com/BeerCanLabs/utf8-repo',
      installedVersion: '1.0.0',
    } as never;
    state.agents.set('gh-utf8-agent', agentRecord);

    // The factory reads the full commit the release tag points at (GAP-526).
    state.releaseFetch = (async () => new Response('e'.repeat(40))) as typeof fetch;
    const secret = 'utf8-webhook-secret';
    state.providers = [envProvider({ FACTORY_GITHUB_WEBHOOK_SECRET: secret })];

    try {
      const releaseBody = 'Release 2.0.0 — ✨ Rocket launch! 🚀 Feature notes & updates.';
      const payloadObj = {
        action: 'published',
        repository: { html_url: 'https://github.com/BeerCanLabs/utf8-repo' },
        release: {
          tag_name: 'v2.0.0',
          target_commitish: 'main',
          body: releaseBody,
        },
      };
      const jsonStr = JSON.stringify(payloadObj);
      const rawBytes = Buffer.from(jsonStr, 'utf8');
      const sig = 'sha256=' + createHmac('sha256', secret).update(rawBytes).digest('hex');

      // Find the byte offset of the multi-byte em-dash character '—' (3 bytes: 0xE2 0x80 0x94)
      const emDashBytes = Buffer.from('—', 'utf8');
      const emDashIdx = rawBytes.indexOf(emDashBytes);
      assert.ok(emDashIdx > 0, 'em-dash must be present in serialized JSON');

      // Split right inside the em-dash:
      // chunk1 has the first byte of the 3-byte em-dash
      // chunk2 has the second byte
      // chunk3 has the third byte and the rest
      const chunk1 = rawBytes.subarray(0, emDashIdx + 1);
      const chunk2 = rawBytes.subarray(emDashIdx + 1, emDashIdx + 2);
      const chunk3 = rawBytes.subarray(emDashIdx + 2);

      const res = await new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1',
          port,
          path: '/api/v1/hooks/github',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-github-event': 'release',
            'x-hub-signature-256': sig,
            'content-length': rawBytes.length,
          },
        }, (res) => {
          let text = '';
          res.on('data', (c) => (text += c));
          res.on('end', () => {
            let parsed = {};
            try { parsed = JSON.parse(text); } catch {}
            resolve({ status: res.statusCode ?? 0, body: parsed });
          });
        });
        req.on('error', reject);
        req.write(chunk1);
        setTimeout(() => {
          req.write(chunk2);
          setTimeout(() => {
            req.end(chunk3);
          }, 10);
        }, 10);
      });

      assert.equal(res.status, 200);
      assert.deepEqual(res.body, {
        ok: true,
        agentId: 'gh-utf8-agent',
        offeredVersion: '2.0.0',
        updateAvailable: true,
      });

      const updated = state.agents.get('gh-utf8-agent')!;
      assert.equal(updated.offeredVersion, '2.0.0');
      assert.equal(updated.offeredCommit, 'e'.repeat(40));
      assert.equal(updated.releaseNotes, releaseBody);
      assert.equal(updated.updateAvailable, true);
    } finally {
      state.providers = [];
      state.agents.delete('gh-utf8-agent');
    }
  });

  it('the webhook with a secretRef and the run-token routes ignore roles: every credential is refused alike', async () => {
    const rows = [
      { method: 'POST', path: '/api/v1/hooks/secret-hook', body: {} },
      { method: 'POST', path: '/api/v1/hooks/hooked', body: {} },
      { method: 'POST', path: '/hooks/secret-hook', body: {} },
      { method: 'POST', path: '/hooks/hooked', body: {} },
      { method: 'GET', path: '/api/v1/runs/nope/input' },
      { method: 'GET', path: '/api/v1/runs/nope/memory-access' },
      { method: 'GET', path: '/api/v1/runs/nope/skills/notes/package' },
      { method: 'GET', path: '/api/v1/runs/nope/memory-objects' },
      { method: 'GET', path: '/api/v1/runs/nope/memory-objects/a' },
      { method: 'PUT', path: '/api/v1/runs/nope/memory-objects/a', body: {} },
      { method: 'DELETE', path: '/api/v1/runs/nope/memory-objects/a' },
      { method: 'POST', path: '/api/v1/ready-containers/nope/claim', body: {} },
      { method: 'POST', path: '/api/v1/runs/nope/result', body: {} },
      { method: 'POST', path: '/api/v1/runs/nope/heartbeat', body: {} },
      { method: 'GET', path: '/api/v1/runs/nope/mailbox' },
      { method: 'GET', path: '/api/v1/runs/nope/memory-access' },
      { method: 'POST', path: '/api/v1/runs/nope/training', body: {} },
      { method: 'POST', path: '/api/v1/runs/nope/reply', body: {} },
      { method: 'POST', path: '/api/v1/runs/nope/dm', body: {} },
      { method: 'POST', path: '/api/v1/runs/nope/console-dm', body: {} },
      { method: 'GET', path: '/api/v1/runs/nope/dm-surfaces' },
      { method: 'GET', path: '/api/v1/runs/nope/buzz-dm-target' },
      { method: 'GET', path: '/api/v1/runs/nope/preferred-dm' },
      { method: 'PUT', path: '/api/v1/runs/nope/preferred-dm', body: {} },
      { method: 'POST', path: '/api/v1/runs/nope/role-requests', body: {} },
      { method: 'POST', path: '/api/v1/runs/nope/privacy-requests', body: {} },
      { method: 'GET', path: '/api/v1/runs/nope/privacy-settings' },
      { method: 'POST', path: '/api/v1/runs/nope/builder', body: {} },
      { method: 'POST', path: '/api/v1/runs/nope/skill-builder', body: {} },
      { method: 'GET', path: '/api/v1/runs/nope/events' },
      { method: 'GET', path: '/api/v1/runs/nope/models' },
      { method: 'PUT', path: '/api/v1/runs/nope/models', body: {} },
      { method: 'GET', path: '/api/v1/runs/nope/approved-models' },
      { method: 'GET', path: '/api/v1/runs/nope/subagents' },
      { method: 'POST', path: '/api/v1/runs/nope/subagents/spawn', body: {} },
      { method: 'GET', path: '/api/v1/runs/nope/subagents/runs/h1' },
      { method: 'POST', path: '/api/v1/runs/nope/subagents/runs/h1/cancel' },
      { method: 'POST', path: '/api/v1/runs/nope/wake/pr-reviewer', body: {} },
      { method: 'POST', path: '/api/v1/runs/nope/handoff', body: {} },
      { method: 'POST', path: '/api/v1/runs/nope/handback', body: {} },
      { method: 'PUT', path: '/api/v1/agents/castle/holds/plan-budget', body: {} },
      { method: 'POST', path: '/mcp/run', body: {} },
    ];
    for (const row of rows) {
      const none = await call(port, row.method, row.path, 'none', row.body);
      assert.ok(none.status === 401 || none.status === 400, `${row.method} ${row.path} without a credential: ${none.status}`);
      for (const cred of ROLES) {
        const r = await call(port, row.method, row.path, cred, row.body);
        assert.equal(r.status, none.status, `${row.method} ${row.path} as ${cred}`);
      }
    }
  });

  it('GAP-268: the ops route takes only an ops agent run token: no credential is 401, every person 403', async () => {
    const none = await call(port, 'PUT', '/api/v1/fleet/state/ops', 'none', { state: 'deploying' });
    assert.equal(none.status, 401);
    for (const cred of ROLES) {
      assert.equal((await call(port, 'PUT', '/api/v1/fleet/state/ops', cred, { state: 'deploying' })).status, 403, cred);
    }
  });

  it('MCP lists the tools a role may call and names the role a forbidden call needs', async () => {
    const rpc = async (cred: Role, method: string, params?: unknown) => (await call(port, 'POST', '/mcp', cred, { jsonrpc: '2.0', id: 1, method, params })).body as {
      result?: { tools?: Array<{ name: string }>; content?: Array<{ type: string; text: string }>; isError?: boolean };
      error?: { code: number; message: string };
    };
    const names = async (cred: Role) => (await rpc(cred, 'tools/list')).result?.tools?.map((t) => t.name).sort();
    const viewerTools = [
      'authz_check',
      'get_agent_config',
      'get_agent_models',
      'get_agent_policy',
      'get_approval',
      'get_fleet_spend',
      'get_fleet_state',
      'get_metrics',
      'get_run',
      'get_setup_status',
      'get_spend_budgets',
      'get_spend_report',
      'list_agent_skills',
      'list_agents',
      'list_approvals',
      'list_model_catalog',
      'list_runs',
      'list_schedules',
      'query_ledger',
      'verify_ledger',
      'whoami',
    ];
    const operatorTools = [
      'agents_converse',
      'cancel_run',
      'create_agent',
      'pause_agent',
      'resume_agent',
      'wake_agent',
    ];
    const adminTools = [
      'adopt_agent_skill',
      'allocate_agent_budget',
      'create_grant',
      'decide_approval',
      'grant_role',
      'list_grants',
      'remove_agent_skill',
      'revoke_all_access',
      'revoke_grant',
      'set_agent_models',
      'set_agent_policy',
      'set_default_model',
      'set_spend_budgets',
    ];
    assert.deepEqual(await names('viewer'), viewerTools);
    assert.deepEqual(await names('operator'), [...viewerTools, ...operatorTools].sort());
    // S4, D27, D29: the approver role no longer clears run-time holds.
    assert.deepEqual(await names('approver'), [...viewerTools].sort());
    assert.deepEqual(await names('admin'), [...viewerTools, ...operatorTools, ...adminTools].sort());
    assert.deepEqual(await names('ingest'), undefined);
    const wakeCall = await rpc('viewer', 'tools/call', { name: 'wake_agent', arguments: { id: 'castle' } });
    assert.equal(wakeCall.result?.isError, true);
    assert.equal(wakeCall.result?.content?.[0]?.text, 'forbidden: requires operator');
    const decideCall = await rpc('operator', 'tools/call', { name: 'decide_approval', arguments: {} });
    assert.equal(decideCall.result?.isError, true);
    assert.equal(decideCall.result?.content?.[0]?.text, 'forbidden: requires admin');
    const listCall = await rpc('viewer', 'tools/call', { name: 'list_agents' });
    assert.equal(listCall.error, undefined);
    assert.equal(listCall.result?.isError, undefined);
  });

  it(`only the ${ATTESTATION.role} role may attest the run as the actor on a ledger write; an admin may not`, async () => {
    const run = state.runs.create({ agentId: 'castle', state: 'WORKING', actor: 'test', trigger: 'discord' });
    const event = { agentId: 'castle', type: 'action', action: 'ATTEST_TEST', runId: run.runId, actor: 'run:castle' };
    const asEgress = await call(port, 'POST', '/api/v1/ledger', ATTESTATION.role, event);
    assert.ok(asEgress.status < 300, `egress: ${asEgress.status}`);
    const asAdmin = await call(port, 'POST', '/api/v1/ledger', 'admin', event);
    assert.ok(asAdmin.status < 300, `admin: ${asAdmin.status}`);
    const actors = state.ledger.query({ agent: 'castle' }).filter((e) => e.action === 'ATTEST_TEST').map((e) => e.actor);
    assert.deepEqual(actors, ['run:castle', 'token:admin']);
    const wrongRun = await call(port, 'POST', '/api/v1/ledger', 'gatekeeper-egress', { ...event, runId: 'nope' });
    assert.equal(wrongRun.status, 400);
    assert.equal(wrongRun.body?.error, 'runId does not belong to agentId');
  });
});
