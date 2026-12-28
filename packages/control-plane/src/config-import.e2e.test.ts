// KPF F2 (#603; DESIGN_AUTHORITY.md §6.14 SK3, §6.18 CF1, §6.17 CL6): POST /api/v1/config/import restores agent settings
// from a factory export, dry run first. Real control plane over HTTP and MCP.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { FileConfigBackend, VersionedConfigStore } from '@beercanlabs/factory-registrar';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { createFactoryServer, type FactoryState } from './app.js';

const ADMIN = 'admin-import';
const OWNER = 'owner-import';
const VIEWER = 'viewer-import';
const SHA = '6'.repeat(40);

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

describe('restore agent configurations from a factory export (KPF F2, #603)', { concurrency: false }, () => {
  let cp: http.Server;
  let dir: string;
  let state: FactoryState;
  let ledger: MemoryLedger;
  let port = 0;
  const call = async (method: string, path: string, body?: unknown, token = ADMIN): Promise<{ status: number; body: Json }> => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const cartridge = (id: string) => ({ id, name: id, memory: { archetype: 'personal-assistant' } });
  const exportNow = async (): Promise<Json> => (await call('GET', '/api/v1/config/export')).body;
  const versionsOf = (id: string) => state.configs!.history(id).length;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cp-config-import-'));
    ledger = new MemoryLedger();
    state = {
      agents: new Map(),
      registryDir: join(dir, 'registry'),
      ledger,
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'owner-svc', token: OWNER, roles: [] },
        { name: 'viewer', token: VIEWER, roles: ['viewer'] },
      ]),
      version: '0.1.0',
      providers: [envProvider({})],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('config-import-run-token-key-0123456789'),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      approvals: new ApprovalStore(),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      resolveCommit: async () => SHA,
      secretValues: new Set(),
      idleMs: 0,
      defaultModel: 'test-model',
      idleTimers: new Map(),
    } as unknown as FactoryState;
    state.configs = await VersionedConfigStore.open(new FileConfigBackend(join(dir, 'config')));
    cp = createFactoryServer(state);
    await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
    port = (cp.address() as { port: number }).port;
    for (const id of ['ada', 'bea', 'cy']) {
      const reg = await call('POST', '/api/v1/registry/agents', { repo: `https://github.com/beercanlabs/SM-${id}`, commit: SHA, cartridge: cartridge(id) });
      assert.equal(reg.status, 201, JSON.stringify(reg.body));
    }
    assert.equal((await call('PUT', '/api/v1/agents/ada/settings', { soul: 'You are Ada, careful.', timezone: 'America/Phoenix' })).status, 200);
    assert.equal((await call('PUT', '/api/v1/agents/bea/settings', { soul: 'You are Bea.' })).status, 200);
  });

  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('round trip: an export taken just now imports as unchanged for every agent, and nothing is written', async () => {
    const exp = await exportNow();
    const before = state.configs!.agentIds().map(versionsOf);
    const out = await call('POST', '/api/v1/config/import', exp);
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(out.body.dryRun, true);
    assert.deepEqual(out.body.agents.map((a: Json) => a.status), ['unchanged', 'unchanged', 'unchanged']);
    assert.deepEqual(state.configs!.agentIds().map(versionsOf), before);
  });

  it('dry run reports would-update with the changed parts, and missing-agent, and writes nothing', async () => {
    const exp = await exportNow();
    // Disaster: Ada's settings are changed and Bea's removed after the export was taken.
    assert.equal((await call('PUT', '/api/v1/agents/ada/settings', { soul: 'Wrong soul' })).status, 200);
    assert.equal((await call('PUT', '/api/v1/agents/bea/settings', { soul: null })).status, 200);
    exp.agents.push({ agentId: 'ghost', current: 1, versions: [{ agentId: 'ghost', version: 1, agent: { soul: 'x' } }] });
    const before = state.configs!.agentIds().map(versionsOf);
    const out = await call('POST', '/api/v1/config/import?dryRun=true', exp);
    assert.equal(out.status, 200, JSON.stringify(out.body));
    const by = Object.fromEntries(out.body.agents.map((a: Json) => [a.agentId, a]));
    assert.deepEqual(by.ada, { agentId: 'ada', status: 'would-update', changed: ['soul'] });
    assert.deepEqual(by.bea, { agentId: 'bea', status: 'would-update', changed: ['soul'] });
    assert.equal(by.cy.status, 'unchanged');
    assert.equal(by.ghost.status, 'missing-agent');
    assert.equal(out.body.counts.wouldUpdate, 2);
    assert.deepEqual(state.configs!.agentIds().map(versionsOf), before, 'a dry run writes nothing');
    assert.equal(state.configs!.current('ada')!.agent!.soul, 'Wrong soul');
    assert.ok(!ledger.query().some((e) => e.action === 'CONFIG_IMPORTED'), 'a dry run is not ledgered as an import');
  });

  it('apply writes a new version per would-update agent (history kept), skips missing agents, and ledgers counts without the soul', async () => {
    const exp = await exportNow().then(async (now) => {
      // Build the "before the disaster" export from history: Ada v2 (original soul), Bea's earlier version with a soul.
      const hist = (id: string) => state.configs!.history(id);
      const adaOriginal = hist('ada').find((v) => v.agent?.soul === 'You are Ada, careful.')!;
      const beaOriginal = hist('bea').find((v) => v.agent?.soul === 'You are Bea.')!;
      now.agents = now.agents.map((a: Json) => {
        if (a.agentId === 'ada') return { ...a, current: adaOriginal.version, versions: hist('ada') };
        if (a.agentId === 'bea') return { ...a, current: beaOriginal.version, versions: hist('bea') };
        return a;
      });
      now.agents.push({ agentId: 'ghost', current: 1, versions: [{ agentId: 'ghost', version: 1, agent: { soul: 'x' } }] });
      return now;
    });
    const adaVersions = versionsOf('ada');
    const beaVersions = versionsOf('bea');
    const out = await call('POST', '/api/v1/config/import?dryRun=false', exp);
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(out.body.dryRun, false);
    const by = Object.fromEntries(out.body.agents.map((a: Json) => [a.agentId, a]));
    assert.equal(by.ada.status, 'updated');
    assert.equal(by.ada.version, adaVersions + 1);
    assert.equal(by.bea.status, 'updated');
    assert.equal(by.ghost.status, 'missing-agent');
    assert.equal(by.cy.status, 'unchanged');
    assert.equal(versionsOf('ada'), adaVersions + 1, 'a new version; the older ones are kept');
    assert.equal(versionsOf('bea'), beaVersions + 1);
    assert.equal(state.configs!.current('ada')!.agent!.soul, 'You are Ada, careful.');
    assert.equal(state.configs!.current('ada')!.agent!.timezone, 'America/Phoenix');
    assert.equal(state.configs!.current('bea')!.agent!.soul, 'You are Bea.');
    assert.equal(state.configs!.version('ada', adaVersions)!.agent!.soul, 'Wrong soul', 'the version before the import is untouched');
    assert.equal(state.agents.has('ghost'), false, 'an import never creates an agent');
    const rows = ledger.query().filter((e) => e.action === 'CONFIG_IMPORTED');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actor, 'token:admin');
    assert.match(rows[0].requestId ?? '', /updated=2,unchanged=1,missing=1,rejected=0/);
    assert.ok(!JSON.stringify(rows).includes('Ada'), 'the soul is never ledgered');
    // And importing the same export again changes nothing.
    const again = await call('POST', '/api/v1/config/import?dryRun=false', exp);
    assert.equal(again.body.counts.updated, 0);
    assert.equal(versionsOf('ada'), adaVersions + 1);
  });

  it('apply does not touch skills, policy or owners', async () => {
    const exp = await exportNow();
    assert.equal((await call('PUT', '/api/v1/agents/cy/owners', { owners: ['token:owner-svc'] })).status, 200);
    assert.equal((await call('PUT', '/api/v1/agents/cy/settings', { soul: 'Cy v2' })).status, 200);
    const beforeOwners = state.configs!.current('cy')!.owners;
    const out = await call('POST', '/api/v1/config/import?dryRun=false', exp);
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(out.body.agents.find((a: Json) => a.agentId === 'cy').status, 'updated');
    assert.deepEqual(beforeOwners, ['token:owner-svc']);
    assert.deepEqual(state.configs!.current('cy')!.owners, beforeOwners, 'owners are the factory’s own grants, not an export field');
  });

  it('refuses a malformed export or a secret-shaped value with 400 and writes nothing', async () => {
    const before = state.configs!.agentIds().map(versionsOf);
    const good = await exportNow();
    const bad: Array<[string, Json]> = [
      ['not an export', { hello: 'world' }],
      ['no agents list', { exportedAt: good.exportedAt, store: 'x' }],
      ['bad agent id', { ...good, agents: [{ agentId: '../x', current: 1, versions: [{ version: 1 }] }] }],
      ['current version absent', { ...good, agents: [{ agentId: 'ada', current: 99, versions: [{ agentId: 'ada', version: 1 }] }] }],
      ['invalid settings', { ...good, agents: [{ agentId: 'ada', current: 1, versions: [{ agentId: 'ada', version: 1, agent: { soul: 7 } }] }] }],
      ['secret value in the soul', { ...good, agents: [{ agentId: 'ada', current: 1, versions: [{ agentId: 'ada', version: 1, agent: { soul: `key sk-${'a'.repeat(30)}` } }] }] }],
      ['secret-named field', { ...good, agents: [{ agentId: 'ada', current: 1, versions: [{ agentId: 'ada', version: 1, agent: { soul: 'ok', roles: [], apiKey: 'hunter2' } }] }] }],
    ];
    for (const [name, body] of bad) {
      const out = await call('POST', '/api/v1/config/import?dryRun=false', body);
      assert.equal(out.status, 400, `${name}: ${JSON.stringify(out.body)}`);
      assert.ok(!JSON.stringify(out.body).includes('hunter2') && !JSON.stringify(out.body).includes('sk-aaaa'), `${name}: the value is never echoed`);
    }
    assert.equal((await call('POST', '/api/v1/config/import?dryRun=maybe', good)).status, 400);
    assert.deepEqual(state.configs!.agentIds().map(versionsOf), before);
  });

  it('rejects a role that names a skill the agent does not have, for that agent only', async () => {
    const good = await exportNow();
    good.agents = good.agents.map((a: Json) =>
      a.agentId === 'ada'
        ? { ...a, versions: a.versions.map((v: Json) => (v.version === a.current ? { ...v, agent: { soul: 'new', roles: [{ name: 'Family', skills: { 'no-such-skill': { allow: ['*'] } } }] } } : v)) }
        : a,
    );
    const out = await call('POST', '/api/v1/config/import', good);
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(out.body.agents.find((a: Json) => a.agentId === 'ada').status, 'rejected');
    assert.match(out.body.agents.find((a: Json) => a.agentId === 'ada').reason, /unknown_skill/);
  });

  it('only an admin may import: a viewer, an owner and an unauthenticated caller get 403/401', async () => {
    const exp = await exportNow();
    assert.equal((await call('POST', '/api/v1/config/import', exp, VIEWER)).status, 403);
    assert.equal((await call('POST', '/api/v1/config/import', exp, OWNER)).status, 403);
    const anon = await fetch(`http://127.0.0.1:${port}/api/v1/config/import`, { method: 'POST', body: JSON.stringify(exp) });
    assert.equal(anon.status, 401);
  });

  it('MCP import_factory_config is a destructive confirm tool and behaves like REST', async () => {
    const mcp = async (body: unknown) => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp/x/all`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` }, body: JSON.stringify(body) });
      return (await res.json()) as Json;
    };
    const list = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tool = list.result.tools.find((t: Json) => t.name === 'import_factory_config');
    assert.ok(tool, 'the tool is listed');
    assert.equal(tool.annotations.destructiveHint, true);
    assert.equal(tool.annotations.readOnlyHint, false);
    const exp = await exportNow();
    const call1 = await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'import_factory_config', arguments: exp } });
    assert.ok(!call1.result.isError, JSON.stringify(call1));
    assert.equal(call1.result.structuredContent.dryRun, true);
    assert.equal(call1.result.structuredContent.counts.wouldUpdate, 0);
    const openapi = (await call('GET', '/api/v1/openapi.json')).body;
    assert.ok(openapi.paths['/api/v1/config/import'].post, 'the OpenAPI document lists it');
  });
});
