// #605 / GAP-326: setup status reports day-zero bootstrap, the recovery runbook, and the last recovery.
// Health reports whether the private probe listener is configured and never its port or address.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { createFactoryServer, privateHealthProbeConfigured, type FactoryState } from './app.js';
import { handleMcp } from './mcp.js';
import { BUILTIN_SYSTEM_AGENTS } from '@beercanlabs/factory-registrar';
import { MemoryRunStore, noopRuntime, RunTokens } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { ScheduleStore } from '@beercanlabs/factory-timekeeper';
import { RECOVERY_RUNBOOK_PATH } from './recover.js';

const VIEWER = 'tok-setup-status-viewer'; // secret-scan:allow (test fixture)
const RUNBOOK_URL = 'https://docs.example.com/runbooks/lockout-recovery.md';
const PROBE_PORT = '39991';

function makeState(): FactoryState {
  const state = {
    agents: new Map(BUILTIN_SYSTEM_AGENTS.map((b) => [b.id, structuredClone(b)])),
    ledger: new MemoryLedger(),
    auth: bearerAuth([{ name: 'viewer', token: VIEWER, roles: ['viewer'] }]),
    version: 'test',
    providers: [envProvider({})],
    runtime: noopRuntime(),
    runs: new MemoryRunStore(),
    runTokens: new RunTokens(undefined),
    callbacks: { signingKey: 'k', allowInsecure: true, attempts: 1, backoffMs: 1 },
    approvals: new ApprovalStore(),
    policies: new PolicyStore(),
    spend: new SpendTracker(),
    schedules: new ScheduleStore(),
    idleMs: 0,
    idleTimers: new Map(),
    secretValues: new Set<string>(),
  };
  return state as unknown as FactoryState;
}

async function call(port: number, path: string, headers: Record<string, string> = {}, method = 'GET', body?: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null, text };
}

const auth = { authorization: `Bearer ${VIEWER}` };

