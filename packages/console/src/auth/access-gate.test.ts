import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { canManagePeople, hasAnyAccess, holds, validActAs } from './access-gate.js';
import { createIdentityLoader, resolveActiveRole, type ConsoleRole } from './CloudflareAuth.js';
import type { AuthUser } from '../api/types.js';

describe('S9 console gating from whoami (#374)', () => {
  it('S9 AC1: zero-grant user sees only the no-access screen; granted user sees permitted views; admin sees People', () => {
    assert.equal(hasAnyAccess(undefined), false, 'no anonymous viewer while loading or signed out');
    const zero = { actor: 'user:zed', roles: [], grants: [], privileges: { fleet: [], agents: {}, skills: {} } };
    assert.equal(hasAnyAccess(zero), false);
    const owner = { actor: 'user:alice', roles: [], grants: [{}], privileges: { fleet: [], agents: { 'alice-bot': ['agents.read'] } } };
    assert.equal(hasAnyAccess(owner), true);
    assert.equal(canManagePeople(owner), false);
    const admin = { actor: 'user:dale', roles: ['admin'], privileges: { fleet: ['grants.manage', 'agents.read'] } };
    assert.equal(canManagePeople(admin), true);
  });

  it('S9: a revoked grant is the no-access screen, not a leftover JWT role hint', () => {
    const afterRevoke = { actor: 'user:nora', roles: [], grants: [], privileges: { fleet: [], agents: {}, skills: {} } };
    assert.equal(hasAnyAccess(afterRevoke), false);
  });

  it('S9: holds(whoami, ledger.read) gates fleet-wide legacy-credentials visibility', () => {
    assert.equal(holds(undefined, 'ledger.read'), false);
    assert.equal(holds({ actor: 'user:alice', privileges: { fleet: ['agents.read'], agents: { bot: ['ledger.read'] } } }, 'ledger.read'), false);
    assert.equal(holds({ actor: 'user:viewer', privileges: { fleet: ['ledger.read'] } }, 'ledger.read'), true);
  });

  it('S9: act-as accepts only a user principal', () => {
    assert.equal(validActAs('user:alice'), true);
    for (const bad of ['alice', 'service:ci', 'user:', 'user:a b']) assert.equal(validActAs(bad), false, bad);
  });
});

describe('CloudflareAuth identity loader & role preservation (#566)', () => {
  it('clears state on 401/403/404 and preserves state on 5xx or network blips', async () => {
    const state: { cleared: number; settled: number; currentUser: AuthUser | null; currentRole: ConsoleRole; hasLoaded: boolean } = {
      cleared: 0,
      settled: 0,
      currentUser: null,
      currentRole: 'viewer',
      hasLoaded: false,
    };

    const statusQueue: Array<number | Error> = [
      200,
      503,
      new Error('network blip'),
      401,
      200,
      403,
      200,
      404,
    ];
    const loader = createIdentityLoader(
      (async () => {
        const next = statusQueue.shift();
        if (next instanceof Error) throw next;
        if (next === 200) {
          return new Response(
            JSON.stringify({
              user: { email: 'dale@example.com', name: 'Dale', roles: ['admin'], provider: 'cloudflare' },
              whoami: { actor: 'user:dale', roles: ['admin'], privileges: { fleet: ['ledger.read'] } },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ error: 'auth error' }), { status: next });
      }) as typeof fetch,
      () => null,
      {
        onIdentity: (user, _who, roles) => {
          state.currentUser = user;
          state.currentRole = resolveActiveRole(roles, state.currentRole, state.hasLoaded);
          state.hasLoaded = true;
        },
        onCleared: () => {
          state.cleared += 1;
          state.hasLoaded = false;
          state.currentUser = null;
          state.currentRole = 'viewer';
        },
        onSettled: () => {
          state.settled += 1;
        },
      },
    );

    await loader.load(); // 200 -> admin
    assert.equal(state.currentUser?.email, 'dale@example.com');
    assert.equal(state.currentRole, 'admin');

    await loader.load(); // 503 -> preserved
    assert.equal(state.currentUser?.email, 'dale@example.com');
    assert.equal(state.cleared, 0);

    await loader.load(); // network blip -> preserved
    assert.equal(state.currentUser?.email, 'dale@example.com');
    assert.equal(state.cleared, 0);

    await loader.load(); // 401 -> cleared
    assert.equal(state.currentUser, null);
    assert.equal(state.currentRole, 'viewer');
    assert.equal(state.cleared, 1);

    await loader.load(); // 200 again
    assert.equal(state.currentRole, 'admin');
    await loader.load(); // 403 -> cleared
    assert.equal(state.currentUser, null);
    assert.equal(state.cleared, 2);

    await loader.load(); // 200 again
    await loader.load(); // 404 -> cleared
    assert.equal(state.currentUser, null);
    assert.equal(state.cleared, 3);
    assert.equal(state.settled, 8);
  });

  it('ignores stale out-of-order responses and aborts superseded/disposed fetches', async () => {
    const signals: AbortSignal[] = [];
    const resolvers: Array<(res: Response) => void> = [];
    const state: { currentUser: AuthUser | null; cleared: number } = { currentUser: null, cleared: 0 };

    const loader = createIdentityLoader(
      ((_url: string, init?: RequestInit) => {
        if (init?.signal) signals.push(init.signal);
        return new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        });
      }) as typeof fetch,
      () => 'user:alice',
      {
        onIdentity: (user) => {
          state.currentUser = user;
        },
        onCleared: () => {
          state.cleared += 1;
          state.currentUser = null;
        },
        onSettled: () => {},
      },
    );

    const p1 = loader.load();
    const p2 = loader.load();
    assert.equal(signals[0]?.aborted, true, 'superseded request is aborted');
    assert.equal(signals[1]?.aborted, false);

    // Newer request returns 401 first, then older stale request resolves 200: stale 200 must be ignored.
    resolvers[1]?.(new Response('{}', { status: 401 }));
    await p2;
    assert.equal(state.cleared, 1);
    assert.equal(state.currentUser, null);

    resolvers[0]?.(
      new Response(
        JSON.stringify({
          user: { email: 'stale@example.com', name: 'Stale', roles: ['admin'], provider: 'cloudflare' },
          whoami: { actor: 'user:stale', roles: ['admin'] },
        }),
        { status: 200 },
      ),
    );
    await p1;
    assert.equal(state.currentUser, null, 'stale 200 must not overwrite newer 401 clear');

    const p3 = loader.load();
    assert.equal(signals[2]?.aborted, false);
    loader.dispose();
    assert.equal(signals[2]?.aborted, true, 'dispose aborts in-flight fetch');
    resolvers[2]?.(
      new Response(
        JSON.stringify({
          user: { email: 'late@example.com', name: 'Late', roles: ['admin'], provider: 'cloudflare' },
          whoami: { actor: 'user:late', roles: ['admin'] },
        }),
        { status: 200 },
      ),
    );
    await p3;
    assert.equal(state.currentUser, null);
  });

  it('preserves user-selected activeRole across background refreshes when still allowed, and narrows if revoked', () => {
    assert.equal(resolveActiveRole(['admin'], 'viewer', false), 'admin');
    assert.equal(resolveActiveRole(['admin'], 'viewer', true), 'viewer');
    assert.equal(resolveActiveRole(['admin'], 'operator', true), 'operator');
    assert.equal(resolveActiveRole(['operator'], 'admin', true), 'operator');
    assert.equal(resolveActiveRole(['operator'], 'viewer', true), 'viewer');
    assert.equal(resolveActiveRole([], 'admin', true), 'viewer');
  });
});
