// GAP-414: a configuration-created agent that adopted a skill requiring Google can Connect from the console.
// Effective connections are cartridge/repository declarations plus adopted-skill requirements. Adoption grants no routes.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import type { SecretProvider } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth, RunTokens } from '@beercanlabs/factory-auth';
import { ConnectionKeymaster } from '@beercanlabs/factory-keymaster';
import { createFactoryServer, type FactoryState } from './app.js';
import { SystemsStore } from './systems.js';
import { MemoryRunStore, noopRuntime } from '@beercanlabs/factory-property-manager';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { ApprovalStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { VersionedConfigStore, type AgentRecord, type ConfigBackend, type ConfigRecord } from '@beercanlabs/factory-registrar';
import { loadSkills, skillRegistry } from './skills.js';

const ADMIN = 'admin-skill-conn';
const VIEWER = 'viewer-skill-conn';
const SIGNING = 'callback-signing-key-skill-conn';
const BASE = 'https://factory.example.test';
const GMAIL_READONLY = 'https://www.googleapis.com/auth/gmail.readonly';
const GMAIL_COMPOSE = 'https://www.googleapis.com/auth/gmail.compose';
const CAL = 'https://www.googleapis.com/auth/calendar.readonly';
const CLIENT = JSON.stringify({ client_id: 'example-client.apps.googleusercontent.com', client_secret: 'example-fake-client-secret' });

const TEST_PROVIDERS = [
  { id: 'google', name: 'Google (OAuth)', kind: 'http', upstream: 'https://accounts.google.com', oauth: { kind: 'oauth-user', authUrl: 'https://accounts.google.com/o/oauth2/v2/auth', tokenUrl: 'https://oauth2.googleapis.com/token', clientSecret: 'GOOGLE_OAUTH_CLIENT', authParams: { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true' } } },
];

const memoryBackend = (): ConfigBackend => {
  const records: ConfigRecord[] = [];
  return { description: 'memory', loadAll: async () => records, write: async (r) => { records.push(r); }, remove: async () => {} };
};

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  if (!a || typeof a === 'string') throw new Error('no port');
  return a.port;
}

const agent = (over: Partial<AgentRecord>): AgentRecord => ({
  id: 'x', name: 'X', role: 'Agent', state: 'SLEEPING', provider: 'cloud', artifact: '',
  requires: [], ungated: [], gated: [], triggers: [], dir: '/tmp/x', ...over,
});

describe('GAP-414 configuration agents Connect Google from adopted skill connections', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  let state: FactoryState;
  let dataDir = '';
  const values = new Map<string, string>();
  const ledger = new MemoryLedger();

  const provider: SecretProvider = {
    name: 'mem',
    async get(n) { return values.get(n); },
    async has(n) { return Boolean(values.get(n)); },
    async put(n, v) { values.set(n, v); },
  };

  const req = async (path: string, opts: { method?: string; token?: string } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: opts.method ?? 'GET',
      redirect: 'manual',
      headers: { 'content-type': 'application/json', ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}) },
    });
    const text = await res.text();
    return { status: res.status, text, location: res.headers.get('location'), json: () => JSON.parse(text) };
  };

  before(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'skill-conn-'));
    const systems = await SystemsStore.open(join(dataDir, 'systems'), ledger);
    await systems.importRoutes(TEST_PROVIDERS, 'migration:test');
    state = {
      agents: new Map<string, AgentRecord>(),
      ledger,
      auth: bearerAuth([
        { name: 'admin', token: ADMIN, roles: ['admin'] },
        { name: 'viewer', token: VIEWER, roles: ['viewer'] },
      ]),
      version: 'test',
      providers: [provider],
      runtime: noopRuntime(),
      runs: new MemoryRunStore(),
      runTokens: new RunTokens('skill-conn-run-token-key-0123456789'),
      callbacks: { signingKey: SIGNING, allowInsecure: true, attempts: 1, backoffMs: 0 },
      policies: new PolicyStore(),
      spend: new SpendTracker(),
      approvals: new ApprovalStore(),
      idleMs: 0,
      idleTimers: new Map(),
      secretValues: new Set<string>(),
      publicBaseUrl: BASE,
      systems,
    };
    state.configs = await VersionedConfigStore.open(memoryBackend());
    loadSkills(state, join(dataDir, 'skills'));
    skillRegistry(state).save({
      id: 'gmail',
      version: '1.1.0',
      repo: '',
      path: '.',
      commit: 'a'.repeat(64),
      packageHash: 'a'.repeat(64),
      manifest: {
        id: 'gmail',
        version: '1.1.0',
        name: 'Gmail',
        description: 'Search Gmail, create drafts, and read Google Calendar.',
        language: 'python',
        entry: 'gmail',
        requires: {
          routes: ['google-gmail', 'google-calendar'],
          connections: [{ provider: 'google', scopes: [GMAIL_READONLY, GMAIL_COMPOSE, CAL] }],
          credentials: [],
          models: [],
        },
        actions: [{ id: 'search_mail', route: 'google-gmail', method: 'GET', path: '/gmail/v1/users/{userId}/threads', hold: false }],
        smoke: { action: 'search_mail', input: { dryRun: true }, dryRun: true },
      },
      status: 'approved',
      tests: 'passed',
      registeredBy: 'token:admin',
      registeredAt: new Date().toISOString(),
    });
    state.agents.set('ga-owner-check', agent({
      id: 'ga-owner-check',
      name: 'GA Owner Check',
      createdFrom: 'configuration',
    }));
    state.agents.set('donna', agent({
      id: 'donna',
      name: 'Donna',
      connections: [{ provider: 'google', scopes: [CAL, GMAIL_READONLY] }],
    }));
    state.agents.set('quiet', agent({ id: 'quiet', name: 'Quiet', createdFrom: 'configuration' }));
    await state.configs.put({ agentId: 'ga-owner-check', source: {}, skills: [], policy: { routes: ['models'] }, owners: ['token:admin'] }, { updatedBy: 'test', reason: 'created' });
    await state.configs.put({ agentId: 'quiet', source: {}, skills: [], policy: { routes: ['models'] }, owners: ['token:admin'] }, { updatedBy: 'test', reason: 'created' });
    await state.configs.put({ agentId: 'donna', source: { repo: 'https://github.com/BeerCanLabs/SM-donna', commit: 'b'.repeat(40) }, skills: [], policy: { routes: ['models'] }, owners: ['token:admin'] }, { updatedBy: 'test', reason: 'registered' });
    state.policies.set('ga-owner-check', { routes: ['models'] });
    state.policies.set('donna', { routes: ['models'] });
    state.connections = new ConnectionKeymaster({
      providers: [provider],
      ledger,
      secretValues: state.secretValues,
      getProvider: (name) => state.systems?.getConnectionProvider(name),
    });
    values.set('GOOGLE_OAUTH_CLIENT', CLIENT);
    cp = createFactoryServer(state);
    port = await listen(cp);
  });

  after(async () => {
    await new Promise<void>((r) => cp.close(() => r()));
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  });

  it('a configuration agent with no adopted skill still lists no Google connection', async () => {
    const creds = await req('/api/v1/keymaster/agents/quiet/credentials', { token: ADMIN });
    assert.equal(creds.status, 200, creds.text);
    assert.deepEqual(creds.json().credentials, []);
    const start = await req('/api/v1/connections/quiet/google/start', { token: ADMIN });
    assert.equal(start.status, 400);
    assert.equal(start.json().error, 'scopes_required');
  });

  it('adopting Gmail lists Google Connect with the skill scopes and starts consent without granting routes', async () => {
    const before = await req('/api/v1/keymaster/agents/ga-owner-check/credentials', { token: ADMIN });
    assert.equal(before.status, 200, before.text);
    assert.equal(before.json().credentials.length, 0, 'cached empty list before adoption');

    await state.configs!.put({
      ...(state.configs!.current('ga-owner-check') as ConfigRecord),
      skills: [{ id: 'gmail', version: '1.1.0' }],
    }, { updatedBy: 'test', reason: 'adopt gmail' });
    const { invalidateCredentials } = await import('./credentials.js');
    invalidateCredentials(state);

    const creds = await req('/api/v1/keymaster/agents/ga-owner-check/credentials', { token: ADMIN });
    assert.equal(creds.status, 200, creds.text);
    const google = creds.json().credentials.find((c: { name: string }) => c.name === 'google');
    assert.ok(google, 'Google Connect item is listed');
    assert.equal(google.status, 'needs_consent');
    assert.equal(google.action.type, 'consent');
    assert.equal(google.action.path, '/api/v1/connections/ga-owner-check/google/start');
    assert.equal(google.action.available, true);
    assert.deepEqual(google.scopes.declared, [GMAIL_READONLY, GMAIL_COMPOSE, CAL]);

    const listed = await req('/api/v1/connections/ga-owner-check', { token: VIEWER });
    assert.equal(listed.status, 200, listed.text);
    assert.deepEqual(listed.json().declared, [{ provider: 'google', scopes: [GMAIL_READONLY, GMAIL_COMPOSE, CAL] }]);

    const start = await req('/api/v1/connections/ga-owner-check/google/start', { token: ADMIN });
    assert.equal(start.status, 302, start.text);
    const scope = new URL(start.location!).searchParams.get('scope') ?? '';
    assert.equal(scope, `${GMAIL_READONLY} ${GMAIL_COMPOSE} ${CAL}`);

    assert.deepEqual(state.policies.get('ga-owner-check')?.routes, ['models']);
    assert.equal(state.agents.get('ga-owner-check')?.connections, undefined, 'configuration creation still writes no cartridge connections');
  });

  it('a cartridge agent keeps its declared Google scopes when it has not adopted Gmail', async () => {
    const creds = await req('/api/v1/keymaster/agents/donna/credentials', { token: ADMIN });
    const google = creds.json().credentials.find((c: { name: string }) => c.name === 'google');
    assert.deepEqual(google.scopes.declared, [CAL, GMAIL_READONLY]);
    const start = await req('/api/v1/connections/donna/google/start', { token: ADMIN });
    assert.equal(start.status, 302, start.text);
    assert.equal(new URL(start.location!).searchParams.get('scope'), `${CAL} ${GMAIL_READONLY}`);
  });

  it('a cartridge agent that adopts Gmail unions the skill scopes onto its declared Google connection', async () => {
    await state.configs!.put({
      ...(state.configs!.current('donna') as ConfigRecord),
      skills: [{ id: 'gmail', version: '1.1.0' }],
    }, { updatedBy: 'test', reason: 'adopt gmail' });
    const { invalidateCredentials } = await import('./credentials.js');
    invalidateCredentials(state);

    const creds = await req('/api/v1/keymaster/agents/donna/credentials', { token: ADMIN });
    const google = creds.json().credentials.find((c: { name: string }) => c.name === 'google');
    assert.deepEqual(google.scopes.declared, [CAL, GMAIL_READONLY, GMAIL_COMPOSE]);
    const start = await req('/api/v1/connections/donna/google/start', { token: ADMIN });
    assert.equal(new URL(start.location!).searchParams.get('scope'), `${CAL} ${GMAIL_READONLY} ${GMAIL_COMPOSE}`);
    assert.deepEqual(state.agents.get('donna')?.connections, [{ provider: 'google', scopes: [CAL, GMAIL_READONLY] }]);
    assert.deepEqual(state.policies.get('donna')?.routes, ['models']);
  });
});
