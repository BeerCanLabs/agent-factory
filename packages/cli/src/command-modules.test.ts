import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_POLL_MS, loadCommandModule, moduleContext, moduleTable, modulesFromConfig, parseModuleList, parsePollMs, runCommandModule, type ModuleContext } from './command-modules.js';
import { loadConfig } from './config.js';
import { main } from './main.js';
import { FileStore } from './credentials.js';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const clock = () => {
  let t = 0;
  const slept: number[] = [];
  return { now: () => t, sleep: async (ms: number) => { slept.push(ms); t += ms; }, slept };
};
const ok = (body: unknown) => ({ status: 200, body });

test('the module table: absolute paths only, built-in names refused, the env adds to and replaces the config', () => {
  assert.deepEqual(parseModuleList('a=/opt/a.mjs, b-2=/opt/b.mjs'), { a: '/opt/a.mjs', 'b-2': '/opt/b.mjs' });
  assert.deepEqual(parseModuleList(undefined), {});
  for (const bad of ['a', 'a=rel/a.mjs', 'a=./a.mjs', 'a=some-package', 'a=file:///opt/a.mjs', 'A=/opt/a.mjs', 'status=/opt/a.mjs', 'login=/opt/a.mjs', '=/opt/a.mjs']) assert.throws(() => parseModuleList(bad), undefined, bad);
  assert.deepEqual(modulesFromConfig({ ok: '/opt/ok.mjs', rel: 'rel.mjs', pkg: 'pkg/x', config: '/opt/c.mjs', n: 5 }), { ok: '/opt/ok.mjs' }, 'a bad hand-edited entry is ignored');
  assert.deepEqual(modulesFromConfig(['x']), {});
  assert.deepEqual(moduleTable({ a: '/opt/a.mjs', b: '/opt/b.mjs' }, { FACTORY_COMMAND_MODULES: 'b=/other/b.mjs,c=/opt/c.mjs' }), { a: '/opt/a.mjs', b: '/other/b.mjs', c: '/opt/c.mjs' });
});

test('a module loads only from the absolute file it was configured with, and is checked', async () => {
  const asked: string[] = [];
  const mod = { run: async () => 0, pollMs: 250 };
  assert.deepEqual((await loadCommandModule('x', '/opt/x/cmd.mjs', async (s) => { asked.push(s); return mod; })).pollMs, 250);
  assert.deepEqual(asked, ['file:///opt/x/cmd.mjs']);
  await assert.rejects(loadCommandModule('x', 'x/cmd.mjs', async () => mod), /absolute path/);
  await assert.rejects(loadCommandModule('x', 'some-package', async () => mod), /absolute path/);
  await assert.rejects(loadCommandModule('x', '/opt/x.mjs', async () => { throw Object.assign(new Error('nope'), { code: 'ERR_MODULE_NOT_FOUND' }); }), /configured as \/opt\/x\.mjs, which is not there/);
  await assert.rejects(loadCommandModule('x', '/opt/x.mjs', async () => ({})), /no run\(argv, io, ctx\)/);
  await assert.rejects(loadCommandModule('x', '/opt/x.mjs', async () => ({ run: async () => 0, pollMs: 5 })), /poll interval/);
  await assert.rejects(loadCommandModule('x', '/opt/x.mjs', async () => { throw new Error('syntax'); }), /syntax/);
});

test('waitRun reads GET /api/v1/runs/:id until the run ends, pausing between reads', async () => {
  const c = clock();
  const states = ['QUEUED', 'WORKING', 'DONE'];
  const paths: string[] = [];
  const ctx = moduleContext({ instance: 'https://f.test', version: '1.2.3', intervalMs: 500, ...c,
    request: async (method, path) => { paths.push(`${method} ${path}`); return ok({ runId: 'r1', state: states.shift(), result: { ok: true } }); } });
  const run = await ctx.waitRun('r1', { timeoutSeconds: 60 });
  assert.equal(run.state, 'DONE');
  assert.deepEqual(paths, Array(3).fill('GET /api/v1/runs/r1'));
  assert.deepEqual(c.slept, [500, 500]);
});

