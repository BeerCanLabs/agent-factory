// #593 / GAP-315: GitHubAppStartBodySchema declares every field handleGitHubAppSetup reads.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { verifyConsentState } from './connections.js';
import { createFactoryServer, type FactoryState } from './app.js';
import { EXPLICIT_APP_PERMISSIONS, GITHUB_APP_EVENTS, buildManifest, githubAppSecretNames } from './github-app-setup.js';
import { OWNER } from './github-app-owners.js';
import { CONTROL_PLANE_ROUTES, getMcpSchemaCatalog, getOpenApiDocument } from './route-registry.js';

const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'github-app-setup.ts'), 'utf8');
const ADMIN = 'admin-token';
const SIGNING = 'github-app-schema-signing-key-0123456789';
const UNKNOWN = 'zz-not-a-start-field';

/** Body fields the start handler reads, including flags it passes through to appNeeds. */
function fieldsTheHandlerReads(text: string): Set<string> {
  const start = text.indexOf('export async function handleGitHubAppSetup');
  const end = text.indexOf('async function callback', start);
  assert.ok(start >= 0 && end > start, 'start handler not found');
  const fn = text.slice(start, end);
  const fields = new Set<string>();
  for (const match of fn.matchAll(/\bbody\.([A-Za-z_][A-Za-z0-9_]*)/g)) fields.add(match[1]);
  assert.ok(fields.size > 0, 'no body fields found in the start handler');
  if (/appNeeds\s*\(\s*agent\s*,\s*body\s*\)/.test(fn)) {
    const needsStart = text.indexOf('export function appNeeds');
    const needsEnd = text.indexOf('export function buildManifest', needsStart);
    assert.ok(needsStart >= 0 && needsEnd > needsStart, 'appNeeds not found');
    for (const match of text.slice(needsStart, needsEnd).matchAll(/\bdeclared\.([A-Za-z_][A-Za-z0-9_]*)/g)) fields.add(match[1]);
  }
  return fields;
}

function startSchema() {
  const route = CONTROL_PLANE_ROUTES.find((r) => r.operationId === 'start_github_app_flow');
  assert.ok(route?.requestBodySchema?.properties, 'start_github_app_flow request body schema');
  return route.requestBodySchema;
}

function nameRule(text: string): { pattern: string; maxLength: number } {
  const match = text.match(/typeof body\.name !== 'string' \|\| !\/(\^[^/\n]+)\/\.test\(body\.name\) \|\| body\.name\.length > (\d+)/);
  assert.ok(match, 'handler name pattern not found');
  return { pattern: match[1], maxLength: Number(match[2]) };
}

function orgPattern(text: string): string {
  const match = text.match(/const ORG = \/(\^[^/\n]+)\/;/);
  assert.ok(match, 'handler ORG pattern not found');
  return match[1];
}

describe('GitHub App start schema (#593)', () => {
  it('declares replace, owner, ownerType, migrate, and name with the handler patterns and limits', () => {
    const schema = startSchema();
    const props = schema.properties!;
    const name = nameRule(source);
    const ownerMax = Number(OWNER.source.match(/\{0,(\d+)\}/)?.[1]);
    assert.ok(Number.isFinite(ownerMax));

    assert.equal(props.replace.type, 'boolean');
    assert.equal(typeof props.replace.description, 'string');
    assert.ok(props.replace.description!.length > 0);

    assert.equal(props.owner.type, 'string');
    assert.equal(props.owner.pattern, OWNER.source);
    assert.equal(props.owner.minLength, 1);
    assert.equal(props.owner.maxLength, 1 + ownerMax);
    assert.equal(typeof props.owner.description, 'string');
    assert.ok(props.owner.description!.length > 0);

    assert.equal(props.ownerType.type, 'string');
    assert.deepEqual([...(props.ownerType.enum ?? [])], ['org', 'user']);
    assert.match(source, /body\.ownerType !== 'org' && body\.ownerType !== 'user'/);
    assert.equal(typeof props.ownerType.description, 'string');
    assert.ok(props.ownerType.description!.length > 0);

    assert.equal(props.migrate.type, 'boolean');
    assert.equal(typeof props.migrate.description, 'string');
    assert.ok(props.migrate.description!.length > 0);

    assert.equal(props.name.type, 'string');
    assert.equal(props.name.pattern, name.pattern);
    assert.equal(props.name.maxLength, name.maxLength);
    assert.equal(props.name.minLength, 1);
    assert.equal(typeof props.name.description, 'string');
    assert.ok(props.name.description!.length > 0);

    assert.equal(schema.required, undefined, 'every field stays optional, as the handler treats them');
    for (const key of Object.keys(props)) {
      assert.equal(typeof props[key].description, 'string', `${key} description`);
      assert.ok(props[key].description!.length > 0, `${key} description`);
    }
  });
});

