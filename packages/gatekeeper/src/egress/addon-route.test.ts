// §6.20 AS6 (GAP-540): the gatekeeper-egress route to an add-on, over real HTTP. The add-on here checks its caller the way
// docs/design/addon-services.md tells a product to.
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { RunTokens, loadAsKeySet, mintAddonAssertion, publicJwksOf, verifyAddonAssertion } from '@beercanlabs/factory-auth';
import { createGatekeeperEgress, routeProblem, type ControlClient, type RunContext } from './gatekeeper-egress.js';
import { addonHeaders, addonIdentityFromEnv, addonTemplateProblem, addonUpstream, parseAddonUrl } from './addon-route.js';
import { hostGranted, parseHostGrant } from './dial.js';

const ISS = 'https://factory.example.test';
const TEMPLATE = 'http://factory-addon-{name}:{port}';
const CLOUD_RUN = 'https://factory-dev-addon-{name}-123.us-central1.run.app';
const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));
type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string; caller: Awaited<ReturnType<typeof verifyAddonAssertion>> };

describe('AS6 an agent reaches an add-on only through its own route', { concurrency: false }, async () => {
  const keys = await loadAsKeySet({});
  const tokens = new RunTokens(undefined, { alg: 'ES256', asKeys: keys });
  const rows: Array<Record<string, any>> = [];
  const seen: Seen[] = [];
  const servers: http.Server[] = [];
  let ctx: RunContext;
  let token = '';
  let port = 0;
  let addonPort = 0;
  let seq = 0;
  let minted = 0;
  let mint: ControlClient['addonAssertion'];
  let hold: 'pending' | 'approved' = 'pending';
  let resolved = '127.0.0.1';
  let answer: (q: http.IncomingMessage, r: http.ServerResponse) => void;
  const ok = (_q: http.IncomingMessage, r: http.ServerResponse) => void r.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'a=b' }).end('{"ok":true}');

  const control: ControlClient = {
    async runContext(id) { return id === ctx.run.runId ? structuredClone(ctx) : null; },
    async requestApproval() { throw new Error('unused'); },
    async holdRequest() { return { approvalId: 'h1', state: hold }; },
    async consumeApproval() { return true; },
    async addonAssertion(r) { minted++; return mint!(r); },
    async ledger(e) { rows.push(e); },
  };
  const start = async (extra: Partial<Parameters<typeof createGatekeeperEgress>[0]> = {}) => {
    const gk = createGatekeeperEgress({ routes: [{ id: 'plain', kind: 'http', upstream: `http://127.0.0.1:${addonPort}` }], prices: {}, runTokens: tokens, control, providers: [], addonUpstream: TEMPLATE, maxBodyBytes: 1000, upstreamTimeoutMs: 300, resolveHost: async () => [{ address: resolved, family: 4 }], ...extra });
    servers.push(gk);
    return listen(gk);
  };
  before(async () => {
    const addon = http.createServer((q, r) => {
      let body = '';
      q.on('data', (c) => (body += c));
      q.on('end', async () => {
        const a = q.headers['x-factory-agent-assertion'];
        seen.push({ method: q.method!, url: q.url!, headers: q.headers, body, caller: typeof a === 'string' ? await verifyAddonAssertion(a, publicJwksOf(keys), { addon: 'fleet', issuer: ISS }) : null });
        answer(q, r);
      });
    });
    servers.push(addon);
    addonPort = await listen(addon);
    port = await start();
  });
  after(() => servers.forEach((s) => (s.closeAllConnections(), s.close())));
  beforeEach(async () => {
    rows.length = seen.length = minted = 0;
    hold = 'pending';
    resolved = '127.0.0.1';
    answer = ok;
    mint = async (r) => ({ ok: true, ...(await mintAddonAssertion(keys, { ...r, issuer: ISS })) });
    ctx = {
      run: { runId: `r${++seq}`, agentId: 'acme-rev', state: 'WORKING', live: true }, agentState: 'WORKING', policySet: true, policy: { routes: ['plain'] }, spend: { run: 0, day: 0, month: 0 },
      addons: [{ name: 'fleet', port: addonPort, running: true, actions: [
        { method: 'GET', path: '/api/products/{id}/epic-reviews', hold: false },
        { method: 'PUT', path: '/api/products/{id}/epic-reviews/{number}', hold: false },
        { method: 'POST', path: '/api/runs/start', hold: true },
        { method: 'POST', path: '/api/notes/{id}', hold: false },
        { method: 'POST', path: '/api/notes/publish', hold: true },
      ] }],
    };
    token = await tokens.mint({ runId: ctx.run.runId, agentId: 'acme-rev' });
  });
  const send = (path: string, o: { method?: string; headers?: Record<string, string>; body?: string; at?: number } = {}) =>
    new Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
      const q = http.request({ host: '127.0.0.1', port: o.at ?? port, path, method: o.method ?? 'GET', headers: { 'x-factory-run-token': token, ...o.headers } }, (r) => {
        let text = '';
        r.on('data', (c) => (text += c));
        r.on('error', reject);
        r.on('end', () => resolve({ status: r.statusCode ?? 0, body: text.startsWith('{') ? JSON.parse(text) : text, headers: r.headers }));
      });
      q.on('error', reject);
      q.end(o.body);
    });
  const REVIEWS = '/addons/fleet/api/products/shop/epic-reviews';
  const refused = async (r: Promise<{ status: number; body: any }>, status: number, error: string) => {
    const got = await r;
    assert.deepEqual([got.status, got.body.error], [status, error]);
    assert.equal(seen.length, 0, 'nothing reached the add-on');
  };

  it('AS6: swaps the run token for a signed assertion, and writes one row', async () => {
    const r = await send(`${REVIEWS}?q=secret`);
    assert.equal(r.status, 200);
    assert.equal(r.headers['set-cookie'], undefined);
    assert.equal(seen[0]!.url, '/fleet/api/products/shop/epic-reviews?q=secret');
    assert.deepEqual({ ...seen[0]!.caller, jti: '' }, { agentId: 'acme-rev', runId: ctx.run.runId, jti: '' });
    assert.ok(!JSON.stringify(seen[0]!.headers).includes(token), 'the run token stays here');
    assert.deepEqual(rows, [{ agentId: 'acme-rev', runId: ctx.run.runId, actor: 'run:acme-rev', route: 'addon:fleet', type: 'action', action: 'EGRESS', method: 'GET', pathShape: '/api/products/{id}/epic-reviews', assertionId: seen[0]!.caller!.jti, status: 200 }]);
    await send(REVIEWS);
    assert.equal(minted, 2, 'signed again for every call');
  });

  it('AS6: whichever header carries the run token, neither it nor anything that says who is calling goes on', async () => {
    const forged = (await mintAddonAssertion(keys, { agentId: 'acme-flo', runId: 'x', addon: 'fleet', issuer: ISS })).assertion;
    const r = await send('/addons/fleet/api/products/shop/epic-reviews/7', {
      method: 'PUT', body: '{"verdict":"approve"}',
      headers: {
        authorization: `Bearer ${token}`, 'proxy-authorization': `Bearer ${token}`, 'x-api-key': token, 'x-upstream-authorization': 'Bearer mine', cookie: 'factory_session=1',
        'x-factory-agent-assertion': forged, x_factory_agent_assertion: forged, 'cf-access-jwt-assertion': 'x', forwarded: 'for=1', 'x-forwarded-for': '1', 'x-forwarded-user': 'root', connection: 'close, x-hop', 'x-hop': '1',
        'content-type': 'application/json', 'x-kept': 'yes',
      },
    });
    assert.equal(r.status, 200);
    const h = seen[0]!.headers;
    assert.deepEqual(Object.keys(h).sort(), ['accept-encoding', 'connection', 'content-length', 'content-type', 'host', 'x-factory-agent-assertion', 'x-kept']);
    assert.equal(seen[0]!.caller?.agentId, 'acme-rev');
    assert.equal(seen[0]!.body, '{"verdict":"approve"}');
  });

  it('AS6: an assertion is not a run token, in any place one is read', async () => {
    const { assertion } = await mintAddonAssertion(keys, { agentId: 'acme-rev', runId: ctx.run.runId, addon: 'fleet', issuer: ISS });
    const basic = `Basic ${Buffer.from(`run:${assertion}`).toString('base64')}`;
    for (const [path, h] of [REVIEWS, '/plain/x'].flatMap((p) => [{ 'x-factory-run-token': assertion }, { 'x-api-key': assertion }, { authorization: `Bearer ${assertion}` }, { 'proxy-authorization': `Bearer ${assertion}` }, { 'proxy-authorization': basic }].map((x) => [p, x] as const))) {
      const status = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path, headers: h as Record<string, string> }, (r) => (r.resume(), resolve(r.statusCode))).on('error', reject));
      assert.equal(status, 401, `${path} ${Object.keys(h)[0]}`);
    }
    const line = await new Promise<string>((resolve) => {
      const s = net.connect(port, '127.0.0.1', () => s.write(`CONNECT example.com:443 HTTP/1.1\r\nHost: example.com\r\nProxy-Authorization: Bearer ${assertion}\r\n\r\n`));
      s.once('data', (d) => (resolve(String(d)), s.destroy()));
    });
    assert.match(line, /^HTTP\/1\.1 401/);
    assert.equal(seen.length, 0);
  });

  it('AS6 E11: only a granted method and path, reads included, however the path is written', async () => {
    for (const p of [
      '/addons/fleet', '/addons/fleet/', '/addons/fleet/api/products', '/addons/fleet/api/products/shop/epic-reviews/7', '/addons/fleet/api/products//epic-reviews', `${REVIEWS}/`, '/addons/fleet//api/products/shop/epic-reviews',
      '/addons/fleet/API/products/shop/epic-reviews', '/addons/fleet/api/products/a%2Fb/epic-reviews', '/addons/fleet/api/products/shop/epic-reviews;x=1', '/addons/fleet/api/products/shop/admin/../../x',
    ]) {
      await refused(send(p), 403, 'addon_action_not_granted');
    }
    await refused(send(REVIEWS, { method: 'DELETE' }), 403, 'addon_action_not_granted');
    await refused(send(REVIEWS, { method: 'HEAD' }).then((r) => ({ ...r, body: { error: 'addon_action_not_granted' } })), 403, 'addon_action_not_granted');
    await refused(send('/addons/fleet/api/people/ann@example.com'), 403, 'addon_action_not_granted');
    assert.equal(rows.at(-1)!.pathShape, '/api/{}/{}');
    assert.ok(rows.every((r) => r.action === 'EGRESS_DENIED_ADDON_ACTION_NOT_GRANTED' && r.method));
    for (const p of ['/addons/fleet/../other/x', '/addons/fleet/%2e%2e/x', '/addons/fleet/..%2f..%2fx', '/addons/fleet/a/%zz', '/addons/fleet/..;/x']) await refused(send(p), 400, 'bad_path');
    assert.equal(minted, 0);
  });

  it('AS6: no grant answers the same whether or not the add-on exists; a helper run has none', async () => {
    for (const p of ['/addons/other/x', '/addons/Fleet/x', '/addons', '/addons/', '/addons/..%2ffleet/x']) await refused(send(p), 403, 'addon_not_granted');
    ctx.helperOf = 'acme-flo';
    await refused(send(REVIEWS), 403, 'addon_not_granted');
    delete ctx.helperOf;
    delete ctx.addons;
    await refused(send(REVIEWS), 403, 'addon_not_granted');
  });

  it('AS6: a change counts from the next request', async () => {
    assert.equal((await send(REVIEWS)).status, 200);
    seen.length = 0;
    ctx.agentState = 'PAUSED';
    await refused(send(REVIEWS), 503, 'paused');
    ctx.agentState = 'ISOLATED';
    await refused(send(REVIEWS), 403, 'isolated');
    ctx.agentState = 'WORKING';
    ctx.run.state = 'BLOCKED_UNHEALTHY';
    await refused(send(REVIEWS), 503, 'unhealthy');
    ctx.run.live = false;
    await refused(send(REVIEWS), 401, 'run_not_live');
    assert.deepEqual(rows.slice(1).map((r) => r.action), ['EGRESS_DENIED_PAUSED', 'EGRESS_DENIED_ISOLATED', 'EGRESS_DENIED_UNHEALTHY']);
  });

  it('AS6 E12: a person whose roles do not reach the add-on is refused', async () => {
    ctx.access = { restricted: true, routes: { 'addon:fleet': 'denied' } };
    await refused(send(REVIEWS), 403, 'role_not_allowed');
    ctx.access = { restricted: true, routes: { 'addon:fleet': 'allowed' } };
    assert.equal((await send(REVIEWS)).status, 200);
    ctx.access = 'x' as never;
    seen.length = 0;
    await refused(send(REVIEWS), 503, 'access_unreadable');
  });

  it('AS6 E9: a held action waits; a path that could be read as a held one is held', async () => {
    for (const p of ['/addons/fleet/api/runs/start', '/addons/fleet/api/notes/publish', '/addons/fleet/api/notes/PUBLISH']) assert.equal((await send(p, { method: 'POST', body: '{}' })).status, 202, p);
    assert.equal(seen.length + minted, 0);
    hold = 'approved';
    assert.equal((await send('/addons/fleet/api/runs/start', { method: 'POST', body: '{}' })).status, 200);
    assert.equal((await send('/addons/fleet/api/notes/n1', { method: 'POST', body: '{}' })).status, 200);
  });

  it('AS6: refuses another method in disguise, an upgrade and a large body', async () => {
    await refused(send(REVIEWS, { headers: { 'x-http-method-override': 'DELETE' } }), 403, 'method_override');
    await refused(send(`${REVIEWS}?_method=delete`), 403, 'method_override');
    await refused(send(REVIEWS, { headers: { connection: 'upgrade', upgrade: 'websocket' } }), 400, 'upgrade_not_supported');
    const big = await send('/addons/fleet/api/notes/n1', { method: 'POST', body: 'x'.repeat(5000) }).catch(() => ({ status: 413 }));
    assert.equal(big.status, 413);
    assert.equal(rows.at(-1)!.action, 'EGRESS_DENIED_REQUEST_TOO_LARGE');
    assert.equal(seen.length, 0);
  });

  it('AS6: without an assertion nothing is sent', async () => {
    mint = async () => { throw new Error('down'); };
    await refused(send(REVIEWS), 503, 'assertion_unavailable');
    mint = async () => ({ ok: false, status: 500, error: 'boom' });
    await refused(send(REVIEWS), 503, 'assertion_unavailable');
    mint = async () => ({ ok: false, status: 403, error: 'addon_not_granted' });
    await refused(send(REVIEWS), 403, 'addon_not_granted');
    ctx.addons![0]!.running = false;
    await refused(send(REVIEWS), 503, 'addon_unavailable');
    ctx.addons![0]!.running = true;
    await refused(send(REVIEWS, { at: await start({ addonUpstream: undefined }) }), 503, 'addon_unavailable');
  });

  it('AS6: the add-on\'s own answer comes back unchanged; a 401 from it is not a credential failure', async () => {
    answer = (_q, r) => void r.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"agent_assertion_invalid"}');
    const r = await send(REVIEWS);
    assert.deepEqual([r.status, r.body], [401, { error: 'agent_assertion_invalid' }]);
    assert.deepEqual([rows[0]!.action, rows[0]!.status], ['EGRESS', 401]);
    answer = (_q, r) => void r.writeHead(302, { location: 'http://169.254.169.254/' }).end();
    assert.equal((await send(REVIEWS)).status, 302, 'returned, not followed');
    answer = (_q, r) => (r.writeHead(200, { 'content-length': '10' }), r.flushHeaders(), void setTimeout(() => r.destroy(), 20));
    assert.deepEqual((await send(REVIEWS)).body, { error: 'upstream_unreachable' });
    assert.deepEqual([rows.at(-1)!.status, rows.at(-1)!.reason], [200, 'upstream_unreachable'], 'its answer broke off');
    answer = () => {};
    const late = await send(REVIEWS);
    assert.deepEqual([late.status, late.body.error, rows.at(-1)!.action, rows.at(-1)!.status, rows.at(-1)!.reason], [504, 'upstream_timeout', 'EGRESS', undefined, 'upstream_timeout']);
    ctx.addons![0]!.port = 1;
    assert.deepEqual(await send(REVIEWS).then((x) => [x.status, x.body.error]), [502, 'upstream_unreachable']);
    assert.equal(rows.length, 5, 'one row a call');
  });

  it('AS6: where the platform checks the caller, the gatekeeper-egress names itself to that add-on, and an agent cannot', async () => {
    const asked: string[] = [];
    const named = await start({ addonIdentity: async (origin) => (asked.push(origin), 'google-token') });
    assert.equal((await send(REVIEWS, { at: named, headers: { 'x-serverless-authorization': 'Bearer forged' } })).status, 200);
    assert.deepEqual(asked, [`http://factory-addon-fleet:${addonPort}`], 'the token is for this address only');
    assert.equal(seen[0]!.headers['x-serverless-authorization'], 'Bearer google-token');
    assert.equal(seen[0]!.caller?.agentId, 'acme-rev', 'the assertion still says which agent');
    await send(REVIEWS, { headers: { 'x-serverless-authorization': 'Bearer forged' } });
    assert.equal(seen[1]!.headers['x-serverless-authorization'], undefined, 'nor where nothing is checked');
    assert.ok(!JSON.stringify(rows).includes('google-token'));

    rows.length = seen.length = minted = 0;
    const silent = await start({ addonIdentity: async () => { throw new Error('no metadata server'); } });
    await refused(send(REVIEWS, { at: silent }), 503, 'addon_unavailable');
    assert.deepEqual([seen.length, minted, rows[0]!.reason], [0, 0, 'identity_unavailable']);
  });

  it('AS6: the Google token comes from the metadata server, for one address', async () => {
    assert.equal(addonIdentityFromEnv(undefined), undefined);
    assert.throws(() => addonIdentityFromEnv('aws'), /google/);
    const urls: string[] = [];
    const identity = (status: number, text: string) => addonIdentityFromEnv('google', (async (url: string, init: RequestInit) => {
      urls.push(url);
      assert.equal((init.headers as Record<string, string>)['Metadata-Flavor'], 'Google');
      return new Response(text, { status });
    }) as never)!;
    assert.equal(await identity(200, 'tok\n')('https://factory-dev-addon-fleet-123.us-central1.run.app'), 'tok');
    assert.equal(new URL(urls[0]!).searchParams.get('audience'), 'https://factory-dev-addon-fleet-123.us-central1.run.app');
    for (const [status, text] of [[404, 'no'], [200, '']] as const) await assert.rejects(identity(status, text)('https://x'), /no token/);
  });

  it('AS6 E1: a metadata address is refused here too, and there is no second way to an add-on', async () => {
    resolved = '169.254.169.254';
    await refused(send(REVIEWS), 503, 'addon_unavailable');
    assert.equal(rows[0]!.reason, 'link_local_or_metadata');
    resolved = '127.0.0.1';
    const at = await start({ privateHosts: ['factory-addon-fleet', `factory-addon-fleet.ns.internal:${addonPort}`, 'ns.internal'] });
    ctx.policy.hosts = ['factory-addon-fleet', `*.ns.internal:${addonPort}`];
    for (const host of ['factory-addon-fleet', 'factory-addon-fleet.ns.internal', 'FACTORY-ADDON-fleet.ns.internal.']) {
      assert.equal((await send(`http://${host}:${addonPort}/fleet/x`, { at, headers: { 'proxy-authorization': `Bearer ${token}` } })).status, 403, host);
      const line = await new Promise<string>((resolve) => {
        const s = net.connect(at, '127.0.0.1', () => s.write(`CONNECT ${host}:${addonPort} HTTP/1.1\r\nHost: x\r\nProxy-Authorization: Bearer ${token}\r\n\r\n`));
        s.once('data', (d) => (resolve(String(d)), s.destroy()));
      });
      assert.match(line, /^HTTP\/1\.1 403/, host);
    }
    assert.equal(seen.length, 0);
    assert.equal(parseHostGrant('factory-addon-fleet:8080'), undefined);
    const onCloudRun = 'factory-dev-addon-fleet-123.us-central1.run.app';
    assert.equal(parseHostGrant(onCloudRun), undefined);
    assert.equal(hostGranted(['*.run.app'], onCloudRun, 443), false);
    assert.equal(hostGranted(['*.run.app'], 'factory-dev-cp-123.us-central1.run.app', 443), true);
    assert.match(routeProblem({ id: 'sys', kind: 'http', upstream: `https://${onCloudRun}` }, true)!, /AS6/);
    assert.equal(hostGranted(['*.ns.internal:8080'], 'factory-addon-fleet.ns.internal', 8080), false);
    assert.match(routeProblem({ id: 'addons', kind: 'http', upstream: 'https://x.test' })!, /AS6/);
    assert.match(routeProblem({ id: 'sys', kind: 'http', upstream: 'https://factory-addon-fleet.ns:8080' }, true)!, /AS6/);
  });
});

