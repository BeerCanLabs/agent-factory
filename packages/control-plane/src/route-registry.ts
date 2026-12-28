// DESIGN_AUTHORITY.md §6.15 (Bouncer), plans/factory-auth.md (D4, D18, D22, S14), plans/headless-neck.md (TSK-336, CL11)
import { PRIVILEGES, type Privilege } from '@beercanlabs/factory-bouncer';
import {
  type OperationContract,
  type OpenApiDocument,
  type McpSchemaCatalog,
  MCP_EXPOSURE_CLASSES,
  MCP_TOOLSETS,
  buildOpenApiDocument,
  buildMcpSchemaCatalog,
  validateOperationContract,
  derivePathParamsSchema,
  jsonSchema,
  type JsonSchemaObject,
} from '@beercanlabs/factory-contract';

/**
 * Valid route protection mechanisms for routes not guarded by standard Bouncer privileges.
 * (plans/factory-auth.md D18, D22, S14).
 */
export const ROUTE_PROTECTION_MECHANISMS = [
  'login-page',
  'oauth-state-pkce',
  'webhook-hmac',
  'run-token',
  'identity-probe',
  'transitional',
  'oauth-metadata',
  'oauth-client-registration',
  'oauth-authorize-consent',
  'oauth-token-pkce',
  'bootstrap-token',
  'setup-session',
  // §6.20 (TSK-514): a read that only lists what the public site already serves (add-on names, paths and ports).
  'public-discovery',
] as const;

export type RouteProtectionMechanism = (typeof ROUTE_PROTECTION_MECHANISMS)[number];

export interface RouteException {
  readonly id: string;
  readonly protection: RouteProtectionMechanism;
  readonly rationale: string;
  /**
   * For transitional entries, the exact retiring story ID that will tighten or remove it
   * (e.g. 'S12', 'S16', 'S17').
   */
  readonly retiringStory?: string;
  /**
   * For forward-declared planned entries (e.g. 'S12' for login page).
   */
  readonly plannedIn?: string;
}

/**
 * Single typed ROUTE_EXCEPTIONS registry naming all non-Bouncer-privilege routes and
 * their protection mechanisms.
 */
export const ROUTE_EXCEPTIONS = {
  'addon-routes': {
    id: 'addon-routes',
    protection: 'public-discovery',
    rationale: 'The console reads which add-on services to proxy at /<name> before anyone signs in; it lists only names, paths and ports, never settings or addresses (§6.20 AS3, TSK-514)',
  },
  'webhook-hooks': {
    id: 'webhook-hooks',
    protection: 'webhook-hmac',
    rationale: 'Generic agent webhook endpoint verified fail-closed via HMAC signature against the agent cartridge secret, or for a config-only agent the signing secret of its configured trigger or its own GitHub App webhook secret (D18, D22, S15, GAP-258, GAP-555)',
  },
  'authz-check': {
    id: 'authz-check',
    protection: 'identity-probe',
    rationale: 'Side-effect-free authorization preflight for any verified principal; answers only for the caller (R5, R7, S3)',
  },
  'grants-scoped-list': {
    id: 'grants-scoped-list',
    protection: 'transitional',
    rationale: 'Grant list/create/revoke authorize per scope inside the handler (admin via grants.manage, or content-owner / accountable-lead on their own item, D10, D24, S3); S4 moves this into single Bouncer enforcement',
    retiringStory: 'S4',
  },
  'grants-scoped-create': {
    id: 'grants-scoped-create',
    protection: 'transitional',
    rationale: 'Grant list/create/revoke authorize per scope inside the handler (admin via grants.manage, or content-owner / accountable-lead on their own item, D10, D24, S3); S4 moves this into single Bouncer enforcement',
    retiringStory: 'S4',
  },
  'grants-scoped-revoke': {
    id: 'grants-scoped-revoke',
    protection: 'transitional',
    rationale: 'Grant list/create/revoke authorize per scope inside the handler (admin via grants.manage, or content-owner / accountable-lead on their own item, D10, D24, S3); S4 moves this into single Bouncer enforcement',
    retiringStory: 'S4',
  },
  'keys-self-list': {
    id: 'keys-self-list',
    protection: 'transitional',
    rationale: 'API key management authorizes in the handler: a signed-in person manages keys they own, an admin any key and service keys; API-key callers are refused (D10, D14, S5); S4 moves this into single Bouncer enforcement',
    retiringStory: 'S4',
  },
  'keys-self-create': {
    id: 'keys-self-create',
    protection: 'transitional',
    rationale: 'API key management authorizes in the handler: a signed-in person manages keys they own, an admin any key and service keys; API-key callers are refused (D10, D14, S5); S4 moves this into single Bouncer enforcement',
    retiringStory: 'S4',
  },
  'keys-self-rotate': {
    id: 'keys-self-rotate',
    protection: 'transitional',
    rationale: 'API key management authorizes in the handler: a signed-in person manages keys they own, an admin any key and service keys; API-key callers are refused (D10, D14, S5); S4 moves this into single Bouncer enforcement',
    retiringStory: 'S4',
  },
  'keys-self-revoke': {
    id: 'keys-self-revoke',
    protection: 'transitional',
    rationale: 'API key management authorizes in the handler: a signed-in person manages keys they own, an admin any key and service keys; API-key callers are refused (D10, D14, S5); S4 moves this into single Bouncer enforcement',
    retiringStory: 'S4',
  },
  'agent-transfer-read': {
    id: 'agent-transfer-read',
    protection: 'transitional',
    rationale: 'Two-phase ownership transfer (D15, D23, S3b) authorizes per party inside the handler: start by the active content-owner or admin, accept by the recipient (admin via act-as), decline by recipient or admin, cancel by the read-only outgoing owner or admin, read by any of those; S4 moves this into single Bouncer enforcement',
    retiringStory: 'S4',
  },
  'agent-transfer-start': {
    id: 'agent-transfer-start',
    protection: 'transitional',
    rationale: 'Two-phase ownership transfer (D15, D23, S3b) authorizes per party inside the handler: start by the active content-owner or admin, accept by the recipient (admin via act-as), decline by recipient or admin, cancel by the read-only outgoing owner or admin, read by any of those; S4 moves this into single Bouncer enforcement',
    retiringStory: 'S4',
  },
  'agent-transfer-accept': {
    id: 'agent-transfer-accept',
    protection: 'transitional',
    rationale: 'Two-phase ownership transfer (D15, D23, S3b) authorizes per party inside the handler: start by the active content-owner or admin, accept by the recipient (admin via act-as), decline by recipient or admin, cancel by the read-only outgoing owner or admin, read by any of those; S4 moves this into single Bouncer enforcement',
    retiringStory: 'S4',
  },
  'agent-transfer-decline': {
    id: 'agent-transfer-decline',
    protection: 'transitional',
    rationale: 'Two-phase ownership transfer (D15, D23, S3b) authorizes per party inside the handler: start by the active content-owner or admin, accept by the recipient (admin via act-as), decline by recipient or admin, cancel by the read-only outgoing owner or admin, read by any of those; S4 moves this into single Bouncer enforcement',
    retiringStory: 'S4',
  },
  'agent-transfer-cancel': {
    id: 'agent-transfer-cancel',
    protection: 'transitional',
    rationale: 'Two-phase ownership transfer (D15, D23, S3b) authorizes per party inside the handler: start by the active content-owner or admin, accept by the recipient (admin via act-as), decline by recipient or admin, cancel by the read-only outgoing owner or admin, read by any of those; S4 moves this into single Bouncer enforcement',
    retiringStory: 'S4',
  },
  'skill-transfer-read': {
    id: 'skill-transfer-read',
    protection: 'transitional',
    rationale: 'Two-phase ownership transfer (D15, D23, S3b) authorizes per party inside the handler: start by the active content-owner or admin, accept by the recipient (admin via act-as), decline by recipient or admin, cancel by the read-only outgoing owner or admin, read by any of those; S4 moves this into single Bouncer enforcement',
    retiringStory: 'S4',
  },
  'skill-transfer-decline': {
    id: 'skill-transfer-decline',
    protection: 'transitional',
    rationale: 'Two-phase ownership transfer (D15, D23, S3b) authorizes per party inside the handler: start by the active content-owner or admin, accept by the recipient (admin via act-as), decline by recipient or admin, cancel by the read-only outgoing owner or admin, read by any of those; S4 moves this into single Bouncer enforcement',
    retiringStory: 'S4',
  },
  'setup-status': {
    id: 'setup-status',
    protection: 'identity-probe',
    rationale: 'Setup completion and break-glass alert for any verified principal; read-only, names no secrets (R11, D16, S6)',
  },
  'setup-bootstrap': {
    id: 'setup-bootstrap',
    protection: 'bootstrap-token',
    rationale: 'First-admin setup (#865): the installer\'s one-time bootstrap token is the credential. Only its SHA-256 and an expiry are in the deployment; the token works once (a ledger row), before it expires, and only while no active human admin exists. Wrong tokens are rate limited; the route is a 404 when no token is configured. It returns no credential, so the admin then signs in at the login page',
  },
  'setup-state': {
    id: 'setup-state',
    protection: 'login-page',
    rationale: 'First-run setup (#940): whether this deployment is unconfigured, mid-setup or locked, and whether a recovery code is waiting, so the console knows to show the welcome page or the login page. Anonymous like the login page; names no provider, admin, secret or address',
  },
  'setup-claim': {
    id: 'setup-claim',
    protection: 'bootstrap-token',
    rationale: 'First-run setup (#940): the one-time setup code from the cloud secret store (#939) is the credential. It is compared by SHA-256 in constant time, burned on use (a ledger row), refused after expiry, and rate limited per factory and per address. Once setup is locked only a code issued after the lock opens it (recovery). It returns a setup session cookie, never a factory session',
  },
  'setup-session': {
    id: 'setup-session',
    protection: 'setup-session',
    rationale: 'First-run setup (#940): the setup session cookie from a claimed setup code (HttpOnly, SameSite=Strict, Path=/api/v1/setup, 30 minutes idle and 2 hours absolute). It grants only the setup routes, never any other factory route',
  },
  'health-probe': {
    id: 'health-probe',
    protection: 'identity-probe',
    rationale: 'Health for any verified principal (session or machine key, e.g. a health-probe key); 401 otherwise. Load balancers use the private FACTORY_INTERNAL_HEALTH_PORT listener (R17, D18, D22, S16). The console host answers anonymous probes with liveness only (`{"status":"ok"}`, no service or version) until its ALB target groups move to FACTORY_CONSOLE_INTERNAL_HEALTH_PORT (front-door Phase 0)',
  },
  'readiness-read': {
    id: 'readiness-read',
    protection: 'identity-probe',
    rationale: 'Readiness rows (what is left before the factory works) for any verified principal; read-only from stored state, no model call, rows carry no secret, 401 otherwise (#1163)',
  },
  'docs-lookup-read': {
    id: 'docs-lookup-read',
    protection: 'identity-probe',
    rationale: 'Read-only lookup over a fixed allow-list of bundled repo docs for any verified principal; no outside fetch, output capped and framed as untrusted data, 401 otherwise (#1215)',
  },
  'identity-whoami': {
    id: 'identity-whoami',
    protection: 'identity-probe',
    rationale: 'Identity probe returning authenticated actor and roles for any verified principal without requiring specific Bouncer privilege (D6, D18)',
  },
  'topology-read': {
    id: 'topology-read',
    protection: 'identity-probe',
    rationale: 'Overworld topology (buildings, state rules, stations) for any verified principal without a specific Bouncer privilege; read-only, names no secrets, 401 otherwise (#638, GAP-296)',
  },
  'webhook-github': {
    id: 'webhook-github',
    protection: 'webhook-hmac',
    rationale: 'GitHub release webhook verified fail-closed via X-Hub-Signature-256 HMAC-SHA256 signature against platform secret (D22, GAP-211, S15)',
  },
  'oauth-connections-callback': {
    id: 'oauth-connections-callback',
    protection: 'oauth-state-pkce',
    rationale: 'OAuth user connection redirect protected by HMAC-signed one-time state token and PKCE code exchange (D18, D22)',
  },
  'oauth-github-app-callback': {
    id: 'oauth-github-app-callback',
    protection: 'oauth-state-pkce',
    rationale: 'GitHub App manifest callback protected by HMAC-signed one-time state nonce (D18, D22)',
  },
  'run-token': {
    id: 'run-token',
    protection: 'run-token',
    rationale: 'Agent runtime endpoint authenticated by a run token minted at container start (D18, SV2). Default is HS256 over FACTORY_RUN_TOKEN_KEY. FACTORY_RUN_TOKEN_ALG=ES256 (off unless set) mints an AS-signed JWT (kid, iss, aud agent-factory:run, sub = run id, 6 h) verified via the public JWKS, and from then on accepts only that kind (#601). Egress verification of the AS token is #764 and must land before the flag is turned on.',
  },
  'ui-session': {
    id: 'ui-session',
    protection: 'identity-probe',
    rationale: 'Web UI HTML only for a verified principal (session, key or token); others are redirected to /login (D22, S12)',
  },
  'login-start': {
    id: 'login-start',
    protection: 'login-page',
    rationale: 'Begins sign-in with a configured IdP: mints a one-time state and PKCE challenge and redirects; reveals nothing (D19, S12)',
  },
  'login-callback': {
    id: 'login-callback',
    protection: 'oauth-state-pkce',
    rationale: 'IdP redirect accepted only with a live one-time state bound to that IdP; code exchanged with the PKCE verifier; email_verified required (R13, D18, S12)',
  },
  'login-cli-token': {
    id: 'login-cli-token',
    protection: 'oauth-state-pkce',
    rationale: "CLI loopback exchange: a one-time code minted after a verified browser sign-in plus the CLI PKCE verifier yields the person's own cli key (S13)",
  },
  'logout': {
    id: 'logout',
    protection: 'login-page',
    rationale: "Ends the caller's own session and clears the cookie; a cookie from another origin is refused; without a session it only clears the cookie (S12)",
  },
  'bff-browser-token': {
    id: 'bff-browser-token',
    protection: 'login-page',
    rationale: 'Exchanges the caller\'s own factory session for a short-lived access token. The refresh token stays on the server. No privileged factory credential is accepted or returned (#623, front-door §5.3).',
  },
  'login-page': {
    id: 'login-page',
    protection: 'login-page',
    rationale: 'Login page HTML served without credentials at `/` to unauthenticated browsers; names no status (D18, D19, S16; full flow S12)',
  },
  'schema-openapi': {
    id: 'schema-openapi',
    protection: 'identity-probe',
    rationale: 'OpenAPI 3.1.0 specification export for any verified principal; unauthenticated callers get 401 (CL11, GAP-249)',
  },
  'schema-mcp': {
    id: 'schema-mcp',
    protection: 'identity-probe',
    rationale: 'MCP tools schema catalog export for any verified principal; unauthenticated callers get 401 (CL11, GAP-249)',
  },
  'oauth-protected-resource-metadata': {
    id: 'oauth-protected-resource-metadata',
    protection: 'oauth-metadata',
    rationale: 'RFC 9728 OAuth 2.0 Protected Resource Metadata for resource discovery (RFC 9728, TSK-339)',
  },
  'oauth-authorization-server-metadata': {
    id: 'oauth-authorization-server-metadata',
    protection: 'oauth-metadata',
    rationale: 'RFC 8414 OAuth 2.0 Authorization Server Metadata for AS discovery (RFC 8414, TSK-339)',
  },
  'oauth-openid-configuration': {
    id: 'oauth-openid-configuration',
    protection: 'oauth-metadata',
    rationale: 'OpenID Connect Discovery 1.0 document for the factory authorization server (front-door Phase 1 Slice 1)',
  },
  'oauth-jwks': {
    id: 'oauth-jwks',
    protection: 'oauth-metadata',
    rationale: 'Public JWK set (RFC 7517) for the factory authorization server signing keys (front-door Phase 1 Slice 1)',
  },
  'oauth-client-registration': {
    id: 'oauth-client-registration',
    protection: 'oauth-client-registration',
    rationale: 'RFC 7591 Dynamic Client Registration endpoint, rate-limited per IP (RFC 7591, TSK-339)',
  },
  'oauth-authorize': {
    id: 'oauth-authorize',
    protection: 'oauth-authorize-consent',
    rationale: 'OAuth 2.1 authorization endpoint with PKCE and mandatory per-client consent screen (RFC 6749, RFC 7636, TSK-339). The first-party console BFF (#597) starts here when FACTORY_CONSOLE_BEARER=1.',
  },
  'oauth-token': {
    id: 'oauth-token',
    protection: 'oauth-token-pkce',
    rationale: 'OAuth 2.1 token endpoint with PKCE verification, refresh token rotation, and the RFC 8628 device_code grant (RFC 6749, RFC 7636, TSK-339). The first-party console BFF (#597) exchanges and refreshes here and does not return either token to the browser.',
  },
  'oauth-device-authorization': {
    id: 'oauth-device-authorization',
    protection: 'oauth-token-pkce',
    rationale: 'RFC 8628 device authorization for a registered public client. Unauthenticated like the token endpoint, rate-limited per IP, and device and user codes are stored only as hashes (D-4).',
  },
  'oauth-revoke': {
    id: 'oauth-revoke',
    protection: 'oauth-token-pkce',
    rationale: 'RFC 7009 token revocation endpoint (RFC 7009, TSK-339). The first-party console BFF (#597) revokes its refresh family here on sign-out.',
  },
  'oauth-consents-list': {
    id: 'oauth-consents-list',
    protection: 'transitional',
    rationale: 'User lists their own active connected MCP OAuth clients; admin may inspect any; API keys cannot manage consents (D14, TSK-339)',
    retiringStory: 'S4',
  },
  'oauth-consents-revoke': {
    id: 'oauth-consents-revoke',
    protection: 'transitional',
    rationale: 'User revokes an active connected MCP OAuth client; admin may revoke any; API keys cannot manage consents (D14, TSK-339)',
    retiringStory: 'S4',
  },
  'oauth-client-admin-list': {
    id: 'oauth-client-admin-list',
    protection: 'transitional',
    rationale: 'An admin lists registered OAuth clients (D-2, #653). Session-cookie only; API keys cannot.',
    retiringStory: 'S4',
  },
  'oauth-client-admin': {
    id: 'oauth-client-admin',
    protection: 'transitional',
    rationale: 'An admin registers a first-party client or blocks a client (D-2, #565, #653). API keys cannot. Third-party registration stays on DCR.',
    retiringStory: 'S4',
  },
  'oauth-client-admin-patch': {
    id: 'oauth-client-admin-patch',
    protection: 'transitional',
    rationale: 'An admin toggles firstParty or blocked on an existing OAuth client without altering redirectUris (D-2, #653). API keys cannot.',
    retiringStory: 'S4',
  },
  'oauth-client-admin-delete': {
    id: 'oauth-client-admin-delete',
    protection: 'transitional',
    rationale: 'An admin deletes a registered OAuth client and the consents and refresh families it was issued (D-2, #595). Session-cookie only; API keys cannot. A head seeded from FACTORY_FACTORY_ORIGIN is refused.',
    retiringStory: 'S4',
  },
  'account-sessions-list': {
    id: 'account-sessions-list',
    protection: 'transitional',
    rationale: 'A signed-in person lists their own browser sessions (D-4, #564). An admin may pass owner=. API keys cannot.',
    retiringStory: 'S4',
  },
  'account-sessions-revoke': {
    id: 'account-sessions-revoke',
    protection: 'transitional',
    rationale: 'A signed-in person revokes one of their own browser sessions and its refresh families (D-4, #564). An admin may pass owner=. API keys cannot.',
    retiringStory: 'S4',
  },
  'account-refresh-families-list': {
    id: 'account-refresh-families-list',
    protection: 'transitional',
    rationale: 'A signed-in person lists their own refresh-token families (D-4, #564). An admin may pass owner=. API keys cannot.',
    retiringStory: 'S4',
  },
  'account-refresh-families-revoke': {
    id: 'account-refresh-families-revoke',
    protection: 'transitional',
    rationale: 'A signed-in person revokes one of their own refresh-token families (D-4, #564). An admin may pass owner=. API keys cannot.',
    retiringStory: 'S4',
  },
} as const satisfies Record<string, RouteException>;

export type RouteExceptionId = keyof typeof ROUTE_EXCEPTIONS;

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';

export type ControlPlaneRoute = OperationContract &
  (
    | {
        readonly method: HttpMethod;
        readonly pattern: string;
        readonly privilege: Privilege | readonly Privilege[];
        readonly exception?: never;
        readonly description?: string;
      }
    | {
        readonly method: HttpMethod;
        readonly pattern: string;
        readonly privilege?: never;
        readonly exception: RouteExceptionId;
        readonly description?: string;
      }
  );

/**
 * Converts a REST-style route pattern (e.g. '/api/v1/agents/:id/policy') into a matching RegExp.
 */
export function pathToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/:[a-zA-Z0-9_]+/g, '[^/]+');
  return new RegExp(`^${escaped}$`);
}

/**
 * Declarative CONTROL_PLANE_ROUTES operations and privilege table covering every HTTP route handled by the control plane.
 * Generated and validated from @beercanlabs/factory-contract declarative operations registry (CL11).
 */
// Reusable Response Schemas
const SuccessResponseSchema: JsonSchemaObject = jsonSchema.object({
  ok: jsonSchema.boolean({ description: 'Operation execution status' }),
});

// §6.20 (TSK-514): add-on services.
const AddonRecordResponseSchema: JsonSchemaObject = jsonSchema.object({
  name: jsonSchema.string({ description: 'Add-on name; its path is /<name>' }),
  path: jsonSchema.string({ description: 'Path on the factory host' }),
  image: jsonSchema.string({ description: 'Image pinned by digest' }),
  state: jsonSchema.string({ description: 'starting, running or failed' }),
  revision: jsonSchema.number({ description: 'Bumped on every install or upgrade' }),
});
const AddonInstallBodySchema: JsonSchemaObject = jsonSchema.object({
  image: jsonSchema.string({ description: '<repository>@sha256:<digest>' }),
});
const AddonListResponseSchema: JsonSchemaObject = jsonSchema.object({
  items: jsonSchema.array(AddonRecordResponseSchema),
});
const AddonRoutesResponseSchema: JsonSchemaObject = jsonSchema.object({
  routes: jsonSchema.array(jsonSchema.object({ name: jsonSchema.string({ description: 'Add-on name' }), path: jsonSchema.string({ description: 'Path' }), port: jsonSchema.number({ description: 'Container port' }) })),
});

const PurgeAgentResponseSchema: JsonSchemaObject = jsonSchema.object({
  ok: jsonSchema.boolean({ description: 'Operation execution status' }),
  id: jsonSchema.string({ description: 'Agent identifier' }),
  action: jsonSchema.string({ description: 'Purge action outcome' }),
  teardown: jsonSchema.object({
    deletedRoles: jsonSchema.array(jsonSchema.string({ description: 'Deleted IAM role name' })),
    deregisteredTaskDefinitions: jsonSchema.array(jsonSchema.string({ description: 'Deregistered task definition ARN' })),
    deletedImageTags: jsonSchema.array(jsonSchema.string({ description: 'Deleted ECR image tag' })),
  }, { description: 'Teardown results for cloud resources' }),
});

const AgentRecordResponseSchema: JsonSchemaObject = jsonSchema.object({
  id: jsonSchema.string({ description: 'Agent identifier' }),
  name: jsonSchema.string({ description: 'Agent display name' }),
  role: jsonSchema.string({ description: 'Agent role' }),
  state: jsonSchema.string({ description: 'Lifecycle state' }),
  model: jsonSchema.string({ description: 'Default AI model' }),
});

const RunRecordResponseSchema: JsonSchemaObject = jsonSchema.object({
  runId: jsonSchema.string({ description: 'Run unique identifier' }),
  agentId: jsonSchema.string({ description: 'Target agent ID' }),
  state: jsonSchema.string({ description: 'Run state' }),
});

const RunLogLineSchema: JsonSchemaObject = jsonSchema.object({
  ts: jsonSchema.string({ description: 'ISO-8601 timestamp' }),
  message: jsonSchema.string({ description: 'Line text; secrets become [REDACTED]' }),
}, { required: ['ts', 'message'] });

const RunLogsResponseSchema: JsonSchemaObject = jsonSchema.object({
  lines: jsonSchema.array(RunLogLineSchema),
  nextCursor: jsonSchema.string({ description: 'Next page, if any' }),
}, { required: ['lines'] });

const AgentBuildSummarySchema: JsonSchemaObject = jsonSchema.object({
  buildId: jsonSchema.string({ description: 'Provider image build identifier' }),
  commit: jsonSchema.string({ description: '40-char commit SHA built' }),
  startedAt: jsonSchema.string({ description: 'ISO-8601 build start timestamp' }),
  endedAt: jsonSchema.string({ description: 'ISO-8601 build completion timestamp' }),
  status: jsonSchema.string({ description: 'Provider build status' }),
  phase: jsonSchema.string({ description: 'Current or failed build phase' }),
}, { required: ['buildId', 'commit', 'startedAt', 'status'] });

const AgentBuildsResponseSchema: JsonSchemaObject = jsonSchema.object({
  agentId: jsonSchema.string({ description: 'Agent identifier' }),
  builds: jsonSchema.array(AgentBuildSummarySchema),
}, { required: ['agentId', 'builds'] });

const AgentBuildDetailResponseSchema: JsonSchemaObject = jsonSchema.object({
  buildId: jsonSchema.string({ description: 'Provider image build identifier' }),
  commit: jsonSchema.string({ description: '40-char commit SHA built' }),
  startedAt: jsonSchema.string({ description: 'ISO-8601 build start timestamp' }),
  endedAt: jsonSchema.string({ description: 'ISO-8601 build completion timestamp' }),
  status: jsonSchema.string({ description: 'Current provider build status' }),
  phase: jsonSchema.string({ description: 'Current or failed build phase' }),
  lines: jsonSchema.array(RunLogLineSchema),
}, { required: ['buildId', 'commit', 'startedAt', 'status', 'lines'] });

const AgentIdentityStatusResponseSchema: JsonSchemaObject = jsonSchema.object({
  identity: jsonSchema.string({ description: 'Cloud IAM role ARN or identity identifier' }),
  exists: jsonSchema.boolean({ description: 'Whether the identity currently exists in the cloud provider' }),
  boundaryAttached: jsonSchema.boolean({ description: 'Whether the expected permissions boundary is attached' }),
  expectedPolicyMatches: jsonSchema.boolean({ description: 'Whether live inline/managed policies match the least-privilege factory policy' }),
  directModelPolicies: jsonSchema.array(jsonSchema.string({ description: 'Direct model policy names still present' })),
  detail: jsonSchema.string({ description: 'Human-readable drift details, if any' }),
}, { required: ['identity', 'exists', 'boundaryAttached', 'expectedPolicyMatches'] });

const AgentIdentityReconcileBodySchema: JsonSchemaObject = jsonSchema.object({
  narrow: jsonSchema.boolean({ description: 'Narrow mind access to match the active task definition (default true)' }),
});

const AgentIdentityReconcileResponseSchema: JsonSchemaObject = jsonSchema.object({
  role: jsonSchema.string({ description: 'Reconciled role or identity identifier' }),
  outcome: jsonSchema.string({ enum: ['updated', 'no-role', 'mismatch', 'not-narrowed'], description: 'Reconciliation outcome' }),
  revoked: jsonSchema.array(jsonSchema.string({ description: 'Revoked direct model policy names' })),
  detail: jsonSchema.string({ description: 'Additional reconciliation note, if any' }),
}, { required: ['outcome', 'revoked'] });

const ScheduleRecordResponseSchema: JsonSchemaObject = jsonSchema.object({
  id: jsonSchema.string({ description: 'Schedule identifier' }),
  agentId: jsonSchema.string({ description: 'Target agent ID' }),
  cron: jsonSchema.string({ description: 'Cron schedule expression' }),
  prompt: jsonSchema.string({ description: 'Task prompt' }),
  enabled: jsonSchema.boolean({ description: 'Schedule enabled status' }),
});

const ScheduleRunNowResponseSchema: JsonSchemaObject = jsonSchema.object({
  runId: jsonSchema.string({ description: 'Run started by firing this schedule once now' }),
}, { required: ['runId'] });

const PrincipalRecordResponseSchema: JsonSchemaObject = jsonSchema.object({
  principal: jsonSchema.object({
    id: jsonSchema.string({ description: 'Principal ID' }),
    displayName: jsonSchema.string({ description: 'Display name' }),
    emails: jsonSchema.array(jsonSchema.string(), { description: 'Associated emails' }),
  }),
});

const GrantRecordResponseSchema: JsonSchemaObject = jsonSchema.object({
  grant: jsonSchema.object({
    id: jsonSchema.string({ description: 'Grant identifier' }),
    subject: jsonSchema.string({ description: 'Principal or group ID' }),
    role: jsonSchema.string({ description: 'Role name' }),
    scope: jsonSchema.object({
      kind: jsonSchema.string({ description: 'Scope kind' }),
      id: jsonSchema.string({ description: 'Scope entity ID' }),
    }),
  }),
});

const SubmissionRecordResponseSchema: JsonSchemaObject = jsonSchema.object({
  id: jsonSchema.string({ description: 'Submission ID' }),
  kind: jsonSchema.string({ description: 'Submission kind' }),
  status: jsonSchema.string({ description: 'Submission status' }),
});

const SystemRecordResponseSchema: JsonSchemaObject = jsonSchema.object({
  system: jsonSchema.object({
    id: jsonSchema.string({ description: 'System identifier' }),
    name: jsonSchema.string({ description: 'System display name' }),
    upstream: jsonSchema.string({ description: 'Upstream URL' }),
  }),
});

const GroupRecordResponseSchema: JsonSchemaObject = jsonSchema.object({
  group: jsonSchema.object({
    id: jsonSchema.string({ description: 'Group identifier' }),
    name: jsonSchema.string({ description: 'Group display name' }),
    members: jsonSchema.array(jsonSchema.string(), { description: 'Member principal IDs' }),
  }),
});

const SubagentRecordResponseSchema: JsonSchemaObject = jsonSchema.object({
  id: jsonSchema.string({ description: 'Subagent identifier' }),
  name: jsonSchema.string({ description: 'Subagent display name' }),
  description: jsonSchema.string({ description: 'Task specialization' }),
});

const ApiKeyRecordResponseSchema: JsonSchemaObject = jsonSchema.object({
  key: jsonSchema.object({
    id: jsonSchema.string({ description: 'API key ID' }),
    name: jsonSchema.string({ description: 'Label' }),
    prefix: jsonSchema.string({ description: 'Key prefix (fk_...)' }),
  }),
  secret: jsonSchema.string({ description: 'Full API key plaintext (only returned once at creation/rotation)' }),
});

const CredentialSetResponseSchema: JsonSchemaObject = jsonSchema.object({
  agentId: jsonSchema.string({ description: 'Agent identifier' }),
  name: jsonSchema.string({ description: 'Credential name' }),
  status: jsonSchema.string({ description: 'Credential status' }),
});

const TransferResponseSchema: JsonSchemaObject = jsonSchema.object({
  scope: jsonSchema.object({
    kind: jsonSchema.string({ description: 'Entity kind' }),
    id: jsonSchema.string({ description: 'Entity ID' }),
  }),
  action: jsonSchema.string({ description: 'Transfer action' }),
  owner: jsonSchema.string({ description: 'New or current owner' }),
});

const ConversationTurnResponseSchema: JsonSchemaObject = jsonSchema.object({
  turnId: jsonSchema.string({ description: 'Turn unique identifier' }),
  status: jsonSchema.string({ description: 'Delivery status (queued or answered)' }),
  reply: jsonSchema.string({ description: 'Immediate reply text if available' }),
  replyTo: jsonSchema.object({
    channel: jsonSchema.string({ description: 'Reply channel' }),
  }),
});

const ConversationRequestsResponseSchema: JsonSchemaObject = jsonSchema.object({
  turnId: jsonSchema.string({ description: 'Turn identifier' }),
  request: jsonSchema.object({
    op: jsonSchema.string({ description: 'Requested operation' }),
  }),
});

const ModelScanResponseSchema: JsonSchemaObject = jsonSchema.object({
  ok: jsonSchema.boolean({ description: 'Status' }),
  count: jsonSchema.integer({ description: 'Discovered model count' }),
  staged: jsonSchema.array(jsonSchema.string(), { description: 'Discovered model names' }),
});

const SubscriptionConnectResponseSchema: JsonSchemaObject = jsonSchema.object({
  signIn: jsonSchema.object({
    id: jsonSchema.string({ description: 'Sign-in session ID' }),
    url: jsonSchema.string({ description: 'OAuth authorization URL' }),
  }),
});

const SubscriptionDiscoverResponseSchema: JsonSchemaObject = jsonSchema.object({
  connection: jsonSchema.string({ description: 'Connection ID' }),
  listAvailable: jsonSchema.boolean({ description: 'Whether catalog list succeeded' }),
  models: jsonSchema.array(jsonSchema.string(), { description: 'Discovered models' }),
});

const RuntimeResponseSchema: JsonSchemaObject = jsonSchema.object({
  ok: jsonSchema.boolean({ description: 'Rollout status' }),
  runtime: jsonSchema.object({
    repo: jsonSchema.string({ description: 'Git repository' }),
    commit: jsonSchema.string({ description: 'Commit SHA' }),
    image: jsonSchema.string({ description: 'Container image digest' }),
  }),
});

const UpdateCheckResponseSchema: JsonSchemaObject = jsonSchema.object({
  hasUpdate: jsonSchema.boolean({ description: 'Whether an update is available' }),
  latestVersion: jsonSchema.string({ description: 'Latest release version' }),
});

const AgentSettingsResponseSchema: JsonSchemaObject = jsonSchema.object({
  agentId: jsonSchema.string({ description: 'Agent identifier' }),
  managed: jsonSchema.boolean({ description: 'Whether settings are config-managed' }),
  version: jsonSchema.integer({ description: 'Configuration version' }),
});

