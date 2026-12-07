// #599: POST /token exchanges a presigned STS GetCallerIdentity for a 10-minute service token.
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MemoryLedger } from '@beercanlabs/factory-ledger';
import { bearerAuth, canonicalAccessResource, verifyAccessToken } from '@beercanlabs/factory-auth';
import { envProvider } from '@beercanlabs/factory-secrets-bind';
import { ApiKeyStore, ApprovalStore } from '@beercanlabs/factory-bouncer';
import { MemoryRunStore, noopRuntime, RunTokens } from '@beercanlabs/factory-property-manager';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { SpendTracker } from '@beercanlabs/factory-budget';
import { createFactoryServer, type FactoryState } from './app.js';
import { McpOAuthStore } from './mcp-oauth.js';
import {
  STS_SUBJECT_TOKEN_TYPE,
  TOKEN_EXCHANGE_GRANT,
  encodeSubjectToken,
  type PresignedStsRequest,
} from './workload-identity.js';

const ISSUER = 'https://auth.example.com';
const ADMIN = 'admin-workload-identity-token';
const ROLE = 'arn:aws:iam::123456789012:role/gatekeeper-ingress';
const ASSUMED = 'arn:aws:sts::123456789012:assumed-role/gatekeeper-ingress/ecs-task';
const PRIVATE_HOST = 'control-plane.factory.internal';

function amz(date = new Date()): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function presign(audience = ISSUER): PresignedStsRequest {
  return {
    method: 'POST',
    url: 'https://sts.us-east-1.amazonaws.com/',
    headers: {
      host: 'sts.us-east-1.amazonaws.com',
      'content-type': 'application/x-www-form-urlencoded',
      'x-amz-date': amz(),
      'x-factory-audience': audience,
      authorization:
        'AWS4-HMAC-SHA256 Credential=EXAMPLE/20261130/us-east-1/sts/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-factory-audience, Signature=abcdef',
    },
    body: 'Action=GetCallerIdentity&Version=2011-06-15',
  };
}

function stsXml(arn = ASSUMED): string {
  return `<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>${arn}</Arn></GetCallerIdentityResult></GetCallerIdentityResponse>`;
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return address.port;
}

async function close(server: http.Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function start(stsArn = ASSUMED) {
  const seen: PresignedStsRequest[] = [];
  const state: FactoryState = {
    agents: new Map(),
    ledger: new MemoryLedger(),
    auth: bearerAuth([{ name: 'admin', token: ADMIN, roles: ['admin'] }]),
    version: '0.1.0',
    providers: [envProvider({})],
    runtime: noopRuntime(),
    runs: new MemoryRunStore(),
    approvals: new ApprovalStore(),
    policies: new PolicyStore(),
    spend: new SpendTracker(),
    secretValues: new Set(),
    runTokens: new RunTokens('workload-identity-run-token-key-0123456789'),
    idleMs: 0,
    idleTimers: new Map(),
    asIssuer: ISSUER,
    keys: await ApiKeyStore.open(),
    mcpOAuthStore: await McpOAuthStore.open(),
    workloadStsFetch: async (request) => {
      seen.push(request);
      return { status: 200, body: stsXml(stsArn) };
    },
  };
  const server = createFactoryServer(state);
  const port = await listen(server);
  return { port, server, state, seen };
}

function post(
  port: number,
  path: string,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const payload = new URLSearchParams(fields).toString();
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          host: PRIVATE_HOST,
          'content-type': 'application/x-www-form-urlencoded',
          'content-length': Buffer.byteLength(payload),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk as Buffer));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString();
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) as Record<string, unknown> : {} });
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function exchangeFields(request = presign()): Record<string, string> {
  return {
    grant_type: TOKEN_EXCHANGE_GRANT,
    subject_token_type: STS_SUBJECT_TOKEN_TYPE,
    subject_token: encodeSubjectToken(request),
    resource: `${ISSUER}/api`,
  };
}

