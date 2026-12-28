import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { createFactoryServer, type FactoryState } from './app.js';
import { MemoryRunStore, noopRuntime, RunTokens } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { fakeSkillChecker } from '@beercanlabs/factory-registrar';
import { SystemsStore } from './systems.js';
import { loadConnectorCatalog } from './connectors.js';
import { loadSkills, skillRegistry } from './skills.js';

const ADMIN = 'admin-connectors-token';
const VIEWER = 'viewer-connectors-token';
const EGRESS = 'egress-connectors-token';
const ROOT = fileURLToPath(new URL('../../../connectors', import.meta.url));

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('no port');
  return a.port;
}

async function call(port: number, path: string, method = 'GET', token?: string, body?: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

describe('optional connector packages', () => {
  let tmp: string;
  let server: http.Server;
  let port: number;
  let ledger: MemoryLedger;
  let state: FactoryState;

  before(async () => {
    process.env.FACTORY_CONNECTORS_ROOT = ROOT;
    tmp = mkdtempSync(join(tmpdir(), 'connectors-test-'));
    ledger = new MemoryLedger();
    const store = await SystemsStore.open(join(tmp, 'systems'), ledger);
    const policies = new PolicyStore();
    state = {
      agents: new Map([['owner-agent', { id: 'owner-agent', name: 'Owner Agent' }]]),
      registryDir: join(tmp, 'registry'),
      ledger,
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'viewer', token: VIEWER, roles: ['viewer'] },
        { name: 'gatekeeper-egress', token: EGRESS, roles: ['gatekeeper-egress'] },
      ]),
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('connectors-secret-token-key-123456789'),
      policies,
      spend: new SpendTracker(),
      approvals: new ApprovalStore(),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
      systems: store,
      skillChecker: fakeSkillChecker(),
    } as unknown as FactoryState;
    policies.set('owner-agent', { routes: [] });
    loadSkills(state, join(tmp, 'skills'));
    server = createFactoryServer(state);
    port = await listen(server);
  });

  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(tmp, { recursive: true, force: true });
  });

  it('a fresh systems store is empty, listing connectors does not add systems, and search stays off', async () => {
    const listed = await call(port, '/api/v1/systems', 'GET', VIEWER);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.systems, []);
    const catalog = await call(port, '/api/v1/connectors', 'GET', VIEWER);
    assert.equal(catalog.status, 200);
    const ids = (catalog.body.connectors as Array<{ id: string }>).map((c) => c.id).sort();
    assert.deepEqual(ids, ['buzz', 'discord', 'github-actions', 'gmail', 'hotmail', 'tavily-search']);
    assert.equal(ids.includes('slack'), false);
    const search = (catalog.body.connectors as Array<{ id: string; skill: { present: boolean } | null; systems: string[] }>).find((c) => c.id === 'tavily-search');
    assert.equal(search?.skill?.present, true);
    assert.deepEqual(search?.systems, ['tavily']);
    const gmail = (catalog.body.connectors as Array<{ id: string; skill: { present: boolean } | null; systems: string[] }>).find((c) => c.id === 'gmail');
    assert.equal(gmail?.skill?.present, true);
    assert.deepEqual([...(gmail?.systems ?? [])].sort(), ['google', 'google-calendar', 'google-gmail', 'google-oauth']);
    const again = await call(port, '/api/v1/systems', 'GET', VIEWER);
    assert.deepEqual(again.body.systems, []);
    const skills = await call(port, '/api/v1/skills', 'GET', VIEWER);
    assert.equal(skills.status, 200);
    assert.deepEqual(skills.body, []);
    const routes = await call(port, '/api/v1/gatekeeper-egress/routes', 'GET', EGRESS);
    assert.equal(routes.status, 200);
    assert.equal((routes.body.routes as Array<{ id: string }>).some((r) => r.id === 'tavily'), false);
    assert.equal((routes.body.platformCredentials as string[]).includes('TAVILY_API_KEY'), false);
    assert.equal((routes.body.routes as Array<{ id: string }>).some((r) => r.id === 'google-calendar'), false);
    const policy = await call(port, '/api/v1/agents/owner-agent/policy', 'GET', VIEWER);
    assert.equal(policy.status, 200);
    assert.equal((policy.body.routes as string[]).includes('tavily'), false);
    assert.equal((policy.body.routes as string[]).includes('google-calendar'), false);
    assert.equal((policy.body.routes as string[]).includes('google-gmail'), false);
  });

  it('adding gmail approves mail and calendar systems, registers the bundled skill, and grants no agent route', async () => {
    const before = await call(port, '/api/v1/agents/owner-agent/policy', 'GET', VIEWER);
    assert.equal((before.body.routes as string[]).includes('google-calendar'), false);
    assert.equal((before.body.routes as string[]).includes('google-gmail'), false);

    const added = await call(port, '/api/v1/connectors/gmail/add', 'POST', ADMIN, {});
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.deepEqual((added.body.added as string[]).sort(), ['google', 'google-calendar', 'google-gmail', 'google-oauth']);
    assert.equal(added.body.grantsAgentRoutes, false);
    assert.equal(added.body.storesCredentials, false);
    assert.equal(added.body.adoptsSkill, false);
    assert.equal(added.body.skill?.id, 'gmail');
    assert.equal(added.body.skill?.registered, true);
    assert.equal(added.body.skill?.alreadyRegistered, false);
    assert.equal(added.body.skill?.adopted, false);
    const systems = await call(port, '/api/v1/systems', 'GET', VIEWER);
    const listed = systems.body.systems as Array<{
      id: string;
      upstream?: string;
      activeDefinition?: { scopes?: string[]; connection?: string; upstream?: string } | null;
    }>;
    const ids = listed.map((s) => s.id);
    assert.ok(ids.includes('google-gmail'));
    assert.ok(ids.includes('google-calendar'));
    const calendar = listed.find((s) => s.id === 'google-calendar');
    assert.equal(calendar?.upstream, 'https://www.googleapis.com/calendar/v3');
    assert.equal(calendar?.activeDefinition?.connection, 'google');
    assert.equal(calendar?.activeDefinition?.upstream, 'https://www.googleapis.com/calendar/v3');
    assert.deepEqual(calendar?.activeDefinition?.scopes, ['https://www.googleapis.com/auth/calendar.readonly']);

    const skill = await call(port, '/api/v1/skills/gmail', 'GET', VIEWER);
    assert.equal(skill.status, 200, JSON.stringify(skill.body));
    assert.equal(skill.body.id, 'gmail');
    const adopters = await call(port, '/api/v1/skills/gmail/adopters', 'GET', VIEWER);
    assert.equal(adopters.status, 200);
    assert.deepEqual(adopters.body, []);

    const egress = await call(port, '/api/v1/gatekeeper-egress/routes', 'GET', EGRESS);
    assert.equal(egress.status, 200);
    const calendarRoute = (egress.body.routes as Array<{ id: string; upstream?: string; connection?: string }>).find((r) => r.id === 'google-calendar');
    assert.equal(calendarRoute?.upstream, 'https://www.googleapis.com/calendar/v3');
    assert.equal(calendarRoute?.connection, 'google');

    const ungranted = await call(port, '/api/v1/agents/owner-agent/policy', 'GET', VIEWER);
    assert.equal((ungranted.body.routes as string[]).includes('google-calendar'), false, 'adding the package does not grant calendar');
    assert.equal((ungranted.body.routes as string[]).includes('google-gmail'), false, 'adding the package does not grant mail');
    assert.equal(state.secretValues.size, 0);

    const granted = await call(port, '/api/v1/agents/owner-agent/policy', 'PUT', ADMIN, { routes: ['google-gmail', 'google-calendar'] });
    assert.equal(granted.status, 200, JSON.stringify(granted.body));
    assert.deepEqual((granted.body.routes as string[]).sort(), ['google-calendar', 'google-gmail']);
  });

  it('adding hotmail approves microsoft-graph and registers the bundled skill', async () => {
    const added = await call(port, '/api/v1/connectors/hotmail/add', 'POST', ADMIN, {});
    assert.equal(added.status, 201);
    assert.ok((added.body.added as string[]).includes('microsoft-graph'));
    assert.equal(added.body.skill?.id, 'hotmail');
    assert.equal(added.body.skill?.registered, true);
    assert.equal(added.body.adoptsSkill, false);
  });

  it('adding tavily-search registers the skill, makes search available for an admin to grant, and grants no agent', async () => {
    const before = await call(port, '/api/v1/agents/owner-agent/policy', 'GET', VIEWER);
    assert.equal((before.body.routes as string[]).includes('tavily'), false);

    const added = await call(port, '/api/v1/connectors/tavily-search/add', 'POST', ADMIN, {});
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.deepEqual(added.body.added, ['tavily']);
    assert.equal(added.body.grantsAgentRoutes, false);
    assert.equal(added.body.storesCredentials, false);
    assert.equal(added.body.adoptsSkill, false);
    assert.equal(added.body.skill?.id, 'tavily-search');
    assert.equal(added.body.skill?.registered, true);
    assert.equal(added.body.skill?.alreadyRegistered, false);
    assert.equal(added.body.skill?.adopted, false);

    const skill = await call(port, '/api/v1/skills/tavily-search', 'GET', VIEWER);
    assert.equal(skill.status, 200, JSON.stringify(skill.body));
    const adopters = await call(port, '/api/v1/skills/tavily-search/adopters', 'GET', VIEWER);
    assert.deepEqual(adopters.body, []);

    const systems = await call(port, '/api/v1/systems', 'GET', VIEWER);
    const tavily = (systems.body.systems as Array<{ id: string; status?: string }>).find((s) => s.id === 'tavily');
    assert.ok(tavily, 'adding the package approves the tavily system');

    const routes = await call(port, '/api/v1/gatekeeper-egress/routes', 'GET', EGRESS);
    assert.equal(routes.status, 200);
    const route = (routes.body.routes as Array<{ id: string; upstream?: string; credential?: { secret?: string } }>).find((r) => r.id === 'tavily');
    assert.equal(route?.upstream, 'https://api.tavily.com');
    assert.equal(route?.credential?.secret, 'TAVILY_API_KEY');
    assert.ok((routes.body.platformCredentials as string[]).includes('TAVILY_API_KEY'));

    const ungranted = await call(port, '/api/v1/agents/owner-agent/policy', 'GET', VIEWER);
    assert.equal((ungranted.body.routes as string[]).includes('tavily'), false, 'adding the package does not grant the route');

    const granted = await call(port, '/api/v1/agents/owner-agent/policy', 'PUT', ADMIN, { routes: ['tavily'] });
    assert.equal(granted.status, 200, JSON.stringify(granted.body));
    assert.deepEqual(granted.body.routes, ['tavily']);
  });

  it('adding a connector again does not re-register a skill that is already registered', async () => {
    const again = await call(port, '/api/v1/connectors/tavily-search/add', 'POST', ADMIN, {});
    assert.equal(again.status, 201, JSON.stringify(again.body));
    assert.deepEqual(again.body.skipped, ['tavily']);
    assert.equal(again.body.skill?.alreadyRegistered, true);
    assert.equal(again.body.skill?.registered, true);
    assert.equal(skillRegistry(state).versions('tavily-search').length, 1);
    const adopters = await call(port, '/api/v1/skills/tavily-search/adopters', 'GET', VIEWER);
    assert.deepEqual(adopters.body, []);
  });

  it('adding buzz registers no skill because the package has none', async () => {
    const added = await call(port, '/api/v1/connectors/buzz/add', 'POST', ADMIN, { buzzUpstream: 'https://buzz.example.com' });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.equal(added.body.skill, null);
    assert.equal(added.body.adoptsSkill, false);
  });

  it('RT10 adding github-actions adds the GitHub systems and the CI job skill, and approves no job', async () => {
    const added = await call(port, '/api/v1/connectors/github-actions/add', 'POST', ADMIN, {});
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.deepEqual(added.body.added, ['github', 'github-git']);
    assert.equal(added.body.skill?.registered, true, JSON.stringify(added.body.skill));
    const routes = await call(port, '/api/v1/gatekeeper-egress/routes', 'GET', EGRESS);
    const git = (routes.body.routes as Array<{ id: string; upstream?: string; credential?: { encoding?: string } }>).find((r) => r.id === 'github-git');
    assert.equal(git?.upstream, 'https://github.com');
    assert.equal(git?.credential?.encoding, 'basic');
    const policy = await call(port, '/api/v1/agents/owner-agent/policy', 'GET', VIEWER);
    assert.equal((policy.body.routes as string[]).includes('github'), false);
    assert.equal(policy.body.ciJobs, undefined);
  });

  it('a viewer cannot add a connector', async () => {
    const denied = await call(port, '/api/v1/connectors/discord/add', 'POST', VIEWER, {});
    assert.equal(denied.status, 403);
    const skills = await call(port, '/api/v1/skills', 'GET', VIEWER);
    assert.equal((skills.body as Array<{ id: string }>).some((s) => s.id === 'discord'), false);
  });

  it('the catalog on disk has no slack package', () => {
    assert.equal(loadConnectorCatalog(ROOT).some((c) => c.id === 'slack'), false);
  });
});