const AgentRenameResponseSchema: JsonSchemaObject = jsonSchema.object({
  agentId: jsonSchema.string({ description: 'Agent identifier' }),
  name: jsonSchema.string({ description: 'New name' }),
});

// M2 (GAP-552): the approved model chosen for each kind of work; a kind left out runs on the current model.
const modelsByWorkSchema = (description: string): JsonSchemaObject => jsonSchema.object({
  schedule: jsonSchema.string({ description: 'Model for runs a schedule started' }),
  background: jsonSchema.string({ description: 'Model for background tasks' }),
  helper: jsonSchema.string({ description: 'Model for the helpers this agent starts, when the helper may use it' }),
}, { description });

const AgentModelsResponseSchema: JsonSchemaObject = jsonSchema.object({
  agentId: jsonSchema.string({ description: 'Agent identifier' }),
  defaultModel: jsonSchema.string({ description: 'Default model name' }),
  approvedModels: jsonSchema.array(jsonSchema.string(), { description: 'Allowed models' }),
  modelsByWork: modelsByWorkSchema('Approved model for each kind of work; a kind not named runs on the current model'),
});

const AgentPolicyResponseSchema: JsonSchemaObject = jsonSchema.object({
  revision: jsonSchema.string({ description: 'Content revision of the stored policy (also the ETag). Send it back on PUT to refuse a stale write' }),
  routes: jsonSchema.array(jsonSchema.string(), { description: 'Allowed routes' }),
  models: jsonSchema.array(jsonSchema.string(), { description: 'Allowed models' }),
  modelsByWork: modelsByWorkSchema('Approved model for each kind of work; a kind not named runs on the current model'),
  budgetUsd: jsonSchema.object({
    perDay: jsonSchema.number({ description: 'Daily limit' }),
    perMonth: jsonSchema.number({ description: 'Monthly limit' }),
  }),
  tools: jsonSchema.object({}, { description: 'Tool permission rules' }),
  subagents: jsonSchema.array(jsonSchema.string(), { description: 'Permitted helper subagents' }),
  wakeAgents: jsonSchema.array(jsonSchema.string(), { description: 'Permitted wake agent IDs' }),
  handoffAgents: jsonSchema.array(jsonSchema.string(), { description: 'Agent IDs this agent may hand a conversation to' }),
  delegatedOps: jsonSchema.array(jsonSchema.string({ enum: ['agents.build', 'skills.build', 'factory.setup'] }), { description: 'Factory operation sets the agent may call for its verified caller (#962)' }),
  riskyOps: jsonSchema.array(jsonSchema.string(), { description: 'Operations that need the person\'s confirmation card before they run (<set>:<op> or route operationId); global list is admin-edited, an agent can only add (#962)' }),
  env: jsonSchema.object({}, {
    additionalProperties: jsonSchema.string({ description: 'Environment variable value' }),
    description: 'Non-secret deployment environment variables (UPPER_SNAKE_CASE, e.g. SDLC_*)',
  }),
  actionGrants: jsonSchema.object({}, { description: 'The approved actions, by system. Read only here: leave it out or send back what GET returned; change it with PUT /api/v1/agents/:id/action-grants (E11). Allowing a new route approves the actions declared there' }),
  addons: jsonSchema.object({}, { description: 'What the agent may do at each add-on service: { <name>: { actions: [{ method, path, hold }] } } (§6.20 AS6). Each action must be declared by the agent or a skill it has adopted' }),
});

const FleetStateRecordResponseSchema: JsonSchemaObject = jsonSchema.object({
  status: jsonSchema.string({ description: 'Administrative fleet status', enum: ['running', 'paused', 'deploy-freeze'] }),
  effective: jsonSchema.string({ description: 'Effective fleet state', enum: ['running', 'paused', 'deploy-freeze', 'deploying', 'prod-testing'] }),
  coder_app_ready: jsonSchema.boolean({ description: 'Whether coder app is ready' }),
  reason: {
    type: ['string', 'null'],
    description: 'Fleet status reason or null if cleared',
  },
  ops: jsonSchema.object({
    state: jsonSchema.string({ description: 'Ops deploy state', enum: ['idle', 'deploying', 'prod-testing', 'rolled-back'] }),
    by: { type: ['string', 'null'], description: 'Actor who set ops state' },
    at: { type: ['string', 'null'], description: 'ISO timestamp when ops state was set' },
    reason: { type: ['string', 'null'], description: 'Ops state transition reason' },
    runId: { type: ['string', 'null'], description: 'Run ID holding the deploy lock' },
  }),
});

const ApprovalRecordResponseSchema: JsonSchemaObject = jsonSchema.object({
  approvalId: jsonSchema.string({ description: 'Approval unique identifier' }),
  runId: jsonSchema.string({ description: 'Originating run identifier' }),
  agentId: jsonSchema.string({ description: 'Target agent ID' }),
  route: jsonSchema.string({ description: 'Associated route pattern' }),
  tool: jsonSchema.string({ description: 'Associated MCP tool name' }),
  argsSha256: jsonSchema.string({ description: 'SHA-256 digest of invocation arguments' }),
  state: jsonSchema.string({ description: 'Current approval status', enum: ['pending', 'approved', 'rejected', 'consumed', 'expired'] }),
  requestedAt: jsonSchema.string({ description: 'ISO timestamp when approval was requested' }),
  kind: jsonSchema.string({ description: 'Approval category', enum: ['tool', 'held', 'change', 'decision'] }),
  notes: jsonSchema.string({ description: 'Approver justification notes' }),
  decidedBy: jsonSchema.string({ description: 'Principal ID of deciding user' }),
  decidedAt: jsonSchema.string({ description: 'ISO timestamp when decided' }),
  capUsd: jsonSchema.number({ description: 'Spending cap in USD if approved with cap' }),
});

const DecisionHoldRecordResponseSchema: JsonSchemaObject = jsonSchema.object({
  requestKey: jsonSchema.string({ description: 'Unique decision request key' }),
  approvalId: jsonSchema.string({ description: 'Approval ID' }),
  agentId: jsonSchema.string({ description: 'Agent requesting decision' }),
  kind: jsonSchema.string({ description: 'Hold category' }),
  title: jsonSchema.string({ description: 'Hold title' }),
  summary: jsonSchema.string({ description: 'Hold summary' }),
  state: jsonSchema.string({ description: 'Approval state', enum: ['pending', 'approved', 'rejected'] }),
  approvers: jsonSchema.array(jsonSchema.string(), { description: 'Authorized approver GitHub logins' }),
  requiresCap: jsonSchema.boolean({ description: 'Whether hold requires a spend cap' }),
  cap_usd: {
    type: ['number', 'null'],
    description: 'Approved spend cap in USD',
  },
  by: {
    type: ['string', 'null'],
    description: 'GitHub login of the decider',
  },
  comment: {
    type: ['string', 'null'],
    description: 'Decision notes or comment',
  },
  requestedAt: jsonSchema.string({ description: 'ISO timestamp when hold was created' }),
  link: jsonSchema.string({ description: 'Optional context link' }),
  payload: jsonSchema.object({}, { description: 'Optional structured payload' }),
  decidedBy: jsonSchema.string({ description: 'Principal actor who decided' }),
  decidedAt: jsonSchema.string({ description: 'ISO timestamp when decided' }),
});

// Reusable Request Body Schemas
// GAP-555: a webhook that starts an agent created from a configuration. It names the signing secret, never holds it.
const webhookTriggersSchema: JsonSchemaObject = jsonSchema.array(jsonSchema.object({
  type: jsonSchema.string({ description: 'Always webhook', enum: ['webhook'] }),
  secretRef: jsonSchema.string({ description: 'A name for the signing secret (capitals, digits, _), never its value. Supply the value on the agent\'s credentials page' }),
  path: jsonSchema.string({ description: 'Optional note, as in a cartridge manifest; deliveries go to /api/v1/hooks/<agent id>' }),
}, { required: ['type', 'secretRef'] }), { description: 'At most one webhook that may start this agent. Adding or changing it needs policy.set. An empty list or null removes it' });

const AgentCreateBodySchema: JsonSchemaObject = jsonSchema.object({
  id: jsonSchema.string({ description: 'Agent slug ID (1 to 128 letters, digits, dot, dash or underscore)' }),
  name: jsonSchema.string({ description: 'Human-readable agent name (defaults to id)' }),
  role: jsonSchema.string({ description: 'Agent role or title' }),
  kind: jsonSchema.string({ description: 'Agent kind', enum: ['personal', 'team'] }),
  accountableLead: jsonSchema.string({ description: 'Accountable lead principal ID for team agents' }),
  owners: jsonSchema.array(jsonSchema.string(), { description: 'Owner principal IDs' }),
  model: jsonSchema.string({ description: 'Initial default model' }),
  soul: jsonSchema.string({ description: 'Core persona and instructions' }),
  roles: jsonSchema.array(jsonSchema.string(), { description: 'Agent roles' }),
  memory: jsonSchema.object({
    archetype: jsonSchema.string({ description: 'Memory archetype (AM1)', enum: ['purpose-built', 'personal-assistant', 'team-member'] }),
  }, { description: 'Memory configuration' }),
  skills: jsonSchema.array(jsonSchema.object({
    id: jsonSchema.string({ description: 'Skill ID' }),
    version: jsonSchema.string({ description: 'Semantic version' }),
  }), { description: 'Initial adopted skills' }),
  includeDefaultSkills: jsonSchema.boolean({ description: 'Whether to adopt platform default skills' }),
  excludeDefaultSkills: jsonSchema.array(jsonSchema.string(), { description: 'Default skill IDs to exclude' }),
  triggers: webhookTriggersSchema,
}, { required: ['id'] });

const ScheduleCreateBodySchema: JsonSchemaObject = jsonSchema.object({
  id: jsonSchema.string({ description: 'Optional schedule identifier (sched-<uuid>)' }),
  cron: jsonSchema.string({ description: 'Standard 5-field cron expression' }),
  prompt: jsonSchema.string({ description: 'Task prompt executed at scheduled times' }),
  agentId: jsonSchema.string({ description: 'Target agent ID' }),
  name: jsonSchema.string({ description: 'Human-readable schedule name' }),
  timezone: jsonSchema.string({ description: 'IANA timezone name' }),
  enabled: jsonSchema.boolean({ description: 'Whether schedule is enabled' }),
  channelId: jsonSchema.string({ description: 'Optional ingress channel ID' }),
  requestedBy: jsonSchema.object({
    actor: jsonSchema.string({ description: 'Principal actor requesting execution' }),
    provider: jsonSchema.string({ description: 'Identity provider if authenticated externally' }),
  }, { description: 'Authority attribution under which schedule runs execute' }),
}, { required: ['cron', 'prompt'] });

const ScheduleUpdateBodySchema: JsonSchemaObject = jsonSchema.object({
  cron: jsonSchema.string({ description: 'Standard 5-field cron expression' }),
  prompt: jsonSchema.string({ description: 'Task prompt executed at scheduled times' }),
  name: jsonSchema.string({ description: 'Human-readable schedule name' }),
  timezone: jsonSchema.string({ description: 'IANA timezone name' }),
  enabled: jsonSchema.boolean({ description: 'Whether schedule is enabled' }),
  channelId: jsonSchema.string({ description: 'Optional ingress channel ID' }),
});

const PrincipalCreateBodySchema: JsonSchemaObject = jsonSchema.object({
  displayName: jsonSchema.string({ description: 'Full human-readable display name' }),
  emails: jsonSchema.array(jsonSchema.string(), { description: 'Verified email addresses' }),
  email: jsonSchema.string({ description: 'Single email address alias' }),
  id: jsonSchema.string({ description: 'Optional canonical user ID (user:<slug>)' }),
}, { required: ['displayName', 'emails'] });

const PrincipalUpdateBodySchema: JsonSchemaObject = jsonSchema.object({
  displayName: jsonSchema.string({ description: 'Updated display name' }),
}, { required: ['displayName'] });

const PrincipalEmailBodySchema: JsonSchemaObject = jsonSchema.object({
  email: jsonSchema.string({ description: 'Email address to associate with principal' }),
}, { required: ['email'] });

const PrincipalRevokeBodySchema: JsonSchemaObject = jsonSchema.object({
  confirm: jsonSchema.string({ description: 'Must match principal ID to confirm revocation' }),
  reason: jsonSchema.string({ description: 'Administrative reason for access revocation' }),
}, { required: ['confirm'] });

const GrantCreateBodySchema: JsonSchemaObject = jsonSchema.object({
  id: jsonSchema.string({ description: 'Optional explicit grant record ID' }),
  subject: jsonSchema.string({ description: 'Target principal or group ID' }),
  subjectDisplayName: jsonSchema.string({ description: 'Optional display name alias for target subject' }),
  role: jsonSchema.string({ description: 'Factory role granted' }),
  scope: jsonSchema.object({
    kind: jsonSchema.string({ description: 'Scope kind', enum: ['fleet', 'agent', 'skill'] }),
    id: jsonSchema.string({ description: 'Scope entity ID if not fleet' }),
  }, { required: ['kind'] }),
  state: jsonSchema.string({ description: 'Grant state (only active permitted)', enum: ['active'] }),
  expiresAt: {
    type: ['string', 'null'],
    format: 'date-time',
    description: 'ISO-8601 expiration timestamp or null for non-expiring',
  },
  replaceExisting: jsonSchema.boolean({ description: 'Whether to atomically replace existing grants for the same scope' }),
}, { required: ['subject', 'role', 'scope'] });

const BudgetUsdBodySchema: JsonSchemaObject = jsonSchema.object({
  budgetUsd: jsonSchema.object({
    perDay: jsonSchema.number({ description: 'Daily spend ceiling in USD', minimum: 0 }),
    perMonth: jsonSchema.number({ description: 'Monthly spend ceiling in USD', minimum: 0 }),
  }),
}, { required: ['budgetUsd'] });

const SpendBudgetsBodySchema: JsonSchemaObject = jsonSchema.object({
  aiMonthUsd: {
    type: ['number', 'null'],
    minimum: 0,
    description: 'Monthly spend ceiling in USD for AI providers, or null to clear',
  },
  infraMonthUsd: {
    type: ['number', 'null'],
    minimum: 0,
    description: 'Monthly spend ceiling in USD for infrastructure, or null to clear',
  },
  totalMonthUsd: {
    type: ['number', 'null'],
    minimum: 0,
    description: 'Total monthly spend ceiling in USD for entire factory, or null to clear',
  },
  alertAt: jsonSchema.array(
    jsonSchema.number({ exclusiveMinimum: 0, maximum: 10 }),
    {
      description: 'Non-empty list of fractional alert thresholds (e.g. [0.8, 1.0], values > 0 and <= 10)',
      minItems: 1,
    },
  ),
});

const SpendBudgetVersionResponseSchema: JsonSchemaObject = jsonSchema.object({
  version: jsonSchema.integer({ description: 'Budget version number' }),
  budgets: jsonSchema.object({
    aiMonthUsd: jsonSchema.number({ description: 'Monthly AI spend ceiling' }),
    infraMonthUsd: jsonSchema.number({ description: 'Monthly infra spend ceiling' }),
    totalMonthUsd: jsonSchema.number({ description: 'Total monthly spend ceiling' }),
    alertAt: jsonSchema.array(jsonSchema.number(), { description: 'Alert thresholds' }),
  }),
  setBy: jsonSchema.string({ description: 'Actor who set budget' }),
  setAt: jsonSchema.string({ description: 'Timestamp when budget was set' }),
}, { required: ['version', 'budgets', 'setBy', 'setAt'] });

const SpendBudgetsGetResponseSchema: JsonSchemaObject = jsonSchema.object({
  current: {
    type: ['object', 'null'],
    properties: SpendBudgetVersionResponseSchema.properties,
    description: 'Current factory budget version, or null if none set',
  },
  history: jsonSchema.array(SpendBudgetVersionResponseSchema, { description: 'Historical budget versions' }),
}, { required: ['current', 'history'] });

const HeartbeatBodySchema: JsonSchemaObject = jsonSchema.object({
  rssMb: jsonSchema.number({ description: 'Current process RSS memory in megabytes', minimum: 0 }),
});

const AgentDeployBodySchema: JsonSchemaObject = jsonSchema.object({
  repo: jsonSchema.string({ description: 'Optional repository HTTPS URL to re-pin for deploy' }),
  commit: jsonSchema.string({ description: 'Optional 40-character git commit SHA to re-pin for deploy', pattern: '^[0-9a-f]{40}$' }),
});

const EgressFailoverBodySchema: JsonSchemaObject = jsonSchema.object({
  toModel: jsonSchema.string({ description: 'Target model ID failover destination' }),
  fromModel: jsonSchema.string({ description: 'Origin model ID failing over from' }),
  reason: jsonSchema.string({ description: 'Reason for model failover' }),
}, { required: ['toModel'] });

const SkillUnpublishBodySchema: JsonSchemaObject = jsonSchema.object({
  reason: jsonSchema.string({ description: 'Optional administrative reason for unpublishing skill (up to 2000 chars)' }),
});

const ApprovalDecideBodySchema: JsonSchemaObject = jsonSchema.object({
  decision: jsonSchema.string({ description: 'Decision outcome', enum: ['approve', 'reject'] }),
  notes: jsonSchema.string({ description: 'Administrative justification or review notes' }),
  capUsd: {
    type: ['number', 'string'],
    description: 'Optional spend ceiling cap in USD when approving a decision hold',
  },
}, { required: ['decision'] });

const FleetStateOpsBodySchema: JsonSchemaObject = jsonSchema.object({
  state: jsonSchema.string({
    description: 'Deploy ops state reported by ops leader',
    enum: ['idle', 'deploying', 'prod-testing', 'rolled-back'],
  }),
  reason: jsonSchema.string({
    description: 'Deploy state transition justification or error details',
  }),
  deployId: jsonSchema.string({
    description: "The deploy's opaque id (#482), given with deploying; a takeover must name the same one",
    pattern: '^[A-Za-z0-9._@#/-]{1,128}$',
  }),
  takeover: jsonSchema.boolean({
    description: "true: take over this agent's own open deploy (same deployId) once its holding run has ended (#482)",
  }),
}, { required: ['state'] });

const FleetStateSetBodySchema: JsonSchemaObject = jsonSchema.object({
  status: jsonSchema.string({
    description: 'Fleet administrative status',
    enum: ['running', 'paused', 'deploy-freeze'],
  }),
  coder_app_ready: jsonSchema.boolean({
    description: 'Whether coder app is ready',
  }),
  reason: {
    type: ['string', 'null'],
    description: 'Status explanation or incident rationale, or null to clear',
  },
  opsAgents: {
    type: ['array', 'null'],
    items: jsonSchema.string({ description: 'Agent ID' }),
    description: 'List of agent IDs authorized to report ops deploy states, or null to clear',
  },
  ops: {
    type: ['object', 'null'],
    description: 'Admin override of ops deploy state, or null to reset to idle',
    properties: {
      state: jsonSchema.string({ description: 'Ops state', enum: ['idle', 'deploying', 'prod-testing', 'rolled-back'] }),
      reason: jsonSchema.string({ description: 'Ops state reason' }),
    },
    required: ['state'],
  },
  force: jsonSchema.boolean({
    description: 'Force state update even if a live run holds the deploy lock',
  }),
}, { required: ['status'] });

const DecisionHoldPublishBodySchema: JsonSchemaObject = jsonSchema.object({
  title: jsonSchema.string({
    description: 'Short title of the requested decision',
  }),
  summary: jsonSchema.string({
    description: 'Detailed description of the decision, context, and requested action',
  }),
  approvers: jsonSchema.array(jsonSchema.string({ description: 'GitHub login' }), {
    description: 'GitHub logins of human approvers authorized to decide this hold',
    minItems: 1,
  }),
  id: jsonSchema.string({
    description: 'Optional request key matching path parameter :requestKey',
  }),
  kind: jsonSchema.string({
    description: 'Decision hold category/kind',
  }),
  link: jsonSchema.string({
    description: 'HTTPS URL for context or review PR/issue',
    format: 'uri',
  }),
  requiresCap: jsonSchema.boolean({
    description: 'Whether approval requires specifying a spend ceiling cap (capUsd)',
  }),
  payload: jsonSchema.object({}, {
    description: 'Structured parameters or payload for the hold',
  }),
}, { required: ['title', 'summary', 'approvers'] });

const SubmissionCreateBodySchema: JsonSchemaObject = jsonSchema.object({
  kind: jsonSchema.string({ description: 'Content kind', enum: ['agent', 'skill'] }),
  content: jsonSchema.object({}, { description: 'Complete cartridge manifest or skill package configuration' }),
}, { required: ['kind', 'content'] });

const InterviewSubmitBodySchema: JsonSchemaObject = jsonSchema.object({
  answers: jsonSchema.object({}, { description: 'Interview questions and answers map' }),
  finalize: jsonSchema.boolean({ description: 'Whether to create a formal submission or preview only' }),
}, { required: ['answers'] });

const AgentSkillAdoptBodySchema: JsonSchemaObject = jsonSchema.object({
  skillId: jsonSchema.string({ description: 'Skill package identifier' }),
  version: jsonSchema.string({ description: 'Semantic version of skill to adopt' }),
  holds: jsonSchema.object({}, { description: 'Hold overrides map (action -> boolean)' }),
  reason: jsonSchema.string({ description: 'Adoption rationale' }),
}, { required: ['skillId'] });

const AgentSkillPatchBodySchema: JsonSchemaObject = jsonSchema.object({
  holds: jsonSchema.object({}, { description: 'Hold overrides map (action -> boolean)' }),
  version: jsonSchema.string({ description: 'Target version update' }),
});

const AgentSkillHoldsBodySchema: JsonSchemaObject = jsonSchema.object({
  holds: jsonSchema.object({}, { description: 'Hold overrides map (action -> boolean)' }),
}, { required: ['holds'] });

const ConversationTurnBodySchema: JsonSchemaObject = jsonSchema.object({
  input: jsonSchema.object({}, { description: 'Input payload or structured turn content' }),
  message: jsonSchema.string({ description: 'Text message from user to agent' }),
  prompt: jsonSchema.string({ description: 'Prompt or instructions for agent' }),
  waitSeconds: jsonSchema.number({ description: 'Optional seconds to wait/poll for reply (0..25)', minimum: 0, maximum: 25 }),
  speaker: jsonSchema.string({ description: "Enrolled person speaking: a user:<id> or an enrolled alias (e.g. 'dale')" }),
  asUser: jsonSchema.string({ description: 'Alias of speaker (same as speaker)' }),
  mode: jsonSchema.string({ description: 'call = live multi-turn; errand = one-shot task', enum: ['call', 'errand'] }),
  channel: jsonSchema.string({ description: "How the person is reaching the agent (default 'voice')" }),
  assurance: jsonSchema.string({ description: "How the client identified the speaker (default 'voice-asserted')" }),
  conversationId: jsonSchema.string({ description: 'Existing conversation id to continue a live call' }),
  requestedBy: jsonSchema.object({
    provider: jsonSchema.string({ description: 'External identity provider' }),
    id: jsonSchema.string({ description: 'External user identifier' }),
  }, { description: 'Verified external caller identity' }),
});

const MemoryTurnSchema: JsonSchemaObject = jsonSchema.object({
  role: jsonSchema.string({ description: 'Turn author', enum: ['user', 'assistant', 'system'] }),
  content: jsonSchema.string({ description: 'Turn text' }),
  timestamp: jsonSchema.string({ description: 'ISO-8601 timestamp for this turn' }),
}, { required: ['role', 'content'] });

const MemoryTurnsBodySchema: JsonSchemaObject = jsonSchema.object({
  speaker: jsonSchema.string({ description: 'Verified speaker principal or enrolled alias' }),
  source: jsonSchema.string({ description: "Where the conversation was recorded (e.g. 'reachy-edge')" }),
  channel: jsonSchema.string({ description: "Channel slug (default 'voice')" }),
  startedAt: jsonSchema.string({ description: 'ISO-8601 start of the conversation' }),
  endedAt: jsonSchema.string({ description: 'ISO-8601 end of the conversation' }),
  sessionId: jsonSchema.string({ description: 'Existing notebook session id to append to' }),
  sessionName: jsonSchema.string({ description: 'Optional name for a new session' }),
  turns: jsonSchema.array(MemoryTurnSchema, { description: 'Finished turns to append; the factory does not answer them' }),
}, { required: ['speaker', 'source', 'turns'] });

const MemoryTurnsResponseSchema: JsonSchemaObject = jsonSchema.object({
  agentId: jsonSchema.string({ description: 'Agent identifier' }),
  sessionId: jsonSchema.string({ description: 'Notebook session id the turns were written to' }),
  turnsAppended: jsonSchema.integer({ description: 'Number of turns written' }),
  source: jsonSchema.string({ description: 'Recorded source slug' }),
  channel: jsonSchema.string({ description: 'Recorded channel slug' }),
});

const MemorySummaryQuerySchema: JsonSchemaObject = jsonSchema.object({
  limit: jsonSchema.integer({ description: 'Max recent sessions to return (1-20, default 5)', minimum: 1, maximum: 20 }),
  turns: jsonSchema.integer({ description: 'Max turns per session (1-50, default 20)', minimum: 1, maximum: 50 }),
});

const MemorySummaryResponseSchema: JsonSchemaObject = jsonSchema.object({
  agentId: jsonSchema.string({ description: 'Agent identifier' }),
  soul: jsonSchema.string({ description: 'Agent persona text, when the caller may read settings' }),
  soulSet: jsonSchema.boolean({ description: 'Whether a soul is set, when the caller may not read it' }),
  memory: jsonSchema.object({}, { description: 'Memory archetype and bounds' }),
  timezone: jsonSchema.string({ description: 'Agent timezone' }),
  notebookStale: jsonSchema.boolean({ description: 'True when a live run may have un-pushed notebook writes' }),
  runId: jsonSchema.string({ description: 'Live run holding the notebook, if any' }),
  recentSessions: jsonSchema.array(jsonSchema.object({
    id: jsonSchema.string({ description: 'Session id' }),
    userId: jsonSchema.string({ description: 'Speaker stored on the session' }),
    name: jsonSchema.string({ description: 'Session name' }),
    channelId: jsonSchema.string({ description: 'Channel on the session' }),
    createdAt: jsonSchema.string({ description: 'Session created at' }),
    updatedAt: jsonSchema.string({ description: 'Session updated at' }),
    isActive: jsonSchema.boolean({ description: 'Whether the session is the active one for that speaker' }),
    turnCount: jsonSchema.integer({ description: 'Total turns in the session' }),
    turns: jsonSchema.array(jsonSchema.object({
      role: jsonSchema.string({ description: 'Turn author' }),
      content: jsonSchema.string({ description: 'Turn text' }),
      timestamp: jsonSchema.string({ description: 'Turn timestamp' }),
      surface: jsonSchema.string({ description: 'Surface or channel recorded on the turn' }),
      channel_id: jsonSchema.string({ description: 'Channel id recorded on the turn' }),
      source: jsonSchema.string({ description: 'Source slug such as reachy-edge' }),
    }), { description: 'Most recent turns, oldest first' }),
  }), { description: 'Recent notebook sessions, newest first' }),
});

const ConversationRequestsBodySchema: JsonSchemaObject = jsonSchema.object({
  op: jsonSchema.string({ description: 'Operation type', enum: ['list', 'turns'] }),
  conversation: jsonSchema.string({ description: 'Conversation ID when querying turns' }),
  limit: jsonSchema.integer({ description: 'Max items to return (1-20)', minimum: 1, maximum: 20 }),
  subject: jsonSchema.string({ description: 'Principal actor filter' }),
}, { required: ['op'] });

const RunStartBodySchema: JsonSchemaObject = jsonSchema.object({
  input: jsonSchema.object({}, { description: 'Initial input payload for container run' }),
  model: jsonSchema.string({ description: 'AI model override for this run' }),
  callbackUrl: jsonSchema.string({ description: 'Webhook callback URL on run completion' }),
  requestedBy: jsonSchema.object({
    provider: jsonSchema.string({ description: 'External identity provider' }),
    id: jsonSchema.string({ description: 'External user identifier' }),
  }, { description: 'Attested caller identity' }),
});

const RunWakeBodySchema: JsonSchemaObject = jsonSchema.object({
  input: jsonSchema.object({}, { description: 'Input payload to deliver on agent wake' }),
  model: jsonSchema.string({ description: 'AI model override' }),
});

const AgentSettingsBodySchema: JsonSchemaObject = jsonSchema.object({
  name: jsonSchema.string({ description: 'Updated agent display name' }),
  settings: jsonSchema.object({}, { description: 'Configuration settings object' }),
  soul: jsonSchema.string({ description: 'Updated core persona and instructions' }),
  memory: jsonSchema.object({}, { description: 'Memory configuration block' }),
  roles: jsonSchema.array(jsonSchema.object({}, { description: 'Role definitions' })),
  timezone: jsonSchema.string({ description: 'IANA timezone name for the agent clock' }),
  facts: jsonSchema.array(jsonSchema.object({
    subject: jsonSchema.string({ description: 'Who or what the fact is about (one line, at most 200 characters)' }),
    fact: jsonSchema.string({ description: 'The fact itself (at most 2000 characters)' }),
    source: jsonSchema.string({ description: 'Where it came from, e.g. "Dale, 22 Nov 2026"' }),
  }, { required: ['subject', 'fact'] }), { description: 'Standing facts the owner sets (#552): kept in configuration, shown in every turn\'s prompt, never a secret. null or [] removes them.' }),
  triggers: webhookTriggersSchema,
});

const AgentRenameBodySchema: JsonSchemaObject = jsonSchema.object({
  name: jsonSchema.string({ description: 'New display name for the agent' }),
}, { required: ['name'] });

const GitHubAppConversionBodySchema: JsonSchemaObject = jsonSchema.object({
  code: jsonSchema.string({ description: 'The one-time code GitHub returned to the portal after the manifest form' }),
  state: jsonSchema.string({ description: 'The signed state POST /api/v1/keymaster/agents/:id/github-app/start returned' }),
}, { required: ['code', 'state'] });

const GitHubAppConversionResponseSchema: JsonSchemaObject = jsonSchema.object({
  appId: jsonSchema.integer({ description: 'GitHub App id' }),
  slug: jsonSchema.string({ description: 'GitHub App slug' }),
  installUrl: jsonSchema.string({ description: 'Where to install the app on an org or account' }),
});

const AgentPolicyQuerySchema: JsonSchemaObject = jsonSchema.object({
  include: jsonSchema.string({ description: 'Set to "revision" to get the policy revision in the body (it is always in the ETag header)', enum: ['revision'] }),
});

const AgentPolicyBodySchema: JsonSchemaObject = jsonSchema.object({
  revision: jsonSchema.string({ description: 'Optional precondition: the revision GET returned. When it no longer matches the stored policy the write is refused with 409 policy_revision_conflict. Same as an If-Match header' }),
  routes: jsonSchema.array(jsonSchema.string(), { description: 'Allowed egress network routes' }),
  models: jsonSchema.array(jsonSchema.string(), { description: 'Allowed AI models' }),
  modelsByWork: modelsByWorkSchema('Approved model for each kind of work; each must be in models'),
  budgetUsd: jsonSchema.object({
    perDay: jsonSchema.number({ description: 'Daily budget limit in USD', minimum: 0 }),
    perMonth: jsonSchema.number({ description: 'Monthly budget limit in USD', minimum: 0 }),
  }, { description: 'Agent spend limits' }),
  tools: jsonSchema.object({}, { description: 'Tool permission rules' }),
  subagents: jsonSchema.array(jsonSchema.string(), { description: 'Permitted helper subagents' }),
  wakeAgents: jsonSchema.array(jsonSchema.string(), { description: 'Permitted wake agent IDs' }),
  handoffAgents: jsonSchema.array(jsonSchema.string(), { description: 'Agent IDs this agent may hand a conversation to' }),
  delegatedOps: jsonSchema.array(jsonSchema.string({ enum: ['agents.build', 'skills.build', 'factory.setup'] }), { description: 'Factory operation sets the agent may call for its verified caller (#962)' }),
  riskyOps: jsonSchema.array(jsonSchema.string(), { description: 'Operations that need the person\'s confirmation card before they run (<set>:<op> or route operationId); global list is admin-edited, an agent can only add (#962)' }),
  env: jsonSchema.object({}, {
    additionalProperties: jsonSchema.string({ description: 'Environment variable value' }),
    description: 'Non-secret deployment environment variables (UPPER_SNAKE_CASE, e.g. SDLC_*)',
  }),
  actionGrants: jsonSchema.object({}, { description: 'The approved actions, by system. Read only here: leave it out or send back what GET returned; change it with PUT /api/v1/agents/:id/action-grants (E11). Allowing a new route approves the actions declared there' }),
  addons: jsonSchema.object({}, { description: 'What the agent may do at each add-on service: { <name>: { actions: [{ method, path, hold }] } } (§6.20 AS6). Each action must be declared by the agent or a skill it has adopted' }),
});

const GlobalPolicyBodySchema: JsonSchemaObject = jsonSchema.object({
  budgetUsd: jsonSchema.object({
    perDay: jsonSchema.number({ description: 'Daily spend ceiling in USD', minimum: 0 }),
    perMonth: jsonSchema.number({ description: 'Monthly spend ceiling in USD', minimum: 0 }),
  }, { description: 'Global spend ceiling limits' }),
  routes: jsonSchema.array(jsonSchema.string(), { description: 'Global allowed egress network routes' }),
  models: jsonSchema.array(jsonSchema.string(), { description: 'Global allowed AI models' }),
  hosts: jsonSchema.array(jsonSchema.string(), { description: 'Global allowed network hostnames' }),
  tools: jsonSchema.object({}, { description: 'Global tool permission rules' }),
  tokensPerMinute: jsonSchema.integer({ description: 'Global tokens per minute rate limit', minimum: 0 }),
  grounding: jsonSchema.string({ description: 'Grounding mode', enum: ['warn-once'] }),
});

