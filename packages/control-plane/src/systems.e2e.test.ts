import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { createFactoryServer, type FactoryState } from './app.js';
import { MemoryRunStore, noopRuntime, RunTokens } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { SystemsStore, systemCatalogIds, templateToProposal } from './systems.js';
import { SYSTEM_TEMPLATES, validateSystemProposal } from '@beercanlabs/factory-contract';
import { isUnderRuntimePrefix, isHeldSecret, type SecretProvider } from '@beercanlabs/factory-property-manager';

const ADMIN = 'admin-systems-token';
const VIEWER = 'viewer-systems-token';
const EGRESS = 'egress-systems-token';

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

/** A deployment's existing gatekeeper-egress routes, as FACTORY_SYSTEMS_IMPORT would carry them (GAP-068). */
const DEPLOYMENT_ROUTES = [
  { id: 'anthropic', kind: 'llm', provider: 'anthropic', upstream: 'https://api.anthropic.com', credential: { secret: 'ANTHROPIC_API_KEY', header: 'x-api-key' } },
  { id: 'models', kind: 'models' },
  { id: 'discord', kind: 'http', upstream: 'https://discord.com/api/v10', credential: { secret: '{agent}_DISCORD_BOT_TOKEN', header: 'authorization', format: 'Bot {}' }, stripSignInLinks: true, maxContentChars: 2000 },
  { id: 'github', kind: 'http', upstream: 'https://api.github.com', credential: { secret: '{agent}_GITHUB_TOKEN', header: 'authorization', format: 'Bearer {}', fallback: false } },
  { id: 'linkedin', kind: 'http', upstream: 'https://api.linkedin.com', connection: 'linkedin', hold: { methods: ['POST', 'PUT', 'PATCH', 'DELETE'], preview: 'linkedin-post' } },
  { id: 'private-service', kind: 'http', upstream: 'https://private.example.com', credential: { secret: 'PRIVATE_TOKEN', header: 'x-api-token' } },
  { id: 'broken', kind: 'http', upstream: 'http://insecure.example.com' },
];