test('a timeout of 0, or none, is one read; waitRun returns the last read at the timeout; bad input is refused', async () => {
  const c = clock();
  let reads = 0;
  const ctx = moduleContext({ instance: 'https://f.test', version: '1', intervalMs: 1000, ...c, request: async () => { reads += 1; return ok({ state: 'WORKING' }); } });
  assert.equal((await ctx.waitRun('r2', { timeoutSeconds: 0 })).state, 'WORKING');
  assert.equal((await ctx.waitRun('r2')).state, 'WORKING');
  assert.deepEqual([reads, c.slept], [2, []], 'no pause for a single read');
  reads = 0;
  assert.equal((await ctx.waitRun('r2', { timeoutSeconds: 3 })).state, 'WORKING');
  assert.equal(c.slept.length, 3);
  await assert.rejects(ctx.waitRun('../x'), /not a run id/);
  await assert.rejects(ctx.waitRun('r2', { timeoutSeconds: -1 }), /0 or more/);
  await assert.rejects(ctx.waitRun('r2', { timeoutSeconds: NaN }), /0 or more/);
  const refused = moduleContext({ instance: 'https://f.test', version: '1', request: async () => ({ status: 404, body: { error: 'not_found' } }) });
  await assert.rejects(refused.waitRun('r3', { timeoutSeconds: 1 }), /HTTP 404/);
});

test('until reads again while the value is pending, up to the timeout; 0 is one read', async () => {
  const c = clock();
  const ctx = moduleContext({ instance: 'https://f.test', version: '1', intervalMs: 2000, ...c, request: async () => ok({}) });
  const values = [{ pending: true }, { pending: true }, { pending: false, verdict: 'clean' }];
  assert.deepEqual(await ctx.until(async () => values.shift(), { timeoutSeconds: 60 }), { pending: false, verdict: 'clean' });
  assert.deepEqual(c.slept, [2000, 2000]);
  let reads = 0;
  assert.deepEqual(await ctx.until(async () => { reads += 1; return { pending: true }; }, { timeoutSeconds: 4 }), { pending: true });
  assert.equal(reads, 3);
  reads = 0;
  await ctx.until(async () => { reads += 1; return { pending: true }; }, { timeoutSeconds: 0 });
  assert.equal(reads, 1);
  await assert.rejects(ctx.until(async () => ({}), { timeoutSeconds: -5 }), /0 or more/);
});

test('the poll interval is checked: 100 to 600000 whole milliseconds', () => {
  assert.equal(parsePollMs(' 250 '), 250);
  assert.equal(parsePollMs(3000), 3000);
  for (const v of ['50', '1e3', '-5', 'abc', '700000', 99, 1.5]) assert.throws(() => parsePollMs(v), /poll interval/, String(v));
});

test('a module runs with argv after its name, the io, the context, and prints its path only in verbose mode', async () => {
  const io = (err: string[]) => ({ stdout: { write: () => true }, stderr: { write: (t: string) => { err.push(t); return true; } } });
  const run = async (verbose: boolean, mod: object, extra: object = {}) => {
    const err: string[] = [];
    const seen: { argv?: string[]; ctx?: ModuleContext; sleeps: number[] } = { sleeps: [] };
    const calls: string[] = [];
    const code = await runCommandModule('thing', '/opt/thing.mjs', ['status', '--json'], {
      instance: 'https://f.test', version: '9.9.9', io: io(err), verbose, request: async (m, p) => { calls.push(`${m} ${p}`); return ok({}); },
      load: async () => ({ run: async (argv: string[], _io: unknown, ctx: ModuleContext) => { seen.argv = argv; seen.ctx = ctx; await ctx.request('GET', '/api/v1/whoami'); await ctx.until(async () => ({ pending: true }), { timeoutSeconds: 1 }); return 3; }, ...mod }),
      sleep: async (ms) => { seen.sleeps.push(ms); }, now: (() => { let t = 0; return () => (t += 600); })(), ...extra,
    });
    return { code, err, seen, calls };
  };
  const quiet = await run(false, {});
  assert.deepEqual([quiet.code, quiet.seen.argv, quiet.calls, quiet.err], [3, ['status', '--json'], ['GET /api/v1/whoami'], []]);
  assert.equal(quiet.seen.ctx?.instance, 'https://f.test');
  assert.equal(quiet.seen.ctx?.version, '9.9.9');
  assert.equal(quiet.seen.ctx?.evaluatePolicyEnvBudget([['SDLC_X', 'y']]).overBudget, false);
  assert.deepEqual(quiet.seen.sleeps.slice(0, 1), [DEFAULT_POLL_MS], 'default pause');
  assert.deepEqual((await run(true, {})).err, ['module thing: /opt/thing.mjs\n']);
  assert.deepEqual((await run(false, {}, { configPollMs: 400 })).seen.sleeps[0], 400, 'the config sets the pause');
  assert.deepEqual((await run(false, { pollMs: 700 }, { configPollMs: 400 })).seen.sleeps[0], 700, 'the module wins over the config');
});