const AgentModelsBodySchema: JsonSchemaObject = jsonSchema.object({
  defaultModel: jsonSchema.string({ description: 'Primary model name' }),
  allowedModels: jsonSchema.array(jsonSchema.string(), { description: 'List of allowed model names' }),
  failoverModels: jsonSchema.array(jsonSchema.string(), { description: 'Ordered failover fallback models' }),
  modelsByWork: modelsByWorkSchema('Approved model for each kind of work. Kinds left out keep their choice; null clears one'),
});

const AgentOwnersBodySchema: JsonSchemaObject = jsonSchema.object({
  owners: jsonSchema.array(jsonSchema.string(), { description: 'Array of principal IDs who co-own the agent' }),
}, { required: ['owners'] });

const AgentUpdateInstallBodySchema: JsonSchemaObject = jsonSchema.object({
  mode: jsonSchema.string({ description: 'Accepted for older clients and has no effect: a run in progress finishes on its version, the next one starts on the new one', enum: ['drain', 'restart_now'] }),
  commit: jsonSchema.string({ description: 'The offered release\'s full commit SHA; anything else is refused' }),
  version: jsonSchema.string({ description: 'The offered release\'s version; anything else is refused' }),
});

const AgentConvertBodySchema: JsonSchemaObject = jsonSchema.object({
  settings: jsonSchema.object({}, { description: 'Agent configuration settings' }),
  soul: jsonSchema.string({ description: 'Agent persona prompt' }),
  memory: jsonSchema.object({}, { description: 'Memory archetype and bounds' }),
  skills: jsonSchema.array(jsonSchema.object({
    id: jsonSchema.string({ description: 'Skill package ID' }),
    version: jsonSchema.string({ description: 'Skill version' }),
  })),
});

const CloudProvidersResponseSchema: JsonSchemaObject = jsonSchema.object({
  ok: jsonSchema.boolean({ description: 'Status' }),
  providers: jsonSchema.array(jsonSchema.object({
    id: jsonSchema.string({ description: 'bedrock or vertex' }),
    name: jsonSchema.string({ description: 'Display name' }),
    native: jsonSchema.boolean({ description: 'The factory runs on this cloud' }),
    configured: jsonSchema.boolean({ description: 'A scan can run with the factory identity' }),
    reason: jsonSchema.string({ description: 'Why it is not configured' }),
  }), { description: 'Cloud model services, native first' }),
});

const CloudScanBodySchema: JsonSchemaObject = jsonSchema.object({
  provider: jsonSchema.string({ description: 'bedrock or vertex' }),
}, { required: ['provider'] });

const CloudScanResponseSchema: JsonSchemaObject = jsonSchema.object({
  ok: jsonSchema.boolean({ description: 'Status' }),
  models: jsonSchema.array(jsonSchema.object({
    id: jsonSchema.string({ description: 'Upstream model id to admit' }),
    provider: jsonSchema.string({ description: 'Catalog provider to admit with' }),
    region: jsonSchema.string({ description: 'Catalog region to admit with' }),
    access: jsonSchema.string({ description: 'available, needs_access, unavailable or unknown' }),
    accessNote: jsonSchema.string({ description: 'How to turn the model on, when not available' }),
    enableUrl: jsonSchema.string({ description: 'Cloud console page to turn it on' }),
  }), { description: 'Chat models the service offers' }),
});

const ModelScanBodySchema: JsonSchemaObject = jsonSchema.object({
  vendorId: jsonSchema.string({ description: 'Vendor identifier to scan for new models' }),
}, { required: ['vendorId'] });

const ModelAdmitBodySchema: JsonSchemaObject = jsonSchema.object({
  model: jsonSchema.string({ description: 'Model identifier' }),
  credentialMode: jsonSchema.string({ description: 'Credential mode (api-key or subscription)' }),
  connection: jsonSchema.string({ description: 'Connection ID for subscription catalog entries' }),
  price: jsonSchema.object({
    inputPerMillion: jsonSchema.number({ description: 'Cost per million input tokens in USD' }),
    outputPerMillion: jsonSchema.number({ description: 'Cost per million output tokens in USD' }),
    cacheReadPerMillion: jsonSchema.number({ description: 'Cost per million tokens read from the provider\'s prompt cache in USD (optional)' }),
    cacheWritePerMillion: jsonSchema.number({ description: 'Cost per million tokens written to the provider\'s prompt cache in USD (optional)' }),
  }, { description: 'Token pricing configuration' }),
});

const ModelPricingBodySchema: JsonSchemaObject = jsonSchema.object({
  price: jsonSchema.object({
    inputPerMillion: jsonSchema.number({ description: 'Cost per million input tokens in USD' }),
    outputPerMillion: jsonSchema.number({ description: 'Cost per million output tokens in USD' }),
    cacheReadPerMillion: jsonSchema.number({ description: 'Cost per million tokens read from the provider\'s prompt cache in USD (optional)' }),
    cacheWritePerMillion: jsonSchema.number({ description: 'Cost per million tokens written to the provider\'s prompt cache in USD (optional)' }),
  }, { description: 'Updated token pricing', required: ['inputPerMillion', 'outputPerMillion'] }),
}, { required: ['price'] });

const ModelDefaultBodySchema: JsonSchemaObject = jsonSchema.object({
  model: jsonSchema.string({ description: 'Model identifier' }),
  name: jsonSchema.string({ description: 'Alias for model identifier (accepted if model omitted)' }),
});

const ModelRestrictedBodySchema: JsonSchemaObject = jsonSchema.object({
  restricted: jsonSchema.boolean({ description: 'true: only agents an admin approved may use the model (M6); false: every agent may again' }),
});

const ModelAccessRequestBodySchema: JsonSchemaObject = jsonSchema.object({
  model: jsonSchema.string({ description: 'The restricted catalog model the agent should use' }),
  useCase: jsonSchema.string({ description: 'What the agent will use it for, shown to the admin who decides (M6)' }),
});

const ModelProbeBodySchema: JsonSchemaObject = jsonSchema.object({
  model: jsonSchema.string({ description: 'Admitted catalog model name to probe' }),
  kind: jsonSchema.string({ description: 'Probe kind: json (default) or long' }),
  max_tokens: jsonSchema.number({ description: 'Optional output token cap for this probe' }),
  prompt: jsonSchema.string({ description: 'Optional prompt override' }),
}, { required: ['model'] });

const ModelProbeResponseSchema: JsonSchemaObject = jsonSchema.object({
  ok: jsonSchema.boolean({ description: 'Whether the probe completed' }),
  model: jsonSchema.string({ description: 'Probed model name' }),
  kind: jsonSchema.string({ description: 'Probe kind that ran' }),
  content: jsonSchema.string({ description: 'Visible model reply' }),
  finishReason: jsonSchema.string({ description: 'Provider finish reason' }),
});

const FactoryManagerAdmitResponseSchema: JsonSchemaObject = jsonSchema.object({
  agentId: jsonSchema.string({ description: 'The admitted agent id (factory-manager)' }),
  admitted: jsonSchema.boolean({ description: 'Always true on success' }),
  alreadyAdmitted: jsonSchema.boolean({ description: 'True when the Factory Manager was admitted before this call' }),
  state: jsonSchema.string({ description: 'Agent state after admission' }),
  budgetUsd: jsonSchema.object({
    perDay: jsonSchema.number({ description: 'Daily budget in USD' }),
    perMonth: jsonSchema.number({ description: 'Monthly budget in USD' }),
  }, { description: 'The budget in force (default: 5 per day, 50 per month)' }),
});

const AgentBuilderAdmitResponseSchema: JsonSchemaObject = jsonSchema.object({
  agentId: jsonSchema.string({ description: 'The admitted agent id (agent-builder)' }),
  admitted: jsonSchema.boolean({ description: 'Always true on success' }),
  alreadyAdmitted: jsonSchema.boolean({ description: 'True when the Agent Builder was admitted before this call' }),
  state: jsonSchema.string({ description: 'Agent state after admission' }),
  delegatedOps: jsonSchema.array(jsonSchema.string(), { description: 'The operation sets it may call for the person it talks to (agents.build)' }),
  budgetUsd: jsonSchema.object({}, { description: 'Always empty: house staff carry no budget' }),
  budgetApplies: jsonSchema.boolean({ description: 'Always false' }),
});

const FinleyAdmitResponseSchema: JsonSchemaObject = jsonSchema.object({
  agentId: jsonSchema.string({ description: 'The admitted agent id (finley)' }),
  admitted: jsonSchema.boolean({ description: 'Always true on success' }),
  alreadyAdmitted: jsonSchema.boolean({ description: 'True when Chuck Finley was admitted before this call' }),
  state: jsonSchema.string({ description: 'Agent state after admission' }),
  delegatedOps: jsonSchema.array(jsonSchema.string(), { description: 'The operation sets it may call for the person it talks to (factory.setup)' }),
  budgetUsd: jsonSchema.object({}, { description: 'Always empty: house staff carry no budget' }),
  budgetApplies: jsonSchema.boolean({ description: 'Always false' }),
});

const SkillBuilderAdmitResponseSchema: JsonSchemaObject = jsonSchema.object({
  agentId: jsonSchema.string({ description: 'The admitted agent id (skill-builder)' }),
  admitted: jsonSchema.boolean({ description: 'Always true on success' }),
  alreadyAdmitted: jsonSchema.boolean({ description: 'True when the Skill Builder was admitted before this call' }),
  state: jsonSchema.string({ description: 'Agent state after admission' }),
  delegatedOps: jsonSchema.array(jsonSchema.string(), { description: 'The operation sets it may call for the person it talks to (skills.build)' }),
  budgetUsd: jsonSchema.object({}, { description: 'Always empty: house staff carry no budget' }),
  budgetApplies: jsonSchema.boolean({ description: 'Always false' }),
});

const RegistryAgentBodySchema: JsonSchemaObject = jsonSchema.object({
  repo: jsonSchema.string({ description: 'HTTPS Git repository URL' }),
  commit: jsonSchema.string({ description: 'Pinned 40-character git commit SHA' }),
  id: jsonSchema.string({ description: 'Optional agent identifier' }),
  name: jsonSchema.string({ description: 'Human-readable agent name' }),
  cartridge: jsonSchema.object({}, { description: 'Embedded cartridge configuration' }),
});

const CredentialValueBodySchema: JsonSchemaObject = jsonSchema.object({
  value: jsonSchema.string({ description: 'Secret plaintext value to store securely' }),
}, { required: ['value'] });

const OAuthClientCredentialsBodySchema: JsonSchemaObject = jsonSchema.object({
  clientId: jsonSchema.string({ description: 'OAuth client ID' }),
  clientSecret: jsonSchema.string({ description: 'OAuth client secret' }),
  value: jsonSchema.string({ description: 'Raw client credential value' }),
});

const AppSetupStepBodySchema: JsonSchemaObject = jsonSchema.object({
  input: jsonSchema.object({}, { description: 'Setup step input values' }),
  value: jsonSchema.string({ description: 'Setup step token or credential value' }),
});

const DiscordTokenBodySchema: JsonSchemaObject = jsonSchema.object({
  token: jsonSchema.string({ description: 'Discord bot token' }),
}, { required: ['token'] });

// #593 / GAP-315: every field handleGitHubAppSetup reads. github-app-start-schema.test.ts fails
// when the handler reads a field this schema does not declare.
const GitHubAppStartBodySchema: JsonSchemaObject = jsonSchema.object({
  replace: jsonSchema.boolean({
    description: 'Replace an existing GitHub App for this agent (and for owner, when owner is set). Without it, an app that is already stored is refused.',
  }),
  owner: {
    ...jsonSchema.string({
      description: 'GitHub org or user login that receives its own app. The agent\'s other apps stay. Stored lower-case. 1 to 39 characters: a letter or digit, then letters, digits, or hyphens.',
      pattern: '^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$',
    }),
    minLength: 1,
    maxLength: 39,
  },
  ownerType: jsonSchema.string({
    description: 'Whether owner is an organization or a personal account. One of org or user. Send it when GitHub cannot say.',
    enum: ['org', 'user'],
  }),
  migrate: jsonSchema.boolean({
    description: 'Give an owner the original app already serves its own app. Required for that owner; uninstall the original app from that owner afterwards.',
  }),
  name: {
    ...jsonSchema.string({
      description: 'GitHub App display name. 1 to 34 characters: a letter or digit, then letters, digits, spaces, and ( ) . _ -.',
      pattern: '^[A-Za-z0-9][A-Za-z0-9 ()._-]{0,33}$',
    }),
    minLength: 1,
    maxLength: 34,
  },
  org: {
    ...jsonSchema.string({
      description: 'Organization login for the original app when owner is omitted. 1 to 39 characters: a letter or digit, then letters, digits, or hyphens. Ignored when owner is set.',
      pattern: '^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$',
    }),
    minLength: 1,
    maxLength: 39,
  },
  events: jsonSchema.boolean({
    description: 'Subscribe the app to issue, pull request, and CI events and give it an active webhook.',
  }),
  projects: jsonSchema.boolean({
    description: 'Grant organization Projects (write).',
  }),
  workflows: jsonSchema.boolean({
    description: 'Subscribe to workflow_run and grant Actions (write) so the app can dispatch workflows.',
  }),
  ci: jsonSchema.boolean({
    description: 'Grant checks and statuses (read) without subscribing to events.',
  }),
  // GAP-431: the same allowlist as EXPLICIT_APP_PERMISSIONS in github-app-setup.ts (github-app-start-schema.test.ts checks it).
  permissions: {
    ...jsonSchema.object(
      Object.fromEntries(
        ['actions', 'administration', 'checks', 'contents', 'deployments', 'discussions', 'issues', 'metadata', 'packages', 'pages', 'pull_requests', 'repository_projects', 'statuses', 'workflows', 'organization_projects']
          .map((key) => [key, jsonSchema.string({ description: `GitHub App ${key} permission`, enum: ['read', 'write'] })]),
      ),
      {
        additionalProperties: false,
        description: 'The app\'s exact permissions: GitHub App permission name to read or write, at most 20. Replaces the permissions derived from the agent\'s skills; metadata (read) is always added. administration lets the app create, delete and change the settings of repos it is installed on, and create org repos; it is granted only when listed here. Events and the webhook are still decided by the agent\'s skills and the flags above.',
      },
    ),
    maxProperties: 20,
  },
});

// GAP-432: every field handleGitHubAppLink reads. github-app-link.e2e.test.ts fails when the handler reads a field
// this schema does not declare.
const GitHubAppLinkBodySchema: JsonSchemaObject = jsonSchema.object({
  appId: {
    ...jsonSchema.string({ description: 'The existing GitHub App id (digits). A JSON number is also accepted.', pattern: '^[0-9]{1,20}$' }),
    type: ['string', 'integer'],
  } as JsonSchemaObject,
  privateKey: jsonSchema.string({ description: 'The app\'s RSA private key in PEM form, as GitHub downloads it. Write-only: never returned, logged or ledgered.' }),
  slug: jsonSchema.string({ description: 'The app slug, if known. GitHub\'s answer is used; a different slug is refused.', pattern: '^[a-z0-9][a-z0-9-]{0,99}$' }),
  owner: {
    ...jsonSchema.string({
      description: 'GitHub org or user login whose own app this is. The agent\'s other apps stay. Without it, this is the agent\'s original app.',
      pattern: '^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$',
    }),
    minLength: 1,
    maxLength: 39,
  },
  ownerType: jsonSchema.string({ description: 'Whether owner is an organization or a personal account. Checked against GitHub.', enum: ['org', 'user'] }),
  orgs: {
    ...jsonSchema.array(jsonSchema.string({ pattern: '^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$' }), { description: 'Orgs to add to the original app\'s chosen list, as the installations route does. Not with owner.' }),
    minItems: 1,
    maxItems: 50,
  } as JsonSchemaObject,
  replace: jsonSchema.boolean({ description: 'Replace an app already stored for this agent (and owner). Without it, an existing app is refused.' }),
}, { required: ['appId', 'privateKey'] });

const GitHubAppInstallationsBodySchema: JsonSchemaObject = jsonSchema.object({
  orgs: jsonSchema.array(jsonSchema.string(), { description: 'GitHub organization names' }),
  installationIds: jsonSchema.array(jsonSchema.number(), { description: 'GitHub App installation IDs' }),
});

const TransferStartBodySchema: JsonSchemaObject = jsonSchema.object({
  to: jsonSchema.string({ description: 'Recipient principal ID (user:<slug>)' }),
  notes: jsonSchema.string({ description: 'Transfer message or justification' }),
}, { required: ['to'] });

const ConnectionImportBodySchema: JsonSchemaObject = jsonSchema.object({
  credentials: jsonSchema.object({}, { description: 'Provider connection credentials' }),
  token: jsonSchema.string({ description: 'Access token or API key' }),
});

const SubscriptionConnectBodySchema: JsonSchemaObject = jsonSchema.object({
  templateId: jsonSchema.string({ description: 'Subscription template identifier' }),
  subscriberAttested: jsonSchema.boolean({ description: 'Must be true confirming subscription ownership' }),
  scope: jsonSchema.string({ description: 'Subscription scope', enum: ['factory', 'personal'] }),
  name: jsonSchema.string({ description: 'Display name for the subscription connection' }),
  ownerPrincipalId: jsonSchema.string({ description: 'Owner principal ID for personal subscriptions' }),
}, { required: ['templateId', 'subscriberAttested'] });

const SubscriptionReconnectBodySchema: JsonSchemaObject = jsonSchema.object({
  subscriberAttested: jsonSchema.boolean({ description: 'Confirm re-attestation of subscription terms' }),
});

const SubscriptionModelAdmitBodySchema: JsonSchemaObject = jsonSchema.object({
  model: jsonSchema.string({ description: 'Model identifier' }),
  displayName: jsonSchema.string({ description: 'Display name for model' }),
  price: jsonSchema.object({
    inputPerMillion: jsonSchema.number({ description: 'Input token cost' }),
    outputPerMillion: jsonSchema.number({ description: 'Output token cost' }),
  }),
}, { required: ['model'] });

const SubscriptionUpdateBodySchema: JsonSchemaObject = jsonSchema.object({
  name: jsonSchema.string({ description: 'Updated display name for subscription connection' }),
}, { required: ['name'] });

const IdentityLinkBodySchema: JsonSchemaObject = jsonSchema.object({
  actor: jsonSchema.string({ description: 'Legacy principal actor (cloudflare:, oidc:, token:, or user:). Stored as given. Required when principalName is omitted.' }),
  principalName: jsonSchema.string({ description: "Friendly name of the factory person (exact display name, case-insensitive). The link is stored as that principal's id. Required when actor is omitted. An ambiguous name is refused." }),
  channel: jsonSchema.string({ description: 'The id of the slack or discord channel to link through. Needed for a new slack or discord link when more than one channel of that kind is set up.' }),
  name: jsonSchema.string({ description: 'External display name' }),
  roles: jsonSchema.array(jsonSchema.string(), { description: 'Global roles mapped to this identity' }),
  agentRoles: jsonSchema.object({}, { description: 'Agent-scoped role mappings' }),
}, { description: 'Send actor, principalName, or both when they name the same person.' });

const MyIdentityAddBodySchema: JsonSchemaObject = jsonSchema.object({
  provider: jsonSchema.string({ description: 'Channel to link: webui, discord, slack, teams, github, buzz or cli' }),
  id: jsonSchema.string({ description: 'The channel identity being claimed' }),
}, { required: ['provider', 'id'], description: 'Self-service link request. A channel without a proof flow is refused with 403 channel_proof_unavailable.' });

const ApiKeyCreateBodySchema: JsonSchemaObject = jsonSchema.object({
  name: jsonSchema.string({ description: 'Human-readable description or label' }),
  owner: jsonSchema.string({ description: 'Principal ID who owns the key (defaults to caller)' }),
  roles: jsonSchema.array(jsonSchema.string(), { description: 'Roles granted to service API key' }),
  deviceFamily: jsonSchema.string({ description: 'Device family or client class (e.g. cli, mcp:<client_id>)' }),
  scopes: jsonSchema.object({
    readOnly: jsonSchema.boolean({ description: 'Whether key is restricted to read-only operations' }),
    toolsets: jsonSchema.array(jsonSchema.string(), { description: 'Permitted MCP toolset names' }),
  }, { description: 'Key scopes bounding authority' }),
  expiresAt: {
    type: ['string', 'null'],
    format: 'date-time',
    description: 'ISO-8601 expiration timestamp or null for non-expiring',
  },
});

const ApiKeyRotateBodySchema: JsonSchemaObject = jsonSchema.object({
  expiresAt: jsonSchema.string({ description: 'Updated ISO-8601 expiration timestamp' }),
  graceSeconds: jsonSchema.integer({
    minimum: 0,
    maximum: 604800,
    description: 'Seconds the previous secret keeps working. The break-glass key is revoked immediately; a positive value is refused (400 invalid_grace).',
  }),
});

const IdpSetupBodySchema: JsonSchemaObject = jsonSchema.object({
  providers: jsonSchema.array(jsonSchema.object({
    id: jsonSchema.string({ description: 'Provider identifier' }),
    issuer: jsonSchema.string({ description: 'OIDC issuer URL' }),
    clientId: jsonSchema.string({ description: 'OIDC client ID' }),
    clientSecret: jsonSchema.string({ description: 'OIDC client secret' }),
    name: jsonSchema.string({ description: 'Display name' }),
  }, { required: ['id', 'issuer', 'clientId'] }), { description: 'Identity provider configurations' }),
}, { required: ['providers'] });

const GroupMappingListSchema: JsonSchemaObject = jsonSchema.object({
  claim: jsonSchema.string({ description: 'The sign-in claim read for groups (always groups)' }),
  roles: jsonSchema.array(jsonSchema.string(), { description: 'Roles a group can be mapped to' }),
  mappings: jsonSchema.array(jsonSchema.object({
    provider: jsonSchema.string({ description: 'Sign-in provider id' }),
    group: jsonSchema.string({ description: 'Group name as the provider sends it in the groups claim' }),
    role: jsonSchema.string({ description: 'Role members of the group receive at sign-in' }),
  }), { description: 'Every stored mapping' }),
});

const GroupMappingSetResponseSchema: JsonSchemaObject = jsonSchema.object({
  provider: jsonSchema.string({ description: 'Sign-in provider id' }),
  mappings: jsonSchema.array(jsonSchema.object({
    group: jsonSchema.string({ description: 'Group name' }),
    role: jsonSchema.string({ description: 'Role granted at sign-in' }),
  }), { description: 'The mappings now stored for this provider' }),
});

const GroupMappingSetBodySchema: JsonSchemaObject = jsonSchema.object({
  mappings: jsonSchema.array(jsonSchema.object({
    group: jsonSchema.string({ description: 'Group name as the provider sends it in the groups claim' }),
    role: jsonSchema.string({ enum: ['admin', 'operator', 'viewer'], description: 'Role members receive at their next sign-in' }),
  }, { required: ['group', 'role'] }), { description: 'The full list of mappings for this provider; replaces what was there' }),
}, { required: ['mappings'] });

const AuthMigrationImportBodySchema: JsonSchemaObject = jsonSchema.object({
  reissueKeys: jsonSchema.boolean({ description: 'Whether to reissue API keys during migration' }),
});

const RuntimeRolloutBodySchema: JsonSchemaObject = jsonSchema.object({
  repo: jsonSchema.string({ description: 'Git repository URL' }),
  commit: jsonSchema.string({ description: 'Pinned 40-character commit SHA' }),
  image: jsonSchema.string({ description: 'Pinned container image digest (image@sha256:...)' }),
}, { required: ['repo', 'commit', 'image'] });

const AgentImportBodySchema: JsonSchemaObject = jsonSchema.object({
  bundle: jsonSchema.object({}, { description: 'Agent bundle archive or manifest' }),
  agent: jsonSchema.object({}, { description: 'Agent definition' }),
});

const RoleAssignmentBodySchema: JsonSchemaObject = jsonSchema.object({
  role: jsonSchema.string({ description: 'Role name assigned to subject on agent' }),
}, { required: ['role'] });

const SkillDefaultsBodySchema: JsonSchemaObject = jsonSchema.object({
  defaults: jsonSchema.array(jsonSchema.object({
    id: jsonSchema.string({ description: 'Skill package ID' }),
    version: jsonSchema.string({ description: 'Semantic version' }),
    holds: jsonSchema.object({}, { description: 'Hold overrides' }),
  }, { required: ['id', 'version'] })),
}, { required: ['defaults'] });

const SkillRegisterBodySchema: JsonSchemaObject = jsonSchema.object({
  id: jsonSchema.string({ description: 'Skill package identifier' }),
  version: jsonSchema.string({ description: 'Semantic version string' }),
  manifest: jsonSchema.object({}, { description: 'Skill manifest specification' }),
  repo: jsonSchema.string({ description: 'Repository URL' }),
  commit: jsonSchema.string({ description: 'Commit SHA' }),
}, { required: ['id', 'version'] });

const DecisionReasonBodySchema: JsonSchemaObject = jsonSchema.object({
  reason: jsonSchema.string({ description: 'Administrative justification' }),
});

const TrainingCapBodySchema: JsonSchemaObject = jsonSchema.object({
  capUsd: jsonSchema.number({ description: 'Training account budget limit in USD', minimum: 0 }),
}, { required: ['capUsd'] });

const TrainingBaselineBodySchema: JsonSchemaObject = jsonSchema.object({
  cases: jsonSchema.array(jsonSchema.object({}, { description: 'Evaluation benchmark test cases' })),
}, { required: ['cases'] });

const TrainingRunBodySchema: JsonSchemaObject = jsonSchema.object({
  model: jsonSchema.string({ description: 'AI model used for training run' }),
  costUsd: jsonSchema.number({ description: 'Training run spend' }),
  outputs: jsonSchema.object({}, { description: 'Training evaluation metrics and outputs' }),
});

const SkillModelBodySchema: JsonSchemaObject = jsonSchema.object({
  model: jsonSchema.string({ description: 'Offered model identifier, or null to clear' }),
});

const SkillGroupBodySchema: JsonSchemaObject = jsonSchema.object({
  groupId: jsonSchema.string({ description: 'Target group ID' }),
}, { required: ['groupId'] });

const PublishRequestBodySchema: JsonSchemaObject = jsonSchema.object({
  notes: jsonSchema.string({ description: 'Publication justification' }),
});

const GroupCreateBodySchema: JsonSchemaObject = jsonSchema.object({
  id: jsonSchema.string({ description: 'Group slug identifier (1-64 lowercase alphanumeric, dot, hyphen or underscore)' }),
  name: jsonSchema.string({ description: 'Human-readable group name (1-255 characters)' }),
  description: jsonSchema.string({ description: 'Group description (up to 1000 characters)' }),
  roles: jsonSchema.array(jsonSchema.string(), { description: 'Scoped skill roles assigned to group' }),
  members: jsonSchema.array(jsonSchema.string(), { description: 'Initial member principal IDs' }),
}, { required: ['id', 'name'] });

const GroupUpdateBodySchema: JsonSchemaObject = jsonSchema.object({
  name: jsonSchema.string({ description: 'Updated group name (1-255 characters)' }),
  description: jsonSchema.string({ description: 'Updated description (up to 1000 characters)' }),
  roles: jsonSchema.array(jsonSchema.string(), { description: 'Updated scoped skill roles' }),
});

const GroupMemberAddBodySchema: JsonSchemaObject = jsonSchema.object({
  member: jsonSchema.string({ description: 'Principal ID to add to group' }),
}, { required: ['member'] });

const SubagentRegisterBodySchema: JsonSchemaObject = jsonSchema.object({
  id: jsonSchema.string({ description: 'Subagent identifier' }),
  name: jsonSchema.string({ description: 'Subagent display name' }),
  description: jsonSchema.string({ description: 'Task specialization description' }),
  prompt: jsonSchema.string({ description: 'Subagent system prompt instructions' }),
  skills: jsonSchema.array(jsonSchema.string(), { description: 'Required skills' }),
}, { required: ['id'] });

const SubagentModelsBodySchema: JsonSchemaObject = jsonSchema.object({
  approvedModels: jsonSchema.array(jsonSchema.string(), { description: 'List of offered models allowed for subagent' }),
}, { required: ['approvedModels'] });

const SystemProposalBodySchema: JsonSchemaObject = jsonSchema.object({
  id: jsonSchema.string({ description: 'System identifier' }),
  name: jsonSchema.string({ description: 'System display name' }),
  upstream: jsonSchema.string({ description: 'Upstream base URL' }),
  routes: jsonSchema.array(jsonSchema.string(), { description: 'Routes provided by this system' }),
  credential: jsonSchema.object({
    secret: jsonSchema.string({ description: 'Platform secret name bound to system' }),
  }),
}, { required: ['id'] });

const ConnectorAddBodySchema: JsonSchemaObject = jsonSchema.object({
  buzzUpstream: jsonSchema.string({ description: 'Optional Buzz relay https URL used when adding the Buzz connector.' }),
});
const SystemFromTemplateBodySchema: JsonSchemaObject = jsonSchema.object({
  template: jsonSchema.string({ description: 'Template id from the system template library' }),
  value: jsonSchema.string({ description: "The template's one credential. Write-only: stored under the reserved runtime prefix, never returned or ledgered" }),
}, { required: ['template', 'value'] });

const SystemDecisionBodySchema: JsonSchemaObject = jsonSchema.object({
  version: jsonSchema.integer({ description: 'Proposal version being decided' }),
  reason: jsonSchema.string({ description: 'Administrative decision notes' }),
});

// Internal Mutating Schemas
const CliTokenExchangeBodySchema: JsonSchemaObject = jsonSchema.object({
  token: jsonSchema.string({ description: 'One-time CLI token from browser sign-in' }),
});

const OAuthClientRegisterBodySchema: JsonSchemaObject = jsonSchema.object({
  redirect_uris: jsonSchema.array(jsonSchema.string({ description: 'Redirect URI' }), { description: 'Allowed client redirect URIs' }),
  client_name: jsonSchema.string({ description: 'Human-readable client application name' }),
  grant_types: jsonSchema.array(jsonSchema.string({ description: 'Grant type' }), { description: 'Supported grant types' }),
  response_types: jsonSchema.array(jsonSchema.string({ description: 'Response type' }), { description: 'Supported response types' }),
  token_endpoint_auth_method: jsonSchema.string({ description: 'Client authentication method', enum: ['none'] }),
}, { required: ['redirect_uris'] });

const OAuthConsentDecisionBodySchema: JsonSchemaObject = jsonSchema.object({
  consent_nonce: jsonSchema.string({ description: 'Pending consent authorization nonce' }),
  csrf_token: jsonSchema.string({ description: 'CSRF token' }),
  decision: jsonSchema.string({ description: 'User consent decision', enum: ['approve', 'deny'] }),
});

const OAuthTokenBodySchema: JsonSchemaObject = jsonSchema.object({
  grant_type: jsonSchema.string({
    description: 'device_code is RFC 8628. token-exchange is private-host only.',
    enum: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:device_code', 'urn:ietf:params:oauth:grant-type:token-exchange'],
  }),
  code: jsonSchema.string({ description: 'Authorization code (for authorization_code grant)' }),
  client_id: jsonSchema.string({ description: 'OAuth client identifier' }),
  redirect_uri: jsonSchema.string({ description: 'Redirect URI passed in authorization request' }),
  code_verifier: jsonSchema.string({ description: 'PKCE code verifier' }),
  refresh_token: jsonSchema.string({ description: 'Rotating refresh token (for refresh_token grant)' }),
  subject_token: jsonSchema.string({
    description: 'RFC 8693 subject token: base64url JSON of a SigV4-presigned STS GetCallerIdentity request ({method,url,headers,body})',
  }),
  subject_token_type: jsonSchema.string({
    description: 'RFC 8693 subject token type for workload identity',
    enum: ['urn:beercanlabs:params:aws:sts-get-caller-identity'],
  }),
  resource: jsonSchema.string({ description: 'RFC 8707 resource. Required for token-exchange; a canonical api or mcp audience.' }),
  device_code: jsonSchema.string({ description: 'RFC 8628 device code (for the device_code grant)' }),
}, { required: ['grant_type'] });

const DeviceAuthorizationBodySchema: JsonSchemaObject = jsonSchema.object({
  client_id: jsonSchema.string({ description: 'Registered public OAuth client identifier' }),
  scope: jsonSchema.string({ description: 'Space-delimited OAuth scopes' }),
  resource: jsonSchema.string({ description: 'RFC 8707 resource indicator (factory api or mcp audience)' }),
}, { required: ['client_id'] });

const OAuthRevokeBodySchema: JsonSchemaObject = jsonSchema.object({
  token: jsonSchema.string({ description: 'Token to revoke (access token or refresh token)' }),
  token_type_hint: jsonSchema.string({ description: 'Optional token type hint', enum: ['access_token', 'refresh_token'] }),
}, { required: ['token'] });

const SubagentSpawnBodySchema: JsonSchemaObject = jsonSchema.object({
  subagentId: jsonSchema.string({ description: 'Subagent identifier to spawn' }),
  input: jsonSchema.object({}, { description: 'Initial input for subagent' }),
});

const RunWakeTargetBodySchema: JsonSchemaObject = jsonSchema.object({
  input: jsonSchema.object({}, { description: 'Input payload' }),
});

const RunReplyBodySchema: JsonSchemaObject = jsonSchema.object({
  content: jsonSchema.string({ description: 'Reply text from agent turn' }),
  turnId: jsonSchema.string({ description: 'Associated turn ID' }),
}, { required: ['content'] });

const RunDmBodySchema: JsonSchemaObject = jsonSchema.object({
  content: jsonSchema.string({ description: 'DM text for the verified caller or the agent owner' }),
  surface: jsonSchema.string({ description: 'A surface that declares private_dm; omitted means the preferred DM surface' }),
  to: jsonSchema.string({ description: 'Recipient actor: only the verified caller or the agent owner' }),
  handoffRetry: jsonSchema.boolean({ description: 'True when retrying a PA group-to-DM handoff; failures on retry record PA_DM_HANDOFF_FAILED.' }),
}, { required: ['content'] });

