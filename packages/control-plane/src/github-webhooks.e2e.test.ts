// GAP-258, TSK-344: GitHub App webhooks into an agent's own /hooks/:agentId: the event and delivery travel with the
// run, a conductor gets one mapped conductor event, the app's webhook secret signs the config-only path, and a
// delivery id starts at most one run.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFactoryServer, type FactoryState } from './app.js';
import { CHECK_STATE_CLAIM_MS, CheckStateLog, checkCompletedKey, checkStateOf, conductorEventFor, DeliveryLog, fleetConfigAllowsRepo, opsEventFor, queuedCheckCompletedRun, UNNAMED_DELIVERY_KEEP_MS } from './github-webhooks.js';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';

const SHA = 'a'.repeat(40);
const repo = { full_name: 'BeerCanLabs/sdlc-sandbox' };

describe('conductorEventFor maps GitHub events to sdlc-on-event events', () => {
  const map = (event: string, payload: unknown, self?: string | string[]) => conductorEventFor(event, payload, self);
  it('issues: a plan issue is plan-submitted; any other new issue is issue-opened', () => {
    assert.deepEqual(map('issues', { action: 'opened', repository: repo, issue: { number: 3, labels: [{ name: 'sdlc:plan' }] } }), { event: { type: 'plan-submitted', repo: repo.full_name, issue: 3 } });
    assert.deepEqual(map('issues', { action: 'labeled', label: { name: 'sdlc:plan' }, repository: repo, issue: { number: 3, labels: [] } }), { event: { type: 'plan-submitted', repo: repo.full_name, issue: 3 } });
    assert.deepEqual(map('issues', { action: 'opened', repository: repo, issue: { number: 4, labels: [] } }), { event: { type: 'issue-opened', repo: repo.full_name, issue: 4 } });
    assert.deepEqual(map('issues', { action: 'labeled', label: { name: 'triage:story' }, repository: repo, issue: { number: 4 } }), { event: { type: 'triage-result', repo: repo.full_name, issue: 4 } });
    assert.deepEqual(map('issues', { action: 'labeled', label: { name: 'ready' }, repository: repo, issue: { number: 4 } }), { event: { type: 'story-ready', repo: repo.full_name } });
    assert.ok('ignored' in map('issues', { action: 'closed', repository: repo, issue: { number: 4 } }));
  });
  it("the agent's own labels and comments never wake it again", () => {
    assert.ok('ignored' in map('issues', { action: 'labeled', label: { name: 'sdlc:plan' }, sender: { login: 'flow-app[bot]' }, repository: repo, issue: { number: 3 } }, 'flow-app[bot]'));
    assert.ok('ignored' in map('issue_comment', { action: 'created', sender: { login: 'Flow-App[bot]' }, repository: repo, issue: { number: 3 }, comment: { id: 9, body: '/approve' } }, 'flow-app[bot]'));
    // ...but its merges still do: the next story hangs on them.
    assert.deepEqual(map('pull_request', { action: 'closed', sender: { login: 'flow-app[bot]' }, repository: repo, pull_request: { number: 7, merged: true, head: { ref: 'sdlc/story-1' } } }, 'flow-app[bot]'), { event: { type: 'pr-merged', repo: repo.full_name, pr: 7 } });
  });
  it('jury #522 G1: with an app per owner, every one of the agent\'s apps is self', () => {
    const selves = ['flow-bcl[bot]', 'flow-getdraft[bot]'];
    assert.ok('ignored' in map('issue_comment', { action: 'created', sender: { login: 'Flow-GetDraft[bot]' }, repository: repo, issue: { number: 3 }, comment: { id: 9, body: '/approve' } }, selves));
    assert.ok('ignored' in map('issues', { action: 'labeled', label: { name: 'sdlc:plan' }, sender: { login: 'flow-bcl[bot]' }, repository: repo, issue: { number: 3 } }, selves));
    assert.ok('event' in map('issue_comment', { action: 'created', sender: { login: 'dale' }, repository: repo, issue: { number: 3 }, comment: { id: 9, body: '/approve' } }, selves));
    assert.ok('event' in map('issue_comment', { action: 'created', sender: { login: '' }, repository: repo, issue: { number: 3 }, comment: { id: 9, body: '/approve' } }, ['']), 'an empty login is never self');
  });
  it('pull requests, reviews and CI', () => {
    assert.deepEqual(map('pull_request', { action: 'synchronize', repository: repo, pull_request: { number: 7 } }), { event: { type: 'pr-updated', repo: repo.full_name, pr: 7 } });
    assert.deepEqual(map('pull_request', { action: 'closed', repository: repo, pull_request: { number: 8, merged: true, head: { ref: 'sdlc/plan-x' } } }), { event: { type: 'plan-merged', repo: repo.full_name, pr: 8 } });
    assert.deepEqual(map('pull_request', { action: 'closed', repository: repo, pull_request: { number: 8, merged: false } }), { event: { type: 'review-outcome', repo: repo.full_name, pr: 8 } });
    assert.deepEqual(map('pull_request', { action: 'labeled', label: { name: 'needs-split' }, repository: repo, pull_request: { number: 8 } }), { event: { type: 'review-outcome', repo: repo.full_name, pr: 8 } });
    assert.deepEqual(map('issue_comment', { action: 'created', repository: repo, issue: { number: 7, pull_request: {} }, comment: { id: 5, body: 'clean\n<!-- sdlc-review: {} -->' } }), { event: { type: 'review-outcome', repo: repo.full_name, pr: 7 } });
    assert.deepEqual(map('issue_comment', { action: 'created', repository: repo, issue: { number: 7 }, comment: { id: 5, body: '/approve cap $2,500' } }), { event: { type: 'approval-signal', repo: repo.full_name, number: 7, comment_id: 5 } });
    assert.deepEqual(map('check_suite', { action: 'completed', repository: repo, check_suite: { head_sha: SHA } }), { event: { type: 'check-completed', repo: repo.full_name, sha: SHA } });
    assert.deepEqual(map('status', { state: 'success', sha: SHA, repository: repo }), { event: { type: 'check-completed', repo: repo.full_name, sha: SHA } });
    assert.ok('ignored' in map('status', { state: 'pending', sha: SHA, repository: repo }));
    assert.ok('ignored' in map('check_run', { action: 'completed', repository: repo, check_run: { head_sha: SHA } }), 'one wake per CI result (the suite), not per job');
    assert.ok('ignored' in map('ping', { zen: 'x' }));
    assert.ok('ignored' in map('issue_comment', { action: 'created', repository: repo, issue: { number: 7 }, comment: { id: 5, body: 'just chatting' } }));
  });
});

