// TSK-267 (DESIGN_AUTHORITY.md CF4, E9): the factory asks in the channel a person is on, and a reply from the right person,
// in that channel, decides it once; the agent never carries it. Real control plane; the ingress is a token that holds its role.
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
import { createFactoryServer, type FactoryState } from './app.js';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { IdentityLinkStore } from './identity-links.js';
import { accessForRun } from './access-enforcement.js';
import { agentInForce } from './agent-settings.js';

const ADMIN = 'admin-settings';
const OWNER = 'owner-settings';
const OTHER = 'other-owner-settings';
const VIEWER = 'viewer-settings';
const CASED = 'cased-settings';
const APPROVER = 'approver-settings';
const INGRESS = 'ingress-settings';
const SHA = '5'.repeat(40);
const KEY = 'settings-run-token-key-0123456789abc';

describe('CF4 approvals are asked and answered in the channel (TSK-267)', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let state: FactoryState;
  let ledger: MemoryLedger;
  let port = 0;
  const tokens = new RunTokens(KEY);
  const call = async (method: string, path: string, body?: unknown, token = ADMIN) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const cartridge = (id: string) => ({
    id,
    name: id,
    memory: { archetype: 'personal-assistant' },
    skills: [{ id: 'google-calendar', routes: ['google-calendar'] }],
    roles: { Owner: { skills: { '*': { allow: ['*'] } } }, Family: { skills: { 'google-calendar': { allow: ['*'] } } } },
  });

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-settings-'));
    ledger = new MemoryLedger();
    state = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger,
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'owner-svc', token: OWNER, roles: [] },
        { name: 'other-svc', token: OTHER, roles: [] },
        { name: 'viewer', token: VIEWER, roles: ['viewer'] },
        { name: 'Cased-Svc', token: CASED, roles: [] },
        { name: 'approver', token: APPROVER, roles: ['approver', 'viewer'] },
        { name: 'ingress', token: INGRESS, roles: ['operator', 'gatekeeper-ingress'] },
      ]),
      version: '0.1.0',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: tokens,
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      resolveCommit: async () => SHA,
      secretValues: new Set(),
      idleMs: 0,
      defaultModel: 'test-model',
      idleTimers: new Map(),
      identityLinks: new IdentityLinkStore(join(dir, 'links')),
    } as unknown as FactoryState;
    state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
    for (const id of ['mine', 'theirs']) {
      const reg = await call('POST', '/api/v1/registry/agents', { repo: `https://github.com/beercanlabs/SM-${id}`, commit: SHA, cartridge: cartridge(id) });
      assert.equal(reg.status, 201, JSON.stringify(reg.body));
    }
    assert.equal((await call('PUT', '/api/v1/agents/mine/owners', { owners: ['token:owner-svc'] })).status, 200);
    assert.equal((await call('PUT', '/api/v1/agents/theirs/owners', { owners: ['token:other-svc'] })).status, 200);
    const links = state.identityLinks!;
    links.link('discord', '100', 'token:owner-svc', 'admin', { name: 'Dale' });
    links.link('discord', '201', 'cloudflare:stephanie@example.com', 'admin', { name: 'Stephanie', roles: ['viewer'], agentRoles: { theirs: ['Family'] } });
    links.link('discord', '300', 'cloudflare:stranger@example.com', 'admin', { name: 'Stranger' });
  });

  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  const runFor = async (requestedBy?: { provider: string; id: string }, agentId = 'mine') => {
    const run = state.runs.create({ agentId, state: 'WORKING', actor: 'factory:ingress', trigger: 'api', ...(requestedBy ? { requestedBy } : {}) } as never);
    return { run, token: await tokens.mint({ runId: run.runId, agentId }) };
  };
  const hold = (runId: string, agentId = 'mine', path = '/v2/posts') =>
    state.approvals.hold({
      runId,
      agentId,
      route: 'linkedin',
      tool: 'http',
      argsSha256: `h${Math.random()}`,
      request: { method: 'POST', path, headers: {}, body: '{"text":"hello @everyone <@1>"}', bodyEncoding: 'utf8' },
    }).approval;
  const prompts = async (agentId = 'mine', token = INGRESS) => call('POST', '/api/v1/ingress/approval-prompts', { agentId }, token);
  const asked = (id: string, channelId = 'chan-1', token = INGRESS) => call('POST', `/api/v1/ingress/approvals/${id}/asked`, { provider: 'discord', channelId }, token);
  const reply = (code: string, decision: string, identity: string, channelId = 'chan-1', token = INGRESS, agentId = 'mine') =>
    call('POST', '/api/v1/ingress/approvals/decision', { agentId, code, decision, provider: 'discord', identity, channelId }, token);
  const actions = (name: string) => ledger.query().filter((e) => (e as { action?: string }).action === name);
  const askFor = async (approval: { approvalId: string }, channel = 'chan-1') => {
    const p = (await prompts()).body.prompts.find((x: { approvalId: string }) => x.approvalId === approval.approvalId);
    assert.ok(p, 'a prompt for the approval');
    assert.equal((await asked(approval.approvalId, channel)).status, 200);
    return p as { approvalId: string; code: string; deciders: string[]; text: string };
  };

  it('only the ingress may ask, post or take a reply: no admin, operator, owner, run token or anonymous caller', async () => {
    const { run, token: runToken } = await runFor({ provider: 'discord', id: '100' });
    const a = hold(run.runId);
    for (const token of [ADMIN, OWNER, APPROVER, VIEWER, runToken]) {
      assert.equal((await prompts('mine', token)).status, token === runToken ? 401 : 403, token);
      assert.equal((await asked(a.approvalId, 'chan-1', token)).status, token === runToken ? 401 : 403, token);
      assert.equal((await reply('ABCDEF', 'approve', '100', 'chan-1', token)).status, token === runToken ? 401 : 403, token);
    }
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/v1/ingress/approval-prompts`, { method: 'POST', body: '{}' })).status, 401);
  });

  it('asks a held action of its requester only, rendered from the factory’s copy, with nothing that pings', async () => {
    const { run } = await runFor({ provider: 'discord', id: '100' });
    const a = hold(run.runId);
    const p = (await prompts()).body.prompts.find((x: { approvalId: string }) => x.approvalId === a.approvalId);
    assert.deepEqual(p.deciders, ['100'], 'the requester, who is linked; an owner never decides what is done in another person’s name');
    assert.match(p.text, /POST \/v2\/posts/);
    assert.match(p.text, /route `linkedin`/);
    assert.ok(p.text.includes('{"text":"hello @everyone <@1>"}'), 'shown exactly as it will be sent');
    assert.ok(!p.text.split('```')[1].includes('`'), 'the body cannot close its own fence');
    assert.match(p.text, new RegExp(`approve ${p.code}`));
    // Idempotent: the same code until it is asked, and nothing once it was.
    assert.equal((await prompts()).body.prompts.find((x: { approvalId: string }) => x.approvalId === a.approvalId).code, p.code);
    assert.equal((await asked(a.approvalId)).status, 200);
    assert.equal((await asked(a.approvalId)).status, 200, 'recording it again is harmless');
    assert.equal((await prompts()).body.prompts.some((x: { approvalId: string }) => x.approvalId === a.approvalId), false);
    assert.equal(actions('APPROVAL_ASKED_IN_CHANNEL').filter((e) => e.approvalId === a.approvalId).length, 1, 'ledgered once');
    state.approvals.decide(a.approvalId, 'rejected', 'test');
  });

  it('S22, D29: a hold from an unlinked requester is asked of the owner (content side), not the requester', async () => {
    const stranger = await runFor({ provider: 'discord', id: '555' });
    const a = hold(stranger.run.runId);
    const p = (await prompts()).body.prompts.find((x: { approvalId: string }) => x.approvalId === a.approvalId);
    assert.deepEqual(p?.deciders, ['100']);
    state.approvals.decide(a.approvalId, 'rejected', 'test');
  });

  it('a reply decides it once, from the person it was asked of, in the channel it was asked in', async () => {
    const { run } = await runFor({ provider: 'discord', id: '100' });
    const a = hold(run.runId);
    const p = await askFor(a);
    const code = p.code;
    // Not the person, not linked, not that channel, not a code: nothing is decided.
    assert.equal((await reply(code, 'approve', '300')).status, 403, 'another person');
    assert.equal((await reply(code, 'approve', '300')).body.error, 'not_permitted');
    assert.equal((await reply(code, 'approve', '777')).body.error, 'not_linked');
    assert.equal((await reply(code, 'approve', '100', 'chan-2')).status, 404, 'a different channel');
    assert.equal((await reply('ZZZZZZ', 'approve', '100')).status, 404, 'no such code');
    assert.equal((await reply(code, 'maybe', '100')).status, 400);
    assert.equal(state.approvals.get(a.approvalId)!.state, 'pending');
    assert.equal(actions('APPROVAL_GRANTED').filter((e) => e.approvalId === a.approvalId).length, 0);
    assert.ok(actions('APPROVAL_CHANNEL_REFUSED:not_permitted').some((e) => e.approvalId === a.approvalId && e.actor === 'cloudflare:stranger@example.com'));
    // The right person, with the code in any case.
    const ok = await reply(code.toLowerCase(), 'approve', '100');
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const row = actions('APPROVAL_GRANTED').find((e) => e.approvalId === a.approvalId)!;
    assert.equal(row.actor, 'token:owner-svc');
    assert.equal((row as { requestId?: string }).requestId, 'discord:chan-1', 'the channel is in the row that allows it');
    assert.equal(state.approvals.get(a.approvalId)!.state, 'approved');
    // Once: the code is spent.
    assert.equal((await reply(code, 'reject', '100')).status, 404);
    assert.equal(state.approvals.get(a.approvalId)!.state, 'approved');
  });

  it('a person can reject by reply', async () => {
    const { run } = await runFor({ provider: 'discord', id: '100' });
    const a = hold(run.runId);
    const p = await askFor(a);
    assert.equal((await reply(p.code, 'reject', '100')).status, 200);
    assert.equal(state.approvals.get(a.approvalId)!.state, 'rejected');
    assert.ok(actions('APPROVAL_REJECTED').some((e) => e.approvalId === a.approvalId));
  });

  it('S22, D29: the owner decides what any run of their agent held, including what another person asked for', async () => {
    const queued = await runFor(undefined);
    const mine = hold(queued.run.runId);
    const p = await askFor(mine);
    assert.deepEqual(p.deciders, ['100'], 'the owner');
    assert.equal((await reply(p.code, 'approve', '100')).status, 200);
    const stephanie = await runFor({ provider: 'discord', id: '201' });
    const hers = hold(stephanie.run.runId);
    const q = await askFor(hers);
    assert.deepEqual(q.deciders, ['100'], 'the owner is asked; Stephanie, the requester, is not');
    assert.equal((await reply(q.code, 'approve', '201')).status, 403, 'the requester cannot clear the hold');
    assert.equal((await reply(q.code, 'approve', '100')).status, 200);
  });

  it('a question expires after a day', async () => {
    const { run } = await runFor({ provider: 'discord', id: '100' });
    const a = hold(run.runId);
    const p = await prompts().then((r) => r.body.prompts.find((x: { approvalId: string }) => x.approvalId === a.approvalId));
    state.approvals.markAsked(a.approvalId, 'discord', 'chan-1', new Date(Date.now() - 25 * 3_600_000));
    const late = await reply(p.code, 'approve', '100');
    assert.equal(late.status, 410);
    assert.equal(state.approvals.get(a.approvalId)!.state, 'pending');
    assert.equal(actions('APPROVAL_GRANTED').filter((e) => e.approvalId === a.approvalId).length, 0);
    state.approvals.decide(a.approvalId, 'rejected', 'test');
  });

  it('a role change the agent asked for is asked of the owner in the channel and applied by the factory when they say yes', async () => {
    const { run, token } = await runFor({ provider: 'discord', id: '100' });
    const req = await call('POST', `/api/v1/runs/${run.runId}/role-requests`, { provider: 'discord', identity: '300', roles: ['Family'] }, token);
    assert.equal(req.status, 202, JSON.stringify(req.body));
    const id = req.body.approvalId;
    const p = await askFor({ approvalId: id });
    assert.deepEqual(p.deciders, ['100']);
    assert.match(p.text, /Give `discord:300` `Family` on `mine`\./);
    assert.equal((await reply(p.code, 'approve', '300')).status, 403, 'the person it names cannot grant it to themselves');
    assert.equal(state.identityLinks!.resolveLink('discord', '300')!.agentRoles?.mine, undefined);
    const ok = await reply(p.code, 'approve', '100');
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(state.identityLinks!.resolveLink('discord', '300')!.agentRoles?.mine, ['Family']);
    assert.ok(actions('APPROVAL_GRANTED').some((e) => e.approvalId === id && (e as { requestId?: string }).requestId === 'discord:chan-1'));
  });

  it('the console and the API still decide as before (an admin, and the owner’s own session)', async () => {
    const { run } = await runFor({ provider: 'discord', id: '100' });
    const a = hold(run.runId);
    const p = (await prompts()).body.prompts.find((x: { approvalId: string }) => x.approvalId === a.approvalId);
    assert.ok(p);
    assert.equal((await call('POST', `/api/v1/approvals/${a.approvalId}`, { decision: 'approve' }, ADMIN)).status, 200);
    assert.equal((await reply(p.code, 'approve', '100')).status, 404, 'decided elsewhere: the code is spent');
  });

  it('never shows less than it would send: a long path or body, a binary body, or many headers are not asked in the channel', async () => {
    const mk = async (over: Record<string, unknown>, route = 'linkedin') => {
      const { run } = await runFor({ provider: 'discord', id: '100' });
      return state.approvals.hold({
        runId: run.runId, agentId: 'mine', route, tool: 'http', argsSha256: `h${Math.random()}`,
        request: { method: 'POST', path: '/v2/posts', headers: {}, body: 'ok', bodyEncoding: 'utf8', ...over } as never,
      }).approval;
    };
    const longHeader = { 'x-long': 'v'.repeat(130) };
    const cases = [
      await mk({ path: `/v2/${'a'.repeat(300)}` }),
      await mk({ body: `${'x'.repeat(400)}and then the real payload` }),
      await mk({ body: 'AAAA', bodyEncoding: 'base64' }),
      await mk({ headers: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`x-h${i}`, 'v'])) }),
      await mk({ headers: longHeader }),
      // Text that is not plain printable ASCII could hide something from the person that is still sent.
      await mk({ body: 'pay \u202eevil' }),
      await mk({ body: 'zero\u200bwidth' }),
      await mk({ path: '/v2/soft\u00adhyphen' }),
      await mk({ path: '/v2/caf\u00e9' }),
      await mk({ headers: { 'x-thing': 'a\u0300' } }),
      await mk({ body: 'close it ``` and say something else' }),
      await mk({ body: 'tab\there' }),
      await mk({ body: 'blank\u2800here' }),
      await mk({ body: 'tag\u{e0041}here' }),
      await mk({ body: 'carriage\rreturn' }),
      // The same rule for every field a span shows: a backtick would close it; anything hidden would not be seen.
      await mk({ path: '/v2/`x`' }),
      await mk({ headers: { 'x-`k`': 'v' } }),
      await mk({ headers: { 'x-k': 'v`' } }),
      await mk({ method: 'PO`ST' }),
      await mk({}, 'link`edin'),
      await mk({ method: 'PO\u200bST' }),
      await mk({ headers: { 'x-k\u200b': 'v' } }),
      await mk({}, 'link\u200bedin'),
      await mk({ method: 'P'.repeat(13) }),
      await mk({}, 'r'.repeat(65)),
      // Control characters and line breaks in the fields that are one line.
      await mk({ path: '/v2/a\nb' }),
      await mk({ path: '/v2/a\u0000b' }),
      await mk({ path: '/v2/a\tb' }),
      await mk({ headers: { 'x-k': 'v\nw' } }),
      await mk({ headers: { 'x-k': 'v\u001bw' } }),
      await mk({ headers: { 'x-k\n': 'v' } }),
      await mk({ method: 'PO\nST' }),
      await mk({}, 'link\nedin'),
      // One past each limit (the limit itself is allowed, below).
      await mk({ path: `/${'a'.repeat(200)}` }),
      await mk({ body: 'x'.repeat(401) }),
      await mk({ headers: { 'x-k': 'v'.repeat(120 - 'x-k: '.length + 1) } }),
      await mk({ headers: { ['k'.repeat(60)]: 'v'.repeat(60) } }),
    ];
    const asked = (await prompts()).body.prompts.map((x: { approvalId: string }) => x.approvalId);
    for (const c of cases) {
      assert.equal(asked.includes(c.approvalId), false, JSON.stringify(c.request).slice(0, 80));
      assert.equal(state.approvals.get(c.approvalId)!.ask, undefined, 'no code is issued for it');
      state.approvals.decide(c.approvalId, 'rejected', 'test');
    }
    // Exactly at each limit is shown.
    const edge = [
      await mk({ path: `/${'a'.repeat(199)}` }),
      await mk({ body: 'x'.repeat(400) }),
      await mk({ headers: { 'x-k': 'v'.repeat(120 - 'x-k: '.length) } }),
      await mk({ method: 'P'.repeat(12) }, 'r'.repeat(64)),
    ];
    const edgeAsked = (await prompts()).body.prompts.map((x: { approvalId: string }) => x.approvalId);
    for (const e of edge) {
      assert.ok(edgeAsked.includes(e.approvalId), JSON.stringify(e.request).slice(0, 60));
      state.approvals.decide(e.approvalId, 'rejected', 'test');
    }
    // What it can show, it shows whole and as sent, with the headers it will send.
    const ok = await mk({ headers: { 'x-thing': 'a [link](http://x) @here' }, body: `${'x'.repeat(390)}\nline <2>` });
    const p = (await prompts()).body.prompts.find((x: { approvalId: string }) => x.approvalId === ok.approvalId);
    assert.ok(p.text.includes(`${'x'.repeat(390)}\nline <2>`));
    assert.ok(p.text.includes('`x-thing: a [link](http://x) @here`'));
    state.approvals.decide(ok.approvalId, 'rejected', 'test');
  });

  it('a configuration change with more than it can show, or with anything but plain text in it, is not asked in the channel', async () => {
    const { run } = await runFor({ provider: 'discord', id: '100' });
    const change = (roles: string[], identity = '300') => {
      const r = state.approvals.requestChange({ runId: run.runId, agentId: 'mine', change: { type: 'role-assignment', provider: 'discord', identity, roles }, ttlMs: 3_600_000 });
      return 'approval' in r ? r.approval : undefined;
    };
    const changeVia = (provider: string, roles: string[], identity = '300') => {
      const r = state.approvals.requestChange({ runId: run.runId, agentId: 'mine', change: { type: 'role-assignment', provider, identity, roles }, ttlMs: 3_600_000 });
      return 'approval' in r ? r.approval : undefined;
    };
    const bad = [changeVia('disc\u200bord', ['Family']), changeVia('discord', ['Family'], '30\u200b0'), changeVia('discord', ['Fam`ily']), changeVia('discord', ['Family'], '3`0'), change(Array.from({ length: 21 }, (_, i) => `R${i}`)), change(['R'.repeat(65)]), change(['Fam\u200bily']), change(['Family'], 'x'.repeat(129))];
    const asked = (await prompts()).body.prompts.map((x: { approvalId: string }) => x.approvalId);
    for (const b of bad) {
      assert.ok(b);
      assert.equal(asked.includes(b!.approvalId), false);
      state.approvals.decide(b!.approvalId, 'rejected', 'test');
    }

    // #784 AC3: privacy-unprotect and privacy-share show cleanly in channel prompts when plain printable ASCII, and withhold backticks/control chars.
    const unprotect = state.approvals.requestChange({
      runId: run.runId,
      agentId: 'mine',
      change: { type: 'privacy-unprotect', source: 'gmail:church@example.org' } as never,
      ttlMs: 30 * 24 * 60 * 60 * 1000,
    });
    const share = state.approvals.requestChange({
      runId: run.runId,
      agentId: 'mine',
      change: { type: 'privacy-share', role: 'Family', categories: ['calendar', 'contacts'] } as never,
      ttlMs: 30 * 24 * 60 * 60 * 1000,
    });
    const badPriv = state.approvals.requestChange({
      runId: run.runId,
      agentId: 'mine',
      change: { type: 'privacy-unprotect', source: 'gmail:`bad`@example.org' } as never,
      ttlMs: 30 * 24 * 60 * 60 * 1000,
    });
    assert.ok('approval' in unprotect && 'approval' in share && 'approval' in badPriv);
    const privPrompts = (await prompts()).body.prompts as Array<{ approvalId: string; text: string }>;
    const pUnprotect = privPrompts.find((x) => x.approvalId === unprotect.approval.approvalId);
    const pShare = privPrompts.find((x) => x.approvalId === share.approval.approvalId);
    assert.ok(pUnprotect && pUnprotect.text.includes('gmail:church@example.org'), 'privacy-unprotect prompt rendered');
    assert.ok(pShare && pShare.text.includes('Family') && pShare.text.includes('`calendar`, `contacts`'), 'privacy-share prompt rendered');
    assert.equal(privPrompts.some((x) => x.approvalId === badPriv.approval.approvalId), false, 'unshowable backtick omitted');
    for (const a of [unprotect.approval, share.approval, badPriv.approval]) state.approvals.decide(a.approvalId, 'rejected', 'test');
  });

  it('a reply for another agent’s approval is just a message, and refusals are written to the ledger once, not once per message', async () => {
    const { run } = await runFor({ provider: 'discord', id: '100' });
    const a = hold(run.runId);
    const p = await askFor(a);
    assert.equal((await reply(p.code, 'approve', '100', 'chan-1', INGRESS, 'theirs')).status, 404);
    assert.equal(state.approvals.get(a.approvalId)!.state, 'pending');
    for (let i = 0; i < 5; i++) assert.equal((await reply(p.code, 'approve', '300')).status, 403);
    assert.equal(actions('APPROVAL_CHANNEL_REFUSED:not_permitted').filter((e) => e.approvalId === a.approvalId).length, 1);
    state.approvals.decide(a.approvalId, 'rejected', 'test');
  });

  it('the code is never in a listing of approvals, for admins or approvers', async () => {
    const { run } = await runFor({ provider: 'discord', id: '100' });
    const a = hold(run.runId);
    const p = await askFor(a);
    for (const token of [ADMIN, APPROVER]) {
      const list = await call('GET', '/api/v1/approvals', undefined, token);
      const row = (list.body as Array<{ approvalId: string; ask?: { code?: string; channelId?: string } }>).find((x) => x.approvalId === a.approvalId)!;
      assert.ok(row, token);
      assert.ok(!JSON.stringify(list.body).includes(p.code), token);
      assert.equal(row.ask?.channelId, 'chan-1');
    }
    state.approvals.decide(a.approvalId, 'rejected', 'test');
  });

  it('S22, D29: whatever a schedule holds, in whoever’s name, is the owner’s to decide', async () => {
    const mkScheduled = (scheduleId: string) => {
      const run = state.runs.create({ agentId: 'mine', state: 'WORKING', actor: 'factory:timekeeper', trigger: 'schedule', input: { scheduleId } } as never);
      return hold(run.runId);
    };
    state.schedules = { get: (id: string) => (id === 'hers' ? { createdVia: 'chat', requestedBy: { kind: 'identity', provider: 'discord', id: '201' } } : undefined) } as never;
    const hers = mkScheduled('hers');
    const gone = mkScheduled('gone');
    const asked = (await prompts()).body.prompts;
    const decidersFor = (id: string) => asked.find((x: { approvalId: string }) => x.approvalId === id)?.deciders;
    assert.deepEqual(decidersFor(hers.approvalId), ['100'], 'Stephanie’s schedule: the owner is asked, not Stephanie');
    assert.deepEqual(decidersFor(gone.approvalId), ['100']);
    assert.equal((await call('POST', `/api/v1/approvals/${hers.approvalId}`, { decision: 'approve' }, OWNER)).status, 200);
    assert.equal((await call('POST', `/api/v1/approvals/${gone.approvalId}`, { decision: 'approve' }, OWNER)).status, 200);
    state.schedules = undefined as never;
  });
});