describe('gmail connector skill checks', { concurrency: false }, () => {
  let tmp: string;
  let server: http.Server;
  let port: number;
  let state: FactoryState;

  before(async () => {
    process.env.FACTORY_CONNECTORS_ROOT = ROOT;
    process.env.FACTORY_SKILL_CHECKER = 'local';
    tmp = mkdtempSync(join(tmpdir(), 'connectors-gmail-checks-'));
    const ledger = new MemoryLedger();
    const store = await SystemsStore.open(join(tmp, 'systems'), ledger);
    const policies = new PolicyStore();
    state = {
      agents: new Map([['owner-agent', { id: 'owner-agent', name: 'Owner Agent' }]]),
      registryDir: join(tmp, 'registry'),
      ledger,
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'viewer', token: VIEWER, roles: ['viewer'] },
      ]),
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('connectors-gmail-secret-token-key-123456'),
      policies,
      spend: new SpendTracker(),
      approvals: new ApprovalStore(),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
      systems: store,
    } as unknown as FactoryState;
    policies.set('owner-agent', { routes: [] });
    loadSkills(state, join(tmp, 'skills'));
    server = createFactoryServer(state);
    port = await listen(server);
  });

  after(async () => {
    delete process.env.FACTORY_SKILL_CHECKER;
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(tmp, { recursive: true, force: true });
  });

  it('registers the bundled gmail skill even when checks fail on the hard-coded mail.google.com host', async () => {
    const added = await call(port, '/api/v1/connectors/gmail/add', 'POST', ADMIN, {});
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.equal(added.body.skill?.registered, true, JSON.stringify(added.body.skill));
    assert.equal(added.body.adoptsSkill, false);

    const version = added.body.skill?.version;
    assert.equal(typeof version, 'string', JSON.stringify(added.body.skill));
    const deadline = Date.now() + 60_000;
    let rec = skillRegistry(state).get('gmail', version as string);
    while (rec && rec.tests === 'pending-build' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
      rec = skillRegistry(state).get('gmail', version as string);
    }
    assert.ok(rec, 'gmail skill is registered');
    assert.notEqual(rec?.tests, 'pending-build', JSON.stringify(rec?.checks));
    // Another change may fix the host check. Registration still submits the skill either way.
    if (rec?.tests === 'failed') {
      assert.ok(
        (rec.checks?.failures ?? []).some((f) => /mail\.google\.com/.test(f)),
        `gmail checks failed for a reason other than mail.google.com: ${JSON.stringify(rec.checks)}`,
      );
    }
    const adopters = await call(port, '/api/v1/skills/gmail/adopters', 'GET', VIEWER);
    assert.deepEqual(adopters.body, []);
    const policy = await call(port, '/api/v1/agents/owner-agent/policy', 'GET', VIEWER);
    assert.equal((policy.body.routes as string[]).includes('google-gmail'), false);
    assert.equal((policy.body.routes as string[]).includes('google-calendar'), false);
  });
});