describe('workload identity token endpoint (#599)', () => {
  const previous = process.env.FACTORY_WORKLOAD_IDENTITIES;
  afterEach(() => {
    if (previous === undefined) delete process.env.FACTORY_WORKLOAD_IDENTITIES;
    else process.env.FACTORY_WORKLOAD_IDENTITIES = previous;
  });

  it('returns a 10-minute service token, forwards the presign to STS, and ledgers the role', async () => {
    process.env.FACTORY_WORKLOAD_IDENTITIES = JSON.stringify({ [ROLE]: 'gatekeeper-ingress' });
    const { port, server, state, seen } = await start();
    try {
      const res = await post(port, '/token', exchangeFields());
      assert.equal(res.status, 200);
      assert.equal(res.body.token_type, 'Bearer');
      assert.equal(res.body.expires_in, 600);
      assert.equal(res.body.issued_token_type, 'urn:ietf:params:oauth:token-type:access_token');
      assert.equal(typeof res.body.access_token, 'string');
      assert.equal(seen.length, 1);
      assert.equal(seen[0]?.url, 'https://sts.us-east-1.amazonaws.com/');
      assert.equal(seen[0]?.headers['x-factory-audience'], ISSUER);
      const verdict = await verifyAccessToken(String(res.body.access_token), {
        keys: state.asKeys!,
        issuers: [ISSUER],
        audience: canonicalAccessResource(ISSUER, 'api'),
      });
      assert.equal(verdict.ok, true);
      if (verdict.ok) {
        assert.equal(verdict.token.sub, 'service:gatekeeper-ingress');
        assert.deepEqual(verdict.token.audiences, [canonicalAccessResource(ISSUER, 'api')]);
      }
      const row = state.ledger.query({}).find((event) => event.action === 'WORKLOAD_TOKEN_ISSUED');
      assert.ok(row);
      assert.equal(row?.actor, 'service:gatekeeper-ingress');
      assert.equal(row?.subject, ROLE);
      assert.equal(JSON.stringify(row).includes(String(res.body.access_token)), false);

      const alias = await post(port, '/api/v1/auth/oauth/token', exchangeFields());
      assert.equal(alias.status, 200);
    } finally {
      await close(server);
    }
  });

  it('refuses the grant through Cloudflare or on a public hostname', async () => {
    process.env.FACTORY_WORKLOAD_IDENTITIES = JSON.stringify({ [ROLE]: 'gatekeeper-ingress' });
    const { port, server, state, seen } = await start();
    try {
      const cloudflare = await post(port, '/token', exchangeFields(), { 'cf-connecting-ip': '203.0.113.10' });
      assert.equal(cloudflare.status, 400);
      assert.equal(cloudflare.body.error, 'unsupported_grant_type');
      const pub = await post(port, '/token', exchangeFields(), { host: 'auth.example.com' });
      assert.equal(pub.status, 400);
      assert.equal(pub.body.error, 'unsupported_grant_type');
      assert.equal(seen.length, 0);
      assert.equal(state.ledger.query({}).some((event) => event.action === 'WORKLOAD_TOKEN_ISSUED'), false);
    } finally {
      await close(server);
    }
  });

  it('does not advertise the grant in public AS metadata, and OpenAPI lists it without an MCP tool', async () => {
    const { port, server } = await start();
    try {
      const discovery = await new Promise<{ status: number; body: { grant_types_supported?: string[] } }>((resolve, reject) => {
        http.get({ hostname: '127.0.0.1', port, path: '/.well-known/oauth-authorization-server', headers: { host: PRIVATE_HOST } }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk) => chunks.push(chunk as Buffer));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString()) }));
        }).on('error', reject);
      });
      assert.equal(discovery.status, 200);
      const grants = discovery.body.grant_types_supported ?? [];
      assert.ok(grants.includes('authorization_code'));
      assert.ok(grants.includes('refresh_token'));
      assert.ok(grants.includes('urn:ietf:params:oauth:grant-type:device_code'));
      assert.equal(grants.includes(TOKEN_EXCHANGE_GRANT), false);

      const openapi = await new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
        http.get(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/v1/openapi.json',
            headers: { host: PRIVATE_HOST, authorization: `Bearer ${ADMIN}` },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk) => chunks.push(chunk as Buffer));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString()) }));
          },
        ).on('error', reject);
      });
      assert.equal(openapi.status, 200);
      const paths = openapi.body.paths as Record<string, { post?: Record<string, unknown> }>;
      const token = paths['/token']?.post;
      assert.equal(token?.operationId, 'post_oauth_token');
      assert.equal(token?.['x-mcp-exposure'], 'internal');
      const schema = (token?.requestBody as { content: { 'application/json': { schema: { properties: Record<string, { enum?: string[] }> } } } }).content['application/json'].schema;
      assert.ok(schema.properties.grant_type.enum?.includes(TOKEN_EXCHANGE_GRANT));
      assert.deepEqual(schema.properties.subject_token_type.enum, [STS_SUBJECT_TOKEN_TYPE]);
      assert.equal(typeof schema.properties.subject_token, 'object');
      assert.equal(paths['/api/v1/auth/oauth/token']?.post?.operationId, 'post_oauth_token_api');

      const mcp = await new Promise<{ status: number; body: { tools: { name: string; _meta?: { operationId?: string } }[] } }>((resolve, reject) => {
        http.get(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/v1/mcp/schema.json',
            headers: { host: PRIVATE_HOST, authorization: `Bearer ${ADMIN}` },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk) => chunks.push(chunk as Buffer));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString()) }));
          },
        ).on('error', reject);
      });
      assert.equal(mcp.status, 200);
      assert.equal(mcp.body.tools.some((tool) => tool._meta?.operationId === 'post_oauth_token' || tool.name.includes('token_exchange')), false);
    } finally {
      await close(server);
    }
  });
});