describe('GitHub App start drift guard (#593)', { concurrency: false }, () => {
  let cp: http.Server;
  let port = 0;
  const stored = new Map<string, string>();
  const dir = mkdtempSync(join(tmpdir(), 'gh-app-schema-'));
  const ledger = new MemoryLedger();

  before(async () => {
    const state = {
      registryDir: dir,
      agents: new Map([['archie', { id: 'archie', name: 'Archie', state: 'IDLE', roles: [], requires: [], skillIds: [] } as any]]),
      ledger,
      auth: bearerAuth([{ name: 'admin', token: ADMIN, roles: ['admin'] }]),
      version: '0.1.0',
      providers: [{ name: 'mem', async get(n: string) { return stored.get(n); }, async put(n: string, v: string) { stored.set(n, v); } }],
      secretValues: new Set(),
      callbacks: { signingKey: SIGNING, allowInsecure: true, attempts: 1, backoffMs: 0 },
      publicBaseUrl: 'https://factory.example.com',
      githubWebBase: 'https://github.example',
    } as unknown as FactoryState;
    cp = createFactoryServer(state);
    await new Promise<void>((resolve) => cp.listen(0, '127.0.0.1', resolve));
    port = (cp.address() as { port: number }).port;
  });
  after(() => {
    cp.closeAllConnections?.();
    cp.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const post = async (body: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/keymaster/agents/archie/github-app/start`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as any };
  };

  it('sends each schema field and an unknown field, and fails if the handler reads a field the schema does not declare', async () => {
    const props = startSchema().properties!;
    const declared = new Set(Object.keys(props));
    const read = fieldsTheHandlerReads(source);
    const undeclared = [...read].filter((field) => !declared.has(field));
    assert.deepEqual(undeclared, [], `handler reads a field the schema does not declare: ${undeclared.join(', ')}`);
    assert.equal(props.org.pattern, orgPattern(source));

    const samples: Record<string, unknown> = {
      replace: true,
      owner: 'GetDraft',
      ownerType: 'org',
      migrate: true,
      name: 'Flow App 1',
      org: 'acme-org',
      events: true,
      projects: true,
      workflows: true,
      ci: true,
      permissions: { contents: 'write', pull_requests: 'write', issues: 'write', organization_projects: 'write', actions: 'write', checks: 'read', statuses: 'read' },
    };
    for (const field of declared) assert.ok(field in samples, `schema field ${field} has no value to send`);
    assert.equal(declared.has('notAStartField'), false);

    stored.set(githubAppSecretNames('archie', 'getdraft').slug, 'archie-getdraft');
    const refused = await post({ owner: 'GetDraft', ownerType: 'org' });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, 'github_app_exists');

    const sent = await post({ ...samples, notAStartField: UNKNOWN });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.owner, 'getdraft');
    assert.equal(sent.body.ownerType, 'org');
    assert.equal(sent.body.manifest.name, 'Flow App 1');
    assert.ok(sent.body.action.startsWith('https://github.example/organizations/getdraft/settings/apps/new?state='));
    assert.equal(sent.body.manifest.default_permissions.organization_projects, 'write');
    assert.equal(sent.body.manifest.default_permissions.actions, 'write');
    assert.equal(sent.body.manifest.default_permissions.checks, 'read');
    assert.equal(sent.body.manifest.default_permissions.statuses, 'read');
    assert.deepEqual(sent.body.manifest.default_events, [...GITHUB_APP_EVENTS, 'workflow_run']);
    assert.equal(sent.body.manifest.hook_attributes.url, 'https://factory.example.com/api/v1/hooks/archie');
    assert.equal(JSON.stringify(sent.body).includes(UNKNOWN), false);

    const key = createHmac('sha256', SIGNING).update('factory:keymaster:github-app-state:v1').digest();
    const state = verifyConsentState(key, sent.body.state);
    assert.ok(state, 'signed state verifies');
    assert.equal(state.owner, 'getdraft');
    assert.equal(state.ownerType, 'org');
    assert.equal(state.migrate, true);
    assert.equal('notAStartField' in state, false);

    // ci is masked when events is also set; this request is the one that shows ci itself arrived.
    const ciOnly = await post({ ci: true });
    assert.equal(ciOnly.status, 200, JSON.stringify(ciOnly.body));
    assert.equal(ciOnly.body.manifest.default_permissions.checks, 'read');
    assert.equal(ciOnly.body.manifest.default_permissions.statuses, 'read');
    assert.deepEqual(ciOnly.body.manifest.default_events, []);
    assert.equal('hook_attributes' in ciOnly.body.manifest, false);
    assert.equal('actions' in ciOnly.body.manifest.default_permissions, false);
    assert.equal('organization_projects' in ciOnly.body.manifest.default_permissions, false);

    // org is read only when owner is omitted.
    const orgOnly = await post({ org: 'acme-org' });
    assert.equal(orgOnly.status, 200, JSON.stringify(orgOnly.body));
    assert.ok(orgOnly.body.action.startsWith('https://github.example/organizations/acme-org/settings/apps/new?state='));
    assert.equal((await post({ org: 'no/slash' })).body.error, 'invalid_org');
  });

  // GAP-431: a product asks for an agent's minimum permissions.
  it('declares the same permissions allowlist as the handler', () => {
    const schema = startSchema().properties!.permissions;
    assert.equal(schema.type, 'object');
    assert.equal(schema.additionalProperties, false);
    assert.equal(schema.maxProperties, 20);
    assert.deepEqual(Object.keys(schema.properties!).sort(), [...EXPLICIT_APP_PERMISSIONS].sort());
    for (const key of EXPLICIT_APP_PERMISSIONS) assert.deepEqual([...(schema.properties![key].enum ?? [])], ['read', 'write']);
    // GAP-442: repository administration may be granted explicitly; organization administration and the rest may not.
    assert.equal((EXPLICIT_APP_PERMISSIONS as readonly string[]).includes('administration'), true);
    for (const risky of ['secrets', 'members', 'organization_administration', 'organization_secrets', 'environments', 'repository_hooks', 'organization_hooks', 'security_events']) {
      assert.equal((EXPLICIT_APP_PERMISSIONS as readonly string[]).includes(risky), false, risky);
    }
  });

  it('an explicit permissions map replaces the derived permissions and always adds metadata read', async () => {
    const sent = await post({ permissions: { contents: 'read', pull_requests: 'write' } });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.deepEqual(sent.body.manifest.default_permissions, { contents: 'read', pull_requests: 'write', metadata: 'read' });
    assert.deepEqual(sent.body.manifest.default_events, []);
    assert.equal('hook_attributes' in sent.body.manifest, false);

    // metadata is always read, even when the caller asks for write.
    const meta = await post({ permissions: { metadata: 'write', issues: 'read' } });
    assert.equal(meta.status, 200, JSON.stringify(meta.body));
    assert.deepEqual(meta.body.manifest.default_permissions, { issues: 'read', metadata: 'read' });

    // Events and the webhook are still decided by the flags; checks and statuses are not forced in.
    const events = await post({ events: true, permissions: { contents: 'write' } });
    assert.equal(events.status, 200, JSON.stringify(events.body));
    assert.deepEqual(events.body.manifest.default_permissions, { contents: 'write', metadata: 'read' });
    assert.deepEqual(events.body.manifest.default_events, GITHUB_APP_EVENTS);
    assert.equal(events.body.manifest.hook_attributes.url, 'https://factory.example.com/api/v1/hooks/archie');

    assert.deepEqual(buildManifest('https://f.example', 'a', 'A', {}, undefined, { checks: 'read' }).default_permissions, { checks: 'read', metadata: 'read' });
  });

  it('refuses an unknown or high-risk permission, a bad level, a non-object, and too many entries with 400 invalid_permissions', async () => {
    for (const permissions of [
      { organization_administration: 'write' },
      { organization_administration: 'read' },
      { secrets: 'read' },
      { environments: 'write' },
      { members: 'read' },
      { organization_secrets: 'read' },
      { repository_hooks: 'write' },
      { organization_hooks: 'write' },
      { security_events: 'read' },
      { administration: 'admin' },
      { administration: 'write', secrets: 'write' },
      { not_a_permission: 'read' },
      { contents: 'admin' },
      { contents: true },
      ['contents'],
      'contents',
      null,
      Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`p${i}`, 'read'])),
    ]) {
      const res = await post({ permissions });
      assert.equal(res.status, 400, JSON.stringify(permissions));
      assert.equal(res.body.error, 'invalid_permissions');
      assert.equal(typeof res.body.message, 'string');
      assert.ok(res.body.message.length > 0);
    }
  });

  // GAP-442 (Dale, 2026-12-24): an admin may grant administration to an agent's own app, only by naming it.
  it('grants administration read or write only when listed, and notes the grant on the start ledger entry', async () => {
    const started = () => ledger.query({}).filter((e) => (e as any).action === 'GITHUB_APP_SETUP_STARTED').at(-1) as any;

    const write = await post({ permissions: { administration: 'write', contents: 'write', issues: 'write', organization_projects: 'write' } });
    assert.equal(write.status, 200, JSON.stringify(write.body));
    assert.deepEqual(write.body.manifest.default_permissions, { administration: 'write', contents: 'write', issues: 'write', organization_projects: 'write', metadata: 'read' });
    assert.equal(started().permissions, 'explicit');
    assert.equal(started().administration, true);
    assert.equal(JSON.stringify(started()).includes('"write"'), false, 'the ledger notes the grant, not the values');

    const read = await post({ permissions: { administration: 'read' } });
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.deepEqual(read.body.manifest.default_permissions, { administration: 'read', metadata: 'read' });
    assert.equal(started().administration, true);

    const without = await post({ permissions: { contents: 'read' } });
    assert.equal(without.status, 200, JSON.stringify(without.body));
    assert.equal(started().permissions, 'explicit');
    assert.equal('administration' in started(), false);

    // Never from skills or flags.
    const flags = await post({ events: true, projects: true, workflows: true, ci: true });
    assert.equal(flags.status, 200, JSON.stringify(flags.body));
    assert.equal('administration' in flags.body.manifest.default_permissions, false);
    assert.equal('administration' in started(), false);
    for (const needs of [{}, { events: true, projects: true, workflows: true, ci: true }]) {
      assert.equal('administration' in buildManifest('https://f.example', 'a', 'A', needs).default_permissions, false);
    }
  });

  it('without permissions the manifest is unchanged', async () => {
    const res = await post({});
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.manifest.default_permissions, { contents: 'write', pull_requests: 'write', issues: 'write', metadata: 'read' });
    assert.deepEqual(res.body.manifest.default_permissions, buildManifest('https://factory.example.com', 'archie', 'Archie').default_permissions);
  });

  it('lists the fields on generated OpenAPI and the start_github_app_flow MCP tool', async () => {
    const props = startSchema().properties!;
    const openApi = await fetch(`http://127.0.0.1:${port}/api/v1/openapi.json`, { headers: { authorization: `Bearer ${ADMIN}` } });
    assert.equal(openApi.status, 200);
    const doc = await openApi.json() as any;
    const published = doc.paths['/api/v1/keymaster/agents/{id}/github-app/start'].post.requestBody.content['application/json'].schema.properties;
    const mcpRes = await fetch(`http://127.0.0.1:${port}/api/v1/mcp/schema.json`, { headers: { authorization: `Bearer ${ADMIN}` } });
    assert.equal(mcpRes.status, 200);
    const catalog = await mcpRes.json() as { tools: Array<{ name: string; inputSchema: { properties?: Record<string, { type?: string; enum?: string[] }> } }> };
    const tool = catalog.tools.find((entry) => entry.name === 'start_github_app_flow');
    assert.ok(tool, 'start_github_app_flow is a named MCP tool');
    for (const field of Object.keys(props)) {
      assert.equal(published[field].description, props[field].description, `openapi ${field}`);
      assert.ok(tool.inputSchema.properties?.[field], `mcp ${field}`);
    }
    assert.deepEqual(published.ownerType.enum, ['org', 'user']);
    assert.deepEqual(tool.inputSchema.properties?.ownerType.enum, ['org', 'user']);
    assert.equal(published.notAStartField, undefined);
    assert.equal(tool.inputSchema.properties?.notAStartField, undefined);

    const generated = getOpenApiDocument() as any;
    const mcp = getMcpSchemaCatalog();
    assert.deepEqual(
      generated.paths['/api/v1/keymaster/agents/{id}/github-app/start'].post.requestBody.content['application/json'].schema.properties,
      published,
    );
    assert.deepEqual(mcp.tools.find((entry) => entry.name === 'start_github_app_flow')?.inputSchema, tool.inputSchema);
  });
});