describe('setup status and private health probe (#605)', { concurrency: false }, () => {
  let server: http.Server;
  let port: number;
  let state: FactoryState;
  const savedRunbook = process.env.FACTORY_RECOVERY_RUNBOOK_URL;

  before(async () => {
    delete process.env.FACTORY_RECOVERY_RUNBOOK_URL;
    state = makeState();
    server = createFactoryServer(state);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    port = address.port;
  });

  after(() => {
    if (savedRunbook === undefined) delete process.env.FACTORY_RECOVERY_RUNBOOK_URL;
    else process.env.FACTORY_RECOVERY_RUNBOOK_URL = savedRunbook;
    server.close();
  });

  it('an anonymous caller gets 401', async () => {
    assert.equal((await call(port, '/api/v1/setup/status')).status, 401);
    assert.equal((await call(port, '/api/v1/health')).status, 401);
  });

  it('a verified principal sees unset bootstrap, the repo runbook, and no recovery yet', async () => {
    const st = await call(port, '/api/v1/setup/status', auth);
    assert.equal(st.status, 200);
    assert.equal(st.body?.bootstrapAdmin, 'unset');
    assert.equal(st.body?.recoveryRunbook, RECOVERY_RUNBOOK_PATH);
    assert.equal(st.body?.lastLockoutRecoveredAt, null);
    assert.equal(st.body?.setupComplete, false);
    assert.deepEqual(st.body?.providers, []);
    assert.equal(st.body?.breakGlassAlert, false);
  });

  it('bootstrapAdmin reports bootstrapped and ignored', async () => {
    state.bootstrapAdmin = 'bootstrapped';
    assert.equal((await call(port, '/api/v1/setup/status', auth)).body?.bootstrapAdmin, 'bootstrapped');
    state.bootstrapAdmin = 'ignored';
    assert.equal((await call(port, '/api/v1/setup/status', auth)).body?.bootstrapAdmin, 'ignored');
    state.bootstrapAdmin = 'unset';
  });

  it('recoveryRunbook is the configured https URL, and a secret-shaped value stays the repo path', async () => {
    process.env.FACTORY_RECOVERY_RUNBOOK_URL = RUNBOOK_URL;
    assert.equal((await call(port, '/api/v1/setup/status', auth)).body?.recoveryRunbook, RUNBOOK_URL);
    process.env.FACTORY_RECOVERY_RUNBOOK_URL = 'https://user:secret@docs.example.com/runbook';
    assert.equal((await call(port, '/api/v1/setup/status', auth)).body?.recoveryRunbook, RECOVERY_RUNBOOK_PATH);
    process.env.FACTORY_RECOVERY_RUNBOOK_URL = 'http://docs.example.com/runbook';
    assert.equal((await call(port, '/api/v1/setup/status', auth)).body?.recoveryRunbook, RECOVERY_RUNBOOK_PATH);
    delete process.env.FACTORY_RECOVERY_RUNBOOK_URL;
  });

  it('lastLockoutRecoveredAt is the newest LOCKOUT_RECOVERED timestamp and names no subject or key', async () => {
    const older = '2026-11-01T00:00:00.000Z';
    const newer = '2026-11-30T18:00:00.000Z';
    const subject = 'user:recovered-admin';
    const keyId = 'key-recovered-break-glass';
    state.ledger.append({ timestamp: newer, agentId: 'control-plane', type: 'action', action: `LOCKOUT_RECOVERED:break-glass:${keyId}`, actor: 'service:recovery', subject });
    state.ledger.append({ timestamp: older, agentId: 'control-plane', type: 'action', action: 'LOCKOUT_RECOVERED:admin', actor: 'service:recovery', subject });
    state.ledger.append({ timestamp: '2026-12-01T00:00:00.000Z', agentId: 'control-plane', type: 'action', action: 'BOOTSTRAP_ADMIN', actor: 'service:bootstrap', subject });
    const st = await call(port, '/api/v1/setup/status', auth);
    assert.equal(st.body?.lastLockoutRecoveredAt, newer);
    assert.equal(st.text.includes(subject), false);
    assert.equal(st.text.includes(keyId), false);
    assert.equal(st.text.includes('break-glass'), false);
  });

  it('health returns privateHealthPort and never the port or listener address', async () => {
    const off = await call(port, '/api/v1/health', auth);
    assert.equal(off.status, 200);
    assert.equal(off.body?.privateHealthPort, false);
    state.privateHealthProbe = true;
    const on = await call(port, '/api/v1/health', auth);
    assert.equal(on.body?.privateHealthPort, true);
    assert.equal(on.body?.status, 'ok');
    const keys = Object.keys(on.body ?? {});
    assert.deepEqual(keys.filter((k) => /port|address|host|bind/i.test(k)), ['privateHealthPort']);
    assert.equal(on.text.includes(PROBE_PORT), false);
    assert.equal(on.text.includes('0.0.0.0'), false);
    assert.equal(on.text.includes('FACTORY_INTERNAL_HEALTH_PORT'), false);
    const healthz = await call(port, '/healthz', auth);
    assert.equal(healthz.body?.privateHealthPort, true);
    state.privateHealthProbe = false;
  });

  it('the probe predicate is true only for a positive port other than PORT', () => {
    assert.equal(privateHealthProbeConfigured({ PORT: '8088' }), false);
    assert.equal(privateHealthProbeConfigured({ PORT: '8088', FACTORY_INTERNAL_HEALTH_PORT: PROBE_PORT }), true);
    assert.equal(privateHealthProbeConfigured({ PORT: '8088', FACTORY_INTERNAL_HEALTH_PORT: '8088' }), false);
    assert.equal(privateHealthProbeConfigured({ PORT: '8088', FACTORY_INTERNAL_HEALTH_PORT: '0' }), false);
    assert.equal(privateHealthProbeConfigured({ PORT: '8088', FACTORY_INTERNAL_HEALTH_PORT: 'nope' }), false);
  });

  it('MCP get_setup_status and health_check return the same fields', async () => {
    state.bootstrapAdmin = 'bootstrapped';
    state.privateHealthProbe = true;
    process.env.FACTORY_RECOVERY_RUNBOOK_URL = RUNBOOK_URL;
    const principal = { actor: 'token:viewer', roles: ['viewer'] };
    const setup = (await handleMcp(
      state,
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_setup_status', arguments: {} } },
      principal,
    )) as { result?: { structuredContent?: Record<string, unknown> } };
    const setupBody = setup.result?.structuredContent;
    assert.equal(setupBody?.bootstrapAdmin, 'bootstrapped');
    assert.equal(setupBody?.recoveryRunbook, RUNBOOK_URL);
    assert.equal(setupBody?.lastLockoutRecoveredAt, '2026-11-30T18:00:00.000Z');
    const health = (await handleMcp(
      state,
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'health_check', arguments: {} } },
      principal,
    )) as { result?: { structuredContent?: Record<string, unknown> } };
    const healthBody = health.result?.structuredContent;
    assert.equal(healthBody?.privateHealthPort, true);
    assert.equal(healthBody?.status, 'ok');
    assert.equal(JSON.stringify(healthBody).includes(PROBE_PORT), false);
    delete process.env.FACTORY_RECOVERY_RUNBOOK_URL;
    state.bootstrapAdmin = 'unset';
    state.privateHealthProbe = false;
  });
});
