/** A2, S1 through the real process: `main.ts` checks run tokens with the control plane's public key (TSK-589, GAP-524). */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { JWKS_RETRY_MS, RunTokens, loadAsKeySet, publicJwksOf } from '@beercanlabs/factory-auth';

const SHARED = 'test-run-token-key-test-run-token-key';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));
type Keys = Awaited<ReturnType<typeof loadAsKeySet>>;
const signedWith = async (keys: Keys, agentId = 'a') => new RunTokens(undefined, { alg: 'ES256', asKeys: keys }).mint({ runId: 'r1', agentId });

describe('A2 S1 the running gatekeeper-egress holds only the public key', { concurrency: true }, () => {
  const stop: Array<() => void> = [];
  after(() => stop.forEach((s) => s()));

  /** A control plane that publishes `keys`, or fails, or never answers; and a gatekeeper-egress in front of one route. */
  async function start(env: Record<string, string>, first: Keys | 'failing' | 'hanging') {
    const state = { keys: first, reads: 0, seen: 0 };
    const cp = http.createServer((q, r) => {
      q.resume();
      r.setHeader('content-type', 'application/json');
      const url = q.url ?? '';
      if (url === '/jwks') {
        state.reads++;
        if (state.keys === 'hanging') return;
        if (state.keys === 'failing') return r.writeHead(503).end('{}');
        return r.end(JSON.stringify(publicJwksOf(state.keys)));
      }
      if (url.includes('/runs/')) return r.end(JSON.stringify({ run: { runId: 'r1', agentId: 'a', state: 'WORKING', live: true }, agentState: 'WORKING', policySet: true, policy: { routes: ['svc'] }, spend: { run: 0, day: 0, month: 0 } }));
      r.end(url.endsWith('/routes') ? '{"routes":[]}' : url.endsWith('/catalog') ? '{"models":{}}' : '{"ok":true}');
    });
    const upstream = http.createServer((q, r) => {
      q.resume();
      state.seen++;
      r.end('ok');
    });
    const [cpPort, upPort] = [await listen(cp), await listen(upstream)];
    const free = http.createServer();
    const port = await listen(free);
    await new Promise<void>((r) => free.close(() => r()));
    const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./main.ts', import.meta.url))], {
      env: { PATH: process.env.PATH, PORT: String(port), FACTORY_URL: `http://127.0.0.1:${cpPort}`, FACTORY_GATEKEEPER_EGRESS_TOKEN: 'k', FACTORY_SECRET_PROVIDERS: 'env', FACTORY_GATEKEEPER_EGRESS_ROUTES: JSON.stringify([{ id: 'svc', kind: 'http', upstream: `http://127.0.0.1:${upPort}` }]), ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    for (const s of [child.stdout!, child.stderr!]) s.on('data', (c) => (log += c));
    stop.push(() => {
      child.kill('SIGKILL');
      for (const s of [cp, upstream]) {
        s.closeAllConnections();
        s.close();
      }
    });
    for (let i = 0; i < 400 && !log.includes(`:${port} routes=`) && child.exitCode === null; i++) await sleep(50);
    assert.ok(log.includes(`:${port} routes=`), `did not start: ${log}`);
    const call = async (token: string) => {
      const t = Date.now();
      const r = await fetch(`http://127.0.0.1:${port}/svc/x`, { headers: { 'x-factory-run-token': token } });
      await r.text();
      return { status: r.status, ms: Date.now() - t };
    };
    return { state, call };
  }

  it('with the public-key kind: a token signed by the control plane works; any other does not', async () => {
    const keys = await loadAsKeySet({});
    const { state, call } = await start({ FACTORY_RUN_TOKEN_ALG: 'ES256' }, keys);
    assert.equal((await call(await signedWith(keys))).status, 200);
    const other = await loadAsKeySet({});
    assert.equal((await call(await signedWith(other))).status, 401, 'signed with another key');
    assert.equal((await call(await new RunTokens(SHARED).mint({ runId: 'r1', agentId: 'a' }))).status, 401, 'the older kind');
    assert.notEqual((await call(await signedWith(keys, 'someone-else'))).status, 200, 'another agent');
    assert.equal(state.seen, 1);
  });

  it('one kind at a time: a shared key left in place does not admit the older kind, nor the newer one before the switch', async () => {
    const keys = await loadAsKeySet({});
    const older = await new RunTokens(SHARED).mint({ runId: 'r1', agentId: 'a' });
    const newer = await signedWith(keys);
    const switched = await start({ FACTORY_RUN_TOKEN_ALG: 'ES256', FACTORY_RUN_TOKEN_KEY: SHARED }, keys);
    assert.deepEqual([(await switched.call(newer)).status, (await switched.call(older)).status], [200, 401]);
    const before = await start({ FACTORY_RUN_TOKEN_KEY: SHARED }, keys);
    assert.deepEqual([(await before.call(newer)).status, (await before.call(older)).status], [401, 200]);
  });

  it('a public key that cannot be read at start: calls are refused, promptly, until it can', async () => {
    const keys = await loadAsKeySet({});
    const { state, call } = await start({ FACTORY_RUN_TOKEN_ALG: 'ES256' }, 'hanging');
    const first = await call(await signedWith(keys));
    assert.equal(first.status, 401);
    assert.ok(first.ms < 6_500, `${first.ms} ms`);
    assert.equal(state.seen, 0);
    state.keys = keys;
    await sleep(JWKS_RETRY_MS);
    assert.equal((await call(await signedWith(keys))).status, 200, 'without a restart');
  });

  it('a key changed while running is picked up; a failed read keeps the key it has', async () => {
    const [before, after] = [await loadAsKeySet({}), await loadAsKeySet({})];
    const { state, call } = await start({ FACTORY_RUN_TOKEN_ALG: 'ES256' }, before);
    assert.equal((await call(await signedWith(before))).status, 200);
    state.keys = 'failing';
    await sleep(JWKS_RETRY_MS);
    assert.equal((await call(await signedWith(after))).status, 401);
    assert.equal((await call(await signedWith(before))).status, 200);
    state.keys = after;
    await sleep(JWKS_RETRY_MS);
    assert.equal((await call(await signedWith(after))).status, 200);
    assert.equal((await call(await signedWith(before))).status, 401, 'the replaced key no longer works');
  });
});