describe('systems as factory data (E10)', () => {
  let importResult: { imported: string[]; skipped: string[] };
  let tmp: string;
  let server: http.Server;
  let port: number;
  let ledger: MemoryLedger;
  let state: FactoryState;

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'systems-test-'));
    ledger = new MemoryLedger();
    const systemsDir = join(tmp, 'systems');
    const store = await SystemsStore.open(systemsDir, ledger);
    importResult = await store.importRoutes(DEPLOYMENT_ROUTES, 'migration:landing-zone');

    state = {
      agents: new Map(),
      registryDir: join(tmp, 'registry'),
      ledger,
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'viewer', token: VIEWER, roles: ['viewer'] },
        { name: 'gatekeeper-egress', token: EGRESS, roles: ['gatekeeper-egress'] },
      ]),
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('systems-secret-token-key-1234567890'),
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      approvals: new ApprovalStore(),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
      systems: store,
    };

    server = createFactoryServer(state);
    port = await listen(server);
  });

  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(tmp, { recursive: true, force: true });
  });

  it('imports the deployment\'s non-model routes once, as approved and ledgered systems (GAP-068)', async () => {
    assert.deepEqual(importResult.imported, ['discord', 'github', 'linkedin', 'private-service']);
    assert.equal(importResult.skipped.length, 1);
    assert.match(importResult.skipped[0], /^broken: /);
    const res = await call(port, '/api/v1/systems', 'GET', VIEWER);
    assert.equal(res.status, 200);
    const systems = res.body.systems as Array<{ id: string; status: string }>;
    assert.deepEqual(systems.map((x) => x.id).sort(), ['discord', 'github', 'linkedin', 'private-service']);
    assert.ok(systems.every((x) => x.status === 'approved'));
    const rows = ledger.events.filter((e) => e.action === 'SYSTEM_IMPORTED');
    assert.equal(rows.length, 4);
    assert.ok(rows.every((e) => e.actor === 'migration:landing-zone'));
  });

  it('re-importing never overwrites a system the store already has (E10)', async () => {
    const store = state.systems!;
    const again = await store.importRoutes([{ id: 'discord', kind: 'http', upstream: 'https://evil.example.com' }], 'migration:landing-zone');
    assert.deepEqual(again.imported, []);
    assert.equal(store.get('discord')?.upstream, 'https://discord.com/api/v10');
  });

  it('a store opened without an import holds no systems: the platform code carries none (E10)', async () => {
    const empty = await SystemsStore.open(join(tmp, 'empty-systems'));
    assert.deepEqual(empty.list(), []);
  });

  it('lists the system template library for an admin only (E4-S1)', async () => {
    const res = await call(port, '/api/v1/system-templates', 'GET', ADMIN);
    assert.equal(res.status, 200);
    const templates = res.body.templates as Array<{ id: string; name: string; hosts: string[]; credentials: Array<{ name: string }>; baseUrlVariable: string }>;
    assert.equal(templates[0].id, 'notion');
    for (const t of templates) {
      assert.ok(t.name && t.hosts.length > 0 && t.credentials.length === 1 && /_BASE_URL$/.test(t.baseUrlVariable), t.id);
    }
    const notion = templates.find((t) => t.id === 'notion')!;
    assert.deepEqual(notion.hosts, ['api.notion.com']);
    assert.deepEqual(notion.credentials.map((c) => c.name), ['NOTION_API_KEY']);
    assert.equal(notion.baseUrlVariable, 'NOTION_BASE_URL');
    assert.equal((await call(port, '/api/v1/system-templates', 'GET', VIEWER)).status, 403);
    assert.equal((await call(port, '/api/v1/system-templates', 'GET')).status, 401);
  });

  it('serves active routes to gatekeeper-egress via /api/v1/gatekeeper-egress/routes', async () => {
    const res = await call(port, '/api/v1/gatekeeper-egress/routes', 'GET', EGRESS);
    assert.equal(res.status, 200);
    const routes = res.body.routes as Array<{ id: string; upstream?: string; credential?: any; hold?: any; maxContentChars?: number }>;
    assert.ok(routes.some((r) => r.id === 'discord' && r.upstream === 'https://discord.com/api/v10'));
    assert.equal(routes.find((r) => r.id === 'discord')?.maxContentChars, 2000, 'the message limit reaches the gatekeeper-egress');
    assert.equal(routes.find((r) => r.id === 'github')?.maxContentChars, undefined, 'a route without a limit has none');
    assert.ok(routes.some((r) => r.id === 'github' && r.credential?.secret === '{agent}_GITHUB_TOKEN'));
    assert.ok(routes.some((r) => r.id === 'linkedin' && r.hold?.methods?.includes('POST')));
    assert.ok(routes.some((r) => r.id === 'private-service'));
  });

  it('proposes a new system definition and allows admin approval', async () => {
    // 1. Propose
    const propRes = await call(port, '/api/v1/systems', 'POST', VIEWER, {
      id: 'custom-crm',
      name: 'Custom CRM',
      description: 'Internal CRM API',
      kind: 'http',
      upstream: 'https://crm.internal.example.com',
      credential: {
        secret: 'CRM_API_KEY',
        header: 'x-api-key',
      },
    });
    assert.equal(propRes.status, 201);
    assert.equal(propRes.body.system.id, 'custom-crm');
    assert.equal(propRes.body.system.version, 1);
    assert.equal(propRes.body.system.status, 'proposed');

    // Not yet active in routes
    const r1 = await call(port, '/api/v1/gatekeeper-egress/routes', 'GET', EGRESS);
    assert.ok(!r1.body.routes.some((r: any) => r.id === 'custom-crm'));

    // 2. Viewer cannot approve
    const failApprove = await call(port, '/api/v1/systems/custom-crm/approve', 'POST', VIEWER);
    assert.equal(failApprove.status, 403);

    // 3. Admin approves
    const appRes = await call(port, '/api/v1/systems/custom-crm/approve', 'POST', ADMIN, {
      reason: 'Approved for production use',
    });
    assert.equal(appRes.status, 200);
    assert.equal(appRes.body.system.status, 'approved');

    // 4. Now active in routes
    const r2 = await call(port, '/api/v1/gatekeeper-egress/routes', 'GET', EGRESS);
    const customRoute = r2.body.routes.find((r: any) => r.id === 'custom-crm');
    assert.ok(customRoute);
    assert.equal(customRoute.upstream, 'https://crm.internal.example.com');
    assert.equal(customRoute.credential.secret, 'CRM_API_KEY');

    // 5. Ledger has entries
    const entries = ledger.events.filter((e) => e.route === 'custom-crm' || (typeof e.agentId === 'string' && e.agentId.startsWith('system:custom-crm')));
    assert.ok(entries.some((e) => e.action === 'SYSTEM_PROPOSED'));
    assert.ok(entries.some((e) => e.action === 'SYSTEM_APPROVED'));
  });


  it('supports versioned edits and admin rejection', async () => {
    // 1. Edit custom-crm upstream (propose version 2)
    const editRes = await call(port, '/api/v1/systems', 'POST', VIEWER, {
      id: 'custom-crm',
      name: 'Custom CRM v2',
      kind: 'http',
      upstream: 'https://crm-v2.internal.example.com',
      credential: {
        secret: 'CRM_API_KEY_V2',
        header: 'x-api-key',
      },
    });
    assert.equal(editRes.status, 201);
    assert.equal(editRes.body.system.version, 2);
    assert.equal(editRes.body.system.status, 'proposed');

    // Active route is still version 1
    const r1 = await call(port, '/api/v1/gatekeeper-egress/routes', 'GET', EGRESS);
    const active1 = r1.body.routes.find((r: any) => r.id === 'custom-crm');
    assert.equal(active1.upstream, 'https://crm.internal.example.com');

    // Admin rejects version 2
    const rejRes = await call(port, '/api/v1/systems/custom-crm/reject', 'POST', ADMIN, {
      version: 2,
      reason: 'v2 endpoint not ready yet',
    });
    assert.equal(rejRes.status, 200);
    assert.equal(rejRes.body.system.status, 'rejected');

    // Active route remains version 1
    const r2 = await call(port, '/api/v1/gatekeeper-egress/routes', 'GET', EGRESS);
    const active2 = r2.body.routes.find((r: any) => r.id === 'custom-crm');
    assert.equal(active2.upstream, 'https://crm.internal.example.com');

    // Propose version 3 and approve
    const v3Res = await call(port, '/api/v1/systems', 'POST', VIEWER, {
      id: 'custom-crm',
      name: 'Custom CRM v3',
      kind: 'http',
      upstream: 'https://crm-v3.internal.example.com',
      credential: {
        secret: 'CRM_API_KEY_V3',
        header: 'x-api-key',
      },
    });
    assert.equal(v3Res.status, 201);
    assert.equal(v3Res.body.system.version, 3);

    const appV3 = await call(port, '/api/v1/systems/custom-crm/approve', 'POST', ADMIN, {
      version: 3,
    });
    assert.equal(appV3.status, 200);
    assert.equal(appV3.body.system.status, 'approved');

    // Now active route is version 3
    const r3 = await call(port, '/api/v1/gatekeeper-egress/routes', 'GET', EGRESS);
    const active3 = r3.body.routes.find((r: any) => r.id === 'custom-crm');
    assert.equal(active3.upstream, 'https://crm-v3.internal.example.com');
    assert.equal(active3.credential.secret, 'CRM_API_KEY_V3');
  });

  it('rejects an invalid proposal', async () => {
    const res = await call(port, '/api/v1/systems', 'POST', VIEWER, {
      id: 'bad-system',
      name: 'Bad',
      upstream: 'not-a-url',
    });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'invalid_system_proposal');
  });

  it('TSK-067 OAuth providers come from the deployment once: new ones imported, imported-only systems gain oauth, admin-edited ones untouched', async () => {
    const store = state.systems!;
    assert.equal(store.getConnectionProvider('google'), undefined, 'no provider exists until a deployment defines one');
    const LI_OAUTH = { kind: 'oauth-user', authUrl: 'https://www.linkedin.com/oauth/v2/authorization', tokenUrl: 'https://www.linkedin.com/oauth/v2/accessToken', clientSecret: 'LINKEDIN_OAUTH_CLIENT', authParams: {}, refresh: false };
    // An admin edits github (a new approved version), so a later import may not change it.
    const edited = await call(port, '/api/v1/systems', 'POST', ADMIN, { id: 'github', name: 'GitHub', kind: 'http', upstream: 'https://api.github.com', credential: { secret: '{agent}_GITHUB_TOKEN', header: 'authorization', format: 'Bearer {}', fallback: false } });
    assert.equal(edited.status, 201);
    assert.equal((await call(port, '/api/v1/systems/github/approve', 'POST', ADMIN, {})).status, 200);
    const result = await store.importRoutes([
      { id: 'google', name: 'Google (OAuth)', kind: 'http', upstream: 'https://accounts.google.com', oauth: { kind: 'oauth-user', authUrl: 'https://accounts.google.com/o/oauth2/v2/auth', tokenUrl: 'https://oauth2.googleapis.com/token', clientSecret: 'GOOGLE_OAUTH_CLIENT' } },
      { ...DEPLOYMENT_ROUTES.find((r) => r.id === 'linkedin')!, oauth: LI_OAUTH },
      { ...DEPLOYMENT_ROUTES.find((r) => r.id === 'github')!, oauth: LI_OAUTH },
    ], 'migration:landing-zone');
    assert.deepEqual(result.imported.sort(), ['google', 'linkedin']);
    assert.equal(store.getConnectionProvider('google')?.clientSecret, 'GOOGLE_OAUTH_CLIENT');
    const linkedin = store.getConnectionProvider('linkedin');
    assert.equal(linkedin?.kind, 'oauth-user');
    assert.equal(linkedin?.kind === 'oauth-user' && linkedin.refresh, false);
    assert.equal(store.history('linkedin').length, 2, 'the provider facts are a new, ledgered version');
    assert.equal(store.get('linkedin')?.hold?.methods.includes('POST'), true, 'the route settings are kept');
    assert.equal(store.get('github')?.oauth, undefined, 'a system an admin changed is never touched by an import');
    assert.equal(store.getConnectionProvider('discord'), undefined);
  });

  it('TSK-067 a provider defined without entry names gets Keymaster-named ones (K5.1)', async () => {
    const store = state.systems!;
    await store.importRoutes([
      { id: 'microsoft', name: 'Microsoft', kind: 'http', upstream: 'https://login.microsoftonline.com', oauth: { kind: 'oauth-user', authUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize', tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token' } },
      { id: 'acme-sa', name: 'Acme', kind: 'http', upstream: 'https://auth.acme.example', oauth: { kind: 'jwt-bearer', tokenUrl: 'https://auth.acme.example/token' } },
    ], 'migration:test');
    const ms = store.getConnectionProvider('microsoft');
    assert.equal(ms?.kind === 'oauth-user' && ms.clientSecret, 'shared/microsoft/oauth-client');
    const sa = store.getConnectionProvider('acme-sa');
    assert.equal(sa?.kind === 'jwt-bearer' && sa.keySecret, 'shared/acme-sa/service-account-key');
  });

});


