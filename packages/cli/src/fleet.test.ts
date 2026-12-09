import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_POLL_MS, FLEET_MODULE, fleetContext, isFleetCommand, loadFleetModule, pollMs, runFleetCommand, type FleetContext } from './fleet.js';
import { isInfraCommand } from './main.js';

const clock = () => {
  let t = 0;
  const slept: number[] = [];
  return { now: () => t, sleep: async (ms: number) => { slept.push(ms); t += ms; }, slept };
};

test('fleet routes to the fleet command, not the infrastructure installer', () => {
  assert.equal(isFleetCommand(['fleet', 'install']), true);
  assert.equal(isFleetCommand(['fleet']), true);
  for (const a of [[], ['install'], ['status'], ['flee']]) assert.equal(isFleetCommand(a), false, a.join(' '));
  assert.equal(isInfraCommand(['fleet', 'install']), false);
  assert.equal(isInfraCommand(['fleet', 'status', '--deployment', 'x']), false);
});

test('waitRun reads GET /api/v1/runs/:id until the run ends, pausing between reads', async () => {
  const c = clock();
  const states = ['QUEUED', 'WORKING', 'DONE'];
  const paths: string[] = [];
  const ctx = fleetContext({ instance: 'https://f.test', version: '1.2.3', intervalMs: 500, ...c,
    request: async (method, path) => { paths.push(`${method} ${path}`); return { status: 200, body: { runId: 'r1', state: states.shift(), result: { ok: true } } }; } });
  const run = await ctx.waitRun('r1', { timeoutSeconds: 60 });
  assert.equal(run.state, 'DONE');
  assert.deepEqual(run.result, { ok: true });
  assert.deepEqual(paths, ['GET /api/v1/runs/r1', 'GET /api/v1/runs/r1', 'GET /api/v1/runs/r1']);
  assert.deepEqual(c.slept, [500, 500]);
});

test('waitRun returns the last read at the timeout, and refuses a bad id or a refused read', async () => {
  const c = clock();
  const ctx = fleetContext({ instance: 'https://f.test', version: '1', intervalMs: 1000, ...c, request: async () => ({ status: 200, body: { state: 'WORKING' } }) });
  assert.equal((await ctx.waitRun('r2', { timeoutSeconds: 3 })).state, 'WORKING');
  assert.equal(c.slept.length, 3);
  await assert.rejects(ctx.waitRun('../x'), /not a run id/);
  const refused = fleetContext({ instance: 'https://f.test', version: '1', request: async () => ({ status: 404, body: { error: 'not_found' } }) });
  await assert.rejects(refused.waitRun('r3', { timeoutSeconds: 1 }), /HTTP 404/);
});

test('until reads again while the value is pending, up to the timeout', async () => {
  const c = clock();
  const ctx = fleetContext({ instance: 'https://f.test', version: '1', intervalMs: 2000, ...c, request: async () => ({ status: 200, body: {} }) });
  const values = [{ pending: true }, { pending: true }, { pending: false, verdict: 'clean' }];
  assert.deepEqual(await ctx.until(async () => values.shift(), { timeoutSeconds: 60 }), { pending: false, verdict: 'clean' });
  assert.deepEqual(c.slept, [2000, 2000]);
  let reads = 0;
  assert.deepEqual(await ctx.until(async () => { reads += 1; return { pending: true }; }, { timeoutSeconds: 4 }), { pending: true });
  assert.equal(reads, 3);
});

test('the poll interval defaults and is checked', () => {
  assert.equal(pollMs({}), DEFAULT_POLL_MS);
  assert.equal(pollMs({ FACTORY_FLEET_POLL_MS: ' 250 ' }), 250);
  for (const v of ['50', '1e3', '-5', 'abc', '700000']) assert.throws(() => pollMs({ FACTORY_FLEET_POLL_MS: v }), /FACTORY_FLEET_POLL_MS/, v);
});

test('the module is agentic-sdlc/fleet, or the absolute file FACTORY_FLEET_MODULE names; missing says how to install it', async () => {
  const asked: string[] = [];
  const mod = { run: async () => 0 };
  await loadFleetModule({}, async (s) => { asked.push(s); return mod; });
  await loadFleetModule({ FACTORY_FLEET_MODULE: '/opt/agentic-sdlc/scripts/fleet-command.mjs' }, async (s) => { asked.push(s); return mod; });
  assert.deepEqual(asked, [FLEET_MODULE, 'file:///opt/agentic-sdlc/scripts/fleet-command.mjs']);
  await assert.rejects(loadFleetModule({ FACTORY_FLEET_MODULE: 'rel/fleet.mjs' }, async () => mod), /absolute path/);
  await assert.rejects(loadFleetModule({}, async () => { throw Object.assign(new Error('nope'), { code: 'ERR_MODULE_NOT_FOUND' }); }), /fleet command is not installed/);
  await assert.rejects(loadFleetModule({}, async () => ({})), /no run\(argv, io, ctx\)/);
  await assert.rejects(loadFleetModule({}, async () => { throw new Error('syntax'); }), /syntax/);
});

test('runFleetCommand hands the module argv after `fleet`, the io, and the contract context with the person\'s client', async () => {
  let seen: { argv: string[]; ctx: FleetContext } | undefined;
  const calls: string[] = [];
  const io = { stdout: { write: () => true }, stderr: { write: () => true } };
  const code = await runFleetCommand(['status', '--json'], {
    instance: 'https://f.test', version: '9.9.9', io, env: {},
    request: async (m, p) => { calls.push(`${m} ${p}`); return { status: 200, body: { actor: 'user:x', roles: [] } }; },
    load: async () => ({ run: async (argv: string[], gotIo: unknown, ctx: FleetContext) => { assert.equal(gotIo, io); seen = { argv, ctx }; await ctx.request('GET', '/api/v1/whoami'); return 3; } }),
  });
  assert.equal(code, 3);
  assert.deepEqual(seen?.argv, ['status', '--json']);
  assert.equal(seen?.ctx.instance, 'https://f.test');
  assert.equal(seen?.ctx.version, '9.9.9');
  assert.equal(typeof seen?.ctx.evaluatePolicyEnvBudget, 'function');
  assert.equal(seen?.ctx.evaluatePolicyEnvBudget([['SDLC_X', 'y']]).overBudget, false);
  assert.equal(typeof seen?.ctx.waitRun, 'function');
  assert.equal(typeof seen?.ctx.until, 'function');
  assert.deepEqual(calls, ['GET /api/v1/whoami']);
  assert.equal(Object.keys(seen!.ctx).some((k) => /token|credential|secret|key/i.test(k)), false, 'no credential in the context');
});
