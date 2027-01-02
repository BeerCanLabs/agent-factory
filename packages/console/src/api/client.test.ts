// S9 fix: the people, grants and keys calls hit /api/v1/<route>, not /api/v1/api/v1/<route> (404 not_found in prod).
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { factoryApi, signInRedirect, signOut } from './client.js';

it('#705 build-skill conversation and run status use the caller session routes', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ ok: true, runId: 'run-1', state: 'WORKING' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  await factoryApi.converseTurn('skill-builder', { content: 'Goal: echo', message: 'Goal: echo', handoff: 'build-skill', caller: 'forged', token: 'nope' });
  await factoryApi.getRun('run-1');
  assert.equal(calls[0].url, '/api/v1/agents/skill-builder/conversation');
  assert.equal(calls[0].init?.method, 'POST');
  const body = JSON.parse(String(calls[0].init?.body));
  assert.equal(body.handoff, 'build-skill');
  assert.equal(body.caller, undefined);
  assert.equal(body.token, undefined);
  assert.equal(calls[1].url, '/api/v1/runs/run-1');
});

it('#519 adoption request and approval send redeploy, defaulting to true', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ ok: true, apply: { status: 'started' } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  await factoryApi.requestAdoption('higgins', 'conductor', '0.3.1');
  await factoryApi.requestAdoption('higgins', 'conductor', '0.3.1', 'batch', false);
  await factoryApi.approveAdoption('higgins', 'conductor');
  await factoryApi.approveAdoption('higgins', 'conductor', 'now', false);
  assert.equal(calls[0].url, '/api/v1/agents/higgins/skills');
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { skillId: 'conductor', version: '0.3.1', redeploy: true });
  assert.deepEqual(JSON.parse(String(calls[1].init?.body)), { skillId: 'conductor', version: '0.3.1', reason: 'batch', redeploy: false });
  assert.equal(calls[2].url, '/api/v1/agents/higgins/skills/conductor/adoption/approve');
  assert.deepEqual(JSON.parse(String(calls[2].init?.body)), { redeploy: true });
  assert.deepEqual(JSON.parse(String(calls[3].init?.body)), { reason: 'now', redeploy: false });
});

it('S9: people, grants and keys calls are prefixed with /api/v1 exactly once', async () => {
  const seen: string[] = [];
  globalThis.fetch = (async (url: string) => {
    seen.push(String(url));
    return new Response(JSON.stringify({ principals: [], grants: [], keys: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  await factoryApi.listPrincipals();
  await factoryApi.listGrants();
  await factoryApi.listKeys();
  await factoryApi.rotateKey('key_x');
  assert.deepEqual(seen, ['/api/v1/principals', '/api/v1/grants', '/api/v1/keys', '/api/v1/keys/key_x/rotate']);
});

it('Sign out posts /api/v1/auth/logout with the session cookie, then lands on /login (even if the call fails)', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response('{"ok":true}', { status: 200, headers: { 'set-cookie': 'factory_session=; Max-Age=0' } });
  }) as typeof fetch;
  const went: string[] = [];
  await signOut((u) => went.push(u));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/v1/auth/logout');
  assert.equal(calls[0].init?.method, 'POST');
  assert.equal(calls[0].init?.credentials, 'same-origin');
  assert.deepEqual(went, ['/login']);

  globalThis.fetch = (async () => { throw new Error('offline'); }) as typeof fetch;
  await signOut((u) => went.push(u));
  assert.deepEqual(went, ['/login', '/login']);
});

it('#597 a 401 carrying x-factory-sign-in navigates to that same-origin path', async () => {
  const assigned: string[] = [];
  const previous = globalThis.window;
  Object.assign(globalThis, { window: { location: { assign: (url: string) => assigned.push(url) } } });
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'invalid_grant' }), {
      status: 401,
      headers: { 'content-type': 'application/json', 'x-factory-sign-in': '/oauth/start?return_to=%2Fagents' },
    })) as typeof fetch;
    await assert.rejects(() => factoryApi.listPrincipals());
    assert.deepEqual(assigned, ['/oauth/start?return_to=%2Fagents']);
    assert.equal(signInRedirect(401, 'https://evil.example/steal'), undefined);
    assert.equal(signInRedirect(401, '//evil.example'), undefined);
    assert.equal(signInRedirect(200, '/oauth/start'), undefined);
  } finally {
    if (previous === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      globalThis.window = previous;
    }
  }
});