const RunConsoleDmBodySchema: JsonSchemaObject = jsonSchema.object({
  content: jsonSchema.string({ description: 'Unprompted console DM text for the verified caller or the agent owner' }),
  to: jsonSchema.string({ description: 'Recipient actor: only the verified caller or the agent owner' }),
}, { required: ['content'] });

const RunPreferredDmBodySchema: JsonSchemaObject = jsonSchema.object({
  surface: jsonSchema.string({ description: 'A reachable strictly-1:1 private DM surface id' }),
}, { required: ['surface'] });

const RunRoleRequestsBodySchema: JsonSchemaObject = jsonSchema.object({
  roles: jsonSchema.array(jsonSchema.string(), { description: 'Roles requested by run' }),
}, { required: ['roles'] });

const RunPrivacyRequestsBodySchema: JsonSchemaObject = jsonSchema.object({
  action: jsonSchema.string({ enum: ['unprotect', 'protect', 'share', 'revoke'], description: 'Privacy settings change action' }),
  source: jsonSchema.string({ description: 'Specific skill/account source for unprotect or protect' }),
  role: jsonSchema.string({ description: 'Agent role name for share or revoke' }),
  categories: jsonSchema.array(jsonSchema.string(), { description: 'Protected data categories (mail, calendar, files, health, finance, contacts, conversations)' }),
}, { required: ['action'] });

const LedgerEventBodySchema: JsonSchemaObject = jsonSchema.object({
  agentId: jsonSchema.string({ description: 'Agent associated with ledger event' }),
  type: jsonSchema.string({ description: 'Event category type' }),
  eventId: jsonSchema.string({ description: 'Optional id the writer gives this event (letters, digits, . _ : -; at most 128). Sent again by the same writer it is acknowledged with duplicate: true and not stored twice' }),
  occurredAt: jsonSchema.string({ description: 'Optional ISO 8601 time the event happened; the row keeps its own arrival time' }),
}, { required: ['agentId', 'type'] });

const EgressApprovalBodySchema: JsonSchemaObject = jsonSchema.object({
  agentId: jsonSchema.string({ description: 'Requesting agent ID' }),
  route: jsonSchema.string({ description: 'Target egress route' }),
}, { required: ['agentId', 'route'] });

const EgressHoldBodySchema: JsonSchemaObject = jsonSchema.object({
  agentId: jsonSchema.string({ description: 'Requesting agent ID' }),
  skillId: jsonSchema.string({ description: 'Skill holding action' }),
  action: jsonSchema.string({ description: 'Held action name' }),
}, { required: ['agentId', 'skillId', 'action'] });

const SecretCheckoutBodySchema: JsonSchemaObject = jsonSchema.object({
  runId: jsonSchema.string({ description: 'The live run the secret is for' }),
  approvalId: jsonSchema.string({ description: 'The approval given for route "keymaster" and tool "checkout:<gatedSecret>"' }),
  gatedSecret: jsonSchema.string({ description: 'Declared name of the gated secret' }),
  turnId: jsonSchema.string({ description: 'Turn the secret is used in' }),
  proofHash: jsonSchema.string({ description: 'argsSha256 of the approved request' }),
}, { required: ['runId', 'approvalId', 'gatedSecret', 'turnId', 'proofHash'] });

const McpRpcBodySchema: JsonSchemaObject = jsonSchema.object({
  method: jsonSchema.string({ description: 'JSON-RPC MCP method name' }),
  params: jsonSchema.object({}, { description: 'JSON-RPC parameters object' }),
}, { required: ['method'] });

const ConnectionTokenBodySchema: JsonSchemaObject = jsonSchema.object({
  connection: jsonSchema.string({ description: 'Connection ID' }),
}, { required: ['connection'] });

const AddonAssertionBodySchema: JsonSchemaObject = jsonSchema.object({
  runId: jsonSchema.string({ description: 'The live run making the call' }),
  agentId: jsonSchema.string({ description: 'The agent that run belongs to' }),
  addon: jsonSchema.string({ description: 'Add-on name' }),
}, { required: ['runId', 'agentId', 'addon'] });

const SubscriptionTokenBodySchema: JsonSchemaObject = jsonSchema.object({
  connection: jsonSchema.string({ description: 'Subscription connection ID' }),
}, { required: ['connection'] });

const GatekeeperRoutesBodySchema: JsonSchemaObject = jsonSchema.object({
  routes: jsonSchema.array(jsonSchema.string(), { description: 'Route names' }),
}, { required: ['routes'] });

const MintGitHubTokenBodySchema: JsonSchemaObject = jsonSchema.object({
  agentId: jsonSchema.string({ description: 'Agent ID' }),
}, { required: ['agentId'] });

const GenericObjectBodySchema: JsonSchemaObject = jsonSchema.object({
  payload: jsonSchema.object({}, { description: 'Generic payload' }),
});

// Reusable Query Schemas
const LedgerQuerySchema: JsonSchemaObject = jsonSchema.object({
  agent: jsonSchema.string({ description: 'Filter by agent ID' }),
  agentId: jsonSchema.string({ description: 'Filter by agent ID (alias)' }),
  from: jsonSchema.string({ description: 'Start ISO timestamp' }),
  to: jsonSchema.string({ description: 'End ISO timestamp' }),
  limit: jsonSchema.integer({ description: 'Max events to return (1-1000)', minimum: 1, maximum: 1000 }),
  offset: jsonSchema.integer({ description: 'Pagination offset', minimum: 0 }),
});

const RunsQuerySchema: JsonSchemaObject = jsonSchema.object({
  agent: jsonSchema.string({ description: 'Filter by agent ID' }),
  active: jsonSchema.boolean({ description: 'Filter only active (non-terminal) runs' }),
  limit: jsonSchema.integer({ description: 'Max runs to return (1-1000)', minimum: 1, maximum: 1000 }),
  offset: jsonSchema.integer({ description: 'Pagination offset', minimum: 0 }),
});

const RunLogsQuerySchema: JsonSchemaObject = jsonSchema.object({
  limit: jsonSchema.integer({ description: 'Max lines. Default 200, cap 1000.', minimum: 1, maximum: 1000, default: 200 }),
  cursor: jsonSchema.string({ description: 'Page cursor' }),
});

const AuthzCheckQuerySchema: JsonSchemaObject = jsonSchema.object({
  privilege: jsonSchema.string({ description: 'Bouncer privilege name to test' }),
  agentId: jsonSchema.string({ description: 'Optional agent ID scope for check' }),
  skillId: jsonSchema.string({ description: 'Optional skill ID scope for check' }),
}, { required: ['privilege'] });

const RepliesQuerySchema: JsonSchemaObject = jsonSchema.object({
  after: jsonSchema.integer({ description: 'Return console replies after sequence number' }),
});

const ConversationReplyItemSchema: JsonSchemaObject = jsonSchema.object({
  seq: jsonSchema.integer({ description: 'Monotonic console sequence number' }),
  turnId: jsonSchema.string({ description: 'Turn this reply answers, when the reply is to a console turn' }),
  runId: jsonSchema.string({ description: 'Run that authored the reply' }),
  content: jsonSchema.string({ description: 'Reply text' }),
  footnote: jsonSchema.string({ description: 'AP3 footnote when the run used no tools or no model' }),
  at: jsonSchema.string({ description: 'ISO timestamp of the reply' }),
  conversationId: jsonSchema.string({ description: 'Live conversation id when the turn was speak-as' }),
  agentId: jsonSchema.string({ description: 'Agent that authored the reply' }),
  frontDoorAgentId: jsonSchema.string({ description: 'Front-door agent the person addressed, when a hand-off routed the turn' }),
  kind: jsonSchema.string({ description: 'dm when the item is an unprompted console DM' }),
  unprompted: jsonSchema.boolean({ description: 'True for an unprompted console DM' }),
  unread: jsonSchema.boolean({ description: 'False once the reader has collected the DM' }),
});

const ActiveHandoffSchema: JsonSchemaObject = jsonSchema.object({
  holder: jsonSchema.string({ description: 'Agent currently holding the conversation' }),
  frontDoor: jsonSchema.string({ description: 'Front-door agent the person opened' }),
  handedAt: jsonSchema.string({ description: 'ISO timestamp of the hand-off' }),
  summary: jsonSchema.string({ description: 'Hand-off summary given to the holder' }),
}, { required: ['holder', 'frontDoor', 'handedAt'] });

const RepliesResponseSchema: JsonSchemaObject = jsonSchema.object({
  replies: jsonSchema.array(ConversationReplyItemSchema, { description: 'Replies and DMs for this reader, after `after`' }),
  handoff: {
    type: ['object', 'null'],
    description: 'Active hand-off for this reader on this front-door agent, or null',
    properties: ActiveHandoffSchema.properties,
    required: ActiveHandoffSchema.required,
  },
  conversationId: jsonSchema.string({ description: 'Echo of the conversationId query when one was given' }),
  cause: jsonSchema.string({ description: 'Why no reply can arrive for an unanswered turn' }),
}, { required: ['replies', 'handoff'] });

const OperatorHandbackResponseSchema: JsonSchemaObject = jsonSchema.object({
  ok: jsonSchema.boolean({ description: 'Operation execution status' }),
  returnedTo: jsonSchema.string({ description: 'Front-door agent future turns return to' }),
  cleared: jsonSchema.boolean({ description: 'True when a live hold was cleared' }),
}, { required: ['ok', 'returnedTo', 'cleared'] });

const GrantsQuerySchema: JsonSchemaObject = jsonSchema.object({
  subject: jsonSchema.string({ description: 'Filter by subject principal or group' }),
  scopeKind: jsonSchema.string({ description: 'Filter by scope kind (fleet, agent, skill)' }),
  scopeId: jsonSchema.string({ description: 'Filter by scope entity ID' }),
  includeExpired: jsonSchema.boolean({ description: 'Include expired grants' }),
});

const KeysQuerySchema: JsonSchemaObject = jsonSchema.object({
  owner: jsonSchema.string({ description: 'Filter keys by owner principal ID' }),
});

const PrincipalsQuerySchema: JsonSchemaObject = jsonSchema.object({
  includeRetired: jsonSchema.boolean({ description: 'Set to true to include retired people (default: hidden)' }),
});

const SchedulesQuerySchema: JsonSchemaObject = jsonSchema.object({
  agent: jsonSchema.string({ description: 'Filter schedules by agent ID' }),
  agentId: jsonSchema.string({ description: 'Filter schedules by agent ID (alias)' }),
});

const GroupsQuerySchema: JsonSchemaObject = jsonSchema.object({
  member: jsonSchema.string({ description: 'Filter groups by member principal ID' }),
});

const PackageFileQuerySchema: JsonSchemaObject = jsonSchema.object({
  path: jsonSchema.string({ description: 'Relative file path inside skill package' }),
}, { required: ['path'] });

const SpendReportQuerySchema: JsonSchemaObject = jsonSchema.object({
  period: jsonSchema.string({ description: 'Accounting period: current or last', enum: ['current', 'last'] }),
});

const HealthResponseSchema: JsonSchemaObject = jsonSchema.object({
  status: jsonSchema.string({ description: 'Service health status' }),
  privateHealthPort: jsonSchema.boolean({ description: 'Whether the private probe listener is configured. Never the port number or bind address (#605).' }),
}, { required: ['status'] });

const SetupStatusResponseSchema: JsonSchemaObject = jsonSchema.object({
  setupComplete: jsonSchema.boolean({ description: 'Whether an identity provider is configured' }),
  providers: jsonSchema.array(jsonSchema.string({ description: 'Configured identity provider id' })),
  breakGlassAlert: jsonSchema.boolean({ description: 'Whether a break-glass key was used and not yet rotated' }),
  bootstrapAdmin: jsonSchema.string({ description: 'Startup result of FACTORY_BOOTSTRAP_ADMIN', enum: ['bootstrapped', 'ignored', 'unset'] }),
  recoveryRunbook: jsonSchema.string({ description: 'Repo path or configured https URL of the lockout recovery runbook. No secret, account, or address.' }),
  lastLockoutRecoveredAt: { type: ['string', 'null'], description: 'Timestamp of the newest LOCKOUT_RECOVERED ledger row, or null when none exists' },
}, { required: ['setupComplete', 'providers', 'breakGlassAlert', 'bootstrapAdmin', 'recoveryRunbook', 'lastLockoutRecoveredAt'] });

const BootstrapBodySchema: JsonSchemaObject = jsonSchema.object({
  token: jsonSchema.string({ description: 'The one-time bootstrap token the installer minted' }),
  email: jsonSchema.string({ description: 'Email of the first admin' }),
  idps: jsonSchema.array(jsonSchema.object({}, { additionalProperties: true }), { description: 'Optional sign-in providers to set, only while none are configured (same shape as PUT /api/v1/setup/idp providers)' }),
}, { required: ['token', 'email'] });

const BootstrapResponseSchema: JsonSchemaObject = jsonSchema.object({
  adminId: jsonSchema.string({ description: 'Principal id of the first admin' }),
  idpApplied: jsonSchema.boolean({ description: 'Whether the supplied providers were set' }),
  setupComplete: jsonSchema.boolean({ description: 'Whether a sign-in provider is configured' }),
  providers: jsonSchema.array(jsonSchema.string({ description: 'Configured identity provider id' })),
  signIn: jsonSchema.object({ path: jsonSchema.string({ description: 'Login page path' }) }, { required: ['path'] }),
}, { required: ['adminId', 'idpApplied', 'setupComplete', 'providers', 'signIn'] });

const SetupStateResponseSchema: JsonSchemaObject = jsonSchema.object({
  state: jsonSchema.string({ description: 'unconfigured, claimed, verifying or locked' }),
  recoveryOpen: jsonSchema.boolean({ description: 'Locked, and a setup code issued after the lock is waiting (recovery)' }),
}, { required: ['state', 'recoveryOpen'] });

const SetupClaimBodySchema: JsonSchemaObject = jsonSchema.object({
  code: jsonSchema.string({ description: 'The one-time setup code (factory setup code --deployment <id>)' }),
}, { required: ['code'] });

const SetupSessionResponseSchema: JsonSchemaObject = jsonSchema.object({
  state: jsonSchema.string({ description: 'unconfigured, claimed, verifying or locked' }),
  recovery: jsonSchema.boolean({ description: 'This session reopened a locked deployment (recovery)' }),
  idleExpiresAt: jsonSchema.string({ description: 'When the session ends without use' }),
  expiresAt: jsonSchema.string({ description: 'When the session ends regardless' }),
  callbackBase: jsonSchema.string({ description: 'Redirect URI prefix: append <provider>/callback' }),
  callbackBases: jsonSchema.array(jsonSchema.string({ description: 'Redirect URI prefix for one login host: append <provider>/callback' })),
  pending: { type: ['object', 'null'], description: 'The provider and admin email being set up, or null. No secret.' },
  lastTest: { type: ['object', 'null'], description: 'The last failed test sign-in, or null' },
}, { required: ['state', 'recovery', 'idleExpiresAt', 'expiresAt', 'pending', 'lastTest'] });

const SetupProviderBodySchema: JsonSchemaObject = jsonSchema.object({
  provider: jsonSchema.object({}, { additionalProperties: true, description: 'id (google, entra, oidc, cloudflare), clientId, and issuer, tenant or allowedDomains where they apply' }),
  clientSecret: jsonSchema.string({ description: 'The OAuth client secret; kept in the factory secret store as IDP_<KIND>_CLIENT_SECRET, never returned' }),
  adminEmail: jsonSchema.string({ description: 'The first admin; must match the verified email of the test sign-in' }),
}, { required: ['provider', 'adminEmail'] });

const SetupTestResponseSchema: JsonSchemaObject = jsonSchema.object({
  startUrl: jsonSchema.string({ description: 'One-use sign-in link on the login host' }),
  expiresAt: jsonSchema.string({ description: 'When the link stops working' }),
}, { required: ['startUrl', 'expiresAt'] });

const IdpTestStateSchema: JsonSchemaObject = jsonSchema.object({
  callbackBase: jsonSchema.string({ description: 'Login host origin; the OAuth redirect URI is <callbackBase>/api/v1/auth/<kind>/callback' }),
  callbackBases: jsonSchema.array(jsonSchema.string({ description: 'One login origin; register <origin>/api/v1/auth/<kind>/callback' })),
  pending: jsonSchema.object({}, { additionalProperties: true, description: 'The provider waiting for a test sign-in, and who must sign in (null when none)' }),
  lastTest: jsonSchema.object({}, { additionalProperties: true, description: 'The outcome of the last provider test (null when none)' }),
}, { required: ['pending', 'lastTest'] });

const IdpTestStartSchema: JsonSchemaObject = jsonSchema.object({
  provider: jsonSchema.object({}, { additionalProperties: true, description: 'The provider to add or change (same shape as PUT /api/v1/setup/idp providers, without clientSecretRef)' }),
  clientSecret: jsonSchema.string({ description: 'The OAuth client secret; the factory keeps it in its secret store' }),
  returnOrigin: jsonSchema.string({ description: "The console origin to return to after the test (one of the factory's own)" }),
}, { required: ['provider'] });

const SetupSessionEndResponseSchema: JsonSchemaObject = jsonSchema.object({
  ended: jsonSchema.boolean({ description: 'Whether a live session was ended' }),
}, { required: ['ended'] });

const RolesQuerySchema: JsonSchemaObject = jsonSchema.object({
  held: jsonSchema.string({ description: 'Filter by held role name' }),
});

const ApprovalsQuerySchema: JsonSchemaObject = jsonSchema.object({
  state: jsonSchema.string({ description: 'Filter approvals by state (pending, approved, rejected)' }),
  kind: jsonSchema.string({ description: 'Filter approvals by kind', enum: ['tool', 'held', 'change', 'decision'] }),
});

const ConnectionsStartQuerySchema: JsonSchemaObject = jsonSchema.object({
  scopes: jsonSchema.string({ description: 'Optional space- or comma-delimited OAuth scopes' }),
});

const SubscriptionsQuerySchema: JsonSchemaObject = jsonSchema.object({
  scope: jsonSchema.string({ description: 'Filter by scope: factory or personal', enum: ['factory', 'personal'] }),
});

const StreamQuerySchema: JsonSchemaObject = jsonSchema.object({
  agent: jsonSchema.string({ description: 'Filter events by agent ID' }),
});