describe('AS6 the address and the headers', () => {
  it('AS6: reads the route from the url', () => {
    assert.deepEqual(parseAddonUrl('/addons/fleet/a/b?c=/d'), { name: 'fleet', rest: '/a/b?c=/d' });
    assert.deepEqual(parseAddonUrl('/addons/fleet?c'), { name: 'fleet', rest: '/?c' });
    for (const u of ['/addonsx/fleet', '/x/addons/fleet', '/ADDONS/fleet']) assert.equal(parseAddonUrl(u), undefined);
  });
  it('AS6: takes only a template whose hosts every other rule recognises', () => {
    for (const t of [TEMPLATE, 'http://factory-addon-{name}.ns.internal:{port}', 'https://factory-addon-{name}:{port}/', CLOUD_RUN]) assert.equal(addonTemplateProblem(t), undefined, t);
    for (const t of ['http://{name}:{port}', 'http://factory-addon-{name}', 'http://factory-addon-{name}@evil:{port}', 'http://evil/factory-addon-{name}:{port}', 'http://factory-addon-{name}:{port}/x', 'http://factory-dev-addon-{name}-123.us-central1.run.app', 'https://{name}-123.us-central1.run.app', `${CLOUD_RUN}.example`]) assert.ok(addonTemplateProblem(t), t);
    assert.throws(() => createGatekeeperEgress({ routes: [], prices: {}, runTokens: { verify: async () => null }, control: {} as never, providers: [], addonUpstream: 'http://{name}:{port}' }), /factory-addon/);
    assert.equal(addonUpstream('http://factory-addon-{name}.ns:{port}', { name: 'fleet', port: 8080 }), 'http://factory-addon-fleet.ns:8080/fleet');
    assert.equal(addonUpstream(CLOUD_RUN, { name: 'fleet', port: 8080 }), 'https://factory-dev-addon-fleet-123.us-central1.run.app/fleet');
    assert.equal(addonUpstream(TEMPLATE, { name: 'x/../y', port: 8080 }), undefined);
    assert.equal(addonUpstream(TEMPLATE, { name: 'fleet', port: 70000 }), undefined);
  });
  it('AS6: joins a repeated header and drops what is for one connection', () => {
    assert.deepEqual(addonHeaders({ 'x-a': ['1', '2'], connection: 'X-B', 'x-b': '1', te: 'trailers', X_API_KEY: 'k' } as never), { 'x-a': '1, 2' });
  });
});
