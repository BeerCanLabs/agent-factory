import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import stream from 'node:stream';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { RunTokenVerifier } from '../run-token/index.js';
import { canonicalizeRouteRequest, checkHold, gatedSecretOf, shownHeaders, type SecretCheckout, type SecretCheckoutOutcome, isDeclaredAction, isGrantedAction, methodOverrideOf, namesRestliMethod, pathShape, checkToolApproval, describeHeldRequest, type HoldRule, type DeclaredAction, type SkillActionHoldRule, type ApprovalOutcome, type ApprovalRequest, type HoldOutcome, type HoldRequest } from '@beercanlabs/factory-bouncer';
import { payloadHash, redactSecrets } from '@beercanlabs/factory-ledger';
import { bindSecrets, type SecretProvider } from '@beercanlabs/factory-secrets-bind';
import { checkStanding, costUsd, isZeroPrice, priceFor, workOfCall, type Price, type WorkKind } from '@beercanlabs/factory-budget';
import { writeTrace, type TraceConfig } from '@beercanlabs/factory-inspector';
import { BUILTIN_PROVIDER_HOSTS, BUILTIN_PROVIDER_SECRETS, SseMeter, addUsage, applyMaxTokens, badRequestReason, SubscriptionLimitError, SubscriptionNeedsReconsentError, ModelUpstreamError, JSON_PROBE_PROMPT, LONG_PROBE_PROMPT, checkModel, discoverSubscriptionModels, formatModelDisplayLabel, isSubscriptionEntry, subscriptionResponses, generateSubscriptionImage, selectModel, failbackCandidates, modelForWork, complete, defaultModelAdapters, discoverVendorModels, findModel, modelCapabilities, offeredModels, resolveProviderSecret, usageFromJson, detectCloudProviders, listBedrockModels, listVertexModels, CloudListError, type AwsCredentials, type CallGuard, type CatalogEntry, type ChatRequest, type EmptyAnswers, type ModelAdapter, type ModelCatalog, type ModelPolicy, type ModelsByWork, type ModelUsage, type Provider, type SubscriptionTokenResult, type Usage } from '@beercanlabs/factory-executive';
import type { Meter } from '@opentelemetry/api';

import { stripSignInLinksFromJson } from '@beercanlabs/factory-keymaster';
import { GROUNDING_RETRY_NOTICE, NO_TOOLS_FOOTNOTE, ReplyBook, carriesEarlierTurns, footnoteDiscordBody, isDiscordReply, isDiscordRoute, isReadMethod, mcpResultOk, newToolResults, replySha256, toolNamesOf, toolResultsInTurn, withGroundingNote } from './grounding.js';
import { readOnlyVerdict } from './read-only.js';
import { readDocsBody, SKILL_DOCS_ROUTE_ID, type DocsRouteLike } from './skill-docs.js';
import { assumeBillingRole, billingActionOf, billingSessionCache, isAwsSigV4, parseBillingSecret, signBillingRequest } from './aws-billing.js';
import { gcpBillingActionOf, gcpTokenCache, isGcpSaJwt, mintGcpAccessToken, parseServiceAccount } from './gcp-billing.js';
import { ProgressCall, ProgressEmitter, type ProgressEvent, type ProgressOptions } from '@beercanlabs/factory-inspector';
import { handleBuzzRoute } from './buzz.js';
import { BudgetHolds, estimateInputTokens, type Hold, type Payer } from './holds.js';
import { CredentialCache } from './credential-cache.js';
import { EchoGuard } from './echo-guard.js';
import { notByHostBody, notDeclaredBody, notGrantedBody } from './action-grants.js';
import { AddressRefusedError, checkedFetch, hostGranted, normalHost, parseAuthority, parseHostGrant, pinned, resolveChecked, type Address, type Reach, type Resolve } from './dial.js';
import { ADDON_ASSERTION_HEADER } from '@beercanlabs/factory-auth';
import { addonRoute, isAddonHost, type CiJob, type WorkspaceSetting } from '@beercanlabs/factory-contract';
import { addonHeaders, addonTemplateProblem, addonUpstream, matchAddonAction, parseAddonUrl, type RunAddon } from './addon-route.js';
import { ciCall, download, type CiCall } from './ci-jobs.js';
import { MAX_PUSH_BYTES, defaultBranchOf, readPush, workspaceCall } from './workspace.js';
import type { BuzzExchange } from '../buzz-exchange.js';

export type Route = {
  id: string;
  /** `models` is the factory model API (§6.9): no fixed upstream; the model catalog routes each call. */
  kind: 'llm' | 'mcp' | 'http' | 'models' | 'buzz';
  provider?: Provider;
  upstream?: string;
  /**
   * `{agent}` in `secret` expands to the calling agent (`CASTLE_GITHUB_TOKEN` for castle). `fallback: false` means
   * the per-agent secret is the only candidate: an agent without its own gets `credential_unbound`, never the
   * shared unprefixed secret. Omitted (the default) keeps the shared fallback (discord).
   */
  credential?: { secret: string; header?: string; format?: string; fallback?: boolean; encoding?: 'basic' | 'aws-sigv4' | 'gcp-sa-jwt' };
  /**
   * Keymaster connection (§6.11 K3): the gatekeeper-egress asks the control plane for a current access token for
   * (agent, connection) and injects it as `Authorization: Bearer`. Never combined with `credential`.
   */
  connection?: string;
  /** Scopes to request for this route's connection (service-account connections; user grants use what was granted). */
  scopes?: string[];
  /**
   * E9: requests that act in a person's name. A request with one of these methods is held for an approver, never
   * forwarded on first sight; the identical request is released once after approval. Operations config, not policy.
   * `preview` tells the console how to render the held copy (e.g. `linkedin-post`).
   */
  hold?: HoldRule;
  /**
   * K4 (GAP-067): a message route (e.g. `discord`). Sign-in or authorization URLs in a JSON body that do not point at
   * the factory's public host are replaced before forwarding, so no agent can send a person to sign in elsewhere.
   */
  stripSignInLinks?: boolean;
  /**
   * A message route whose destination rejects a long `content` (Discord: 2000 characters). A JSON body whose `content`
   * is longer is not forwarded: the agent gets 422 `message_too_long` with the limit and the length, and splits its own
   * message. The gatekeeper-egress never splits, truncates or retries for an agent. Operations config on a
   * landing-zone route; a route defined as a Systems-store system does not carry it.
   */
  maxContentChars?: number;
  /**
   * E3.1: a read-only route (helpers on `github`). Reads are forwarded; any write method, GraphQL mutation or git push
   * is refused with 403 `read_only_route` before any credential is injected (see read-only.ts).
   */
  readOnly?: boolean;
  /**
   * Skill-docs profile (#704): an admin-allowlisted public docs or skill-registry host. Discovery GETs are read-only,
   * path-bounded, and carry no credential (S1). Set together with `readOnly` by the systems store.
   */
  profile?: 'docs';
};

export type ConnectionTokenResult =
  | { ok: true; accessToken: string; expiresAt: string }
  | { ok: false; status: number; error: string; provider?: string; connectUrl?: string };

/** A connection's plan-limit window as the control plane holds it (M5(7a)). */
export type LimitWindowView = { connection: string; kind: 'plan-limit' | 'tier-refused'; code: string; openedAt: string; resetAt?: string; lastProbeAt?: string };

/** A per-agent daily subscription token cap as the control plane holds it (M5(8)). */
export type SubscriptionCapView = {
  connection: string;
  agentId: string;
  utcDay: string;
  resetAt: string;
  dailyTokenCap?: number;
  tokensUsed?: number;
};

export type ToolRule = { allow: string[] | '*'; requireApproval?: string[] };
export type Policy = {
  routes: string[];
  models?: string[];
  hosts?: string[];
  tools?: Record<string, ToolRule>;
  budgetUsd?: { perRun?: number; perDay?: number; perMonth?: number };
  tokensPerMinute?: number;
  /** AP3.3: give the model one more turn with the notice before returning an answer given without tools. */
  grounding?: 'warn-once';
  currentModel?: string | null;
  primaryModel?: string | null;
  secondaryModel?: string;
  /** M2 (GAP-552): the approved model the owner chose for scheduled, background or helper work. */
  modelsByWork?: ModelsByWork;
  /** RT10: the repositories and package sites of the agent's workspace. */
  workspace?: WorkspaceSetting;
  /** RT10: the CI jobs the agent may start. */
  ciJobs?: CiJob[];
};

export type RunContext = {
  /** §6.20 AS6: the add-ons this run may call, and what it may do there. Absent (an older control plane): none. */
  addons?: RunAddon[];
  /** Changes whenever a credential this agent may use is replaced, revoked or removed (K3). Absent: kept ones expire by time. */
  credentialGeneration?: number | string;
  /** The secrets the agent declares as gated (for a helper, its parent's): each is used only for one approved request (S1). */
  gatedSecrets?: string[];
  /**
   * E11: every action the agent may take at each connected system, reads included; anything else there is refused.
   * Absent for the factory's own agents, and from an older control plane: then only `grantedActions` is judged.
   */
  actionGrants?: SkillActionHoldRule[];
  /** Every action the agent and its adopted skills declare, held or not (E11, SK2). Absent: nothing is known, nothing is judged. */
  grantedActions?: DeclaredAction[];
  run: { runId: string; agentId: string; state: string; live: boolean; model?: string; /** What started it, from the run record (GAP-551). */ work?: WorkKind };
  agentState: string;
  isBuiltin?: boolean;
  /**
   * E7: the agent has an admin-set policy of its own (not only the global fallback). Granting models is an admin action,
   * so such an agent may reach the factory model API (`models` route); which models is decided by `policy.models` (M2).
   */
  policySet?: boolean;
  policy: Policy;
  spend: { run: number; day: number; month: number };
  /**
   * E2.1 (#297): a helper run spends its parent's budget; `policy.budgetUsd` and `spend` are the parent's, and a refusal
   * says so (`supervising_agent_out_of_budget`).
   */
  budgetOf?: 'parent';
  /**
   * E3.2 (#299): set for a helper run: its parent agent. A credential route's per-agent secret is the parent's (the helper
   * never holds a key), every route is read-only for it, it gets no raw tunnel and no connection route.
   */
  helperOf?: string;
  /**
   * E12 item 4: what the run's requesting person may reach through skill routes, decided by the factory from their roles
   * (never by the agent). Absent is read as unrestricted so an older control plane keeps working. When restricted, a
   * route a skill declares that is not `allowed` is refused; a route no skill declares is not restricted by roles.
   */
  access?: { restricted: false } | { restricted: true; routes: Record<string, 'allowed' | 'denied'> };
  /** Whether the run requester is authorized to manage models (§6.9 M2, GAP-210, TSK-287). */
  canManageModels?: boolean;
  /**
   * M6 (GAP-460): the restricted catalog models this agent holds an access approval for. A restricted entry not listed
   * is never served, in training, on a pin or in failback; absent (an older control plane) means none.
   */
  modelAccess?: string[];
  /** S23 (D31): effective per-action hold rules from the agent's adopted skills (`manifestHold || overrideHold`). */
  skillHolds?: SkillActionHoldRule[];
  /**
   * S24 (D31): factory-side model bindings `{ skillId: model }` for the skills this agent runs. A model call made on a
   * skill's behalf (`x-factory-skill: <skillId>`) is served the skill's bound model; the agent's own model is untouched.
   */
  skillModels?: Record<string, string>;
  /** M5(1) (`D24`): agent kind (`'personal'` or `'team'`). */
  agentKind?: 'personal' | 'team';
  /** M5(1) (`D15`): active canonical `'user:<id>'` owner of a `'personal'` agent (absent when `team` or `pending-revoked`). */
  activeOwnerPrincipalId?: string;
};

/** S24: header a runtime sets on a factory model API call made on behalf of one of its adopted skills. */
export const SKILL_CONTEXT_HEADER = 'x-factory-skill';

/**
 * GAP-552: the header a runtime sets to `background` on a model call for a background task, which runs inside the
 * conversation's own run. Only the runtime knows this, so it is a claim, believed for no more than `workOfCall` allows.
 */
export const WORK_HEADER = 'x-factory-work';

export type RunModelsInfo = {
  agentId: string;
  approvedModels: string[];
  currentModel?: string | null;
  primaryModel?: string | null;
  secondaryModel?: string | null;
  defaultModel?: string | null;
  canManageModels?: boolean;
  models?: Array<Record<string, unknown>>;
};

/** How the gatekeeper-egress talks to the control plane. HTTP in production, in-memory in tests. */
export type ControlClient = {
  runContext(runId: string): Promise<RunContext | null>;
  requestApproval(req: ApprovalRequest): Promise<ApprovalOutcome>;
  consumeApproval(approvalId: string): Promise<boolean>;
  /** E9: hold a request for review, or find the hold for the identical request. Absent: held routes refuse every hold. */
  holdRequest?(req: HoldRequest): Promise<HoldOutcome>;
  /** S1: a gated secret's value for one approved request; it uses up the approval. Absent: gated secrets cannot be used. */
  checkoutSecret?(req: SecretCheckout): Promise<SecretCheckoutOutcome>;
  /** Keymaster access token for a live run's agent connection (§6.11). */
  connectionToken?(req: { runId: string; agentId: string; connection: string; scopes?: string[] }): Promise<ConnectionTokenResult>;
  /**
   * #334: a short-lived GitHub App installation key for the agent's own app on one org. Absent, or any failure: the
   * route's existing credential is used instead.
   */
  githubAppToken?(req: { runId: string; agentId: string; org?: string }): Promise<{ ok: true; accessToken: string; expiresAt: string; org?: string } | { ok: false; status: number; error: string }>;
  /**
   * M5(6): the current access token of a subscription connection (the factory's, not an agent's), fetched per call from the
   * Keymaster through the control plane. It goes only to the connection template's inference host. Absent: subscription
   * entries cannot be served.
   */
  subscriptionToken?(req: { connection: string; invalidate?: boolean }): Promise<SubscriptionTokenResult>;
  /**
   * M5(7a), (8): the open plan-limit windows and active per-agent daily token caps, held by the control plane so every
   * egress instance and restart sees them. Absent: this instance keeps its own windows and caps in memory (single instance only).
   */
  subscriptionWindows?(): Promise<LimitWindowView[] | { windows: LimitWindowView[]; caps?: SubscriptionCapView[] }>;
  /** M5(7a): open or close a connection's window, or claim the hourly probe slot. */
  subscriptionWindow?(req:
    | { connection: string; action: 'open'; kind: 'plan-limit' | 'tier-refused'; code: string; resetAt?: string }
    | { connection: string; action: 'close'; by: 'reset' | 'probe' }
    | { connection: string; action: 'probe' }): Promise<{ opened?: boolean; closed?: boolean; granted?: boolean; window?: LimitWindowView }>;
  /** §6.20 AS6: the factory's signed word for who is calling one add-on, for one call. Absent, or any failure: the call is not sent. */
  addonAssertion?(req: { runId: string; agentId: string; addon: string }): Promise<{ ok: true; assertion: string; jti: string } | { ok: false; status: number; error: string }>;
  /** Resolves once the control plane has accepted the row; rejects when it was refused, failed or never arrived (E5). */
  ledger(event: Record<string, unknown>): Promise<void>;
  /** Circuit breaker: returns false when the ledger endpoint is known-unreachable. */
  ledgerAvailable?(): boolean;
  /**
   * Run progress (§6.5): a batch of call start/end events. Best effort: called off the request path, failures are
   * logged and the batch dropped. Absent: no progress is reported.
   */
  progress?(events: ProgressEvent[]): Promise<void>;
  /** E10: resolve non-model routes from the factory. Cached, refreshed on change, no redeploy. */
  systemRoutes?(): Promise<Route[] | { routes: Route[]; platformCredentials?: string[]; platformCredentialHosts?: Record<string, string[]> }>;
  /** Credential names on approved systems. Vendor discovery may read these and no others. */
  platformCredentialNames?(): Promise<string[]>;
  /** GAP-162: resolve dynamic model catalog from control plane. Cached, refreshed on interval, no redeploy. */
  modelCatalog?(): Promise<ModelCatalog | { catalog?: ModelCatalog; models?: ModelCatalog; default?: string }>;
  /** Model failover (§6.9 M2): persistently records failover and updates agent currentModel in control plane. */
  modelFailover?(req: { runId: string; toModel: string; fromModel?: string; reason?: string }): Promise<{ ok: boolean; currentModel?: string }>;
  /** Run models read (§6.9 M2, GAP-210, TSK-287). */
  getRunModels?(req: { runId: string; runToken: string }): Promise<RunModelsInfo | undefined>;
  /** Run models switch (§6.9 M2, GAP-210, TSK-287). */
  setRunModels?(req: { runId: string; runToken: string; currentModel?: string; primaryModel?: string; secondaryModel?: string }): Promise<RunModelsInfo | undefined>;
  /** #777: resolve an authorized run's target Buzz identity (caller or agent owner; never by arbitrary pubkey). */
  buzzDmTarget?(req: {
    runId: string;
    runToken: string;
    to?: string;
  }): Promise<{ ok: true; actor: string; pubkey: string; npub: string } | { ok: false; status: number; error: string }>;
};


export type GatekeeperEgressOptions = {
  routes: Route[];
  prices: Record<string, Price>;
  runTokens: RunTokenVerifier;
  control: ControlClient;
  providers: SecretProvider[];
  /**
   * The control plane's own HTTPS tunnels (its sign-in provider calls, when it has no other way out). A CONNECT that
   * presents `serviceToken` (the control plane's gatekeeper-egress service key) may open port 443 to a host in `hosts`
   * and nowhere else. No hosts: such tunnels are refused. Agent tunnels are unchanged and still need a live run token.
   */
  controlTunnel?: { serviceToken: string; hosts: string[]; /** Tests only: the one port allowed. Default 443. */ port?: number };
  traces?: TraceConfig;
  contextTtlMs?: number;
  /** #334: hosts whose routes may carry an agent's GitHub App key: `api` (REST, org from /repos|/orgs) or `git` (org first). Tests point these at local servers. */
  githubAppHosts?: Record<string, 'api' | 'git'>;
  maxBodyBytes?: number;
  /** Inactivity timeout on the upstream socket. Defaults to 180s so a long upload or a slow origin can finish. */
  upstreamTimeoutMs?: number;
  /** M2: how long one factory model API call may take in all. Must be under the agent runtime's own limit (300 s). Default 285 s. */
  modelDeadlineMs?: number;
  /** M2: how long a provider may send nothing before the next model is tried. Default 60 s. */
  modelSilenceMs?: number;
  /** Tests: replaces the wait before a busy provider is tried once more. */
  busyRetryWaitMs?: () => number;
  meter?: Meter;
  /** Offered models for the `models` route (operations config, M3). */
  modelCatalog?: ModelCatalog;
  /**
   * The model an agent gets when its policy names none (M2, E7): factory configuration, never a value in code. The
   * control plane's catalog `default` replaces it once loaded. A policy with no `models` grants exactly this model.
   */
  defaultModel?: string;
  /** Adapters by catalog `provider`; defaults to the built-in ones. */
  modelAdapters?: Record<string, ModelAdapter>;
  /** The factory's version, for the subscription templates' `User-Agent` (M5(3)). */
  version?: string;
  /** Tests: serve every subscription entry with this adapter instead of the Responses adapter. */
  subscriptionAdapter?: ModelAdapter;
  /** How long this instance reuses the control plane's list of open plan-limit windows (ms); default 5000. */
  subscriptionWindowCacheMs?: number;
  /** How often to look for plan-limit windows that need a probe (ms); default 60_000. 0 turns the timer off (probes then run only when a call meets the window). */
  subscriptionProbeIntervalMs?: number;
  /** The factory's public URL (K4): a host a sign-in link in a message may point at. */
  factoryPublicUrl?: string;
  /**
   * Other factory hosts a person's browser session lives on (the console, the login host).
   * A connect link on one of these is the factory's own link. Any other sign-in URL is still removed.
   */
  factoryBrowserUrls?: readonly string[];
  /** Batching for run progress events (defaults: every 250 ms, 50 per batch, at most 1000 queued). */
  progress?: ProgressOptions;
  /** How often to refresh routes from control plane (ms); default 10_000. */
  routeRefreshIntervalMs?: number;
  /** Delays between start-up route fetch attempts (bounded; then routes load lazily on use). Default about 30 s in all. */
  routeStartRetryMs?: number[];
  /**
   * E1: private hosts the operator lets agents reach, by name (`host` or `host:port`). Without an entry, a granted host
   * or a factory system that resolves to a private or loopback address is refused. Never link-local or metadata.
   */
  privateHosts?: readonly string[];
  /** §6.20 AS6: where this landing zone puts add-ons, as `http://factory-addon-{name}[.<namespace>]:{port}` or Cloud Run's address. Absent: none can be reached. */
  addonUpstream?: string;
  /** §6.20 AS6: where the platform itself checks who calls an add-on (Cloud Run), a token that names this process to one address. */
  addonIdentity?: (origin: string) => Promise<string>;
  /** Tests: replaces the system resolver for agents' connections. */
  resolveHost?: Resolve;
  /** How often each open tunnel's run is checked (default 1 s), and how long a tunnel outlives checks that fail (default 30 s). */
  tunnelCheckMs?: number;
  tunnelGraceMs?: number;
  /** E11: refuse an undeclared action. On unless it is exactly false, when it is only recorded. */
  enforceDeclaredActions?: boolean;
  /** Tests only: accept factory systems with an http upstream (production systems must be https). */
  allowHttpSystems?: boolean;
  /** Bearer the control plane presents on POST /internal/vendor-models. Absent: that route is not served. */
  serviceToken?: string;
  /** Tests: replace the vendor fetch. Production uses discoverVendorModels' own fetch. */
  discoverFetch?: typeof fetch;
  /**
   * Cloud model services (epic #1002 item 17): what POST /internal/cloud-models uses to detect and list Bedrock and
   * Vertex AI with this process's own cloud identity. Tests replace them; production reads process.env and the
   * runtime's role (ECS task role or GCP service account).
   */
  cloudModels?: {
    env?: Record<string, string | undefined>;
    fetch?: typeof fetch;
    awsCredentials?: () => Promise<AwsCredentials>;
    gcpAccessToken?: () => Promise<string>;
    bedrockEndpoint?: (region: string) => string;
    vertexEndpoint?: (location: string) => string;
  };
  /** Tests: replace the skill-docs GET. Production resolves DNS and uses global fetch. */
  docsFetch?: typeof fetch;
  /** Tests: replace runtime model fetch. Production uses global fetch. */
  modelFetch?: typeof fetch;
  /** Tests: replace wall-clock `Date.now` for subscription window/cap/throttle checks. */
  now?: () => number;
  /** Tests: STS endpoint for aws-sigv4 AssumeRole (production uses sts.<region>.amazonaws.com). */
  stsEndpoint?: string;
  /** Tests: replace STS fetch for aws-sigv4 AssumeRole. */
  stsFetch?: typeof fetch;
  /** Tests: send ce/budgets calls to a local host:port instead of official AWS endpoints. */
  awsBillingHosts?: { ce?: string; budgets?: string };
  /** Tests: send BigQuery jobs/query calls to a local host:port instead of bigquery.googleapis.com. */
  gcpBillingHosts?: { bigquery?: string };
  /** The deployment's GCP billing project for gcp-sa-jwt routes (FACTORY_GCP_BILLING_PROJECT). Unset: those routes answer 503. */
  gcpBillingProject?: string;
  /** Tests: token endpoint for gcp-sa-jwt minting (production uses oauth2.googleapis.com/token). */
  gcpTokenUrl?: string;
  /** Tests: replace token-endpoint fetch for gcp-sa-jwt. */
  gcpTokenFetch?: typeof fetch;
  /** Tests: await catalog refresh on every `/models` call instead of refreshing in the background. */
  eagerCatalogRefresh?: boolean;
  /**
   * Hosts the operator trusts with any model provider key (landing-zone configuration, e.g. a self-hosted model proxy or
   * the Compose proof's mock). GAP-182: otherwise a key goes only to its built-in vendor host or its system's upstream.
   */
  trustedModelHosts?: readonly string[];
  /** Buzz gatekeeper-side signing exchange (S1): required to serve `kind: 'buzz'` routes. */
  buzzExchange?: BuzzExchange;
  /** Maximum autonomous bot-to-bot A2A hop count accepted on `kind: 'buzz'` /publish (default DEFAULT_MAX_A2A_HOPS = 6). */
  maxA2aHops?: number;
};


// The factory's own services keep their budget and egress exemptions (mirrors the registrar's SYSTEM_SERVICE_IDS; the gatekeeper does not import the registrar).
const SYSTEM_SERVICE_IDS = new Set(['gatekeeper-ingress', 'keymaster']);

/** A GitHub org or user login. */
const GITHUB_ORG = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

const STRIP = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'expect',
  'authorization',
  'x-api-key',
  'x-factory-run-token',
  'x-factory-work',
  'x-upstream-authorization',
  // GAP-256: the org hint for a GraphQL call is the gatekeeper's, never GitHub's.
  'x-github-org',
  'accept-encoding',
  'cookie',
]);


/**
 * RT3: on a refusal, says that nothing of this request was sent on, so sending it again cannot post or bill twice. Set
 * only on a refusal for want of the control plane, and only when nothing had gone upstream; absent means not known.
 */
export const NOT_SENT_HEADER = 'x-factory-not-sent';