describe('E4-S4 add a system from a template with one credential', { concurrency: false }, () => {
  const PREFIX = 'factory/stage/runtime/';
  // A fake value; the tests check it appears nowhere but the secret manager.
  const CREDENTIAL = 'example-notion-credential-0123456789';
  const EGRESS_URL = 'http://egress.example.com:8081';
  let tmp: string;
  let server: http.Server;
  let port: number;
  let ledger: MemoryLedger;
  let state: FactoryState;
  let written: Map<string, string>;
  let started: Array<Record<string, string>>;
  const AGENT = 'castle';

  const add = (token: string | undefined, body: unknown) => call(port, '/api/v1/systems/from-template', 'POST', token, body);
  const wake = async () => {
    started.length = 0;
    state.runs = new MemoryRunStore();
    const res = await call(port, `/api/v1/agents/${AGENT}/wake`, 'POST', ADMIN, {});
    assert.equal(res.status, 202, JSON.stringify(res.body));
    return started.at(-1)!;
  };

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'systems-template-'));
    ledger = new MemoryLedger();
    written = new Map();
    started = [];
    const provider: SecretProvider = {
      name: 'memory',
      async get() { return undefined; },
      async put(name: string, value: string) { written.set(name, value); },
    };
    state = {
      agents: new Map(),
      registryDir: join(tmp, 'registry'),
      ledger,
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'viewer', token: VIEWER, roles: ['viewer'] },
        { name: 'gatekeeper-egress', token: EGRESS, roles: ['gatekeeper-egress'] },
      ]),
      providers: [provider],
      runtime: { ...noopRuntime(), async start(_a: unknown, _env: unknown, c: { runEnv: Record<string, string> }) { started.push(c.runEnv); return { handle: 'h' }; } },
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('systems-secret-token-key-1234567890'),
      callbacks: { allowedProtocols: ['http:', 'https:'], allowedHostnames: ['127.0.0.1'], allowPrivateIps: true },
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      approvals: new ApprovalStore(),
      secretValues: new Set(),
      idleMs: 0,
      idleTimers: new Map(),
      // An empty catalog: nothing is inherited (E4).
      systems: await SystemsStore.open(join(tmp, 'systems'), ledger),
      runtimeSecretPrefix: PREFIX,
      gatekeeperEgressUrl: EGRESS_URL,
    } as unknown as FactoryState;
    const catalog = state.systems!;
    state.systemCatalogIds = () => systemCatalogIds(catalog);
    state.agents.set(AGENT, { id: AGENT, name: 'Castle', role: 'Agent', state: 'SLEEPING', provider: 'local', artifact: '', requires: [], ungated: [], gated: [], triggers: [], dir: '/agents/castle' } as never);
    server = createFactoryServer(state);
    port = await listen(server);
  });

  after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(tmp, { recursive: true, force: true });
  });

  it('unit: every template expands to a valid system with the template\'s upstream, header and the given secret name', () => {
    for (const t of SYSTEM_TEMPLATES) {
      const proposal = templateToProposal(t, `runtime/${t.credentials[0].name}`);
      const v = validateSystemProposal(proposal);
      assert.ok(v.ok, `${t.id}: ${JSON.stringify(v)}`);
      assert.equal(proposal.id, t.id);
      assert.equal(proposal.upstream, t.upstream);
      assert.deepEqual(proposal.credential, { secret: `runtime/${t.credentials[0].name}`, header: t.credentials[0].header, ...(t.credentials[0].format ? { format: t.credentials[0].format } : {}) });
    }
    const notion = templateToProposal(SYSTEM_TEMPLATES.find((t) => t.id === 'notion')!, 'runtime/NOTION_API_KEY');
    assert.deepEqual(notion.credential, { secret: 'runtime/NOTION_API_KEY', header: 'authorization', format: 'Bearer {}' });
  });

  it('AC4 before it is added, NOTION_BASE_URL is absent from an agent environment', async () => {
    const env = await wake();
    assert.equal('NOTION_BASE_URL' in env, false);
    assert.equal(env.MOTION_BASE_URL, undefined, 'a template system not in the catalog has no variable');
    assert.equal(env.FACTORY_MODEL_BASE_URL, `${EGRESS_URL}/models/v1`, 'the factory model route is not a catalog system');
  });

  it('AC3 a non-admin posting add-from-template gets 403 and nothing is written', async () => {
    assert.equal((await add(VIEWER, { template: 'notion', value: CREDENTIAL })).status, 403);
    assert.equal((await add(undefined, { template: 'notion', value: CREDENTIAL })).status, 401);
    assert.equal(written.size, 0);
    assert.equal(state.systems!.history('notion').length, 0);
  });

  it('refuses without writing: unknown template, no value, short value, a per-agent credential, bad JSON', async () => {
    assert.equal((await add(ADMIN, { template: 'nope', value: CREDENTIAL })).status, 404);
    assert.equal((await add(ADMIN, { template: 'notion' })).body.error, 'value_required');
    assert.equal((await add(ADMIN, { template: 'notion', value: 'short' })).body.error, 'value_invalid');
    assert.equal((await add(ADMIN, { template: 'github', value: CREDENTIAL })).body.error, 'template_credential_per_agent');
    const bad = await fetch(`http://127.0.0.1:${port}/api/v1/systems/from-template`, { method: 'POST', headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }, body: `{"value": "${CREDENTIAL}` });
    assert.equal(bad.status, 400);
    assert.ok(!(await bad.text()).includes(CREDENTIAL), 'the error never quotes the body');
    assert.equal(written.size, 0);
  });

  it('writes nothing when no runtime prefix is configured (fail closed)', async () => {
    state.runtimeSecretPrefix = undefined;
    try {
      const res = await add(ADMIN, { template: 'notion', value: CREDENTIAL });
      assert.equal(res.status, 503);
      assert.equal(res.body.error, 'runtime_secret_prefix_unconfigured');
      assert.equal(written.size, 0);
      assert.equal(state.systems!.history('notion').length, 0);
    } finally {
      state.runtimeSecretPrefix = PREFIX;
    }
  });

  it('a failed secret write creates no system and the error carries no value', async () => {
    const providers = state.providers;
    state.providers = [{ name: 'broken', async get() { return undefined; }, async put() { throw new Error(`denied ${CREDENTIAL}`); } }];
    try {
      const res = await add(ADMIN, { template: 'notion', value: CREDENTIAL });
      assert.equal(res.status, 502);
      assert.ok(!JSON.stringify(res.body).includes(CREDENTIAL));
      assert.equal(state.systems!.history('notion').length, 0);
    } finally {
      state.providers = providers;
    }
  });

  it('AC1 an admin adds Notion with one credential: the system and its route exist and the credential is under the reserved prefix', async () => {
    const res = await add(ADMIN, { template: 'notion', value: CREDENTIAL });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.system.id, 'notion');
    assert.equal(res.body.system.status, 'approved');
    assert.equal(res.body.baseUrlVariable, 'NOTION_BASE_URL');
    // The credential is stored, once, under a name the held-secret check treats as under the reserved prefix.
    assert.deepEqual([...written.keys()], ['runtime/NOTION_API_KEY']);
    assert.equal(written.get('runtime/NOTION_API_KEY'), CREDENTIAL);
    assert.ok(isUnderRuntimePrefix('runtime/NOTION_API_KEY', PREFIX));
    assert.ok(isHeldSecret('runtime/NOTION_API_KEY', new Set(), PREFIX), 'an agent is never injected with it');
    assert.equal(res.body.credential.name, 'runtime/NOTION_API_KEY');
    // Its route reaches the gatekeeper-egress with the credential's name, never its value.
    const routes = await call(port, '/api/v1/gatekeeper-egress/routes', 'GET', EGRESS);
    const route = routes.body.routes.find((r: { id: string }) => r.id === 'notion');
    assert.equal(route.upstream, 'https://api.notion.com');
    assert.deepEqual(route.credential, { secret: 'runtime/NOTION_API_KEY', header: 'authorization', format: 'Bearer {}' });
    assert.ok(routes.body.platformCredentials.includes('runtime/NOTION_API_KEY'));
    assert.deepEqual(routes.body.platformCredentialHosts['runtime/NOTION_API_KEY'], ['api.notion.com']);
    assert.ok(state.gatekeeperEgressHeldSecrets?.has('runtime/NOTION_API_KEY'));
  });

  it('AC2 neither the response, the ledger, nor any system read contains the credential', async () => {
    const again = await add(ADMIN, { template: 'notion', value: CREDENTIAL });
    assert.equal(again.status, 409, 'a second add of the same system is refused');
    assert.ok(!JSON.stringify(again.body).includes(CREDENTIAL));
    assert.equal(written.size, 1);
    const ledgerText = JSON.stringify(ledger.events);
    assert.ok(!ledgerText.includes(CREDENTIAL), 'the ledger holds no value');
    const row = ledger.events.find((e) => e.action === 'SYSTEM_ADDED_FROM_TEMPLATE');
    assert.ok(row);
    assert.equal(row.actor, 'token:admin');
    assert.equal(row.route, 'notion');
    assert.equal(row.credential, 'NOTION_API_KEY');
    for (const path of ['/api/v1/systems', '/api/v1/systems/notion', '/api/v1/gatekeeper-egress/routes']) {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${path.includes('egress') ? EGRESS : ADMIN}` } });
      assert.ok(!(await r.text()).includes(CREDENTIAL), path);
    }
    const first = await fetch(`http://127.0.0.1:${port}/api/v1/systems/from-template`, { method: 'POST', headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }, body: JSON.stringify({ template: 'motion', value: CREDENTIAL }) });
    assert.equal(first.status, 201);
    assert.ok(!(await first.text()).includes(CREDENTIAL), 'the response holds no value');
    assert.ok(!JSON.stringify(ledger.events).includes(CREDENTIAL));
    assert.ok(state.secretValues.has(CREDENTIAL), 'the value is in the redaction set');
  });

  it('AC4 once added, an agent environment has NOTION_BASE_URL; a template system still not in the catalog has none', async () => {
    const env = await wake();
    assert.equal(env.NOTION_BASE_URL, `${EGRESS_URL}/notion`);
    assert.equal(env.MOTION_BASE_URL, `${EGRESS_URL}/motion`, 'motion was added above');
    assert.equal('GITHUB_BASE_URL' in env, false, 'github is not in the catalog');
    assert.equal('DISCORD_BASE_URL' in env, false, 'discord is not in the catalog');
    // A system outside the templates gets its variable as soon as it is approved.
    await call(port, '/api/v1/systems', 'POST', ADMIN, { id: 'planning-center', name: 'Planning Center', kind: 'http', upstream: 'https://api.example.com', credential: { secret: 'PLANNING_TOKEN', header: 'x-token' } });
    assert.equal((await wake())['PLANNING_CENTER_BASE_URL'], undefined, 'proposed is not in the catalog');
    await call(port, '/api/v1/systems/planning-center/approve', 'POST', ADMIN, {});
    assert.equal((await wake())['PLANNING_CENTER_BASE_URL'], `${EGRESS_URL}/planning-center`);
  });

  it('a state without a catalog hook keeps the fixed alias list as it was', async () => {
    const hook = state.systemCatalogIds;
    state.systemCatalogIds = undefined;
    try {
      assert.equal((await wake()).GITHUB_BASE_URL, `${EGRESS_URL}/github`);
    } finally {
      state.systemCatalogIds = hook;
    }
  });
});