export const RAW_CONTROL_PLANE_ROUTES: readonly ControlPlaneRoute[] = [
  {
    operationId: "get_ui",
    method: "GET",
    pattern: "/ui",
    summary: "Factory web UI HTML",
    description: "Factory web UI HTML (session-gated, S12)",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "ui-session",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_login_page",
    method: "GET",
    pattern: "/login",
    summary: "Factory login page",
    description: "Factory login page (S12)",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "login-page",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "start_idp_login",
    method: "GET",
    pattern: "/api/v1/auth/:idp/start",
    summary: "Begin IdP sign-in",
    description: "Begin IdP sign-in (S12)",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "login-start",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "callback_idp_login",
    method: "GET",
    pattern: "/api/v1/auth/:idp/callback",
    summary: "IdP sign-in callback",
    description: "IdP sign-in callback (S12)",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "login-callback",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "exchange_cli_token",
    method: "POST",
    pattern: "/api/v1/auth/cli/token",
    summary: "CLI key exchange after browser sign-in",
    description: "CLI key exchange after browser sign-in (S13)",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "login-cli-token",
    requestBodySchema: CliTokenExchangeBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "logout_session",
    method: "POST",
    pattern: "/api/v1/auth/logout",
    summary: "Sign out",
    description: "Sign out (S12)",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "logout",
    noRequestBody: true,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "exchange_bff_browser_token",
    method: "POST",
    pattern: "/api/v1/auth/bff/token",
    summary: "Exchange the factory session for a browser access token",
    description: "First-party BFF exchange (#623). The session cookie stays off the neck. The refresh token is not returned.",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "bff-browser-token",
    noRequestBody: true,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_oauth_protected_resource_metadata",
    method: "GET",
    pattern: "/.well-known/oauth-protected-resource",
    summary: "OAuth 2.0 Protected Resource Metadata",
    description: "RFC 9728 OAuth 2.0 Protected Resource Metadata",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "oauth-protected-resource-metadata",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_oauth_protected_resource_mcp_metadata",
    method: "GET",
    pattern: "/.well-known/oauth-protected-resource/mcp",
    summary: "OAuth 2.0 Protected Resource Metadata for MCP",
    description: "RFC 9728 OAuth 2.0 Protected Resource Metadata for MCP endpoint",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "oauth-protected-resource-metadata",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_oauth_authorization_server_metadata",
    method: "GET",
    pattern: "/.well-known/oauth-authorization-server",
    summary: "OAuth 2.0 Authorization Server Metadata",
    description: "RFC 8414 OAuth 2.0 Authorization Server Metadata",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "oauth-authorization-server-metadata",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_openid_configuration",
    method: "GET",
    pattern: "/.well-known/openid-configuration",
    summary: "OpenID Connect Discovery document",
    description: "OpenID Connect Discovery 1.0 metadata for the factory authorization server (issuer, jwks_uri, ES256)",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "oauth-openid-configuration",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_as_jwks",
    method: "GET",
    pattern: "/jwks",
    summary: "Authorization server JSON Web Key Set",
    description: "Public JWKS for factory AS signing keys (ES256, kid rotation)",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "oauth-jwks",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_as_jwks_well_known",
    method: "GET",
    pattern: "/.well-known/jwks.json",
    summary: "Authorization server JSON Web Key Set (well-known alias)",
    description: "Alias of GET /jwks (RFC 7517 / common OIDC convention)",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "oauth-jwks",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "register_oauth_client",
    method: "POST",
    pattern: "/api/v1/auth/register",
    summary: "Dynamic client registration",
    description: "RFC 7591 Dynamic Client Registration endpoint",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "oauth-client-registration",
    requestBodySchema: OAuthClientRegisterBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [201],
  },
  {
    operationId: "register_oauth_client_root",
    method: "POST",
    pattern: "/register",
    summary: "Dynamic client registration (root alias)",
    description: "RFC 7591 Dynamic Client Registration endpoint alias",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "oauth-client-registration",
    requestBodySchema: OAuthClientRegisterBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [201],
  },
  {
    operationId: "get_oauth_authorize",
    method: "GET",
    pattern: "/authorize",
    summary: "OAuth 2.1 authorization endpoint",
    description: "OAuth 2.1 authorization and consent screen. The first-party console BFF (#597, FACTORY_CONSOLE_BEARER) starts authorization code + PKCE here as client factory-console.",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "oauth-authorize",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "post_oauth_authorize",
    method: "POST",
    pattern: "/authorize",
    summary: "Submit OAuth 2.1 consent decision",
    description: "Submit approval or denial on OAuth 2.1 consent screen",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "oauth-authorize",
    requestBodySchema: OAuthConsentDecisionBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [302],
  },
  {
    operationId: "get_oauth_authorize_api",
    method: "GET",
    pattern: "/api/v1/auth/oauth/authorize",
    summary: "OAuth 2.1 authorization endpoint (API alias)",
    description: "OAuth 2.1 authorization and consent screen alias",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "oauth-authorize",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "post_oauth_authorize_api",
    method: "POST",
    pattern: "/api/v1/auth/oauth/authorize",
    summary: "Submit OAuth 2.1 consent decision (API alias)",
    description: "Submit approval or denial on OAuth 2.1 consent screen alias",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "oauth-authorize",
    requestBodySchema: OAuthConsentDecisionBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [302],
  },
  {
    operationId: "post_oauth_token",
    method: "POST",
    pattern: "/token",
    summary: "OAuth 2.1 token endpoint",
    description: "OAuth 2.1 authorization_code, refresh_token, and RFC 8628 device_code exchange. The first-party console BFF (#597) calls this server-side and keeps both tokens off the browser. On a private host, also RFC 8693 token-exchange (FACTORY_WORKLOAD_IDENTITIES), which is not an MCP tool and is not in public metadata.",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "oauth-token",
    requestBodySchema: OAuthTokenBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "post_oauth_token_api",
    method: "POST",
    pattern: "/api/v1/auth/oauth/token",
    summary: "OAuth 2.1 token endpoint (API alias)",
    description: "Alias: RFC 8628 device_code and private-host token-exchange. Not an MCP tool.",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "oauth-token",
    requestBodySchema: OAuthTokenBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "start_device_authorization",
    method: "POST",
    pattern: "/device_authorization",
    summary: "Start a device authorization grant",
    description: "RFC 8628 device authorization. Returns a device code and an 8-character user code. Codes are stored only as hashes.",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "oauth-device-authorization",
    requestBodySchema: DeviceAuthorizationBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "start_device_authorization_api",
    method: "POST",
    pattern: "/api/v1/auth/oauth/device_authorization",
    summary: "Start a device authorization grant (API alias)",
    description: "RFC 8628 device authorization alias of POST /device_authorization",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "oauth-device-authorization",
    requestBodySchema: DeviceAuthorizationBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "post_oauth_revoke",
    method: "POST",
    pattern: "/revoke",
    summary: "OAuth 2.1 token revocation endpoint",
    description: "RFC 7009 token revocation endpoint. The first-party console BFF (#597) revokes the caller's refresh family here on sign-out. Generated into OpenAPI and the MCP schema from this contract.",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "oauth-revoke",
    requestBodySchema: OAuthRevokeBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "post_oauth_revoke_api",
    method: "POST",
    pattern: "/api/v1/auth/oauth/revoke",
    summary: "OAuth 2.1 token revocation endpoint (API alias)",
    description: "RFC 7009 token revocation endpoint alias",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "oauth-revoke",
    requestBodySchema: OAuthRevokeBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "list_oauth_consents",
    method: "GET",
    pattern: "/api/v1/oauth/consents",
    summary: "List active connected MCP apps",
    description: "List active connected MCP apps for the signed-in user or admin",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "oauth-consents-list",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "revoke_oauth_consent",
    method: "DELETE",
    pattern: "/api/v1/oauth/consents/:clientId",
    summary: "Revoke connected MCP app",
    description: "Revoke an active connected MCP app consent and tokens",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "oauth-consents-revoke",
    pathParamsSchema: jsonSchema.object({
      clientId: jsonSchema.string({ description: "OAuth client ID" }),
    }, { required: ["clientId"] }),
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "list_oauth_clients",
    method: "GET",
    pattern: "/api/v1/oauth/clients",
    summary: "List registered OAuth clients",
    description: "Admin only. Returns non-secret metadata for every registered OAuth client (clientId, clientName, redirectUris, firstParty, blocked). Session-cookie only (D-2, #653).",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "oauth-client-admin-list",
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "put_oauth_client",
    method: "PUT",
    pattern: "/api/v1/oauth/clients",
    summary: "Register or update an OAuth client",
    description: "Admin only. Sets the first-party flag or blocks a client (preserving redirectUris and clientName when omitted on an existing client). Blocking revokes that client's refresh families. DCR cannot set these flags (D-2, #565, #653).",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "oauth-client-admin",
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "patch_oauth_client",
    method: "PATCH",
    pattern: "/api/v1/oauth/clients",
    summary: "Toggle flags on an existing OAuth client",
    description: "Admin only. Partially updates firstParty or blocked on an existing registered OAuth client without altering redirectUris or clientName. Blocking revokes that client's refresh families (D-2, #653).",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "oauth-client-admin-patch",
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "delete_oauth_client",
    method: "DELETE",
    pattern: "/api/v1/oauth/clients",
    summary: "Delete a registered OAuth client",
    description: "Admin only. Removes the client, its consents, and its refresh families. Outstanding access tokens fail the next revocation-set check. A head seeded from FACTORY_FACTORY_ORIGIN returns 409 first_party_seeded. Session-cookie only (D-2, #595).",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "oauth-client-admin-delete",
    querySchema: jsonSchema.object({
      clientId: jsonSchema.string({ description: "Registered OAuth client id" }),
    }, { required: ["clientId"] }),
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "list_account_sessions",
    method: "GET",
    pattern: "/api/v1/account/sessions",
    summary: "List the caller's browser sessions",
    description: "Live factory sessions for the signed-in person. An admin may pass owner. Names the D-4 lifetimes.",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "account-sessions-list",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "revoke_account_session",
    method: "DELETE",
    pattern: "/api/v1/account/sessions/:sid",
    summary: "Revoke one browser session",
    description: "Ends one of the caller's sessions and the refresh families approved in it.",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "account-sessions-revoke",
    pathParamsSchema: jsonSchema.object({
      sid: jsonSchema.string({ description: "Public session id" }),
    }, { required: ["sid"] }),
    noRequestBody: true,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "list_refresh_families",
    method: "GET",
    pattern: "/api/v1/account/refresh-families",
    summary: "List the caller's refresh-token families",
    description: "Live refresh families for the signed-in person. An admin may pass owner.",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "account-refresh-families-list",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "revoke_refresh_family",
    method: "DELETE",
    pattern: "/api/v1/account/refresh-families/:familyId",
    summary: "Revoke one refresh-token family",
    description: "Revokes one refresh family and the access tokens it anchors.",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "account-refresh-families-revoke",
    pathParamsSchema: jsonSchema.object({
      familyId: jsonSchema.string({ description: "Refresh-token family id" }),
    }, { required: ["familyId"] }),
    noRequestBody: true,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_root_health_or_login",
    method: "GET",
    pattern: "/",
    summary: "Root endpoint (health or login)",
    description: "Login page for browsers; health for verified principals",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "login-page",
    responseSchema: HealthResponseSchema,
  },
  {
    operationId: "get_healthz",
    method: "GET",
    pattern: "/healthz",
    summary: "Liveness probe",
    staff: "inspector",
    mcpExposure: "tool",
    toolset: "observe",
    mcpToolName: "healthz_probe",
    exception: "health-probe",
    responseSchema: HealthResponseSchema,
  },
  {
    operationId: "get_health",
    method: "GET",
    pattern: "/api/v1/health",
    summary: "Health check probe",
    description: "Health for a verified principal. privateHealthPort is true or false and never the port number or listener address (#605).",
    staff: "inspector",
    mcpExposure: "tool",
    toolset: "observe",
    mcpToolName: "health_check",
    exception: "health-probe",
    responseSchema: HealthResponseSchema,
  },
  {
    operationId: "list_legacy_credentials",
    method: "GET",
    pattern: "/api/v1/auth/legacy-credentials",
    summary: "Who still uses old credentials",
    description: "Counts of fk_, fk_at_, factory-token, oidc-bearer, and cloudflare-access use from auth.request log lines, with ledger samples (Slice 5, #566). Access JWTs are not listed.",
    staff: "bouncer",
    mcpExposure: "internal",
    privilege: "ledger.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "whoami",
    method: "GET",
    pattern: "/api/v1/whoami",
    summary: "Caller identity and roles probe",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "access",
    mcpToolName: "whoami",
    inCoreToolset: true,
    exception: "identity-whoami",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "lookup_docs",
    method: "GET",
    pattern: "/api/v1/docs/lookup",
    summary: "Look up the factory docs",
    description: "Searches (q) or fetches one doc (path) from a fixed allow-list of docs bundled with the control plane. Read-only; excerpts are size-capped and framed as untrusted data.",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "access",
    mcpToolName: "lookup_docs",
    exception: "docs-lookup-read",
    querySchema: jsonSchema.object({
      q: jsonSchema.string({ description: "Words to search the bundled docs for" }),
      path: jsonSchema.string({ description: "One allow-listed doc path to fetch instead of searching" }),
    }),
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_topology",
    method: "GET",
    pattern: "/api/v1/topology",
    summary: "Overworld topology",
    description: "Buildings, state rules and stations that place every agent (#638, GAP-296)",
    staff: "bouncer",
    mcpExposure: "console-or-cli-only",
    exception: "topology-read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_my_unread_dms",
    method: "GET",
    pattern: "/api/v1/me/unread",
    summary: "Unread console DM counts for the current reader",
    description: "Returns the caller's unread console DM total and per-agent counts (#781).",
    staff: "property-manager",
    mcpExposure: "console-or-cli-only",
    privilege: "agents.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_readiness",
    method: "GET",
    pattern: "/api/v1/readiness",
    summary: "Readiness rows in fix order",
    description: "Lists the unmet readiness rows in the order to fix them (sign-in provider, first admin, default model, model route, Factory Manager, ledger store) and the rows not delivered yet with the issue each waits for. Reads stored state only; makes no model call.",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "access",
    mcpToolName: "get_readiness",
    exception: "readiness-read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_setup_status",
    method: "GET",
    pattern: "/api/v1/setup/status",
    summary: "Setup status and break-glass alert",
    description: "Setup status, bootstrap result, recovery runbook, and last lockout recovery (S6, #605). No online recovery route.",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "access",
    mcpToolName: "get_setup_status",
    inCoreToolset: true,
    exception: "setup-status",
    responseSchema: SetupStatusResponseSchema,
  },
  {
    operationId: "bootstrap_first_admin",
    method: "POST",
    pattern: "/api/v1/setup/bootstrap",
    summary: "Create the first admin with the one-time bootstrap token",
    description: "First-admin setup (#865). Anonymous; the installer's one-time token is the credential. Works once, before expiry, while no human admin exists.",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "setup-bootstrap",
    requestBodySchema: BootstrapBodySchema,
    responseSchema: BootstrapResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_setup_state",
    method: "GET",
    pattern: "/api/v1/setup/state",
    summary: "Read the first-run setup state",
    description: "First-run setup (#940). Anonymous: unconfigured, claimed, verifying or locked, and whether a recovery code is open.",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "setup-state",
    responseSchema: SetupStateResponseSchema,
  },
  {
    operationId: "claim_setup",
    method: "POST",
    pattern: "/api/v1/setup/claim",
    summary: "Claim first-run setup with the setup code",
    description: "First-run setup (#940). Anonymous; the one-time setup code is the credential. Starts a setup session (cookie).",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "setup-claim",
    requestBodySchema: SetupClaimBodySchema,
    responseSchema: SetupSessionResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_setup_session",
    method: "GET",
    pattern: "/api/v1/setup/session",
    summary: "Read the current setup session",
    description: "First-run setup (#940). The setup session cookie; 401 without one.",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "setup-session",
    responseSchema: SetupSessionResponseSchema,
  },
  {
    operationId: "end_setup_session",
    method: "DELETE",
    pattern: "/api/v1/setup/session",
    summary: "End the current setup session",
    description: "First-run setup (#940). Clears the setup session cookie.",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "setup-session",
    responseSchema: SetupSessionEndResponseSchema,
  },
  {
    operationId: "set_setup_provider",
    method: "PUT",
    pattern: "/api/v1/setup/session/provider",
    summary: "Set the sign-in provider and first admin during setup",
    description: "First-run setup (#941). The setup session cookie. Stores the pending provider (client secret into the factory secret store) and the admin email; nothing is live until the test sign-in (#942).",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "setup-session",
    requestBodySchema: SetupProviderBodySchema,
    responseSchema: SetupSessionResponseSchema,
  },
  {
    operationId: "start_setup_test",
    method: "POST",
    pattern: "/api/v1/setup/session/test",
    summary: "Start the setup test sign-in",
    description: "First-run setup (#942). The setup session cookie. Returns a one-use link (10 minutes) that signs in through the pending provider; a verified sign-in as the pending admin turns the provider on, makes that person an admin, and locks setup.",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "setup-session",
    responseSchema: SetupTestResponseSchema,
  },
  {
    operationId: "get_idp_config",
    method: "GET",
    pattern: "/api/v1/setup/idp",
    summary: "Read IdP configuration",
    description: "Read IdP configuration (S6)",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "access",
    mcpToolName: "get_idp_config",
    privilege: "grants.manage",
    responseSchema: IdpSetupBodySchema,
  },
  {
    operationId: "set_idp_config",
    method: "PUT",
    pattern: "/api/v1/setup/idp",
    summary: "Set IdP configuration",
    description: "Set IdP configuration (S6)",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "access",
    mcpToolName: "set_idp_config",
    privilege: "grants.manage",
    requestBodySchema: IdpSetupBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "list_idp_group_mappings",
    method: "GET",
    pattern: "/api/v1/setup/idp/group-mappings",
    summary: "List group to role mappings",
    description: "Which identity-provider groups (the groups claim) map to which roles, per sign-in provider (#1122)",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "access",
    mcpToolName: "list_idp_group_mappings",
    privilege: "grants.manage",
    responseSchema: GroupMappingListSchema,
  },
  {
    operationId: "set_idp_group_mappings",
    method: "PUT",
    pattern: "/api/v1/setup/idp/group-mappings/:provider",
    summary: "Set group to role mappings",
    description: "Replace one sign-in provider's group to role mappings. Members of a mapped group receive the role at their next sign-in; a mapping can grant admin (#1122)",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "access",
    mcpToolName: "set_idp_group_mappings",
    privilege: "grants.manage",
    requestBodySchema: GroupMappingSetBodySchema,
    responseSchema: GroupMappingSetResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_idp_test",
    method: "GET",
    pattern: "/api/v1/setup/idp/test",
    summary: "Read the pending provider test",
    description: "The sign-in provider waiting for a test sign-in, and the last test outcome (#944)",
    staff: "bouncer",
    mcpExposure: "internal",
    privilege: "grants.manage",
    responseSchema: IdpTestStateSchema,
  },
  {
    operationId: "start_idp_test",
    method: "POST",
    pattern: "/api/v1/setup/idp/test",
    summary: "Test a new or changed sign-in provider",
    description: "Stage a provider and return a one-use link to sign in through it; it goes live only when a test sign-in through it succeeds (#944, #1185)",
    staff: "bouncer",
    mcpExposure: "internal",
    privilege: "grants.manage",
    requestBodySchema: IdpTestStartSchema,
    responseSchema: SetupTestResponseSchema,
  },
  {
    operationId: "cancel_idp_test",
    method: "DELETE",
    pattern: "/api/v1/setup/idp/test",
    summary: "Cancel the pending provider test",
    description: "Drop the staged provider; nothing live changes (#944)",
    staff: "bouncer",
    mcpExposure: "internal",
    privilege: "grants.manage",
    responseSchema: IdpTestStateSchema,
  },
  {
    operationId: "list_api_keys",
    method: "GET",
    pattern: "/api/v1/keys",
    summary: "List API keys",
    description: "List API keys (S5)",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "access",
    mcpToolName: "list_api_keys",
    exception: "keys-self-list",
    querySchema: KeysQuerySchema,
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "create_api_key",
    method: "POST",
    pattern: "/api/v1/keys",
    summary: "Issue API key",
    description: "Issue API key (S5)",
    staff: "bouncer",
    mcpExposure: "console-or-cli-only",
    exception: "keys-self-create",
    requestBodySchema: ApiKeyCreateBodySchema,
    responseSchema: ApiKeyRecordResponseSchema,
    statusCodes: [201],
  },
  {
    operationId: "rotate_api_key",
    method: "POST",
    pattern: "/api/v1/keys/:id/rotate",
    summary: "Rotate API key",
    description: "Rotate an API key (S5). For service:break-glass, the new plaintext is written to FACTORY_BREAK_GLASS_SECRET_ID (PutSecretValue only, the same writer as --reseed-break-glass) and only then is the old key revoked. BREAK_GLASS_ROTATED is ledgered with no value and the break-glass banner clears. 409 break_glass_secret_unconfigured when that id is unset. 502 vault_write_failed leaves the old key active and issues nothing. Other keys are unchanged (#606).",
    staff: "bouncer",
    mcpExposure: "console-or-cli-only",
    exception: "keys-self-rotate",
    requestBodySchema: ApiKeyRotateBodySchema,
    responseSchema: ApiKeyRecordResponseSchema,
    statusCodes: [200, 400, 409, 502],
  },
  {
    operationId: "revoke_api_key",
    method: "DELETE",
    pattern: "/api/v1/keys/:id",
    summary: "Revoke API key",
    description: "Revoke API key (S5)",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "access",
    mcpToolName: "revoke_api_key",
    exception: "keys-self-revoke",
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "authz_check",
    method: "GET",
    pattern: "/api/v1/authz/check",
    summary: "Authorization preflight",
    description: "Authorization preflight (S3)",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "access",
    mcpToolName: "authz_check",
    inCoreToolset: true,
    exception: "authz-check",
    querySchema: AuthzCheckQuerySchema,
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "import_auth_migration",
    method: "POST",
    pattern: "/api/v1/auth-migration/import",
    summary: "Import legacy env and link roles",
    description: "Import legacy env and link roles (S8)",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "access",
    mcpToolName: "import_auth_migration",
    privilege: "grants.manage",
    requestBodySchema: AuthMigrationImportBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_auth_migration_readiness",
    method: "GET",
    pattern: "/api/v1/auth-migration/readiness",
    summary: "Shadow-mode readiness",
    description: "Shadow-mode readiness (S8)",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "access",
    mcpToolName: "get_auth_migration_readiness",
    privilege: "grants.manage",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "cutover_auth_migration",
    method: "POST",
    pattern: "/api/v1/auth-migration/cutover",
    summary: "Cut over to grants-only",
    description: "Cut over to grants-only (S8)",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "danger",
    mcpToolName: "cutover_auth_migration",
    privilege: "grants.manage",
    noRequestBody: true,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 409],
  },
  {
    operationId: "list_principals",
    method: "GET",
    pattern: "/api/v1/principals",
    summary: "List principals",
    description: "List principals (S3)",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "access",
    mcpToolName: "list_principals",
    privilege: "grants.manage",
    querySchema: PrincipalsQuerySchema,
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "create_principal",
    method: "POST",
    pattern: "/api/v1/principals",
    summary: "Create principal",
    description: "Create principal (S3)",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "access",
    mcpToolName: "create_principal",
    privilege: "grants.manage",
    requestBodySchema: PrincipalCreateBodySchema,
    responseSchema: PrincipalRecordResponseSchema,
    statusCodes: [201],
  },
  {
    operationId: "get_principal",
    method: "GET",
    pattern: "/api/v1/principals/:id",
    summary: "Get principal",
    description: "Get principal (S3)",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "access",
    mcpToolName: "get_principal",
    privilege: "grants.manage",
    responseSchema: PrincipalRecordResponseSchema,
  },
  {
    operationId: "retire_principal",
    method: "POST",
    pattern: "/api/v1/principals/:id/retire",
    summary: "Retire principal",
    description: "Retire a person: revoke every grant, session and key, hide them from the default list; refuses the last active admin (#1196)",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "danger",
    mcpToolName: "retire_principal",
    privilege: "grants.manage",
    noRequestBody: true,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 404, 409],
  },
  {
    operationId: "restore_principal",
    method: "POST",
    pattern: "/api/v1/principals/:id/restore",
    summary: "Restore principal",
    description: "Restore a retired person with no roles; earlier grants do not return (#1196)",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "danger",
    mcpToolName: "restore_principal",
    privilege: "grants.manage",
    noRequestBody: true,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 404, 409],
  },
  {
    operationId: "revoke_principal_access",
    method: "POST",
    pattern: "/api/v1/principals/:id/revoke-access",
    summary: "Revoke all access for principal",
    description: "Revoke all access: grants, groups, sessions, CLI login tokens; API keys stay (#436)",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "danger",
    mcpToolName: "revoke_all_access",
    inCoreToolset: true,
    privilege: "grants.manage",
    requestBodySchema: PrincipalRevokeBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "update_principal",
    method: "PATCH",
    pattern: "/api/v1/principals/:id",
    summary: "Rename principal (display name)",
    description: "Rename principal (display name; #434)",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "access",
    mcpToolName: "update_principal",
    privilege: "grants.manage",
    requestBodySchema: PrincipalUpdateBodySchema,
    responseSchema: PrincipalRecordResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "add_principal_email",
    method: "POST",
    pattern: "/api/v1/principals/:id/emails",
    summary: "Add principal email",
    description: "Add principal email (S3)",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "access",
    mcpToolName: "add_principal_email",
    privilege: "grants.manage",
    requestBodySchema: PrincipalEmailBodySchema,
    responseSchema: PrincipalRecordResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "remove_principal_email",
    method: "DELETE",
    pattern: "/api/v1/principals/:id/emails/:email",
    summary: "Remove principal email",
    description: "Remove principal email (S3)",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "access",
    mcpToolName: "remove_principal_email",
    privilege: "grants.manage",
    responseSchema: PrincipalRecordResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "list_grants",
    method: "GET",
    pattern: "/api/v1/grants",
    summary: "List grants",
    description: "List grants (S3)",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "access",
    mcpToolName: "list_grants",
    inCoreToolset: true,
    exception: "grants-scoped-list",
    querySchema: GrantsQuerySchema,
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "create_grant",
    method: "POST",
    pattern: "/api/v1/grants",
    summary: "Create grant",
    description: "Create grant (S3)",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "access",
    mcpToolName: "create_grant",
    inCoreToolset: true,
    exception: "grants-scoped-create",
    requestBodySchema: GrantCreateBodySchema,
    responseSchema: GrantRecordResponseSchema,
    statusCodes: [200, 201],
  },
  {
    operationId: "revoke_grant",
    method: "DELETE",
    pattern: "/api/v1/grants/:id",
    summary: "Revoke grant",
    description: "Revoke grant (S3)",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "access",
    mcpToolName: "revoke_grant",
    inCoreToolset: true,
    exception: "grants-scoped-revoke",
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "list_callable_agents",
    method: "GET",
    pattern: "/api/v1/speak-as/callable-agents",
    summary: "List agents this client may connect an enrolled speaker to",
    description: "Filtered by the client's speak-as grant and the speaker's target-agent allowlist. Returns id, display name, and short description.",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "list_callable_agents",
    privilege: "agents.converse",
    querySchema: jsonSchema.object({
      speaker: jsonSchema.string({ description: "Enrolled user:<id> or alias" }),
    }, { required: ["speaker"] }),
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "list_speak_as_grants",
    method: "GET",
    pattern: "/api/v1/speak-as-grants",
    summary: "List speak-as grants",
    description: "Admin-only list of speak-as grants that let a client open conversations as enrolled people.",
    staff: "bouncer",
    mcpExposure: "console-or-cli-only",
    privilege: "grants.manage",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "create_speak_as_grant",
    method: "POST",
    pattern: "/api/v1/speak-as-grants",
    summary: "Create a speak-as grant",
    description: "Admin-only. The client may open conversations as the enrolled members, optionally limited per person to named target agents.",
    staff: "bouncer",
    mcpExposure: "console-or-cli-only",
    privilege: "grants.manage",
    requestBodySchema: jsonSchema.object({
      client: jsonSchema.string({ description: "agent:<id> or service:<name>" }),
      members: jsonSchema.array(jsonSchema.object({}, { additionalProperties: true })),
      expiresAt: jsonSchema.string({ description: "ISO-8601 expiry, or omit for no expiry" }),
      purpose: jsonSchema.string(),
    }, { required: ["client"] }),
    responseSchema: SuccessResponseSchema,
    statusCodes: [201],
  },
  {
    operationId: "get_speak_as_grant",
    method: "GET",
    pattern: "/api/v1/speak-as-grants/:id",
    summary: "Show a speak-as grant",
    staff: "bouncer",
    mcpExposure: "console-or-cli-only",
    privilege: "grants.manage",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "revoke_speak_as_grant",
    method: "DELETE",
    pattern: "/api/v1/speak-as-grants/:id",
    summary: "Revoke a speak-as grant",
    staff: "bouncer",
    mcpExposure: "console-or-cli-only",
    privilege: "grants.manage",
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "enroll_speak_as_member",
    method: "POST",
    pattern: "/api/v1/speak-as-grants/:id/members",
    summary: "Enroll a person on a speak-as grant",
    staff: "bouncer",
    mcpExposure: "console-or-cli-only",
    privilege: "grants.manage",
    requestBodySchema: jsonSchema.object({
      principalId: jsonSchema.string({ description: "user:<id>" }),
      aliases: jsonSchema.array(jsonSchema.string()),
      targetAgents: jsonSchema.array(jsonSchema.string()),
    }, { required: ["principalId"] }),
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "unenroll_speak_as_member",
    method: "DELETE",
    pattern: "/api/v1/speak-as-grants/:id/members/:principalId",
    summary: "Remove a person from a speak-as grant",
    staff: "bouncer",
    mcpExposure: "console-or-cli-only",
    privilege: "grants.manage",
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_metrics",
    method: "GET",
    pattern: "/api/v1/metrics",
    summary: "Platform metrics",
    staff: "inspector",
    mcpExposure: "tool",
    toolset: "observe",
    mcpToolName: "get_metrics",
    inCoreToolset: true,
    privilege: "metrics.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_prometheus_metrics",
    method: "GET",
    pattern: "/metrics",
    summary: "Prometheus metrics endpoint",
    staff: "inspector",
    mcpExposure: "internal",
    privilege: "metrics.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_fleet_spend",
    method: "GET",
    pattern: "/api/v1/spend",
    summary: "Fleet spend summary",
    staff: "accountant",
    mcpExposure: "tool",
    toolset: "spend",
    mcpToolName: "get_fleet_spend",
    inCoreToolset: true,
    privilege: "spend.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_spend_report",
    method: "GET",
    pattern: "/api/v1/spend/report",
    summary: "Spend breakdown report",
    staff: "accountant",
    mcpExposure: "tool",
    toolset: "spend",
    mcpToolName: "get_spend_report",
    inCoreToolset: true,
    privilege: "spend.read",
    querySchema: SpendReportQuerySchema,
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_spend_by_work",
    method: "GET",
    pattern: "/api/v1/spend/work",
    summary: "Model spend by what started the work",
    staff: "accountant",
    mcpExposure: "tool",
    toolset: "spend",
    mcpToolName: "get_spend_by_work",
    privilege: "spend.read",
    querySchema: SpendReportQuerySchema,
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_compute_spend",
    method: "GET",
    pattern: "/api/v1/spend/compute",
    summary: "Compute costs report",
    staff: "accountant",
    mcpExposure: "tool",
    toolset: "spend",
    mcpToolName: "get_compute_spend",
    privilege: "spend.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_spend_budgets",
    method: "GET",
    pattern: "/api/v1/spend/budgets",
    summary: "Spend budgets query",
    staff: "accountant",
    mcpExposure: "tool",
    toolset: "spend",
    mcpToolName: "get_spend_budgets",
    inCoreToolset: true,
    privilege: "spend.read",
    responseSchema: SpendBudgetsGetResponseSchema,
  },
  {
    operationId: "set_spend_budgets",
    method: "PUT",
    pattern: "/api/v1/spend/budgets",
    summary: "Set spend budgets",
    staff: "accountant",
    mcpExposure: "tool-confirm",
    toolset: "spend",
    mcpToolName: "set_spend_budgets",
    inCoreToolset: true,
    privilege: "spend.budget.set",
    requestBodySchema: SpendBudgetsBodySchema,
    responseSchema: SpendBudgetVersionResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_triage_queue",
    method: "GET",
    pattern: "/api/v1/triage",
    summary: "Triage queue query",
    staff: "inspector",
    mcpExposure: "tool",
    toolset: "observe",
    mcpToolName: "get_triage_queue",
    inCoreToolset: false,
    privilege: "triage.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "webhook_github_release",
    method: "POST",
    pattern: "/api/v1/hooks/github",
    summary: "GitHub release webhook",
    description: "GitHub release webhook (HMAC signature)",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "webhook-github",
    requestBodySchema: GenericObjectBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "webhook_github_release_alias1",
    method: "POST",
    pattern: "/hooks/github",
    summary: "GitHub release webhook alias",
    description: "GitHub release webhook alias (HMAC signature)",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "webhook-github",
    requestBodySchema: GenericObjectBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "webhook_github_release_alias2",
    method: "POST",
    pattern: "/api/v1/webhooks/github",
    summary: "GitHub release webhook alias",
    description: "GitHub release webhook alias (HMAC signature)",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "webhook-github",
    requestBodySchema: GenericObjectBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "webhook_github_release_alias3",
    method: "POST",
    pattern: "/webhooks/github",
    summary: "GitHub release webhook alias",
    description: "GitHub release webhook alias (HMAC signature)",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "webhook-github",
    requestBodySchema: GenericObjectBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "webhook_cartridge_trigger",
    method: "POST",
    pattern: "/api/v1/hooks/:id",
    summary: "Cartridge webhook trigger, or the agent GitHub App events (HMAC signature)",
    description: "Cartridge webhook trigger, or the agent GitHub App events (HMAC signature)",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "webhook-hooks",
    requestBodySchema: GenericObjectBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "webhook_cartridge_trigger_alias",
    method: "POST",
    pattern: "/hooks/:id",
    summary: "Cartridge webhook trigger alias",
    description: "Cartridge webhook trigger alias (HMAC signature)",
    staff: "gatekeeper",
    mcpExposure: "internal",
    exception: "webhook-hooks",
    requestBodySchema: GenericObjectBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "list_agents",
    method: "GET",
    pattern: "/api/v1/agents",
    summary: "List registered agents",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "list_agents",
    inCoreToolset: true,
    privilege: "agents.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "create_agent",
    method: "POST",
    pattern: "/api/v1/agents",
    summary: "Create configuration-hosted agent",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "agents",
    mcpToolName: "create_agent",
    inCoreToolset: true,
    privilege: ["agents.create","policy.set"],
    requestBodySchema: AgentCreateBodySchema,
    responseSchema: AgentRecordResponseSchema,
    statusCodes: [201],
  },
  {
    operationId: "import_agent_bundle",
    method: "POST",
    pattern: "/api/v1/agents/import",
    summary: "Import agent bundle",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "agents",
    mcpToolName: "import_agent_bundle",
    privilege: ["agents.create","policy.set"],
    requestBodySchema: AgentImportBodySchema,
    responseSchema: AgentRecordResponseSchema,
    statusCodes: [200, 201],
  },
  {
    operationId: "get_runtime_info",
    method: "GET",
    pattern: "/api/v1/runtime",
    summary: "Read runtime version info",
    staff: "property-manager",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "get_runtime_info",
    privilege: "agents.read",
    responseSchema: RuntimeResponseSchema,
  },
  {
    operationId: "rollout_runtime_update",
    method: "PUT",
    pattern: "/api/v1/runtime",
    summary: "Roll out runtime update",
    staff: "property-manager",
    mcpExposure: "tool-confirm",
    toolset: "agents",
    mcpToolName: "rollout_runtime_update",
    privilege: "runtime.set",
    requestBodySchema: RuntimeRolloutBodySchema,
    responseSchema: RuntimeResponseSchema,
    statusCodes: [200, 202],
  },
  {
    operationId: "start_agent_run",
    method: "POST",
    pattern: "/api/v1/agents/:id/runs",
    summary: "Start run on agent",
    staff: "property-manager",
    mcpExposure: "tool",
    toolset: "runs",
    mcpToolName: "start_agent_run",
    privilege: "agents.wake",
    requestBodySchema: RunStartBodySchema,
    responseSchema: RunRecordResponseSchema,
    statusCodes: [200, 202],
  },
  {
    operationId: "wake_agent",
    method: "POST",
    pattern: "/api/v1/agents/:id/wake",
    summary: "Wake agent with optional requester attestation",
    staff: "property-manager",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "wake_agent",
    inCoreToolset: true,
    privilege: "agents.wake",
    requestBodySchema: RunWakeBodySchema,
    responseSchema: RunRecordResponseSchema,
    statusCodes: [200, 202],
  },
  {
    operationId: "pause_agent",
    method: "POST",
    pattern: "/api/v1/agents/:id/pause",
    summary: "Pause agent execution",
    staff: "property-manager",
    mcpExposure: "tool-confirm",
    toolset: "agents",
    mcpToolName: "pause_agent",
    inCoreToolset: true,
    privilege: "agents.pause",
    noRequestBody: true,
    responseSchema: AgentRecordResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "resume_agent",
    method: "POST",
    pattern: "/api/v1/agents/:id/resume",
    summary: "Resume a paused or isolated agent",
    description: "Lifts a pause or isolation and starts the next queued run. 409 agent_not_paused from any other state (#490).",
    staff: "property-manager",
    mcpExposure: "tool-confirm",
    toolset: "agents",
    mcpToolName: "resume_agent",
    inCoreToolset: true,
    privilege: "agents.resume",
    noRequestBody: true,
    responseSchema: AgentRecordResponseSchema,
    statusCodes: [200, 409],
  },
  {
    operationId: "isolate_agent",
    method: "POST",
    pattern: "/api/v1/agents/:id/isolate",
    summary: "Isolate agent network access",
    staff: "property-manager",
    mcpExposure: "tool-confirm",
    toolset: "danger",
    mcpToolName: "isolate_agent",
    privilege: "agents.isolate",
    noRequestBody: true,
    responseSchema: AgentRecordResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "reset_agent",
    method: "POST",
    pattern: "/api/v1/agents/:id/reset",
    summary: "Reset agent container state",
    staff: "property-manager",
    mcpExposure: "tool-confirm",
    toolset: "danger",
    mcpToolName: "reset_agent",
    privilege: "agents.reset",
    noRequestBody: true,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "check_agent_updates",
    method: "POST",
    pattern: "/api/v1/agents/:id/updates/check",
    summary: "Check for agent updates",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "check_agent_update",
    privilege: "agents.update.read",
    noRequestBody: true,
    responseSchema: UpdateCheckResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "install_agent_update",
    method: "POST",
    pattern: "/api/v1/agents/:id/updates/install",
    summary: "Install agent update",
    description: "Deploys the release the factory offered. The agent's record names it once that deploy has succeeded.",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "agents",
    mcpToolName: "install_agent_update",
    privilege: "agents.update.install",
    requestBodySchema: AgentUpdateInstallBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [202],
  },
  {
    operationId: "convert_agent_to_config",
    method: "POST",
    pattern: "/api/v1/agents/:id/convert",
    summary: "Convert repository agent to configuration",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "agents",
    mcpToolName: "convert_agent_to_config",
    privilege: "agents.settings.set",
    requestBodySchema: AgentConvertBodySchema,
    responseSchema: AgentRecordResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_agent_settings",
    method: "GET",
    pattern: "/api/v1/agents/:id/settings",
    summary: "Read agent settings",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "get_agent_settings",
    privilege: "agents.settings.read",
    responseSchema: AgentSettingsResponseSchema,
  },
  {
    operationId: "update_agent_settings",
    method: "PUT",
    pattern: "/api/v1/agents/:id/settings",
    summary: "Update agent settings",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "agents",
    mcpToolName: "update_agent_settings",
    privilege: ["agents.settings.set","policy.set"],
    requestBodySchema: AgentSettingsBodySchema,
    responseSchema: AgentSettingsResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "rename_agent",
    method: "PUT",
    pattern: "/api/v1/agents/:id/name",
    summary: "Rename agent",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "agents",
    mcpToolName: "rename_agent",
    privilege: "agents.settings.set",
    requestBodySchema: AgentRenameBodySchema,
    responseSchema: AgentRenameResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_agent_roles",
    method: "GET",
    pattern: "/api/v1/agents/:id/roles",
    summary: "Read agent roles",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "get_agent_roles",
    privilege: "agents.roles.read",
    querySchema: RolesQuerySchema,
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_agent_role_assignments",
    method: "GET",
    pattern: "/api/v1/agents/:id/role-assignments",
    summary: "Read agent role assignments",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "get_agent_role_assignments",
    privilege: "agents.roles.assign",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "assign_agent_role",
    method: "PUT",
    pattern: "/api/v1/agents/:id/role-assignments/:provider/:subject",
    summary: "Assign agent role to subject",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "agents",
    mcpToolName: "assign_agent_role",
    privilege: "agents.roles.assign",
    requestBodySchema: RoleAssignmentBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "export_agent_bundle",
    method: "GET",
    pattern: "/api/v1/agents/:id/bundle",
    summary: "Export agent bundle",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "export_agent_bundle",
    privilege: "config.export.agent",
    responseSchema: AgentRecordResponseSchema,
  },
  {
    operationId: "get_agent_models",
    method: "GET",
    pattern: "/api/v1/agents/:id/models",
    summary: "Read agent models policy",
    staff: "executive",
    mcpExposure: "tool",
    toolset: "models",
    mcpToolName: "get_agent_models",
    inCoreToolset: true,
    privilege: "agents.models.read",
    responseSchema: AgentModelsResponseSchema,
  },
  {
    operationId: "set_agent_models",
    method: "PUT",
    pattern: "/api/v1/agents/:id/models",
    summary: "Set agent models policy",
    staff: "executive",
    mcpExposure: "tool-confirm",
    toolset: "models",
    mcpToolName: "set_agent_models",
    inCoreToolset: true,
    privilege: "agents.models.set",
    requestBodySchema: AgentModelsBodySchema,
    responseSchema: AgentModelsResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_agent_policy",
    method: "GET",
    pattern: "/api/v1/agents/:id/policy",
    summary: "Read agent egress policy",
    staff: "gatekeeper",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "get_agent_policy",
    inCoreToolset: true,
    privilege: "policy.read",
    querySchema: AgentPolicyQuerySchema,
    responseSchema: AgentPolicyResponseSchema,
  },
  {
    operationId: "set_agent_policy",
    method: "PUT",
    pattern: "/api/v1/agents/:id/policy",
    summary: "Update agent egress policy",
    staff: "gatekeeper",
    mcpExposure: "tool-confirm",
    toolset: "agents",
    mcpToolName: "set_agent_policy",
    inCoreToolset: true,
    privilege: "policy.set",
    requestBodySchema: AgentPolicyBodySchema,
    querySchema: AgentPolicyQuerySchema,
    responseSchema: AgentPolicyResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_action_grants",
    method: "GET",
    pattern: "/api/v1/agents/:id/action-grants",
    summary: "Read which actions an agent may take at each system",
    description: "Every action the agent and its skills declare, by system: whether the policy allows the system, whether a policy owner approved the action, and whether it waits for a person each time (E11, E9).",
    staff: "gatekeeper",
    mcpExposure: "internal",
    privilege: "policy.read",
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "set_action_grants",
    method: "PUT",
    pattern: "/api/v1/agents/:id/action-grants",
    summary: "Approve an agent's actions at one system",
    description: "Replaces the approved actions at one system. An action left out is refused from then on; hold: true makes one wait for a person each time. Only a declared action can be approved, and a hold its author declared cannot be taken off (E8, E9, E11).",
    staff: "gatekeeper",
    mcpExposure: "internal",
    privilege: "policy.set",
    requestBodySchema: jsonSchema.object({
      system: jsonSchema.string({ description: "The system's id. The policy must already allow it" }),
      actions: jsonSchema.array(jsonSchema.object({
        method: jsonSchema.string({ description: "HTTP method" }),
        path: jsonSchema.string({ description: "Path pattern, as declared" }),
        hold: jsonSchema.boolean({ description: "true: a person approves each request first" }),
      }, { required: ["method", "path"] }), { description: "Every action to approve at this system" }),
    }, { required: ["system", "actions"] }),
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "list_undeclared_actions",
    method: "GET",
    pattern: "/api/v1/egress/undeclared-actions",
    summary: "What agents tried that nobody declared",
    description: "The actions agents tried at connected systems that no skill or cartridge of theirs declares (E11), from the ledger: agent, system, method and the shape of the path, how often, when last, and whether each was refused or only recorded. Paths hold no id, name or query.",
    staff: "gatekeeper",
    mcpExposure: "internal",
    privilege: "policy.set",
    querySchema: jsonSchema.object({
      agent: jsonSchema.string({ description: "Only this agent" }),
      days: jsonSchema.integer({ description: "How many days back, 1 to 7 (default 7)", minimum: 1, maximum: 7 }),
    }),
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "set_agent_owners",
    method: "PUT",
    pattern: "/api/v1/agents/:id/owners",
    summary: "Set agent owners",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "agents",
    mcpToolName: "set_agent_owners",
    privilege: "agents.owners.set",
    requestBodySchema: AgentOwnersBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_agent_config",
    method: "GET",
    pattern: "/api/v1/agents/:id/config",
    summary: "Read agent configuration",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "get_agent_config",
    inCoreToolset: true,
    privilege: "config.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_agent_config_history",
    method: "GET",
    pattern: "/api/v1/agents/:id/config/history",
    summary: "Read agent configuration history",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "get_agent_config_history",
    privilege: "config.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_agent_config_version",
    method: "GET",
    pattern: "/api/v1/agents/:id/config/versions/:version",
    summary: "Read agent configuration version",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "get_agent_config_version",
    privilege: "config.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "list_agent_skills",
    method: "GET",
    pattern: "/api/v1/agents/:id/skills",
    summary: "List agent adopted skills",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "skills",
    mcpToolName: "list_agent_skills",
    inCoreToolset: true,
    privilege: "config.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "adopt_agent_skill",
    method: "POST",
    pattern: "/api/v1/agents/:id/skills",
    summary: "Adopt skill for agent",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "skills",
    mcpToolName: "adopt_agent_skill",
    inCoreToolset: true,
    privilege: "skills.adopt.request",
    requestBodySchema: AgentSkillAdoptBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "remove_agent_skill",
    method: "DELETE",
    pattern: "/api/v1/agents/:id/skills/:skillId",
    summary: "Remove adopted skill from agent",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "skills",
    mcpToolName: "remove_agent_skill",
    inCoreToolset: true,
    privilege: "skills.adopt.remove",
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "merge_agent_skill_holds",
    method: "PATCH",
    pattern: "/api/v1/agents/:id/skills/:skillId",
    summary: "Merge skill action hold overrides",
    description: "Merge skill action hold overrides (S23)",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "skills",
    mcpToolName: "merge_agent_skill_holds",
    privilege: "skills.adopt.request",
    requestBodySchema: AgentSkillPatchBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "replace_agent_skill_holds",
    method: "PUT",
    pattern: "/api/v1/agents/:id/skills/:skillId/holds",
    summary: "Replace skill action hold overrides",
    description: "Replace skill action hold overrides (S23)",
    staff: "registrar",
    mcpExposure: "internal",
    privilege: "skills.adopt.request",
    requestBodySchema: AgentSkillHoldsBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "patch_agent_skill_holds",
    method: "PATCH",
    pattern: "/api/v1/agents/:id/skills/:skillId/holds",
    summary: "Merge skill action hold overrides alias",
    description: "Merge skill action hold overrides (S23)",
    staff: "registrar",
    mcpExposure: "internal",
    privilege: "skills.adopt.request",
    requestBodySchema: AgentSkillHoldsBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "approve_agent_skill_adoption",
    method: "POST",
    pattern: "/api/v1/agents/:id/skills/:skillId/adoption/approve",
    summary: "Approve skill adoption",
    staff: "registrar",
    mcpExposure: "human-decision",
    toolset: "skills",
    mcpToolName: "approve_agent_skill_adoption",
    privilege: "skills.adopt.decide",
    requestBodySchema: DecisionReasonBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "reject_agent_skill_adoption",
    method: "POST",
    pattern: "/api/v1/agents/:id/skills/:skillId/adoption/reject",
    summary: "Reject skill adoption",
    staff: "registrar",
    mcpExposure: "human-decision",
    toolset: "skills",
    mcpToolName: "reject_agent_skill_adoption",
    privilege: "skills.adopt.decide",
    requestBodySchema: DecisionReasonBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "agents_converse",
    method: "POST",
    pattern: "/api/v1/agents/:id/conversation",
    summary: "Deliver conversation turn to agent",
    staff: "property-manager",
    mcpExposure: "tool",
    toolset: "agents-converse",
    mcpToolName: "agents_converse",
    inCoreToolset: true,
    privilege: "agents.converse",
    requestBodySchema: ConversationTurnBodySchema,
    responseSchema: ConversationTurnResponseSchema,
    statusCodes: [200, 202],
  },
  {
    operationId: "manage_conversation_requests",
    method: "POST",
    pattern: "/api/v1/agents/:id/conversation-requests",
    summary: "Manage conversation sessions",
    staff: "property-manager",
    mcpExposure: "tool",
    toolset: "agents-converse",
    mcpToolName: "manage_conversation_requests",
    privilege: ["agents.converse","conversations.read-others"],
    requestBodySchema: ConversationRequestsBodySchema,
    responseSchema: ConversationRequestsResponseSchema,
    statusCodes: [200, 202],
  },
  {
    operationId: "poll_conversation_replies",
    method: "GET",
    pattern: "/api/v1/agents/:id/replies",
    summary: "Poll conversation replies",
    staff: "property-manager",
    mcpExposure: "tool",
    toolset: "agents-converse",
    mcpToolName: "poll_conversation_replies",
    privilege: "agents.converse",
    querySchema: RepliesQuerySchema,
    responseSchema: RepliesResponseSchema,
  },
  {
    operationId: "handback_conversation",
    method: "POST",
    pattern: "/api/v1/agents/:id/handback",
    summary: "Return the caller's handed-off conversation to this front-door agent",
    staff: "property-manager",
    mcpExposure: "tool",
    toolset: "agents-converse",
    mcpToolName: "handback_conversation",
    privilege: "agents.converse",
    noRequestBody: true,
    responseSchema: OperatorHandbackResponseSchema,
    statusCodes: [200, 404],
  },
  {
    operationId: "append_agent_memory_turns",
    method: "POST",
    pattern: "/api/v1/agents/:id/memory/turns",
    summary: "Append finished conversation turns to an agent's notebook",
    description: "Writes already-answered edge conversations into the agent's persistent notebook without waking a run. Refuses with 409 when a live run holds the notebook.",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "append_agent_memory_turns",
    privilege: "agents.memory.append",
    requestBodySchema: MemoryTurnsBodySchema,
    responseSchema: MemoryTurnsResponseSchema,
    statusCodes: [201, 409],
  },
  {
    operationId: "get_agent_memory_summary",
    method: "GET",
    pattern: "/api/v1/agents/:id/memory/summary",
    summary: "Read a compact persona and recent-memory summary",
    description: "Returns soul (when permitted), memory settings, and recent notebook sessions. Does not wake a run. Flags notebookStale when a live run may have un-pushed writes.",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "get_agent_memory_summary",
    privilege: "agents.memory.read",
    querySchema: MemorySummaryQuerySchema,
    responseSchema: MemorySummaryResponseSchema,

  },
  {
    operationId: "list_runs",
    method: "GET",
    pattern: "/api/v1/runs",
    summary: "List active and recent runs",
    staff: "property-manager",
    mcpExposure: "tool",
    toolset: "runs",
    mcpToolName: "list_runs",
    inCoreToolset: true,
    privilege: "runs.read",
    querySchema: RunsQuerySchema,
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_run",
    method: "GET",
    pattern: "/api/v1/runs/:id",
    summary: "Get run details",
    staff: "property-manager",
    mcpExposure: "tool",
    toolset: "runs",
    mcpToolName: "get_run",
    inCoreToolset: true,
    privilege: "runs.read",
    responseSchema: RunRecordResponseSchema,
  },
  {
    operationId: "get_run_logs",
    method: "GET",
    pattern: "/api/v1/runs/:id/logs",
    summary: "Read one run's container logs",
    description: "Oldest-first container lines. limit defaults to 200 and caps at 1000. 501 logs_unsupported, 502 logs_unavailable (no ARN). Secrets and run tokens become [REDACTED].",
    staff: "property-manager",
    mcpExposure: "tool",
    toolset: "runs",
    mcpToolName: "get_run_logs",
    privilege: "runs.read",
    querySchema: RunLogsQuerySchema,
    responseSchema: RunLogsResponseSchema,
    statusCodes: [200, 404, 501, 502],
  },
  {
    operationId: "cancel_run",
    method: "POST",
    pattern: "/api/v1/runs/:id/cancel",
    summary: "Cancel active run",
    staff: "property-manager",
    mcpExposure: "tool-confirm",
    toolset: "runs",
    mcpToolName: "cancel_run",
    inCoreToolset: true,
    privilege: "runs.cancel",
    noRequestBody: true,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "set_fleet_ops_state",
    method: "PUT",
    pattern: "/api/v1/fleet/state/ops",
    summary: "Report the fleet's deploy state (an ops agent's live run token, GAP-268)",
    staff: "executive",
    mcpExposure: "internal",
    exception: "run-token",
    requestBodySchema: FleetStateOpsBodySchema,
    responseSchema: FleetStateRecordResponseSchema,
    statusCodes: [200, 409],
  },
  {
    operationId: "run_get_approved_models",
    method: "GET",
    pattern: "/api/v1/runs/:id/approved-models",
    summary: "Read approved models list (run token)",
    staff: "executive",
    mcpExposure: "internal",
    exception: "run-token",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "run_get_subagents",
    method: "GET",
    pattern: "/api/v1/runs/:id/subagents",
    summary: "List allowed subagents (run token)",
    staff: "registrar",
    mcpExposure: "internal",
    exception: "run-token",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "run_spawn_subagent",
    method: "POST",
    pattern: "/api/v1/runs/:id/subagents/spawn",
    summary: "Spawn subagent run (run token)",
    staff: "property-manager",
    mcpExposure: "internal",
    exception: "run-token",
    requestBodySchema: SubagentSpawnBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "run_get_subagent_run",
    method: "GET",
    pattern: "/api/v1/runs/:id/subagents/runs/:subagentRunId",
    summary: "Get subagent run state (run token)",
    staff: "property-manager",
    mcpExposure: "internal",
    exception: "run-token",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "list_pending_actions",
    method: "GET",
    pattern: "/api/v1/agents/:id/pending-actions",
    summary: "The signed-in person's pending delegated actions with an agent (#962)",
    description: "Actions an agent drafted for the signed-in person that wait for their confirmation; the chat UI renders each as a card.",
    staff: "bouncer",
    mcpExposure: "console-or-cli-only",
    privilege: "agents.converse",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "decide_pending_action",
    method: "POST",
    pattern: "/api/v1/agents/:id/pending-actions/:actionId",
    summary: "Confirm or decline a pending delegated action (#962)",
    description: "Only the person the action was drafted for decides it; an agent never can.",
    staff: "bouncer",
    mcpExposure: "console-or-cli-only",
    privilege: "agents.converse",
    requestBodySchema: jsonSchema.object({ decision: jsonSchema.string({ enum: ['confirm', 'decline'] }) }, { required: ['decision'] }),
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "run_wake_agent",
    method: "POST",
    pattern: "/api/v1/runs/:id/wake/:targetAgentId",
    summary: "Wake target agent (run token)",
    staff: "property-manager",
    mcpExposure: "internal",
    exception: "run-token",
    requestBodySchema: RunWakeTargetBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "run_handoff_conversation",
    method: "POST",
    pattern: "/api/v1/runs/:id/handoff",
    summary: "Hand the person's conversation to an allow-listed agent (run token)",
    staff: "property-manager",
    mcpExposure: "internal",
    exception: "run-token",
    requestBodySchema: jsonSchema.object({ to: jsonSchema.string(), summary: jsonSchema.string(), pageContext: jsonSchema.object({}) }, { required: ['to', 'summary'] }),
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "run_handback_conversation",
    method: "POST",
    pattern: "/api/v1/runs/:id/handback",
    summary: "Hand the person's conversation back (run token)",
    staff: "property-manager",
    mcpExposure: "internal",
    exception: "run-token",
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "run_get_models",
    method: "GET",
    pattern: "/api/v1/runs/:id/models",
    summary: "Read agent model configuration (run token)",
    staff: "executive",
    mcpExposure: "internal",
    exception: "run-token",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "run_set_models",
    method: "PUT",
    pattern: "/api/v1/runs/:id/models",
    summary: "Set agent model configuration (run token)",
    staff: "executive",
    mcpExposure: "internal",
    exception: "run-token",
    requestBodySchema: SubagentModelsBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "run_get_input",
    method: "GET",
    pattern: "/api/v1/runs/:id/input",
    summary: "Fetch run input payload (run token)",
    staff: "property-manager",
    mcpExposure: "internal",
    exception: "run-token",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "run_post_result",
    method: "POST",
    pattern: "/api/v1/runs/:id/result",
    summary: "Post run terminal result (run token)",
    description: "An optional Idempotency-Key header makes a retry safe: sent again with the same key, the first answer stands.",
    staff: "property-manager",
    mcpExposure: "internal",
    exception: "run-token",
    requestBodySchema: GenericObjectBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "run_post_heartbeat",
    method: "POST",
    pattern: "/api/v1/runs/:id/heartbeat",
    summary: "Post run heartbeat (run token)",
    staff: "property-manager",
    mcpExposure: "internal",
    exception: "run-token",
    requestBodySchema: HeartbeatBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "run_poll_mailbox",
    method: "GET",
    pattern: "/api/v1/runs/:id/mailbox",
    summary: "Poll mailbox messages (run token)",
    staff: "property-manager",
    mcpExposure: "internal",
    exception: "run-token",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "run_post_training",
    method: "POST",
    pattern: "/api/v1/runs/:id/training",
    summary: "Post run training results (run token)",
    staff: "accountant",
    mcpExposure: "internal",
    exception: "run-token",
    requestBodySchema: GenericObjectBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "run_post_reply",
    method: "POST",
    pattern: "/api/v1/runs/:id/reply",
    summary: "Post conversational turn reply (run token)",
    description: "An optional Idempotency-Key header makes a retry safe: sent again with the same key, the first answer stands.",
    staff: "property-manager",
    mcpExposure: "internal",
    exception: "run-token",
    requestBodySchema: RunReplyBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "run_post_dm",
    method: "POST",
    pattern: "/api/v1/runs/:id/dm",
    summary: "Send a private DM through a surface that declares private_dm (run token)",
    staff: "property-manager",
    mcpExposure: "internal",
    exception: "run-token",
    requestBodySchema: RunDmBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "run_post_console_dm",
    method: "POST",
    pattern: "/api/v1/runs/:id/console-dm",
    summary: "Send an unprompted DM to the caller or owner's console conversation (run token)",
    staff: "property-manager",
    mcpExposure: "internal",
    exception: "run-token",
    requestBodySchema: RunConsoleDmBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "run_get_dm_surfaces",
    method: "GET",
    pattern: "/api/v1/runs/:id/dm-surfaces",
    summary: "List the surfaces a person can be DMed on (run token)",
    staff: "property-manager",
    mcpExposure: "internal",
    exception: "run-token",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "run_get_buzz_dm_target",
    method: "GET",
    pattern: "/api/v1/runs/:id/buzz-dm-target",
    summary: "Resolve a run's verified caller or owner's linked Buzz pubkey (run token)",
    staff: "property-manager",
    mcpExposure: "internal",
    exception: "run-token",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "run_get_preferred_dm",
    method: "GET",
    pattern: "/api/v1/runs/:id/preferred-dm",
    summary: "Read the person's preferred DM channel, factory default, and available DM surfaces (run token)",
    staff: "property-manager",
    mcpExposure: "internal",
    exception: "run-token",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "run_set_preferred_dm",
    method: "PUT",
    pattern: "/api/v1/runs/:id/preferred-dm",
    summary: "Save the verified owner caller's preferred private DM surface on their principal record (run token)",
    staff: "property-manager",
    mcpExposure: "internal",
    exception: "run-token",
    requestBodySchema: RunPreferredDmBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "run_get_agent_config",
    method: "GET",
    pattern: "/api/v1/runs/:id/agent-config",
    summary: "Read agent config snapshot (run token)",
    staff: "registrar",
    mcpExposure: "internal",
    exception: "run-token",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "run_post_role_request",
    method: "POST",
    pattern: "/api/v1/runs/:id/role-requests",
    summary: "Post role assignment request (run token)",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "run-token",
    requestBodySchema: RunRoleRequestsBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "run_post_privacy_request",
    method: "POST",
    pattern: "/api/v1/runs/:id/privacy-requests",
    summary: "Propose a privacy loosening change (30-day approval) or apply immediate tightening (run token, owner only)",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "run-token",
    requestBodySchema: RunPrivacyRequestsBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 202],
  },
  {
    operationId: "run_get_privacy_settings",
    method: "GET",
    pattern: "/api/v1/runs/:id/privacy-settings",
    summary: "Read applied and pending privacy settings for this agent (run token, owner only)",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "run-token",
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "run_agent_builder",
    method: "POST",
    pattern: "/api/v1/runs/:id/builder",
    summary: "Agent builder conversational assistant (run token)",
    staff: "registrar",
    mcpExposure: "internal",
    exception: "run-token",
    requestBodySchema: GenericObjectBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 201],
  },
  {
    operationId: "run_skill_builder",
    method: "POST",
    pattern: "/api/v1/runs/:id/skill-builder",
    summary: "Skill builder catalog, package admission, attach, system proposal, and egress docs discovery (run token)",
    staff: "registrar",
    mcpExposure: "internal",
    exception: "run-token",
    requestBodySchema: GenericObjectBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 201],
  },
  {
    operationId: "run_setup_action",
    method: "POST",
    pattern: "/api/v1/runs/:id/setup-action",
    summary: "First-run action for the verified caller: risky ones wait for the person's confirmation card (run token)",
    staff: "registrar",
    mcpExposure: "internal",
    exception: "run-token",
    requestBodySchema: GenericObjectBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 201, 202],
  },
  {
    operationId: "run_stream_events",
    method: "GET",
    pattern: "/api/v1/runs/:id/events",
    summary: "Stream run progress events (run token)",
    staff: "inspector",
    mcpExposure: "internal",
    exception: "run-token",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "query_ledger",
    method: "GET",
    pattern: "/api/v1/ledger",
    summary: "Query audit ledger events",
    staff: "auditor",
    mcpExposure: "tool",
    toolset: "observe",
    mcpToolName: "query_ledger",
    inCoreToolset: true,
    privilege: "ledger.read",
    querySchema: LedgerQuerySchema,
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "verify_ledger",
    method: "GET",
    pattern: "/api/v1/ledger/verify",
    summary: "Verify ledger hash chain",
    staff: "auditor",
    mcpExposure: "tool",
    toolset: "observe",
    mcpToolName: "verify_ledger",
    inCoreToolset: true,
    privilege: "ledger.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "ingest_ledger_event",
    method: "POST",
    pattern: "/api/v1/ledger",
    summary: "Ingest ledger event",
    staff: "auditor",
    mcpExposure: "internal",
    privilege: "ledger.ingest",
    requestBodySchema: LedgerEventBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 201],
  },
  {
    operationId: "list_models",
    method: "GET",
    pattern: "/api/v1/models",
    summary: "List available models",
    staff: "executive",
    mcpExposure: "tool",
    toolset: "models",
    mcpToolName: "list_model_catalog",
    inCoreToolset: true,
    privilege: "models.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_internal_models_catalog",
    method: "GET",
    pattern: "/api/v1/models/internal/catalog",
    summary: "Internal models catalog for egress proxy",
    staff: "executive",
    mcpExposure: "internal",
    privilege: "egress.models.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "scan_models",
    method: "POST",
    pattern: "/api/v1/models/scan",
    summary: "Scan provider for available models",
    staff: "executive",
    mcpExposure: "tool",
    toolset: "models",
    mcpToolName: "scan_vendor_models",
    privilege: "models.manage",
    requestBodySchema: ModelScanBodySchema,
    responseSchema: ModelScanResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "list_cloud_model_providers",
    method: "GET",
    pattern: "/api/v1/models/cloud-providers",
    summary: "Cloud model services this factory can use without an API key",
    description: "AWS Bedrock and Google Vertex AI, detected from the factory's own cloud identity. The cloud the factory runs on is first (native: true); configured: false carries the reason.",
    staff: "executive",
    mcpExposure: "tool",
    toolset: "models",
    mcpToolName: "list_cloud_model_providers",
    privilege: "models.manage",
    responseSchema: CloudProvidersResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "scan_cloud_models",
    method: "POST",
    pattern: "/api/v1/models/cloud-scan",
    summary: "List a cloud model service's chat models and whether each is usable now",
    description: "Lists Bedrock (foundation models and inference profiles in the deployment region) or Vertex AI (Gemini and partner publisher models) with the factory's cloud identity, and each model's access status (available, needs_access with how to enable it, unavailable, or unknown). Admit the chosen ones with admit_model (provider and region from this list, no vendor).",
    staff: "executive",
    mcpExposure: "tool",
    toolset: "models",
    mcpToolName: "scan_cloud_models",
    privilege: "models.manage",
    requestBodySchema: CloudScanBodySchema,
    responseSchema: CloudScanResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_model_probe",
    method: "GET",
    pattern: "/api/v1/models/probe",
    summary: "Last recorded probe of a model",
    description: "Reads the last recorded probe (time, success flag, HTTP code) of the named model, or of the default model when none is named. Makes no live call and spends no tokens. Answers { model, probe } with probe null when the model was never probed.",
    staff: "executive",
    mcpExposure: "tool",
    toolset: "models",
    mcpToolName: "get_model_probe",
    privilege: "models.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "probe_model",
    method: "POST",
    pattern: "/api/v1/models/probe",
    summary: "Admin-only probe of an admitted chat model",
    description: "Runs a short JSON or long-form completion through gatekeeper-egress complete() so operators can verify how the factory speaks to a catalog model. Spends tokens; image and video generators are rejected.",
    staff: "executive",
    mcpExposure: "tool-confirm",
    toolset: "models",
    mcpToolName: "probe_model",
    privilege: "models.manage",
    requestBodySchema: ModelProbeBodySchema,
    responseSchema: ModelProbeResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_first_run_steps",
    method: "GET",
    pattern: "/api/v1/first-run/steps",
    summary: "Which first-run steps are done",
    description: "Read-only. Returns each first-run step as done or not (models, manager-model, agent-builder, channels, link-ids, hand-off) and the next required step to do. Channel steps are optional and never become next. Booleans and step names only.",
    staff: "executive",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "get_first_run_steps",
    privilege: "policy.budget.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "admit_factory_manager",
    method: "POST",
    pattern: "/api/v1/factory-manager/admit",
    summary: "Admit the Factory Manager (no budget applies)",
    description: "One admin action: admits the Factory Manager (house staff, created from a configuration) and sets no budget (house staff carry none). Idempotent; ledgered. Answers 409 model_route_not_ready with a cause when the default model has no successful probe.",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "agents",
    mcpToolName: "admit_factory_manager",
    privilege: "registry.register",
    noRequestBody: true,
    responseSchema: FactoryManagerAdmitResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "admit_agent_builder",
    method: "POST",
    pattern: "/api/v1/agent-builder/admit",
    summary: "Admit the Agent Builder (no budget applies)",
    description: "One admin action: admits the Agent Builder (house staff, created from a configuration) with delegatedOps agents.build and a route to the default model; no budget. Idempotent; ledgered. Answers 409 model_route_not_ready with a cause when the default model has no successful probe.",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "agents",
    mcpToolName: "admit_agent_builder",
    privilege: "registry.register",
    noRequestBody: true,
    responseSchema: AgentBuilderAdmitResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "admit_skill_builder",
    method: "POST",
    pattern: "/api/v1/skill-builder/admit",
    summary: "Admit the Skill Builder (no budget applies)",
    description: "One admin action: admits the Skill Builder (house staff, created from a configuration) with delegatedOps skills.build and a route to the default model; no budget. Idempotent; ledgered. Answers 409 model_route_not_ready with a cause when the default model has no successful probe.",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "agents",
    mcpToolName: "admit_skill_builder",
    privilege: "registry.register",
    noRequestBody: true,
    responseSchema: SkillBuilderAdmitResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "admit_finley",
    method: "POST",
    pattern: "/api/v1/finley/admit",
    summary: "Admit Chuck Finley (no budget applies)",
    description: "One admin action: admits Chuck Finley as house staff. No budget. Does not wait for a model probe. Idempotent; ledgered. Also ensures his weekly model-rate schedule exists. Grants factory.setup so that, after house staff is set up, he can guide budgets, budget approvers, and roles with the person's privileges.",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "agents",
    mcpToolName: "admit_finley",
    privilege: "registry.register",
    noRequestBody: true,
    responseSchema: FinleyAdmitResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "admit_catalog_model",
    method: "POST",
    pattern: "/api/v1/models/admit",
    summary: "Admit model into factory catalog",
    description: "Admit model into factory catalog (or personal BYOM subscription entry)",
    staff: "executive",
    mcpExposure: "tool-confirm",
    toolset: "models",
    mcpToolName: "admit_model",
    privilege: ["models.manage","subscriptions.own"],
    requestBodySchema: ModelAdmitBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 201],
  },
  {
    operationId: "set_model_pricing",
    method: "PUT",
    pattern: "/api/v1/models/:model/pricing",
    summary: "Set model pricing",
    staff: "executive",
    mcpExposure: "tool-confirm",
    toolset: "models",
    mcpToolName: "update_model_pricing",
    privilege: "models.manage",
    requestBodySchema: ModelPricingBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "set_default_model",
    method: "PUT",
    pattern: "/api/v1/models/default",
    summary: "Set default factory model",
    staff: "executive",
    mcpExposure: "tool-confirm",
    toolset: "models",
    mcpToolName: "set_default_model",
    inCoreToolset: true,
    privilege: "models.manage",
    requestBodySchema: ModelDefaultBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "list_model_access",
    method: "GET",
    pattern: "/api/v1/model-access",
    summary: "Every agent's approval to use a restricted model (M6)",
    staff: "executive",
    mcpExposure: "console-or-cli-only",
    privilege: "models.manage",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "set_model_restricted",
    method: "PUT",
    pattern: "/api/v1/models/:model/restricted",
    summary: "Keep a model for approved agents, or open it again (M6)",
    staff: "executive",
    mcpExposure: "console-or-cli-only",
    privilege: "models.manage",
    requestBodySchema: ModelRestrictedBodySchema,
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_agent_model_access",
    method: "GET",
    pattern: "/api/v1/agents/:id/model-access",
    summary: "An agent's restricted-model approvals, requests and warnings (M6)",
    staff: "executive",
    mcpExposure: "console-or-cli-only",
    privilege: "agents.models.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "request_agent_model_access",
    method: "POST",
    pattern: "/api/v1/agents/:id/model-access",
    summary: "Ask an admin to let an agent use a restricted model (M6)",
    staff: "executive",
    mcpExposure: "console-or-cli-only",
    privilege: "agents.models.set",
    requestBodySchema: ModelAccessRequestBodySchema,
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "revoke_agent_model_access",
    method: "DELETE",
    pattern: "/api/v1/agents/:id/model-access/:model",
    summary: "Take an agent's restricted-model approval away (M6)",
    staff: "executive",
    mcpExposure: "console-or-cli-only",
    privilege: "models.manage",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "remove_catalog_model",
    method: "DELETE",
    pattern: "/api/v1/models/:model",
    summary: "Remove model from catalog",
    description: "Remove model from catalog (or retire own personal BYOM entry)",
    staff: "executive",
    mcpExposure: "tool-confirm",
    toolset: "models",
    mcpToolName: "retire_vendor_or_model",
    privilege: ["models.manage","subscriptions.own"],
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_fleet_state",
    method: "GET",
    pattern: "/api/v1/fleet/state",
    summary: "Fleet go/stop state (a live run by run token, or a reader)",
    staff: "executive",
    mcpExposure: "tool",
    toolset: "systems",
    mcpToolName: "get_fleet_state",
    inCoreToolset: true,
    privilege: "agents.read",
    responseSchema: FleetStateRecordResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "set_fleet_state",
    method: "PUT",
    pattern: "/api/v1/fleet/state",
    summary: "Set the fleet go/stop state (admin)",
    staff: "executive",
    mcpExposure: "tool-confirm",
    toolset: "systems",
    mcpToolName: "set_fleet_state",
    privilege: "fleet.state.set",
    requestBodySchema: FleetStateSetBodySchema,
    responseSchema: FleetStateRecordResponseSchema,
    statusCodes: [200, 409],
  },
  {
    operationId: "list_approvals",
    method: "GET",
    pattern: "/api/v1/approvals",
    summary: "List pending tool approvals",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "observe",
    mcpToolName: "list_approvals",
    inCoreToolset: true,
    privilege: "approvals.read",
    querySchema: ApprovalsQuerySchema,
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_approval_details",
    method: "GET",
    pattern: "/api/v1/approvals/:id",
    summary: "Read one approval",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "observe",
    mcpToolName: "get_approval",
    inCoreToolset: true,
    privilege: "approvals.read",
    responseSchema: ApprovalRecordResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "decide_approval",
    method: "POST",
    pattern: "/api/v1/approvals/:id",
    summary: "Decide an approval (capUsd when approving a decision hold)",
    description: "Decide an approval (capUsd when approving a decision hold)",
    staff: "bouncer",
    mcpExposure: "human-decision",
    toolset: "observe",
    mcpToolName: "decide_approval",
    inCoreToolset: true,
    privilege: "approvals.decide",
    requestBodySchema: ApprovalDecideBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "publish_decision_hold",
    method: "PUT",
    pattern: "/api/v1/agents/:id/holds/:requestKey",
    summary: "Agent publishes a decision hold (run token, idempotent)",
    staff: "bouncer",
    mcpExposure: "internal",
    exception: "run-token",
    requestBodySchema: DecisionHoldPublishBodySchema,
    responseSchema: DecisionHoldRecordResponseSchema,
    statusCodes: [200, 201],
  },
  {
    operationId: "get_agent_decision_hold",
    method: "GET",
    pattern: "/api/v1/agents/:id/holds/:requestKey",
    summary: "Read a decision hold (its agent by run token, or a reader)",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "get_agent_decision_hold",
    privilege: "approvals.read",
    responseSchema: DecisionHoldRecordResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "send_approval_prompt",
    method: "POST",
    pattern: "/api/v1/ingress/approval-prompts",
    summary: "Send approval prompt to channel",
    staff: "gatekeeper",
    mcpExposure: "internal",
    privilege: "approvals.channel",
    requestBodySchema: GenericObjectBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "record_approval_prompt_asked",
    method: "POST",
    pattern: "/api/v1/ingress/approvals/:id/asked",
    summary: "Record approval prompt sent",
    staff: "gatekeeper",
    mcpExposure: "internal",
    privilege: "approvals.channel",
    requestBodySchema: GenericObjectBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "record_channel_approval_decision",
    method: "POST",
    pattern: "/api/v1/ingress/approvals/decision",
    summary: "Record channel approval decision",
    staff: "gatekeeper",
    mcpExposure: "internal",
    privilege: "approvals.channel",
    requestBodySchema: GenericObjectBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_buzz_agent_pubkey",
    method: "GET",
    pattern: "/api/v1/gatekeeper/buzz/pubkey/:agentId",
    summary: "Get a hosted agent's Buzz pubkey",
    description: "Gatekeeper exchange (S1): the agent's hosted Nostr pubkey; never the nsec. Held only by gatekeeper-ingress and gatekeeper-egress.",
    staff: "keymaster",
    mcpExposure: "internal",
    privilege: "buzz.sign",
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "sign_buzz_event",
    method: "POST",
    pattern: "/api/v1/gatekeeper/buzz/sign",
    summary: "Sign a Buzz event for a hosted agent",
    description: "Gatekeeper exchange (S1): a BIP-340 signed NIP-42 AUTH, NIP-29 message or presence (20001) event for a hosted agent. Ledger records event id and pubkey only.",
    staff: "keymaster",
    mcpExposure: "internal",
    privilege: "buzz.sign",
    requestBodySchema: GenericObjectBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "resolve_buzz_sender_link",
    method: "GET",
    pattern: "/api/v1/gatekeeper/buzz/links/:pubkey",
    summary: "Resolve a Buzz sender's identity link",
    description: "Gatekeeper exchange: whether a Nostr pubkey is linked (provider buzz) and to which principal actor.",
    staff: "keymaster",
    mcpExposure: "internal",
    privilege: "buzz.sign",
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "provision_buzz_agent_key",
    method: "POST",
    pattern: "/api/v1/agents/:id/buzz/provision",
    summary: "Provision an agent's hosted Buzz key",
    description: "Admin only. Generates the agent's Nostr keypair in the Keymaster (nsec never returned) and links the pubkey to the agent principal.",
    staff: "keymaster",
    mcpExposure: "internal",
    privilege: "buzz.provision",
    requestBodySchema: GenericObjectBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "mcp_protocol_endpoint",
    method: "POST",
    pattern: "/mcp",
    summary: "Model Context Protocol JSON-RPC endpoint",
    staff: "gatekeeper",
    mcpExposure: "internal",
    privilege: "mcp.use",
    requestBodySchema: McpRpcBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 202],
  },
  {
    operationId: "mcp_protocol_readonly_endpoint",
    method: "POST",
    pattern: "/mcp/readonly",
    summary: "Read-only Model Context Protocol JSON-RPC endpoint",
    staff: "gatekeeper",
    mcpExposure: "internal",
    privilege: "mcp.use",
    requestBodySchema: McpRpcBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 202],
  },
  {
    operationId: "mcp_protocol_toolsets_endpoint",
    method: "POST",
    pattern: "/mcp/x/:toolsets",
    summary: "Filtered task-domain toolsets Model Context Protocol endpoint",
    staff: "gatekeeper",
    mcpExposure: "internal",
    privilege: "mcp.use",
    pathParamsSchema: jsonSchema.object(
      { toolsets: jsonSchema.string({ description: "Comma-separated toolset tokens or staff aliases" }) },
      { required: ["toolsets"] },
    ),
    requestBodySchema: McpRpcBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 202],
  },
  {
    operationId: "mcp_conversational_agent_endpoint",
    method: "POST",
    pattern: "/mcp/agents/:id",
    summary: "Dedicated conversational agent Model Context Protocol endpoint",
    staff: "property-manager",
    mcpExposure: "internal",
    privilege: "agents.converse",
    pathParamsSchema: jsonSchema.object(
      { id: jsonSchema.string({ description: "Agent identifier" }) },
      { required: ["id"] },
    ),
    requestBodySchema: McpRpcBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 202],
  },
  {
    operationId: "invoke_run_mcp",
    method: "POST",
    pattern: "/mcp/run",
    summary: "Container Run Token Model Context Protocol JSON-RPC endpoint",
    description: "POST /mcp/run accepts the run's live token. With FACTORY_RUN_TOKEN_ALG unset the token is HS256. With FACTORY_RUN_TOKEN_ALG=ES256 the control plane accepts only an AS-signed JWT (kid, iss, aud agent-factory:run, sub = run id, 6 h) verified via the public JWKS, including a rotated-out key still published (#601); a run that holds an HS256 token ends. Wrong audience, expiry, or an unknown kid is 401. Leave the flag off until #764 verifies the same tokens at egress.",
    staff: "property-manager",
    mcpExposure: "internal",
    exception: "run-token",
    requestBodySchema: McpRpcBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 202],
  },
  {
    operationId: "list_registry_agents",
    method: "GET",
    pattern: "/api/v1/registry/agents",
    summary: "List agent catalog",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "list_registry_agents",
    privilege: "agents.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "register_agent_cartridge",
    method: "POST",
    pattern: "/api/v1/registry/agents",
    summary: "Register new cartridge agent",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "agents",
    mcpToolName: "register_agent_cartridge",
    privilege: "registry.register",
    requestBodySchema: RegistryAgentBodySchema,
    responseSchema: AgentRecordResponseSchema,
    statusCodes: [201],
  },
  {
    operationId: "get_registry_agent",
    method: "GET",
    pattern: "/api/v1/registry/agents/:id",
    summary: "Get agent catalog entry",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "get_registry_agent",
    privilege: "agents.read",
    responseSchema: AgentRecordResponseSchema,
  },
  {
    operationId: "get_interview_questions",
    method: "GET",
    pattern: "/api/v1/submissions/interview",
    summary: "Interview questions",
    description: "Interview questions (S21)",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "submissions",
    mcpToolName: "get_interview_questions",
    privilege: "content.submit",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "submit_interview_draft",
    method: "POST",
    pattern: "/api/v1/submissions/interview",
    summary: "Preview or finalize an interview draft into an S20 submission",
    description: "Preview or finalize an interview draft into an S20 submission (S21)",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "submissions",
    mcpToolName: "submit_interview_draft",
    privilege: "content.submit",
    requestBodySchema: InterviewSubmitBodySchema,
    responseSchema: SubmissionRecordResponseSchema,
    statusCodes: [200, 201],
  },
  {
    operationId: "submit_content_draft",
    method: "POST",
    pattern: "/api/v1/submissions",
    summary: "Submit an agent or skill draft",
    description: "Submit an agent or skill draft (S20)",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "submissions",
    mcpToolName: "submit_content_draft",
    privilege: "content.submit",
    requestBodySchema: SubmissionCreateBodySchema,
    responseSchema: SubmissionRecordResponseSchema,
    statusCodes: [201],
  },
  {
    operationId: "list_submissions",
    method: "GET",
    pattern: "/api/v1/submissions",
    summary: "List submissions",
    description: "List own (or, for approvers, all) submissions (S20)",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "submissions",
    mcpToolName: "list_submissions",
    privilege: "content.submit",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_submission",
    method: "GET",
    pattern: "/api/v1/submissions/:id",
    summary: "Read a submission",
    description: "Read a submission (S20)",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "submissions",
    mcpToolName: "get_submission",
    privilege: "content.submit",
    responseSchema: SubmissionRecordResponseSchema,
  },
  {
    operationId: "admit_submission",
    method: "POST",
    pattern: "/api/v1/submissions/:id/admit",
    summary: "Admit a submission once all gates pass",
    description: "Admit a submission once all gates pass (S20)",
    staff: "bouncer",
    mcpExposure: "human-decision",
    toolset: "submissions",
    mcpToolName: "admit_submission",
    privilege: ["content.admit","policy.set"],
    noRequestBody: true,
    responseSchema: SubmissionRecordResponseSchema,
    statusCodes: [200, 201],
  },
  {
    operationId: "allocate_submission_budget",
    method: "PUT",
    pattern: "/api/v1/budget/submissions/:id",
    summary: "Allocate budget to an agent submission",
    description: "Allocate budget to an agent submission (S20)",
    staff: "accountant",
    mcpExposure: "tool-confirm",
    toolset: "submissions",
    mcpToolName: "allocate_submission_budget",
    privilege: "budget.allocate",
    requestBodySchema: BudgetUsdBodySchema,
    responseSchema: SubmissionRecordResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "allocate_agent_budget",
    method: "PUT",
    pattern: "/api/v1/budget/agents/:id",
    summary: "Allocate agent AI model budget",
    description: "Allocate agent AI model budget (S19)",
    staff: "accountant",
    mcpExposure: "tool-confirm",
    toolset: "spend",
    mcpToolName: "allocate_agent_budget",
    inCoreToolset: true,
    privilege: "budget.allocate",
    requestBodySchema: BudgetUsdBodySchema,
    responseSchema: BudgetUsdBodySchema,
    statusCodes: [200],
  },
  {
    operationId: "set_registry_agent_budget",
    method: "PUT",
    pattern: "/api/v1/registry/agents/:id/budget",
    summary: "Set agent budget limit",
    staff: "accountant",
    mcpExposure: "internal",
    privilege: "registry.budget.set",
    requestBodySchema: BudgetUsdBodySchema,
    responseSchema: BudgetUsdBodySchema,
    statusCodes: [200],
  },
  {
    operationId: "retire_agent",
    method: "POST",
    pattern: "/api/v1/registry/agents/:id/retire",
    summary: "Retire agent cartridge",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "agents",
    mcpToolName: "retire_agent",
    privilege: "registry.retire",
    noRequestBody: true,
    responseSchema: AgentRecordResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "reinstate_agent",
    method: "POST",
    pattern: "/api/v1/registry/agents/:id/reinstate",
    summary: "Reinstate retired agent",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "agents",
    mcpToolName: "reinstate_agent",
    privilege: "registry.reinstate",
    noRequestBody: true,
    responseSchema: AgentRecordResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "purge_agent",
    method: "POST",
    pattern: "/api/v1/registry/agents/:id/purge",
    summary: "Purge retired agent data",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "danger",
    mcpToolName: "purge_agent",
    privilege: "registry.purge",
    noRequestBody: true,
    responseSchema: PurgeAgentResponseSchema,
    statusCodes: [200, 400, 502],
  },
  {
    operationId: "deploy_agent",
    method: "POST",
    pattern: "/api/v1/registry/agents/:id/deploy",
    summary: "Deploy agent image update",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "agents",
    mcpToolName: "deploy_agent",
    privilege: "registry.deploy",
    requestBodySchema: AgentDeployBodySchema,
    responseSchema: AgentRecordResponseSchema,
    statusCodes: [200, 202],
  },
  {
    operationId: "list_agent_builds",
    method: "GET",
    pattern: "/api/v1/registry/agents/:id/builds",
    summary: "List recent image builds for an agent",
    description: "Returns up to the last 10 recorded image builds for the agent, newest first.",
    staff: "property-manager",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "list_agent_builds",
    privilege: "agents.read",
    pathParamsSchema: jsonSchema.object({
      id: jsonSchema.string({ description: "Agent identifier" }),
    }, { required: ["id"] }),
    responseSchema: AgentBuildsResponseSchema,
    statusCodes: [200, 404],
  },
  {
    operationId: "get_agent_build",
    method: "GET",
    pattern: "/api/v1/registry/agents/:id/builds/:buildId",
    summary: "Inspect an agent image build status and log tail",
    description: "Returns live provider build status and the last 200 (cap 1000) log lines oldest-first with secrets redacted. 501 builds_unsupported when the provider does not support build inspection; 502 builds_unavailable on provider error.",
    staff: "property-manager",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "get_agent_build",
    privilege: "agents.read",
    pathParamsSchema: jsonSchema.object({
      id: jsonSchema.string({ description: "Agent identifier" }),
      buildId: jsonSchema.string({ description: "Recorded image build identifier" }),
    }, { required: ["id", "buildId"] }),
    querySchema: RunLogsQuerySchema,
    responseSchema: AgentBuildDetailResponseSchema,
    statusCodes: [200, 404, 501, 502],
  },
  {
    operationId: "get_agent_identity",
    method: "GET",
    pattern: "/api/v1/registry/agents/:id/identity",
    summary: "Inspect an agent's cloud IAM identity",
    description: "Returns provider-neutral identity existence, boundary attachment, and expected least-privilege policy match for the agent. Returns 501 when unsupported by the deploy provider.",
    staff: "property-manager",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "get_agent_identity",
    privilege: "agents.read",
    pathParamsSchema: jsonSchema.object({
      id: jsonSchema.string({ description: "Agent identifier" }),
    }, { required: ["id"] }),
    responseSchema: AgentIdentityStatusResponseSchema,
    statusCodes: [200, 404, 501, 502],
  },
  {
    operationId: "reconcile_agent_identity",
    method: "POST",
    pattern: "/api/v1/registry/agents/:id/identity/reconcile",
    summary: "Reconcile an agent's cloud IAM identity drift",
    description: "Reconciles the agent's cloud IAM role: revokes direct model grants, ensures the permissions boundary, narrows mind access when matched, and ledgers AGENT_IDENTITY_RECONCILED. Returns 501 when unsupported by the deploy provider.",
    staff: "property-manager",
    mcpExposure: "tool-confirm",
    toolset: "agents",
    mcpToolName: "reconcile_agent_identity",
    privilege: "registry.deploy",
    pathParamsSchema: jsonSchema.object({
      id: jsonSchema.string({ description: "Agent identifier" }),
    }, { required: ["id"] }),
    requestBodySchema: AgentIdentityReconcileBodySchema,
    responseSchema: AgentIdentityReconcileResponseSchema,
    statusCodes: [200, 400, 404, 501, 502],
  },
  {
    operationId: "post_registry_agent_model",
    method: "POST",
    pattern: "/api/v1/registry/agents/:id/model",
    summary: "Set agent preferred model",
    staff: "executive",
    mcpExposure: "internal",
    privilege: "registry.model.set",
    requestBodySchema: ModelDefaultBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "set_registry_agent_model",
    method: "PUT",
    pattern: "/api/v1/registry/agents/:id/model",
    summary: "Set agent preferred model",
    staff: "executive",
    mcpExposure: "tool-confirm",
    toolset: "models",
    mcpToolName: "set_registry_agent_model",
    privilege: "registry.model.set",
    requestBodySchema: ModelDefaultBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "post_approve_registry_agent_models",
    method: "POST",
    pattern: "/api/v1/registry/agents/:id/models/approve",
    summary: "Approve agent models",
    staff: "executive",
    mcpExposure: "internal",
    privilege: "registry.model.set",
    requestBodySchema: SubagentModelsBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "approve_registry_agent_models",
    method: "PUT",
    pattern: "/api/v1/registry/agents/:id/models/approve",
    summary: "Approve agent models",
    staff: "executive",
    mcpExposure: "tool-confirm",
    toolset: "models",
    mcpToolName: "approve_registry_agent_models",
    privilege: "registry.model.set",
    requestBodySchema: SubagentModelsBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_system_budget_policy",
    method: "GET",
    pattern: "/api/v1/policies/budget",
    summary: "Read system budget policy",
    staff: "accountant",
    mcpExposure: "tool",
    toolset: "spend",
    mcpToolName: "get_system_budget_policy",
    privilege: "policy.budget.read",
    responseSchema: AgentPolicyResponseSchema,
  },
  {
    operationId: "set_system_budget_policy",
    method: "PUT",
    pattern: "/api/v1/policies/budget",
    summary: "Set system budget policy",
    staff: "accountant",
    mcpExposure: "tool-confirm",
    toolset: "spend",
    mcpToolName: "set_system_budget_policy",
    privilege: "policy.budget.set",
    requestBodySchema: GlobalPolicyBodySchema,
    responseSchema: AgentPolicyResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "egress_get_run_policy",
    method: "GET",
    pattern: "/api/v1/gatekeeper-egress/runs/:id",
    summary: "Egress read active run policy",
    staff: "gatekeeper",
    mcpExposure: "internal",
    privilege: "egress.run.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "egress_record_failover",
    method: "POST",
    pattern: "/api/v1/gatekeeper-egress/runs/:id/failover",
    summary: "Record model failover event",
    staff: "gatekeeper",
    mcpExposure: "internal",
    privilege: "egress.models.failover",
    requestBodySchema: EgressFailoverBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "egress_request_approval",
    method: "POST",
    pattern: "/api/v1/gatekeeper-egress/approvals",
    summary: "Egress request tool approval",
    staff: "gatekeeper",
    mcpExposure: "internal",
    privilege: "egress.approvals.request",
    requestBodySchema: EgressApprovalBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 201],
  },
  {
    operationId: "egress_create_hold",
    method: "POST",
    pattern: "/api/v1/gatekeeper-egress/holds",
    summary: "Egress create tool hold",
    staff: "gatekeeper",
    mcpExposure: "internal",
    privilege: "egress.holds.create",
    requestBodySchema: EgressHoldBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 201],
  },
  {
    operationId: "egress_consume_approval",
    method: "POST",
    pattern: "/api/v1/gatekeeper-egress/approvals/:id/consume",
    summary: "Egress consume granted approval",
    staff: "gatekeeper",
    mcpExposure: "internal",
    privilege: "egress.approvals.consume",
    noRequestBody: true,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 409],
  },
  {
    operationId: "egress_report_progress",
    method: "POST",
    pattern: "/api/v1/gatekeeper-egress/progress",
    summary: "Egress report turn progress",
    staff: "gatekeeper",
    mcpExposure: "internal",
    privilege: "egress.progress.report",
    requestBodySchema: GenericObjectBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "egress_query_routes",
    method: "GET",
    pattern: "/api/v1/gatekeeper-egress/routes",
    summary: "Egress query route declarations",
    staff: "gatekeeper",
    mcpExposure: "internal",
    privilege: "egress.routes.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "egress_get_connection_token",
    method: "POST",
    pattern: "/api/v1/gatekeeper-egress/connections/token",
    summary: "Egress fetch connection OAuth token",
    staff: "gatekeeper",
    mcpExposure: "internal",
    privilege: "egress.connections.token",
    requestBodySchema: ConnectionTokenBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "egress_get_github_app_token",
    method: "POST",
    pattern: "/api/v1/gatekeeper-egress/github-app/token",
    summary: "Egress fetch GitHub App token",
    staff: "gatekeeper",
    mcpExposure: "internal",
    privilege: "egress.connections.token",
    requestBodySchema: MintGitHubTokenBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "egress_get_addon_assertion",
    method: "POST",
    pattern: "/api/v1/gatekeeper-egress/addons/assertion",
    summary: "Egress fetch a signed assertion for one add-on call",
    description: "Signs who is calling an add-on, for 60 seconds (AS6)",
    staff: "gatekeeper",
    mcpExposure: "internal",
    privilege: "egress.addons.assertion",
    requestBodySchema: AddonAssertionBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "egress_get_subscription_token",
    method: "POST",
    pattern: "/api/v1/gatekeeper-egress/subscriptions/token",
    summary: "Egress fetch subscription connection access token",
    description: "Egress fetch a subscription connection access token (M5(6))",
    staff: "gatekeeper",
    mcpExposure: "internal",
    privilege: "egress.connections.token",
    requestBodySchema: SubscriptionTokenBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "egress_get_subscription_windows",
    method: "GET",
    pattern: "/api/v1/gatekeeper-egress/subscription-windows",
    summary: "Egress read open subscription plan-limit windows",
    description: "Egress read open subscription plan-limit windows (M5(7))",
    staff: "gatekeeper",
    mcpExposure: "internal",
    privilege: "egress.subscription-windows.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "egress_update_subscription_window",
    method: "PUT",
    pattern: "/api/v1/gatekeeper-egress/subscription-windows/:connection",
    summary: "Egress open or close subscription plan-limit window",
    description: "Egress open or close a subscription plan-limit window, or claim the probe slot (M5(7))",
    staff: "gatekeeper",
    mcpExposure: "internal",
    privilege: "egress.subscription-windows.write",
    requestBodySchema: GenericObjectBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "egress_checkout_platform_secret",
    method: "POST",
    pattern: "/api/v1/gatekeeper-egress/keymaster/checkout",
    summary: "Egress checkout platform secret",
    staff: "keymaster",
    mcpExposure: "internal",
    privilege: "egress.keymaster.checkout",
    requestBodySchema: SecretCheckoutBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_outstanding_credentials",
    method: "GET",
    pattern: "/api/v1/keymaster/outstanding",
    summary: "Read outstanding checked-out secrets",
    staff: "keymaster",
    mcpExposure: "tool",
    toolset: "credentials",
    mcpToolName: "get_outstanding_credentials",
    privilege: "credentials.outstanding.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "list_platform_credentials",
    method: "GET",
    pattern: "/api/v1/keymaster/platform/credentials",
    summary: "Read platform credentials list",
    staff: "keymaster",
    mcpExposure: "tool",
    toolset: "credentials",
    mcpToolName: "list_platform_credentials",
    privilege: "credentials.platform.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "set_platform_credential",
    method: "POST",
    pattern: "/api/v1/keymaster/platform/credentials/:name",
    summary: "Set platform credential",
    staff: "keymaster",
    mcpExposure: "handoff",
    toolset: "credentials",
    mcpToolName: "set_platform_credential",
    privilege: "credentials.platform.set",
    requestBodySchema: CredentialValueBodySchema,
    responseSchema: CredentialSetResponseSchema,
    statusCodes: [200, 201],
  },
  {
    operationId: "update_platform_credential_alias",
    method: "PUT",
    pattern: "/api/v1/keymaster/platform/credentials/:name",
    summary: "Update platform credential alias",
    description: "Update platform credential",
    staff: "keymaster",
    mcpExposure: "internal",
    privilege: "credentials.platform.set",
    requestBodySchema: CredentialValueBodySchema,
    responseSchema: CredentialSetResponseSchema,
    statusCodes: [200, 201],
  },
  {
    operationId: "list_agent_credentials",
    method: "GET",
    pattern: "/api/v1/keymaster/agents/:id/credentials",
    summary: "Read agent credentials",
    staff: "keymaster",
    mcpExposure: "tool",
    toolset: "credentials",
    mcpToolName: "list_agent_credentials",
    privilege: "credentials.agent.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "set_agent_credential",
    method: "POST",
    pattern: "/api/v1/keymaster/agents/:id/credentials/:name",
    summary: "Set agent credential",
    staff: "keymaster",
    mcpExposure: "handoff",
    toolset: "credentials",
    mcpToolName: "set_agent_credential",
    privilege: "credentials.agent.set",
    requestBodySchema: CredentialValueBodySchema,
    responseSchema: CredentialSetResponseSchema,
    statusCodes: [200, 201],
  },
  {
    operationId: "update_agent_credential_alias",
    method: "PUT",
    pattern: "/api/v1/keymaster/agents/:id/credentials/:name",
    summary: "Update agent credential alias",
    description: "Update agent credential",
    staff: "keymaster",
    mcpExposure: "internal",
    privilege: "credentials.agent.set",
    requestBodySchema: CredentialValueBodySchema,
    responseSchema: CredentialSetResponseSchema,
    statusCodes: [200, 201],
  },
  {
    operationId: "get_provider_client_credential",
    method: "GET",
    pattern: "/api/v1/keymaster/providers/:provider/client",
    summary: "Read provider client credential",
    staff: "keymaster",
    mcpExposure: "tool",
    toolset: "credentials",
    mcpToolName: "get_provider_client_credential",
    privilege: "credentials.provider.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "set_provider_client_credential",
    method: "POST",
    pattern: "/api/v1/keymaster/providers/:provider/client",
    summary: "Set provider client credential",
    staff: "keymaster",
    mcpExposure: "handoff",
    toolset: "credentials",
    mcpToolName: "set_provider_client_credential",
    privilege: "credentials.provider.set",
    requestBodySchema: OAuthClientCredentialsBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 201],
  },
  {
    operationId: "get_agent_app_setup",
    method: "GET",
    pattern: "/api/v1/keymaster/agents/:id/app-setup",
    summary: "Read agent app-setup status",
    staff: "keymaster",
    mcpExposure: "tool",
    toolset: "credentials",
    mcpToolName: "get_agent_app_setup",
    privilege: "credentials.agent.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "execute_agent_app_setup_step",
    method: "POST",
    pattern: "/api/v1/keymaster/agents/:id/app-setup/:provider/:step",
    summary: "Execute app-setup step",
    staff: "keymaster",
    mcpExposure: "handoff",
    toolset: "credentials",
    mcpToolName: "execute_agent_app_setup_step",
    privilege: "credentials.agent.set",
    requestBodySchema: AppSetupStepBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_discord_app_credential",
    method: "GET",
    pattern: "/api/v1/keymaster/agents/:id/discord-app",
    summary: "Read Discord app credential",
    staff: "keymaster",
    mcpExposure: "tool",
    toolset: "credentials",
    mcpToolName: "get_discord_app_credential",
    privilege: "credentials.agent.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "set_discord_app_token",
    method: "POST",
    pattern: "/api/v1/keymaster/agents/:id/discord-app/token",
    summary: "Set Discord bot token",
    staff: "keymaster",
    mcpExposure: "handoff",
    toolset: "credentials",
    mcpToolName: "set_discord_app_token",
    privilege: "credentials.agent.set",
    requestBodySchema: DiscordTokenBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 201],
  },
  {
    operationId: "start_github_app_flow",
    method: "POST",
    pattern: "/api/v1/keymaster/agents/:id/github-app/start",
    summary: "Start GitHub App creation flow",
    staff: "keymaster",
    mcpExposure: "handoff",
    toolset: "credentials",
    mcpToolName: "start_github_app_flow",
    privilege: "credentials.agent.set",
    requestBodySchema: GitHubAppStartBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "convert_github_app_manifest",
    method: "POST",
    pattern: "/api/v1/keymaster/github-app/conversions",
    summary: "Finish a GitHub App manifest setup started by a portal",
    description: "Body { code, state }: the one-time GitHub code and the state POST .../github-app/start returned. Same checks and Keymaster writes as the callback; answers { appId, slug, installUrl } only.",
    staff: "keymaster",
    mcpExposure: "console-or-cli-only",
    privilege: "credentials.agent.set",
    requestBodySchema: GitHubAppConversionBodySchema,
    responseSchema: GitHubAppConversionResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "link_github_app",
    method: "POST",
    pattern: "/api/v1/keymaster/agents/:id/github-app/link",
    summary: "Link an agent to a GitHub App that already exists",
    description: "Body { appId, privateKey, slug?, owner?, ownerType?, orgs?, replace? }. GitHub confirms the key (GET /app) before anything is stored; the app is stored as the manifest conversion stores it, with no webhook secret. Answers { appId, slug, installUrl } only; the key is never returned. Not an MCP tool: a private key is never an MCP argument (K5.7).",
    staff: "keymaster",
    mcpExposure: "console-or-cli-only",
    privilege: "credentials.agent.set",
    requestBodySchema: GitHubAppLinkBodySchema,
    responseSchema: GitHubAppConversionResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "github_app_oauth_callback",
    method: "GET",
    pattern: "/api/v1/keymaster/github-app/callback",
    summary: "GitHub App manifest callback",
    description: "GitHub App manifest callback (OAuth state)",
    staff: "keymaster",
    mcpExposure: "internal",
    exception: "oauth-github-app-callback",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "list_github_app_installations",
    method: "GET",
    pattern: "/api/v1/keymaster/agents/:id/github-app/installations",
    summary: "Read which repos the agent's GitHub App is installed on, per chosen owner (names only, never a key)",
    staff: "keymaster",
    mcpExposure: "tool",
    toolset: "credentials",
    mcpToolName: "list_github_app_installations",
    privilege: "credentials.agent.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "save_github_app_installations",
    method: "POST",
    pattern: "/api/v1/keymaster/agents/:id/github-app/installations",
    summary: "Save GitHub App installations",
    staff: "keymaster",
    mcpExposure: "tool-confirm",
    toolset: "credentials",
    mcpToolName: "save_github_app_installations",
    privilege: "credentials.agent.set",
    requestBodySchema: GitHubAppInstallationsBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "connections_oauth_callback",
    method: "GET",
    pattern: "/api/v1/connections/:provider/callback",
    summary: "OAuth connection callback",
    description: "OAuth connection callback (OAuth state)",
    staff: "keymaster",
    mcpExposure: "internal",
    exception: "oauth-connections-callback",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_agent_transfer",
    method: "GET",
    pattern: "/api/v1/agents/:id/transfer",
    summary: "Read pending agent ownership transfer",
    description: "Read pending agent ownership transfer (S3b)",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "access",
    mcpToolName: "get_agent_transfer",
    exception: "agent-transfer-read",
    responseSchema: TransferResponseSchema,
  },
  {
    operationId: "start_agent_transfer",
    method: "POST",
    pattern: "/api/v1/agents/:id/transfer",
    summary: "Start agent ownership transfer",
    description: "Start agent ownership transfer (S3b)",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "access",
    mcpToolName: "start_agent_transfer",
    exception: "agent-transfer-start",
    requestBodySchema: TransferStartBodySchema,
    responseSchema: TransferResponseSchema,
    statusCodes: [200, 201],
  },
  {
    operationId: "accept_agent_transfer",
    method: "POST",
    pattern: "/api/v1/agents/:id/transfer/accept",
    summary: "Accept agent ownership transfer",
    description: "Accept agent ownership transfer (S3b)",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "access",
    mcpToolName: "accept_agent_transfer",
    exception: "agent-transfer-accept",
    noRequestBody: true,
    responseSchema: TransferResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "decline_agent_transfer",
    method: "POST",
    pattern: "/api/v1/agents/:id/transfer/decline",
    summary: "Decline agent ownership transfer",
    description: "Decline agent ownership transfer (S3b)",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "access",
    mcpToolName: "decline_agent_transfer",
    exception: "agent-transfer-decline",
    noRequestBody: true,
    responseSchema: TransferResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "cancel_agent_transfer",
    method: "POST",
    pattern: "/api/v1/agents/:id/transfer/cancel",
    summary: "Cancel agent ownership transfer",
    description: "Cancel agent ownership transfer (S3b)",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "access",
    mcpToolName: "cancel_agent_transfer",
    exception: "agent-transfer-cancel",
    noRequestBody: true,
    responseSchema: TransferResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_skill_transfer",
    method: "GET",
    pattern: "/api/v1/skills/:id/transfer",
    summary: "Read pending skill ownership transfer",
    description: "Read pending skill ownership transfer (S3b)",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "skills",
    mcpToolName: "get_skill_transfer",
    exception: "skill-transfer-read",
    responseSchema: TransferResponseSchema,
  },
  {
    operationId: "decline_skill_transfer",
    method: "POST",
    pattern: "/api/v1/skills/:id/transfer/decline",
    summary: "Decline skill ownership transfer",
    description: "Decline skill ownership transfer (S3b)",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "skills",
    mcpToolName: "decline_skill_transfer",
    exception: "skill-transfer-decline",
    noRequestBody: true,
    responseSchema: TransferResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "start_connection_oauth",
    method: "GET",
    pattern: "/api/v1/connections/:id/:provider/start",
    summary: "Start OAuth user connection",
    staff: "keymaster",
    mcpExposure: "handoff",
    toolset: "credentials",
    mcpToolName: "start_connection_oauth",
    privilege: "connections.start",
    querySchema: ConnectionsStartQuerySchema,
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "import_connection_credentials",
    method: "POST",
    pattern: "/api/v1/connections/:id/:provider/import",
    summary: "Import connection credentials",
    staff: "keymaster",
    mcpExposure: "handoff",
    toolset: "credentials",
    mcpToolName: "import_connection_credentials",
    privilege: "connections.import",
    requestBodySchema: ConnectionImportBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [201],
  },
  {
    operationId: "list_agent_connections",
    method: "GET",
    pattern: "/api/v1/connections/:id",
    summary: "List agent active connections",
    staff: "keymaster",
    mcpExposure: "tool",
    toolset: "credentials",
    mcpToolName: "list_agent_connections",
    privilege: "connections.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "list_subscriptions",
    method: "GET",
    pattern: "/api/v1/subscriptions",
    summary: "List subscription connections",
    description: "List subscription connections (all for subscriptions.read, own personal for subscriptions.own), templates and instructions",
    staff: "keymaster",
    mcpExposure: "tool",
    toolset: "credentials",
    mcpToolName: "list_subscriptions",
    privilege: ["subscriptions.own","subscriptions.read"],
    querySchema: SubscriptionsQuerySchema,
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_subscription_spend",
    method: "GET",
    pattern: "/api/v1/subscriptions/spend",
    summary: "Read subscription token usage",
    description: "Read subscription token usage per connection and per agent (M5(8))",
    staff: "keymaster",
    mcpExposure: "tool",
    toolset: "spend",
    mcpToolName: "get_subscription_spend",
    privilege: ["subscriptions.own","subscriptions.read"],
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "connect_subscription",
    method: "POST",
    pattern: "/api/v1/subscriptions",
    summary: "Start a subscription sign-in with subscriber attestation",
    description: "Start a subscription sign-in (device code) with the subscriber attestation",
    staff: "keymaster",
    mcpExposure: "handoff",
    toolset: "credentials",
    mcpToolName: "connect_subscription",
    privilege: ["subscriptions.own","subscriptions.manage"],
    requestBodySchema: SubscriptionConnectBodySchema,
    responseSchema: SubscriptionConnectResponseSchema,
    statusCodes: [201],
  },
  {
    operationId: "connect_subscription_alias",
    method: "POST",
    pattern: "/api/v1/subscriptions/connect",
    summary: "Start subscription sign-in alias",
    description: "Start a subscription sign-in (device code) with the subscriber attestation",
    staff: "keymaster",
    mcpExposure: "internal",
    privilege: ["subscriptions.own","subscriptions.manage"],
    requestBodySchema: SubscriptionConnectBodySchema,
    responseSchema: SubscriptionConnectResponseSchema,
    statusCodes: [201],
  },
  {
    operationId: "poll_subscription_sign_in",
    method: "GET",
    pattern: "/api/v1/subscriptions/sign-ins/:id",
    summary: "Poll a subscription sign-in",
    description: "Poll a subscription sign-in; connects when the subscriber has signed in",
    staff: "keymaster",
    mcpExposure: "tool",
    toolset: "credentials",
    mcpToolName: "poll_subscription_sign_in",
    privilege: ["subscriptions.own","subscriptions.manage"],
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "reconnect_subscription",
    method: "POST",
    pattern: "/api/v1/subscriptions/:id/reconnect",
    summary: "Start a sign-in that reconnects subscription",
    description: "Start a sign-in that reconnects a subscription connection",
    staff: "keymaster",
    mcpExposure: "handoff",
    toolset: "credentials",
    mcpToolName: "reconnect_subscription",
    privilege: ["subscriptions.own","subscriptions.manage"],
    requestBodySchema: SubscriptionReconnectBodySchema,
    responseSchema: SubscriptionConnectResponseSchema,
    statusCodes: [201],
  },
  {
    operationId: "discover_subscription_models",
    method: "POST",
    pattern: "/api/v1/subscriptions/:id/discover",
    summary: "Trigger subscription model discovery",
    description: "Trigger subscription model discovery via gatekeeper-egress (M5(4a))",
    staff: "keymaster",
    mcpExposure: "tool",
    toolset: "credentials",
    mcpToolName: "discover_subscription_models",
    privilege: ["subscriptions.own","subscriptions.manage"],
    noRequestBody: true,
    responseSchema: SubscriptionDiscoverResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "admit_subscription_model",
    method: "POST",
    pattern: "/api/v1/subscriptions/:id/models",
    summary: "Admit a subscription model catalog entry",
    description: "Admit a subscription model catalog entry on a connection (M5(1))",
    staff: "executive",
    mcpExposure: "tool-confirm",
    toolset: "models",
    mcpToolName: "admit_subscription_model",
    privilege: ["subscriptions.own","models.manage"],
    requestBodySchema: SubscriptionModelAdmitBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [201],
  },
  {
    operationId: "retire_subscription_model",
    method: "DELETE",
    pattern: "/api/v1/subscriptions/:id/models/:model",
    summary: "Retire a subscription model catalog entry",
    description: "Retire a subscription model catalog entry on a connection (M5(1))",
    staff: "executive",
    mcpExposure: "tool-confirm",
    toolset: "models",
    mcpToolName: "retire_subscription_model",
    privilege: ["subscriptions.own","models.manage"],
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "update_subscription_connection",
    method: "PATCH",
    pattern: "/api/v1/subscriptions/:id",
    summary: "Rename or set per-agent daily token cap",
    description: "Rename or set per-agent daily token cap on a subscription connection (M5(4), M5(7))",
    staff: "keymaster",
    mcpExposure: "tool-confirm",
    toolset: "credentials",
    mcpToolName: "update_subscription_connection",
    privilege: ["subscriptions.own","subscriptions.manage"],
    requestBodySchema: SubscriptionUpdateBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "rename_subscription_connection_alias",
    method: "POST",
    pattern: "/api/v1/subscriptions/:id/rename",
    summary: "Rename a subscription connection alias",
    description: "Rename a subscription connection",
    staff: "keymaster",
    mcpExposure: "internal",
    privilege: ["subscriptions.own","subscriptions.manage"],
    requestBodySchema: SubscriptionUpdateBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "disconnect_subscription",
    method: "DELETE",
    pattern: "/api/v1/subscriptions/:id",
    summary: "Disconnect a subscription connection",
    staff: "keymaster",
    mcpExposure: "tool-confirm",
    toolset: "credentials",
    mcpToolName: "disconnect_subscription",
    privilege: ["subscriptions.own","subscriptions.manage"],
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "export_factory_config",
    method: "GET",
    pattern: "/api/v1/config/export",
    summary: "Export full factory configuration",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "export_factory_config",
    privilege: ["config.export","config.export.agent"],
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "import_factory_config",
    method: "POST",
    pattern: "/api/v1/config/import",
    summary: "Restore agent settings from a factory export (dry run by default)",
    description: "Re-applies the agent settings (soul, roles, memory, timezone, facts) of an export from export_factory_config. dryRun (default true) only reports per agent unchanged, would-update (with changed parts) or missing-agent and writes nothing; dryRun=false writes a new configuration version per would-update agent and skips missing agents (it never creates agents). Skills, policy and owners are not restored. A document with a secret-shaped value is refused (CL6). Admin only. Ledgered CONFIG_IMPORTED.",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "agents",
    mcpToolName: "import_factory_config",
    privilege: ["config.import","policy.set"],
    querySchema: jsonSchema.object({
      dryRun: jsonSchema.string({ description: "true (default) reports only; false applies", enum: ["true", "false"] }),
    }),
    requestBodySchema: jsonSchema.object({
      exportedAt: jsonSchema.string({ description: "The export's timestamp" }),
      store: jsonSchema.string({ description: "The export's store description" }),
      agents: jsonSchema.array(jsonSchema.object({}, { additionalProperties: true }), { description: "Per-agent histories, as export_factory_config returned them" }),
    }, { required: ["exportedAt", "store", "agents"], additionalProperties: true }),
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 400, 403],
  },
  {
    operationId: "list_identity_links",
    method: "GET",
    pattern: "/api/v1/identity-links",
    summary: "List channel identity links",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "access",
    mcpToolName: "list_identity_links",
    privilege: "identity.links.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "set_identity_link",
    method: "PUT",
    pattern: "/api/v1/identity-links/:provider/:id",
    summary: "Create or update identity link",
    description: "Link a channel account to a legacy actor, or to a factory person by friendly name (principalName). Admin only. Ledgered.",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "access",
    mcpToolName: "set_identity_link",
    privilege: "identity.links.set",
    requestBodySchema: IdentityLinkBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "delete_identity_link",
    method: "DELETE",
    pattern: "/api/v1/identity-links/:provider/:id",
    summary: "Delete identity link",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "access",
    mcpToolName: "delete_identity_link",
    privilege: "identity.links.set",
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "list_channels",
    method: "GET",
    pattern: "/api/v1/channels",
    summary: "List the channels set up for agents",
    description: "The Slack and Discord channels an admin has set up. None by default. Never shows a secret.",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "access",
    mcpToolName: "list_channels",
    privilege: "identity.links.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "add_channel",
    method: "POST",
    pattern: "/api/v1/channels",
    summary: "Add a channel",
    description: "Set up a Slack or Discord channel. credentialRef names a stored credential; the secret is never sent, returned or logged. Admin only. Ledgered.",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "access",
    mcpToolName: "add_channel",
    privilege: "identity.links.set",
    requestBodySchema: jsonSchema.object({
      kind: jsonSchema.string({ description: "slack or discord", enum: ["slack", "discord"] }),
      displayName: jsonSchema.string({ description: "A name people recognise" }),
      credentialRef: jsonSchema.string({ description: "The name of the stored credential holding the bot token" }),
    }, { required: ["kind", "displayName", "credentialRef"] }),
    responseSchema: SuccessResponseSchema,
    statusCodes: [201, 400, 409],
  },
  {
    operationId: "remove_channel",
    method: "DELETE",
    pattern: "/api/v1/channels/:id",
    summary: "Remove a channel",
    description: "Remove a channel. Ids linked through it stay recorded and show as channel removed. Admin only. Ledgered.",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "access",
    mcpToolName: "remove_channel",
    privilege: "identity.links.set",
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 404],
  },
  {
    operationId: "test_channel",
    method: "POST",
    pattern: "/api/v1/channels/:id/test",
    summary: "Test a channel",
    description: "A harmless connectivity check with the channel's stored credential. Posts nothing. Admin only. Ledgered.",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "access",
    mcpToolName: "test_channel",
    privilege: "identity.links.set",
    noRequestBody: true,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 404],
  },
  {
    operationId: "get_my_tour",
    method: "GET",
    pattern: "/api/v1/me/tour",
    summary: "Which first-sign-in tours I have seen",
    description: "The signed-in person's own welcome and setup tour flags, kept on the factory so they hold across browsers (X1204).",
    staff: "bouncer",
    mcpExposure: "internal",
    privilege: "identity.self",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_my_sign_in_context",
    method: "GET",
    pattern: "/api/v1/me/sign-in-context",
    summary: "My first-sign-in greeting context",
    description: "Read-only, the caller's own: whether this is a first sign-in, the role name, the scope and next steps, or that there is no role and who to ask. No group names, hostnames or account ids (E7-S11).",
    staff: "bouncer",
    mcpExposure: "internal",
    privilege: "identity.self",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "set_my_tour",
    method: "PUT",
    pattern: "/api/v1/me/tour",
    summary: "Mark a first-sign-in tour seen, or reopen it",
    description: "Sets the caller's own welcome and setup flags. true is seen or dismissed; false reopens it (X1204).",
    staff: "bouncer",
    mcpExposure: "internal",
    privilege: "identity.self",
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 400],
  },
  {
    operationId: "list_my_identities",
    method: "GET",
    pattern: "/api/v1/me/identities",
    summary: "List my channel identity links",
    description: "The signed-in person's own channel identity links, and no one else's (E6-S2).",
    staff: "bouncer",
    mcpExposure: "internal",
    privilege: "identity.self",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "add_my_identity",
    method: "POST",
    pattern: "/api/v1/me/identities",
    summary: "Link a channel identity to myself",
    description: "Goes through the channel proof registry. A channel with no proof flow is refused with 403 channel_proof_unavailable and the refusal is ledgered (E6-S2).",
    staff: "bouncer",
    mcpExposure: "internal",
    privilege: "identity.self",
    requestBodySchema: MyIdentityAddBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 400, 403],
  },
  {
    operationId: "unlink_my_identity",
    method: "DELETE",
    pattern: "/api/v1/me/identities/:provider/:id",
    summary: "Unlink one of my channel identities",
    description: "Removes the caller's own link. A link that is not the caller's answers 404, the same as one that does not exist, and the attempt is ledgered (E6-S2).",
    staff: "bouncer",
    mcpExposure: "internal",
    privilege: "identity.self",
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 404],
  },
  {
    operationId: "list_schedules",
    method: "GET",
    pattern: "/api/v1/schedules",
    summary: "List scheduled tasks",
    staff: "timekeeper",
    mcpExposure: "tool",
    toolset: "schedules",
    mcpToolName: "list_schedules",
    inCoreToolset: true,
    privilege: "schedules.read",
    querySchema: SchedulesQuerySchema,
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "create_schedule",
    method: "POST",
    pattern: "/api/v1/schedules",
    summary: "Create scheduled task",
    staff: "timekeeper",
    mcpExposure: "tool-confirm",
    toolset: "schedules",
    mcpToolName: "create_schedule",
    privilege: "schedules.write",
    requestBodySchema: ScheduleCreateBodySchema,
    responseSchema: ScheduleRecordResponseSchema,
    statusCodes: [200, 201],
  },
  {
    operationId: "post_update_schedule_alias",
    method: "POST",
    pattern: "/api/v1/schedules/:id",
    summary: "Update scheduled task alias",
    description: "Update scheduled task",
    staff: "timekeeper",
    mcpExposure: "internal",
    privilege: "schedules.write",
    requestBodySchema: ScheduleUpdateBodySchema,
    responseSchema: ScheduleRecordResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "update_schedule",
    method: "PATCH",
    pattern: "/api/v1/schedules/:id",
    summary: "Update scheduled task",
    staff: "timekeeper",
    mcpExposure: "tool-confirm",
    toolset: "schedules",
    mcpToolName: "update_schedule",
    privilege: "schedules.write",
    requestBodySchema: ScheduleUpdateBodySchema,
    responseSchema: ScheduleRecordResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "replace_schedule_alias",
    method: "PUT",
    pattern: "/api/v1/schedules/:id",
    summary: "Replace scheduled task alias",
    description: "Replace scheduled task",
    staff: "timekeeper",
    mcpExposure: "internal",
    privilege: "schedules.write",
    requestBodySchema: ScheduleUpdateBodySchema,
    responseSchema: ScheduleRecordResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "delete_schedule",
    method: "DELETE",
    pattern: "/api/v1/schedules/:id",
    summary: "Delete scheduled task",
    staff: "timekeeper",
    mcpExposure: "tool-confirm",
    toolset: "schedules",
    mcpToolName: "delete_schedule",
    privilege: "schedules.write",
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "run_schedule_now",
    method: "POST",
    pattern: "/api/v1/schedules/:id/run",
    summary: "Run a scheduled task immediately",
    description: "Fires the schedule once through the timer path and returns 202 with the run id. Does not change the schedule's next timer fire. 409 when the fleet is paused, the target agent is paused, or its budget is exhausted.",
    staff: "timekeeper",
    mcpExposure: "tool-confirm",
    toolset: "schedules",
    mcpToolName: "run_schedule_now",
    privilege: "schedules.write",
    noRequestBody: true,
    responseSchema: ScheduleRunNowResponseSchema,
    statusCodes: [202, 409],
  },
  {
    operationId: "list_skills",
    method: "GET",
    pattern: "/api/v1/skills",
    summary: "List catalog skills",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "skills",
    mcpToolName: "list_skills",
    privilege: "skills.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_default_skills",
    method: "GET",
    pattern: "/api/v1/skills/defaults",
    summary: "Get default skills",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "skills",
    mcpToolName: "get_default_skills",
    privilege: "skills.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "set_default_skills",
    method: "PUT",
    pattern: "/api/v1/skills/defaults",
    summary: "Set default skills",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "skills",
    mcpToolName: "set_default_skills",
    privilege: "skills.defaults.set",
    requestBodySchema: SkillDefaultsBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_skill",
    method: "GET",
    pattern: "/api/v1/skills/:id",
    summary: "Get skill details",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "skills",
    mcpToolName: "get_skill",
    privilege: "skills.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_skill_version",
    method: "GET",
    pattern: "/api/v1/skills/:id/versions/:version",
    summary: "Get skill version metadata",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "skills",
    mcpToolName: "get_skill_version",
    privilege: "skills.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "register_skill",
    method: "POST",
    pattern: "/api/v1/registry/skills",
    summary: "Register skill or add version",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "skills",
    mcpToolName: "register_skill",
    privilege: ["skills.register","skills.version.add"],
    requestBodySchema: SkillRegisterBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [201],
  },
  {
    operationId: "run_skill_checks",
    method: "POST",
    pattern: "/api/v1/registry/skills/:id/versions/:version/checks",
    summary: "Run skill offline validation checks",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "skills",
    mcpToolName: "run_skill_checks",
    privilege: "skills.checks.run",
    noRequestBody: true,
    responseSchema: SuccessResponseSchema,
    statusCodes: [202],
  },
  {
    operationId: "approve_skill_version",
    method: "POST",
    pattern: "/api/v1/registry/skills/:id/versions/:version/approve",
    summary: "Approve skill version",
    staff: "registrar",
    mcpExposure: "human-decision",
    toolset: "skills",
    mcpToolName: "approve_skill_version",
    privilege: ["skills.decide","skills.decide.private","content.admit"],
    requestBodySchema: DecisionReasonBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "reject_skill_version",
    method: "POST",
    pattern: "/api/v1/registry/skills/:id/versions/:version/reject",
    summary: "Reject skill version",
    staff: "registrar",
    mcpExposure: "human-decision",
    toolset: "skills",
    mcpToolName: "reject_skill_version",
    privilege: ["skills.decide","skills.decide.private","content.admit"],
    requestBodySchema: DecisionReasonBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "retire_skill_version",
    method: "POST",
    pattern: "/api/v1/registry/skills/:id/retire",
    summary: "Retire skill version",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "skills",
    mcpToolName: "retire_skill_version",
    privilege: ["skills.retire","skills.retire.force"],
    requestBodySchema: DecisionReasonBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "list_skill_adopters",
    method: "GET",
    pattern: "/api/v1/skills/:id/adopters",
    summary: "List agents adopting skill",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "skills",
    mcpToolName: "list_skill_adopters",
    privilege: "skills.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_skill_training",
    method: "GET",
    pattern: "/api/v1/skills/:id/training",
    summary: "Read skill training state",
    staff: "accountant",
    mcpExposure: "tool",
    toolset: "skills",
    mcpToolName: "get_skill_training",
    privilege: "skills.training.run",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "fund_skill_training_account",
    method: "PUT",
    pattern: "/api/v1/skills/:id/training-account",
    summary: "Fund skill training account",
    staff: "accountant",
    mcpExposure: "tool-confirm",
    toolset: "skills",
    mcpToolName: "fund_skill_training_account",
    privilege: "skills.training.fund",
    requestBodySchema: TrainingCapBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "set_skill_training_baseline",
    method: "PUT",
    pattern: "/api/v1/skills/:id/training-baseline",
    summary: "Set skill training baseline",
    staff: "accountant",
    mcpExposure: "tool-confirm",
    toolset: "skills",
    mcpToolName: "set_skill_training_baseline",
    privilege: "skills.training.run",
    requestBodySchema: TrainingBaselineBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "start_skill_training_run",
    method: "POST",
    pattern: "/api/v1/skills/:id/training-runs",
    summary: "Execute skill training run",
    staff: "accountant",
    mcpExposure: "tool-confirm",
    toolset: "skills",
    mcpToolName: "start_skill_training_run",
    privilege: "skills.training.run",
    requestBodySchema: TrainingRunBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_skill_training_recommendation",
    method: "POST",
    pattern: "/api/v1/skills/:id/training-recommendation",
    summary: "Generate skill training recommendation",
    staff: "accountant",
    mcpExposure: "tool",
    toolset: "skills",
    mcpToolName: "get_skill_training_recommendation",
    privilege: "skills.training.run",
    noRequestBody: true,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_skill_model",
    method: "GET",
    pattern: "/api/v1/skills/:id/model",
    summary: "Read skill model binding",
    description: "Read skill model binding (S24)",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "skills",
    mcpToolName: "get_skill_model",
    privilege: "skills.package.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "set_skill_model",
    method: "PUT",
    pattern: "/api/v1/skills/:id/model",
    summary: "Bind or swap skill model",
    description: "Bind or swap skill model (S24)",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "skills",
    mcpToolName: "set_skill_model",
    privilege: "skills.version.add",
    requestBodySchema: SkillModelBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "start_skill_transfer",
    method: "POST",
    pattern: "/api/v1/skills/:id/transfer",
    summary: "Initiate skill ownership transfer",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "skills",
    mcpToolName: "start_skill_transfer",
    privilege: "skills.transfer",
    requestBodySchema: TransferStartBodySchema,
    responseSchema: TransferResponseSchema,
    statusCodes: [200, 201],
  },
  {
    operationId: "accept_skill_transfer",
    method: "POST",
    pattern: "/api/v1/skills/:id/transfer/accept",
    summary: "Accept skill ownership transfer",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "skills",
    mcpToolName: "accept_skill_transfer",
    privilege: "skills.register",
    noRequestBody: true,
    responseSchema: TransferResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "cancel_skill_transfer",
    method: "POST",
    pattern: "/api/v1/skills/:id/transfer/cancel",
    summary: "Cancel skill ownership transfer",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "skills",
    mcpToolName: "cancel_skill_transfer",
    privilege: "skills.transfer",
    noRequestBody: true,
    responseSchema: TransferResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "admin_transfer_skill",
    method: "POST",
    pattern: "/api/v1/skills/:id/transfer/admin",
    summary: "Admin force-transfer skill",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "skills",
    mcpToolName: "admin_transfer_skill",
    privilege: "skills.decide",
    requestBodySchema: TransferStartBodySchema,
    responseSchema: TransferResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "assign_skill_group",
    method: "PUT",
    pattern: "/api/v1/skills/:id/group",
    summary: "Assign skill to group",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "skills",
    mcpToolName: "assign_skill_group",
    privilege: "skills.assign",
    requestBodySchema: SkillGroupBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "unassign_skill_group",
    method: "DELETE",
    pattern: "/api/v1/skills/:id/group",
    summary: "Unassign skill from group",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "skills",
    mcpToolName: "unassign_skill_group",
    privilege: "skills.assign",
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "list_skill_package_files",
    method: "GET",
    pattern: "/api/v1/skills/:id/versions/:version/package/files",
    summary: "List package archive files",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "skills",
    mcpToolName: "list_skill_package_files",
    privilege: "skills.package.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "download_skill_package_file",
    method: "GET",
    pattern: "/api/v1/skills/:id/versions/:version/package/file",
    summary: "Download package file",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "skills",
    mcpToolName: "download_skill_package_file",
    privilege: "skills.package.read",
    querySchema: PackageFileQuerySchema,
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "request_skill_publish",
    method: "POST",
    pattern: "/api/v1/skills/:id/publish",
    summary: "Request skill publishing",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "skills",
    mcpToolName: "request_skill_publish",
    privilege: "skills.publish.request",
    requestBodySchema: PublishRequestBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "decide_skill_publish",
    method: "POST",
    pattern: "/api/v1/skills/:id/publish/decide",
    summary: "Admin decide skill publishing",
    staff: "registrar",
    mcpExposure: "human-decision",
    toolset: "skills",
    mcpToolName: "decide_skill_publish",
    privilege: "skills.decide",
    requestBodySchema: ApprovalDecideBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "unpublish_skill",
    method: "POST",
    pattern: "/api/v1/skills/:id/unpublish",
    summary: "Unpublish published skill",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "skills",
    mcpToolName: "unpublish_skill",
    privilege: "skills.unpublish",
    requestBodySchema: SkillUnpublishBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "retire_skill",
    method: "POST",
    pattern: "/api/v1/skills/:id/retire",
    summary: "Retire skill",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "skills",
    mcpToolName: "retire_skill",
    privilege: ["skills.retire","skills.retire.force"],
    requestBodySchema: DecisionReasonBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "list_groups",
    method: "GET",
    pattern: "/api/v1/groups",
    summary: "List user groups",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "access",
    mcpToolName: "list_groups",
    privilege: "groups.manage",
    querySchema: GroupsQuerySchema,
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "create_group",
    method: "POST",
    pattern: "/api/v1/groups",
    summary: "Create user group",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "access",
    mcpToolName: "create_group",
    privilege: "groups.manage",
    requestBodySchema: GroupCreateBodySchema,
    responseSchema: GroupRecordResponseSchema,
    statusCodes: [201],
  },
  {
    operationId: "get_group",
    method: "GET",
    pattern: "/api/v1/groups/:id",
    summary: "Get group details",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "access",
    mcpToolName: "get_group",
    privilege: "groups.manage",
    responseSchema: GroupRecordResponseSchema,
  },
  {
    operationId: "update_group",
    method: "PUT",
    pattern: "/api/v1/groups/:id",
    summary: "Update group details",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "access",
    mcpToolName: "update_group",
    privilege: "groups.manage",
    requestBodySchema: GroupUpdateBodySchema,
    responseSchema: GroupRecordResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "delete_group",
    method: "DELETE",
    pattern: "/api/v1/groups/:id",
    summary: "Delete user group",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "access",
    mcpToolName: "delete_group",
    privilege: "groups.manage",
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "add_group_member",
    method: "POST",
    pattern: "/api/v1/groups/:id/members",
    summary: "Add group member",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "access",
    mcpToolName: "add_group_member",
    privilege: "groups.manage",
    requestBodySchema: GroupMemberAddBodySchema,
    responseSchema: GroupRecordResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "post_add_group_member_alias",
    method: "POST",
    pattern: "/api/v1/groups/:id/members/:member",
    summary: "Add group member alias",
    description: "Add group member (note: path :member is ignored in favor of body.member)",
    staff: "bouncer",
    mcpExposure: "internal",
    privilege: "groups.manage",
    requestBodySchema: GroupMemberAddBodySchema,
    responseSchema: GroupRecordResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "remove_group_member",
    method: "DELETE",
    pattern: "/api/v1/groups/:id/members",
    summary: "Remove group member",
    staff: "bouncer",
    mcpExposure: "tool-confirm",
    toolset: "access",
    mcpToolName: "remove_group_member",
    privilege: "groups.manage",
    requestBodySchema: GroupMemberAddBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "delete_remove_group_member_alias",
    method: "DELETE",
    pattern: "/api/v1/groups/:id/members/:member",
    summary: "Remove group member by path alias",
    description: "Remove group member by path",
    staff: "bouncer",
    mcpExposure: "internal",
    privilege: "groups.manage",
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "list_addon_routes",
    method: "GET",
    pattern: "/api/v1/addons/routes",
    summary: "List add-on paths for the front door",
    staff: "property-manager",
    mcpExposure: "internal",
    exception: "addon-routes",
    responseSchema: AddonRoutesResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "list_addons",
    method: "GET",
    pattern: "/api/v1/addons",
    summary: "List add-on services",
    staff: "property-manager",
    mcpExposure: "internal",
    privilege: "addons.read",
    responseSchema: AddonListResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_addon",
    method: "GET",
    pattern: "/api/v1/addons/:name",
    summary: "Read an add-on service",
    staff: "property-manager",
    mcpExposure: "internal",
    privilege: "addons.read",
    responseSchema: AddonRecordResponseSchema,
    statusCodes: [200, 404],
  },
  {
    operationId: "install_addon",
    method: "PUT",
    pattern: "/api/v1/addons/:name",
    summary: "Install or upgrade an add-on service",
    staff: "property-manager",
    mcpExposure: "internal",
    privilege: "addons.manage",
    requestBodySchema: AddonInstallBodySchema,
    responseSchema: AddonRecordResponseSchema,
    statusCodes: [200, 201, 400, 501, 502],
  },
  {
    operationId: "remove_addon",
    method: "DELETE",
    pattern: "/api/v1/addons/:name",
    summary: "Remove an add-on service",
    staff: "property-manager",
    mcpExposure: "internal",
    privilege: "addons.manage",
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 404, 502],
  },
  {
    operationId: "register_subagent",
    method: "POST",
    pattern: "/api/v1/registry/subagents",
    summary: "Register subagent",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "agents",
    mcpToolName: "register_subagent",
    privilege: "registry.register",
    requestBodySchema: SubagentRegisterBodySchema,
    responseSchema: SubagentRecordResponseSchema,
    statusCodes: [200, 201],
  },
  {
    operationId: "list_registry_subagents",
    method: "GET",
    pattern: "/api/v1/registry/subagents",
    summary: "List registered subagents",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "list_registry_subagents",
    privilege: "agents.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "set_subagent_models",
    method: "PUT",
    pattern: "/api/v1/registry/subagents/:id/models",
    summary: "Set subagent model allowlist",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "models",
    mcpToolName: "set_subagent_models",
    privilege: "registry.register",
    requestBodySchema: SubagentModelsBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "get_registry_subagent",
    method: "GET",
    pattern: "/api/v1/registry/subagents/:id",
    summary: "Get subagent details",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "agents",
    mcpToolName: "get_registry_subagent",
    privilege: "agents.read",
    responseSchema: SubagentRecordResponseSchema,
  },
  {
    operationId: "list_systems",
    method: "GET",
    pattern: "/api/v1/systems",
    summary: "List registered external systems",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "systems",
    mcpToolName: "list_systems",
    privilege: "systems.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "list_connectors",
    method: "GET",
    pattern: "/api/v1/connectors",
    summary: "List optional connector packages. Listing does not enable them.",
    staff: "registrar",
    mcpExposure: "console-or-cli-only",
    privilege: "systems.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_connector",
    method: "GET",
    pattern: "/api/v1/connectors/:id",
    summary: "Show one optional connector package",
    staff: "registrar",
    mcpExposure: "console-or-cli-only",
    privilege: "systems.read",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "add_connector",
    method: "POST",
    pattern: "/api/v1/connectors/:id/add",
    summary: "Add a connector package: approve its systems and register its bundled skill when one is present and not already registered. Does not grant agent routes, store credentials, or adopt the skill onto an agent.",
    staff: "registrar",
    mcpExposure: "console-or-cli-only",
    privilege: "systems.decide",
    requestBodySchema: ConnectorAddBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [201],
  },
  {
    operationId: "list_system_templates",
    method: "GET",
    pattern: "/api/v1/system-templates",
    summary: "List the built-in system templates",
    staff: "registrar",
    mcpExposure: "console-or-cli-only",
    privilege: "systems.decide",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "propose_system",
    method: "POST",
    pattern: "/api/v1/systems",
    summary: "Propose new external system",
    staff: "registrar",
    mcpExposure: "tool-confirm",
    toolset: "systems",
    mcpToolName: "propose_system",
    privilege: "systems.propose",
    requestBodySchema: SystemProposalBodySchema,
    responseSchema: SystemRecordResponseSchema,
    statusCodes: [201],
  },
  {
    operationId: "add_system_from_template",
    method: "POST",
    pattern: "/api/v1/systems/from-template",
    summary: "Add a system from a template with its one credential (write-only)",
    staff: "registrar",
    mcpExposure: "console-or-cli-only",
    privilege: "systems.decide",
    requestBodySchema: SystemFromTemplateBodySchema,
    responseSchema: SystemRecordResponseSchema,
    statusCodes: [201],
  },
  {
    operationId: "get_system",
    method: "GET",
    pattern: "/api/v1/systems/:id",
    summary: "Get system details",
    staff: "registrar",
    mcpExposure: "tool",
    toolset: "systems",
    mcpToolName: "get_system",
    privilege: "systems.read",
    responseSchema: SystemRecordResponseSchema,
  },
  {
    operationId: "approve_system",
    method: "POST",
    pattern: "/api/v1/systems/:id/approve",
    summary: "Approve proposed external system",
    staff: "registrar",
    mcpExposure: "human-decision",
    toolset: "systems",
    mcpToolName: "approve_system",
    privilege: "systems.decide",
    requestBodySchema: SystemDecisionBodySchema,
    responseSchema: SystemRecordResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "reject_system",
    method: "POST",
    pattern: "/api/v1/systems/:id/reject",
    summary: "Reject proposed external system",
    staff: "registrar",
    mcpExposure: "human-decision",
    toolset: "systems",
    mcpToolName: "reject_system",
    privilege: "systems.decide",
    requestBodySchema: SystemDecisionBodySchema,
    responseSchema: SystemRecordResponseSchema,
    statusCodes: [200],
  },
  {
    operationId: "ws_events_stream",
    method: "GET",
    pattern: "/api/v1/events",
    summary: "WebSocket event stream upgrade",
    staff: "inspector",
    mcpExposure: "internal",
    privilege: "events.subscribe",
    querySchema: StreamQuerySchema,
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_openapi_spec",
    method: "GET",
    pattern: "/api/v1/openapi.json",
    summary: "Export OpenAPI 3.1.0 specification",
    description: "Returns complete OpenAPI 3.1.0 JSON document covering all canonical control-plane routes (CL11, GAP-249)",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "observe",
    mcpToolName: "get_openapi_spec",
    exception: "schema-openapi",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_mcp_schema_catalog",
    method: "GET",
    pattern: "/api/v1/mcp/schema.json",
    summary: "Export MCP tools schema catalog",
    description: "Returns complete MCP tools catalog and JSON schemas for headless AI client integration (CL11, GAP-249)",
    staff: "bouncer",
    mcpExposure: "tool",
    toolset: "observe",
    mcpToolName: "get_mcp_schema_catalog",
    exception: "schema-mcp",
    responseSchema: SuccessResponseSchema,
  },
  {
    operationId: "get_mcp_human_decision_confirm",
    method: "GET",
    pattern: "/api/v1/mcp/confirm/:id",
    summary: "Render human confirmation card for pending MCP decision",
    staff: "bouncer",
    mcpExposure: "internal",
    privilege: "mcp.use",
    pathParamsSchema: jsonSchema.object(
      { id: jsonSchema.string({ description: "Challenge identifier" }) },
      { required: ["id"] },
    ),
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 401, 403, 404, 410],
  },
  {
    operationId: "submit_mcp_human_decision_confirm",
    method: "POST",
    pattern: "/api/v1/mcp/confirm/:id",
    summary: "Execute human confirmation for pending MCP decision",
    staff: "bouncer",
    mcpExposure: "internal",
    privilege: "mcp.use",
    pathParamsSchema: jsonSchema.object(
      { id: jsonSchema.string({ description: "Challenge identifier" }) },
      { required: ["id"] },
    ),
    requestBodySchema: GenericObjectBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 400, 401, 403, 404, 410],
  },
  {
    operationId: "get_mcp_secret_handoff",
    method: "GET",
    pattern: "/api/v1/mcp/handoff/:id",
    summary: "Render session-bound secret entry form for MCP handoff",
    staff: "keymaster",
    mcpExposure: "internal",
    privilege: "mcp.use",
    pathParamsSchema: jsonSchema.object(
      { id: jsonSchema.string({ description: "Handoff identifier" }) },
      { required: ["id"] },
    ),
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 401, 403, 404, 410],
  },
  {
    operationId: "submit_mcp_secret_handoff",
    method: "POST",
    pattern: "/api/v1/mcp/handoff/:id",
    summary: "Submit write-only secret through session-bound MCP handoff",
    staff: "keymaster",
    mcpExposure: "internal",
    privilege: "mcp.use",
    pathParamsSchema: jsonSchema.object(
      { id: jsonSchema.string({ description: "Handoff identifier" }) },
      { required: ["id"] },
    ),
    requestBodySchema: GenericObjectBodySchema,
    responseSchema: SuccessResponseSchema,
    statusCodes: [200, 400, 401, 403, 404, 410],
  },
];