test('main: config set module / poll-ms, listing, --as reaches the module, built-ins cannot be taken, --verbose prints the path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-cli-mod-'));
  const prev = { x: process.env.XDG_CONFIG_HOME, m: process.env.FACTORY_COMMAND_MODULES, f: process.env.FACTORY_URL };
  process.env.XDG_CONFIG_HOME = dir;
  delete process.env.FACTORY_COMMAND_MODULES;
  delete process.env.FACTORY_URL;
  const out: string[] = [];
  const err: string[] = [];
  const streams = { stdout: { write: (t: string, cb?: () => void) => { out.push(t); cb?.(); return true; } }, stderr: { write: (t: string, cb?: () => void) => { err.push(t); cb?.(); return true; } }  };
  const store = new FileStore(join(dir, 'credentials.json'));
  try {
    const modPath = join(dir, 'mod.mjs');
    writeFileSync(modPath, 'export async function run(argv, io, ctx) { io.stdout.write(JSON.stringify({ argv, instance: ctx.instance, keys: Object.keys(ctx).sort() }) + "\\n"); return 7; }\n');
    assert.equal(await main(['config', 'set', 'module', `thing=${modPath}`], { store, streams }), 0);
    await assert.rejects(main(['config', 'set', 'module', 'thing=rel/mod.mjs'], { store, streams }), /absolute path/);
    await assert.rejects(main(['config', 'set', 'module', 'status=/opt/x.mjs'], { store, streams }), /built-in/);
    await assert.rejects(main(['config', 'set', 'module', 'spend=/opt/x.mjs'], { store, streams }), /own commands/);
    await assert.rejects(main(['config', 'set', 'poll-ms', '5'], { store, streams }), /poll interval/);
    assert.equal(await main(['config', 'set', 'poll-ms', '250'], { store, streams }), 0);
    assert.deepEqual((await loadConfig(join(dir, 'factory-cli', 'config.json'))).modules, { thing: modPath });
    out.length = 0;
    assert.equal(await main(['config', 'get'], { store, streams }), 0);
    assert.match(out.join(''), new RegExp(`module  thing=${modPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(out.join(''), /poll-ms  250/);
    // Not signed in: the module is never loaded.
    process.env.FACTORY_URL = 'https://f.test';
    await assert.rejects(main(['thing', 'go'], { store, streams }), /not signed in/);
    // Signed in (an access assertion in the environment) to a local factory: the module's request carries the person's
    // session and `--as`, the module gets the arguments after its name, and --verbose prints its path.
    const seen: Array<{ url?: string; act?: string | string[] }> = [];
    const server = http.createServer((req, res) => { seen.push({ url: req.url, act: req.headers['x-factory-act-as'] }); res.setHeader('content-type', 'application/json'); res.end('{}'); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    process.env.FACTORY_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.FACTORY_CLI_ACCESS_TOKEN = 'assertion';
    writeFileSync(modPath, 'export async function run(argv, io, ctx) { await ctx.request("GET", "/api/v1/ping"); io.stdout.write(JSON.stringify({ argv }) + "\\n"); return 7; }\n');
    try {
      out.length = 0; err.length = 0;
      assert.equal(await main(['--verbose', 'thing', 'go', '--now', '--as', 'user:pat'], { store, streams }), 7);
      assert.deepEqual(JSON.parse(out.join('')), { argv: ['go', '--now'] });
      assert.deepEqual(seen, [{ url: '/api/v1/ping', act: 'user:pat' }], 'the module acts with the full session, --as included');
      assert.deepEqual(err, [`module thing: ${modPath}\n`]);
      out.length = 0; err.length = 0;
      assert.equal(await main(['thing', 'go'], { store, streams }), 7);
      assert.deepEqual(err, [], 'quiet without --verbose');
    } finally { delete process.env.FACTORY_CLI_ACCESS_TOKEN; await new Promise((r) => { server.closeAllConnections(); server.close(r); }); }
    assert.equal(await main(['config', 'set', 'module', 'thing='], { store, streams }), 0);
    assert.deepEqual((await loadConfig(join(dir, 'factory-cli', 'config.json'))).modules, undefined);
    await assert.rejects(main(['thing', 'go'], { store, streams }), /unknown command "thing"/);
    process.env.FACTORY_COMMAND_MODULES = 'status=/opt/x.mjs';
    await assert.rejects(main(['whatever'], { store, streams }), /built-in/);
  } finally {
    for (const [k, v] of [['XDG_CONFIG_HOME', prev.x], ['FACTORY_COMMAND_MODULES', prev.m], ['FACTORY_URL', prev.f]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});
