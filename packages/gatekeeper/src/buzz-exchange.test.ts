// TSK-387: the typed client of the control plane's Buzz exchange. It fails closed and never invents a link or a key.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createBuzzExchangeClient } from './buzz-exchange.js';

const reply = (status: number, body: unknown = {}) => async () => new Response(JSON.stringify(body), { status });
const client = (f: typeof fetch) => createBuzzExchangeClient({ factoryUrl: 'http://cp/', token: 'tok', fetch: f });
const PK = 'ab'.repeat(32);

describe('Buzz exchange client (TSK-387)', () => {
  it('sends the gatekeeper token to the exchange routes', async () => {
    const seen: Array<{ url: string; method?: string; auth?: string; body?: string }> = [];
    const c = client((async (url: string, init?: RequestInit) => {
      seen.push({ url, method: init?.method, auth: (init?.headers as Record<string, string>).Authorization, body: init?.body as string });
      return new Response(JSON.stringify({ pubkey: PK, linked: true, actor: 'user:a', id: 'cd'.repeat(32), sig: 'ef'.repeat(64) }), { status: 200 });
    }) as typeof fetch);
    assert.equal(await c.pubkey('echo-1'), PK);
    assert.deepEqual(await c.link(PK), { linked: true, actor: 'user:a' });
    await c.sign('echo-1', { kind: 9, created_at: 1, tags: [], content: '' });
    assert.deepEqual(seen.map((s) => [s.method, s.url, s.auth]), [
      ['GET', 'http://cp/api/v1/gatekeeper/buzz/pubkey/echo-1', 'Bearer tok'],
      ['GET', `http://cp/api/v1/gatekeeper/buzz/links/${PK}`, 'Bearer tok'],
      ['POST', 'http://cp/api/v1/gatekeeper/buzz/sign', 'Bearer tok'],
    ]);
    assert.deepEqual(JSON.parse(seen[2].body!).agentId, 'echo-1');
  });

  it('a self-held agent has no pubkey (404 is undefined); a refusal or malformed answer is an error or "unlinked", never a grant', async () => {
    assert.equal(await client(reply(404) as never).pubkey('self'), undefined);
    await assert.rejects(client(reply(403, { error: 'forbidden' }) as never).pubkey('echo-1'));
    await assert.rejects(client(reply(403) as never).sign('echo-1', { kind: 9, created_at: 1, tags: [], content: '' }));
    await assert.rejects(client(reply(500) as never).link(PK), /500/);
    assert.deepEqual(await client(reply(200, { linked: 'yes' }) as never).link(PK), { linked: false });
    assert.equal(await client(reply(200, { pubkey: 'not-hex' }) as never).pubkey('echo-1'), undefined);
    await assert.rejects(client(reply(200, { id: 'bad' }) as never).sign('echo-1', { kind: 9, created_at: 1, tags: [], content: '' }));
  });
});