describe('check-completed state (#1278)', () => {
  const suite = (id: number, over: Record<string, unknown> = {}) => ({
    action: 'completed',
    repository: repo,
    check_suite: { head_sha: SHA, id, conclusion: 'success', latest_check_runs_count: 1, app: { slug: 'github-actions' }, ...over },
  });
  it('repeated sync suites share a state; a new conclusion, run count, named check or status context does not', () => {
    const sync = checkStateOf('check_suite', suite(1));
    assert.equal(sync, 'suite:github-actions:success:n1');
    assert.equal(checkStateOf('check_suite', suite(179)), sync, 'a new suite id on an unchanged commit is the same state');
    assert.equal(checkStateOf('check_suite', suite(2, { conclusion: 'failure' })), 'suite:github-actions:failure:n1');
    assert.equal(checkStateOf('check_suite', suite(3, { latest_check_runs_count: 2 })), 'suite:github-actions:success:n2', 'more checks finished');
    const named = (name: string, conclusion = 'success') => suite(4, { check_runs: [{ name, conclusion }] });
    assert.equal(checkStateOf('check_suite', named('sync')), 'suite:github-actions:success:sync=success');
    assert.notEqual(checkStateOf('check_suite', named('test')), checkStateOf('check_suite', named('sync')));
    assert.equal(checkStateOf('status', { state: 'success', sha: SHA, context: 'ci/test', repository: repo }), 'status:ci/test:success');
    assert.equal(checkStateOf('status', { state: 'pending', sha: SHA, repository: repo }), undefined);
    assert.equal(checkStateOf('issues', { action: 'opened' }), undefined);
  });
  it('a queued run absorbs the same state, and a legacy queued run still absorbs the commit', () => {
    const sha = 'd'.repeat(40);
    const input = (state?: string) => ({ event: { type: 'check-completed', repo: 'Acme/Widget', sha }, ...(state ? { checkState: state } : {}) });
    const queued = (state?: string) => [{ runId: 'r1', state: 'QUEUED', input: input(state) }];
    const same = 'suite:github-actions:success:n1';
    assert.equal(queuedCheckCompletedRun(queued(same), input(same)), 'r1');
    assert.equal(queuedCheckCompletedRun(queued(same), input('suite:github-actions:failure:n1')), undefined);
    assert.equal(queuedCheckCompletedRun(queued(), input('suite:github-actions:failure:n1')), 'r1', 'no recorded state: the #917 queued run reads the checks when it starts');
    assert.equal(queuedCheckCompletedRun([{ runId: 'r1', state: 'WORKING', input: input(same) }], input(same)), undefined, 'a running run is remembered by the state log, not the queue');
  });
  it('fleet config drops a repo it does not list, and says nothing when there is no config', () => {
    const fleet = { SDLC_FLEET_CONFIG: JSON.stringify({ repos: { 'BeerCanLabs/agent-factory': { branch: 'main' } } }) };
    assert.equal(fleetConfigAllowsRepo(fleet, 'BeerCanLabs/agent-factory'), true);
    assert.equal(fleetConfigAllowsRepo(fleet, 'beercanlabs/agent-factory'), true);
    assert.equal(fleetConfigAllowsRepo(fleet, 'BeerCanLabs/submind-aws'), false);
    assert.equal(fleetConfigAllowsRepo(undefined, 'BeerCanLabs/submind-aws'), undefined);
    assert.equal(fleetConfigAllowsRepo({ SDLC_FLEET_CONFIG: 'not json' }, 'BeerCanLabs/submind-aws'), undefined);
    assert.equal(fleetConfigAllowsRepo({ SDLC_FLEET_CONFIG: JSON.stringify({ repos: {} }) }, 'BeerCanLabs/agent-factory'), false);
  });
});

