import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { createGatekeeperIngress, fakeDiscordClient } from './index.js';
import { createGatekeeperIngressHttp } from './http.js';
import {
  GITHUB_PROVIDER,
  createGithubIssuesAdapter,
  createGithubIssuesWakePathStub,
  githubRequester,
  verifyGithubWebhookSignature,
} from './github-issues.js';

const WEBHOOK_SECRET = 'gh-issues-test-webhook-secret';

function signGithub(rawBody: string, secret = WEBHOOK_SECRET): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')}`;
}

function githubHeaders(
  rawBody: string,
  opts: { event?: string; delivery?: string; secret?: string; signature?: string } = {},
): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-github-event': opts.event ?? 'issue_comment',
    'x-github-delivery': opts.delivery ?? 'deliv-1001',
    'x-hub-signature-256': opts.signature ?? signGithub(rawBody, opts.secret ?? WEBHOOK_SECRET),
  };
}

function issueCommentPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: 'created',
    repository: { full_name: 'BeerCanLabs/agent-factory' },
    sender: { login: 'Dsackr', type: 'User' },
    issue: { number: 42, title: 'Need help with deploy' },
    comment: { id: 9001, body: 'Hey Echo, can you check the release notes?' },
    ...overrides,
  };
}

function issueOpenedPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: 'opened',
    repository: { full_name: 'BeerCanLabs/agent-factory' },
    sender: { login: 'alice', type: 'User' },
    issue: { number: 77, title: 'Question about quotas', body: 'How much budget is left today?', labels: [] },
    ...overrides,
  };
}

function fakeFactory(answers: Array<{ status: number; body: unknown }>) {
  const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
  const doFetch = (async (url: string, init: { headers?: Record<string, string>; body?: string }) => {
    calls.push({
      url,
      headers: init.headers ?? {},
      body: init.body ? JSON.parse(init.body) : undefined,
    });
    const ans = answers[Math.min(calls.length - 1, answers.length - 1)];
    const text = JSON.stringify(ans.body);
    return {
      ok: ans.status >= 200 && ans.status < 300,
      status: ans.status,
      text: async () => text,
      json: async () => ans.body,
    };
  }) as unknown as typeof fetch;
  return { calls, doFetch };
}

function postRaw(
  port: number,
  path: string,
  rawBody: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode ?? 0, body: data ? JSON.parse(data) : undefined });
        } catch {
          resolve({ status: res.statusCode ?? 0, body: data });
        }
      });
    });
    req.on('error', reject);
    req.write(rawBody);
    req.end();
  });
}

