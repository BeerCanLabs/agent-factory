/**
 * E3, E4 and E5 through the real process: `main.ts` with its own control-plane client, a stub control plane and a stub
 * provider. The other egress suites inject a ControlClient, so only this one covers how a ledger write that was not
 * accepted reaches the budget (GAP-462).
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RunTokens } from '@beercanlabs/factory-auth';

const KEY = 'test-run-token-key-test-run-token-key';
const LEDGER_LIMIT = 256 * 1024;
const tokens = new RunTokens(KEY);

type Seen = { path: string; headers: http.IncomingHttpHeaders; body: string };
type Row = Record<string, any>;

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)));
}

function readAll(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

describe('E3 E4 E5 the running gatekeeper-egress counts and records every model and MCP request (GAP-462)', { concurrency: false }, () => {
  const rows: Row[] = [];
  const refusedSizes: number[] = [];
  const seen: Seen[] = [];
  const spend = new Map<string, number>();
  let ledgerStatus = 200;
  let perRun = 100;
  let models = ['m-ok'];
  let controlPlane: http.Server;
  let upstream: http.Server;
  let child: ChildProcess;
  let port = 0;
  let upPort = 0;
  let dir = '';
  let log = '';
  let seq = 0;

  before(async () => {
    controlPlane = http.createServer(async (req, res) => {
      const body = await readAll(req);
      const path = req.url ?? '';
      res.setHeader('content-type', 'application/json');
      const run = path.match(/^\/api\/v1\/gatekeeper-egress\/runs\/([^/]+)$/);
      if (run) {
        const runId = decodeURIComponent(run[1]);
        const s = spend.get(runId) ?? 0;
        return res.end(JSON.stringify({
          run: { runId, agentId: runId.split('.')[0], state: 'WORKING', live: true },
          agentState: 'WORKING',
          policySet: true,
          policy: { routes: ['anthropic', 'openai', 'tools'], models, budgetUsd: { perRun }, tools: { tools: { allow: '*' } } },
          spend: { run: s, day: s, month: s },
        }));
      }
      if (path === '/api/v1/ledger') {
        if (ledgerStatus !== 200 || body.length > LEDGER_LIMIT) {
          refusedSizes.push(body.length);
          res.statusCode = ledgerStatus !== 200 ? ledgerStatus : 413;
          return res.end('{}');
        }
        const row = JSON.parse(body.toString('utf8')) as Row;
        rows.push(row);
        if (row.costUsd) spend.set(row.runId, (spend.get(row.runId) ?? 0) + row.costUsd);
        return res.end('{}');
      }
      if (path.endsWith('/internal/catalog')) {
        return res.end(JSON.stringify({ models: { 'm-ok': { provider: 'anthropic', id: 'vendor-model', endpoint: `http://127.0.0.1:${upPort}`, price: { inputPerMTok: 1, outputPerMTok: 1 } } } }));
      }
      if (path.endsWith('/gatekeeper-egress/routes')) return res.end('{"routes":[]}');
      res.end('{}');
    });
    upstream = http.createServer(async (req, res) => {
      const body = await readAll(req);
      seen.push({ path: req.url ?? '', headers: req.headers, body: body.toString('utf8') });
      res.setHeader('content-type', 'application/json');
      if (req.url?.startsWith('/mcp')) return res.end('{"jsonrpc":"2.0","id":1,"result":{"content":[]}}');
      // 500,000 input tokens at $1 per million: $0.50 a call.
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn', usage: { input_tokens: 500_000, output_tokens: 0 } }));
    });
    const cpPort = await listen(controlPlane);
    upPort = await listen(upstream);
    const free = http.createServer();
    port = await listen(free);
    await new Promise<void>((r) => free.close(() => r()));
    dir = mkdtempSync(join(tmpdir(), 'egress-main-'));
    const config = join(dir, 'config.json');
    writeFileSync(config, JSON.stringify({
      routes: [
        { id: 'models', kind: 'models' },
        { id: 'anthropic', kind: 'llm', provider: 'anthropic', upstream: `http://127.0.0.1:${upPort}`, credential: { secret: 'ANTHROPIC_API_KEY', header: 'x-api-key' } },
        { id: 'openai', kind: 'llm', provider: 'openai', upstream: `http://127.0.0.1:${upPort}`, credential: { secret: 'ANTHROPIC_API_KEY', header: 'authorization', format: 'Bearer {}' } },
        { id: 'tools', kind: 'mcp', upstream: `http://127.0.0.1:${upPort}/mcp`, credential: { secret: 'ANTHROPIC_API_KEY', header: 'authorization', format: 'Bearer {}' } },
      ],
      prices: { 'm-*': { inputPerMTok: 1, outputPerMTok: 1 } },
    }));
    child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./main.ts', import.meta.url))], {
      env: {
        PATH: process.env.PATH,
        PORT: String(port),
        FACTORY_URL: `http://127.0.0.1:${cpPort}`,
        FACTORY_GATEKEEPER_EGRESS_TOKEN: 'test-service-key',
        FACTORY_RUN_TOKEN_KEY: KEY,
        FACTORY_GATEKEEPER_EGRESS_CONFIG: config,
        FACTORY_SECRET_PROVIDERS: 'env',
        FACTORY_MODEL_TRUSTED_HOSTS: `127.0.0.1:${upPort}`,
        ANTHROPIC_API_KEY: 'test-provider-key',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout!.on('data', (c) => (log += c));
    child.stderr!.on('data', (c) => (log += c));
    for (let i = 0; i < 300 && !log.includes(`:${port} routes=`); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(log.includes(`:${port} routes=`), `gatekeeper-egress did not start: ${log}`);
  });

  after(async () => {
    child?.kill('SIGKILL');
    controlPlane?.closeAllConnections();
    upstream?.closeAllConnections();
    controlPlane?.close();
    upstream?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await new Promise((r) => setTimeout(r, 100)); // rows still on their way from the last test
    rows.length = 0;
    refusedSizes.length = 0;
    seen.length = 0;
    ledgerStatus = 200;
    perRun = 100;
    models = ['m-ok'];
  });

  const newRun = (agent = 'agent-a') => `${agent}.${++seq}`;
  const settle = (ms = 100) => new Promise((r) => setTimeout(r, ms));
  async function call(runId: string, path: string, body?: string | Buffer, headers: Record<string, string> = {}, method = 'POST') {
    const token = await tokens.mint({ runId, agentId: runId.split('.')[0] });
    return new Promise<{ status: number; json: any }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path, method, headers: { 'content-type': 'application/json', 'x-factory-run-token': token, ...headers } }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : undefined }));
      });
      req.on('error', reject);
      req.end(body);
    });
  }
  const message = (model = 'm-ok') => JSON.stringify({ model, max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] });
  const toolCall = (name: string) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } });

  it('E5 a model name over 128 characters is refused with 400 on every model route and reaches no provider', async () => {
    for (const path of ['/anthropic/v1/messages', '/models/v1/chat/completions', '/models/v1/images/generations']) {
      rows.length = 0;
      const res = await call(newRun(), path, JSON.stringify({ ...JSON.parse(message('x'.repeat(300_000))), prompt: 'p' }));
      await settle();
      assert.equal(res.status, 400, path);
      assert.equal(res.json.error, 'model_name_too_long', path);
      assert.deepEqual(rows.map((r) => r.action), ['EGRESS_DENIED_MODEL_NAME_TOO_LONG'], path);
    }
    assert.equal(seen.length, 0);
    assert.deepEqual(refusedSizes, []);
    assert.equal((await call(newRun(), '/models/v1/chat/completions', message('y'.repeat(128)))).status, 200, '128 characters is accepted');
  });

  it('E3 a very long tool name writes a bounded row and leaves other agents unaffected', async () => {
    const res = await call(newRun('agent-a'), '/tools', toolCall('t'.repeat(300_000)));
    await settle();
    assert.equal(res.status, 200);
    assert.deepEqual(refusedSizes, []);
    assert.equal(rows.length, 1);
    assert.ok(rows[0].mcpName.length <= 128);
    assert.equal((await call(newRun('agent-b'), '/anthropic/v1/messages', message())).status, 200);
  });

  it('E5 a row the control plane refuses keeps its cost pending and does not pause other runs', async () => {
    perRun = 0.4;
    const run = newRun('agent-a');
    ledgerStatus = 400;
    assert.equal((await call(run, '/anthropic/v1/messages', message())).status, 200);
    await settle();
    const second = await call(run, '/anthropic/v1/messages', message());
    assert.equal(second.status, 402);
    assert.equal(second.json.error, 'budget_exceeded');
    assert.equal((await call(newRun('agent-b'), '/anthropic/v1/messages', message())).status, 200);
    assert.equal(seen.length, 2);
  });

  it('E4 bodies that are not plain JSON are refused, reach no upstream and leave one row each', async () => {
    const refused = message('m-other');
    const multipart = '--b\r\ncontent-disposition: form-data; name="model"\r\n\r\nm-other\r\n--b--\r\n';
    const cases: Array<[string, string | Buffer, Record<string, string>]> = [
      ['byte-order mark', '\ufeff' + refused, {}],
      ['gzip', gzipSync(refused), { 'content-encoding': 'gzip' }],
      ['identity encoding', refused, { 'content-encoding': 'identity' }],
      ['multipart', multipart, { 'content-type': 'multipart/form-data; boundary=b' }],
      ['invalid UTF-8', Buffer.concat([Buffer.from('{"model":"m-other'), Buffer.from([0xff]), Buffer.from('"}')]), {}],
      ['array', `[${refused}]`, {}],
      ['string', '"m-other"', {}],
      ['empty', '', {}],
    ];
    for (const [name, body, headers] of cases) {
      for (const path of ['/anthropic/v1/messages', '/models/v1/chat/completions', '/tools']) {
        // A JSON-RPC batch is an array; that one is checked below.
        if (path === '/tools' && name === 'array') continue;
        rows.length = 0;
        const res = await call(newRun(), path, path === '/tools' && typeof body === 'string' && name === 'byte-order mark' ? '\ufeff' + toolCall('t') : body, headers);
        await settle(30);
        assert.ok(res.status >= 400 && res.status < 500, `${name} ${path}: ${res.status}`);
        if (path === '/tools' && name === 'identity encoding') assert.equal(res.status, 415);
        assert.equal(rows.length, 1, `${name} ${path}: ${JSON.stringify(rows)}`);
        assert.match(rows[0].action, /^EGRESS_DENIED_/);
      }
    }
    for (const body of ['[]', '[1]', '[null]', '{"jsonrpc":"2.0","id":1,"method":["tools/call"]}']) {
      rows.length = 0;
      assert.equal((await call(newRun(), '/tools', body)).status, 400, body);
      await settle(30);
      assert.deepEqual(rows.map((r) => r.action), ['EGRESS_DENIED_INVALID_JSON'], body);
    }
    assert.equal(seen.length, 0);
  });

  it('E4 what is forwarded is the value that was checked', async () => {
    await call(newRun(), '/anthropic/v1/messages', '{"model":"m-other","max_tokens":5,"temperature":1.0,"seed":12345678901234567890,"model":"m-ok"}', { 'content-type': 'text/plain' });
    assert.equal(seen[0].body, '{"model":"m-ok","max_tokens":5,"temperature":1.0,"seed":12345678901234567890}', 'one model key; numbers keep their digits');
    assert.equal(seen[0].headers['content-type'], 'application/json');
    seen.length = 0;
    await call(newRun(), '/tools', '{"jsonrpc":"2.0","id":98765432109876543210,"method":"tools/call","params":{"name":"a","name":"b"}}');
    assert.equal(seen[0].body, '{"jsonrpc":"2.0","id":98765432109876543210,"method":"tools/call","params":{"name":"b"}}');
    await settle();
    assert.equal(rows.at(-1)?.mcpName, 'b');
  });

  it('E4 provider-native routes serve only the listed method and path pairs', async () => {
    const served: Array<[string, string, string]> = [
      ['POST', '/anthropic/v1/messages', message()],
      ['POST', '/anthropic/v1/messages?beta=true', message()],
      ['GET', '/anthropic/v1/models', ''],
      ['GET', '/openai/v1/models/m-ok', ''],
      ['POST', '/openai/v1/chat/completions', message()],
      ['POST', '/openai/v1/responses', JSON.stringify({ model: 'm-ok', input: 'hi' })],
      ['POST', '/openai/v1/embeddings', JSON.stringify({ model: 'm-ok', input: 'hi' })],
    ];
    for (const [method, path, body] of served) {
      rows.length = 0;
      assert.equal((await call(newRun(), path, body || undefined, {}, method)).status, 200, `${method} ${path}`);
      await settle(30);
      assert.equal(rows.length, 1, `${method} ${path} writes one row`);
    }
    seen.length = 0;
    const refused: Array<[string, string, string]> = [
      ['POST', '/anthropic/v1/messages/batches', message()],
      ['POST', '/anthropic/v1/chat/completions', message()],
      ['POST', '/openai/v1/images/generations', message()],
      ['POST', '/openai/v1/audio/transcriptions', message()],
      ['POST', '/openai/v1/files', message()],
      ['PUT', '/openai/v1/chat/completions', message()],
      ['DELETE', '/openai/v1/models/m-ok', ''],
      ['GET', '/openai/v1/files', ''],
      ['GET', '/openai/v1/models/..', ''],
      ['POST', '/openai//v1/chat/completions', message()],
    ];
    for (const [method, path, body] of refused) {
      rows.length = 0;
      const res = await call(newRun(), path, body || undefined, {}, method);
      await settle(30);
      assert.equal(res.status, 403, `${method} ${path}`);
      assert.deepEqual(rows.map((r) => r.action), ['EGRESS_DENIED_ENDPOINT_NOT_ALLOWED'], `${method} ${path}`);
    }
    assert.equal((await call(newRun(), '/openai/v1/models', message(), {}, 'GET')).status, 400, 'a GET carries no body');
    assert.equal((await call(newRun(), '/models/v1/unknown', message())).status, 404);
    await settle(30);
    assert.equal(rows.at(-1)?.action, 'EGRESS_DENIED_UNKNOWN_ENDPOINT');
    assert.equal(seen.length, 0);
  });

  it('E3 the MCP path keeps GET and DELETE without a body, and records them', async () => {
    for (const method of ['GET', 'DELETE']) {
      rows.length = 0;
      assert.equal((await call(newRun(), '/tools', undefined, { 'mcp-session-id': 's' }, method)).status, 200, method);
      await settle(30);
      assert.deepEqual(rows.map((r) => r.action), ['EGRESS'], method);
    }
    seen.length = 0;
    assert.equal((await call(newRun(), '/tools', toolCall('t'), {}, 'DELETE')).status, 400);
    assert.equal((await call(newRun(), '/tools', toolCall('t'), {}, 'PUT')).status, 405);
    assert.equal(seen.length, 0);
  });

  // Last: it leaves the circuit breaker open for its cool-down.
  it('E5 while the ledger answers 503, spend keeps counting: the call past the cap is refused', async () => {
    perRun = 0.4;
    ledgerStatus = 503;
    const run = newRun();
    assert.equal((await call(run, '/anthropic/v1/messages', message())).status, 200);
    await settle();
    assert.equal((await call(run, '/anthropic/v1/messages', message())).json.error, 'ledger_unavailable', 'egress pauses while the ledger is failing');
    await settle(5_200);
    const second = await call(run, '/anthropic/v1/messages', message());
    assert.equal(second.status, 402);
    assert.equal(seen.length, 1, 'the provider received one call');
  });
});