function send(res: http.ServerResponse, status: number, body: unknown) {
  if (res.headersSent) return res.end();
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('request too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** Constant-time string comparison (hashes first so the lengths always match). */
function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

/**
 * Run token from `Authorization: Bearer`, `x-api-key` (Anthropic SDKs), `Proxy-Authorization: Bearer`,
 * `Proxy-Authorization: Basic` (password = token; what boto3/urllib send for `http://run:<token>@gw`), or `x-factory-run-token`.
 */
function presentedToken(req: http.IncomingMessage): string | undefined {
  const h = req.headers;
  if (typeof h['x-factory-run-token'] === 'string') return h['x-factory-run-token'];
  if (typeof h['x-api-key'] === 'string') return h['x-api-key'];
  const proxyAuth = h['proxy-authorization'];
  if (typeof proxyAuth === 'string' && proxyAuth.startsWith('Bearer ')) return proxyAuth.slice(7).trim();
  if (typeof proxyAuth === 'string' && proxyAuth.startsWith('Basic ')) {
    const decoded = Buffer.from(proxyAuth.slice(6).trim(), 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    return sep >= 0 ? decoded.slice(sep + 1) : undefined;
  }
  const a = h.authorization;
  return a?.startsWith('Bearer ') ? a.slice(7).trim() : undefined;
}

/** E2.1 (#297): the 402 error code: a helper's budget is its parent's. */
function budgetError(ctx: { budgetOf?: 'parent' }): string {
  return ctx.budgetOf === 'parent' ? 'supervising_agent_out_of_budget' : 'budget_exceeded';
}

/**
 * E1: a tunnel or proxied connection needs its own `policy.hosts` grant for this host and port; a route grant never
 * opens one. E5: a model provider's host never gets one, whatever is granted.
 */
function isHostAllowed(policy: Policy, destHost: string, destPort: number): boolean {
  return !MODEL_PROVIDER_HOST.test(normalHost(destHost)) && (hostGranted(policy.hosts, destHost, destPort) || hostGranted(policy.workspace?.packageSites, destHost, destPort));
}

/**
 * E12 item 4: how the egress reads the factory's answer about a run's requesting person. Absent (an older control plane)
 * or exactly `{ restricted: false }` is open; a well-formed restricted answer carries each route as `allowed` or
 * `denied`; anything else is unreadable and fails closed, never open.
 */
export type RoleAccess = { kind: 'open' } | { kind: 'routes'; routes: Map<string, 'allowed' | 'denied'> } | { kind: 'unreadable' };

export function readRoleAccess(access: unknown): RoleAccess {
  if (access === undefined) return { kind: 'open' };
  if (!access || typeof access !== 'object' || Array.isArray(access)) return { kind: 'unreadable' };
  const a = access as { restricted?: unknown; routes?: unknown };
  if (a.restricted === false) return { kind: 'open' };
  if (a.restricted !== true || !a.routes || typeof a.routes !== 'object' || Array.isArray(a.routes)) return { kind: 'unreadable' };
  const routes = new Map<string, 'allowed' | 'denied'>();
  for (const [k, v] of Object.entries(a.routes as Record<string, unknown>)) {
    if (v !== 'allowed' && v !== 'denied') return { kind: 'unreadable' };
    routes.set(k, v);
  }
  return { kind: 'routes', routes };
}

/** True when a raw host is the upstream of a route the person may not use (or the answer is unreadable). */
function roleDeniedHost(access: RoleAccess, routes: Map<string, Route>, host: string): boolean {
  if (access.kind === 'open') return false;
  if (access.kind === 'unreadable') return true;
  const norm = (h: string) => h.toLowerCase().replace(/\.$/, '');
  for (const [id, verdict] of access.routes) {
    if (verdict === 'allowed') continue;
    const up = routes.get(id)?.upstream;
    if (!up) continue;
    try {
      if (norm(new URL(up).hostname) === norm(host)) return true;
    } catch {}
  }
  return false;
}

/**
 * E11: the connected system a raw host belongs to, when the agent's policy allows that system. Its actions are judged on
 * its own route, so its host is not a way around them.
 */
function grantedSystemOfHost(ctx: RunContext, routes: Map<string, Route>, host: string): Route | undefined {
  if (!ctx.actionGrants) return undefined;
  const norm = (h: string) => h.toLowerCase().replace(/\.$/, '');
  return ctx.policy.routes.map((id) => routes.get(id)).find((r) => {
    if (r?.kind !== 'http' || !r.upstream) return false;
    try {
      return norm(new URL(r.upstream).hostname) === norm(host);
    } catch {
      return false;
    }
  });
}

function tryJson(buf: Buffer): unknown {
  if (!buf.length) return undefined;
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return undefined;
  }
}

/** Longest model name a request may carry, and the longest tool or method name a ledger row or progress event keeps. */
const MAX_NAME_CHARS = 128;
/** Backstop for every other string in a ledger row, so no row can outgrow what the control plane accepts. */
const MAX_ROW_STRING_CHARS = 512;

function clip(s: string, max = MAX_NAME_CHARS): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** E3: the row with every string bounded. */
function boundedRow(event: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(event, (_key, value) => (typeof value === 'string' ? clip(value, MAX_ROW_STRING_CHARS) : value))) as Record<string, unknown>;
}

type JsonWithSource = {
  parse(text: string, reviver: (key: string, value: unknown, context?: { source?: string }) => unknown): unknown;
  rawJSON?(text: string): unknown;
};

/**
 * E4: a request body read as plain JSON (strict UTF-8, no byte-order mark), and the bytes to forward: that value
 * serialised again, so the upstream reads exactly what was checked. A number JavaScript would write differently (a long
 * id, `1.0`) keeps its digits: `exact` is the value to serialise, `value` the one to read. Undefined when the body is not plain JSON.
 */
function readPlainJson(raw: Buffer): { value: unknown; exact: unknown; body: Buffer } | undefined {
  const json = JSON as unknown as JsonWithSource;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
    const value = JSON.parse(text) as unknown;
    const exact = json.parse(text, (_key, v, context) =>
      typeof v === 'number' && context?.source !== undefined && context.source !== String(v) && json.rawJSON ? json.rawJSON(context.source) : v,
    );
    return { value, exact, body: Buffer.from(JSON.stringify(exact)) };
  } catch {
    return undefined;
  }
}

/** E5: what a provider-native route serves. Each one is metered, or lists models; anything else is refused. */
const NATIVE_MODEL_LIST = /^\/v1\/models(?:\/(?!\.+$)[A-Za-z0-9._:-]+)?$/;
const NATIVE_ANTHROPIC_POSTS = new Set(['/v1/messages']);
const NATIVE_OPENAI_POSTS = new Set(['/v1/chat/completions', '/v1/responses', '/v1/embeddings']);

function nativeEndpointServed(provider: string, method: string | undefined, rest: string): boolean {
  const path = rest.split('?')[0];
  if (method === 'GET') return NATIVE_MODEL_LIST.test(path);
  return method === 'POST' && (provider === 'anthropic' ? NATIVE_ANTHROPIC_POSTS : NATIVE_OPENAI_POSTS).has(path);
}

/** How long a provider holds a cached prompt after it was last used. */
const PROMPT_CACHE_MS = 5 * 60_000;

/** E4: the most output tokens counted for one generated image. */
const IMAGE_OUTPUT_TOKENS = 8_000;

/**
 * E4: the most output tokens a provider-native request may produce, over all its answers. `set` names the field to add
 * when the request has no usable limit: OpenAI's formats allow that, Anthropic's does not.
 */
function nativeOutputCeiling(provider: string, path: string, body: Record<string, unknown>): { tokens: number; perAnswer: number; set?: string } {
  if (path === '/v1/embeddings') return { tokens: 0, perAnswer: 0 };
  const limits = [body.max_completion_tokens, body.max_output_tokens, body.max_tokens].filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
  const fallback = applyMaxTokens(typeof body.model === 'string' ? body.model : '');
  const own = path === '/v1/responses' ? body.max_output_tokens : (body.max_completion_tokens ?? body.max_tokens);
  const unset = provider === 'openai' && !(typeof own === 'number' && own > 0);
  const perAnswer = Math.ceil(Math.max(unset ? fallback : 0, ...limits)) || fallback;
  const answers = typeof body.n === 'number' && body.n > 1 ? Math.ceil(body.n) : 1;
  const best = typeof body.best_of === 'number' && body.best_of > answers ? Math.ceil(body.best_of) : answers;
  if (!unset) return { tokens: perAnswer * best, perAnswer };
  const responses = path === '/v1/responses';
  return { tokens: perAnswer * best, perAnswer, set: responses ? 'max_output_tokens' : 'max_completion_tokens' };
}

/** Tools the caller runs itself; a request may declare these. Any other kind runs at the provider, at its own price. */
const CALLER_RUN_TOOL = /^(function|custom|bash|text_editor|computer|memory|local_shell|shell|apply_patch)(_|$)/;

/**
 * E5: what a provider-native request asks for that the factory has no price for, or undefined: work that goes on after
 * the answer, a faster or priority tier, tools the provider runs, or another model in this one's place.
 */
export function unpricedOption(provider: string, path: string, body: Record<string, unknown>): string | undefined {
  const set = (k: string) => body[k] !== undefined && body[k] !== null && body[k] !== false && !(Array.isArray(body[k]) && !(body[k] as unknown[]).length);
  for (const k of ['background', 'deferred', 'mcp_servers', 'container', 'fallbacks', 'web_search_options', 'search_parameters', 'prediction']) if (set(k)) return k;
  if (set('speed') && body.speed !== 'standard') return 'speed';
  if (set('service_tier') && !['auto', 'default', 'standard', 'standard_only', 'flex'].includes(String(body.service_tier))) return 'service_tier';
  if (Array.isArray(body.modalities) && body.modalities.some((m) => m !== 'text')) return 'modalities';
  if (path === '/v1/embeddings' || !Array.isArray(body.tools)) return undefined;
  for (const t of body.tools as Array<{ type?: unknown } | null>) {
    const type = t?.type ?? (provider === 'anthropic' ? 'custom' : 'function');
    if (typeof type !== 'string' || !CALLER_RUN_TOOL.test(type)) return `tools.${clip(String(type), 64)}`;
  }
  return undefined;
}

/** A reply's usage in the factory model API's format: cached tokens are part of the prompt, thinking of the completion. */
function chatUsage(u: ModelUsage): Record<string, unknown> {
  const prompt = u.input + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
  return {
    prompt_tokens: prompt,
    completion_tokens: u.output,
    total_tokens: prompt + u.output,
    ...(u.cacheRead ? { prompt_tokens_details: { cached_tokens: u.cacheRead } } : {}),
    ...(u.reasoning ? { completion_tokens_details: { reasoning_tokens: u.reasoning } } : {}),
  };
}

type JsonRpc = { jsonrpc?: string; id?: unknown; method?: string; params?: { name?: unknown; arguments?: unknown } };

/**
 * Why a route cannot be served, or undefined. A factory system (E10) is also limited to `http`/`mcp` over https:
 * model calls go only through landing-zone provider routes (E5).
 */
export function routeProblem(r: Route, system = false, allowHttp = false): string | undefined {
  if (!r || typeof r.id !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(r.id)) return 'invalid id';
  if (r.id === 'addons') return 'addons is the route agents reach add-on services on (AS6)';
  if (typeof r.upstream === 'string' && URL.canParse(r.upstream) && isAddonHost(new URL(r.upstream).hostname)) return 'an add-on is reached at /addons/<name> only (AS6)';
  if (r.connection && r.credential) return 'a connection route must not also carry a static credential';
  if (r.connection && r.kind !== 'http') return 'connections are supported on http routes only';
  if (r.maxContentChars !== undefined && !(Number.isInteger(r.maxContentChars) && r.maxContentChars > 0)) return 'maxContentChars must be a positive integer';
  if (r.readOnly !== undefined && typeof r.readOnly !== 'boolean') return 'readOnly must be a boolean';
  if (!system) return undefined;
  if (r.kind !== 'http' && r.kind !== 'mcp' && r.kind !== 'buzz') return `kind ${String(r.kind)} is not a system kind (model routes belong to the landing zone, E5)`;
  if (typeof r.upstream !== 'string' || !(allowHttp ? /^https?:\/\/[^/]/ : /^https:\/\/[^/]/).test(r.upstream)) return 'upstream must be an https URL';
  if (MODEL_PROVIDER_HOST.test(new URL(r.upstream).hostname)) return 'upstream is a model provider (E5: model calls use provider routes)';
  return undefined;
}

/** Model provider hosts (E5): reachable only through landing-zone provider routes, never as a factory system. */
const MODEL_PROVIDER_HOST = /(^|\.)(api\.anthropic\.com|api\.openai\.com|api\.x\.ai|generativelanguage\.googleapis\.com|openai\.azure\.com)$|(^|[.-])aiplatform\.googleapis\.com$|(^|\.)bedrock(-[a-z-]+)?\.[a-z0-9.-]*(amazonaws\.com(\.cn)?|api\.aws)$|^bedrock(-runtime)?[.-]/;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Detects pseudo-tool syntax leaks where an LLM simulates tool execution in raw text rather than emitting structured tool_calls.
 * Returns the name of the leaked tool if detected, else undefined.
 */
export function detectToolSyntaxLeak(content: string, toolNames: string[]): string | undefined {
  if (!content || toolNames.length === 0) return undefined;
  for (const name of toolNames) {
    const escaped = escapeRegex(name);
    const invocationRegex = new RegExp(
      `(?:\\b${escaped}\\s*[:(]\\s*\\{|<tool_use>\\s*<name>\\s*${escaped}\\s*</name>|\`\`\`[a-z]*\\s*${escaped}\\s*:\\s*\\{|["']name["']\\s*:\\s*["']${escaped}["'])`,
      'i',
    );
    if (invocationRegex.test(content)) {
      return name;
    }
  }
  return undefined;
}

/** How a forwarded call ended. No `status`: no answer had begun. `mayBeBilled`: a provider may charge for it all the same. */
type Ended = { status?: number; broken: boolean; mayBeBilled: boolean };
/** `finishWhenGone`: the call goes on when the caller leaves (its cost is known only at the end). `idleMs`: 0 for no limit. */
type Flow = { finishWhenGone?: boolean; idleMs?: number };

/** K3: the longest a route's or connection's credential, and a model provider's key, may be used after its source changed. */
const ROUTE_CREDENTIAL_MS = 60_000;
const PROVIDER_KEY_MS = 5 * 60_000;

/** The most of a JSON answer kept to read its usage from. */
const MAX_KEPT_ANSWER_BYTES = 16 * 1024 * 1024;
/** How long a model provider may stay silent. Long answers that are not streamed arrive all at once. */
const MODEL_IDLE_MS = 300_000;

/** M2: under the agent runtime's 300 s, with room for the answer to reach it. */
const MODEL_DEADLINE_MS = 285_000;

/** M2: how long a provider that was asked for a stream may send nothing while another model could still answer. */
const MODEL_SILENCE_MS = 60_000;

/** The caller closed its connection before it was answered. */
function callerLeft(res: http.ServerResponse): boolean {
  return res.destroyed && !res.writableFinished;
}

/** E3: what a graceful shutdown needs from the gatekeeper-egress. See `installGracefulShutdown`. */
export type EgressDrain = { idle(): Promise<void>; abandon(): void; flush(): Promise<void> };
const drains = new WeakMap<http.Server, EgressDrain>();

export function egressDrain(server: http.Server): EgressDrain {
  const d = drains.get(server);
  if (!d) throw new Error('not a gatekeeper-egress server');
  return d;
}

