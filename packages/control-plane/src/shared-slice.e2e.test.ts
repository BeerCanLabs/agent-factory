// TSK-680 (GAP-520): the optional additions other services build on. A client that sends none of them sees no change.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileLedger, LedgerRangeError, StateFileDamagedError, type LedgerStore } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { deliverToMailbox, FileRunStore, finishRun, noopRuntime, startStages } from '@beercanlabs/factory-property-manager';
import { SpendTracker, costUsd } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import type { AgentRecord } from '@beercanlabs/factory-registrar';
import { createFactoryServer, parseModelPriceInput, type FactoryState } from './app.js';
import { ModelStore } from './models.js';

const ADMIN = 'admin-shared-slice';
const EGRESS = 'egress-shared-slice';
const INGEST = 'ingest-shared-slice';
const runTokens = new RunTokens('shared-slice-run-token-key-0123456789');
const dir = mkdtempSync(join(tmpdir(), 'shared-slice-'));

type Factory = { state: FactoryState; port: number; close(): Promise<void> };

/** A control plane over the same files, as it is after a restart. */
async function boot(): Promise<Factory> {
  const ledger: LedgerStore = new FileLedger(join(dir, 'ledger.jsonl'));
  const agent = (id: string): AgentRecord => ({
    id, name: id, role: 'r', state: 'SLEEPING', provider: 'local', artifact: '', requires: [], ungated: [], gated: [],
    triggers: [{ type: 'http', path: '/run' }], memoryPrefix: id, dir: join(dir, id),
  }) as AgentRecord;
  const state = {
    agents: new Map([['ada', agent('ada')], ['bea', agent('bea')]]),
    ledger,
    auth: bearerAuth([
      { name: 'admin', token: ADMIN, roles: ['admin'] },
      { name: 'gatekeeper-egress', token: EGRESS, roles: ['gatekeeper-egress'] },
      { name: 'ingest', token: INGEST, roles: ['ingest'] },
    ]),
    version: 'test',
    providers: [envProvider({})],
    runtime: noopRuntime(),
    runs: new FileRunStore(join(dir, 'runs')),
    runTokens,
    callbacks: { allowedProtocols: ['http:'], allowedHostnames: [], allowPrivateIps: true },
    policies: new PolicyStore(),
    spend: SpendTracker.fromLedger(ledger.query(), () => true),
    approvals: new ApprovalStore(),
    idleMs: 0,
    idleTimers: new Map(),
    secretValues: new Set<string>(),
    modelStore: new ModelStore(join(dir, 'models.json')),
  } as unknown as FactoryState;
  const server: http.Server = createFactoryServer(state);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return { state, port, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

let f: Factory;
const call = async (method: string, path: string, token: string, body?: unknown, headers: Record<string, string> = {}) => {
  const r = await fetch(`http://127.0.0.1:${f.port}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
};
const startRun = async (agentId = 'ada') => {
  const runId = (await call('POST', `/api/v1/agents/${agentId}/runs`, ADMIN)).body.runId as string;
  return { runId, token: await runTokens.mint({ runId, agentId }) };
};
const rowsWith = (eventId: string) => f.state.ledger.query().filter((e) => e.eventId === eventId);

describe('shared slice (TSK-680)', { concurrency: false }, () => {
  before(async () => { f = await boot(); });
  after(async () => { await f.close(); });

  describe('H1: ledger event ids', () => {
    it('counts the same row once, with a restart between the two sends', async () => {
      const { runId } = await startRun();
      const row = { agentId: 'ada', runId, actor: 'run:ada', type: 'llm', model: 'm', costUsd: 0.5, eventId: 'ev-1', occurredAt: '2026-12-27T01:02:03.000Z' };
      const first = await call('POST', '/api/v1/ledger', EGRESS, row);
      assert.deepEqual([first.status, first.body], [201, { ok: true, eventId: 'ev-1' }], 'the id comes back, so the writer knows a resend is safe');
      assert.deepEqual((await call('POST', '/api/v1/ledger', EGRESS, row)).body, { ok: true, eventId: 'ev-1', duplicate: true });
      await f.close();
      f = await boot();
      const again = await call('POST', '/api/v1/ledger', EGRESS, row);
      assert.deepEqual([again.status, again.body], [200, { ok: true, eventId: 'ev-1', duplicate: true }]);
      assert.equal(rowsWith('ev-1').length, 1);
      assert.equal(rowsWith('ev-1')[0].occurredAt, row.occurredAt);
      assert.notEqual(rowsWith('ev-1')[0].timestamp, row.occurredAt, 'the row keeps the time it arrived');
      assert.equal(f.state.spend.get('ada', runId).run, 0.5);
      assert.equal(f.state.ledger.verify().ok, true);
    });

    it('two sends at once count once', async () => {
      const { runId } = await startRun('bea');
      const row = { agentId: 'bea', runId, type: 'llm', costUsd: 0.25, eventId: 'ev-race' };
      const out = await Promise.all([1, 2, 3, 4].map(() => call('POST', '/api/v1/ledger', EGRESS, row)));
      assert.deepEqual(out.map((o) => o.status).sort(), [200, 200, 200, 201]);
      assert.equal(f.state.spend.get('bea', runId).run, 0.25);
    });

    it('an id belongs to its writer, and one id never hides a different row', async () => {
      const { runId } = await startRun();
      assert.equal((await call('POST', '/api/v1/ledger', INGEST, { agentId: 'ada', type: 'action', action: 'X', eventId: 'ev-2' })).status, 201);
      const row = { agentId: 'ada', runId, actor: 'run:ada', type: 'llm', costUsd: 0.1, eventId: 'ev-2' };
      assert.equal((await call('POST', '/api/v1/ledger', EGRESS, row)).status, 201, 'another writer may use the same id');
      const other = await call('POST', '/api/v1/ledger', EGRESS, { ...row, costUsd: 9 });
      assert.deepEqual([other.status, other.body.error], [409, 'event_id_conflict']);
    });

    it('refuses a malformed id, and drops a time it cannot read', async () => {
      assert.equal((await call('POST', '/api/v1/ledger', INGEST, { agentId: 'ada', type: 'action', eventId: 'has spaces' })).status, 400);
      assert.equal((await call('POST', '/api/v1/ledger', INGEST, { agentId: 'ada', type: 'action', eventId: 'ev-3', occurredAt: 'yesterday' })).status, 201);
      assert.equal('occurredAt' in rowsWith('ev-3')[0], false);
    });

    it('a row without an id is appended every time, as before', async () => {
      const before = f.state.ledger.head().seq;
      for (let i = 0; i < 2; i++) {
        const plain = await call('POST', '/api/v1/ledger', INGEST, { agentId: 'ada', type: 'action', action: 'Y' });
        assert.deepEqual([plain.status, plain.body], [201, { ok: true }]);
      }
      assert.equal(f.state.ledger.head().seq, before + 2);
    });
  });

  describe('the ledger over a long history', () => {
    it('pages through the ledger, and a range too large to hold is a 400 that says so', async () => {
      const all = (await call('GET', '/api/v1/ledger', ADMIN)).body as Array<{ seq: number }>;
      const page = (await call('GET', '/api/v1/ledger?limit=2&offset=1', ADMIN)).body as Array<{ seq: number }>;
      assert.deepEqual(page.map((r) => r.seq), all.slice(1, 3).map((r) => r.seq));
      const real = f.state.ledger.query;
      f.state.ledger.query = () => { throw new LedgerRangeError(); };
      const refused = await call('GET', '/api/v1/ledger?from=2020-01-01', ADMIN);
      f.state.ledger.query = real;
      assert.deepEqual([refused.status, refused.body.error], [400, 'ledger_range_too_large']);
    });

    it('R2: a change to a damaged state file is a 503, without its path', async () => {
      const real = f.state.policies.set;
      f.state.policies.set = () => { throw new StateFileDamagedError('/data/secret-place.json', 'x'); };
      const r = await call('PUT', '/api/v1/agents/ada/policy', ADMIN, { routes: ['models'] });
      f.state.policies.set = real;
      assert.deepEqual([r.status, r.body.error, JSON.stringify(r.body).includes('secret-place')], [503, 'state_file_damaged', false]);
    });
  });

  describe('H2: cache prices', () => {
    it('keeps a saved cache price across a reload and gives it to the gatekeeper-egress', async () => {
      f.state.modelStore!.admit({ name: 'm1', provider: 'openai', id: 'm1', price: { inputPerMTok: 3, outputPerMTok: 15 } });
      const put = await call('PUT', '/api/v1/models/m1/pricing', ADMIN, { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75 });
      assert.equal(put.status, 200);
      const price = { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75 };
      await f.close();
      f = await boot();
      assert.deepEqual(f.state.modelStore!.getOffered('m1')!.price, price);
      const served = (await call('GET', '/api/v1/models/internal/catalog', EGRESS)).body;
      assert.deepEqual((served.catalog ?? served.models).m1.price, price);
      assert.equal(costUsd({ input: 0, output: 0, cacheRead: 1_000_000, cacheWrite: 1_000_000 }, price), 4.05);
    });

    it('a client that sends only input and output keeps the cache prices; null removes one; a free model has none', async () => {
      const put = (body: unknown) => call('PUT', '/api/v1/models/m1/pricing', ADMIN, body);
      await put({ inputPerMTok: 4, outputPerMTok: 16 });
      assert.deepEqual(f.state.modelStore!.getOffered('m1')!.price, { inputPerMTok: 4, outputPerMTok: 16, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75 });
      await put({ inputPerMTok: 4, outputPerMTok: 16, cacheReadPerMTok: null });
      assert.deepEqual(f.state.modelStore!.getOffered('m1')!.price, { inputPerMTok: 4, outputPerMTok: 16, cacheWritePerMTok: 3.75 });
      await put({ inputPerMTok: 0, outputPerMTok: 0 });
      assert.deepEqual(f.state.modelStore!.getOffered('m1')!.price, { inputPerMTok: 0, outputPerMTok: 0 });
    });

    it('refuses a cache price that is not a number of at least 0, and changes nothing for old input', () => {
      for (const bad of [-1, 'x', NaN, {}]) assert.equal(parseModelPriceInput({ inputPerMTok: 1, outputPerMTok: 1, cacheReadPerMTok: bad }).ok, false);
      assert.deepEqual(parseModelPriceInput({ inputPer1M: '1', outputPer1M: 2 }), { ok: true, price: { inputPerMTok: 1, outputPerMTok: 2 } });
    });
  });

  describe('H4: run context', () => {
    const context = async (runId: string) => (await call('GET', `/api/v1/gatekeeper-egress/runs/${runId}`, EGRESS)).body;
    it('names the granted actions and a number that rises when a credential changes, also after a restart', async () => {
      const { runId } = await startRun();
      const a = await context(runId);
      assert.deepEqual(a.grantedActions, []);
      assert.equal(typeof a.credentialGeneration, 'number');
      f.state.ledger.append({ agentId: 'ada', type: 'action', action: 'RUN_NOTE', actor: 'test' });
      assert.equal((await context(runId)).credentialGeneration, a.credentialGeneration, 'an unrelated row changes nothing');
      f.state.ledger.append({ agentId: 'ada', type: 'action', action: 'CREDENTIAL_ROTATED', actor: 'test', credential: 'ADA_KEY' });
      const b = await context(runId);
      assert.ok(b.credentialGeneration > a.credentialGeneration);
      await f.close();
      f = await boot();
      assert.equal((await context(runId)).credentialGeneration, b.credentialGeneration);
    });

    it('names the secrets the agent declares as gated, so the egress uses none of them without an approval (S1, GAP-479)', async () => {
      const { runId } = await startRun();
      assert.deepEqual((await context(runId)).gatedSecrets, []);
      f.state.agents.get('ada')!.gated = ['PAYROLL_KEY'];
      assert.deepEqual((await context(runId)).gatedSecrets, ['PAYROLL_KEY']);
    });
  });

  describe('H11: safe retries', () => {
    const key = { 'idempotency-key': 'k-1' };
    it('a result sent again with its key is acknowledged once the run has ended, also after a restart', async () => {
      const { runId, token } = await startRun();
      const first = await call('POST', `/api/v1/runs/${runId}/result`, token, { status: 'succeeded', output: { n: 1 } }, key);
      assert.equal(first.status, 200);
      const rows = f.state.ledger.query().filter((e) => e.runId === runId).length;
      await f.close();
      f = await boot();
      const again = await call('POST', `/api/v1/runs/${runId}/result`, token, { status: 'failed', output: { n: 2 } }, key);
      assert.equal(again.status, 200);
      assert.deepEqual([again.body.state, again.body.result], ['DONE', { n: 1 }], 'the first result stands');
      assert.equal(f.state.ledger.query().filter((e) => e.runId === runId).length, rows);
      assert.equal(JSON.stringify(again.body).includes('k-1'), false);
      assert.equal(JSON.stringify((await call('GET', `/api/v1/runs/${runId}`, ADMIN)).body).includes('k-1'), false);
    });

    it('without the key, or with another one, an ended run is refused as before', async () => {
      const { runId, token } = await startRun('bea');
      const post = (h?: Record<string, string>) => call('POST', `/api/v1/runs/${runId}/result`, token, { status: 'succeeded' }, h);
      assert.equal((await post(key)).status, 200);
      assert.equal((await post()).status, 401);
      assert.equal((await post({ 'idempotency-key': 'k-2' })).status, 401);
      assert.equal((await call('POST', `/api/v1/runs/${runId}/heartbeat`, token, {}, key)).status, 401, 'the key opens no other route');
    });

    it('a reply sent again with its key is delivered once', async () => {
      const { runId, token } = await startRun();
      f.state.consoleTurns = new Map([['t-1', { agentId: 'ada', actor: 'user:x', at: Date.now() }]]) as FactoryState['consoleTurns'];
      f.state.consoleReplies = [];
      const reply = (h?: Record<string, string>) => call('POST', `/api/v1/runs/${runId}/reply`, token, { turnId: 't-1', content: 'hello' }, h);
      const a = await reply(key);
      const b = await reply(key);
      assert.deepEqual([a.status, b.status, b.body], [200, 200, a.body]);
      assert.equal(f.state.consoleReplies.length, 1);
      await reply();
      assert.equal(f.state.consoleReplies.length, 2, 'without a key each reply is its own');
    });

    it('refuses a malformed key', async () => {
      const { runId, token } = await startRun('bea');
      assert.equal((await call('POST', `/api/v1/runs/${runId}/result`, token, { status: 'succeeded' }, { 'idempotency-key': 'no spaces' })).status, 400);
    });
  });

  describe('TSK-691: what the agent runtime needs from the control plane', () => {
    it('AM7: a message is confirmed when the run asks for the next one, and an unconfirmed one goes to the next run', async () => {
      const { state } = f;
      const run = state.runs.create({ agentId: 'bea', state: 'WORKING', actor: 'test', trigger: 'conversation' });
      const token = await runTokens.mint({ runId: run.runId, agentId: 'bea' });
      const poll = async () => (await call('GET', `/api/v1/runs/${run.runId}/mailbox?timeout=0`, token)).body.message?.payload ?? null;
      deliverToMailbox(state, 'bea', { text: 'one' });
      deliverToMailbox(state, 'bea', { text: 'two' });
      assert.deepEqual(await poll(), { text: 'one' });
      assert.deepEqual(state.mailboxes!.get('bea')!.handed?.map((m) => m.payload), [{ text: 'one' }], 'given, not yet confirmed');
      assert.deepEqual(await poll(), { text: 'two' });
      await finishRun(state, run.runId, 'FAILED', { actor: 'test' });
      assert.deepEqual(state.mailboxes!.get('bea')!.messages.map((m) => m.payload), [{ text: 'two' }]);
      state.mailboxes!.delete('bea');
    });

    it('RT4 and AM6: a heartbeat brings the container\'s start stages, and a memory conflict writes one row', async () => {
      const { state } = f;
      const run = state.runs.create({ agentId: 'bea', state: 'WORKING', actor: 'test', trigger: 'manual' });
      const token = await runTokens.mint({ runId: run.runId, agentId: 'bea' });
      const beat = (body: unknown) => call('POST', `/api/v1/runs/${run.runId}/heartbeat`, token, body);
      const at = '2026-12-27T01:02:03.000Z';
      assert.equal((await beat({ rssMb: 10, stages: { containerStarted: at, nonsense: at } })).status, 200);
      assert.equal(startStages(state, state.runs.get(run.runId)!).containerStarted, at);
      for (const mindConflict of [true, true, 'yes', undefined]) assert.equal((await beat({ mindConflict })).status, 200);
      const rows = state.ledger.query({ agent: 'bea' }).filter((e) => e.action === 'MEMORY_SAVE_CONFLICT');
      assert.deepEqual(rows.map((e) => e.runId), [run.runId]);
      await finishRun(state, run.runId, 'DONE', { actor: 'test' });
    });

    it('RT6: a message whose run could not start says so, without the platform\'s own error text', async () => {
      const { state } = f;
      // An agent of its own: with a run already going, the message would be queued behind it.
      state.agents.set('cleo', { ...state.agents.get('bea')!, id: 'cleo', state: 'SLEEPING' });
      const start = state.runtime.start;
      state.runtime.start = async () => { throw new Error('subnet-0123 has no address'); };
      try {
        const out = await call('POST', '/api/v1/agents/cleo/conversation', ADMIN, { text: 'hello' });
        assert.equal(out.status, 202);
        assert.deepEqual([out.body.state, out.body.error], ['FAILED', 'start failed']);
        assert.equal(JSON.stringify(out.body).includes('subnet'), false);
      } finally {
        state.runtime.start = start;
      }
    });
  });
});
