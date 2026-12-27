import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { RunTokens } from '@beercanlabs/factory-auth';
import { createGatekeeperEgress, type ControlClient, type RunContext } from './gatekeeper-egress.js';

const tokens = new RunTokens('tunnel-test-run-token-key-0123456789abc');
const listen = (s: net.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('E1 E4 raw egress needs its own grant and ends with it (GAP-470)', { concurrency: false }, () => {
  const rows: Array<Record<string, any>> = [];
  const dns = new Map<string, string[]>();
  let lookups: string[] = [];
  let ctx: RunContext;
  let token = '';
  let contextUp = true;
  let echo: net.Server;
  let web: http.Server;
  let echoPort = 0;
  let webPort = 0;
  let gk: http.Server;
  let port = 0;
  let seq = 0;

  const control: ControlClient = {
    async runContext(id) {
      if (!contextUp) throw new Error('down');
      return id === ctx.run.runId ? structuredClone(ctx) : null;
    },
    async requestApproval() { throw new Error('unused'); },
    async consumeApproval() { return false; },
    async ledger(e) { rows.push(e); },
    async systemRoutes() {
      return [{ id: 'sys', kind: 'http' as const, upstream: 'https://sys.example.com' }, { id: 'sys-private', kind: 'http' as const, upstream: `https://moved.example.com:${webPort}` }];
    },
  };

  before(async () => {
    echo = net.createServer((s) => s.on('data', (d) => s.write(d)).on('error', () => {}));
    web = http.createServer((_q, r) => r.end('{"ok":true}'));
    echoPort = await listen(echo);
    webPort = await listen(web);
    gk = createGatekeeperEgress({
      routes: [
        { id: 'svc', kind: 'http', upstream: `http://127.0.0.1:${webPort}` },
        { id: 'named', kind: 'http', upstream: 'https://named.example.com' },
        { id: 'meta', kind: 'http', upstream: 'http://169.254.169.254' },
      ],
      prices: {}, runTokens: tokens, control, providers: [], contextTtlMs: 0,
      privateHosts: ['local.example.com', `web.example.com:${1}`],
      resolveHost: async (h) => {
        lookups.push(h);
        const a = dns.get(h);
        if (!a) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
        return a.map((address) => ({ address, family: net.isIP(address) }));
      },
      tunnelCheckMs: 100,
      tunnelGraceMs: 600,
    });
    port = await listen(gk);
  });
  after(() => {
    gk.closeAllConnections();
    gk.close();
    web.close();
    echo.close();
  });
  beforeEach(async () => {
    rows.length = 0;
    lookups = [];
    contextUp = true;
    dns.clear();
    dns.set('local.example.com', ['127.0.0.1']);
    const runId = `r${++seq}`;
    ctx = { run: { runId, agentId: 'a', state: 'WORKING', live: true }, agentState: 'WORKING', policy: { routes: ['svc', 'named', 'meta', 'sys', 'sys-private'], hosts: [] }, spend: { run: 0, day: 0, month: 0 } };
    token = await tokens.mint({ runId, agentId: 'a' });
  });

  const connect = async (target: string) => {
    const s = net.connect(port, '127.0.0.1');
    s.on('error', () => {});
    s.write(`CONNECT ${target} HTTP/1.1\r\nHost: x\r\nProxy-Authorization: Bearer ${token}\r\n\r\n`);
    const line = await new Promise<string>((r) => {
      s.once('data', (d) => r(d.toString().split('\r\n')[0]));
      s.once('close', () => r('closed'));
    });
    return { s, status: Number(line.split(' ')[1]) };
  };
  const get = (path: string, headers: Record<string, string> = { authorization: `Bearer ${token}` }) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path, headers }, (r) => {
        let text = '';
        r.on('data', (c) => (text += c));
        r.on('end', () => resolve({ status: r.statusCode ?? 0, text }));
      }).on('error', reject);
    });
  const viaProxy = (url: string) => get(url, { 'proxy-authorization': `Bearer ${token}` });
  const closedIn = async (s: net.Socket, ms: number) => {
    const t0 = Date.now();
    while (!s.destroyed && !s.closed && Date.now() - t0 < ms) await sleep(10);
    return s.destroyed || s.closed;
  };

  it('d1.1 a route grant does not open a tunnel or a proxied connection to that route’s host', async () => {
    dns.set('named.example.com', ['127.0.0.1']);
    assert.equal((await connect('named.example.com:443')).status, 403);
    assert.equal((await viaProxy('https://named.example.com/')).status, 403);
    await sleep(20);
    assert.equal(rows.filter((r) => r.action === 'EGRESS_DENIED_HOST_named.example.com').length, 2);
    assert.deepEqual(lookups, [], 'nothing is resolved for a host without a grant');
  });

  it('a grant covers port 443 only unless it names the port', async () => {
    ctx.policy.hosts = ['local.example.com'];
    assert.equal((await connect(`local.example.com:${echoPort}`)).status, 403);
    ctx.policy.hosts = [`local.example.com:${echoPort}`];
    const { s, status } = await connect(`LOCAL.example.com.:${echoPort}`);
    assert.equal(status, 200);
    s.destroy();
  });

  it('* and addresses grant nothing', async () => {
    ctx.policy.hosts = ['*', '127.0.0.1', `127.0.0.1:${echoPort}`];
    for (const t of [`127.0.0.1:${echoPort}`, `127.1:${echoPort}`, '[::1]:443', 'local.example.com:443']) assert.equal((await connect(t)).status, 403, t);
  });

  it('E5: a model provider’s host never gets a tunnel, whatever is granted', async () => {
    ctx.policy.hosts = ['api.openai.com', '*.amazonaws.com', '*.googleapis.com'];
    for (const h of ['api.openai.com', 'bedrock-runtime.us-east-1.amazonaws.com', 'us-central1-aiplatform.googleapis.com']) {
      dns.set(h, ['127.0.0.1']);
      assert.equal((await connect(`${h}:443`)).status, 403, h);
    }
    assert.deepEqual(lookups, []);
  });

  it('d1.3 a granted name that resolves to a private or metadata address is refused and ledgered, once resolved', async () => {
    ctx.policy.hosts = ['a.example.com', `a.example.com:${webPort}`];
    for (const bad of [['169.254.169.254'], ['10.0.0.9'], ['8.8.8.8', '127.0.0.1'], ['::ffff:10.0.0.1']]) {
      rows.length = 0;
      lookups = [];
      dns.set('a.example.com', bad);
      assert.equal((await connect('a.example.com:443')).status, 403, bad.join());
      const r = await viaProxy(`http://a.example.com:${webPort}/`);
      assert.equal(r.status, 403, bad.join());
      assert.equal(JSON.parse(r.text).error, 'address_not_allowed');
      await sleep(20);
      assert.equal(rows.filter((x) => x.action === 'EGRESS_DENIED_ADDRESS_NOT_ALLOWED' && x.host === 'a.example.com').length, 2);
      assert.equal(rows.some((x) => x.action === 'EGRESS_PROXY' || x.action === 'EGRESS_TUNNEL'), false);
      assert.equal(lookups.length, 2, 'one lookup per connection: the checked answer is the one dialled');
    }
  });

  it('an operator may list a private host by name, never a link-local or metadata address', async () => {
    ctx.policy.hosts = [`local.example.com:${webPort}`];
    assert.equal((await viaProxy(`http://local.example.com:${webPort}/`)).status, 200);
    dns.set('local.example.com', ['169.254.169.254']);
    assert.equal((await viaProxy(`http://local.example.com:${webPort}/`)).status, 403);
  });

  it('a landing-zone route may be private; a factory system may not unless listed; metadata never', async () => {
    assert.equal((await get('/svc/x')).status, 200);
    assert.equal((await get('/meta/latest')).status, 403);
    dns.set('sys.example.com', ['10.1.2.3']);
    const r = await get('/sys/x');
    assert.equal(r.status, 403);
    assert.equal(JSON.parse(r.text).error, 'address_not_allowed');
    await sleep(20);
    assert.deepEqual(rows.filter((x) => x.route === 'sys').map((x) => x.action), ['EGRESS_DENIED_ADDRESS_NOT_ALLOWED']);
  });

  for (const [why, change] of [
    ['isolated', () => (ctx.agentState = 'ISOLATED')],
    ['paused', () => (ctx.agentState = 'PAUSED')],
    ['run ended', () => (ctx.run.live = false)],
    ['grant removed', () => (ctx.policy.hosts = [])],
  ] as const) {
    it(`d1.2 an open tunnel closes when ${why}, and its bytes are recorded`, async () => {
      ctx.policy.hosts = [`local.example.com:${echoPort}`];
      const { s, status } = await connect(`local.example.com:${echoPort}`);
      assert.equal(status, 200);
      s.write('hello');
      await new Promise((r) => s.once('data', r));
      await sleep(250);
      assert.equal(s.destroyed, false, 'stays open while allowed');
      change();
      assert.equal(await closedIn(s, 1500), true);
      await sleep(20);
      const row = rows.find((r) => r.action === 'EGRESS_TUNNEL_CLOSED');
      assert.ok(row, 'no close row');
      assert.equal(row.host, 'local.example.com');
      assert.equal(row.bytesSent, 5);
      assert.equal(row.bytesReceived, 5);
      assert.equal(typeof row.reason, 'string');
    });
  }

  it('a tunnel closed by the agent is recorded once', async () => {
    ctx.policy.hosts = [`local.example.com:${echoPort}`];
    const { s } = await connect(`local.example.com:${echoPort}`);
    s.end('bye');
    await sleep(300);
    s.destroy();
    await sleep(50);
    assert.equal(rows.filter((r) => r.action === 'EGRESS_TUNNEL_CLOSED').length, 1);
  });

  it('a tunnel survives a short control-plane gap and closes when the run cannot be checked for longer', async () => {
    ctx.policy.hosts = [`local.example.com:${echoPort}`];
    const { s } = await connect(`local.example.com:${echoPort}`);
    contextUp = false;
    await sleep(300);
    contextUp = true;
    await sleep(500);
    assert.equal(s.destroyed, false);
    contextUp = false;
    assert.equal(await closedIn(s, 2000), true);
  });
});