export const CONTROL_PLANE_ROUTES: readonly ControlPlaneRoute[] = RAW_CONTROL_PLANE_ROUTES.map((r) => {
  const derived = derivePathParamsSchema(r.pattern);
  return derived && !r.pathParamsSchema ? { ...r, pathParamsSchema: derived } : r;
});

/**
 * Finds the declared control-plane route for an incoming method and URL path.
 */
export function matchRoute(method: string, path: string): ControlPlaneRoute | undefined {
  const cleanPath = path.split('?')[0];
  // Most specific wins regardless of declaration order: fewer :params first, then more literal segments
  let best: ControlPlaneRoute | undefined;
  let bestScore: [number, number] | undefined;
  for (const r of CONTROL_PLANE_ROUTES) {
    if (r.method !== method || !pathToRegex(r.pattern).test(cleanPath)) continue;
    const params = (r.pattern.match(/:[a-zA-Z0-9_]+/g) ?? []).length;
    const literal = r.pattern.replace(/:[a-zA-Z0-9_]+/g, '').length;
    if (!bestScore || params < bestScore[0] || (params === bestScore[0] && literal > bestScore[1])) {
      best = r;
      bestScore = [params, literal];
    }
  }
  return best;
}

/** Canonical form for duplicate detection: :id and :agentId name the same route. */
export function canonicalRoutePattern(pattern: string): string {
  return pattern.replace(/:[a-zA-Z0-9_]+/g, ':param');
}