it('#434: Add person posts the display name and email to /api/v1/principals', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response('{"id":"user:ada","displayName":"Ada","emails":["ada@example.com"]}', { status: 201, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  await factoryApi.createPrincipal(' Ada ', 'Ada@Example.com ');
  assert.equal(calls[0].url, '/api/v1/principals');
  assert.equal(calls[0].init?.method, 'POST');
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { displayName: 'Ada', emails: ['ada@example.com'] });
  const { validNewPerson } = await import('../views/PeopleView.js');
  assert.equal(validNewPerson('Ada', 'ada@example.com'), true);
  assert.equal(validNewPerson('', 'ada@example.com'), false);
  assert.equal(validNewPerson('Ada', 'not-an-email'), false);
  assert.equal(validNewPerson('x'.repeat(257), 'ada@example.com'), false);
});

it('#434: Rename sends PATCH /api/v1/principals/:id with the trimmed display name', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response('{"principal":{"id":"user:dale","displayName":"Dale"}}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  await factoryApi.renamePrincipal('user:dale', '  Dale  ');
  assert.equal(calls[0].url, '/api/v1/principals/user%3Adale');
  assert.equal(calls[0].init?.method, 'PATCH');
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { displayName: 'Dale' });
});

it('verifyLedgerWorm returns ok: true on verified 200 response', async () => {
  globalThis.fetch = (async (url: string) => {
    assert.equal(url, '/api/v1/ledger/verify');
    return new Response(JSON.stringify({ ok: true, checkpointsChecked: 5, worm: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  const result = await factoryApi.verifyLedgerWorm();
  assert.equal(result.ok, true);
  assert.equal(result.checkpointsChecked, 5);
  assert.equal(result.worm, true);
});

it('GAP-253 / TSK-340: verifyLedgerWorm NEVER returns ok: true on 409 tampered ledger response', async () => {
  globalThis.fetch = (async (url: string) => {
    assert.equal(url, '/api/v1/ledger/verify');
    return new Response(
      JSON.stringify({ ok: false, reason: 'Hash chain broken at seq 14', checkpointsChecked: 2, worm: true }),
      {
        status: 409,
        headers: { 'content-type': 'application/json' },
      },
    );
  }) as typeof fetch;

  const result = await factoryApi.verifyLedgerWorm();
  assert.equal(result.ok, false);
  assert.equal(result.worm, true);
  assert.equal(result.checkpointsChecked, 2);
  assert.match(result.reason!, /Hash chain broken/);
});

it('GAP-253 / TSK-340: verifyLedgerWorm returns ok: false on network or 500 error', async () => {
  globalThis.fetch = (async () => {
    return new Response(JSON.stringify({ error: 'Internal sink error' }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  const result = await factoryApi.verifyLedgerWorm();
  assert.equal(result.ok, false);
  assert.equal(result.worm, false);
});

it('OAuth consents management: listOAuthConsents and revokeOAuthConsent', async () => {
  const calls: { url: string; method?: string }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method ?? 'GET' });
    if (init?.method === 'DELETE') {
      return new Response(JSON.stringify({ ok: true, revoked: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ consents: [{ clientId: 'client_xyz', clientName: 'Cursor AI', scope: 'mcp:full', createdAt: '2026-11-16T12:00:00Z' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  const list = await factoryApi.listOAuthConsents();
  assert.equal(calls[0].url, '/api/v1/oauth/consents');
  assert.equal(calls[0].method, 'GET');
  assert.equal(list.consents.length, 1);
  assert.equal(list.consents[0].clientName, 'Cursor AI');

  const revoke = await factoryApi.revokeOAuthConsent('client_xyz');
  assert.equal(calls[1].url, '/api/v1/oauth/consents/client_xyz');
  assert.equal(calls[1].method, 'DELETE');
  assert.equal(revoke.ok, true);
});

it('#653: listOAuthClients and updateOAuthClient use GET/PATCH /api/v1/oauth/clients without sending redirectUris or clientName', async () => {
  const calls: { url: string; method?: string; body?: string }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body ? String(init.body) : undefined });
    if (init?.method === 'PATCH') {
      return new Response(
        JSON.stringify({
          client: {
            clientId: 'mcpc_5244',
            clientName: 'Cursor',
            redirectUris: ['http://127.0.0.1:9999/callback'],
            firstParty: true,
            blocked: false,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({
        clients: [
          {
            clientId: 'mcpc_5244',
            clientName: 'Cursor',
            redirectUris: ['http://127.0.0.1:9999/callback'],
            firstParty: false,
            blocked: false,
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  const list = await factoryApi.listOAuthClients();
  assert.equal(calls[0].url, '/api/v1/oauth/clients');
  assert.equal(calls[0].method, 'GET');
  assert.equal(list.clients[0].clientId, 'mcpc_5244');

  const updated = await factoryApi.updateOAuthClient('mcpc_5244', { firstParty: true });
  assert.equal(calls[1].url, '/api/v1/oauth/clients');
  assert.equal(calls[1].method, 'PATCH');
  assert.deepEqual(JSON.parse(calls[1].body!), { clientId: 'mcpc_5244', firstParty: true });
  assert.equal(updated.client.firstParty, true);
});

it('#520: decideApproval sends capUsd when approving and leaves it off every other call', async () => {
  const calls: { url: string; body: string }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: String(init?.body ?? '') });
    return new Response(JSON.stringify({ approvalId: 'a', delivered: 'mailbox' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  await factoryApi.decideApproval('id 1', 'approve', 'go', 16.63);
  assert.equal(calls[0].url, '/api/v1/approvals/id%201');
  assert.deepEqual(JSON.parse(calls[0].body), { decision: 'approve', notes: 'go', capUsd: 16.63 });

  await factoryApi.decideApproval('id 1', 'approve', undefined, 0);
  assert.deepEqual(JSON.parse(calls[1].body), { decision: 'approve', capUsd: 0 });

  await factoryApi.decideApproval('id 1', 'reject', 'too much', 16.63);
  assert.deepEqual(JSON.parse(calls[2].body), { decision: 'reject', notes: 'too much' });

  await factoryApi.decideApproval('id 1', 'approve');
  assert.deepEqual(JSON.parse(calls[3].body), { decision: 'approve' });
});

it('S9: a stale grants header asks the console to reload whoami', async () => {
  const events: string[] = [];
  const urls: string[] = [];
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const previousWindow = (globalThis as { window?: { dispatchEvent: (event: Event) => void } }).window;
  const previousFetch = globalThis.fetch;
  (globalThis as { window?: { dispatchEvent: (event: Event) => void } }).window = {
    dispatchEvent: (event: Event) => events.push(event.type),
  };
  try {
    globalThis.fetch = (async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ kinds: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-factory-grants-stale': '1' },
      });
    }) as typeof fetch;
    await factoryApi.legacyCredentialUse();
    assert.deepEqual(urls, ['/api/v1/auth/legacy-credentials']);
    assert.deepEqual(events, ['factory-grants-stale']);

    events.length = 0;
    globalThis.fetch = (async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ error: 'forbidden' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    await factoryApi.legacyCredentialUse().catch(() => undefined);
    assert.deepEqual(urls, ['/api/v1/auth/legacy-credentials', '/api/v1/auth/legacy-credentials']);
    assert.deepEqual(events, ['factory-grants-stale']);
  } finally {
    globalThis.fetch = previousFetch;
    if (hadWindow) (globalThis as { window?: typeof previousWindow }).window = previousWindow;
    else delete (globalThis as { window?: unknown }).window;
  }
});

it('#782: factoryApi.unread and factoryApi.replies use /me/unread and /agents/:id/replies', async () => {
  const urls: string[] = [];
  const previousFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (url: string) => {
      urls.push(String(url));
      if (String(url) === '/api/v1/me/unread') {
        return new Response(JSON.stringify({ total: 2, byAgent: { donna: 2 } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          replies: [
            { seq: 10, runId: 'run-1', content: 'Private follow-up', at: '2026-12-07T00:00:00Z', kind: 'dm', unprompted: true, unread: false },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const unread = await factoryApi.unread();
    assert.deepEqual(unread, { total: 2, byAgent: { donna: 2 } });
    const feed = await factoryApi.replies('donna', 5);
    assert.equal(feed.replies.length, 1);
    assert.equal(feed.replies[0].kind, 'dm');
    assert.equal(feed.replies[0].unprompted, true);
    assert.deepEqual(urls, ['/api/v1/me/unread', '/api/v1/agents/donna/replies?after=5']);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

it('E5-S1: factoryApi.converse posts the text as `content` and returns the turn id the tab waits on', async () => {
  const calls: Array<{ url: string; method?: string; body?: string }> = [];
  const previousFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method, body: init?.body as string });
      return new Response(JSON.stringify({ ok: true, woke: true, runId: 'run-1', turnId: 'turn-1' }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const out = await factoryApi.converse('donna', 'Hello Donna');
    assert.equal(out.turnId, 'turn-1');
    assert.equal(calls[0].url, '/api/v1/agents/donna/conversation');
    assert.equal(calls[0].method, 'POST');
    assert.deepEqual(JSON.parse(calls[0].body ?? '{}'), { content: 'Hello Donna' });
  } finally {
    globalThis.fetch = previousFetch;
  }
});

it('E2-S4 group mappings use the mapping routes', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ claim: 'groups', roles: [], mappings: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  await factoryApi.getGroupMappings();
  await factoryApi.putGroupMappings('oidc', [{ group: 'g1', role: 'admin' }]);
  assert.equal(calls[0].url, '/api/v1/setup/idp/group-mappings');
  assert.equal(calls[1].url, '/api/v1/setup/idp/group-mappings/oidc');
  assert.equal(calls[1].init?.method, 'PUT');
  assert.deepEqual(JSON.parse(String(calls[1].init?.body)), { mappings: [{ group: 'g1', role: 'admin' }] });
});

it('GAP-403 connector list and add reuse the existing connector routes and send no secret', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith('/connectors')) {
      return new Response(JSON.stringify({ connectors: [{ id: 'gmail' }, { id: 'tavily-search' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ connector: 'gmail', added: ['google'], skipped: [], grantsAgentRoutes: false }), { status: 201, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const listed = await factoryApi.listConnectors();
  assert.deepEqual(listed.map((c) => c.id), ['gmail', 'tavily-search']);
  const added = await factoryApi.addConnector('gmail');
  assert.equal(added.grantsAgentRoutes, false);
  assert.equal(calls[0].url, '/api/v1/connectors');
  assert.equal(calls[1].url, '/api/v1/connectors/gmail/add');
  assert.equal(calls[1].init?.method, 'POST');
  assert.deepEqual(JSON.parse(String(calls[1].init?.body)), {});
  assert.doesNotMatch(String(calls[1].init?.body), /secret|token|key|password|credential/i);
});

it('#1196: retire and restore post to the principal routes; the list asks for retired people on request', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response('{"principals":[],"principal":{"id":"user:ada"}}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  await factoryApi.retirePrincipal('user:ada');
  await factoryApi.restorePrincipal('user:ada');
  await factoryApi.listPrincipals({ includeRetired: true });
  await factoryApi.listPrincipals();
  assert.deepEqual(calls.map((c) => [c.url, c.init?.method]), [
    ['/api/v1/principals/user%3Aada/retire', 'POST'],
    ['/api/v1/principals/user%3Aada/restore', 'POST'],
    ['/api/v1/principals?includeRetired=true', undefined],
    ['/api/v1/principals', undefined],
  ]);
});

it('#1329 / #1330 replies keep optional handoff fields and handback posts to the open agent', async () => {
  const calls: Array<{ url: string; method?: string }> = [];
  const previousFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method });
      if (String(url).includes('/handback')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(
        JSON.stringify({
          replies: [{ seq: 1, runId: 'r1', content: 'Hi', at: '2026-12-21T16:50:10.605Z', agentId: 'finley', turnId: 't1' }],
          handoff: { holder: 'finley', frontDoor: 'factory-manager' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    const feed = await factoryApi.replies('factory-manager', 0);
    assert.equal(feed.replies[0].agentId, 'finley');
    assert.equal(feed.handoff?.holder, 'finley');
    await factoryApi.handback('factory-manager');
    assert.deepEqual(calls, [
      { url: '/api/v1/agents/factory-manager/replies?after=0', method: undefined },
      { url: '/api/v1/agents/factory-manager/handback', method: 'POST' },
    ]);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

it('AS7 a policy change is sent with the revision it was read with; one that crossed another is made again on what is there now', async () => {
  let stored: Record<string, unknown> = { routes: ['models'], teams: ['east'] };
  let revision = 1;
  const sent: Array<Record<string, unknown>> = [];
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if ((init?.method ?? 'GET') === 'GET') {
      assert.equal(String(url), '/api/v1/agents/ada/policy?include=revision');
      const read = answer(200, { ...stored, revision: `p1:${revision}` });
      if (revision === 1) [stored, revision] = [{ ...stored, teams: ['east', 'fleet-shop'] }, 2]; // an add-on adds its team meanwhile
      return read;
    }
    const { revision: based, ...body } = JSON.parse(String(init?.body));
    sent.push({ based });
    if (based !== `p1:${revision}`) return answer(409, { error: 'policy_revision_conflict' });
    stored = body;
    return answer(200, { ...stored, revision: 'p1:3' });
  }) as typeof fetch;
  const saved = await factoryApi.changePolicy('ada', (p) => ({ ...p, routes: [...p.routes, 'github'] }));
  assert.deepEqual(saved, { routes: ['models', 'github'], teams: ['east', 'fleet-shop'] });
  assert.deepEqual(sent, [{ based: 'p1:1' }, { based: 'p1:2' }]);
  globalThis.fetch = (async (_url: string, init?: RequestInit) => ((init?.method ?? 'GET') === 'GET' ? answer(200, { routes: [], revision: 'x' }) : (sent.push({ based: 'x' }), answer(409, { error: 'policy_revision_conflict' })))) as typeof fetch;
  await assert.rejects(factoryApi.changePolicy('ada', (p) => p), /policy_revision_conflict/);
  assert.equal(sent.length, 4, 'tried again once, not for ever');
});
