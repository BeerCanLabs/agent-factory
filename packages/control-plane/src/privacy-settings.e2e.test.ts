// TSK-464 (#784): Owner-approved privacy settings for personal assistants — proposals, 30-day HITL approval,
// immediate tightening, non-owner/system/scheduled refusals, cross-surface visibility, and zero-content ledger audit.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore, GrantStore, PrincipalStore } from '@beercanlabs/factory-bouncer';
import { FileConfigBackend, VersionedConfigStore } from '@beercanlabs/factory-registrar';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from './app.js';
import { IdentityLinkStore } from './identity-links.js';
import { PrivacySettingsStore } from './privacy-settings.js';

const ADMIN = 'admin-privacy-e2e';
const OWNER = 'owner-privacy-e2e';
const CO_OWNER = 'co-owner-privacy-e2e';
const APPROVER = 'approver-privacy-e2e';
const VIEWER = 'viewer-privacy-e2e';
const INGRESS = 'ingress-privacy-e2e';
const SHA = '7'.repeat(40);
const RUN_KEY = 'privacy-e2e-run-token-key-0123456789abc';

describe('Owner-approved privacy settings (#784, GAP-374, TSK-464)', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let state: FactoryState;
  let ledger: MemoryLedger;
  let port = 0;
  const tokens = new RunTokens(RUN_KEY);

  const call = async (method: string, path: string, body?: unknown, token = ADMIN) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  const mcpCall = async (token: string, name: string, args: Record<string, unknown> = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  const cartridge = (id: string) => ({
    id,
    name: id,
    memory: { archetype: 'personal-assistant' },
    skills: [
      { id: 'gmail', routes: ['google-gmail'] },
      { id: 'google-calendar', routes: ['google-calendar'] },
    ],
    roles: {
      Owner: { skills: { '*': { allow: ['*'] } } },
      Family: { skills: { 'google-calendar': { allow: ['*'] } } },
    },
  });

  const runFor = async (opts: {
    agentId?: string;
    requestedBy?: { provider: string; id: string };
    actor?: string;
    trigger?: string;
    parentRunId?: string;
    caller?: { actor: string; isOwner?: boolean; roles?: string[]; agentRoles?: string[] };
  } = {}) => {
    const agentId = opts.agentId ?? 'donna';
    const run = state.runs.create({
      agentId,
      state: 'WORKING',
      actor: opts.actor ?? 'factory:ingress',
      trigger: opts.trigger ?? 'conversation',
      ...(opts.requestedBy ? { requestedBy: opts.requestedBy } : {}),
      ...(opts.parentRunId ? { parentRunId: opts.parentRunId } : {}),
      ...(opts.caller ? { caller: opts.caller } : {}),
    } as never);
    return { run, token: await tokens.mint({ runId: run.runId, agentId }) };
  };

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-privacy-'));
    ledger = new MemoryLedger();
    state = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger,
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'owner', token: OWNER, roles: ['viewer'] },
        { name: 'co-owner', token: CO_OWNER, roles: ['viewer'] },
        { name: 'approver', token: APPROVER, roles: ['approver', 'viewer'] },
        { name: 'viewer', token: VIEWER, roles: ['viewer'] },
        { name: 'ingress', token: INGRESS, roles: ['operator', 'gatekeeper-ingress'] },
      ]),
      version: '0.1.0',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: tokens,
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      approvals: new ApprovalStore(join(dir, 'approvals')),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      resolveCommit: async () => SHA,
      secretValues: new Set(),
      defaultModel: 'gemini-2.0-flash', // as an admin sets it: nothing falls back to a name in code (M2)
      idleMs: 0,
      idleTimers: new Map(),
      identityLinks: new IdentityLinkStore(join(dir, 'links')),
      privacySettings: new PrivacySettingsStore(join(dir, 'privacy-settings.json')),
      sharedRuntime: { repo: 'https://github.com/BeerCanLabs/agent-factory', commit: SHA, image: 'ghcr.io/beercanlabs/runtime:test' },
      deployProvider: {
        buildImage: async () => { throw new Error('unused'); },
        provisionIdentity: async () => ({ identity: 'id', executionIdentity: 'exec' }),
        registerCompute: async () => {},
      },
    } as unknown as FactoryState;
    state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;

    for (const id of ['donna', 'other-bot']) {
      const reg = await call('POST', '/api/v1/agents', {
        id,
        name: id,
        soul: 'Personal assistant.',
        memory: { archetype: 'personal-assistant' },
      });
      assert.equal(reg.status, 201, JSON.stringify(reg.body));
    }
    assert.equal((await call('PUT', '/api/v1/agents/donna/owners', { owners: ['token:owner', 'token:co-owner'] })).status, 200);
    assert.equal((await call('PUT', '/api/v1/agents/donna/settings', { roles: [{ name: 'Family', skills: {} }] })).status, 200);
    assert.equal((await call('PUT', '/api/v1/agents/other-bot/owners', { owners: ['token:viewer'] })).status, 200);

    state.identityLinks!.link('discord', '100', 'token:owner', 'admin', { name: 'Dale' });
    state.identityLinks!.link('discord', '200', 'cloudflare:steph@example.com', 'admin', {
      name: 'Stephanie',
      roles: ['viewer'],
      agentRoles: { donna: ['Family'] },
    });
    state.identityLinks!.link('discord', '300', 'cloudflare:stranger@example.com', 'admin', { name: 'Stranger' });
    // Fleet admin without ownership on donna still has admin fleet role when approving via REST/MCP.
    state.identityLinks!.link('discord', '999', 'token:admin', 'admin', { name: 'Fleet Admin', roles: ['admin'] });
  });

  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('AC1: empty defaults mean unprotectedSources/privilegedSharing are empty and persisted outside notebooks', async () => {
    const ownerRun = await runFor({ requestedBy: { provider: 'discord', id: '100' } });
    const cfg = await call('GET', `/api/v1/runs/${ownerRun.run.runId}/agent-config`, undefined, ownerRun.token);
    assert.equal(cfg.status, 200);
    assert.deepEqual(cfg.body.privacySettings, { unprotectedSources: [], privilegedSharing: [] });

    const list = await call('GET', `/api/v1/runs/${ownerRun.run.runId}/privacy-settings`, undefined, ownerRun.token);
    assert.equal(list.status, 200);
    assert.deepEqual(list.body, {
      agentId: 'donna',
      unprotectedSources: [],
      privilegedSharing: [],
      pending: [],
    });
    assert.equal(existsSync(join(dir, 'privacy-settings.json')), false, 'empty defaults do not create notebook state');
  });

  it('AC2 & AC8: only an owner verified caller may propose or read privacy settings; non-owner, system, scheduled, smoke, helper, and fleet non-owner admin get 403 requester_not_owner', async () => {
    const nonOwner = await runFor({ requestedBy: { provider: 'discord', id: '200' } });
    const stranger = await runFor({ requestedBy: { provider: 'discord', id: '300' } });
    const unlinked = await runFor({ requestedBy: { provider: 'discord', id: '404' } });
    const systemRun = await runFor({ actor: 'system:cron' });
    const scheduledEvenWithOwner = await runFor({ requestedBy: { provider: 'discord', id: '100' }, trigger: 'schedule' });
    const cronRun = await runFor({ requestedBy: { provider: 'discord', id: '100' }, trigger: 'cron' });
    const smokeRun = await runFor({ requestedBy: { provider: 'discord', id: '100' }, trigger: 'smoke' });
    const helperRun = await runFor({ requestedBy: { provider: 'discord', id: '100' }, parentRunId: 'parent-1' });
    // Fleet admin speaking on donna without being an owner of donna is refused as requester_not_owner on propose/read.
    const adminNonOwnerRun = await runFor({ requestedBy: { provider: 'discord', id: '999' } });

    const pendingBefore = state.approvals.list({ state: 'pending', kind: 'change' }).length;
    for (const r of [nonOwner, stranger, unlinked, systemRun, scheduledEvenWithOwner, cronRun, smokeRun, helperRun, adminNonOwnerRun]) {
      const post = await call('POST', `/api/v1/runs/${r.run.runId}/privacy-requests`, { action: 'unprotect', source: 'gmail:church@example.org' }, r.token);
      assert.equal(post.status, 403, `propose should fail 403 for trigger=${r.run.trigger}`);
      assert.equal(post.body.error, 'requester_not_owner');

      const get = await call('GET', `/api/v1/runs/${r.run.runId}/privacy-settings`, undefined, r.token);
      assert.equal(get.status, 403, `read should fail 403 for trigger=${r.run.trigger}`);
      assert.equal(get.body.error, 'requester_not_owner');
    }
    assert.equal(state.approvals.list({ state: 'pending', kind: 'change' }).length, pendingBefore);

    // Invalid category / target validation on owner run
    const ownerRun = await runFor({ requestedBy: { provider: 'discord', id: '100' } });
    assert.equal(
      (await call('POST', `/api/v1/runs/${ownerRun.run.runId}/privacy-requests`, { action: 'share', role: 'Family', categories: ['secrets'] }, ownerRun.token)).status,
      400,
    );
    assert.equal(
      (await call('POST', `/api/v1/runs/${ownerRun.run.runId}/privacy-requests`, { action: 'share', role: 'Owner', categories: ['calendar'] }, ownerRun.token)).status,
      400,
    );
    const unknownRoleRes = await call('POST', `/api/v1/runs/${ownerRun.run.runId}/privacy-requests`, { action: 'share', role: 'Outsider', categories: ['calendar'] }, ownerRun.token);
    assert.equal(unknownRoleRes.status, 400);
    assert.equal(unknownRoleRes.body.error, 'unknown_agent_role');
    assert.equal(
      (await call('POST', `/api/v1/runs/${ownerRun.run.runId}/privacy-requests`, { action: 'unprotect', source: 'has space' }, ownerRun.token)).status,
      400,
    );
    assert.equal(
      (await call('POST', `/api/v1/runs/${ownerRun.run.runId}/privacy-requests`, { action: 'unprotect', source: 'everything' }, ownerRun.token)).status,
      400,
    );
  });

  it('AC2–AC5 & AC8: loosening waits 30 days, appears across API, MCP list_approvals, and channel prompts; owner or fleet admin approves and applies across restarts', async () => {
    const ownerRun = await runFor({ requestedBy: { provider: 'discord', id: '100' } });
    const secretChatNote = 'OWNER_CHAT_BODY_DO_NOT_LOG_987';
    const propUnprotect = await call(
      'POST',
      `/api/v1/runs/${ownerRun.run.runId}/privacy-requests`,
      { action: 'unprotect', source: 'gmail:church@example.org', note: secretChatNote },
      ownerRun.token,
    );
    assert.equal(propUnprotect.status, 202, JSON.stringify(propUnprotect.body));
    assert.equal(propUnprotect.body.state, 'pending');
    const idUnprotect = propUnprotect.body.approvalId as string;
    const ttlMs = Date.parse(propUnprotect.body.expiresAt) - Date.now();
    assert.ok(ttlMs > 29 * 24 * 60 * 60 * 1000 && ttlMs <= 30 * 24 * 60 * 60 * 1000, '30-day expiry set');

    // Duplicate proposal is idempotent without extra ledger row
    const dup = await call(
      'POST',
      `/api/v1/runs/${ownerRun.run.runId}/privacy-requests`,
      { action: 'unprotect', source: 'gmail:church@example.org' },
      ownerRun.token,
    );
    assert.equal(dup.status, 200);
    assert.equal(dup.body.approvalId, idUnprotect);

    const propShare = await call(
      'POST',
      `/api/v1/runs/${ownerRun.run.runId}/privacy-requests`,
      { action: 'share', role: 'Family', categories: ['calendar', 'contacts'] },
      ownerRun.token,
    );
    assert.equal(propShare.status, 202);
    const idShare = propShare.body.approvalId as string;

    // Ledger recorded PRIVACY_CHANGE_REQUESTED with no message content
    const reqRows = ledger.query({ agent: 'donna' }).filter((e) => (e as { action?: string }).action === 'PRIVACY_CHANGE_REQUESTED');
    assert.equal(reqRows.length, 2);
    assert.equal(JSON.stringify(ledger.query()).includes(secretChatNote), false, 'chat text never written to ledger');

    // AC8: owner's run sees pending requests in GET /runs/:id/privacy-settings before approval
    const preSettings = await call('GET', `/api/v1/runs/${ownerRun.run.runId}/privacy-settings`, undefined, ownerRun.token);
    assert.equal(preSettings.status, 200);
    assert.deepEqual(preSettings.body.unprotectedSources, []);
    assert.deepEqual(preSettings.body.privilegedSharing, []);
    assert.equal(preSettings.body.pending.length, 2);

    // AC3: appears in GET /api/v1/approvals?kind=change and MCP list_approvals (visible details only to deciders)
    const apiListAdmin = await call('GET', '/api/v1/approvals?kind=change', undefined, ADMIN);
    assert.equal(apiListAdmin.status, 200);
    const rowUnprotect = (apiListAdmin.body as any[]).find((a) => a.approvalId === idUnprotect);
    assert.ok(rowUnprotect);
    assert.equal(rowUnprotect.kind, 'change');
    assert.deepEqual(rowUnprotect.change, { type: 'privacy-unprotect', source: 'gmail:church@example.org' });

    const apiListApprover = await call('GET', '/api/v1/approvals?kind=change', undefined, APPROVER);
    assert.equal(apiListApprover.status, 200);
    const maskedRow = (apiListApprover.body as any[]).find((a) => a.approvalId === idUnprotect);
    assert.ok(maskedRow);
    assert.equal(maskedRow.change, undefined, 'non-owner approver does not see change payload');

    const mcpAdmin = await mcpCall(ADMIN, 'list_approvals', { kind: 'change' });
    assert.equal(mcpAdmin.status, 200);
    const mcpText = mcpAdmin.body.result.content[0].text as string;
    assert.ok(mcpText.includes(idUnprotect));
    assert.ok(mcpText.includes('gmail:church@example.org'));

    // AC3: appears in channel approval prompts cleanly
    const chPrompts = await call('POST', '/api/v1/ingress/approval-prompts', { agentId: 'donna' }, INGRESS);
    assert.equal(chPrompts.status, 200);
    const promptItem = (chPrompts.body.prompts as Array<{ approvalId: string; text: string }>).find((p) => p.approvalId === idUnprotect);
    assert.ok(promptItem && promptItem.text.includes('gmail:church@example.org'));

    // AC4: non-owner (including fleet `approver`, `viewer`, other agent owner, non-owner requester, run token) gets 403 / 401
    for (const badToken of [APPROVER, VIEWER]) {
      assert.equal((await call('POST', `/api/v1/approvals/${idUnprotect}`, { decision: 'approve' }, badToken)).status, 403);
    }
    assert.equal((await call('POST', `/api/v1/approvals/${idUnprotect}`, { decision: 'approve' }, ownerRun.token)).status, 401);

    // Non-owner requester cannot approve their own request even if they initiated a run -> 403
    // Verify with an approval whose run requester was Stephanie (disallowed on propose anyway, verify decide enforces mayApproveChange).
    const stephApprove = await call('POST', '/api/v1/ingress/approvals/decision', {
      code: (chPrompts.body.prompts as Array<{ approvalId: string; code: string }>).find((p) => p.approvalId === idUnprotect)!.code,
      decision: 'approve',
      agentId: 'donna',
      provider: 'discord',
      identity: '200',
      channelId: 'chan-bad',
    }, INGRESS);
    assert.notEqual(stephApprove.status, 200);

    // AC4 & AC5: owner approves unprotect; fleet admin (who is NOT an owner of donna!) approves share!
    const approve1 = await call('POST', `/api/v1/approvals/${idUnprotect}`, { decision: 'approve' }, OWNER);
    assert.equal(approve1.status, 200, JSON.stringify(approve1.body));
    assert.equal(approve1.body.applied, true);

    const approve2 = await call('POST', `/api/v1/approvals/${idShare}`, { decision: 'approve' }, ADMIN);
    assert.equal(approve2.status, 200, JSON.stringify(approve2.body));
    assert.equal(approve2.body.applied, true);

    // Settings persisted outside notebooks and served to the NEXT run's agent-config
    const reloaded = new PrivacySettingsStore(join(dir, 'privacy-settings.json')).get('donna');
    assert.deepEqual(reloaded, {
      unprotectedSources: ['gmail:church@example.org'],
      privilegedSharing: [{ role: 'Family', categories: ['calendar', 'contacts'] }],
    });

    const nextRun = await runFor({ requestedBy: { provider: 'discord', id: '100' } });
    const nextCfg = await call('GET', `/api/v1/runs/${nextRun.run.runId}/agent-config`, undefined, nextRun.token);
    assert.equal(nextCfg.status, 200);
    assert.deepEqual(nextCfg.body.privacySettings, {
      unprotectedSources: ['gmail:church@example.org'],
      privilegedSharing: [{ role: 'Family', categories: ['calendar', 'contacts'] }],
    });
    const appliedRows = ledger.query({ agent: 'donna' }).filter((e) => (e as { action?: string }).action === 'PRIVACY_CHANGE_APPLIED');
    assert.equal(appliedRows.length, 2);
  });

  it('AC6: rejection and 30-day expiry leave settings unchanged and write PRIVACY_CHANGE_REJECTED / PRIVACY_CHANGE_EXPIRED', async () => {
    const ownerRun = await runFor({ requestedBy: { provider: 'discord', id: '100' } });
    const rejReq = await call(
      'POST',
      `/api/v1/runs/${ownerRun.run.runId}/privacy-requests`,
      { action: 'unprotect', source: 'gmail:personal@example.org' },
      ownerRun.token,
    );
    assert.equal(rejReq.status, 202);
    const idRej = rejReq.body.approvalId as string;

    // Second owner (CO_OWNER) rejects
    const rejRes = await call('POST', `/api/v1/approvals/${idRej}`, { decision: 'reject' }, CO_OWNER);
    assert.equal(rejRes.status, 200);
    assert.equal(state.approvals.get(idRej)!.state, 'rejected');
    const rejLedger = ledger.query({ agent: 'donna' }).filter((e) => (e as { action?: string }).action === 'PRIVACY_CHANGE_REJECTED');
    assert.equal(rejLedger.some((e) => e.approvalId === idRej), true);

    // 30-day expiry simulation: request with 1ms TTL lapses -> cannot be approved -> writes PRIVACY_CHANGE_EXPIRED once
    const stale = state.approvals.requestChange({
      runId: ownerRun.run.runId,
      agentId: 'donna',
      change: { type: 'privacy-share', role: 'Family', categories: ['finance'] },
      ttlMs: 1,
    });
    assert.ok('approval' in stale);
    const idStale = stale.approval.approvalId;
    await new Promise((r) => setTimeout(r, 15));

    const decideExpired = await call('POST', `/api/v1/approvals/${idStale}`, { decision: 'approve' }, OWNER);
    assert.equal(decideExpired.status, 409);
    assert.equal(state.approvals.get(idStale)!.state, 'expired');
    const expLedger = ledger.query({ agent: 'donna' }).filter((e) => (e as { action?: string }).action === 'PRIVACY_CHANGE_EXPIRED');
    assert.equal(expLedger.filter((e) => e.approvalId === idStale).length, 1);

    // Settings still do not include rejected source or expired category
    const current = state.privacySettings!.get('donna');
    assert.equal(current.unprotectedSources.includes('gmail:personal@example.org'), false);
    assert.equal(current.privilegedSharing.some((p) => p.categories.includes('finance')), false);
  });

  it('AC7: tightening applies immediately with no approval and records PRIVACY_CHANGE_APPLIED { tightening: true }', async () => {
    const ownerRun = await runFor({ requestedBy: { provider: 'discord', id: '100' } });

    // Remove unprotected source immediately
    const tight1 = await call(
      'POST',
      `/api/v1/runs/${ownerRun.run.runId}/privacy-requests`,
      { action: 'protect', source: 'gmail:church@example.org' },
      ownerRun.token,
    );
    assert.equal(tight1.status, 200, JSON.stringify(tight1.body));
    assert.equal(tight1.body.applied, true);
    assert.equal(tight1.body.tightening, true);

    // Partially revoke only `contacts` from Family, leaving `calendar`
    const tight2 = await call(
      'POST',
      `/api/v1/runs/${ownerRun.run.runId}/privacy-requests`,
      { action: 'revoke', role: 'Family', categories: ['contacts'] },
      ownerRun.token,
    );
    assert.equal(tight2.status, 200, JSON.stringify(tight2.body));
    assert.equal(tight2.body.applied, true);
    assert.deepEqual(state.privacySettings!.get('donna'), {
      unprotectedSources: [],
      privilegedSharing: [{ role: 'Family', categories: ['calendar'] }],
    });

    // Revoke remaining role entry completely
    const tight3 = await call(
      'POST',
      `/api/v1/runs/${ownerRun.run.runId}/privacy-requests`,
      { action: 'revoke', role: 'Family' },
      ownerRun.token,
    );
    assert.equal(tight3.status, 200);
    assert.deepEqual(state.privacySettings!.get('donna'), { unprotectedSources: [], privilegedSharing: [] });

    const tightRows = ledger
      .query({ agent: 'donna' })
      .filter((e) => (e as { action?: string }).action === 'PRIVACY_CHANGE_APPLIED' && e.tightening === true);
    assert.equal(tightRows.length, 3);
  });
});