/**
 * Returns true if the route is protected by standard Bouncer privileges.
 */
export function isRoutePrivileged(route: ControlPlaneRoute): boolean {
  return route.privilege !== undefined && route.exception === undefined;
}

/**
 * Returns declared Bouncer privilege(s) for a route, or an empty array if unprivileged/exception.
 */
export function getRoutePrivileges(route: ControlPlaneRoute): readonly Privilege[] {
  if (!route.privilege) return [];
  if (Array.isArray(route.privilege)) return route.privilege as readonly Privilege[];
  return [route.privilege as Privilege];
}

/**
 * Returns the RouteException associated with a route, if any.
 */
export function getRouteException(
  route: ControlPlaneRoute,
  exceptions: Record<string, RouteException> = ROUTE_EXCEPTIONS,
): RouteException | undefined {
  if (!route.exception) return undefined;
  return exceptions[route.exception];
}

/**
 * Validates route registry integrity, completeness, uniqueness, valid references,
 * and operation contract schemas.
 */
export function validateRouteRegistry(
  routes: readonly ControlPlaneRoute[] = CONTROL_PLANE_ROUTES,
  exceptions: Record<string, RouteException> = ROUTE_EXCEPTIONS,
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const knownPrivileges = new Set<string>(PRIVILEGES);
  const seenPairs = new Set<string>();
  const seenOperationIds = new Set<string>();
  const seenToolNames = new Set<string>();
  let coreToolCount = 0;

  const STORY_ID_PATTERN = /^S\d+[a-z]?$/;

  // 1. Validate ROUTE_EXCEPTIONS registry entries
  for (const [key, exc] of Object.entries(exceptions)) {
    if (!exc.id || exc.id !== key) {
      errors.push(`Exception key '${key}' does not match its id '${exc.id}'`);
    }
    if (!exc.protection || !ROUTE_PROTECTION_MECHANISMS.includes(exc.protection)) {
      errors.push(`Exception '${key}' has invalid protection mechanism '${exc.protection}'`);
    }
    if (!exc.rationale || typeof exc.rationale !== 'string' || !exc.rationale.trim()) {
      errors.push(`Exception '${key}' is missing required rationale`);
    }
    if (exc.protection === 'transitional') {
      if (!exc.retiringStory || !exc.retiringStory.trim()) {
        errors.push(`Transitional exception '${key}' must specify a retiringStory`);
      } else if (!STORY_ID_PATTERN.test(exc.retiringStory.trim())) {
        errors.push(`Transitional exception '${key}' has invalid retiringStory '${exc.retiringStory}'`);
      }
    }
    if (exc.plannedIn && !STORY_ID_PATTERN.test(exc.plannedIn.trim())) {
      errors.push(`Exception '${key}' has invalid plannedIn '${exc.plannedIn}'`);
    }
  }

  // Check for unreferenced exceptions that lack plannedIn, and enforce 1-to-1 scope on transitional exceptions
  const exceptionRefCounts = new Map<string, number>();
  for (const route of routes) {
    if (route.exception) {
      exceptionRefCounts.set(route.exception, (exceptionRefCounts.get(route.exception) ?? 0) + 1);
    }
  }
  for (const [key, exc] of Object.entries(exceptions)) {
    const count = exceptionRefCounts.get(key) ?? 0;
    if (!exc.plannedIn && count === 0) {
      errors.push(`Exception '${key}' without plannedIn is not referenced by any route in routes`);
    }
    if (exc.protection === 'transitional' && count > 1) {
      errors.push(`Transitional exception '${key}' may only cover a single route, but is referenced by ${count} routes`);
    }
  }

  // 2. Validate CONTROL_PLANE_ROUTES and Operation Contracts
  for (const route of routes) {
    const key = `${route.method} ${canonicalRoutePattern(route.pattern)}`;
    if (seenPairs.has(key)) {
      errors.push(`Duplicate route registration: '${route.method} ${route.pattern}' (canonical '${key}')`);
    }
    seenPairs.add(key);

    const hasPrivilege = route.privilege !== undefined;
    const hasException = route.exception !== undefined;

    if (!hasPrivilege && !hasException) {
      errors.push(`Route '${key}' must declare either a Bouncer privilege or reference an entry in ROUTE_EXCEPTIONS`);
    }

    if (hasPrivilege && hasException) {
      errors.push(`Route '${key}' cannot declare both a privilege and an exception`);
    }

    if (hasPrivilege) {
      const privs = getRoutePrivileges(route);
      if (privs.length === 0) {
        errors.push(`Route '${key}' declared an empty privilege list`);
      }
      for (const p of privs) {
        if (!knownPrivileges.has(p)) {
          errors.push(`Route '${key}' references unknown Privilege '${p}'`);
        }
      }
    }

    if (hasException) {
      const exc = exceptions[route.exception!];
      if (!exc) {
        errors.push(`Route '${key}' references unknown exception '${route.exception}'`);
      }
    }

    // Operation contract validation
    const opValidation = validateOperationContract(route);
    if (!opValidation.valid) {
      errors.push(...opValidation.errors.map((e) => `Route '${key}': ${e}`));
    }

    if (seenOperationIds.has(route.operationId)) {
      errors.push(`Duplicate operationId detected: '${route.operationId}' on route '${key}'`);
    }
    seenOperationIds.add(route.operationId);

    const isMcpExposed =
      route.mcpExposure === 'tool' ||
      route.mcpExposure === 'tool-confirm' ||
      route.mcpExposure === 'human-decision' ||
      route.mcpExposure === 'handoff';

    if (isMcpExposed) {
      const toolName = route.mcpToolName ?? route.operationId;
      if (seenToolNames.has(toolName)) {
        errors.push(`Duplicate MCP tool name detected: '${toolName}' on route '${key}'`);
      }
      seenToolNames.add(toolName);

      if (route.inCoreToolset) {
        coreToolCount++;
      }
    }
  }

  if (coreToolCount > 40) {
    errors.push(`Core MCP toolset count exceeds bounded limit: ${coreToolCount} > 40`);
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Asserts registry validity; throws an Error with details if validation fails.
 */
export function assertValidRouteRegistry(
  routes: readonly ControlPlaneRoute[] = CONTROL_PLANE_ROUTES,
  exceptions: Record<string, RouteException> = ROUTE_EXCEPTIONS,
): void {
  const result = validateRouteRegistry(routes, exceptions);
  if (!result.valid) {
    throw new Error(`Route registry validation failed:\n  ${result.errors.join('\n  ')}`);
  }
}

let cachedOpenApiDoc: OpenApiDocument | undefined;
let cachedMcpCatalog: McpSchemaCatalog | undefined;

/**
 * Returns the cached OpenAPI 3.1.0 document generated from CONTROL_PLANE_ROUTES.
 */
export function getOpenApiDocument(): OpenApiDocument {
  if (!cachedOpenApiDoc) {
    cachedOpenApiDoc = buildOpenApiDocument(CONTROL_PLANE_ROUTES, CONTROL_PLANE_ROUTES);
  }
  return cachedOpenApiDoc;
}

/**
 * Returns the cached MCP Schema Catalog generated from CONTROL_PLANE_ROUTES.
 */
export function getMcpSchemaCatalog(): McpSchemaCatalog {
  if (!cachedMcpCatalog) {
    cachedMcpCatalog = buildMcpSchemaCatalog(CONTROL_PLANE_ROUTES, CONTROL_PLANE_ROUTES);
  }
  return cachedMcpCatalog;
}