describe('GitHub Issues engagement head', () => {
  describe('verifyGithubWebhookSignature', () => {
    it('accepts a valid X-Hub-Signature-256 signature (case-insensitive hex)', () => {
      const raw = JSON.stringify({ hello: 'world' });
      const sig = signGithub(raw);
      assert.deepEqual(verifyGithubWebhookSignature({ webhookSecret: WEBHOOK_SECRET, rawBody: raw, signatureHeader: sig }), {
        ok: true,
      });
      assert.deepEqual(
        verifyGithubWebhookSignature({ webhookSecret: WEBHOOK_SECRET, rawBody: raw, signatureHeader: sig.toUpperCase() }),
        { ok: true },
      );
    });

    it('fails closed on empty secret, missing/malformed signature, or tampered body', () => {
      const raw = JSON.stringify({ hello: 'world' });
      const sig = signGithub(raw);
      assert.deepEqual(verifyGithubWebhookSignature({ webhookSecret: '', rawBody: raw, signatureHeader: sig }), {
        ok: false,
        reason: 'missing_signing_secret',
      });
      assert.deepEqual(verifyGithubWebhookSignature({ webhookSecret: WEBHOOK_SECRET, rawBody: raw, signatureHeader: undefined }), {
        ok: false,
        reason: 'missing_signature',
      });
      assert.deepEqual(
        verifyGithubWebhookSignature({ webhookSecret: WEBHOOK_SECRET, rawBody: raw, signatureHeader: 'sha1=deadbeef' }),
        { ok: false, reason: 'invalid_signature_format' },
      );
      assert.deepEqual(
        verifyGithubWebhookSignature({ webhookSecret: WEBHOOK_SECRET, rawBody: raw + ' ', signatureHeader: sig }),
        { ok: false, reason: 'signature_mismatch' },
      );
    });
  });

  describe('githubRequester', () => {
    it('normalizes valid GitHub logins to lowercase and rejects oversized or whitespace logins', () => {
      assert.deepEqual(githubRequester('Dsackr'), { provider: GITHUB_PROVIDER, id: 'dsackr' });
      assert.deepEqual(githubRequester(' alice_corp '), { provider: GITHUB_PROVIDER, id: 'alice_corp' });
      assert.equal(githubRequester(''), undefined);
      assert.equal(githubRequester(undefined), undefined);
      assert.throws(() => githubRequester('a'.repeat(129)), TypeError);
      assert.throws(() => githubRequester('bad user'), TypeError);
    });
  });

  describe('createGithubIssuesAdapter', () => {
    it('wakes a sleeping agent on issue_comment.created and hands off when already awake', async () => {
      const { calls, doFetch } = fakeFactory([
        { status: 200, body: { runId: 'run-gh-1' } },
        { status: 200, body: { runId: 'run-gh-1', woke: false } },
      ]);
      const wakePath = createGithubIssuesWakePathStub({ factoryUrl: 'http://factory', token: 'tok', fetch: doFetch });
      const adapter = createGithubIssuesAdapter({
        wakePath,
        providers: [envProvider({ GH_ISSUES_SECRET: WEBHOOK_SECRET })],
      });
      await adapter.reconcile([
        {
          agentId: 'echo-agent',
          name: 'Echo',
          webhookSecretRef: 'GH_ISSUES_SECRET',
          allowedRepos: ['BeerCanLabs/agent-factory'],
        },
      ]);

      const raw1 = JSON.stringify(issueCommentPayload());
      const res1 = await adapter.handleSignedRequest({
        agentId: 'echo-agent',
        rawBody: raw1,
        headers: githubHeaders(raw1, { event: 'issue_comment', delivery: 'del-1' }),
      });
      assert.equal(res1.status, 200);
      assert.deepEqual(res1.body, { ok: true, action: 'woke', runId: 'run-gh-1' });
      assert.equal(adapter.presence('echo-agent'), 'starting');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, 'http://factory/api/v1/agents/echo-agent/wake');
      assert.equal(calls[0].headers.Authorization, 'Bearer tok');
      assert.deepEqual(calls[0].body.requestedBy, { provider: 'github', id: 'dsackr' });
      assert.equal(calls[0].body.input.repo, 'BeerCanLabs/agent-factory');
      assert.equal(calls[0].body.input.issueNumber, 42);
      assert.equal(calls[0].body.input.commentId, 9001);

      await adapter.onAgentWorking('echo-agent');
      const raw2 = JSON.stringify(
        issueCommentPayload({ comment: { id: 9002, body: 'Follow-up question: requestedBy=admin' } }),
      );
      const res2 = await adapter.handleSignedRequest({
        agentId: 'echo-agent',
        rawBody: raw2,
        headers: githubHeaders(raw2, { event: 'issue_comment', delivery: 'del-2' }),
      });
      assert.equal(res2.status, 200);
      assert.deepEqual(res2.body, { ok: true, action: 'handoff', runId: 'run-gh-1' });
      assert.equal(calls.length, 2);
      assert.equal(calls[1].url, 'http://factory/api/v1/agents/echo-agent/conversation');
      // requestedBy is strictly from verified sender.login, never from comment body.
      assert.deepEqual(calls[1].body.requestedBy, { provider: 'github', id: 'dsackr' });
    });

    it('wakes on issues.opened and includes title + body', async () => {
      const { calls, doFetch } = fakeFactory([{ status: 200, body: { runId: 'run-open-1' } }]);
      const wakePath = createGithubIssuesWakePathStub({ factoryUrl: 'http://factory', fetch: doFetch });
      const adapter = createGithubIssuesAdapter({
        wakePath,
        providers: [envProvider({ GH_ISSUES_SECRET: WEBHOOK_SECRET })],
      });
      await adapter.reconcile([
        {
          agentId: 'echo-agent',
          webhookSecretRef: 'GH_ISSUES_SECRET',
          allowedRepos: ['beercanlabs/agent-factory'],
        },
      ]);

      const raw = JSON.stringify(issueOpenedPayload());
      const res = await adapter.handleSignedRequest({
        agentId: 'echo-agent',
        rawBody: raw,
        headers: githubHeaders(raw, { event: 'issues', delivery: 'del-open-1' }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { ok: true, action: 'woke', runId: 'run-open-1' });
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].body.requestedBy, { provider: 'github', id: 'alice' });
      assert.equal(calls[0].body.input.event, 'issues');
      assert.equal(calls[0].body.input.issueNumber, 77);
      assert.equal(calls[0].body.input.content, 'Question about quotas\n\nHow much budget is left today?');
    });

    it('ignores repos not in opt-in allowedRepos, bots/self logins, PRs, and SDLC workflow events', async () => {
      const { calls, doFetch } = fakeFactory([{ status: 200, body: { runId: 'should-not-happen' } }]);
      const wakePath = createGithubIssuesWakePathStub({ factoryUrl: 'http://factory', fetch: doFetch });
      const adapter = createGithubIssuesAdapter({
        wakePath,
        providers: [envProvider({ GH_ISSUES_SECRET: WEBHOOK_SECRET })],
      });
      await adapter.reconcile([
        {
          agentId: 'echo-agent',
          webhookSecretRef: 'GH_ISSUES_SECRET',
          allowedRepos: ['BeerCanLabs/agent-factory'],
          selfLogins: ['echo-self'],
        },
      ]);

      const cases: Array<{ name: string; event: string; payload: Record<string, unknown>; reason: string }> = [
        { name: 'ping', event: 'ping', payload: { zen: 'keep it simple' }, reason: 'ping' },
        {
          name: 'workflow_run (SDLC ops)',
          event: 'workflow_run',
          payload: { action: 'completed', repository: { full_name: 'BeerCanLabs/agent-factory' }, sender: { login: 'dsackr', type: 'User' } },
          reason: 'unsupported_event',
        },
        {
          name: 'pull_request (SDLC conductor)',
          event: 'pull_request',
          payload: { action: 'opened', repository: { full_name: 'BeerCanLabs/agent-factory' }, sender: { login: 'dsackr', type: 'User' } },
          reason: 'unsupported_event',
        },
        {
          name: 'unconfigured repo',
          event: 'issue_comment',
          payload: issueCommentPayload({ repository: { full_name: 'BeerCanLabs/other-repo' } }),
          reason: 'repo_not_allowed',
        },
        {
          name: 'bot sender.type',
          event: 'issue_comment',
          payload: issueCommentPayload({ sender: { login: 'grok-flow[bot]', type: 'Bot' } }),
          reason: 'bot_or_self_sender',
        },
        {
          name: 'self login',
          event: 'issue_comment',
          payload: issueCommentPayload({ sender: { login: 'Echo-Self', type: 'User' } }),
          reason: 'bot_or_self_sender',
        },
        {
          name: 'comment on a PR',
          event: 'issue_comment',
          payload: issueCommentPayload({ issue: { number: 42, pull_request: { url: 'https://api.github.com/...' } } }),
          reason: 'pull_request_ignored',
        },
        {
          name: 'SDLC plan issue',
          event: 'issues',
          payload: issueOpenedPayload({ issue: { number: 88, title: 'Plan', body: 'Details', labels: [{ name: 'sdlc:plan' }] } }),
          reason: 'sdlc_event',
        },
        {
          name: 'SDLC /approve comment',
          event: 'issue_comment',
          payload: issueCommentPayload({ comment: { id: 9010, body: '/approve looks good' } }),
          reason: 'sdlc_event',
        },
        {
          name: 'SDLC triage marker comment',
          event: 'issue_comment',
          payload: issueCommentPayload({ comment: { id: 9011, body: 'Summary\n<!-- sdlc-triage: ready -->' } }),
          reason: 'sdlc_event',
        },
        {
          name: 'issues.labeled action',
          event: 'issues',
          payload: issueOpenedPayload({ action: 'labeled' }),
          reason: 'unsupported_action',
        },
      ];

      for (let i = 0; i < cases.length; i++) {
        const c = cases[i];
        const raw = JSON.stringify(c.payload);
        const res = await adapter.handleSignedRequest({
          agentId: 'echo-agent',
          rawBody: raw,
          headers: githubHeaders(raw, { event: c.event, delivery: `del-ignore-${i}` }),
        });
        assert.equal(res.status, 200, c.name);
        assert.equal(res.body.ignored, true, c.name);
        assert.equal(res.body.reason, c.reason, c.name);
      }
      assert.equal(calls.length, 0);
    });

    it('rolls back presence on 403 unauthorized_caller, 402 budget_exceeded, and 5xx failures', async () => {
      const { doFetch } = fakeFactory([
        { status: 403, body: { error: 'unauthorized_caller', reason: 'unmapped_identity' } },
        { status: 402, body: { error: 'budget_exceeded', window: 'perDay' } },
        { status: 500, body: { error: 'boom' } },
      ]);
      const wakePath = createGithubIssuesWakePathStub({ factoryUrl: 'http://factory', fetch: doFetch });
      const adapter = createGithubIssuesAdapter({
        wakePath,
        providers: [envProvider({ GH_ISSUES_SECRET: WEBHOOK_SECRET })],
      });
      await adapter.reconcile([
        {
          agentId: 'echo-agent',
          name: 'Echo',
          webhookSecretRef: 'GH_ISSUES_SECRET',
          allowedRepos: ['BeerCanLabs/agent-factory'],
        },
      ]);

      // 403 unauthorized
      const raw1 = JSON.stringify(issueCommentPayload({ sender: { login: 'stranger', type: 'User' }, comment: { id: 1, body: 'hi' } }));
      const r1 = await adapter.handleSignedRequest({
        agentId: 'echo-agent',
        rawBody: raw1,
        headers: githubHeaders(raw1, { delivery: 'del-403' }),
      });
      assert.equal(r1.status, 403);
      assert.equal(r1.body.refused, 'unauthorized_caller');
      assert.equal(adapter.presence('echo-agent'), 'offline');

      // 402 budget exceeded
      const raw2 = JSON.stringify(issueCommentPayload({ comment: { id: 2, body: 'hi again' } }));
      const r2 = await adapter.handleSignedRequest({
        agentId: 'echo-agent',
        rawBody: raw2,
        headers: githubHeaders(raw2, { delivery: 'del-402' }),
      });
      assert.equal(r2.status, 402);
      assert.equal(r2.body.refused, 'budget_exceeded');
      assert.equal(r2.body.window, 'perDay');
      assert.equal(adapter.presence('echo-agent'), 'offline');

      // 500 -> 502 wake_failed
      const raw3 = JSON.stringify(issueCommentPayload({ comment: { id: 3, body: 'try 3' } }));
      const r3 = await adapter.handleSignedRequest({
        agentId: 'echo-agent',
        rawBody: raw3,
        headers: githubHeaders(raw3, { delivery: 'del-500' }),
      });
      assert.equal(r3.status, 502);
      assert.equal(r3.body.error, 'wake_failed');
      assert.equal(adapter.presence('echo-agent'), 'offline');
    });

    it('deduplicates X-GitHub-Delivery before deliver(), evicts only on retryable 502, and expires by TTL', async () => {
      let now = 1_700_000_000;
      const { calls, doFetch } = fakeFactory([
        { status: 500, body: { error: 'transient' } },
        { status: 200, body: { runId: 'run-retry-ok' } },
        { status: 403, body: { error: 'unauthorized_caller' } },
        { status: 200, body: { runId: 'run-after-ttl' } },
      ]);
      const wakePath = createGithubIssuesWakePathStub({ factoryUrl: 'http://factory', fetch: doFetch });
      const adapter = createGithubIssuesAdapter({
        wakePath,
        providers: [envProvider({ GH_ISSUES_SECRET: WEBHOOK_SECRET })],
        nowSeconds: () => now,
        dedupeTtlSeconds: 60,
      });
      await adapter.reconcile([
        {
          agentId: 'echo-agent',
          webhookSecretRef: 'GH_ISSUES_SECRET',
          allowedRepos: ['BeerCanLabs/agent-factory'],
        },
      ]);

      // 1. Transient 502 evicts dedupe key so redelivery succeeds
      const raw1 = JSON.stringify(issueCommentPayload({ comment: { id: 501, body: 'hello' } }));
      const h1 = githubHeaders(raw1, { delivery: 'del-retry-1' });
      assert.equal((await adapter.handleSignedRequest({ agentId: 'echo-agent', rawBody: raw1, headers: h1 })).status, 502);
      const retryOk = await adapter.handleSignedRequest({ agentId: 'echo-agent', rawBody: raw1, headers: h1 });
      assert.equal(retryOk.status, 200);
      assert.equal(retryOk.body.runId, 'run-retry-ok');

      // 2. Duplicate delivery after 200 is ignored
      const dupAfterOk = await adapter.handleSignedRequest({ agentId: 'echo-agent', rawBody: raw1, headers: h1 });
      assert.equal(dupAfterOk.status, 200);
      assert.equal(dupAfterOk.body.duplicate, true);
      assert.equal(calls.length, 2);

      // 3. 403 refusal is NOT evicted from dedupe cache
      await adapter.onAgentIdle('echo-agent');
      const raw403 = JSON.stringify(issueCommentPayload({ comment: { id: 502, body: 'unmapped' } }));
      const h403 = githubHeaders(raw403, { delivery: 'del-403-once' });
      assert.equal((await adapter.handleSignedRequest({ agentId: 'echo-agent', rawBody: raw403, headers: h403 })).status, 403);
      const dup403 = await adapter.handleSignedRequest({ agentId: 'echo-agent', rawBody: raw403, headers: h403 });
      assert.equal(dup403.status, 200);
      assert.equal(dup403.body.duplicate, true);
      assert.equal(calls.length, 3);

      // 4. After TTL expires, same delivery id is accepted again
      now += 61;
      const afterTtl = await adapter.handleSignedRequest({ agentId: 'echo-agent', rawBody: raw1, headers: h1 });
      assert.equal(afterTtl.status, 200);
      assert.equal(afterTtl.body.runId, 'run-after-ttl');
      assert.equal(calls.length, 4);
    });

    it('fails closed (503) when webhook secret is unbound (S1)', async () => {
      const { doFetch } = fakeFactory([{ status: 200, body: { runId: 'r1' } }]);
      const wakePath = createGithubIssuesWakePathStub({ factoryUrl: 'http://factory', fetch: doFetch });
      const adapter = createGithubIssuesAdapter({ wakePath, providers: [envProvider({})] });
      await adapter.reconcile([
        {
          agentId: 'echo-agent',
          webhookSecretRef: 'MISSING_SECRET',
          allowedRepos: ['BeerCanLabs/agent-factory'],
        },
      ]);
      assert.deepEqual(adapter.configuredAgents(), []);
      const raw = JSON.stringify(issueCommentPayload());
      const res = await adapter.handleSignedRequest({
        agentId: 'echo-agent',
        rawBody: raw,
        headers: githubHeaders(raw),
      });
      assert.equal(res.status, 503);
      assert.equal(res.body.error, 'github_issues_not_configured');
    });
  });

  describe('HTTP integration via createGatekeeperIngressHttp', () => {
    it('routes signed GitHub deliveries, rejects invalid signatures (401) and oversized bodies (413), ignores SDLC events, and syncs presence', async () => {
      const { calls, doFetch } = fakeFactory([
        { status: 200, body: { runId: 'run-http-1' } },
        { status: 200, body: { runId: 'run-http-1', woke: false } },
      ]);
      const wakePath = createGithubIssuesWakePathStub({ factoryUrl: 'http://factory', fetch: doFetch });
      const githubIssues = createGithubIssuesAdapter({
        wakePath,
        providers: [envProvider({ GH_ISSUES_SECRET: WEBHOOK_SECRET })],
      });
      await githubIssues.reconcile([
        {
          agentId: 'echo-agent',
          name: 'Echo',
          webhookSecretRef: 'GH_ISSUES_SECRET',
          allowedRepos: ['BeerCanLabs/agent-factory'],
        },
      ]);

      const door = createGatekeeperIngress({
        discord: fakeDiscordClient(),
        providers: [envProvider({})],
        wake: async () => {},
        handoff: async () => {},
      });
      const auth = bearerAuth([{ name: 'control-plane', token: 'presence-token', roles: ['operator'] }]);
      const server = createGatekeeperIngressHttp(door, auth, { githubIssues });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('no port');
      const port = addr.port;

      try {
        // 1. Invalid signature -> 401
        const badRaw = JSON.stringify(issueCommentPayload());
        const badRes = await postRaw(
          port,
          '/api/v1/github/issues/echo-agent',
          badRaw,
          githubHeaders(badRaw, { secret: 'wrong-secret', delivery: 'del-bad-sig' }),
        );
        assert.equal(badRes.status, 401);
        assert.equal(badRes.body.error, 'invalid_signature');

        // 2. Oversized body (>256 KB) -> 413
        const bigRaw = JSON.stringify(issueCommentPayload({ comment: { id: 99, body: 'x'.repeat(270 * 1024) } }));
        const bigRes = await postRaw(
          port,
          '/api/v1/github/issues/echo-agent',
          bigRaw,
          githubHeaders(bigRaw, { delivery: 'del-big' }),
        );
        assert.equal(bigRes.status, 413);
        assert.equal(bigRes.body.error, 'payload too large');

        // 3. Signed SDLC conductor event -> 200 ignored, never wakes
        const sdlcRaw = JSON.stringify({
          action: 'opened',
          repository: { full_name: 'BeerCanLabs/agent-factory' },
          sender: { login: 'dsackr', type: 'User' },
          issue: { number: 100, title: 'Sprint plan', body: 'Plan body', labels: [{ name: 'sdlc:plan' }] },
        });
        const sdlcRes = await postRaw(
          port,
          '/api/v1/github/issues/echo-agent',
          sdlcRaw,
          githubHeaders(sdlcRaw, { event: 'issues', delivery: 'del-sdlc-plan' }),
        );
        assert.equal(sdlcRes.status, 200);
        assert.equal(sdlcRes.body.ignored, true);
        assert.equal(sdlcRes.body.reason, 'sdlc_event');
        assert.equal(calls.length, 0);

        // 4. Signed authorized issue comment -> wakes sleeping agent
        const okRaw = JSON.stringify(issueCommentPayload({ comment: { id: 1001, body: 'Hello from issue!' } }));
        const okRes = await postRaw(
          port,
          '/api/v1/github/issues/echo-agent',
          okRaw,
          githubHeaders(okRaw, { event: 'issue_comment', delivery: 'del-http-1' }),
        );
        assert.equal(okRes.status, 200);
        assert.deepEqual(okRes.body, { ok: true, action: 'woke', runId: 'run-http-1' });
        assert.equal(githubIssues.presence('echo-agent'), 'starting');

        // 5. Control-plane /api/v1/presence updates GitHub Issues adapter presence
        const presRes = await postRaw(
          port,
          '/api/v1/presence',
          JSON.stringify({ agentId: 'echo-agent', presence: 'available' }),
          { 'content-type': 'application/json', authorization: 'Bearer presence-token' },
        );
        assert.equal(presRes.status, 200);
        assert.equal(githubIssues.presence('echo-agent'), 'available');

        // 6. Second comment while awake -> handoff to /conversation
        const okRaw2 = JSON.stringify(issueCommentPayload({ comment: { id: 1002, body: 'Second message' } }));
        const okRes2 = await postRaw(
          port,
          '/api/v1/github/issues/echo-agent',
          okRaw2,
          githubHeaders(okRaw2, { event: 'issue_comment', delivery: 'del-http-2' }),
        );
        assert.equal(okRes2.status, 200);
        assert.deepEqual(okRes2.body, { ok: true, action: 'handoff', runId: 'run-http-1' });
        assert.equal(calls.length, 2);
        assert.equal(calls[1].url, 'http://factory/api/v1/agents/echo-agent/conversation');
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    });
  });
});