export function createGatekeeperEgress(opts: GatekeeperEgressOptions): http.Server {
  for (const r of opts.routes) {
    const problem = routeProblem(r);
    if (problem) throw new Error(`route ${r.id}: ${problem}`);
  }
  const badTemplate = opts.addonUpstream ? addonTemplateProblem(opts.addonUpstream) : undefined;
  if (badTemplate) throw new Error(`the add-on address ${badTemplate}`);
  /** Landing-zone routes (model routes, §6.9): fixed for this process. Factory systems (E10) never replace one. */
  const staticRoutes = new Map(opts.routes.map((r) => [r.id, r]));
  /** Static routes plus the factory's approved systems, rebuilt whole on every refresh so a removed system stops at once. */
  const routes = new Map(staticRoutes);
  let lastRouteRefresh = 0;
  let lastMissRefresh = 0;
  const ROUTE_REFRESH_INTERVAL_MS = opts.routeRefreshIntervalMs ?? 10_000;
  /** An unknown route id refreshes at most this often, so unknown ids cannot flood the control plane (GAP-056). */
  const MISS_REFRESH_INTERVAL_MS = Math.min(2_000, ROUTE_REFRESH_INTERVAL_MS);

  let inflight: Promise<void> | undefined;
  /** What the last successful load logged (agent-factory #479): log again only on a change or after a failure. */
  let lastLoadedSet: string | undefined;
  let lastIgnored = '';
  let routesFailed = false;
  const cachedPlatformCredentials = new Set<string>();
  /** Hosts each platform credential may be sent to: the upstreams of the approved systems that hold it (GAP-182). */
  const cachedCredentialHosts = new Map<string, Set<string>>();
  let lastRouteFailure = 0;
  /**
   * Refresh factory systems when stale or on an unknown id; concurrent callers share one fetch. A call waits for it only
   * when the systems it would be judged on are well out of date; a refresh that has just failed is not waited for again.
   */
  async function ensureRoutes(targetRouteId?: string): Promise<void> {
    if (!opts.control.systemRoutes) return;
    const now = Date.now();
    const known = lastRouteRefresh > 0 && (!targetRouteId || routes.has(targetRouteId));
    if (known && now - lastRouteFailure < MISS_REFRESH_INTERVAL_MS) return;
    if (known && now - lastRouteRefresh < 2 * ROUTE_REFRESH_INTERVAL_MS) return void refreshShared(targetRouteId);
    return refreshShared(targetRouteId);
  }

  async function refreshShared(targetRouteId?: string): Promise<void> {
    if (inflight) return inflight;
    inflight = refreshRoutes(targetRouteId).finally(() => (inflight = undefined));
    return inflight;
  }

  async function refreshRoutes(targetRouteId?: string): Promise<void> {
    if (!opts.control.systemRoutes) return;
    const now = Date.now();
    const miss = Boolean(targetRouteId && !routes.has(targetRouteId) && now - lastMissRefresh >= MISS_REFRESH_INTERVAL_MS);
    if (!miss && now - lastRouteRefresh < ROUTE_REFRESH_INTERVAL_MS) return;
    if (miss) lastMissRefresh = now;
    let remotePayload: Route[] | { routes: Route[]; platformCredentials?: string[]; platformCredentialHosts?: Record<string, string[]> };
    try {
      remotePayload = await opts.control.systemRoutes();
    } catch (err) {
      // Keep the last known systems: a control-plane restart must not cut every agent off.
      console.error(`[gatekeeper-egress] system routes refresh: ${err instanceof Error ? err.message : String(err)}`);
      routesFailed = true;
      lastRouteFailure = Date.now();
      return;
    }
    const remote = Array.isArray(remotePayload) ? remotePayload : remotePayload?.routes;
    if (!Array.isArray(remote)) return;
    if (!Array.isArray(remotePayload) && Array.isArray(remotePayload.platformCredentials)) {
      cachedPlatformCredentials.clear();
      for (const name of remotePayload.platformCredentials) {
        if (/^[A-Z][A-Z0-9_]*$/.test(name)) cachedPlatformCredentials.add(name);
      }
    }
    if (!Array.isArray(remotePayload) && remotePayload.platformCredentialHosts && typeof remotePayload.platformCredentialHosts === 'object') {
      cachedCredentialHosts.clear();
      for (const [name, hosts] of Object.entries(remotePayload.platformCredentialHosts)) {
        if (/^[A-Z][A-Z0-9_]*$/.test(name) && Array.isArray(hosts)) cachedCredentialHosts.set(name, new Set(hosts.filter((h) => typeof h === 'string')));
      }
    }
    routes.clear();
    for (const [id, r] of staticRoutes) routes.set(id, r);
    const ignored: string[] = [];
    for (const r of remote) {
      const problem = staticRoutes.has(r?.id) ? 'id is a landing-zone route' : routeProblem(r, true, opts.allowHttpSystems === true);
      if (problem) {
        ignored.push(`[gatekeeper-egress] system ${String(r?.id)} ignored: ${problem}`);
        continue;
      }
      routes.set(r.id, r);
    }
    lastRouteRefresh = Date.now();
    // Refreshes are lazy and an agent can drive them, so these lines appear on a change (or a recovery), not per refresh.
    if (ignored.join('\n') !== lastIgnored) for (const line of ignored) console.error(line);
    lastIgnored = ignored.join('\n');
    const set = [...routes.keys()].sort().join(',');
    if (set !== lastLoadedSet || routesFailed) console.log(`[gatekeeper-egress] routes loaded (${routes.size})`);
    lastLoadedSet = set;
    routesFailed = false;
  }

  /**
   * The control plane may be restarting in the same deploy, so the first fetch retries with backoff, a bounded number
   * of times. After that, routes still load lazily on the next request or health check.
   */
  async function loadRoutesAtStart(): Promise<void> {
    if (!opts.control.systemRoutes) return;
    const delays = opts.routeStartRetryMs ?? [500, 1_000, 2_000, 4_000, 8_000, 15_000];
    for (let attempt = 0; ; attempt++) {
      await ensureRoutes();
      if (lastRouteRefresh > 0) return;
      if (attempt >= delays.length) {
        console.error(`[gatekeeper-egress] routes not loaded after ${attempt + 1} attempts; they load on the next request`);
        return;
      }
      await new Promise<void>((r) => setTimeout(r, delays[attempt]).unref?.());
    }
  }

  void loadRoutesAtStart();

  let activeCatalog: ModelCatalog = { ...(opts.modelCatalog ?? {}) };
  let activeDefaultModel: string | undefined = opts.defaultModel;
  let lastCatalogRefresh = 0;
  /** A catalog fetch has succeeded (GAP-171). A failed boot fetch, e.g. while the control plane restarts, does not count. */
  let catalogLoaded = false;
  const CATALOG_REFRESH_INTERVAL_MS = opts.routeRefreshIntervalMs ?? 10_000;
  let catalogInflight: Promise<void> | undefined;

  async function ensureCatalog(): Promise<void> {
    if (!opts.control.modelCatalog) return;
    if (catalogInflight) return catalogInflight;
    catalogInflight = refreshCatalog().finally(() => (catalogInflight = undefined));
    return catalogInflight;
  }

  async function refreshCatalog(): Promise<void> {
    if (!opts.control.modelCatalog) return;
    const now = Date.now();
    if (now - lastCatalogRefresh < CATALOG_REFRESH_INTERVAL_MS) return;
    try {
      const remote = await opts.control.modelCatalog();
      if (remote && typeof remote === 'object' && !Array.isArray(remote)) {
        const rawCatalog = ('models' in remote && remote.models) ? remote.models : ('catalog' in remote && remote.catalog) ? remote.catalog : remote;
        const valid: ModelCatalog = {};
        for (const [k, v] of Object.entries(rawCatalog as Record<string, unknown>)) {
          if (v && typeof v === 'object' && typeof (v as any).provider === 'string' && typeof (v as any).id === 'string') {
            valid[k] = v as CatalogEntry;
          }
        }
        activeCatalog = valid;
        catalogLoaded = true;
        // The control plane's default is the configuration (M2, GAP-181): when the payload carries `default`, it replaces
        // the seed, and null clears it, so a retired default is never served.
        if ('default' in remote) {
          const d = (remote as { default?: unknown }).default;
          activeDefaultModel = typeof d === 'string' && d ? d : undefined;
        }
      }
    } catch (err) {
      console.error(`[gatekeeper-egress] model catalog refresh: ${err instanceof Error ? err.message : String(err)}`);
    }
    lastCatalogRefresh = Date.now();
  }

  void ensureCatalog();

  const ttl = opts.contextTtlMs ?? 1000;
  const nowMs = opts.now ?? Date.now;

  const privateHosts = new Set((opts.privateHosts ?? []).map((h) => h.trim().toLowerCase().replace(/\.(?=$|:)/, '')).filter(Boolean));
  for (const h of privateHosts) {
    if (!isAddonHost(h)) continue;
    // §6.20 AS6: listing an add-on's address must not open a second way to it.
    privateHosts.delete(h);
    console.error(`[gatekeeper-egress] private host ${h} ignored: an add-on is reached at /addons/<name> only`);
  }
  const listedPrivate = (host: string, port: number): boolean => privateHosts.has(normalHost(host)) || privateHosts.has(`${normalHost(host)}:${port}`);
  /** §6.20 AS6: the routes handleAddon made. Nothing else in this process can make a route that may reach an add-on. */
  const addonRoutes = new WeakSet<Route>();
  /** E1: how far a route may reach. A landing-zone route is the operator's own choice and may be private. */
  function reachOf(route: Route, dest: URL): Reach {
    if (addonRoutes.has(route)) return 'private';
    if (staticRoutes.get(route.id) === route || opts.allowHttpSystems === true) return 'private';
    return listedPrivate(dest.hostname, Number(dest.port) || (dest.protocol === 'https:' ? 443 : 80)) ? 'private' : 'public';
  }

  type Tunnel = { runId: string; agentId: string; host: string; port: number; close(reason: string): void };
  const tunnels = new Set<Tunnel>();
  let tunnelTimer: NodeJS.Timeout | undefined;
  /** When each run with an open tunnel was last known to be allowed, and the runs being checked now. */
  const lastAllowed = new Map<string, number>();
  const checking = new Set<string>();

  /** E4: why an open tunnel must close, or undefined. The same rules that admitted it. */
  function tunnelProblem(ctx: RunContext | null, t: Tunnel): string | undefined {
    if (!ctx || ctx.run.agentId !== t.agentId || !ctx.run.live) return 'run_not_live';
    const halted = haltedReason(ctx);
    if (halted) return halted;
    if (roleDeniedHost(readRoleAccess(ctx.access), routes, t.host)) return 'role_not_allowed';
    return ctx.helperOf || !isHostAllowed(ctx.policy, t.host, t.port) ? 'host_not_allowed' : undefined;
  }

  async function checkTunnelsOf(runId: string): Promise<void> {
    if (checking.has(runId)) return;
    checking.add(runId);
    try {
      const ctx = await opts.control.runContext(runId);
      lastAllowed.set(runId, Date.now());
      for (const t of [...tunnels]) {
        const why = t.runId === runId ? tunnelProblem(ctx, t) : undefined;
        if (why) t.close(why);
      }
    } catch {
      // A control-plane restart is short: a tunnel outlives it, but not a run nobody can vouch for.
    } finally {
      checking.delete(runId);
    }
  }

  function sweepTunnels(): void {
    const now = Date.now();
    for (const runId of new Set([...tunnels].map((t) => t.runId))) {
      if (now - (lastAllowed.get(runId) ?? now) > (opts.tunnelGraceMs ?? 30_000)) for (const t of [...tunnels]) if (t.runId === runId) t.close('run_unchecked');
      void checkTunnelsOf(runId);
    }
  }

  function trackTunnel(t: Tunnel): void {
    tunnels.add(t);
    if (!lastAllowed.has(t.runId)) lastAllowed.set(t.runId, Date.now());
    tunnelTimer ??= setInterval(sweepTunnels, opts.tunnelCheckMs ?? 1000);
    tunnelTimer.unref?.();
  }

  function untrackTunnel(t: Tunnel): void {
    tunnels.delete(t);
    if (![...tunnels].some((o) => o.runId === t.runId)) lastAllowed.delete(t.runId);
    if (!tunnels.size && tunnelTimer) {
      clearInterval(tunnelTimer);
      tunnelTimer = undefined;
    }
  }

  /** E3: calls in progress (each entry ends one) and rows on their way, so a shutdown can wait for both. */
  const active = new Set<() => void>();
  const pendingRows = new Set<Promise<void>>();
  let stopping = false;

  const limit = opts.maxBodyBytes ?? 10 * 1024 * 1024;
  const upstreamTimeoutMs = opts.upstreamTimeoutMs;
  const ctxCache = new Map<string, { at: number; ctx: RunContext }>();
  /** E4: budget held for model calls, and spend whose ledger write the control plane has not yet acknowledged. */
  const holds = new BudgetHolds();
  /** When each context was asked for: a cost accepted after that is not in its `spend`. */
  const contextAsOf = new WeakMap<RunContext, number>();
  const tpm = new Map<string, { windowStart: number; tokens: number }>();
  /** K3: route credentials by name, connection tokens by agent, and provider keys: each kept for a short time only. */
  const credCache = new CredentialCache<string>(ROUTE_CREDENTIAL_MS, nowMs);
  const providerKeys = new CredentialCache<string>(PROVIDER_KEY_MS, nowMs);
  /** What the control plane last said about each agent's credentials (H4): a change drops what is kept. */
  const credentialGenerations = new Map<string, unknown>();
  /** Keymaster access tokens by agent × connection, until 60s before expiry. */
  const connCache = new CredentialCache<{ token: string; expiresAtMs: number }>(ROUTE_CREDENTIAL_MS, nowMs);
  /** #777: resolved 1:1 Buzz DM channels cached by `(wsUrl, agentId, recipientPubkey)`. */
  const buzzDmChannels = new Map<string, string>();
  const secretValues = new Set<string>();
  const billingSessions = billingSessionCache({
    now: opts.now,
    assume: (parsed) =>
      assumeBillingRole(parsed, {
        now: opts.now,
        fetchImpl: opts.stsFetch,
        stsEndpoint: opts.stsEndpoint,
        secretValues,
      }),
  });
  const gcpTokens = gcpTokenCache({
    now: opts.now,
    mint: (sa) =>
      mintGcpAccessToken(sa, {
        now: opts.now,
        fetchImpl: opts.gcpTokenFetch,
        tokenUrl: opts.gcpTokenUrl,
        secretValues,
      }),
  });
  /** AP3: each run's recent final answers, to footnote the replies built from them. */
  const replies = new ReplyBook();
  const trustedModelHosts = new Set((opts.trustedModelHosts ?? []).map((h) => h.toLowerCase()));
  /** GAP-182: whether a key may be sent to a host: its built-in vendor host, an approved system holding it, or a trusted host. */
  const keyBoundTo = async (secretName: string, rawHost: string): Promise<boolean> => {
    const host = rawHost.toLowerCase();
    if (BUILTIN_PROVIDER_HOSTS[secretName]?.includes(host) || trustedModelHosts.has(host) || cachedCredentialHosts.get(secretName)?.has(host)) return true;
    await ensureRoutes();
    return Boolean(cachedCredentialHosts.get(secretName)?.has(host));
  };
  const resolveSecret = async (secretName: string, target: { host: string }): Promise<string> => {
    // GAP-169: a completion reads only a platform credential (GAP-167), the same names vendor discovery may read.
    if (!BUILTIN_PROVIDER_SECRETS.includes(secretName)) {
      await ensureRoutes();
      if (!cachedPlatformCredentials.has(secretName)) throw new Error(`secret ${secretName} is not a platform credential`);
    }
    // GAP-182: a key goes only to its built-in vendor host, the upstream of an approved system that holds it, or a host
    // the operator trusts. Nothing is read for any other destination.
    if (!(await keyBoundTo(secretName, target.host))) throw new Error(`secret ${secretName} is not bound to host ${target.host.toLowerCase()}`);
    return (await providerKeys.get(secretName, async () => (await readProviderKey(secretName)) || undefined)) ?? '';
  };
  const readProviderKey = async (secretName: string): Promise<string> => {
    // 1. SecretProvider takes precedence over ambient container env (§6.9 M3, §6.11 K5)
    if (opts.providers && opts.providers.length > 0) {
      try {
        const bound = await bindSecrets([secretName], opts.providers);
        if (bound.ok && bound.env[secretName]?.trim()) {
          const val = bound.env[secretName].trim();
          if (val.length >= 4) secretValues.add(val);
          return val;
        }
      } catch {
        // Fall through to ambient secret resolution
      }
    }
    // 2. Container environment variables fallback
    const fromEnv = (process.env[secretName] ?? (secretName === 'GEMINI_API_KEY' ? process.env.GOOGLE_API_KEY : undefined))?.trim();
    if (fromEnv) {
      if (fromEnv.length >= 4) secretValues.add(fromEnv);
      return fromEnv;
    }
    // 3. Ambient provider secret lookup (GCP Secret Manager if configured)
    const ambient = await resolveProviderSecret(secretName);
    if (ambient && ambient.length >= 4) secretValues.add(ambient);
    return ambient;
  };
  const modelAdapters = Object.fromEntries(
    Object.entries(opts.modelAdapters ?? defaultModelAdapters({ resolveSecret, fetch: opts.modelFetch })).map(([provider, adapter]): [string, ModelAdapter] => [
      provider,
      {
        async complete(entry, req, call) {
          const started = nowMs();
          try {
            return await adapter.complete(entry, req, call);
          } catch (err) {
            // K3: a kept key the provider rejects may have been rotated: read it again and try once more.
            const rejected = err instanceof ModelUpstreamError && err.upstreamStatus === 401;
            if (rejected && providerKeys.drop(undefined, started)) return adapter.complete(entry, req, call);
            throw err;
          }
        },
      },
    ]),
  );

  // ---- subscription models (M5(3), (6), (7)) ------------------------------------------------------
  // The Responses adapter asks the Keymaster (through the control plane) for the connection's access token on every call
  // and sends it only to the connection template's inference host. A subscription entry never reaches an API-key adapter.
  const subscriptionOptions = {
    token: async (connection: string, tokenOpts?: { invalidate?: boolean }): Promise<SubscriptionTokenResult> =>
      opts.control.subscriptionToken
        ? opts.control.subscriptionToken({ connection, ...(tokenOpts?.invalidate ? { invalidate: true } : {}) })
        : { ok: false, kind: 'unavailable', message: 'no subscription token source' },
    version: opts.version ?? '0.0.0',
    fetch: opts.modelFetch,
    onToken: (t: string) => {
      if (t.length >= 4) secretValues.add(t);
    },
  };
  const subscriptionAdapter = opts.subscriptionAdapter ?? subscriptionResponses(subscriptionOptions);
  /** The adapters that may serve this entry: a subscription entry only ever gets the subscription adapter. */
  const adaptersFor = (entry: CatalogEntry): Record<string, ModelAdapter> => (isSubscriptionEntry(entry) ? { [entry.provider]: subscriptionAdapter } : modelAdapters);

  /** M5(7a), (8): the control plane holds the windows and per-agent daily caps; this is a few seconds' cache of its list. */
  const WINDOW_CACHE_MS = opts.subscriptionWindowCacheMs ?? 5_000;
  const RECONSENT_CACHE_MS = 5_000;
  let windowCache: { at: number; map: Map<string, LimitWindowView>; caps: Map<string, SubscriptionCapView> } | undefined;
  /** Only when the control client has no window store (a single instance). */
  const localWindows = new Map<string, LimitWindowView>();
  /** In-process day token totals per `(connection, agentId)` for single-instance mode and 0ms unacked cap enforcement. */
  const localAgentDayTokens = new Map<string, { utcDay: string; unacked: number; total: number }>();
  /** Connections whose grant was just found to need re-consent: skipped without asking the Keymaster again for a moment. */
  const reconsentUntil = new Map<string, number>();
  const probing = new Set<string>();
  const windowLive = (w: LimitWindowView | undefined): LimitWindowView | undefined => (w && (!w.resetAt || Date.parse(w.resetAt) > nowMs()) ? w : undefined);
  const capLive = (c: SubscriptionCapView | undefined): SubscriptionCapView | undefined =>
    c && Date.parse(c.resetAt) > nowMs() ? c : undefined;

  function normalizeWindowsPayload(
    raw: LimitWindowView[] | { windows: LimitWindowView[]; caps?: SubscriptionCapView[] },
  ): { windows: LimitWindowView[]; caps: SubscriptionCapView[] } {
    if (Array.isArray(raw)) return { windows: raw, caps: [] };
    return { windows: raw.windows ?? [], caps: raw.caps ?? [] };
  }

  async function refreshWindowsIfStale(): Promise<void> {
    if (!opts.control.subscriptionWindows) return;
    if (!windowCache || nowMs() - windowCache.at >= WINDOW_CACHE_MS) {
      try {
        const raw = await opts.control.subscriptionWindows();
        const { windows, caps } = normalizeWindowsPayload(raw);
        windowCache = {
          at: nowMs(),
          map: new Map(windows.map((w) => [w.connection, w])),
          caps: new Map(caps.map((c) => [`${c.connection}\u0000${c.agentId}`, c])),
        };
      } catch (err) {
        // Keep serving the last list; with none, serve as if no window were open (the vendor reports the limit again).
        console.error(`[gatekeeper-egress] subscription windows: ${err instanceof Error ? err.message : String(err)}`);
        windowCache = { at: nowMs(), map: windowCache?.map ?? new Map(), caps: windowCache?.caps ?? new Map() };
      }
    }
  }

  async function windowFor(connection: string): Promise<LimitWindowView | undefined> {
    if (!opts.control.subscriptionWindows) return windowLive(localWindows.get(connection));
    await refreshWindowsIfStale();
    const held = windowCache!.map.get(connection);
    const live = windowLive(held);
    if (held && !live) {
      // The vendor's reset time has passed: the connection is served again, and the control plane is told so the close is ledgered now.
      windowCache!.map.delete(connection);
      void opts.control.subscriptionWindow?.({ connection, action: 'close', by: 'reset' }).catch(() => undefined);
    }
    return live;
  }

  async function capFor(entry: CatalogEntry, agentId: string): Promise<{ resetAt: string } | undefined> {
    if (!entry.connection) return undefined;
    const key = `${entry.connection}\u0000${agentId}`;
    if (opts.control.subscriptionWindows) {
      await refreshWindowsIfStale();
      const held = capLive(windowCache?.caps.get(key));
      if (held) return { resetAt: held.resetAt };
    }
    if (entry.dailyTokenCap !== undefined && entry.dailyTokenCap > 0) {
      const today = new Date(nowMs()).toISOString().slice(0, 10);
      const loc = localAgentDayTokens.get(key);
      if (loc && loc.utcDay === today && loc.total >= entry.dailyTokenCap) {
        const resetAt = new Date(Date.parse(`${today}T00:00:00.000Z`) + 86_400_000).toISOString();
        return { resetAt };
      }
    }
    return undefined;
  }

  /** A vendor limit opens the connection's window (idempotent in the control plane); returns it. */
  async function openWindow(err: SubscriptionLimitError): Promise<LimitWindowView> {
    const fallback: LimitWindowView = { connection: err.connection, kind: err.kind, code: err.vendorCode, openedAt: new Date(nowMs()).toISOString(), ...(err.resetAt ? { resetAt: err.resetAt } : {}) };
    let w = fallback;
    if (opts.control.subscriptionWindow) {
      try {
        const r = await opts.control.subscriptionWindow({ connection: err.connection, action: 'open', kind: err.kind, code: err.vendorCode, ...(err.resetAt ? { resetAt: err.resetAt } : {}) });
        if (r.window) w = r.window;
      } catch (e) {
        console.error(`[gatekeeper-egress] subscription window open: ${e instanceof Error ? e.message : String(e)}`);
      }
      windowCache = {
        at: windowCache?.at ?? nowMs(),
        map: new Map([...(windowCache?.map ?? []), [w.connection, w]]),
        caps: windowCache?.caps ?? new Map(),
      };
    } else if (!windowLive(localWindows.get(err.connection))) {
      localWindows.set(err.connection, w);
    }
    return w;
  }

  /** Why a call must skip this subscription entry right now (M5(6), (7), (8)), or undefined when it may be tried. */
  async function subscriptionSkip(
    entry: CatalogEntry,
    agentId: string,
  ): Promise<{ reason: 'subscription_limit_reached' | 'subscription_needs_reconsent' | 'subscription_cap_reached'; resetAt?: string } | undefined> {
    const connection = entry.connection!;
    if ((reconsentUntil.get(connection) ?? 0) > nowMs()) return { reason: 'subscription_needs_reconsent' };
    const w = await windowFor(connection);
    if (w) {
      void probeIfDue(connection, w);
      return { reason: 'subscription_limit_reached', ...(w.resetAt ? { resetAt: w.resetAt } : {}) };
    }
    const cap = await capFor(entry, agentId);
    if (cap) {
      return { reason: 'subscription_cap_reached', resetAt: cap.resetAt };
    }
    return undefined;
  }

  /**
   * M5(7): a window with no vendor reset time ends when a probe succeeds: one minimal factory-paid request on the connection,
   * at most hourly (the control plane hands out the slot to one caller), never an agent's call. A needs-re-consent grant is
   * never probed.
   */
  async function probeIfDue(connection: string, w: LimitWindowView): Promise<void> {
    if (w.resetAt || probing.has(connection) || (reconsentUntil.get(connection) ?? 0) > nowMs()) return;
    probing.add(connection);
    try {
      if (!catalogLoaded) await ensureCatalog();
      const entry = Object.values(activeCatalog).find((e) => isSubscriptionEntry(e) && e.connection === connection);
      if (!entry) return;
      if (opts.control.subscriptionWindow) {
        const slot = await opts.control.subscriptionWindow({ connection, action: 'probe' });
        if (!slot.granted) return;
      } else {
        const last = localProbeAt.get(connection) ?? 0;
        if (nowMs() - last < 3_600_000) return;
        localProbeAt.set(connection, nowMs());
      }
      try {
        await subscriptionAdapter.complete(entry, { messages: [{ role: 'user', content: 'ping' }], maxTokens: 1 });
      } catch (err) {
        if (err instanceof SubscriptionNeedsReconsentError) reconsentUntil.set(connection, nowMs() + RECONSENT_CACHE_MS);
        return; // still limited, or unreachable: the window stays open and the next hourly slot tries again
      }
      if (opts.control.subscriptionWindow) {
        await opts.control.subscriptionWindow({ connection, action: 'close', by: 'probe' });
        windowCache?.map.delete(connection);
      } else {
        localWindows.delete(connection);
      }
    } catch (err) {
      console.error(`[gatekeeper-egress] subscription probe: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      probing.delete(connection);
    }
  }
  const localProbeAt = new Map<string, number>();

  async function probeTick(): Promise<void> {
    try {
      const list = opts.control.subscriptionWindows
        ? normalizeWindowsPayload(await opts.control.subscriptionWindows()).windows
        : [...localWindows.values()];
      for (const w of list) if (windowLive(w)) await probeIfDue(w.connection, w);
    } catch (err) {
      console.error(`[gatekeeper-egress] subscription probe tick: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const probeTimer = (opts.subscriptionProbeIntervalMs ?? 60_000) > 0 ? setInterval(() => void probeTick(), opts.subscriptionProbeIntervalMs ?? 60_000) : undefined;
  probeTimer?.unref();
  const progress = opts.control.progress ? new ProgressEmitter((events) => opts.control.progress!(events), opts.progress) : undefined;
  /** Who asked for the call each response answers, for a refusal found while its answer is forwarded. */
  const askedBy = new WeakMap<http.ServerResponse, { ctx: RunContext; route: Route }>();
  /** The progress record of the call each response answers (§6.5). */
  const calls = new WeakMap<http.ServerResponse, ProgressCall>();

  /** Report this call's start now (or when its model is known) and its end when the response finishes. */
  function track(res: http.ServerResponse, ctx: RunContext, routeId: string): ProgressCall | undefined {
    if (!progress) return undefined;
    const call = new ProgressCall(progress, ctx.run.runId, ctx.run.agentId, routeId);
    calls.set(res, call);
    res.once('finish', () => call.end(res.statusCode));
    res.once('close', () => {
      // Closed before the response finished: the caller went away or the upstream broke mid-stream.
      if (!res.writableFinished) call.outcome ??= 'error';
      call.end(res.statusCode);
    });
    return call;
  }

  /** RT3: requests of which something may have gone upstream. */
  const sentOn = new WeakSet<http.ServerResponse>();
  function sayNotSent(res: http.ServerResponse) {
    if (!sentOn.has(res) && !res.headersSent) res.setHeader(NOT_SENT_HEADER, '1');
  }

  function markOutcome(res: http.ServerResponse, outcome: 'denied' | 'timeout' | 'error') {
    const call = calls.get(res);
    if (call && !call.outcome) call.outcome = outcome;
  }
  const m = opts.meter
    ? {
        requests: opts.meter.createCounter('factory.gatekeeper-egress.requests', { description: 'Egress requests by route and outcome' }),
        latency: opts.meter.createHistogram('factory.gatekeeper-egress.upstream.duration', { unit: 's' }),
        tokens: opts.meter.createCounter('factory.gatekeeper-egress.tokens', { description: 'Metered LLM tokens' }),
        rowsLost: opts.meter.createCounter('factory.gatekeeper-egress.ledger.unaccepted', { description: 'Ledger rows the control plane did not accept' }),
        cost: opts.meter.createCounter('factory.gatekeeper-egress.cost', { unit: 'USD' }),
        // The names a landing zone alarms on (SERVICE_METRICS in packages/inspector). One series each, so no attributes.
        ledgerUnavailable: opts.meter.createCounter('factory.ledger.unavailable', { description: 'Calls refused because the ledger could not be reached' }),
        modelErrors: opts.meter.createCounter('factory.model.errors', { description: 'Model calls that failed at the provider' }),
      }
    : undefined;

  /**
   * Counts a model call that failed at the provider: a fault of its own, too busy, no whole answer, or our credential
   * refused. Not a request it found wrong, nor a caller that left. `upstream` is absent when no answer came.
   */
  function countModelError(upstream: number | undefined, status = upstream ?? 502) {
    if (upstream === undefined ? status >= 500 : upstream >= 500 || [401, 403, 408, 429].includes(upstream)) m?.modelErrors.add(1);
  }

  async function context(runId: string): Promise<RunContext | null> {
    const hit = ctxCache.get(runId);
    if (hit && Date.now() - hit.at < ttl) return hit.ctx;
    return loadContext(runId);
  }

  async function loadContext(runId: string): Promise<RunContext | null> {
    const asOf = Date.now();
    let ctx: RunContext | null;
    try {
      ctx = await opts.control.runContext(runId);
    } catch (err) {
      console.error(`[gatekeeper-egress] run ${runId}: ${err instanceof Error ? err.message : String(err)}`);
      throw Object.assign(new Error('control_plane_unavailable'), { status: 503, retryAfter: 2, controlPlaneAway: true });
    }
    if (ctx) {
      contextAsOf.set(ctx, asOf);
      // K3 (H4): the control plane changes this whenever a credential this agent may use is replaced, revoked or removed.
      const { agentId } = ctx.run;
      if (ctx.credentialGeneration !== undefined && ctx.credentialGeneration !== credentialGenerations.get(agentId)) {
        if (credentialGenerations.has(agentId)) {
          credCache.drop();
          providerKeys.drop();
          connCache.drop((k) => k.startsWith(`${agentId}\u0000`));
        }
        credentialGenerations.set(agentId, ctx.credentialGeneration);
      }
      ctxCache.set(runId, { at: Date.now(), ctx });
    }
    return ctx;
  }

  function payerOf(ctx: RunContext): Payer {
    return { runId: ctx.run.runId, agentId: ctx.run.agentId, helperOf: ctx.helperOf, limits: ctx.policy.budgetUsd, spend: ctx.spend, asOf: contextAsOf.get(ctx) ?? 0 };
  }

  /** E4: the factory's own services have no budget to fit in; every other payer does. */
  function budgeted(ctx: RunContext): boolean {
    return !(ctx.isBuiltin || SYSTEM_SERVICE_IDS.has(ctx.run.agentId));
  }

  function credentialSecretName(route: Route, ctx?: RunContext): string {
    if (!route.credential) return '';
    let name = route.credential.secret;
    if (ctx && (name.includes('{agent}') || name.includes('${agent}'))) {
      const agentVar = (ctx.helperOf ?? ctx.run.agentId).toUpperCase().replace(/[^A-Z0-9]/g, '_');
      name = name.replace(/\$\{agent\}|\{agent\}/gi, agentVar);
    }
    return name;
  }

  /** Every name a route's credential may be read under, in order. */
  function credentialNames(route: Route, ctx?: RunContext): string[] {
    if (!route.credential) return [];
    const name = credentialSecretName(route, ctx);
    return [
      name,
      name.toLowerCase(),
      name.toLowerCase().replace(/_/g, '-'),
      // A per-agent secret ({agent}_X) falls back to the shared X. Never to another route's secret: that would
      // send one service's credential to a different upstream.
      ...(route.credential.fallback === false ? [] : [route.credential.secret.replace(/\$\{agent\}|\{agent\}[_-]?/gi, '')]),
    ];
  }

  function evictCredential(route: Route, ctx?: RunContext) {
    if (!route.credential) return;
    const name = credentialSecretName(route, ctx);
    const { secret } = route.credential;
    credCache.drop((k) => k === name || k === secret);
  }

  async function credential(route: Route, ctx?: RunContext): Promise<string | undefined> {
    if (!route.credential) return undefined;
    // S1: a gated secret comes only from its checkout, for one approved request.
    if (gatedSecretOf(credentialNames(route, ctx), ctx?.gatedSecrets)) return undefined;
    const name = credentialSecretName(route, ctx);
    const value = await credCache.get(name, async () => {
      for (const cand of credentialNames(route, ctx)) {
        if (!cand) continue;
        const bound = await bindSecrets([cand], opts.providers);
        if (bound.ok && bound.env[cand]) {
          if (bound.env[cand].length >= 4) secretValues.add(bound.env[cand]);
          return bound.env[cand];
        }
      }
      return undefined;
    });
    return value ? formatCredential(route, value) : undefined;
  }

  function formatCredential(route: Route & { credential?: Route['credential'] }, value: string): string {
    if (!route.credential) return value;
    // Signing encodings need the JSON secret intact; `{}` in the body must not be treated as a format placeholder.
    if (route.credential.encoding === 'aws-sigv4' || route.credential.encoding === 'gcp-sa-jwt') return value;
    const formatted = (route.credential.format ?? '{}').replace('{}', value);
    // HTTP Basic (git over HTTPS): `x-access-token:{}` becomes `Basic base64(x-access-token:<token>)`.
    return route.credential.encoding === 'basic' ? `Basic ${Buffer.from(formatted).toString('base64')}` : formatted;
  }

  /**
   * GAP-256: the org a GitHub GraphQL call (`POST /graphql`, the only API for Projects v2) is for. GraphQL has no owner
   * in its path, so the agent names it in an `X-GitHub-Org` header, or the query's own `org`, `owner` or `login`
   * variable says it. `'*'`: no hint, so the control plane may pick the app's only chosen org. `null`: a hint that is
   * not a GitHub org name, refused. Keys are still minted only for an org an admin chose for the app.
   */
  function githubGraphqlOrg(req: http.IncomingMessage, raw: Buffer): string | null | undefined {
    const header = req.headers['x-github-org'];
    if (header !== undefined) return typeof header === 'string' && GITHUB_ORG.test(header.trim()) ? header.trim() : null;
    const body = tryJson(raw) as { variables?: Record<string, unknown> } | undefined;
    const vars = body && typeof body === 'object' && body.variables && typeof body.variables === 'object' ? body.variables : {};
    for (const k of ['org', 'owner', 'login']) {
      const v = vars[k];
      // A variable that is not an org name is GitHub's to refuse: the call keeps the route's own credential.
      if (typeof v === 'string') return GITHUB_ORG.test(v) ? v : undefined;
    }
    return '*';
  }

  /** GAP-256: whether this is a GraphQL call on a GitHub API route (the only place an org hint means anything). */
  function isGithubGraphql(route: Route, rest: string, req: http.IncomingMessage): boolean {
    if (!route.upstream || route.connection || req.method !== 'POST') return false;
    let host = '';
    try {
      host = new URL(route.upstream).hostname.toLowerCase();
    } catch {
      return false;
    }
    return githubAppHosts[host] === 'api' && rest.split('?')[0].replace(/\/+$/, '') === '/graphql';
  }

  /** Whether a route leads to GitHub's REST API or to its git service. */
  function githubKindOf(route: Route): 'api' | 'git' | undefined {
    return route.upstream && URL.canParse(route.upstream) ? githubAppHosts[new URL(route.upstream).hostname.toLowerCase()] : undefined;
  }

  /** #334: the GitHub org (owner) a call on a github.com route is for, or undefined (e.g. `/user`). */
  function githubOrgOf(route: Route, rest: string, graphql?: { req: http.IncomingMessage; raw: Buffer }): string | undefined {
    if (!route.upstream || route.connection) return undefined;
    let host = '';
    try {
      host = new URL(route.upstream).hostname.toLowerCase();
    } catch {
      return undefined;
    }
    const seg = rest.split('?')[0].split('/').filter(Boolean).map((x) => { try { return decodeURIComponent(x); } catch { return x; } });
    let org: string | undefined;
    const kind = githubAppHosts[host];
    if (graphql && isGithubGraphql(route, rest, graphql.req)) return githubGraphqlOrg(graphql.req, graphql.raw) ?? undefined;
    if (kind === 'api') org = seg[0] === 'repos' || seg[0] === 'orgs' || seg[0] === 'users' ? seg[1] : undefined;
    else if (kind === 'git') org = seg[0];
    return org && GITHUB_ORG.test(org) ? org : undefined;
  }

  const githubAppHosts: Record<string, 'api' | 'git'> = opts.githubAppHosts ?? { 'api.github.com': 'api', 'github.com': 'git' };
  /**
   * #334, #506: the agent's GitHub App key for this call, formatted like the route's credential, or undefined to fall back.
   * A helper gets its parent's app key; read-only was already enforced before this, so it can still only read.
   * Each call asks the control plane with this run's own runId. There is no shared request and no cached token.
   */
  async function githubAppCredential(route: Route, ctx: RunContext, rest: string, graphql?: { req: http.IncomingMessage; raw: Buffer }): Promise<{ header: string; org: string } | undefined> {
    if (!opts.control.githubAppToken) return undefined;
    const control = opts.control as Required<Pick<typeof opts.control, 'githubAppToken'>>;
    const org = githubOrgOf(route, rest, graphql);
    if (!org) return undefined;
    const agentId = ctx.helperOf ?? ctx.run.agentId;
    const t0 = Date.now();
    let hit: { token: string; org: string };
    try {
      // '*' (a GraphQL call with no org hint) asks without an org: the control plane uses the app's only chosen org.
      const r = await control.githubAppToken({ runId: ctx.run.runId, agentId, ...(org === '*' ? {} : { org }) });
      if (!r.ok) {
        // #501: a refusal used to be silent. 4xx refusals (no app, org not chosen) are routine; log the rest.
        if (r.status >= 500) console.error(`[gatekeeper-egress] github app token ${route.id} for ${agentId}/${org}: ${r.status} ${r.error} after ${Date.now() - t0} ms; using the route credential`);
        return undefined;
      }
      if (r.accessToken.length >= 4) secretValues.add(r.accessToken);
      hit = { token: r.accessToken, org: org === '*' ? r.org ?? org : org };
    } catch (err: unknown) {
      console.error(`[gatekeeper-egress] github app token ${route.id} for ${agentId}/${org}: ${err instanceof Error ? err.message : String(err)} after ${Date.now() - t0} ms; using the route credential`);
      return undefined;
    }
    const host = new URL(route.upstream!).hostname.toLowerCase();
    // git over HTTPS takes Basic x-access-token:<key>; the REST API takes `token <key>`.
    const header = githubAppHosts[host] === 'git' ? `Basic ${Buffer.from(`x-access-token:${hit.token}`).toString('base64')}` : `token ${hit.token}`;
    return { header, org: hit.org };
  }

  async function connectionToken(route: Route, ctx: RunContext): Promise<ConnectionTokenResult> {
    if (!opts.control.connectionToken) return { ok: false, status: 503, error: 'connections_unavailable' };
    const key = `${ctx.run.agentId}\u0000${route.connection}\u0000${(route.scopes ?? []).join(' ')}`;
    let refusal: ConnectionTokenResult | undefined;
    const kept = await connCache.get(
      key,
      async () => {
        const r = await opts.control.connectionToken!({
          runId: ctx.run.runId,
          agentId: ctx.run.agentId,
          connection: route.connection!,
          ...(route.scopes?.length ? { scopes: route.scopes } : {}),
        });
        if (!r.ok) return void (refusal = r);
        if (r.accessToken.length >= 4) secretValues.add(r.accessToken);
        return { token: r.accessToken, expiresAtMs: Date.parse(r.expiresAt) || nowMs() + 5 * 60_000 };
      },
      (t) => t.expiresAtMs - 60_000,
    );
    return kept ? { ok: true, accessToken: kept.token, expiresAt: new Date(kept.expiresAtMs).toISOString() } : refusal!;
  }

  /** Forward an HTTP route call with the agent's Keymaster connection token injected (§6.11 K3/K4). */
  async function handleConnection(req: http.IncomingMessage, res: http.ServerResponse, ctx: RunContext, route: Route, rest: string, raw: Buffer) {
    const host = route.upstream ? new URL(route.upstream).hostname : undefined;
    let tok: ConnectionTokenResult;
    try {
      tok = await connectionToken(route, ctx);
    } catch (err) {
      console.error(`[gatekeeper-egress] connection token ${route.id}: ${err instanceof Error ? err.message : String(err)}`);
      tok = { ok: false, status: 503, error: 'connection_unavailable' };
    }
    if (!tok.ok) {
      if (tok.error === 'needs_reconsent') {
        m?.requests.add(1, { route: route.id, outcome: 'needs_reconsent', agent: ctx.run.agentId });
        ledger(ctx, route, { type: 'action', action: 'CONNECTION_NEEDS_RECONSENT', connection: route.connection, provider: tok.provider, host });
        return send(res, 428, { error: 'needs_reconsent', provider: tok.provider, connectUrl: tok.connectUrl });
      }
      return deny(res, ctx, route, tok.status >= 400 && tok.status < 600 ? tok.status : 503, 'connection_unavailable', { connection: route.connection });
    }
    const status = await forward(req, res, route, rest, raw, `Bearer ${tok.accessToken}`);
    if (status === 401) {
      // The upstream rejected the token: drop it so the next call asks the Keymaster again.
      connCache.drop((k) => k.startsWith(`${ctx.run.agentId}\u0000${route.connection}\u0000`));
    }
    sawAnswer(ctx, route, req.method, status);
    ledger(ctx, route, { type: 'action', action: status === 401 ? 'RUNTIME_AUTH_FAILURE' : 'EGRESS', connection: route.connection, host, status });
  }

  /** Every ledger row leaves through here, so none is unbounded. */
  const writeRow = (event: Record<string, unknown>): Promise<void> => {
    const row = opts.control.ledger(boundedRow(event));
    const settledRow = row.then(() => {}, () => {}).finally(() => pendingRows.delete(settledRow));
    pendingRows.add(settledRow);
    return row;
  };

  /** Resolves true once the control plane has accepted the event. */
  function ledger(ctx: RunContext, route: Route, event: Record<string, unknown>): Promise<boolean> {
    return writeRow({
        agentId: ctx.run.agentId,
        runId: ctx.run.runId,
        actor: `run:${ctx.run.agentId}`,
        route: route.id,
        ...event,
      }).then(
        () => true,
        (err) => {
          m?.rowsLost.add(1, { route: route.id, agent: ctx.run.agentId });
          console.error(`[gatekeeper-egress] ledger write failed for ${ctx.run.runId}: ${err instanceof Error ? err.message : String(err)}`);
          return false;
        },
      );
  }

  /** Why this run may send nothing at all right now, or undefined. */
  function haltedReason(ctx: RunContext): 'isolated' | 'paused' | 'unhealthy' | undefined {
    if (ctx.agentState === 'ISOLATED') return 'isolated';
    if (ctx.agentState === 'PAUSED') return 'paused';
    return ctx.run.state === 'BLOCKED_UNHEALTHY' ? 'unhealthy' : undefined;
  }

  /** The row for a halted run refused on a proxied host, which has no route. */
  function recordHalted(ctx: RunContext, reason: string, host: string | undefined): void {
    void writeRow({ agentId: ctx.run.agentId, runId: ctx.run.runId, actor: `run:${ctx.run.agentId}`, type: 'action', action: `EGRESS_DENIED_${reason.toUpperCase()}`, host }).catch(() => {});
  }

  function deny(res: http.ServerResponse, ctx: RunContext, route: Route, status: number, reason: string, extra: Record<string, unknown> = {}) {
    markOutcome(res, 'denied');
    m?.requests.add(1, { route: route.id, outcome: reason, agent: ctx.run.agentId });
    // A budget refusal names its period (E4), so that its owner can be told once per period: `per_run`, `per_day`, `per_month` or `blocked`.
    ledger(ctx, route, { type: 'action', action: `EGRESS_DENIED_${reason.toUpperCase()}`, ...(status === 402 && typeof extra.window === 'string' ? { reason: extra.window.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`) } : {}) });
    send(res, status, { error: reason, ...extra });
  }

  /** E1: the refusal, and its row, for a connection whose address may not be reached. */
  function refuseAddress(res: http.ServerResponse, ctx: RunContext, route: Route, err: AddressRefusedError): void {
    markOutcome(res, 'denied');
    m?.requests.add(1, { route: route.id, outcome: 'address_not_allowed', agent: ctx.run.agentId });
    ledger(ctx, route, { type: 'action', action: 'EGRESS_DENIED_ADDRESS_NOT_ALLOWED', host: err.host, reason: err.reason });
    send(res, 403, { error: 'address_not_allowed', host: err.host });
  }

  /** RT10: a CI job's log or output file, fetched from where GitHub keeps it. */
  async function sendCiResult(res: http.ServerResponse, ctx: RunContext, route: Route, rest: string, call: Extract<CiCall, { kind: 'download' }>, credHeader: string | undefined, cred: string | undefined): Promise<void> {
    const target = resolveUpstreamTarget(route.upstream!, rest);
    if (!target.ok) return deny(res, ctx, route, 400, 'bad_path');
    const gone = new AbortController();
    const onGone = () => gone.abort();
    res.once('close', onGone);
    const got = await download({
      url: target.dest,
      headers: { 'user-agent': 'factory', accept: 'application/vnd.github+json', ...(credHeader && cred ? { [credHeader]: cred } : {}) },
      log: call.log,
      addressesOf: (url, own) => resolveChecked(url.hostname, own ? reachOf(route, url) : 'public', opts.resolveHost),
      signal: gone.signal,
    });
    res.off('close', onGone);
    if (!got.ok) return deny(res, ctx, route, got.status, got.error);
    // S1: an answer that holds a credential is not passed on.
    if ([...secretValues].some((v) => got.body.includes(v))) {
      ledger(ctx, route, { type: 'action', action: 'SECRET_ECHO_BLOCKED', host: got.host });
      return deny(res, ctx, route, 502, 'secret_echo_blocked');
    }
    ledger(ctx, route, { type: 'action', action: got.status === 401 ? 'RUNTIME_AUTH_FAILURE' : 'EGRESS', host: got.host, bytes: got.body.length });
    if (got.status === 401) evictCredential(route, ctx);
    if (got.status >= 200 && got.status < 300) replies.sawDataRead(ctx.run.runId);
    m?.requests.add(1, { route: route.id, outcome: String(got.status) });
    res.writeHead(got.status, { 'content-type': got.type, 'content-length': String(got.body.length), ...(got.truncated ? { 'x-factory-truncated': '1' } : {}) });
    res.end(got.body);
  }

  /**
   * E4: the checked JSON of a model or MCP request, or undefined after refusing it. Sets the content type that is
   * forwarded with the body, so the upstream reads it the way it was read here.
   */
  function plainJson(req: http.IncomingMessage, res: http.ServerResponse, ctx: RunContext, route: Route, raw: Buffer): { value: object; exact: object; body: Buffer } | undefined {
    if (req.headers['content-encoding'] !== undefined) return void deny(res, ctx, route, 415, 'content_encoding_not_supported');
    const read = readPlainJson(raw);
    if (!read || typeof read.value !== 'object' || read.value === null) return void deny(res, ctx, route, 400, 'invalid_json');
    req.headers['content-type'] = 'application/json';
    return { value: read.value, exact: read.exact as object, body: read.body };
  }

  function resolveUpstreamTarget(
    upstream: string,
    rest: string,
  ): { ok: true; dest: URL; canonical: { malformed: boolean; suffixCandidates: string[][] } } | { ok: false } {
    try {
      const base = new URL(upstream);
      const prefix = base.pathname.replace(/\/+$/, '');
      // Build by string so `//host` in the path can never switch origin (and carry the credential elsewhere).
      const dest = new URL(base.origin + prefix + rest);
      // A dot segment (`..`, percent-encoded separators `%2f`/`%5c`, or `;` matrix parameters) must never climb out of
      // the route's own path prefix under any normalization variant (E12 item 4, E9, S23 F1).
      if (dest.origin !== base.origin || (prefix && dest.pathname !== prefix && !dest.pathname.startsWith(prefix + '/'))) {
        return { ok: false };
      }
      const canonical = canonicalizeRouteRequest(prefix, rest);
      if (!canonical.ok) return { ok: false };
      return { ok: true, dest, canonical };
    } catch {
      return { ok: false };
    }
  }

  /** Throws AddressRefusedError (E1) before anything is sent; the request handler answers and records it. */
  async function forward(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    route: Route,
    rest: string,
    body: Buffer,
    authHeader: string | undefined,
    onResponse?: (status: number, isSse: boolean) => { chunk: (b: Buffer) => void },
    beforeEnd?: (ended: Ended) => void,
    authHeaderName?: string,
    signed?: { dest: URL; headers: Record<string, string> },
    flow?: Flow,
  ): Promise<number> {
    const t0 = performance.now();
    const done = (status: number) => {
      m?.requests.add(1, { route: route.id, outcome: String(status) });
      m?.latency.record((performance.now() - t0) / 1000, { route: route.id });
    };
    if (!route.upstream) {
      send(res, 500, { error: 'route_has_no_upstream' });
      return 500;
    }
    const target = signed ? { ok: true as const, dest: signed.dest } : resolveUpstreamTarget(route.upstream, rest);
    if (!target.ok) {
      send(res, 400, { error: 'bad_path' });
      return 400;
    }
    const dest = target.dest;
    let addresses: Address[];
    try {
      addresses = await resolveChecked(dest.hostname, reachOf(route, dest), opts.resolveHost);
    } catch (err) {
      if (err instanceof AddressRefusedError) throw err;
      markOutcome(res, 'error');
      console.error(`[gatekeeper-egress] upstream ${route.id}: ${err instanceof Error ? err.message : String(err)}`);
      send(res, 502, { error: 'upstream_unreachable' });
      return 502;
    }
    return new Promise<number>((resolve) => {
      const headers: Record<string, string | string[]> = {};
      if (signed) {
        // S1: only the SigV4 headers the gatekeeper computed go upstream, never the agent's token or the raw key.
        for (const [k, v] of Object.entries(signed.headers)) headers[k.toLowerCase()] = v;
      } else {
        for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !STRIP.has(k.toLowerCase())) headers[k] = v;
      }
      headers['accept-encoding'] = 'identity';
      // Node 19+ reuses keep-alive sockets by default. A prior GET on this
      // route can leave a socket that Cloudflare or a home tunnel already
      // closed; the next large POST then fails with read ECONNRESET.
      headers['connection'] = 'close';
      if (body.length) headers['content-length'] = String(body.length);
      // Signed billing requests already carry the gatekeeper-computed Authorization.
      // Do not let x-upstream-authorization or a run token overwrite it (S1).
      if (!signed) {
        if (authHeaderName && authHeader) {
          // #334: a GitHub App key always goes in Authorization, whatever header the route's static credential uses.
          headers[authHeaderName] = authHeader;
        } else if (route.connection) {
          // §6.11: only the Keymaster's token goes upstream; the caller's credentials never do.
          if (authHeader) headers['authorization'] = authHeader;
        } else if (route.credential && route.credential.header && authHeader) {
          headers[route.credential.header.toLowerCase()] = authHeader;
        } else if (req.headers['x-upstream-authorization']) {
          headers['authorization'] = req.headers['x-upstream-authorization'];
        } else if (req.headers['authorization'] && req.headers['x-factory-run-token']) {
          headers['authorization'] = req.headers['authorization'];
        }
      }
      const transport = dest.protocol === 'https:' ? https : http;
      const sentHeaders = Object.values(headers).flat().map((v) => (/^basic /i.test(v) ? `${v}\n${Buffer.from(v.slice(6), 'base64').toString('utf8')}` : v)).join('\n');
      const echo = new EchoGuard([...secretValues].filter((v) => sentHeaders.includes(v)));
      const idleMs = flow?.idleMs ?? upstreamTimeoutMs ?? 180_000;
      let settled = false;
      let timedOut = false;
      let connected = false;
      let gone = false;
      let answer: http.IncomingMessage | undefined;
      /** Ends the call once, however it ended: the caller's hook (metering) runs first, then the client is answered. */
      const finish = (status: number, ended: Ended, respond: () => void) => {
        if (settled) return;
        settled = true;
        active.delete(abandon);
        res.off('close', onGone);
        if (beforeEnd) {
          try {
            beforeEnd(ended);
          } catch (err) {
            console.error('[gatekeeper-egress] forward beforeEnd error:', err);
          }
        }
        respond();
        done(status);
        resolve(status);
      };
      /** The answer stopped before its end: the client's connection is broken too, so it cannot look complete. */
      const broke = () => {
        if (settled) return;
        markOutcome(res, timedOut ? 'timeout' : 'error');
        finish(gone ? 499 : timedOut ? 504 : 502, { status: answer?.statusCode, broken: true, mayBeBilled: connected }, () => (res.headersSent ? res.destroy() : send(res, timedOut ? 504 : 502, { error: timedOut ? 'upstream_timeout' : addonRoutes.has(route) ? 'upstream_unreachable' : 'upstream_broken' })));
      };
      sentOn.add(res);
      const up = transport.request(dest, { method: req.method, headers, agent: false, timeout: idleMs, lookup: pinned(addresses) }, (upRes) => {
        answer = upRes;
        const status = upRes.statusCode ?? 502;
        const outHeaders = { ...upRes.headers };
        delete outHeaders['content-length'];
        delete outHeaders['transfer-encoding'];
        // RT3: only this service says whether something was sent.
        delete outHeaders[NOT_SENT_HEADER];
        if (addonRoutes.has(route)) delete outHeaders['set-cookie'];
        const isSse = String(upRes.headers['content-type'] ?? '').includes('text/event-stream');
        if (echo.watching && echo.found(Object.values(upRes.headers).flat().join('\n'))) return echoed();
        // Sent with the first bytes of the answer, so a refusal before then is still a proper one.
        const head = () => void (gone || res.headersSent || res.writeHead(status, outHeaders));
        const tap = onResponse?.(status, isSse);
        upRes.on('data', (c: Buffer) => {
          tap?.chunk(c);
          // A client that reads slowly holds the provider back; nothing piles up here.
          const safe = echo.push(c);
          if (!safe) return echoed();
          if (safe.length) head();
          if (!gone && safe.length && !res.write(safe)) {
            upRes.pause();
            res.once('drain', () => upRes.resume());
          }
        });
        upRes.on('end', () => (upRes.complete ? finish(status, { status, broken: false, mayBeBilled: true }, () => (head(), res.end(echo.flush()))) : broke()));
        upRes.on('error', broke);
        upRes.on('close', broke);
      });
      /** S1: the answer holds the credential sent with this request. Nothing more of it goes on. */
      const echoed = () => {
        if (settled) return;
        console.error(`[gatekeeper-egress] upstream ${route.id} returned the credential it was sent; the answer was cut`);
        const who = askedBy.get(res);
        if (who) ledger(who.ctx, who.route, { type: 'action', action: 'SECRET_ECHO_BLOCKED', host: dest.hostname });
        markOutcome(res, 'denied');
        finish(502, { status: answer?.statusCode, broken: true, mayBeBilled: true }, () => (res.headersSent ? res.destroy() : send(res, 502, { error: 'secret_echo_blocked' })));
        up.destroy();
      };
      const abandon = () => up.destroy(new Error('gatekeeper-egress is stopping'));
      active.add(abandon);
      const onGone = () => {
        gone = true;
        if (flow?.finishWhenGone) answer?.resume();
        else up.destroy(new Error('the caller left'));
      };
      res.once('close', onGone);
      up.on('socket', (socket) => {
        const ready = () => (connected = true);
        if (socket.connecting) socket.once(dest.protocol === 'https:' ? 'secureConnect' : 'connect', ready);
        else ready();
      });
      up.on('timeout', () => {
        timedOut = true;
        up.destroy(Object.assign(new Error('the upstream did not answer in time'), { code: 'ETIMEDOUT' }));
      });
      up.on('error', (err) => {
        if (answer) return broke();
        const code = (err as NodeJS.ErrnoException).code ?? '';
        const late = code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || /timed? ?out/i.test(err.message);
        markOutcome(res, late ? 'timeout' : 'error');
        console.error(`[gatekeeper-egress] upstream ${route.id}: ${err.message}`);
        // Sent and never answered: the provider may bill it. A connection that failed was never a call.
        const ended = { broken: true, mayBeBilled: connected && (timedOut || gone || stopping) };
        if (late) finish(504, ended, () => send(res, 504, { error: 'upstream_timeout' }));
        else finish(gone ? 499 : 502, ended, () => send(res, 502, { error: 'upstream_unreachable' }));
      });
      // Gone while the address or a credential was being looked up: its `close` has already been and will not come again.
      if (callerLeft(res)) onGone();
      if (body.length) up.write(body);
      up.end();
    });
  }

  /** What the Executive needs to decide whether this run may use a model (E4, E7): shared by provider routes and the factory model API. */
  function modelPolicyOf(ctx: RunContext, skillModel?: string, work?: WorkKind): ModelPolicy {
    return {
      modelsByWork: ctx.policy.modelsByWork,
      work,
      allowedModels: ctx.policy.models,
      defaultModel: activeDefaultModel,
      training: ctx.agentState === 'TRAINING',
      // S24: an explicit run pin (e.g. a skill eval comparing candidates) wins over the skill's default binding.
      pinnedModel: ctx.run.model ?? skillModel,
      currentModel: ctx.policy.currentModel,
      primaryModel: ctx.policy.primaryModel,
      secondaryModel: ctx.policy.secondaryModel,
    };
  }

  /** GAP-552: what this call is for: the run's own kind, or background when the runtime says so and the run allows it. */
  function workOfRequest(ctx: RunContext, req: http.IncomingMessage): WorkKind {
    return workOfCall(ctx.run.work ?? 'unknown', req.headers[WORK_HEADER] === 'background');
  }

  /** The part of a model call's ledger row that says it was background work; the factory adds every other kind itself. */
  const workMeta = (work: WorkKind) => (work === 'background' ? { work } : {});

  /** S24: the bound model for the skill named by the call's skill-context header, when granted to this run. */
  function skillModelFor(
    ctx: RunContext,
    req: http.IncomingMessage,
    catalog: ModelCatalog,
  ): { ok: true; model?: string } | { ok: false; status: number; code: string; detail: Record<string, unknown> } {
    const raw = req.headers[SKILL_CONTEXT_HEADER];
    const skillId = typeof raw === 'string' ? raw.trim().toLowerCase() : undefined;
    if (!skillId || !ctx.skillModels) return { ok: true };
    const bound = Object.prototype.hasOwnProperty.call(ctx.skillModels, skillId) ? ctx.skillModels[skillId] : undefined;
    if (!bound) return { ok: true };
    // M5(1) / S24: a personal BYOM subscription entry may NEVER serve as a skill-bound model.
    const boundEntry = findModel(catalog, bound);
    if (boundEntry && isSubscriptionEntry(boundEntry) && boundEntry.scope === 'personal') {
      return { ok: false, status: 403, code: 'personal_model_skill_forbidden', detail: { skillId, model: bound } };
    }
    const granted = modelPolicyOf(ctx);
    const allowed = granted.allowedModels ?? (granted.defaultModel ? [granted.defaultModel] : []);
    return { ok: true, model: granted.training || allowed.includes(bound) ? bound : undefined };
  }

  /**
   * M5(1) (`D24` / `D15`): enforce personal BYOM scope & active owner match at call time. M6(4): a restricted entry is
   * served only to an agent with access to it (`modelAccess`), whatever selected it.
   */
  function personalEntryViolation(
    entry: CatalogEntry,
    ctx: RunContext,
    name?: string,
  ): 'personal_model_team_forbidden' | 'personal_model_owner_mismatch' | 'model_restricted' | undefined {
    if (entry.restricted && (!name || !(ctx.modelAccess ?? []).includes(name))) return 'model_restricted';
    if (!isSubscriptionEntry(entry) || entry.scope !== 'personal') return undefined;
    if (ctx.agentKind !== 'personal') return 'personal_model_team_forbidden';
    if (!entry.ownerPrincipalId || ctx.activeOwnerPrincipalId !== entry.ownerPrincipalId) {
      return 'personal_model_owner_mismatch';
    }
    return undefined;
  }

  function catalogEntryLedgerMeta(entry: CatalogEntry): Record<string, unknown> {
    if (isSubscriptionEntry(entry)) {
      return {
        credentialMode: 'subscription',
        scope: entry.scope ?? 'factory',
        ...(entry.ownerPrincipalId ? { ownerPrincipalId: entry.ownerPrincipalId } : {}),
        connection: entry.connection,
        ...(entry.connectionName ? { connectionName: entry.connectionName } : {}),
      };
    }
    return { credentialMode: 'api-key' };
  }

  /**
   * M5(1), TSK-330: Agent-facing model projection — strictly presentation fields only
   * (`name`, `id`, `subscription`, `connectionName`, `displayLabel`), never internal catalog
   * or credential fields (`credentialMode`, `scope`, `connection`, `ownerPrincipalId`, etc.).
   */
  function formatCatalogModelView(name: string, entry: CatalogEntry | undefined): Record<string, unknown> {
    if (!entry) return { name, id: name, subscription: false, displayLabel: name };
    const isSub = isSubscriptionEntry(entry);
    return {
      name,
      id: entry.id,
      subscription: isSub,
      ...(isSub && entry.connectionName ? { connectionName: entry.connectionName } : {}),
      displayLabel: formatModelDisplayLabel(entry),
    };
  }

  function sanitizeRunModelsInfo(rawInfo: RunModelsInfo | undefined, cat: ModelCatalog): RunModelsInfo | undefined {
    if (!rawInfo) return undefined;
    const models = rawInfo.models
      ? rawInfo.models.map((m) => {
          const name = typeof m.name === 'string' ? m.name : typeof m.id === 'string' ? m.id : '';
          const entry = name ? findModel(cat, name) : undefined;
          const isSub = typeof m.subscription === 'boolean' ? m.subscription : entry ? isSubscriptionEntry(entry) : false;
          const connectionName =
            typeof m.connectionName === 'string' && m.connectionName ? m.connectionName : entry?.connectionName;
          const id = typeof m.id === 'string' ? m.id : entry?.id ?? name;
          const displayLabel =
            typeof m.displayLabel === 'string' && m.displayLabel
              ? m.displayLabel
              : entry
                ? formatModelDisplayLabel(entry)
                : name;
          return {
            name,
            id,
            subscription: isSub,
            ...(isSub && connectionName ? { connectionName } : {}),
            displayLabel,
          };
        })
      : (rawInfo.approvedModels ?? []).map((name) => formatCatalogModelView(name, findModel(cat, name)));
    return {
      ...rawInfo,
      models,
    };
  }

  function throttled(ctx: RunContext): boolean {
    const w = tpm.get(ctx.run.runId);
    return ctx.policy.tokensPerMinute !== undefined && !!w && nowMs() - w.windowStart < 60_000 && w.tokens >= ctx.policy.tokensPerMinute;
  }

  /** E4: the refusal of a model call whose estimated highest cost does not fit what is left. */
  function denyBudget(res: http.ServerResponse, ctx: RunContext, route: Route, fit: { window?: string; estimatedUsd: number; remainingUsd: number }): void {
    deny(res, ctx, route, 402, budgetError(ctx), budgetDetail(fit));
  }

  function budgetDetail(fit: { window?: string; estimatedUsd: number; remainingUsd: number }): Record<string, unknown> {
    const usd = (n: number) => Math.round(n * 1e6) / 1e6;
    return { window: fit.window, estimatedUsd: usd(fit.estimatedUsd), remainingUsd: usd(fit.remainingUsd) };
  }

  /** AP3.2: notes what a run did through a route that answered 2xx: consulted a system, or changed one. Discord traffic consults nothing. */
  function sawAnswer(ctx: RunContext, route: Route, method: string | undefined, status: number | undefined): void {
    if (status === undefined || status < 200 || status >= 300) return;
    if (!isReadMethod(method)) replies.sawWrite(ctx.run.runId);
    else if (!isDiscordRoute(route)) replies.sawDataRead(ctx.run.runId);
  }

  /**
   * M2 (GAP-576): asks again for an answer that holds nothing, and lets the call fail when it stays so. A conversation may
   * end in silence. Other work that has changed nothing yet is asked once more before its silence is believed.
   */
  function askAgainWhenEmpty(ctx: RunContext, route: Route, model: string, entry: CatalogEntry, work: WorkKind, messages: unknown, requestId: string): EmptyAnswers {
    const job = !['conversation', 'checks', 'unknown'].includes(work);
    return {
      unattended: job,
      endsInSilence: !job || replies.wroteAnything(ctx.run.runId),
      canDropHistory: carriesEarlierTurns(messages),
      waitMs: opts.busyRetryWaitMs,
      onRetry: (finishReason) => void ledger(ctx, route, { type: 'action', action: 'MODEL_EMPTY_RETRY', model, provider: entry.provider, requestId, finishReason }),
    };
  }

  /** M2: one more try at a briefly busy provider, on the same model, recorded like any other call that failed (E3). */
  function retryOnce(ctx: RunContext, route: Route, model: string, entry: CatalogEntry) {
    return {
      waitMs: opts.busyRetryWaitMs,
      onRetry: (err: ModelUpstreamError) => void ledger(ctx, route, { type: 'action', action: 'MODEL_BUSY_RETRY', model, provider: entry.provider, status: err.upstreamStatus }),
    };
  }

  /** When each run last called each model, for as long as the provider would still hold its prompt. */
  const lastPrompt = new Map<string, number>();

  /**
   * E5: whether this prompt is likely to be sent again within the cache's lifetime, so that caching it saves money: the
   * turn is already using tools, or the run called this model moments ago. A single call is never marked, since writing
   * a cache costs more than plain input. Only for a model whose cache prices are known.
   */
  function likelyResent(ctx: RunContext, model: string, price: Price, messages: unknown): boolean {
    if (price.cacheWritePerMTok === undefined || price.cacheReadPerMTok === undefined) return false;
    const now = nowMs();
    const key = `${ctx.run.runId}\u0000${model}`;
    const recent = now - (lastPrompt.get(key) ?? -Infinity) < PROMPT_CACHE_MS;
    if (lastPrompt.size > 10_000) for (const [k, at] of lastPrompt) if (now - at >= PROMPT_CACHE_MS) lastPrompt.delete(k);
    lastPrompt.set(key, now);
    return recent || (Array.isArray(messages) && messages.some((m) => (m as { role?: unknown } | null)?.role === 'tool'));
  }

  /** A signal that ends a provider call when its time is up, or when a shutdown cannot wait for it any longer. */
  function stoppable(limitMs?: number): { signal: AbortSignal; done(): void } {
    const c = new AbortController();
    const timer = limitMs === undefined ? undefined : setTimeout(() => c.abort(new DOMException('the time for this call is up', 'TimeoutError')), Math.max(0, limitMs));
    const abandon = () => c.abort(new Error('gatekeeper-egress is stopping'));
    active.add(abandon);
    if (stopping) abandon();
    return { signal: c.signal, done: () => (clearTimeout(timer), void active.delete(abandon)) };
  }

  /** One factory model API call: its hold, and what its provider calls used in all (E5). */
  type HeldCall = { hold: Hold; guard: CallGuard; counted(): { usage: Usage; action?: string; usd: number; any: boolean } };

  /** E4: the hold for one factory model API call, and the guard that extends it before each provider call it makes. */
  function heldCall(ctx: RunContext, price: Price, call: { route: Route; res: http.ServerResponse; model: string; entry: CatalogEntry; work: WorkKind }): HeldCall {
    const hold = holds.open(payerOf(ctx));
    let known: ModelUsage | null = null;
    let missing: ModelUsage | null = null;
    // Priced call by call: several short prompts together are not one long prompt at the higher rate.
    let usd = 0;
    return {
      hold,
      counted() {
        const u = addUsage(known, missing) ?? { input: 0, output: 0 };
        return { usage: { cacheRead: 0, cacheWrite: 0, ...u, model: call.model }, action: missing ? 'METERING_GAP' : undefined, usd, any: Boolean(known || missing) };
      },
      guard: {
        before(req) {
          // Nobody is waiting: what was already sent finishes, nothing more starts.
          if (callerLeft(call.res)) return { ok: false, status: 499, code: 'caller_left' };
          sentOn.add(call.res);
          const fit = hold.fit(payerOf(ctx), { price, inputTokens: estimateInputTokens(req), maxTokens: req.maxTokens, lower: true, limited: budgeted(ctx) });
          return fit.ok ? fit : { ok: false, status: 402, code: budgetError(ctx), detail: budgetDetail(fit) };
        },
        after(usage, sent, error) {
          // A refused call used nothing. One that was sent and gave no answer may be billed, so it is counted in its own row.
          if (usage === undefined) {
            hold.used(0);
            if (!error?.detail.mayBeBilled) return;
            const gap: Usage = { model: call.model, input: estimateInputTokens(sent), output: sent.maxTokens ?? 0, cacheRead: 0, cacheWrite: 0 };
            recordUsage(ctx, call.route, {
              usage: gap,
              model: call.model,
              price,
              request: sent,
              requestId: randomUUID(),
              action: 'METERING_GAP',
              hold: holds.open(payerOf(ctx)),
              dailyTokenCap: call.entry.dailyTokenCap,
              extra: { provider: call.entry.provider, upstreamModel: call.entry.id, ...catalogEntryLedgerMeta(call.entry), ...workMeta(call.work) },
            });
            return;
          }
          // No usage reported: charge the most the request allowed rather than nothing.
          const count = usage ?? { input: estimateInputTokens(sent), output: sent.maxTokens ?? 0 };
          if (usage) known = addUsage(known, count);
          else missing = addUsage(missing, count);
          const cost = costUsd({ cacheRead: 0, cacheWrite: 0, ...count }, price);
          usd += cost;
          hold.used(cost);
        },
      },
    };
  }

  /** Meter, count against the budget, and ledger one model call (E5). Never records prompt bodies. */
  function recordUsage(
    ctx: RunContext,
    route: Route,
    call: { usage: Usage; /** What it cost, when more than one provider call is in it. */ usd?: number; model: string | undefined; price: Price | undefined; request: unknown; requestId: string; action?: string; extra?: Record<string, unknown>; dailyTokenCap?: number; hold: Hold },
    res?: http.ServerResponse,
  ) {
    const { usage, model, price } = call;
    if (res) {
      const callProgress = calls.get(res);
      if (callProgress) {
        callProgress.usage = {
          inputTokens: (callProgress.usage?.inputTokens ?? 0) + usage.input + usage.cacheRead + usage.cacheWrite,
          outputTokens: (callProgress.usage?.outputTokens ?? 0) + usage.output,
        };
      }
    }
    const cost = call.usd ?? (price ? costUsd(usage, price) : 0);
    const attrs = { route: route.id, model: usage.model ?? model ?? 'unknown', agent: ctx.run.agentId };
    m?.tokens.add(usage.input + usage.cacheRead + usage.cacheWrite, { ...attrs, direction: 'input' });
    m?.tokens.add(usage.output, { ...attrs, direction: 'output' });
    m?.cost.add(cost, attrs);
    const tokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
    const cur = tpm.get(ctx.run.runId);
    if (!cur || nowMs() - cur.windowStart >= 60_000) tpm.set(ctx.run.runId, { windowStart: nowMs(), tokens });
    else cur.tokens += tokens;
    const connId = typeof call.extra?.connection === 'string' ? call.extra.connection : undefined;
    const capKey = connId ? `${connId}\u0000${ctx.run.agentId}` : undefined;
    if (capKey && tokens > 0) {
      const today = new Date(nowMs()).toISOString().slice(0, 10);
      const prev = localAgentDayTokens.get(capKey);
      if (!prev || prev.utcDay !== today) {
        localAgentDayTokens.set(capKey, { utcDay: today, unacked: tokens, total: tokens });
      } else {
        prev.unacked += tokens;
        prev.total += tokens;
      }
    }
    const runId = ctx.run.runId;
    const settled = call.hold.settle(cost);
    void ledger(ctx, route, {
      type: 'llm',
      model: usage.model ?? model,
      inputTokens: usage.input + usage.cacheRead + usage.cacheWrite,
      outputTokens: usage.output,
      ...(usage.cacheRead ? { cacheReadTokens: usage.cacheRead } : {}),
      ...(usage.cacheWrite ? { cacheWriteTokens: usage.cacheWrite } : {}),
      ...(usage.reasoning ? { thinkingTokens: usage.reasoning } : {}),
      costUsd: cost,
      requestId: call.requestId,
      payloadSha256: payloadHash(call.request),
      ...(call.extra ?? {}),
      ...(call.action ? { action: call.action } : {}),
    }).then((accepted) => {
      // Until the control plane has counted it, this spend keeps counting against the budget here.
      if (!accepted) return;
      settled.accepted();
      ctxCache.delete(runId);
      if (capKey) {
        const curCap = localAgentDayTokens.get(capKey);
        if (curCap) curCap.unacked = Math.max(0, curCap.unacked - tokens);
        if (windowCache && call.dailyTokenCap !== undefined && tokens > 0) {
          windowCache.at = 0;
        }
      }
    });
  }

  async function handleLlm(req: http.IncomingMessage, res: http.ServerResponse, ctx: RunContext, route: Route, rest: string, raw: Buffer) {
    const provider = route.provider ?? 'openai';
    if (!nativeEndpointServed(provider, req.method, rest)) return deny(res, ctx, route, 403, 'endpoint_not_allowed');
    let body = raw;
    let parsed: Record<string, unknown> | undefined;
    let exact: object | undefined;
    if (req.method === 'POST') {
      const plain = plainJson(req, res, ctx, route, raw);
      if (!plain) return;
      if (Array.isArray(plain.value)) return deny(res, ctx, route, 400, 'invalid_json');
      parsed = plain.value as Record<string, unknown>;
      exact = plain.exact;
      body = plain.body;
    } else if (raw.length) return deny(res, ctx, route, 400, 'body_not_allowed');
    const model = typeof parsed?.model === 'string' ? parsed.model : undefined;
    if (model && model.length > MAX_NAME_CHARS) return deny(res, ctx, route, 400, 'model_name_too_long', { limit: MAX_NAME_CHARS });
    calls.get(res)?.start(model);
    if (parsed) {
      // AP3: provider-native answers are not recorded, so this run's replies are never labelled "no model".
      replies.sawNativeModelCall(ctx.run.runId);
      if (!model) return deny(res, ctx, route, 400, 'model_required');
      const check = checkModel(modelPolicyOf(ctx), model);
      if (!check.allowed) return deny(res, ctx, route, check.status, check.code, check.detail);
      // M6(4): a native request that names a restricted catalog entry is served only to an agent with access.
      // The name may be the catalog name or the provider's own model id: either way the agent needs access to that entry.
      const restrictedHit = Object.entries(activeCatalog).find(([name, e]) => e.restricted && (name === model || e.id === model) && !(ctx.modelAccess ?? []).includes(name));
      if (restrictedHit) return deny(res, ctx, route, 403, 'model_restricted', { model });
      if (!priceFor(opts.prices, model)) return deny(res, ctx, route, 403, 'unpriced_model', { model });
    }
    const unpriced = parsed ? unpricedOption(provider, rest.split('?')[0], parsed) : undefined;
    if (unpriced) return deny(res, ctx, route, 400, 'option_not_priced', { option: unpriced });
    if (throttled(ctx)) return deny(res, ctx, route, 429, 'throttled');
    const ceiling = parsed ? nativeOutputCeiling(provider, rest.split('?')[0], parsed) : undefined;
    if (ceiling?.set) {
      // E4: a call with no output limit gets the model's default one.
      parsed = { ...parsed, [ceiling.set]: ceiling.perAnswer };
      exact = { ...exact, [ceiling.set]: ceiling.perAnswer };
      body = Buffer.from(JSON.stringify(exact));
    }

    const streaming = parsed?.stream === true;
    if (streaming && provider === 'openai' && parsed && typeof parsed.input === 'undefined') {
      body = Buffer.from(JSON.stringify({ ...exact, stream_options: { ...(parsed.stream_options as object), include_usage: true } }));
    }

    const cred = await credential(route, ctx);
    if (route.credential && !cred) return deny(res, ctx, route, 503, 'credential_unbound');
    const requestId = randomUUID();
    const price = priceFor(opts.prices, model);
    const hold = holds.open(payerOf(ctx));
    if (parsed && price) {
      const fit = hold.fit(payerOf(ctx), { price, inputTokens: estimateInputTokens(parsed), maxTokens: ceiling?.tokens ?? 0, lower: false, limited: budgeted(ctx) });
      if (!fit.ok) {
        hold.release();
        return denyBudget(res, ctx, route, fit);
      }
    }
    let jsonChunks: Buffer[] = [];
    let jsonBytes = 0;
    let meter: SseMeter | undefined;
    let recordedUsage: Usage | null = null;
    let respBody: Buffer | undefined;

    const beforeEnd = (ended: Ended) => {
      if (!parsed) return;
      respBody = meter ? undefined : Buffer.concat(jsonChunks);
      let usage: Usage | null = meter ? meter.result() : usageFromJson(provider, tryJson(respBody!));
      let action: string | undefined;
      const final = meter ? meter.final(ended.broken) : usage !== null;
      const served = ended.status === undefined ? ended.mayBeBilled : ended.status < 400;
      if (!final && served) {
        // The provider's final count never came: its input count if it gave one, and all the output it was allowed.
        usage = { cacheRead: 0, cacheWrite: 0, input: estimateInputTokens(parsed), ...usage, model: usage?.model ?? model, output: ceiling?.tokens ?? 0 };
        action = 'METERING_GAP';
      }
      if (usage) {
        recordedUsage = usage;
        recordUsage(ctx, route, { usage, model, price, request: parsed, requestId, action, hold }, res);
      }
    };

    let status: number;
    try {
      status = await forward(
        req,
        res,
        route,
        rest,
        body,
        cred,
        (_s, isSse) => {
          if (isSse) meter = new SseMeter(provider, opts.traces?.enabled ? 1_000_000 : 0);
          return { chunk: (c) => {
              if (meter) return meter.feed(c);
              jsonBytes += c.length;
              if (jsonBytes <= MAX_KEPT_ANSWER_BYTES) jsonChunks.push(c);
              else jsonChunks = [];
            } };
        },
        beforeEnd,
        undefined,
        undefined,
        { finishWhenGone: Boolean(parsed) && !streaming, idleMs: upstreamTimeoutMs ?? MODEL_IDLE_MS },
      );
    } finally {
      hold.release();
    }

    if (parsed) countModelError(status);
    if (status === 401) {
      evictCredential(route, ctx);
      ledger(ctx, route, { type: 'action', action: 'RUNTIME_AUTH_FAILURE' });
      return;
    }
    if (!parsed) {
      ledger(ctx, route, { type: 'action', action: 'EGRESS' });
      return;
    }

    if (!recordedUsage && !meter && jsonChunks.length) {
      respBody = Buffer.concat(jsonChunks);
    }
    jsonChunks = [];

    if (opts.traces?.enabled) {
      writeTrace(
        { ...opts.traces, dir: `${opts.traces.dir}/${ctx.run.agentId}` },
        {
          timestamp: new Date().toISOString(),
          requestId,
          kind: 'llm',
          model,
          request: parsed,
          response: meter ? meter.raw : tryJson(respBody!),
        },
        secretValues,
      );
    }
  }

  /**
   * Image generation on the factory model API: `POST /models/v1/images/generations` in OpenAI Images format.
   * Served only for a granted subscription catalog entry whose template names an image host. The OAuth token is
   * sent only to that host. API-key catalog entries and the paid provider key are never used (M4, M5). The call must
   * name the image model; current and primary chat slots are not applied. A run pin still binds via checkModel.
   */
  async function handleModelImages(req: http.IncomingMessage, res: http.ServerResponse, ctx: RunContext, route: Route, raw: Buffer) {
    const parsed = plainJson(req, res, ctx, route, raw)?.value as Record<string, unknown> | undefined;
    if (!parsed) return;
    if (Array.isArray(parsed)) return deny(res, ctx, route, 400, 'invalid_json');
    const prompt = parsed.prompt;
    if (typeof prompt !== 'string' || !prompt.trim()) return deny(res, ctx, route, 400, 'missing_prompt');
    const requestedName = typeof parsed.model === 'string' && parsed.model ? parsed.model : undefined;
    if (!requestedName) return deny(res, ctx, route, 400, 'model_required');
    if (requestedName.length > MAX_NAME_CHARS) return deny(res, ctx, route, 400, 'model_name_too_long', { limit: MAX_NAME_CHARS });
    const check = checkModel(modelPolicyOf(ctx), requestedName);
    if (!check.allowed) return deny(res, ctx, route, check.status, check.code, check.detail);

    replies.sawModelApiCall(ctx.run.runId);

    const entry = findModel(activeCatalog, requestedName);
    if (!entry) return deny(res, ctx, route, 503, 'model_not_offered', { model: requestedName });

    const personalViolation = personalEntryViolation(entry, ctx, requestedName);
    if (personalViolation) return deny(res, ctx, route, 403, personalViolation, { model: requestedName });

    if (!isSubscriptionEntry(entry)) {
      return deny(res, ctx, route, 403, 'subscription_image_required', { model: requestedName });
    }

    const price = entry.price ?? priceFor(opts.prices, requestedName);
    if (!price) return deny(res, ctx, route, 403, 'unpriced_model', { model: requestedName });

    const isBuiltin = Boolean(ctx.isBuiltin || SYSTEM_SERVICE_IDS.has(ctx.run.agentId));
    if (!isBuiltin) {
      const zeroPrice = isZeroPrice(price);
      if (!zeroPrice && ctx.run.state === 'BLOCKED_BUDGET_EXCEEDED') {
        return deny(res, ctx, route, 402, budgetError(ctx), { window: 'blocked' });
      }
      const standing = checkStanding({
        limits: ctx.policy.budgetUsd,
        spend: ctx.spend,
        ...holds.pending(payerOf(ctx)),
        selectedModelIsZeroPrice: zeroPrice,
      });
      if (!standing.inGoodStanding) {
        return deny(res, ctx, route, 402, budgetError(ctx), { window: standing.window });
      }
    }

    const skip = await subscriptionSkip(entry, ctx.run.agentId);
    if (skip) {
      const skipStatus = skip.reason === 'subscription_needs_reconsent' ? 503 : 429;
      return deny(res, ctx, route, skipStatus, skip.reason, { model: requestedName, ...(skip.resetAt ? { resetAt: skip.resetAt } : {}) });
    }
    if (throttled(ctx)) return deny(res, ctx, route, 429, 'throttled');

    const requestId = randomUUID();
    const t0 = performance.now();
    calls.get(res)?.start(requestedName);
    const imageReq = {
      prompt: prompt.trim(),
      ...(typeof parsed.n === 'number' ? { n: parsed.n } : {}),
      ...(typeof parsed.size === 'string' ? { size: parsed.size } : {}),
      ...(typeof parsed.quality === 'string' ? { quality: parsed.quality } : {}),
      ...(typeof parsed.response_format === 'string' ? { response_format: parsed.response_format } : {}),
      ...(typeof parsed.aspect_ratio === 'string' ? { aspect_ratio: parsed.aspect_ratio } : {}),
    };

    const hold = holds.open(payerOf(ctx));
    const stop = stoppable();
    const images = typeof parsed.n === 'number' && parsed.n > 1 ? parsed.n : 1;
    try {
      const fit = hold.fit(payerOf(ctx), { price, inputTokens: estimateInputTokens(imageReq), maxTokens: images * IMAGE_OUTPUT_TOKENS, lower: false, limited: budgeted(ctx) });
      if (!fit.ok) return denyBudget(res, ctx, route, fit);
      sentOn.add(res);
      const result = await generateSubscriptionImage(subscriptionOptions, entry, imageReq, stop.signal);
      m?.requests.add(1, { route: route.id, outcome: '200' });
      m?.latency.record((performance.now() - t0) / 1000, { route: route.id });
      const usage: Usage = result.usage
        ? { cacheRead: 0, cacheWrite: 0, ...result.usage, model: requestedName }
        : { model: requestedName, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      recordUsage(
        ctx,
        route,
        {
          usage,
          model: requestedName,
          price,
          request: parsed,
          requestId,
          hold,
          extra: {
            provider: entry.provider,
            upstreamModel: entry.id,
            endpoint: 'images/generations',
            ...catalogEntryLedgerMeta(entry),
          },
        },
        res,
      );
      return send(res, 200, {
        created: result.created ?? Math.floor(Date.now() / 1000),
        data: result.data,
        model: requestedName,
      });
    } catch (err) {
      if (err instanceof SubscriptionNeedsReconsentError) {
        reconsentUntil.set(entry.connection, nowMs() + RECONSENT_CACHE_MS);
        markOutcome(res, 'error');
        m?.requests.add(1, { route: route.id, outcome: 'subscription_needs_reconsent', agent: ctx.run.agentId });
        return deny(res, ctx, route, 503, 'subscription_needs_reconsent', { model: requestedName });
      }
      if (err instanceof SubscriptionLimitError) {
        const opened = await openWindow(err);
        markOutcome(res, 'error');
        const reason = err.kind === 'plan-limit' ? 'subscription_limit_reached' : 'subscription_tier_refused';
        const status = err.kind === 'plan-limit' ? 429 : 403;
        m?.requests.add(1, { route: route.id, outcome: reason, agent: ctx.run.agentId });
        return deny(res, ctx, route, status, reason, { model: requestedName, ...(opened.resetAt ? { resetAt: opened.resetAt } : {}) });
      }
      const e = err instanceof ModelUpstreamError ? err : undefined;
      if (e?.detail.mayBeBilled) {
        const usage: Usage = { model: requestedName, input: estimateInputTokens(imageReq), output: images * IMAGE_OUTPUT_TOKENS, cacheRead: 0, cacheWrite: 0 };
        recordUsage(ctx, route, { usage, model: requestedName, price, request: parsed, requestId, action: 'METERING_GAP', hold, extra: { provider: entry.provider, upstreamModel: entry.id, endpoint: 'images/generations', ...catalogEntryLedgerMeta(entry) } });
      }
      const message = err instanceof Error ? err.message : String(err);
      const outcome = /timeout|timed out/i.test(`${e?.code ?? ''} ${message}`) ? 'timeout' : 'error';
      markOutcome(res, outcome);
      m?.requests.add(1, { route: route.id, outcome: e?.code ?? 'upstream_error', agent: ctx.run.agentId });
      console.error(`[gatekeeper-egress] images ${requestedName} via ${entry.provider}: ${e?.code ?? 'error'} ${e?.upstreamStatus ?? ''} ${message}`);
      countModelError(e?.upstreamStatus, e?.status);
      ledger(ctx, route, { type: 'action', action: 'MODEL_UPSTREAM_ERROR', model: requestedName, provider: entry.provider, status: e?.upstreamStatus, upstreamStatus: e?.upstreamStatus, requestId, endpoint: 'images/generations' });
      return send(res, e?.status ?? 502, {
        error: e?.code ?? 'upstream_error',
        message: redactSecrets(message, secretValues),
        ...(e?.upstreamStatus ? { upstreamStatus: e.upstreamStatus } : {}),
      });
    } finally {
      stop.done();
      hold.release();
    }
  }

  /**
   * Factory model API (§6.9 M1): `POST /models/v1/chat/completions` in OpenAI Chat Completions format,
   * and `POST /models/v1/images/generations` for subscription image models.
   * The catalog maps the neutral model name to a provider adapter; the gatekeeper-egress signs the upstream call
   * with its own credentials and never forwards the run token. Image generation uses only the subscription OAuth
   * token and never an API key.
   */
  async function handleModels(req: http.IncomingMessage, res: http.ServerResponse, ctx: RunContext, route: Route, rest: string, raw: Buffer) {
    // GAP-170/171: wait until a catalog has loaded; afterwards serve the last catalog and refresh in the background (LG1).
    if (!catalogLoaded || opts.eagerCatalogRefresh) await ensureCatalog();
    else void ensureCatalog();
    const catalog = activeCatalog;
    const path = rest.split('?')[0].replace(/\/$/, '');
    if (req.method === 'GET' && path === '/v1/models') {
      const offered = offeredModels(modelPolicyOf(ctx), Object.keys(catalog)).filter((id) => {
        const e = findModel(catalog, id);
        return !e || !personalEntryViolation(e, ctx, id);
      });
      return send(res, 200, {
        object: 'list',
        data: offered.map((id) => {
          const e = findModel(catalog, id);
          const isSub = e ? isSubscriptionEntry(e) : false;
          return {
            id,
            object: 'model',
            owned_by: 'factory',
            subscription: isSub,
            ...(e && isSub && e.connectionName ? { connectionName: e.connectionName } : {}),
            displayLabel: e ? formatModelDisplayLabel(e) : id,
          };
        }),
      });
    }
    if (req.method === 'POST' && path === '/v1/images/generations') return handleModelImages(req, res, ctx, route, raw);
    if (req.method !== 'POST' || path !== '/v1/chat/completions') return deny(res, ctx, route, 404, 'unknown_endpoint');

    const parsed = plainJson(req, res, ctx, route, raw)?.value as Record<string, unknown> | undefined;
    if (!parsed) return;
    if (Array.isArray(parsed)) return deny(res, ctx, route, 400, 'invalid_json');
    if (parsed.stream === true) return deny(res, ctx, route, 400, 'streaming_not_supported');
    if (typeof parsed.model === 'string' && parsed.model.length > MAX_NAME_CHARS) return deny(res, ctx, route, 400, 'model_name_too_long', { limit: MAX_NAME_CHARS });
    // AP3: this process saw the run use the factory model API (answered or not).
    replies.sawModelApiCall(ctx.run.runId);
    // AP3.2: only reads made before this request can be in its prompt.
    const readMark = replies.readMark(ctx.run.runId);
    // Judged on arrival: a read's age and whether it is still unused are as of this request, not its answer.
    const readsGround = replies.consultedBefore(ctx.run.runId, readMark);
    // GAP-333: tools the agent ran in its own container since its last model call (skills, memory recall) never came
    // through here as calls, so the turn summary said "called 0 tools" and the ledger had no record. Report each
    // result once, as the request that first carries it arrives: a progress event (counted by the Discord and Buzz
    // turn summaries) and a ledger row with the tool's name, never its arguments or result.
    for (const ran of newToolResults(parsed.messages, ['factory_get_models', 'factory_set_models'])) {
      if (progress) new ProgressCall(progress, ctx.run.runId, ctx.run.agentId, `tool:${clip(ran.name)}`).end(ran.ok ? 200 : 500);
      ledger(ctx, route, { type: 'action', action: ran.ok ? 'AGENT_TOOL_RESULT' : 'AGENT_TOOL_ERROR', mcpName: clip(ran.name) });
    }
    // M2 (GAP-181): agents never choose. The factory serves the pin, the policy's first model or the default, whatever
    // model name the call carries; a differing name is recorded as `requestedModel`.
    const requestedName = typeof parsed.model === 'string' && parsed.model ? parsed.model : undefined;
    // S24 (D31): a call made for an adopted skill gets the skill's factory-side model binding, still bounded by the
    // agent's granted models (E7). A binding the agent's policy does not grant falls back to the agent's own model.
    const skillBinding = skillModelFor(ctx, req, catalog);
    if (!skillBinding.ok) return deny(res, ctx, route, skillBinding.status, skillBinding.code, skillBinding.detail);
    const skillModel = skillBinding.model;
    const work = workOfRequest(ctx, req);
    const selection = selectModel(modelPolicyOf(ctx, skillModel, work), requestedName);
    if (!selection.ok) return deny(res, ctx, route, selection.status, selection.code, 'detail' in selection ? selection.detail : undefined);

    const isBuiltin = Boolean(ctx.isBuiltin || SYSTEM_SERVICE_IDS.has(ctx.run.agentId));
    const isTraining = ctx.agentState === 'TRAINING';
    // AP3 Footnote Preservation (§6.9 M2, GAP-210): compute caller tools before injecting factory tools
    const callerToolNames = toolNamesOf(parsed.tools);
    const toolsOffered = callerToolNames.length > 0;

    const canInjectTools = !isBuiltin && !isTraining && Boolean(opts.control.getRunModels) && parsed.tool_choice !== 'none' && (parsed.tool_choice === undefined || parsed.tool_choice === 'auto');
    const injectedTools: unknown[] = [];
    const injectedToolNames: string[] = [];

    if (canInjectTools) {
      injectedTools.push({
        type: 'function',
        function: {
          name: 'factory_get_models',
          description: 'Get the effective and configured model slots and approved models for this agent',
          parameters: { type: 'object', properties: {} },
        },
      });
      injectedToolNames.push('factory_get_models');
      if (ctx.canManageModels === true && Boolean(opts.control.setRunModels)) {
        injectedTools.push({
          type: 'function',
          function: {
            name: 'factory_set_models',
            description: 'Switch currentModel or configure primaryModel/secondaryModel for this agent within approved models',
            parameters: {
              type: 'object',
              properties: {
                currentModel: { type: 'string', description: 'Model to switch active execution to' },
                primaryModel: { type: 'string', description: 'First failback target model' },
                secondaryModel: { type: 'string', description: 'Designated second failback target model' },
              },
            },
          },
        });
        injectedToolNames.push('factory_set_models');
      }
    }

    const allToolNames = [...callerToolNames, ...injectedToolNames];

    let currentBody: Record<string, unknown> = { ...parsed };
    if (injectedTools.length > 0) {
      const existingTools = Array.isArray(parsed.tools) ? (parsed.tools as unknown[]) : [];
      currentBody.tools = [...existingTools, ...injectedTools];
    }
    let upstreamBody = callerToolNames.length > 0 ? withGroundingNote(currentBody) : currentBody;

    type Failure = {
      status: number;
      body: Record<string, unknown>;
      reason: string;
      isDeny?: boolean;
      isSkip?: boolean;
      connection?: string;
      resetAt?: string;
      detail?: Record<string, unknown>;
      outcome?: 'error' | 'timeout';
      /** The model answered with nothing. That is about this prompt, so it never changes the owner's selection. */
      empty?: boolean;
    };

    let total: ModelUsage = { input: 0, output: 0 };
    // M2: every attempt and round shares one deadline, so the caller is still there for the answer.
    const deadline = Date.now() + (opts.modelDeadlineMs ?? MODEL_DEADLINE_MS);
    let finalReply: any;
    let finalModel = '';
    let finalEntry: CatalogEntry | undefined;
    let finalPrice: Price | undefined;
    let finalRequestId = '';

    const MAX_ROUNDS = injectedToolNames.length > 0 ? 3 : 1;
    let round = 0;

    while (round < MAX_ROUNDS) {
      const candidates = failbackCandidates(modelPolicyOf(ctx, skillModel, work), round === 0 ? requestedName : undefined);
      const failures: Failure[] = [];
      // A call that names one entry and never walks failback (a pinned run, or a training run's requested model, M2) is
      // refused, never served elsewhere, when that entry's subscription cannot serve it (M5(6), (7), (8)).
      const named = modelPolicyOf(ctx, skillModel, work);
      const namedOnly = Boolean(named.pinnedModel) || (named.training && round === 0 && Boolean(requestedName));
      // Entries skipped because their subscription connection is limited, needs re-consent, or hit per-agent daily cap;
      // such a call is served by the next candidate without changing any selection (no `POLICY_UPDATED`).
      const skipped: string[] = [];
      const skippedEntries: Array<{ model: string; connection: string; reason: string; resetAt?: string }> = [];
      let succeeded: {
        candidate: string;
        index: number;
        done: { ok: true; request: ChatRequest; result: any };
        usage: Usage;
        price: Price;
        entry: CatalogEntry;
        requestId: string;
      } | undefined;

      for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i];
        if (callerLeft(res)) return deny(res, ctx, route, 499, 'caller_left');
        // The tokens of empty answers count for the calls after this one: they do not keep the next model from answering it.
        const admitted = failures.some((f) => f.empty);
        if (i > 0 && !admitted && throttled(ctx)) {
          return deny(res, ctx, route, 429, 'throttled');
        }

        const entry = findModel(catalog, candidate);
        if (!entry) {
          failures.push({
            status: 503,
            body: { error: 'model_not_offered', model: candidate },
            reason: 'model_not_offered',
            isDeny: true,
            detail: { model: candidate },
          });
          continue;
        }

        const personalViolation = personalEntryViolation(entry, ctx, candidate);
        if (personalViolation) {
          if (namedOnly) {
            return deny(res, ctx, route, 403, personalViolation, { model: candidate });
          }
          failures.push({
            status: 403,
            body: { error: personalViolation, model: candidate },
            reason: personalViolation,
            isDeny: true,
            detail: { model: candidate },
          });
          continue;
        }

        const price = entry.price ?? priceFor(opts.prices, candidate);
        if (!price) {
          failures.push({
            status: 403,
            body: { error: 'unpriced_model', model: candidate },
            reason: 'unpriced_model',
            isDeny: true,
            detail: { model: candidate },
          });
          continue;
        }

        // M5(8) / D25: $0-priced entries (including personal BYOM) succeed on standing even at { perDay: 0, perMonth: 0 },
        // whereas priced (> $0) entries require factory budget standing and fail closed with 402 when exhausted or at $0 ceiling.
        if (!isBuiltin) {
          const zeroPrice = isZeroPrice(price);
          if (!zeroPrice && ctx.run.state === 'BLOCKED_BUDGET_EXCEEDED') {
            return deny(res, ctx, route, 402, budgetError(ctx), { window: 'blocked' });
          }
          const standing = checkStanding({
            limits: ctx.policy.budgetUsd,
            spend: ctx.spend,
            ...holds.pending(payerOf(ctx)),
            selectedModelIsZeroPrice: zeroPrice,
          });
          if (!standing.inGoodStanding) {
            return deny(res, ctx, route, 402, budgetError(ctx), { window: standing.window });
          }
        }

        if (isSubscriptionEntry(entry)) {
          const skip = await subscriptionSkip(entry, ctx.run.agentId);
          if (skip) {
            const skipStatus = skip.reason === 'subscription_needs_reconsent' ? 503 : 429;
            if (namedOnly) {
              return deny(res, ctx, route, skipStatus, skip.reason, { model: candidate, ...(skip.resetAt ? { resetAt: skip.resetAt } : {}) });
            }
            skipped.push(skip.reason);
            skippedEntries.push({ model: candidate, connection: entry.connection, reason: skip.reason, ...(skip.resetAt ? { resetAt: skip.resetAt } : {}) });
            failures.push({
              status: skipStatus,
              body: { error: skip.reason, model: candidate, ...(skip.resetAt ? { resetAt: skip.resetAt } : {}) },
              reason: skip.reason,
              isSkip: true,
              connection: entry.connection,
              ...(skip.resetAt ? { resetAt: skip.resetAt } : {}),
            });
            continue;
          }
        }

        if (!admitted && throttled(ctx)) {
          return deny(res, ctx, route, 429, 'throttled');
        }

        calls.get(res)?.start(candidate);
        const requestId = randomUUID();
        const t0 = performance.now();
        const held = heldCall(ctx, price, { route, res, model: candidate, entry, work });
        const { hold, guard } = held;
        // While another candidate remains, one attempt may use half of what is left.
        const left = deadline - Date.now();
        const another = i < candidates.length - 1 && !namedOnly;
        const stop = stoppable(another ? left / 2 : left);
        // With nothing to change to, a slow model keeps all its time.
        const stream = another ? { silenceMs: opts.modelSilenceMs ?? MODEL_SILENCE_MS } : {};
        const done = await complete({ stream, entry, adapters: adaptersFor(entry), body: upstreamBody, guard, signal: stop.signal, cachePrompt: likelyResent(ctx, candidate, price, upstreamBody.messages), retryBusy: retryOnce(ctx, route, candidate, entry), empty: askAgainWhenEmpty(ctx, route, candidate, entry, work, upstreamBody.messages, requestId) });
        stop.done();
        const { usage, action, usd, any } = held.counted();
        const finishReason = done.ok ? (done.result.stopReason ?? done.result.finishReason) : done.kind === 'upstream' ? (done.error.detail.stopReason ?? done.emptyStop) : undefined;
        // E5: one row for all that was asked of this model, also when its answers were empty and the call failed.
        if (done.ok || any) {
          recordUsage(ctx, route, {
            usage,
            usd,
            model: candidate,
            price,
            request: parsed,
            requestId,
            action,
            hold,
            dailyTokenCap: entry.dailyTokenCap,
            extra: {
              provider: entry.provider,
              upstreamModel: entry.id,
              ...catalogEntryLedgerMeta(entry),
              ...(selection.requested ? { requestedModel: selection.requested } : {}),
              ...(finishReason ? { finishReason } : {}),
              ...workMeta(work),
            },
          }, res);
        } else hold.release();

        if (!done.ok && done.kind === 'upstream' && isSubscriptionEntry(entry)) {
          // M5(6), (7): a re-consent or a plan limit is not a model failure. The connection is skipped for every agent; this
          // call goes to the next candidate (or is refused when it named one entry). No retry, no `POLICY_UPDATED`.
          const e = done.error;
          const skip =
            e instanceof SubscriptionNeedsReconsentError
              ? { reason: 'subscription_needs_reconsent' as const }
              : e instanceof SubscriptionLimitError
                ? { reason: 'subscription_limit_reached' as const, resetAt: (await openWindow(e)).resetAt }
                : undefined;
          if (skip) {
            if (e instanceof SubscriptionNeedsReconsentError) reconsentUntil.set(entry.connection, nowMs() + RECONSENT_CACHE_MS);
            markOutcome(res, 'error');
            m?.requests.add(1, { route: route.id, outcome: skip.reason, agent: ctx.run.agentId });
            const skipStatus = skip.reason === 'subscription_limit_reached' ? 429 : 503;
            const skipResetAt = 'resetAt' in skip && skip.resetAt ? skip.resetAt : undefined;
            if (namedOnly) {
              return deny(res, ctx, route, skipStatus, skip.reason, { model: candidate, ...(skipResetAt ? { resetAt: skipResetAt } : {}) });
            }
            skipped.push(skip.reason);
            skippedEntries.push({ model: candidate, connection: entry.connection, reason: skip.reason, ...(skipResetAt ? { resetAt: skipResetAt } : {}) });
            failures.push({
              status: skipStatus,
              body: { error: skip.reason, model: candidate, ...(skipResetAt ? { resetAt: skipResetAt } : {}) },
              reason: skip.reason,
              isSkip: true,
              connection: entry.connection,
              ...(skipResetAt ? { resetAt: skipResetAt } : {}),
            });
            continue;
          }
        }

        if (!done.ok && done.kind === 'refused' && (done.status === 402 || done.status === 499)) return deny(res, ctx, route, done.status, done.code, done.detail);

        if (!done.ok && done.kind === 'refused') {
          failures.push({
            status: done.status,
            body: { error: done.code, ...(done.detail ? { detail: done.detail } : {}) },
            reason: done.code,
            isDeny: true,
            detail: done.detail,
          });
          continue;
        }

        if (!done.ok) {
          const e = done.error;
          const outcome = /timeout|timed out/i.test(`${e.code} ${e.message}`) ? 'timeout' : 'error';
          markOutcome(res, outcome);
          m?.requests.add(1, { route: route.id, outcome: e.code, agent: ctx.run.agentId });
          console.error(`[gatekeeper-egress] models ${candidate} via ${entry.provider}: ${e.code} ${e.upstreamStatus ?? ''} ${e.message}`);
          countModelError(e.upstreamStatus, e.status);
          ledger(ctx, route, { type: 'action', action: 'MODEL_UPSTREAM_ERROR', model: candidate, provider: entry.provider, status: e.upstreamStatus, upstreamStatus: e.upstreamStatus, requestId, ...(finishReason ? { finishReason } : e.upstreamStatus === 400 ? { reason: badRequestReason(e.message) } : {}) });
          failures.push({
            status: e.status,
            body: { error: e.code, message: redactSecrets(e.message, secretValues), ...(e.upstreamStatus ? { upstreamStatus: e.upstreamStatus } : {}) },
            reason: e.code,
            outcome,
            ...(finishReason ? { empty: true } : {}),
          });
          // M2: what one provider's safety filter stopped is never tried at another model.
          if (e.detail.blocked) {
            markOutcome(res, outcome);
            return send(res, e.status, failures.at(-1)!.body);
          }
          continue;
        }

        const { result } = done;
        m?.requests.add(1, { route: route.id, outcome: '200' });
        m?.latency.record((performance.now() - t0) / 1000, { route: route.id });

        if (callerLeft(res)) return;

        if (allToolNames.length > 0 && (!result.toolCalls || result.toolCalls.length === 0)) {
          const leakedTool = detectToolSyntaxLeak(result.content, allToolNames);
          if (leakedTool) {
            ledger(ctx, route, {
              type: 'action',
              action: 'MALFORMED_TOOL_SYNTAX',
              model: candidate,
              tool: leakedTool,
              requestId,
            });
            failures.push({
              status: 422,
              body: {
                error: 'malformed_tool_syntax',
                message: `Model generated pseudo-tool syntax for '${leakedTool}' in content instead of structured tool_calls. Retry; call the tool through tool_calls (AP1).`,
                tool: leakedTool,
              },
              reason: 'malformed_tool_syntax',
            });
            if (result.finishReason === 'content_filter') return send(res, 422, failures.at(-1)!.body);
            continue;
          }
        }

        succeeded = {
          candidate,
          index: i,
          done,
          usage,
          price,
          entry,
          requestId,
        };
        break;
      }

      if (!succeeded) {
        const lastFailure = failures[failures.length - 1];
        if (candidates.length > 1 || skipped.length > 0) {
          ledger(ctx, route, {
            type: 'action',
            action: 'MODEL_FAILOVER_EXHAUSTED',
            models: candidates,
            reason: lastFailure?.reason ?? 'exhausted',
            ...(skipped.length > 0 ? { failoverReason: skipped[0] } : {}),
          });
        }
        if (lastFailure?.isDeny) {
          return deny(res, ctx, route, lastFailure.status, lastFailure.reason, lastFailure.detail);
        }
        if (lastFailure?.outcome) {
          markOutcome(res, lastFailure.outcome);
        }
        return send(res, lastFailure?.status ?? 500, lastFailure?.body ?? { error: 'model_call_failed' });
      }

      // GAP-552: a model chosen for a kind of work leads only that work. When it did not answer, the call goes on to the
      // current model and that is recorded, but the agent's current model changes only if it failed too.
      const workModel = named.pinnedModel ? undefined : modelForWork(named.modelsByWork, named.work);
      const lead = succeeded.index > 0 && workModel === candidates[0] && workModel !== (named.currentModel ?? undefined) ? 1 : 0;
      if (lead) {
        const f = failures[0];
        ledger(ctx, route, {
          type: 'action',
          action: 'MODEL_FAILOVER',
          model: succeeded.candidate,
          requestedModel: candidates[0],
          models: [candidates[0], succeeded.candidate],
          ...(f?.reason ? { failoverReason: f.reason } : {}),
          ...(f?.connection ? { connection: f.connection } : {}),
          ...(f?.resetAt ? { resetAt: f.resetAt } : {}),
        });
        if (f?.isSkip) skippedEntries.shift();
        replies.recordFailover(ctx.run.runId, candidates[0], succeeded.candidate);
      }
      if (succeeded.index > lead) {
        const fromModel = candidates[lead];
        const toModel = succeeded.candidate;
        const firstFailure = failures[lead];
        const firstFailureReason = firstFailure?.reason;

        if (firstFailure?.isSkip || firstFailure?.empty) {
          // M5(6), (7), (8): candidate 0 (`fromModel`) was skipped for a subscription limit window, needs-re-consent, or
          // per-agent daily cap, which is temporary. Only MODEL_FAILOVER is written; the policy route (which writes
          // `POLICY_UPDATED` and sets `currentModel`) is never called, even if a later candidate failed ordinarily before
          // `toModel` succeeded, so the owner's selection stays as it is. An empty answer is as temporary (GAP-576).
          ledger(ctx, route, {
            type: 'action',
            action: 'MODEL_FAILOVER',
            model: toModel,
            requestedModel: fromModel,
            models: [fromModel, toModel],
            failoverReason: firstFailureReason,
            ...(firstFailure.connection ? { connection: firstFailure.connection } : {}),
            ...(firstFailure.resetAt ? { resetAt: firstFailure.resetAt } : {}),
          });
          for (const extraSkip of skippedEntries.slice(firstFailure.isSkip ? 1 : 0)) {
            ledger(ctx, route, {
              type: 'action',
              action: 'MODEL_FAILOVER',
              model: toModel,
              requestedModel: extraSkip.model,
              models: [extraSkip.model, toModel],
              failoverReason: extraSkip.reason,
              connection: extraSkip.connection,
              ...(extraSkip.resetAt ? { resetAt: extraSkip.resetAt } : {}),
            });
          }
        } else {
          // M5(7): when candidate 0 (`fromModel`) failed for a non-skip reason, M2 persistent failback applies unchanged,
          // even if an intermediate candidate in the walk was skipped.
          if (opts.control.modelFailover) {
            try {
              await opts.control.modelFailover({
                runId: ctx.run.runId,
                fromModel,
                toModel,
                reason: firstFailureReason,
              });
            } catch (err) {
              console.error(`[gatekeeper-egress] modelFailover rejected: ${err instanceof Error ? err.message : String(err)}`);
            }
          } else {
            ledger(ctx, route, {
              type: 'action',
              action: 'MODEL_FAILOVER',
              model: toModel,
              requestedModel: fromModel,
              models: [fromModel, toModel],
              ...(firstFailureReason ? { failoverReason: firstFailureReason } : {}),
            });
          }
          for (const extraSkip of skippedEntries) {
            ledger(ctx, route, {
              type: 'action',
              action: 'MODEL_FAILOVER',
              model: toModel,
              requestedModel: extraSkip.model,
              models: [extraSkip.model, toModel],
              failoverReason: extraSkip.reason,
              connection: extraSkip.connection,
              ...(extraSkip.resetAt ? { resetAt: extraSkip.resetAt } : {}),
            });
          }

          ctx.policy.currentModel = toModel;
          for (const entry of ctxCache.values()) {
            if (entry.ctx.run.agentId === ctx.run.agentId) {
              entry.ctx.policy.currentModel = toModel;
            }
          }
        }

        if (!lead) replies.recordFailover(ctx.run.runId, fromModel, toModel);
      }

      total = addUsage(total, succeeded.usage)!;
      finalReply = succeeded.done.result;
      finalModel = succeeded.candidate;
      finalEntry = succeeded.entry;
      finalPrice = succeeded.price;
      finalRequestId = succeeded.requestId;

      const factoryCalls = (finalReply.toolCalls ?? []).filter((tc: any) => injectedToolNames.includes(tc.function?.name));
      // A caller that offered no tools has no answer for a call the model made up; it gets one here. Text beside it is the answer already.
      if (factoryCalls.length === 0 && (toolsOffered || !finalReply.toolCalls?.length || finalReply.content?.trim())) {
        break;
      }

      round++;
      if (round >= MAX_ROUNDS) {
        break;
      }

      // Execute factory tool calls transparently (§6.9 M2, GAP-210)
      const toolMessages: unknown[] = [];
      for (const tc of finalReply.toolCalls) {
        if (!injectedToolNames.includes(tc.function?.name)) {
          // Every call needs its result: a provider refuses the whole request when one is missing (GAP-577).
          toolMessages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: callerToolNames.includes(tc.function?.name)
              ? 'error: not run, because it was called together with a factory tool. Call it again if you still need it.'
              : 'error: this tool is not available. Answer without it.',
          });
        } else if (tc.function?.name === 'factory_get_models') {
          const rawInfo = opts.control.getRunModels
            ? await opts.control.getRunModels({ runId: ctx.run.runId, runToken: presentedToken(req) ?? '' })
            : undefined;
          const info = sanitizeRunModelsInfo(rawInfo, catalog);
          toolMessages.push({
            role: 'tool',
            tool_call_id: tc.id,
            name: tc.function.name,
            content: JSON.stringify(info ?? { error: 'unavailable' }),
          });
        } else if (tc.function?.name === 'factory_set_models') {
          const args = (tryJson(tc.function.arguments) ?? {}) as Record<string, unknown>;
          const rawSetInfo = opts.control.setRunModels
            ? await opts.control.setRunModels({
                runId: ctx.run.runId,
                runToken: presentedToken(req) ?? '',
                currentModel: typeof args.currentModel === 'string' ? args.currentModel : undefined,
                primaryModel: typeof args.primaryModel === 'string' ? args.primaryModel : undefined,
                secondaryModel: typeof args.secondaryModel === 'string' ? args.secondaryModel : undefined,
              })
            : undefined;
          const info = sanitizeRunModelsInfo(rawSetInfo, catalog);
          if (info) {
            ctxCache.delete(ctx.run.runId);
            const fresh = await loadContext(ctx.run.runId);
            if (fresh) ctx = fresh;
            else if (info.currentModel) ctx.policy.currentModel = info.currentModel;
          }
          toolMessages.push({
            role: 'tool',
            tool_call_id: tc.id,
            name: tc.function.name,
            content: JSON.stringify(info ?? { error: 'failed_to_set_models' }),
          });
        }
      }

      if (throttled(ctx)) return deny(res, ctx, route, 429, 'throttled');

      const assistantMsg = {
        role: 'assistant',
        content: finalReply.content || null,
        tool_calls: finalReply.toolCalls,
      };
      const existingMessages = Array.isArray(upstreamBody.messages) ? (upstreamBody.messages as unknown[]) : [];
      upstreamBody = {
        ...upstreamBody,
        messages: [...existingMessages, assistantMsg, ...toolMessages],
      };
    }

    const model = finalModel;
    const entry = finalEntry!;
    const price = finalPrice!;
    const requestId = finalRequestId;

    if (!toolsOffered && finalReply.toolCalls?.length) {
      // The model still calls tools in its last answer. The caller offered none, so only text is an answer to it.
      if (!finalReply.content?.trim()) {
        markOutcome(res, 'error');
        countModelError(undefined, 502);
        ledger(ctx, route, { type: 'action', action: 'MODEL_UPSTREAM_ERROR', model, provider: entry.provider, requestId, finishReason: 'tool_calls' });
        return send(res, 502, { error: 'empty_model_answer', message: 'the model only called tools, and this call offered none' });
      }
      finalReply = { ...finalReply, toolCalls: undefined, finishReason: 'stop' };
    }

    // AP3: a final answer (no tool calls) given with tools offered and no tool result in this turn is ungrounded.
    let reply = finalReply;
    let replyUsage = total;
    // AP3.2: grounded by tool results the model was given, or by data this run fetched through a route since its last answer.
    const grounded = !toolsOffered || toolResultsInTurn(upstreamBody.messages as any) || readsGround;
    const retryAffordable =
      isBuiltin ||
      checkStanding({
        limits: ctx.policy.budgetUsd,
        spend: ctx.spend,
        ...holds.pending(payerOf(ctx)),
        selectedModelIsZeroPrice: isZeroPrice(price),
      }).inGoodStanding;
    if (!grounded && !reply.toolCalls?.length && ctx.policy.grounding === 'warn-once' && reply.content.trim() && reply.finishReason !== 'content_filter' && retryAffordable && !throttled(ctx)) {
      // AP3.3: one more turn with the notice; metered, inside the budget and throttle, and held to AP1 like any answer.
      const retryBody = { ...upstreamBody, messages: [...(upstreamBody.messages as unknown[]), { role: 'assistant', content: reply.content }, { role: 'user', content: GROUNDING_RETRY_NOTICE }] };
      const held = heldCall(ctx, price, { route, res, model, entry, work });
      const { hold, guard } = held;
      const stop = stoppable(deadline - Date.now());
      const again = await complete({ stream: {}, entry, adapters: adaptersFor(entry), body: retryBody, guard, signal: stop.signal, cachePrompt: likelyResent(ctx, model, price, retryBody.messages), retryBusy: retryOnce(ctx, route, model, entry) });
      stop.done();
      if (!again.ok) {
        hold.release();
        ledger(ctx, route, { type: 'action', action: 'GROUNDING_RETRY_FAILED', model, requestId });
      } else {
        const retryId = randomUUID();
        const r2 = again.result;
        const { usage: u2, action, usd } = held.counted();
        recordUsage(
          ctx,
          route,
          {
            usage: u2,
            usd,
            model,
            price,
            request: retryBody,
            requestId: retryId,
            action,
            hold,
            dailyTokenCap: entry.dailyTokenCap,
            extra: { provider: entry.provider, upstreamModel: entry.id, ...catalogEntryLedgerMeta(entry), ...workMeta(work) },
          },
          res,
        );
        const leaked = !r2.toolCalls?.length && detectToolSyntaxLeak(r2.content, allToolNames);
        ledger(ctx, route, { type: 'action', action: 'GROUNDING_RETRY', model, requestId, retryRequestId: retryId, toolCalled: Boolean(r2.toolCalls?.length) });
        replyUsage = addUsage(replyUsage, u2)!;
        // A retry that imitates a tool call, or says nothing, leaves the first answer in place.
        if (!leaked && (r2.toolCalls?.length || r2.content.trim())) reply = r2;
      }
    }
    if (!reply.toolCalls?.length) {
      // AP3.2: remember the answer (text in memory only) and record its hash, so replies built from it can be footnoted.
      replies.remember(ctx.run.runId, reply.content, grounded ? undefined : NO_TOOLS_FOOTNOTE);
      // A helper call without tools (summarise, extract) is not the turn's answer and uses up nothing.
      if (toolsOffered) replies.answered(ctx.run.runId, readMark);
      ledger(ctx, route, { type: 'action', action: grounded ? 'MODEL_REPLY' : 'UNGROUNDED_REPLY', model, requestId, replySha256: replySha256(reply.content), finishReason: reply.stopReason ?? reply.finishReason });
    }

    const body = {
      id: `chatcmpl-${requestId}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: reply.content,
          ...(reply.toolCalls && reply.toolCalls.length > 0 ? { tool_calls: reply.toolCalls } : {}),
        },
        finish_reason: reply.finishReason,
      }],
      usage: chatUsage(replyUsage),
    };
    send(res, 200, body);
    if (opts.traces?.enabled) {
      writeTrace(
        { ...opts.traces, dir: `${opts.traces.dir}/${ctx.run.agentId}` },
        { timestamp: new Date().toISOString(), requestId, kind: 'llm', model, request: parsed, response: body },
        secretValues,
      );
    }
  }

  async function checkTool(ctx: RunContext, route: Route, call: JsonRpc): Promise<{ ok: true; consume?: string } | { ok: false; code: number; message: string; data?: unknown }> {
    const tool = typeof call.params?.name === 'string' ? call.params.name : '';
    const rule = ctx.policy.tools?.[route.id];
    if (!rule || (rule.allow !== '*' && !rule.allow.includes(tool))) {
      ledger(ctx, route, { type: 'mcp', mcpMethod: 'tools/call', mcpName: clip(tool), action: 'TOOL_DENIED' });
      return { ok: false, code: -32001, message: `tool not allowed: ${tool}` };
    }
    if (!checkToolApproval({ requireApproval: rule.requireApproval, tool }).approvalRequired) return { ok: true };
    const argsSha256 = payloadHash(call.params?.arguments ?? {});
    const approval = await opts.control.requestApproval({ runId: ctx.run.runId, route: route.id, tool, argsSha256 });
    if (approval.state === 'approved') return { ok: true, consume: approval.approvalId };
    if (approval.state === 'rejected') {
      ledger(ctx, route, { type: 'mcp', mcpMethod: 'tools/call', mcpName: clip(tool), action: 'TOOL_REJECTED', approvalId: approval.approvalId });
      return { ok: false, code: -32002, message: `tool call rejected by approver: ${tool}`, data: { approvalId: approval.approvalId } };
    }
    ledger(ctx, route, { type: 'mcp', mcpMethod: 'tools/call', mcpName: clip(tool), action: 'TOOL_APPROVAL_REQUIRED', approvalId: approval.approvalId });
    ctxCache.delete(ctx.run.runId);
    return {
      ok: false,
      code: -32003,
      message: `approval required for ${tool}; retry the same call after approval`,
      data: { approvalId: approval.approvalId },
    };
  }

  /**
   * E9: hold a request made in a person's name, or release the identical request once it is approved. Returns true when
   * it answered the request itself (held, refused); false means approved and consumed: forward it now. With `gated`, the
   * request is also shown with the secret it needs and where it goes, and the released secret is left in `gated.value` (S1).
   */
  async function holdOrRelease(req: http.IncomingMessage, res: http.ServerResponse, ctx: RunContext, route: Route, rest: string, raw: Buffer, gated?: { secret: string; destination: string; value?: string }): Promise<boolean> {
    const method = (req.method ?? 'GET').toUpperCase();
    if (!opts.control.holdRequest || (gated && !opts.control.checkoutSecret)) return deny(res, ctx, route, 503, 'hold_unavailable'), true;
    const described = describeHeldRequest({ method, path: rest, headers: req.headers, raw });
    if (!described.ok) return deny(res, ctx, route, 413, 'held_request_too_large', { limit: described.limit }), true;
    let { argsSha256, request }: Pick<HoldRequest, 'argsSha256' | 'request'> = described;
    if (gated) {
      const own = route.credential?.header?.toLowerCase();
      const headers = shownHeaders(req.headers, (k) => STRIP.has(k) || k === own);
      request = { ...request, headers, gatedSecret: gated.secret, destination: gated.destination };
      argsSha256 = payloadHash({ method, path: rest, headers, body: raw.toString('base64'), gatedSecret: gated.secret, destination: gated.destination });
      // Only what is shown goes along.
      req.headers = { accept: '*/*', ...headers, 'user-agent': 'agent-factory' };
    }
    let held: HoldOutcome;
    try {
      held = await opts.control.holdRequest({
        runId: ctx.run.runId,
        route: route.id,
        argsSha256,
        request: { ...request, ...(route.hold?.preview ? { preview: route.hold.preview } : {}) },
      });
    } catch (err) {
      console.error(`[gatekeeper-egress] hold ${route.id}: ${err instanceof Error ? err.message : String(err)}`);
      return deny(res, ctx, route, 503, 'hold_unavailable'), true;
    }
    if (gated && held.gatedSecret !== gated.secret) return deny(res, ctx, route, 503, 'gated_secret_not_shown'), true;
    if (held.state === 'approved' && gated) {
      let lease: SecretCheckoutOutcome;
      try {
        lease = await opts.control.checkoutSecret!({ runId: ctx.run.runId, approvalId: held.approvalId, gatedSecret: gated.secret, turnId: randomUUID(), proofHash: argsSha256 });
      } catch (err) {
        console.error(`[gatekeeper-egress] checkout for ${route.id}: ${err instanceof Error ? err.message : String(err)}`);
        lease = { ok: false, status: 503, error: 'checkout_unavailable' };
      }
      if (!lease.ok) return deny(res, ctx, route, lease.status, lease.error, { approvalId: held.approvalId }), true;
      if (lease.secretName !== gated.secret || !lease.value || !(Date.parse(lease.expiresAt) > Date.now())) return deny(res, ctx, route, 503, 'checkout_unusable', { approvalId: held.approvalId }), true;
      gated.value = lease.value;
      ledger(ctx, route, { type: 'action', action: 'GATED_SECRET_USED', gatedSecret: gated.secret, approvalId: held.approvalId, payloadSha256: argsSha256 });
      return false;
    }
    if (held.state === 'approved') {
      if (!(await opts.control.consumeApproval(held.approvalId))) return deny(res, ctx, route, 409, 'approval_already_used', { approvalId: held.approvalId }), true;
      ledger(ctx, route, { type: 'action', action: 'HELD_REQUEST_RELEASED', approvalId: held.approvalId, payloadSha256: argsSha256 });
      return false;
    }
    if (held.state === 'rejected') {
      markOutcome(res, 'denied');
      ledger(ctx, route, { type: 'action', action: 'HELD_REQUEST_REJECTED', approvalId: held.approvalId, payloadSha256: argsSha256 });
      send(res, 403, { error: 'rejected_by_approver', approvalId: held.approvalId, ...(held.notes ? { notes: held.notes } : {}) });
      return true;
    }
    ledger(ctx, route, { type: 'action', action: 'HELD_FOR_APPROVAL', approvalId: held.approvalId, payloadSha256: argsSha256 });
    send(res, 202, {
      status: 'held',
      approvalId: held.approvalId,
      message: 'Held for approval (E9): nothing was sent. The decision arrives in your mailbox or as a new run; once approved, send the identical request again to release it.',
    });
    return true;
  }

  /**
   * §6.20 AS6: an agent's call to an add-on. The run token stays here; the add-on gets a 60-second assertion signed by
   * the factory that names the agent, the run and that add-on. One row is written for every call of an identified run.
   */
  async function handleAddon(req: http.IncomingMessage, res: http.ServerResponse, target: { name: string; rest: string }): Promise<void> {
    const claims = await opts.runTokens.verify(presentedToken(req));
    if (!claims) return void send(res, 401, { error: 'invalid_run_token' });
    // Read again for every call: a grant that was changed, or an agent that was paused, counts from the next request.
    const ctx = await loadContext(claims.runId);
    if (!ctx || ctx.run.agentId !== claims.agentId || !ctx.run.live) return void send(res, 401, { error: 'run_not_live' });
    const route: Route = { id: addonRoute(target.name || 'unknown'), kind: 'http' };
    addonRoutes.add(route);
    const call = track(res, ctx, route.id);
    askedBy.set(res, { ctx, route });
    const method = (req.method ?? 'GET').toUpperCase();
    const addon = ctx.helperOf ? undefined : ctx.addons?.find((a) => a.name === target.name);
    const what: { method: string; pathShape: string; assertionId?: string } = {
      method,
      pathShape: pathShape(target.rest, (addon?.actions ?? []).map((a) => ({ actionId: '', route: route.id, method: a.method, path: a.path })), route.id),
    };
    const refuse = (status: number, code: string, extra: Record<string, unknown> = {}, row: Record<string, unknown> = {}) => {
      markOutcome(res, 'denied');
      m?.requests.add(1, { route: route.id, outcome: code, agent: ctx.run.agentId });
      ledger(ctx, route, { type: 'action', action: `EGRESS_DENIED_${code.toUpperCase()}`, ...what, ...row });
      send(res, status, { error: code, ...extra });
    };

    const halted = haltedReason(ctx);
    if (halted) return refuse(halted === 'isolated' ? 403 : 503, halted);
    if (!addon) return refuse(403, 'addon_not_granted');
    // E12: a person's roles decide which skills they reach through the agent, an add-on's among them.
    const access = readRoleAccess(ctx.access);
    if (access.kind === 'unreadable') return refuse(503, 'access_unreadable');
    if (access.kind === 'routes' && access.routes.get(route.id) === 'denied') return refuse(403, 'role_not_allowed');
    if (req.headers.upgrade !== undefined) return refuse(400, 'upgrade_not_supported');

    const upstream = opts.addonUpstream && addonUpstream(opts.addonUpstream, addon);
    if (!upstream) return refuse(503, 'addon_unavailable');
    const at = resolveUpstreamTarget(upstream, target.rest);
    if (!at.ok || at.canonical.malformed) return refuse(400, 'bad_path');
    const sent = at.dest.pathname.slice(new URL(upstream).pathname.length) || '/';
    const granted = matchAddonAction(addon.actions, method, sent, at.canonical.suffixCandidates);
    if (!granted.ok) return refuse(403, 'addon_action_not_granted');
    what.pathShape = granted.pattern;

    let raw: Buffer;
    try {
      raw = await readBody(req, limit);
    } catch (err) {
      if ((err as { status?: number }).status === 413) return refuse(413, 'request_too_large');
      throw err;
    }
    const override = methodOverrideOf({ path: target.rest, headers: req.headers, raw });
    if (override) return refuse(403, 'method_override', { field: override });
    if (!addon.running) return refuse(503, 'addon_unavailable');
    call?.start();
    if ((granted.hold || (namesRestliMethod(req.headers) && addon.actions.some((a) => a.hold))) && (await holdOrRelease(req, res, ctx, route, target.rest, raw))) return;

    let platform: Record<string, string> = {};
    try {
      if (opts.addonIdentity) platform = { 'x-serverless-authorization': `Bearer ${await opts.addonIdentity(at.dest.origin)}` };
    } catch (err) {
      console.error(`[gatekeeper-egress] identity for ${route.id}: ${err instanceof Error ? err.message : String(err)}`);
      return refuse(503, 'addon_unavailable', {}, { reason: 'identity_unavailable' });
    }
    let signed: Awaited<ReturnType<NonNullable<ControlClient['addonAssertion']>>> | undefined;
    try {
      signed = await opts.control.addonAssertion?.({ runId: ctx.run.runId, agentId: ctx.run.agentId, addon: addon.name });
    } catch (err) {
      console.error(`[gatekeeper-egress] assertion for ${route.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!signed?.ok) {
      // The control plane's own refusals are this route's too; anything else means it could not sign.
      const same = signed && ['run_not_live', 'isolated', 'paused', 'unhealthy', 'addon_not_granted', 'addon_unavailable'].includes(signed.error) ? signed : undefined;
      return refuse(same ? (same.error === 'run_not_live' ? 401 : same.status) : 503, same?.error ?? 'assertion_unavailable');
    }
    what.assertionId = signed.jti;
    route.upstream = upstream;
    let answered: number | undefined;
    let status: number;
    try {
      status = await forward(req, res, route, target.rest, raw, undefined, (s) => ((answered = s), { chunk: () => {} }), undefined, undefined, {
        dest: at.dest,
        headers: { ...addonHeaders(req.headers), ...platform, [ADDON_ASSERTION_HEADER]: signed.assertion },
      });
    } catch (err) {
      if (err instanceof AddressRefusedError) return refuse(503, 'addon_unavailable', {}, { host: err.host, reason: err.reason });
      throw err;
    }
    // A 401 here is the add-on refusing the agent. No stored credential failed, so it is not RUNTIME_AUTH_FAILURE.
    ledger(ctx, route, { type: 'action', action: 'EGRESS', ...what, ...(answered !== undefined ? { status: answered } : {}), ...(status !== answered ? { reason: status === 504 ? 'upstream_timeout' : status === 499 ? 'caller_left' : 'upstream_unreachable' } : {}) });
    sawAnswer(ctx, route, req.method, answered);
  }

  /** The gated values in use, by how many requests: each is known for masking and echo checks only while one is under way. */
  const gatedInUse = new Map<string, number>();

  /** S1: sends one approved request with its gated secret, once. The value is forgotten as soon as the request ends. */
  async function sendWithGatedSecret(req: http.IncomingMessage, res: http.ServerResponse, ctx: RunContext, route: Route, rest: string, raw: Buffer, value: string | undefined) {
    if (!value) return deny(res, ctx, route, 503, 'credential_unbound');
    const users = gatedInUse.get(value);
    // A value that was already known for another reason stays known.
    if (users !== undefined || !secretValues.has(value)) gatedInUse.set(value, (users ?? 0) + 1);
    secretValues.add(value);
    try {
      const status = await forward(req, res, route, rest, raw, formatCredential(route, value));
      sawAnswer(ctx, route, req.method, status);
      ledger(ctx, route, { type: 'action', action: status === 401 ? 'RUNTIME_AUTH_FAILURE' : 'EGRESS' });
    } finally {
      const left = (gatedInUse.get(value) ?? 0) - 1;
      if (left > 0) gatedInUse.set(value, left);
      else if (gatedInUse.delete(value)) secretValues.delete(value);
    }
  }

  async function handleMcp(req: http.IncomingMessage, res: http.ServerResponse, ctx: RunContext, route: Route, rest: string, raw: Buffer) {
    // MCP over HTTP is POST with JSON-RPC, plus GET (listen) and DELETE (end the session), which carry no body.
    if (req.method !== 'POST' && req.method !== 'GET' && req.method !== 'DELETE') return deny(res, ctx, route, 405, 'method_not_allowed');
    let parsed: JsonRpc | JsonRpc[] | undefined;
    let body = raw;
    if (req.method === 'POST') {
      const plain = plainJson(req, res, ctx, route, raw);
      if (!plain) return;
      parsed = plain.value as JsonRpc | JsonRpc[];
      body = plain.body;
    } else if (raw.length) return deny(res, ctx, route, 400, 'body_not_allowed');
    const calls = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
    const readable = (c: unknown) => typeof c === 'object' && c !== null && !Array.isArray(c) && ['string', 'undefined'].includes(typeof (c as JsonRpc).method);
    if (parsed && (!calls.length || !calls.every(readable))) return deny(res, ctx, route, 400, 'invalid_json');
    if (route.upstream && !resolveUpstreamTarget(route.upstream, rest).ok) return deny(res, ctx, route, 400, 'bad_path');
    const toolCalls = calls.filter((c) => c && c.method === 'tools/call');
    const decisions = await Promise.all(toolCalls.map((c) => checkTool(ctx, route, c)));
    const blocked = decisions.some((d) => !d.ok);
    if (blocked) {
      const errors = calls.map((c) => {
        const i = toolCalls.indexOf(c);
        const d = i >= 0 ? decisions[i] : undefined;
        const err = d && !d.ok ? { code: d.code, message: d.message, data: d.data } : { code: -32004, message: 'batch rejected: another call in this batch was not allowed' };
        return { jsonrpc: '2.0', id: c?.id ?? null, error: err };
      });
      return send(res, 200, Array.isArray(parsed) ? errors : errors[0]);
    }
    for (const d of decisions) {
      if (d.ok && d.consume && !(await opts.control.consumeApproval(d.consume))) {
        ledger(ctx, route, { type: 'action', action: 'EGRESS_DENIED_APPROVAL_ALREADY_USED', approvalId: d.consume });
        return send(res, 200, { jsonrpc: '2.0', id: (parsed as JsonRpc)?.id ?? null, error: { code: -32003, message: 'approval already used' } });
      }
    }
    const cred = await credential(route, ctx);
    if (route.credential && !cred) return deny(res, ctx, route, 503, 'credential_unbound');
    // AP3.2: a tool call counts as consulting only when its result is not an error (MCP reports failures inside a 200).
    const answer: Buffer[] = [];
    let answerBytes = 0;
    // A GET listens for messages that may be far apart; it ends when the caller leaves.
    const status = await forward(req, res, route, rest, body, cred, () => ({
      chunk: (b) => {
        if (answerBytes < 256 * 1024) answer.push(b);
        answerBytes += b.length;
      },
    }), undefined, undefined, undefined, req.method === 'GET' ? { idleMs: 0 } : undefined);
    if (status === 401) {
      evictCredential(route, ctx);
      ledger(ctx, route, { type: 'action', action: 'RUNTIME_AUTH_FAILURE' });
    }
    if (status >= 200 && status < 300 && toolCalls.length && mcpResultOk(Buffer.concat(answer).toString('utf8'))) replies.sawDataRead(ctx.run.runId);
    for (const c of calls) {
      if (!c?.method) continue;
      ledger(ctx, route, {
        type: 'mcp',
        mcpMethod: clip(c.method),
        mcpName: typeof c.params?.name === 'string' ? clip(c.params.name) : undefined,
        action: c.method === 'tools/call' ? 'TOOL_CALL' : undefined,
        payloadSha256: payloadHash(c.params ?? {}),
      });
    }
    // A GET, a DELETE or a bare JSON-RPC response names no method; it is still a request that left (E3).
    if (!calls.some((c) => c.method)) ledger(ctx, route, { type: 'action', action: 'EGRESS' });
  }

  /** Resolves once `isEmpty`, checking after each of `work` settles and once for work that is only now being queued. */
  async function drained(isEmpty: () => boolean, work: () => Iterable<Promise<unknown>>): Promise<void> {
    for (let quiet = 0; quiet < 2; ) {
      if (isEmpty()) quiet++;
      else quiet = 0;
      const now = [...work()];
      await (now.length ? Promise.all(now) : new Promise((r) => setTimeout(r, quiet ? 0 : 20)));
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = req.url ?? '/';
      if (url.split('?')[0] === '/internal/vendor-models' && req.method === 'POST') {
        if (!opts.serviceToken) return send(res, 404, { error: 'not_found' });
        const presented = (req.headers.authorization ?? '').replace(/^Bearer /, '');
        const a = Buffer.from(presented);
        const b = Buffer.from(opts.serviceToken);
        if (a.length !== b.length || !timingSafeEqual(a, b)) return send(res, 401, { error: 'unauthorized' });
        const raw = await new Promise<Buffer>((resolve, reject) => {
          const chunks: Buffer[] = [];
          let n = 0;
          req.on('data', (c: Buffer) => {
            n += c.length;
            if (n > 8192) reject(new Error('too_large'));
            else chunks.push(c);
          });
          req.on('end', () => resolve(Buffer.concat(chunks)));
          req.on('error', reject);
        }).catch(() => undefined);
        if (!raw) return send(res, 413, { error: 'body_too_large' });
        let body: { upstream?: unknown; adapter?: unknown; discoveryPath?: unknown; secretName?: unknown };
        try {
          body = JSON.parse(raw.toString('utf8'));
        } catch {
          return send(res, 400, { error: 'invalid_json' });
        }
        const secretName = typeof body.secretName === 'string' ? body.secretName : '';
        const upstream = typeof body.upstream === 'string' ? body.upstream : '';
        const adapter = typeof body.adapter === 'string' ? body.adapter : '';
        const discoveryPath = typeof body.discoveryPath === 'string' ? body.discoveryPath : undefined;
        if (!/^[A-Z][A-Z0-9_]*$/.test(secretName)) return send(res, 400, { error: 'invalid_secret_name' });
        let parsed: URL;
        try {
          parsed = new URL(upstream);
        } catch {
          return send(res, 400, { error: 'invalid_upstream' });
        }
        if (parsed.protocol !== 'https:') return send(res, 400, { error: 'invalid_upstream' });
        await ensureRoutes();
        const allowed = new Set<string>(cachedPlatformCredentials);
        if (opts.control.platformCredentialNames) {
          for (const name of (await opts.control.platformCredentialNames()) ?? []) {
            if (/^[A-Z][A-Z0-9_]*$/.test(name)) allowed.add(name);
          }
        }
        for (const route of routes.values()) {
          const name = route.credential?.secret;
          if (name && /^[A-Z][A-Z0-9_]*$/.test(name)) allowed.add(name);
        }
        if (!allowed.has(secretName)) return send(res, 403, { error: 'secret_not_held' });
        // GAP-182: discovery sends the key only to a host bound to it, like a model call.
        if (!(await keyBoundTo(secretName, parsed.host))) return send(res, 403, { error: 'secret_not_bound_to_host' });
        const bound = await bindSecrets([secretName], opts.providers);
        if (!bound.ok || !bound.env[secretName]) return send(res, 503, { error: 'credential_unbound' });
        if (bound.env[secretName].length >= 4) secretValues.add(bound.env[secretName]);
        try {
          const models = await discoverVendorModels({
            upstream,
            adapter,
            discoveryPath,
            apiKey: bound.env[secretName],
            fetchFn: opts.discoverFetch,
          });
          return send(res, 200, {
            models: models.map((m) => ({ id: m.id, name: m.name, ownedBy: m.ownedBy, created: m.created, description: m.description })),
          });
        } catch (err) {
          console.error(`[gatekeeper-egress] vendor discovery: ${err instanceof Error ? err.message.replace(bound.env[secretName], '[redacted]') : 'failed'}`);
          return send(res, 502, { error: 'discovery_failed' });
        }
      }

      // Epic #1002 item 17: one-click cloud model services. The control plane asks which of Bedrock / Vertex AI this
      // runtime can use, and which models each offers, answered with the gatekeeper-egress's own cloud identity (the
      // identity that calls the models). No secret is read and no model is invoked.
      if (url.split('?')[0] === '/internal/cloud-models' && req.method === 'POST') {
        if (!opts.serviceToken) return send(res, 404, { error: 'not_found' });
        const presented = (req.headers.authorization ?? '').replace(/^Bearer /, '');
        const a = Buffer.from(presented);
        const b = Buffer.from(opts.serviceToken);
        if (a.length !== b.length || !timingSafeEqual(a, b)) return send(res, 401, { error: 'unauthorized' });
        const raw = await new Promise<Buffer>((resolve, reject) => {
          const chunks: Buffer[] = [];
          let n = 0;
          req.on('data', (c: Buffer) => {
            n += c.length;
            if (n > 1024) reject(new Error('too_large'));
            else chunks.push(c);
          });
          req.on('end', () => resolve(Buffer.concat(chunks)));
          req.on('error', reject);
        }).catch(() => undefined);
        if (!raw) return send(res, 413, { error: 'body_too_large' });
        let body: { provider?: unknown };
        try {
          body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
        } catch {
          return send(res, 400, { error: 'invalid_json' });
        }
        const cm = opts.cloudModels ?? {};
        const env = cm.env ?? process.env;
        const providers = await detectCloudProviders(env, cm.fetch ?? fetch);
        if (body.provider === undefined) return send(res, 200, { providers });
        const info = providers.find((p) => p.id === body.provider);
        if (!info) return send(res, 400, { error: 'invalid_provider', message: 'provider must be bedrock or vertex' });
        if (!info.configured || !info.region) return send(res, 409, { error: 'provider_not_configured', message: info.reason ?? 'not configured' });
        try {
          const models =
            info.id === 'bedrock'
              ? await listBedrockModels({ region: info.region, ...(cm.awsCredentials ? { credentials: cm.awsCredentials } : {}), ...(cm.bedrockEndpoint ? { endpoint: cm.bedrockEndpoint } : {}), ...(cm.fetch ? { fetch: cm.fetch } : {}) })
              : await listVertexModels({ project: info.project!, region: info.region, ...(cm.gcpAccessToken ? { accessToken: cm.gcpAccessToken } : {}), ...(cm.vertexEndpoint ? { endpoint: cm.vertexEndpoint } : {}), ...(cm.fetch ? { fetch: cm.fetch } : {}) });
          return send(res, 200, { provider: info, models });
        } catch (err) {
          const status = err instanceof CloudListError ? err.status : 502;
          const message = err instanceof Error ? err.message.slice(0, 300) : 'listing failed';
          console.error(`[gatekeeper-egress] cloud model listing (${info.id}): ${message}`);
          return send(res, status === 403 ? 403 : status === 503 ? 503 : 502, { error: status === 403 ? 'cloud_permission_denied' : 'cloud_listing_failed', message });
        }
      }

      // M5(4a): the model list of one subscription connection, fetched from the vendor with that connection's OAuth token.
      // The control plane asks (it owns discovery's triggers and storage, TSK-328) and receives the list; it never sees the token.
      if (url.split('?')[0] === '/internal/subscription-models' && req.method === 'POST') {
        if (!opts.serviceToken) return send(res, 404, { error: 'not_found' });
        const presented = (req.headers.authorization ?? '').replace(/^Bearer /, '');
        const a = Buffer.from(presented);
        const b = Buffer.from(opts.serviceToken);
        if (a.length !== b.length || !timingSafeEqual(a, b)) return send(res, 401, { error: 'unauthorized' });
        const raw = await new Promise<Buffer>((resolve, reject) => {
          const chunks: Buffer[] = [];
          let n = 0;
          req.on('data', (c: Buffer) => {
            n += c.length;
            if (n > 4096) reject(new Error('too_large'));
            else chunks.push(c);
          });
          req.on('end', () => resolve(Buffer.concat(chunks)));
          req.on('error', reject);
        }).catch(() => undefined);
        if (!raw) return send(res, 413, { error: 'body_too_large' });
        const body = tryJson(raw) as { connection?: unknown } | undefined;
        const connection = typeof body?.connection === 'string' ? body.connection : '';
        if (!connection || connection.length > 128) return send(res, 400, { error: 'connection_required' });
        try {
          const found = await discoverSubscriptionModels(subscriptionOptions, connection);
          if (found.ok) return send(res, 200, { listAvailable: true, models: found.models });
          if (found.listAvailable === false) {
            // The vendor refused the token on its list, or has none for subscription tokens: say so, so admins add by model id.
            return send(res, 200, { listAvailable: false, reason: found.reason, ...(found.status ? { status: found.status } : {}), message: found.message, models: [] });
          }
          return send(res, 502, { error: 'discovery_failed', message: found.message });
        } catch (err) {
          if (err instanceof SubscriptionNeedsReconsentError) return send(res, 409, { error: 'subscription_needs_reconsent' });
          console.error(`[gatekeeper-egress] subscription discovery: ${err instanceof Error ? redactSecrets(err.message, secretValues) : 'failed'}`);
          return send(res, 502, { error: 'discovery_failed' });
        }
      }

      if (url.split('?')[0] === '/internal/model-probe' && req.method === 'POST') {
        if (!opts.serviceToken) return send(res, 404, { error: 'not_found' });
        const presented = (req.headers.authorization ?? '').replace(/^Bearer /, '');
        const a = Buffer.from(presented);
        const b = Buffer.from(opts.serviceToken);
        if (a.length !== b.length || !timingSafeEqual(a, b)) return send(res, 401, { error: 'unauthorized' });
        const raw = await new Promise<Buffer>((resolve, reject) => {
          const chunks: Buffer[] = [];
          let n = 0;
          req.on('data', (c: Buffer) => {
            n += c.length;
            if (n > 16 * 1024) reject(new Error('too_large'));
            else chunks.push(c);
          });
          req.on('end', () => resolve(Buffer.concat(chunks)));
          req.on('error', reject);
        }).catch(() => undefined);
        if (!raw) return send(res, 413, { error: 'body_too_large' });
        const body = tryJson(raw) as { model?: unknown; kind?: unknown; max_tokens?: unknown; prompt?: unknown } | undefined;
        const model = typeof body?.model === 'string' ? body.model.trim() : '';
        if (!model) return send(res, 400, { error: 'invalid_request', message: 'model is required' });
        if (body?.kind !== undefined && body.kind !== 'json' && body.kind !== 'long') {
          return send(res, 400, { error: 'invalid_request', message: 'kind must be json or long' });
        }
        const kind = body?.kind === 'long' ? 'long' : 'json';
        const caps = modelCapabilities(model);
        if (caps.kind !== 'chat') return send(res, 400, { error: 'not_a_chat_model', message: `${model} is a ${caps.kind} generator, not a chat model` });
        await ensureCatalog();
        const entry = findModel(activeCatalog, model);
        if (!entry) return send(res, 404, { error: 'unknown_model', message: `no admitted model "${model}"` });
        const prompt =
          typeof body?.prompt === 'string' && body.prompt.trim()
            ? body.prompt
            : kind === 'long'
              ? LONG_PROBE_PROMPT
              : JSON_PROBE_PROMPT;
        const maxTokens = typeof body?.max_tokens === 'number' && Number.isFinite(body.max_tokens) ? Math.floor(body.max_tokens) : undefined;
        const started = Date.now();
        const done = await complete({
          entry,
          adapters: adaptersFor(entry),
          body: {
            model,
            messages: [{ role: 'user', content: prompt }],
            ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
            ...(kind === 'json' ? { response_format: { type: 'json_object' } } : {}),
          },
        });
        if (!done.ok) {
          if (done.kind === 'refused') return send(res, done.status, { error: done.code, detail: done.detail });
          return send(res, done.error.status, { error: done.error.code, message: done.error.message });
        }
        return send(res, 200, {
          ok: true,
          model,
          kind,
          content: done.result.content,
          ...(done.result.reasoning ? { reasoning: done.result.reasoning } : {}),
          finishReason: done.result.finishReason,
          usage: done.result.usage,
          maxTokens: done.request.maxTokens,
          capabilities: {
            kind: caps.kind,
            maxOutputTokens: caps.maxOutputTokens,
            maxOutputTokensCap: caps.maxOutputTokensCap,
            jsonMode: caps.jsonMode,
            vision: caps.vision,
            reasoning: caps.reasoning,
          },
          elapsedMs: Date.now() - started,
        });
      }

      if (url === '/healthz') {
        if (opts.control.systemRoutes && Date.now() - lastRouteRefresh > ROUTE_REFRESH_INTERVAL_MS) {
          await ensureRoutes();
        }
        return send(res, 200, { status: 'ok', routes: [...routes.keys()] });
      }

      // Circuit breaker: refuse to proxy if the ledger is unreachable.
      // Agents must not egress without an audit trail.
      if (opts.control.ledgerAvailable?.() === false) {
        m?.ledgerUnavailable.add(1);
        res.setHeader('retry-after', '2');
        sayNotSent(res);
        return send(res, 503, { error: 'ledger_unavailable' });
      }

      // Forward HTTP proxy support (e.g. GET http://api.notion.com/v1/users)
      if (url.startsWith('http://') || url.startsWith('https://')) {
        const parsed = new URL(url);
        const claims = await opts.runTokens.verify(presentedToken(req));
        if (!claims) return send(res, 401, { error: 'invalid_run_token' });
        const ctx = await context(claims.runId);
        if (!ctx || ctx.run.agentId !== claims.agentId || !ctx.run.live) return send(res, 401, { error: 'run_not_live' });
        const proxyCall = track(res, ctx, `proxy-${parsed.hostname}`);
        proxyCall?.start();
        const halted = haltedReason(ctx);
        if (halted) {
          markOutcome(res, 'denied');
          recordHalted(ctx, halted, parsed.hostname);
          return send(res, halted === 'isolated' ? 403 : 503, { error: halted });
        }

        if (opts.control.systemRoutes && Date.now() - lastRouteRefresh > ROUTE_REFRESH_INTERVAL_MS) {
          await ensureRoutes();
        }

        // E12 item 4: a skill route's own host is not a way around the route's refusal.
        if (roleDeniedHost(readRoleAccess(ctx.access), routes, parsed.hostname)) {
          markOutcome(res, 'denied');
          void writeRow({ agentId: ctx.run.agentId, runId: ctx.run.runId, actor: `run:${ctx.run.agentId}`, type: 'action', action: 'EGRESS_DENIED_ROLE_NOT_ALLOWED', host: parsed.hostname }).catch(() => {});
          return send(res, 403, { error: 'role_not_allowed', host: parsed.hostname });
        }

        const proxyPort = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
        if (ctx.helperOf || !isHostAllowed(ctx.policy, parsed.hostname, proxyPort)) {
          markOutcome(res, 'denied');
          void writeRow({
            agentId: ctx.run.agentId,
            runId: ctx.run.runId,
            actor: `run:${ctx.run.agentId}`,
            type: 'action',
            action: `EGRESS_DENIED_HOST_${parsed.hostname}`,
          }).catch(() => {});
          return send(res, 403, { error: 'host_not_allowed', host: parsed.hostname });
        }

        const system = opts.enforceDeclaredActions !== false ? grantedSystemOfHost(ctx, routes, parsed.hostname) : undefined;
        if (system) {
          markOutcome(res, 'denied');
          ledger(ctx, system, { type: 'action', action: 'EGRESS_DENIED_ACTION_NOT_GRANTED', host: parsed.hostname });
          return send(res, 403, notByHostBody(system.id, parsed.hostname));
        }

        const raw = await readBody(req, limit);
        const routeStub: Route = { id: `proxy-${parsed.hostname}`, kind: 'http', upstream: `${parsed.protocol}//${parsed.host}` };
        askedBy.set(res, { ctx, route: routeStub });
        const status = await forward(req, res, routeStub, parsed.pathname + parsed.search, raw, undefined);
        void writeRow({
          agentId: ctx.run.agentId,
          runId: ctx.run.runId,
          actor: `run:${ctx.run.agentId}`,
          type: 'action',
          action: status === 401 ? 'RUNTIME_AUTH_FAILURE' : 'EGRESS_PROXY',
          host: parsed.hostname,
        }).catch(() => {});
        return;
      }

      if (url.split('?')[0] === `/${SKILL_DOCS_ROUTE_ID}`) {
        const claims = await opts.runTokens.verify(presentedToken(req));
        if (!claims) return send(res, 401, { error: 'invalid_run_token' });
        const ctx = await context(claims.runId);
        if (!ctx || ctx.run.agentId !== claims.agentId || !ctx.run.live) return send(res, 401, { error: 'run_not_live' });
        const stub: Route = { id: SKILL_DOCS_ROUTE_ID, kind: 'http', readOnly: true, profile: 'docs' };
        if (ctx.run.agentId !== 'skill-builder') return deny(res, ctx, stub, 403, 'route_not_allowed', { route: SKILL_DOCS_ROUTE_ID });
        if ((req.method ?? 'GET').toUpperCase() !== 'GET') return deny(res, ctx, stub, 403, 'read_only_route');
        if (ctx.agentState === 'ISOLATED') return deny(res, ctx, stub, 403, 'isolated');
        if (ctx.agentState === 'PAUSED') return deny(res, ctx, stub, 503, 'paused');
        if (ctx.run.state === 'BLOCKED_UNHEALTHY') return deny(res, ctx, stub, 503, 'unhealthy');
        if (!ctx.policy.routes.includes(SKILL_DOCS_ROUTE_ID)) return deny(res, ctx, stub, 403, 'route_not_allowed', { route: SKILL_DOCS_ROUTE_ID });
        if (opts.control.systemRoutes && Date.now() - lastRouteRefresh > ROUTE_REFRESH_INTERVAL_MS) await ensureRoutes();
        const requested = new URL(url, 'http://gatekeeper-egress.internal').searchParams.get('url') ?? '';
        const outcome = await readDocsBody(requested, routes.values() as Iterable<DocsRouteLike>, opts.docsFetch ?? checkedFetch(opts.resolveHost), {
          resolveDns: !opts.docsFetch,
        });
        if (!outcome.ok) {
          await ledger(ctx, stub, {
            type: 'action',
            action: `EGRESS_DENIED_${outcome.error.toUpperCase()}`,
            ...(outcome.host ? { host: outcome.host } : {}),
            ...(outcome.reason ? { reason: outcome.reason } : {}),
          });
          markOutcome(res, 'denied');
          return send(res, outcome.status, {
            error: outcome.error,
            ...(outcome.host ? { host: outcome.host } : {}),
            ...(outcome.reason ? { reason: outcome.reason } : {}),
          });
        }
        await ledger(ctx, stub, { type: 'action', action: 'EGRESS', host: outcome.host, routeId: outcome.routeId, bytes: outcome.bytes });
        return send(res, 200, {
          ok: true,
          host: outcome.host,
          routeId: outcome.routeId,
          contentType: outcome.contentType,
          truncated: outcome.truncated,
          bytes: outcome.bytes,
          text: outcome.text,
        });
      }

      const addonCall = parseAddonUrl(url);
      if (addonCall) return await handleAddon(req, res, addonCall);

      const named = url.match(/^\/([A-Za-z0-9_.-]+)(\/.*)?$/);
      if (named) await ensureRoutes(named[1]);
      const route = named ? routes.get(named[1]) : undefined;
      if (!route) return send(res, 404, { error: 'unknown_route' });

      const rest = named![2] ?? '/';

      const claims = await opts.runTokens.verify(presentedToken(req));
      if (!claims) return send(res, 401, { error: 'invalid_run_token' });
      const ctx = await context(claims.runId);
      if (!ctx || ctx.run.agentId !== claims.agentId || !ctx.run.live) return send(res, 401, { error: 'run_not_live' });
      // Attributed to the run only once its token is verified and live (E2): nobody else can write into its progress.
      const call = track(res, ctx, route.id);
      askedBy.set(res, { ctx, route });

      if (ctx.agentState === 'ISOLATED') return deny(res, ctx, route, 403, 'isolated');
      if (ctx.agentState === 'PAUSED') return deny(res, ctx, route, 503, 'paused');
      if (ctx.run.state === 'BLOCKED_UNHEALTHY') return deny(res, ctx, route, 503, 'unhealthy');
      const modelsImplied = route.kind === 'models' && ctx.policySet === true;
      // RT10: a workspace is held to its approved repositories, whatever else the agent may do; a helper has none.
      const workspace = ctx.helperOf ? undefined : workspaceCall(ctx.policy.workspace, githubKindOf(route), route.id, req.method, rest);
      if (workspace && !workspace.ok) return deny(res, ctx, route, 403, workspace.why);
      if (!modelsImplied && !workspace && !ctx.policy.routes.includes(route.id)) return deny(res, ctx, route, 403, 'route_not_allowed', { route: route.id });
      // E12 item 4: a person's roles, applied before the body is read and before any credential is injected.
      const roleAccess = readRoleAccess(ctx.access);
      if (roleAccess.kind === 'unreadable') return deny(res, ctx, route, 503, 'access_unreadable');
      if (roleAccess.kind === 'routes' && roleAccess.routes.has(route.id) && roleAccess.routes.get(route.id) !== 'allowed') {
        return deny(res, ctx, route, 403, 'role_not_allowed', { route: route.id });
      }
      // A restricted person's path is judged as written: encoded separators and `;` are left for the upstream to decode,
      // and could cross from an allowed route to a denied one that shares its origin.
      if (roleAccess.kind === 'routes' && [...roleAccess.routes.values()].some((v) => v !== 'allowed') && /%2f|%5c|%2e|;/i.test(rest)) {
        return deny(res, ctx, route, 400, 'bad_path');
      }
      const isBuiltin = Boolean(ctx.isBuiltin || SYSTEM_SERVICE_IDS.has(ctx.run.agentId));
      // M5(8): native provider routes (`kind === 'llm'`, M4) never serve subscription models, so standing is checked up front;
      // on `kind === 'models'`, standing is evaluated per candidate inside `handleModels` so $0-priced entries pass at { perDay: 0, perMonth: 0 }.
      if (route.kind === 'llm' && !isBuiltin) {
        if (ctx.run.state === 'BLOCKED_BUDGET_EXCEEDED') return deny(res, ctx, route, 402, budgetError(ctx), { window: 'blocked' });
        const standing = checkStanding({
          limits: ctx.policy.budgetUsd,
          spend: ctx.spend,
          ...holds.pending(payerOf(ctx)),
        });
        if (!standing.inGoodStanding) return deny(res, ctx, route, 402, budgetError(ctx), { window: standing.window });
      }

      let raw: Buffer;
      try {
        raw = await readBody(req, workspace?.push ? Math.max(limit, MAX_PUSH_BYTES) : limit);
      } catch (err) {
        if ((err as { status?: number }).status === 413) return deny(res, ctx, route, 413, 'request_too_large');
        throw err;
      }
      // E3.2 (#299): a helper is read-only on every route but the factory model API, whatever its parent may do, and
      // reaches no connection route.
      if (ctx.helperOf && route.connection) return deny(res, ctx, route, 403, 'route_not_allowed', { route: route.id });
      if (route.readOnly || (ctx.helperOf && route.kind !== 'models')) {
        const verdict = readOnlyVerdict(req.method, rest, req.headers, raw);
        if (!verdict.ok) return deny(res, ctx, route, 403, 'read_only_route', { reason: verdict.why });
      }
      // E9: every rule after this judges the method the request was sent with, so it may not ask to be read as another.
      const override = route.kind === 'models' ? undefined : methodOverrideOf({ path: rest, headers: req.headers, raw });
      if (override) return deny(res, ctx, route, 403, 'method_override', { field: override });
      // AP3: a reply is matched to the model's answer as the agent sent it, before any rewrite (review #198).
      const sentContent = isDiscordReply(route, req.method, rest) ? (tryJson(raw) as { content?: unknown } | undefined)?.content : undefined;
      if (route.stripSignInLinks && raw.length && /json/i.test(String(req.headers['content-type'] ?? ''))) {
        const parsed = tryJson(raw);
        if (parsed !== undefined) {
          const factoryUrls = [opts.factoryPublicUrl, ...(opts.factoryBrowserUrls ?? [])].filter((url): url is string => Boolean(url && url.trim()));
          const r = stripSignInLinksFromJson(parsed, factoryUrls);
          if (r.removed) {
            raw = Buffer.from(JSON.stringify(r.value));
            // Never the URLs themselves: only that links were removed, and how many.
            ledger(ctx, route, { type: 'action', action: 'SIGN_IN_LINK_REMOVED', count: r.removed });
          }
        }
      }
      if (route.maxContentChars && raw.length && /json/i.test(String(req.headers['content-type'] ?? ''))) {
        const content = (tryJson(raw) as { content?: unknown } | undefined)?.content;
        // UTF-16 units: never fewer than the destination's own count of characters, so an over-long message is never let through.
        if (typeof content === 'string' && content.length > route.maxContentChars) {
          return deny(res, ctx, route, 422, 'message_too_long', { field: 'content', limit: route.maxContentChars, length: content.length });
        }
      }
      // S1: a gated secret is added to one approved request on an ordinary route, and nowhere else.
      const gatedName = gatedSecretOf(credentialNames(route, ctx), ctx.gatedSecrets);
      if (gatedName && (route.kind !== 'http' || route.connection || !route.upstream || isAwsSigV4(route.credential?.encoding) || isGcpSaJwt(route.credential?.encoding))) {
        return deny(res, ctx, route, 403, 'gated_secret_not_supported');
      }
      // RT10: a push is checked just before it is sent, which only an ordinary route does.
      if (workspace && (route.kind !== 'http' || route.connection || gatedName)) return deny(res, ctx, route, 403, 'workspace_route_not_supported');
      // RT10: a CI job is started only when an admin approved it. Before any hold, so a person is never asked about another.
      const sentTo = route.upstream && route.kind === 'http' ? resolveUpstreamTarget(route.upstream, rest) : undefined;
      if (sentTo && !sentTo.ok) return deny(res, ctx, route, 400, 'bad_path');
      const ci = sentTo && ciCall(ctx.policy.ciJobs, githubKindOf(route), route.id, req.method, rest, sentTo.dest.pathname, req.headers, raw);
      if (ci?.kind === 'refused') return deny(res, ctx, route, 403, ci.why);
      if (ci?.kind === 'start') raw = ci.body;
      let gated: { secret: string; destination: string; value?: string } | undefined;
      // Model routes report their start once the model is known (handleLlm, handleModels).
      if (route.kind !== 'llm' && route.kind !== 'models') call?.start();
      if (route.kind === 'llm' || route.kind === 'models') {
        const handle = route.kind === 'llm' ? handleLlm : handleModels;
        if (req.method !== 'POST') return await handle(req, res, ctx, route, rest, raw);
        const leave = holds.enter(ctx.run.runId);
        if (!leave) {
          res.setHeader('retry-after', '1');
          return deny(res, ctx, route, 429, 'too_many_model_calls');
        }
        try {
          return await handle(req, res, ctx, route, rest, raw);
        } finally {
          leave();
        }
      }
      if (route.kind === 'mcp') return await handleMcp(req, res, ctx, route, rest, raw);
      // AP3.4: a Discord reply built from an answer given without tools, or from no answer at all, is footnoted.
      if (isDiscordReply(route, req.method, rest)) {
        const marked = footnoteDiscordBody(raw, (content) => replies.footnoteFor(ctx.run.runId, typeof sentContent === 'string' ? sentContent : content), route.maxContentChars ?? 2000);
        if (marked?.skipped) {
          // Content is never cut to fit a footnote: the message goes as sent, and the ledger says it was not marked.
          ledger(ctx, route, { type: 'action', action: 'REPLY_FOOTNOTE_SKIPPED', footnote: marked.footnote });
        } else if (marked) {
          raw = marked.body;
          ledger(ctx, route, { type: 'action', action: 'REPLY_FOOTNOTED', footnote: marked.footnote });
        }
      }
      let holdSuffixCandidates: string[][] | undefined;
      let holdMalformedPath: boolean | undefined;
      if (route.upstream) {
        const target = resolveUpstreamTarget(route.upstream, rest);
        if (!target.ok) return deny(res, ctx, route, 400, 'bad_path');
        holdSuffixCandidates = target.canonical.suffixCandidates;
        holdMalformedPath = target.canonical.malformed;
        if (gatedName) gated = { secret: gatedName, destination: target.dest.origin + target.dest.pathname };
      }
      // E11: at a connected system only an approved action goes on, reads included. The factory's own agents have no grants:
      // for them, a write their skills do not declare is refused. The operator can have both only recorded.
      const asked = { route: route.id, method: req.method ?? 'GET', suffixCandidates: holdSuffixCandidates, malformedPath: holdMalformedPath };
      const declared = ctx.grantedActions && [...ctx.grantedActions, ...(ctx.skillHolds ?? [])];
      // RT10: an admin approved a workspace's calls, for its repositories, with the workspace itself.
      if (route.kind === 'http' && !workspace && !(ctx.actionGrants ? isGrantedAction({ ...asked, actions: ctx.actionGrants }) : isDeclaredAction({ ...asked, actions: declared }))) {
        const notApproved = ctx.actionGrants !== undefined && isGrantedAction({ ...asked, actions: declared });
        const what = { method: (req.method ?? '').toUpperCase(), pathShape: pathShape(rest, ctx.grantedActions ?? [], route.id) };
        if (opts.enforceDeclaredActions !== false) {
          ledger(ctx, route, { type: 'action', action: notApproved ? 'EGRESS_DENIED_ACTION_NOT_GRANTED' : 'EGRESS_DENIED_ACTION_NOT_DECLARED', ...what });
          markOutcome(res, 'denied');
          return send(res, 403, (notApproved ? notGrantedBody : notDeclaredBody)(route.id, req.method, rest));
        }
        console.warn(`[gatekeeper-egress] undeclared action by ${ctx.run.agentId} on ${route.id}: ${what.method} ${what.pathShape}`);
        ledger(ctx, route, { type: 'action', action: 'EGRESS_UNDECLARED_ACTION', ...what });
      }
      if (
        (gated || checkHold({
          hold: route.hold,
          skillActions: [...(ctx.skillHolds ?? []), ...(ctx.actionGrants ?? [])],
          route: route.id,
          method: req.method ?? 'GET',
          path: rest,
          restliMethod: namesRestliMethod(req.headers),
          ...(holdSuffixCandidates !== undefined ? { suffixCandidates: holdSuffixCandidates } : {}),
          ...(holdMalformedPath !== undefined ? { malformedPath: holdMalformedPath } : {}),
        }).held) &&
        (await holdOrRelease(req, res, ctx, route, rest, raw, gated))
      ) return;
      if (gated) return await sendWithGatedSecret(req, res, ctx, route, rest, raw, gated.value);
      // Agent-authored Buzz room posts act as `agent:<id>` under its own `npub`, not impersonating a human under E9.
      if (route.kind === 'buzz') {
        // What a Buzz post did is in its own answer, and its event id makes a repeat safe.
        sentOn.add(res);
        return await handleBuzzRoute({
          req,
          res,
          ctx,
          route,
          rest,
          raw,
          buzzExchange: opts.buzzExchange,
          maxA2aHops: opts.maxA2aHops,
          allowHttpSystems: opts.allowHttpSystems === true,
          addressesOf: (dest) => resolveChecked(dest.hostname, reachOf(route, dest), opts.resolveHost),
          runToken: presentedToken(req),
          control: opts.control,
          dmChannels: buzzDmChannels,
          secretValues,
          deny,
          ledger,
          send,
        });
      }
      if (route.connection) return await handleConnection(req, res, ctx, route, rest, raw);
      // #334: the agent's own GitHub App key when it has one installed on the target org; else the route's credential.
      // GAP-256: a GraphQL call names its org in X-GitHub-Org (or its variables); a hint that is not an org name is refused.
      const graphql = { req, raw };
      if (isGithubGraphql(route, rest, req) && githubGraphqlOrg(req, raw) === null) {
        return deny(res, ctx, route, 400, 'bad_github_org');
      }
      const app = await githubAppCredential(route, ctx, rest, graphql);
      const appCred = app?.header;
      if (isAwsSigV4(route.credential?.encoding)) {
        const action = billingActionOf(req.method, rest, req.headers as Record<string, unknown>, opts.awsBillingHosts);
        if (!action.ok) return deny(res, ctx, route, 403, 'action_not_allowed');
        const rawSecret = await credential(route, ctx);
        if (!rawSecret) return deny(res, ctx, route, 503, 'credential_unbound');
        const parsed = parseBillingSecret(rawSecret, secretValues);
        if (!parsed) return deny(res, ctx, route, 503, 'credential_unbound');
        let session;
        try {
          session = await billingSessions.get(parsed);
        } catch (err) {
          console.error(`[gatekeeper-egress] aws-sigv4 assume-role ${route.id}: ${err instanceof Error ? err.message : 'failed'}`);
          return deny(res, ctx, route, 502, 'upstream_unreachable');
        }
        const contentType = String(req.headers['content-type'] ?? 'application/x-amz-json-1.1');
        const signedHeaders = signBillingRequest({
          dest: action.dest,
          service: action.service,
          body: raw,
          contentType,
          target: action.target,
          creds: session,
          now: opts.now ? new Date(opts.now()) : undefined,
        });
        const status = await forward(req, res, route, rest, raw, undefined, undefined, undefined, undefined, { dest: action.dest, headers: signedHeaders });
        ledger(ctx, route, { type: 'action', action: status === 401 ? 'RUNTIME_AUTH_FAILURE' : 'EGRESS', awsAction: action.action });
        if (status === 401) {
          evictCredential(route, ctx);
          billingSessions.clear();
        }
        return;
      }
      if (isGcpSaJwt(route.credential?.encoding)) {
        if (!opts.gcpBillingProject) return deny(res, ctx, route, 503, 'gcp_billing_project_unset');
        const action = gcpBillingActionOf(req.method, rest, opts.gcpBillingHosts, opts.gcpBillingProject);
        if (!action.ok) return deny(res, ctx, route, 403, 'action_not_allowed');
        const rawSecret = await credential(route, ctx);
        if (!rawSecret) return deny(res, ctx, route, 503, 'credential_unbound');
        const parsed = parseServiceAccount(rawSecret, secretValues);
        if (!parsed) return deny(res, ctx, route, 503, 'credential_unbound');
        let accessToken: string;
        try {
          accessToken = await gcpTokens.get(parsed);
        } catch (err) {
          console.error(`[gatekeeper-egress] gcp-sa-jwt mint ${route.id}: ${err instanceof Error ? err.message : 'failed'}`);
          return deny(res, ctx, route, 502, 'upstream_unreachable');
        }
        const contentType = String(req.headers['content-type'] ?? 'application/json');
        const signedHeaders: Record<string, string> = {
          authorization: `Bearer ${accessToken}`,
          host: action.dest.host,
          accept: 'application/json',
          'content-type': contentType,
        };
        const status = await forward(req, res, route, rest, raw, undefined, undefined, undefined, undefined, { dest: action.dest, headers: signedHeaders });
        ledger(ctx, route, { type: 'action', action: status === 401 ? 'RUNTIME_AUTH_FAILURE' : 'EGRESS', gcpAction: `${action.method} ${action.dest.pathname}` });
        if (status === 401) {
          evictCredential(route, ctx);
          gcpTokens.clear();
        }
        return;
      }
      const cred = appCred ?? (await credential(route, ctx));
      if (route.credential && !cred) return deny(res, ctx, route, 503, 'credential_unbound');
      if (workspace?.push) {
        const push = readPush(raw, req.headers['content-encoding']);
        if (!push.ok) return deny(res, ctx, route, 403, 'push_not_allowed', { reason: push.why });
        if (push.branches.length) {
          const name = appCred ? 'authorization' : route.credential?.header?.toLowerCase();
          const upstream = new URL(route.upstream!);
          const main = await defaultBranchOf(route.upstream!, workspace.repository, name && cred ? { [name]: cred } : {}, await resolveChecked(upstream.hostname, reachOf(route, upstream), opts.resolveHost));
          if (!main) return deny(res, ctx, route, 503, 'default_branch_unknown');
          if (push.branches.includes(main)) return deny(res, ctx, route, 403, 'push_not_allowed', { reason: 'default_branch' });
        }
      }
      if (ci?.kind === 'download') return await sendCiResult(res, ctx, route, rest, ci, appCred ? 'authorization' : route.credential?.header?.toLowerCase(), cred);
      const status = await forward(req, res, route, rest, raw, cred, undefined, undefined, appCred ? 'authorization' : undefined);
      if (ci?.kind === 'start' && status >= 200 && status < 300) ledger(ctx, route, { type: 'action', action: 'CI_JOB_STARTED', repository: ci.job.repository, workflow: ci.job.workflow, ref: ci.job.ref });
      if (app) ledger(ctx, route, { type: 'action', action: 'GITHUB_APP_KEY_USED', org: app.org });
      // AP3.2: a successful read consults the system; a write, or anything on the Discord route, does not.
      sawAnswer(ctx, route, req.method, status);
      ledger(ctx, route, { type: 'action', action: status === 401 ? 'RUNTIME_AUTH_FAILURE' : 'EGRESS' });
      if (status === 401) evictCredential(route, ctx);
    } catch (err) {
      const asked = askedBy.get(res);
      if (err instanceof AddressRefusedError && asked) return refuseAddress(res, asked.ctx, asked.route, err);
      const { status = 500, retryAfter, controlPlaneAway } = err as { status?: number; retryAfter?: number; controlPlaneAway?: boolean };
      if (controlPlaneAway) sayNotSent(res);
      if (retryAfter && !res.headersSent) res.setHeader('retry-after', String(retryAfter));
      send(res, status, { error: redactSecrets(err instanceof Error ? err.message : String(err), secretValues) });
    }
  });

  server.on('connect', async (req: http.IncomingMessage, clientSocket: stream.Duplex, head: Buffer) => {
    try {
      const cpTunnel = opts.controlTunnel;
      const presented = presentedToken(req);
      if (cpTunnel && cpTunnel.hosts.length > 0 && presented && sameSecret(presented, cpTunnel.serviceToken)) {
        const [host = '', portStr = ''] = (req.url ?? '').split(':');
        const dest = host.toLowerCase();
        const allowedPort = cpTunnel.port ?? 443;
        if (!cpTunnel.hosts.includes(dest) || Number(portStr || '443') !== allowedPort) {
          console.warn(`[gatekeeper-egress] control-plane tunnel refused: ${dest || '(none)'}`);
          clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          clientSocket.destroy();
          return;
        }
        const upstream = net.connect(allowedPort, dest, () => {
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head && head.length) upstream.write(head);
          upstream.pipe(clientSocket);
          clientSocket.pipe(upstream);
        });
        upstream.on('error', (err) => {
          console.warn(`[gatekeeper-egress] control-plane tunnel to ${dest}: ${err.message}`);
          if (clientSocket.writable) clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
          else clientSocket.destroy();
        });
        clientSocket.on('error', () => upstream.destroy());
        return;
      }
      // Circuit breaker: refuse tunnels if the ledger is unreachable.
      if (opts.control.ledgerAvailable?.() === false) {
        m?.ledgerUnavailable.add(1);
        clientSocket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
        clientSocket.destroy();
        return;
      }

      const token = presentedToken(req);
      const claims = await opts.runTokens.verify(token);
      if (!claims) {
        clientSocket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        clientSocket.destroy();
        return;
      }
      const ctx = await context(claims.runId);
      if (!ctx || ctx.run.agentId !== claims.agentId || !ctx.run.live) {
        clientSocket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        clientSocket.destroy();
        return;
      }
      const authority = parseAuthority(req.url);
      const destHost = authority?.host;
      const destPort = authority?.port ?? 0;
      const tunnel = progress && destHost ? new ProgressCall(progress, ctx.run.runId, ctx.run.agentId, `tunnel-${destHost}`) : undefined;
      tunnel?.start();
      const refuse = (line: string, status: number) => {
        if (tunnel) tunnel.outcome = 'denied';
        tunnel?.end(status);
        clientSocket.write(`HTTP/1.1 ${line}\r\n\r\n`);
        clientSocket.destroy();
      };
      const halted = haltedReason(ctx);
      if (halted) {
        recordHalted(ctx, halted, destHost);
        return refuse('403 Forbidden', 403);
      }

      if (!destHost) return refuse('400 Bad Request', 400);

      if (opts.control.systemRoutes && Date.now() - lastRouteRefresh > ROUTE_REFRESH_INTERVAL_MS) {
        await ensureRoutes();
      }

      if (roleDeniedHost(readRoleAccess(ctx.access), routes, destHost)) {
        void writeRow({ agentId: ctx.run.agentId, runId: ctx.run.runId, actor: `run:${ctx.run.agentId}`, type: 'action', action: 'EGRESS_DENIED_ROLE_NOT_ALLOWED', host: destHost }).catch(() => {});
        return refuse('403 Forbidden', 403);
      }

      if (ctx.helperOf || !isHostAllowed(ctx.policy, destHost, destPort)) {
        void writeRow({
          agentId: ctx.run.agentId,
          runId: ctx.run.runId,
          actor: `run:${ctx.run.agentId}`,
          type: 'action',
          action: `EGRESS_DENIED_HOST_${destHost}`,
        }).catch(() => {});
        return refuse('403 Forbidden', 403);
      }

      const system = opts.enforceDeclaredActions !== false ? grantedSystemOfHost(ctx, routes, destHost) : undefined;
      if (system) {
        ledger(ctx, system, { type: 'action', action: 'EGRESS_DENIED_ACTION_NOT_GRANTED', host: destHost });
        return refuse('403 Forbidden', 403);
      }

      const row = { agentId: ctx.run.agentId, runId: ctx.run.runId, actor: `run:${ctx.run.agentId}`, type: 'action', host: destHost, port: destPort };
      let addresses: Address[];
      try {
        addresses = await resolveChecked(destHost, listedPrivate(destHost, destPort) ? 'private' : 'public', opts.resolveHost);
      } catch (err) {
        if (err instanceof AddressRefusedError) {
          void writeRow({ ...row, action: 'EGRESS_DENIED_ADDRESS_NOT_ALLOWED', reason: err.reason }).catch(() => {});
          return refuse('403 Forbidden', 403);
        }
        if (tunnel) tunnel.outcome = 'error';
        tunnel?.end(502);
        console.warn(`[gatekeeper-egress] connect error to ${destHost}:${destPort}: ${err instanceof Error ? err.message : String(err)}`);
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        return;
      }
      if (clientSocket.destroyed) return;

      let opened = false;
      let closeReason = 'closed';
      const upstreamSocket = net.connect({ port: destPort, host: destHost, lookup: pinned(addresses) }, () => {
        opened = true;
        trackTunnel(entry);
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length) upstreamSocket.write(head);
        upstreamSocket.pipe(clientSocket);
        clientSocket.pipe(upstreamSocket);
        void writeRow({ ...row, action: 'EGRESS_TUNNEL' }).catch(() => {});
      });
      const entry: Tunnel = {
        runId: ctx.run.runId,
        agentId: ctx.run.agentId,
        host: destHost,
        port: destPort,
        close(reason) {
          closeReason = reason;
          untrackTunnel(entry);
          upstreamSocket.destroy();
          clientSocket.destroy();
        },
      };
      // E3: one row when the tunnel ends, with what passed through it. Either side closing ends both.
      upstreamSocket.once('close', () => {
        untrackTunnel(entry);
        if (opened) void writeRow({ ...row, action: 'EGRESS_TUNNEL_CLOSED', reason: closeReason, bytesSent: upstreamSocket.bytesWritten, bytesReceived: upstreamSocket.bytesRead }).catch(() => {});
        if (opened && !clientSocket.destroyed) clientSocket.end();
      });

      clientSocket.once('close', () => {
        tunnel?.end(opened ? 200 : 502);
        upstreamSocket.destroy();
      });
      upstreamSocket.on('error', (err) => {
        if (tunnel && !tunnel.outcome) tunnel.outcome = (err as NodeJS.ErrnoException).code === 'ETIMEDOUT' ? 'timeout' : 'error';
        console.warn(`[gatekeeper-egress] connect error to ${destHost}:${destPort}: ${err.message}`);
        // A dial that never connected gets an explicit status instead of a bare hang-up,
        // so the agent can tell an unreachable host from a refused one.
        if (!opened && clientSocket.writable) clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        else clientSocket.destroy();
      });
      clientSocket.on('error', () => upstreamSocket.destroy());
    } catch (err) {
      if ((err as { status?: number }).status === 503 && clientSocket.writable) clientSocket.end('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 2\r\n\r\n');
      else clientSocket.destroy();
    }
  });

  server.on('close', () => {
    progress?.stop();
    for (const t of [...tunnels]) t.close('shutdown');
    if (probeTimer) clearInterval(probeTimer);
  });
  drains.set(server, {
    idle: () => drained(() => active.size === 0, () => []),
    abandon() {
      stopping = true;
      for (const t of [...tunnels]) t.close('shutdown');
      for (const end of [...active]) end();
    },
    flush: () => drained(() => active.size === 0 && pendingRows.size === 0, () => pendingRows),
  });
  return server;
}