describe('CheckStateLog keeps the latest state per slot', () => {
  const sha = 'e'.repeat(40);
  const pass = `acme/widget@${sha}|suite:github-actions:success:n1`;
  const fail = `acme/widget@${sha}|suite:github-actions:failure:n1`;
  const statusOk = `acme/widget@${sha}|status:ci/test:success`;
  const statusBad = `acme/widget@${sha}|status:ci/test:failure`;
  const lintBad = `acme/widget@${sha}|status:ci/lint:failure`;
  it('claims once, remembers the run, forgets a released claim, and a crashed claim can be taken', () => {
    const dir = mkdtempSync(join(tmpdir(), 'check-states-'));
    try {
      const a = new CheckStateLog(dir);
      assert.equal(a.claim('flow', pass), undefined);
      a.done('flow', pass, 'run-1');
      assert.equal(new CheckStateLog(dir).claim('flow', pass)?.runId, 'run-1');
      const fresh = `acme/widget@${'f'.repeat(40)}|suite:github-actions:success:n1`;
      assert.equal(a.claim('flow', fresh), undefined);
      a.release('flow', fresh);
      assert.equal(a.claim('other', pass), undefined, 'per agent');
      const crashed = new CheckStateLog(dir);
      const at = Date.now();
      assert.equal(crashed.claim('flow', fresh, at), undefined, 'a released claim is gone after a restart');
      assert.ok(crashed.claim('flow', fresh, at + 1), 'a claim still in flight absorbs the duplicate');
      assert.equal(crashed.claim('flow', fresh, at + CHECK_STATE_CLAIM_MS + 1), undefined, 'a claim that never recorded a run can be taken');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('a return to an earlier conclusion wakes, and a suite does not clobber a status context', () => {
    const dir = mkdtempSync(join(tmpdir(), 'check-states-'));
    try {
      const a = new CheckStateLog(dir);
      assert.equal(a.claim('flow', pass), undefined);
      a.done('flow', pass, 'run-pass');
      assert.equal(a.claim('flow', fail), undefined, 'failure after success is a new state');
      a.done('flow', fail, 'run-fail');
      assert.equal(a.claim('flow', pass), undefined, 'success again is not the historical pass');
      a.done('flow', pass, 'run-pass-2');
      assert.equal(a.claim('flow', pass)?.runId, 'run-pass-2', 'a repeat of the latest state is skipped');
      assert.equal(a.claim('flow', statusOk), undefined, 'a status context is its own slot');
      a.done('flow', statusOk, 'run-status');
      assert.equal(a.claim('flow', pass)?.runId, 'run-pass-2', 'the status did not replace the suite');
      assert.equal(a.claim('flow', statusBad), undefined);
      a.done('flow', statusBad, 'run-status-bad');
      assert.equal(a.claim('flow', statusOk), undefined, 'the context returning to success wakes');
      a.done('flow', statusOk, 'run-status-2');
      assert.equal(a.claim('flow', lintBad), undefined, 'another context is not the test context');
      a.done('flow', lintBad, 'run-lint');
      assert.equal(a.claim('flow', statusOk)?.runId, 'run-status-2');
      // Releasing the failure claim must not drop the success that replaced it.
      a.release('flow', statusBad);
      assert.equal(new CheckStateLog(dir).claim('flow', statusOk)?.runId, 'run-status-2');
      assert.equal(a.claim('flow', fail), undefined, 'the suite slot is still the later pass, not the historical failure');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('a file of historical states keeps only the newest per slot', () => {
    const dir = mkdtempSync(join(tmpdir(), 'check-states-'));
    try {
      const now = Date.now();
      writeFileSync(join(dir, 'flow.json'), JSON.stringify({
        [pass]: { at: now - 3_000, runId: 'old-pass' },
        [fail]: { at: now - 2_000, runId: 'newer-fail' },
        [statusOk]: { at: now - 1_000, runId: 'status-ok' },
      }));
      const a = new CheckStateLog(dir);
      assert.equal(a.claim('flow', fail)?.runId, 'newer-fail');
      assert.equal(a.claim('flow', pass), undefined, 'the older pass is not still recorded');
      assert.equal(a.claim('flow', statusOk)?.runId, 'status-ok');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('DeliveryLog survives a restart and releases a failed claim', () => {
  it('claims once, remembers the run, and forgets a released claim', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deliveries-'));
    try {
      const a = new DeliveryLog(dir);
      assert.equal(a.claim('flow', 'd-1'), undefined);
      a.done('flow', 'd-1', 'run-1');
      assert.equal(new DeliveryLog(dir).claim('flow', 'd-1')?.runId, 'run-1');
      assert.equal(a.claim('flow', 'd-2'), undefined);
      a.release('flow', 'd-2');
      assert.equal(new DeliveryLog(dir).claim('flow', 'd-2'), undefined);
      assert.equal(a.claim('other', 'd-1'), undefined, 'per agent');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('A1: how long a delivery counts as handled (GAP-526)', () => {
  it('a named delivery for 30 days, an unnamed one for 10 minutes, also after a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deliveries-'));
    try {
      let t = 1_000_000;
      const open = () => new DeliveryLog(dir, () => t);
      open().claim('a', 'named');
      open().done('a', 'named', 'r1');
      open().claim('a', 'unnamed', UNNAMED_DELIVERY_KEEP_MS);
      open().done('a', 'unnamed', 'r2');
      t += UNNAMED_DELIVERY_KEEP_MS - 1;
      assert.equal(open().claim('a', 'unnamed', UNNAMED_DELIVERY_KEEP_MS)?.runId, 'r2');
      t += 1;
      assert.equal(open().claim('a', 'unnamed', UNNAMED_DELIVERY_KEEP_MS), undefined);
      assert.equal(open().claim('a', 'named')?.runId, 'r1');
      t += 30 * 24 * 60 * 60 * 1000;
      assert.equal(open().claim('a', 'named'), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('/hooks/:agentId with GitHub App deliveries (GAP-258)', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  let state: FactoryState;
  const dir = mkdtempSync(join(tmpdir(), 'gh-hooks-'));
  const APP_SECRET = 'example-app-webhook-secret-0123456789'; // secret-scan:allow
  const HOOK_SECRET = 'example-cartridge-hook-secret-abcdef'; // secret-scan:allow
  const agent = (id: string, extra: Record<string, unknown>) => ({ id, name: id, role: 'Agent', state: 'SLEEPING', provider: 'local', artifact: '', requires: [], ungated: [], gated: [], triggers: [], dir: `/agents/${id}`, ...extra });

  before(async () => {
    state = {
      registryDir: dir,
      agents: new Map(),
      ledger: new MemoryLedger(),
      auth: bearerAuth([{ name: 'operator', token: 'operator-token', roles: ['operator'] }]),
      version: '0.1.0-test',
      providers: [envProvider({
        GITHUB_APP_BEERCANLABS_CONDUCTOR_WEBHOOK_SECRET: APP_SECRET,
        GITHUB_APP_BEERCANLABS_CONDUCTOR_SLUG: 'flow-app',
        GITHUB_APP_BEERCANLABS_CODER_WEBHOOK_SECRET: APP_SECRET,
        GITHUB_APP_SLUGLESS_WEBHOOK_SECRET: APP_SECRET,
        GITHUB_APP_TRIGGERED_WEBHOOK_SECRET: APP_SECRET,
        GITHUB_APP_TRIGGERED_SLUG: 'triggered-app',
        HOOK_SECRET,
      })],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('test-run-token-key-01234567890123456789'),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      approvals: new ApprovalStore(),
      idleMs: 0,
      idleTimers: new Map(),
      secretValues: new Set<string>(),
    } as unknown as FactoryState;
    state.agents.set('beercanlabs-conductor', agent('beercanlabs-conductor', { skillIds: ['sdlc-conductor'] }) as never);
    state.agents.set('beercanlabs-coder', agent('beercanlabs-coder', {}) as never);
    state.agents.set('slugless', agent('slugless', { skillIds: ['sdlc-conductor'] }) as never);
    state.agents.set('triggered', agent('triggered', { skillIds: ['sdlc-conductor'], triggers: [{ type: 'webhook', path: '/hooks/triggered', secretRef: 'HOOK_SECRET' }] }) as never);
    state.agents.set('hooked', agent('hooked', { triggers: [{ type: 'webhook', path: '/hooks/hooked', secretRef: 'HOOK_SECRET' }] }) as never);
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
  });
  after(async () => {
    cp.closeAllConnections?.();
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  const hook = async (id: string, event: string, delivery: string | undefined, payload: unknown, secret = APP_SECRET, extra: Record<string, string> = {}) => {
    const body = JSON.stringify(payload);
    const headers: Record<string, string> = { 'content-type': 'application/json', 'x-github-event': event, 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`, ...extra };
    if (delivery) headers['x-github-delivery'] = delivery;
    const r = await fetch(`http://127.0.0.1:${port}/hooks/${id}`, { method: 'POST', headers, body });
    return { status: r.status, body: (await r.json()) as Record<string, any> };
  };
  const runsOf = (id: string) => state.runs.list({ agentId: id });

  it("a conductor's own app wakes it with one conductor event, the event and delivery in the run input", async () => {
    const r = await hook('beercanlabs-conductor', 'issues', '11111111-aaaa-bbbb-cccc-000000000001', { action: 'opened', repository: repo, issue: { number: 12, labels: [] } });
    assert.equal(r.status, 202);
    const run = state.runs.get(r.body.runId)!;
    const input = run.input as Record<string, any>;
    assert.deepEqual(input.event, { type: 'issue-opened', repo: repo.full_name, issue: 12 });
    assert.equal(input.githubEvent, 'issues');
    assert.equal(input.githubDelivery, '11111111-aaaa-bbbb-cccc-000000000001');
    assert.match(input.message, /Call sdlc-on-event with exactly these arguments/);
  });

  it('a redelivered delivery id starts no second run and answers with the first', async () => {
    const before = runsOf('beercanlabs-conductor').length;
    const payload = { action: 'synchronize', repository: repo, pull_request: { number: 9 } };
    const first = await hook('beercanlabs-conductor', 'pull_request', '11111111-aaaa-bbbb-cccc-000000000002', payload);
    const again = await hook('beercanlabs-conductor', 'pull_request', '11111111-aaaa-bbbb-cccc-000000000002', payload);
    assert.equal(first.status, 202);
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.equal(again.body.runId, first.body.runId);
    assert.equal(runsOf('beercanlabs-conductor').length, before + 1);
    assert.ok((state.ledger as any).events.some((e: any) => e.action === 'WEBHOOK_DUPLICATE'));
  });

  it('an event with no conductor mapping starts nothing', async () => {
    const before = runsOf('beercanlabs-conductor').length;
    const r = await hook('beercanlabs-conductor', 'check_run', '11111111-aaaa-bbbb-cccc-000000000003', { action: 'completed', repository: repo, check_run: { head_sha: SHA } });
    assert.equal(r.status, 200);
    assert.equal(r.body.ignored, true);
    assert.equal(runsOf('beercanlabs-conductor').length, before);
  });

  it('the signature still decides: a wrong secret, a missing signature or the legacy header is refused', async () => {
    const payload = { action: 'opened', repository: repo, issue: { number: 13 } };
    assert.equal((await hook('beercanlabs-conductor', 'issues', undefined, payload, 'wrong-secret-0123456789')).status, 401);
    const body = JSON.stringify(payload);
    const legacy = await fetch(`http://127.0.0.1:${port}/hooks/beercanlabs-conductor`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-github-event': 'issues', 'x-factory-secret': APP_SECRET }, body });
    assert.equal(legacy.status, 401, 'the app path takes only an HMAC signature');
    const noEvent = await fetch(`http://127.0.0.1:${port}/hooks/beercanlabs-conductor`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', APP_SECRET).update(body).digest('hex')}` }, body });
    assert.equal(noEvent.status, 401, 'without a GitHub event header there is no app path');
  });

  it("another fleet app's events reach its agent but start nothing (only the conductor takes events)", async () => {
    const r = await hook('beercanlabs-coder', 'issues', '11111111-aaaa-bbbb-cccc-000000000004', { action: 'opened', repository: repo, issue: { number: 14 } });
    assert.equal(r.status, 200);
    assert.equal(r.body.ignored, true);
    assert.equal(runsOf('beercanlabs-coder').length, 0);
  });

  it('a cartridge webhook keeps its payload and gains githubEvent and githubDelivery', async () => {
    const r = await hook('hooked', 'push', '11111111-aaaa-bbbb-cccc-000000000005', { ref: 'refs/heads/main' }, HOOK_SECRET);
    assert.equal(r.status, 202);
    assert.deepEqual(state.runs.get(r.body.runId)!.input, { ref: 'refs/heads/main', githubEvent: 'push', githubDelivery: '11111111-aaaa-bbbb-cccc-000000000005' });
    const again = await hook('hooked', 'push', '11111111-aaaa-bbbb-cccc-000000000005', { ref: 'refs/heads/main' }, HOOK_SECRET);
    assert.equal(again.body.duplicate, true);
  });
  it('A1 d7.1: a signed delivery starts one run, whatever id it comes back with, and per hook', async () => {
    const body = { ref: 'refs/heads/repeat' };
    const count = () => runsOf('hooked').length;
    const before = count();
    const first = await hook('hooked', 'push', '33333333-aaaa-bbbb-cccc-000000000001', body, HOOK_SECRET);
    assert.equal(first.status, 202);
    for (const id of ['33333333-aaaa-bbbb-cccc-000000000002', undefined]) {
      const again = await hook('hooked', 'push', id, body, HOOK_SECRET);
      assert.deepEqual([again.status, again.body.duplicate, again.body.runId], [200, true, first.body.runId]);
    }
    assert.equal(count(), before + 1);
    assert.equal((await hook('hooked', 'push', '33333333-aaaa-bbbb-cccc-000000000003', { ref: 'refs/heads/other' }, HOOK_SECRET)).status, 202, 'another body is another delivery');
    // The plain shared secret says nothing about the body: such a hook may send the same one every time.
    const plain = () => fetch(`http://127.0.0.1:${port}/hooks/hooked`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-factory-secret': HOOK_SECRET }, body: JSON.stringify(body) });
    assert.deepEqual([(await plain()).status, (await plain()).status], [202, 202]);
  });

  it('the legacy header never maps an event; a conductor with a cartridge trigger still gets its own app\'s events', async () => {
    const payload = { action: 'created', repository: repo, issue: { number: 7 }, comment: { id: 5, body: '/approve cap $2,500' } };
    const body = JSON.stringify(payload);
    const legacy = await fetch(`http://127.0.0.1:${port}/hooks/triggered`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-github-event': 'issue_comment', 'x-github-delivery': '22222222-aaaa-bbbb-cccc-000000000001', 'x-factory-secret': HOOK_SECRET },
      body,
    });
    assert.equal(legacy.status, 202, 'the cartridge trigger still wakes it, as before');
    const input = state.runs.get(((await legacy.json()) as { runId: string }).runId)!.input as Record<string, unknown>;
    assert.equal('event' in input, false);
    assert.equal('githubEvent' in input, false);
    assert.equal('githubDelivery' in input, false);
    // Signed with the cartridge secret: a GitHub repo webhook, not its app; still no conductor event.
    const viaTrigger = await hook('triggered', 'issue_comment', '22222222-aaaa-bbbb-cccc-000000000002', payload, HOOK_SECRET);
    assert.equal(viaTrigger.body.ignored, true);
    const viaApp = await hook('triggered', 'issue_comment', '22222222-aaaa-bbbb-cccc-000000000003', payload);
    assert.equal(viaApp.status, 202);
    assert.deepEqual((state.runs.get(viaApp.body.runId)!.input as Record<string, unknown>).event, { type: 'approval-signal', repo: repo.full_name, number: 7, comment_id: 5 });
  });

  it('an app delivery needs X-GitHub-Delivery, and the same body under a new id starts no second run', async () => {
    const before = runsOf('beercanlabs-conductor').length;
    const payload = { action: 'opened', repository: repo, issue: { number: 31, labels: [] } };
    const first = await hook('beercanlabs-conductor', 'issues', '33333333-aaaa-bbbb-cccc-000000000001', payload);
    assert.equal(first.status, 202);
    const fresh = await hook('beercanlabs-conductor', 'issues', '33333333-aaaa-bbbb-cccc-000000000002', payload);
    assert.equal(fresh.status, 200);
    assert.equal(fresh.body.duplicate, true);
    assert.equal(fresh.body.runId, first.body.runId);
    const missing = await hook('beercanlabs-conductor', 'issues', undefined, payload);
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error, 'missing_delivery_id');
    assert.equal(runsOf('beercanlabs-conductor').length, before + 1);
    // The fresh id was released, so GitHub's real delivery of another body under it is not refused.
    const other = await hook('beercanlabs-conductor', 'issues', '33333333-aaaa-bbbb-cccc-000000000002', { ...payload, issue: { number: 32, labels: [] } });
    assert.equal(other.status, 202);
  });

  it('check-completed wakes once per repo+sha+state: a repeat while queued, running, or finished starts no run', async () => {
    const shaA = 'b'.repeat(40);
    const shaB = 'c'.repeat(40);
    const before = runsOf('beercanlabs-conductor').length;
    const suite = (sha: string, n: number, over: Record<string, unknown> = {}) => ({
      action: 'completed',
      repository: repo,
      check_suite: { head_sha: sha, id: n, conclusion: 'success', latest_check_runs_count: 1, app: { slug: 'github-actions' }, ...over },
    });
    const first = await hook('beercanlabs-conductor', 'check_suite', '44444444-aaaa-bbbb-cccc-000000000001', suite(shaA, 1));
    assert.equal(first.status, 202);
    const firstRun = state.runs.get(first.body.runId)!;
    const input = firstRun.input as Record<string, any>;
    assert.equal(checkCompletedKey(firstRun.input), `${repo.full_name.toLowerCase()}@${shaA}`);
    assert.deepEqual(input.event, { type: 'check-completed', repo: repo.full_name, sha: shaA });
    assert.equal(input.checkState, 'suite:github-actions:success:n1');
    assert.match(input.message, /\{"event":\{"type":"check-completed"/);
    // still queued: a second sync suite (new id, same conclusion and count) starts nothing
    state.runs.update(first.body.runId, { state: 'QUEUED' });
    const queuedDup = await hook('beercanlabs-conductor', 'check_suite', '44444444-aaaa-bbbb-cccc-000000000002', suite(shaA, 2));
    assert.equal(queuedDup.status, 200);
    assert.equal(queuedDup.body.coalesced, true);
    assert.equal(queuedDup.body.reason, 'check_state_unchanged');
    assert.equal(queuedDup.body.runId, first.body.runId);
    // another commit is its own run
    const other = await hook('beercanlabs-conductor', 'check_suite', '44444444-aaaa-bbbb-cccc-000000000003', suite(shaB, 3));
    assert.equal(other.status, 202);
    // running: the same state still starts nothing (the run may already have read the checks)
    state.runs.update(first.body.runId, { state: 'WORKING' });
    const runningDup = await hook('beercanlabs-conductor', 'check_suite', '44444444-aaaa-bbbb-cccc-000000000004', suite(shaA, 4));
    assert.equal(runningDup.status, 200);
    assert.equal(runningDup.body.coalesced, true);
    assert.equal(runningDup.body.runId, first.body.runId);
    // finished: a later sync suite on the unchanged commit still starts nothing
    state.runs.update(first.body.runId, { state: 'DONE' });
    const finishedDup = await hook('beercanlabs-conductor', 'check_suite', '44444444-aaaa-bbbb-cccc-000000000005', suite(shaA, 5));
    assert.equal(finishedDup.body.coalesced, true);
    assert.equal(finishedDup.body.runId, first.body.runId);
    // a real change wakes Flow: failure after success, then a suite with more checks, then a new status context
    const failed = await hook('beercanlabs-conductor', 'check_suite', '44444444-aaaa-bbbb-cccc-000000000006', suite(shaA, 6, { conclusion: 'failure' }));
    assert.equal(failed.status, 202);
    const more = await hook('beercanlabs-conductor', 'check_suite', '44444444-aaaa-bbbb-cccc-000000000007', suite(shaA, 7, { latest_check_runs_count: 2 }));
    assert.equal(more.status, 202);
    const status = await hook('beercanlabs-conductor', 'status', '44444444-aaaa-bbbb-cccc-000000000008', { state: 'success', sha: shaA, context: 'ci/test', repository: repo, description: 'first report' });
    assert.equal(status.status, 202);
    const statusAgain = await hook('beercanlabs-conductor', 'status', '44444444-aaaa-bbbb-cccc-000000000009', { state: 'success', sha: shaA, context: 'ci/test', repository: repo, description: 'same context reported again' });
    assert.equal(statusAgain.body.coalesced, true);
    assert.equal(statusAgain.body.runId, status.body.runId);
    const otherContext = await hook('beercanlabs-conductor', 'status', '44444444-aaaa-bbbb-cccc-00000000000a', { state: 'failure', sha: shaA, context: 'ci/lint', repository: repo });
    assert.equal(otherContext.status, 202);
    assert.equal(runsOf('beercanlabs-conductor').length, before + 6);
    const skipped = (state.ledger as MemoryLedger).events.filter((e) => e.action === 'WEBHOOK_COALESCED' && e.reason === 'check_state_unchanged' && e.commit === shaA);
    assert.ok(skipped.length >= 4, `skipped repeats are ledgered (${skipped.length})`);
  });

  it('pass then fail then pass wakes again, and a status context does the same without clobbering another', async () => {
    const sha = '9'.repeat(40);
    const before = runsOf('beercanlabs-conductor').length;
    const suite = (n: number, conclusion: string) => ({
      action: 'completed',
      repository: repo,
      check_suite: { head_sha: sha, id: n, conclusion, latest_check_runs_count: 1, app: { slug: 'github-actions' } },
    });
    const finish = (runId: string) => state.runs.update(runId, { state: 'DONE' });
    const pass1 = await hook('beercanlabs-conductor', 'check_suite', '66666666-aaaa-bbbb-cccc-000000000001', suite(1, 'success'));
    assert.equal(pass1.status, 202);
    finish(pass1.body.runId);
    const failed = await hook('beercanlabs-conductor', 'check_suite', '66666666-aaaa-bbbb-cccc-000000000002', suite(2, 'failure'));
    assert.equal(failed.status, 202);
    finish(failed.body.runId);
    const pass2 = await hook('beercanlabs-conductor', 'check_suite', '66666666-aaaa-bbbb-cccc-000000000003', suite(3, 'success'));
    assert.equal(pass2.status, 202, 'green again after a failure starts a run');
    assert.notEqual(pass2.body.runId, pass1.body.runId);
    finish(pass2.body.runId);
    const passAgain = await hook('beercanlabs-conductor', 'check_suite', '66666666-aaaa-bbbb-cccc-000000000004', suite(4, 'success'));
    assert.equal(passAgain.body.coalesced, true);
    assert.equal(passAgain.body.runId, pass2.body.runId);
    const status = (id: string, conclusion: string, context: string) => hook('beercanlabs-conductor', 'status', id, { state: conclusion, sha, context, repository: repo, description: id });
    const ok1 = await status('66666666-aaaa-bbbb-cccc-000000000005', 'success', 'ci/test');
    assert.equal(ok1.status, 202);
    finish(ok1.body.runId);
    const bad = await status('66666666-aaaa-bbbb-cccc-000000000006', 'failure', 'ci/test');
    assert.equal(bad.status, 202);
    finish(bad.body.runId);
    const ok2 = await status('66666666-aaaa-bbbb-cccc-000000000007', 'success', 'ci/test');
    assert.equal(ok2.status, 202, 'the same context going green again starts a run');
    const okAgain = await status('66666666-aaaa-bbbb-cccc-000000000008', 'success', 'ci/test');
    assert.equal(okAgain.body.coalesced, true);
    assert.equal(okAgain.body.runId, ok2.body.runId);
    const lint = await status('66666666-aaaa-bbbb-cccc-000000000009', 'failure', 'ci/lint');
    assert.equal(lint.status, 202, 'another context is not skipped because ci/test returned to success');
    const testStill = await status('66666666-aaaa-bbbb-cccc-00000000000a', 'success', 'ci/test');
    assert.equal(testStill.body.coalesced, true);
    assert.equal(testStill.body.runId, ok2.body.runId, 'ci/lint did not replace ci/test');
    const suiteStill = await hook('beercanlabs-conductor', 'check_suite', '66666666-aaaa-bbbb-cccc-00000000000b', suite(5, 'success'));
    assert.equal(suiteStill.body.coalesced, true);
    assert.equal(suiteStill.body.runId, pass2.body.runId, 'the status context did not replace the suite');
    assert.equal(runsOf('beercanlabs-conductor').length, before + 7);
  });

  it('a check-completed for a repo outside the fleet config starts no run', async () => {
    const sha = '1'.repeat(40);
    const before = runsOf('beercanlabs-conductor').length;
    state.policies.set('beercanlabs-conductor', { routes: [], env: { SDLC_FLEET_CONFIG: JSON.stringify({ repos: { 'BeerCanLabs/agent-factory': {} } }) } });
    try {
      const outside = await hook('beercanlabs-conductor', 'check_suite', '55555555-aaaa-bbbb-cccc-000000000001', {
        action: 'completed', repository: { full_name: 'BeerCanLabs/submind-aws' }, check_suite: { head_sha: sha, id: 1, conclusion: 'success', latest_check_runs_count: 1, app: { slug: 'github-actions' } },
      });
      assert.equal(outside.status, 200);
      assert.equal(outside.body.dropped, true);
      assert.equal(outside.body.reason, 'not_fleet_repo');
      assert.equal(outside.body.runId, undefined);
      assert.equal(runsOf('beercanlabs-conductor').length, before);
      const again = await hook('beercanlabs-conductor', 'check_suite', '55555555-aaaa-bbbb-cccc-000000000001', {
        action: 'completed', repository: { full_name: 'BeerCanLabs/submind-aws' }, check_suite: { head_sha: sha, id: 1, conclusion: 'success', latest_check_runs_count: 1, app: { slug: 'github-actions' } },
      });
      assert.equal(again.body.duplicate, true, 'the drop is recorded, so a redelivery does not start a run either');
      const inside = await hook('beercanlabs-conductor', 'check_suite', '55555555-aaaa-bbbb-cccc-000000000002', {
        action: 'completed', repository: { full_name: 'BeerCanLabs/agent-factory' }, check_suite: { head_sha: sha, id: 2, conclusion: 'success', latest_check_runs_count: 1, app: { slug: 'github-actions' } },
      });
      assert.equal(inside.status, 202);
      assert.equal(runsOf('beercanlabs-conductor').length, before + 1);
      assert.ok((state.ledger as MemoryLedger).events.some((e) => e.action === 'WEBHOOK_DROPPED' && e.reason === 'not_fleet_repo' && e.commit === sha));
    } finally {
      state.policies.set('beercanlabs-conductor', { routes: [] });
    }
  });

  it('a conductor whose app slug is not stored maps nothing (its own comments and labels would loop)', async () => {
    const own = { login: 'slugless-app[bot]' };
    const comment = await hook('slugless', 'issue_comment', '44444444-aaaa-bbbb-cccc-000000000001', { action: 'created', sender: own, repository: repo, issue: { number: 3 }, comment: { id: 9, body: '/approve' } });
    const label = await hook('slugless', 'issues', '44444444-aaaa-bbbb-cccc-000000000002', { action: 'labeled', label: { name: 'sdlc:plan' }, sender: own, repository: repo, issue: { number: 3, labels: [] } });
    for (const r of [comment, label]) {
      assert.equal(r.status, 200);
      assert.equal(r.body.ignored, true);
    }
    assert.equal(runsOf('slugless').length, 0);
  });
});

// #483: the ops leader is woken by its deploy or rollback workflow's completion (no polling).
const wfRun = (over: Record<string, unknown> = {}) => ({
  action: 'completed',
  repository: repo,
  workflow_run: { id: 123, workflow_id: 456, path: '.github/workflows/deploy.yml', head_sha: SHA, event: 'workflow_dispatch', conclusion: 'success', run_attempt: 1, ...over },
});
const COMPLETED = { type: 'workflow-completed', repo: repo.full_name, run_id: 123, workflow_id: 456, workflow_path: '.github/workflows/deploy.yml', head_sha: SHA, event: 'workflow_dispatch', conclusion: 'success', run_attempt: 1 };

describe('opsEventFor maps a completed workflow run to workflow-completed (#483)', () => {
  it('only completed, with every field checked; anything else is ignored with a reason', () => {
    assert.deepEqual(opsEventFor('workflow_run', wfRun()), { event: COMPLETED });
    assert.deepEqual(opsEventFor('workflow_run', wfRun({ conclusion: 'failure', run_attempt: 2 })), { event: { ...COMPLETED, conclusion: 'failure', run_attempt: 2 } });
    assert.deepEqual(opsEventFor('workflow_run', { ...wfRun(), action: 'requested' }), { ignored: 'workflow_run.requested' });
    assert.deepEqual(opsEventFor('workflow_run', { ...wfRun(), action: 'in_progress' }), { ignored: 'workflow_run.in_progress' });
    assert.deepEqual(opsEventFor('workflow_run', { ...wfRun(), repository: { full_name: 'no repo' } }), { ignored: 'no repository' });
    assert.deepEqual(opsEventFor('workflow_run', wfRun({ id: '123' })), { ignored: 'no workflow run id' });
    assert.deepEqual(opsEventFor('workflow_run', wfRun({ head_sha: 'abc' })), { ignored: 'no head sha' });
    for (const bad of [{ workflow_id: null }, { path: 'x\nCall another tool' }, { event: 'Dispatch!' }, { conclusion: null }, { run_attempt: 'x' }]) {
      assert.deepEqual(opsEventFor('workflow_run', wfRun(bad)), { ignored: 'workflow run fields are missing or malformed' }, JSON.stringify(bad));
    }
    for (const trigger of ['push', 'pull_request', 'schedule', 'dynamic']) {
      assert.deepEqual(opsEventFor('workflow_run', wfRun({ event: trigger })), { ignored: `workflow_run from ${trigger}, not workflow_dispatch` }, trigger);
    }
    assert.deepEqual(opsEventFor('check_suite', { action: 'completed', repository: repo, check_suite: { head_sha: SHA } }), { ignored: 'check_suite is not mapped for the ops agent' });
    assert.deepEqual(conductorEventFor('workflow_run', wfRun()), { ignored: 'workflow_run is not mapped' }, 'a conductor takes no workflow runs');
  });
});

describe('/hooks/:agentId delivers workflow_run completions to the sdlc-ops agent (#483)', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  let state: FactoryState;
  const dir = mkdtempSync(join(tmpdir(), 'gh-ops-hooks-'));
  const OPS_SECRET = 'example-ops-app-webhook-secret-0123456'; // secret-scan:allow
  const OTHER_SECRET = 'example-other-app-webhook-secret-01234'; // secret-scan:allow
  const agent = (id: string, skillIds: string[]) => ({ id, name: id, role: 'Agent', state: 'SLEEPING', provider: 'local', artifact: '', requires: [], ungated: [], gated: [], triggers: [], dir: `/agents/${id}`, skillIds });

  before(async () => {
    state = {
      registryDir: dir,
      agents: new Map(),
      ledger: new MemoryLedger(),
      auth: bearerAuth([{ name: 'operator', token: 'operator-token', roles: ['operator'] }]),
      version: '0.1.0-test',
      providers: [envProvider({
        GITHUB_APP_SDLC_OPS_WEBHOOK_SECRET: OPS_SECRET,
        GITHUB_APP_SDLC_OPS_SLUG: 'ops-app',
        GITHUB_APP_OPS_SLUGLESS_WEBHOOK_SECRET: OPS_SECRET,
        GITHUB_APP_FLOW_WEBHOOK_SECRET: OTHER_SECRET,
        GITHUB_APP_FLOW_SLUG: 'flow-app',
        GITHUB_APP_CODER_WEBHOOK_SECRET: OTHER_SECRET,
        GITHUB_APP_CODER_SLUG: 'coder-app',
        GITHUB_APP_LEAD_WEBHOOK_SECRET: OTHER_SECRET,
        GITHUB_APP_LEAD_SLUG: 'lead-app',
      })],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('test-run-token-key-01234567890123456789'),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      approvals: new ApprovalStore(),
      idleMs: 0,
      idleTimers: new Map(),
      secretValues: new Set<string>(),
    } as unknown as FactoryState;
    state.agents.set('sdlc-ops', agent('sdlc-ops', ['sdlc-ops']) as never);
    state.agents.set('ops-slugless', agent('ops-slugless', ['sdlc-ops']) as never);
    state.agents.set('flow', agent('flow', ['sdlc-conductor']) as never);
    state.agents.set('coder', agent('coder', ['sdlc-coder']) as never);
    state.agents.set('lead', agent('lead', ['sdlc-conductor', 'sdlc-ops']) as never);
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
  });
  after(async () => {
    cp.closeAllConnections?.();
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  const send = async (id: string, event: string, delivery: string | undefined, payload: unknown, secret: string | null = OPS_SECRET, extra: Record<string, string> = {}) => {
    const body = JSON.stringify(payload);
    const headers: Record<string, string> = { 'content-type': 'application/json', 'x-github-event': event, ...extra };
    if (secret) headers['x-hub-signature-256'] = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    if (delivery) headers['x-github-delivery'] = delivery;
    const r = await fetch(`http://127.0.0.1:${port}/hooks/${id}`, { method: 'POST', headers, body });
    return { status: r.status, body: (await r.json()) as Record<string, any> };
  };
  const runsOf = (id: string) => state.runs.list({ agentId: id });

  it("a signed workflow_run.completed from the ops agent's own app starts one ops run with the event", async () => {
    const r = await send('sdlc-ops', 'workflow_run', '55555555-aaaa-bbbb-cccc-000000000001', wfRun());
    assert.equal(r.status, 202);
    const input = state.runs.get(r.body.runId)!.input as Record<string, any>;
    assert.deepEqual({ event: input.event, githubEvent: input.githubEvent, githubDelivery: input.githubDelivery }, { event: COMPLETED, githubEvent: 'workflow_run', githubDelivery: '55555555-aaaa-bbbb-cccc-000000000001' });
    assert.match(input.message, /Call sdlc-ops-deploy with exactly these arguments/);
    assert.ok(input.message.endsWith(JSON.stringify({ event: COMPLETED })));
    assert.equal(runsOf('sdlc-ops').length, 1);
  });

  it('requested and in_progress, a malformed payload, and other events start nothing, each with a reason', async () => {
    const before = runsOf('sdlc-ops').length;
    const cases: [string, unknown, string][] = [
      ['workflow_run', { ...wfRun(), action: 'requested' }, 'workflow_run.requested'],
      ['workflow_run', { ...wfRun(), action: 'in_progress' }, 'workflow_run.in_progress'],
      ['workflow_run', { ...wfRun(), repository: {} }, 'no repository'],
      ['workflow_run', wfRun({ id: 0 }), 'no workflow run id'],
      ['workflow_run', wfRun({ head_sha: 'z'.repeat(40) }), 'no head sha'],
      ['workflow_run', wfRun({ event: 'push', path: '.github/workflows/ci.yml' }), 'workflow_run from push, not workflow_dispatch'],
      ['issues', { action: 'opened', repository: repo, issue: { number: 1 } }, 'issues is not mapped for the ops agent'],
    ];
    for (const [i, [event, payload, reason]] of cases.entries()) {
      const r = await send('sdlc-ops', event, `55555555-aaaa-bbbb-cccc-00000000010${i}`, payload);
      assert.deepEqual({ status: r.status, ignored: r.body.ignored, reason: r.body.reason }, { status: 200, ignored: true, reason }, reason);
    }
    assert.equal(runsOf('sdlc-ops').length, before);
  });

  it('a redelivery, or the same body under a new id, starts nothing new and answers with the first run', async () => {
    const payload = wfRun({ id: 124 });
    const first = await send('sdlc-ops', 'workflow_run', '55555555-aaaa-bbbb-cccc-000000000201', payload);
    assert.equal(first.status, 202);
    const before = runsOf('sdlc-ops').length;
    for (const id of ['55555555-aaaa-bbbb-cccc-000000000201', '55555555-aaaa-bbbb-cccc-000000000202']) {
      const again = await send('sdlc-ops', 'workflow_run', id, payload);
      assert.deepEqual({ status: again.status, duplicate: again.body.duplicate, runId: again.body.runId }, { status: 200, duplicate: true, runId: first.body.runId }, id);
    }
    assert.equal(runsOf('sdlc-ops').length, before);
  });

  it('an unsigned delivery, or one with only the legacy x-factory-secret, gets no mapping and no githubEvent', async () => {
    const before = runsOf('sdlc-ops').length;
    assert.equal((await send('sdlc-ops', 'workflow_run', '55555555-aaaa-bbbb-cccc-000000000301', wfRun({ id: 125 }), null)).status, 401);
    const legacy = await send('sdlc-ops', 'workflow_run', '55555555-aaaa-bbbb-cccc-000000000302', wfRun({ id: 126 }), null, { 'x-factory-secret': OPS_SECRET });
    assert.equal(legacy.status, 401);
    assert.equal(runsOf('sdlc-ops').length, before);
  });

  it('an agent without sdlc-ops, or without a stored app slug, starts nothing', async () => {
    for (const [id, secret] of [['flow', OTHER_SECRET], ['coder', OTHER_SECRET], ['ops-slugless', OPS_SECRET]] as const) {
      const r = await send(id, 'workflow_run', `55555555-aaaa-bbbb-cccc-0000000004${id.length}0`, wfRun({ id: 127 }), secret);
      assert.deepEqual({ status: r.status, ignored: r.body.ignored }, { status: 200, ignored: true }, id);
      assert.equal(runsOf(id).length, 0, id);
    }
  });

  it("a delivery signed by another agent's app to the ops agent's hook is refused", async () => {
    const r = await send('sdlc-ops', 'workflow_run', '55555555-aaaa-bbbb-cccc-000000000501', wfRun({ id: 128 }), OTHER_SECRET);
    assert.deepEqual({ status: r.status, error: r.body.error }, { status: 401, error: 'bad_webhook_signature' });
  });

  it('an agent that is conductor and ops leader gets workflow runs as ops and its other events as conductor', async () => {
    const wf = await send('lead', 'workflow_run', '55555555-aaaa-bbbb-cccc-000000000601', wfRun({ id: 129 }), OTHER_SECRET);
    assert.match((state.runs.get(wf.body.runId)!.input as Record<string, any>).message, /Call sdlc-ops-deploy/);
    const issue = await send('lead', 'issues', '55555555-aaaa-bbbb-cccc-000000000602', { action: 'opened', repository: repo, issue: { number: 5, labels: [] } }, OTHER_SECRET);
    assert.match((state.runs.get(issue.body.runId)!.input as Record<string, any>).message, /Call sdlc-on-event/);
  });
});
