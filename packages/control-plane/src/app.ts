import { evaluateReadiness } from './readiness.js';
import { lookupDocs } from './docs-lookup.js';
import { readModelProbe, recordModelProbe } from './model-probe-state.js';
import { admitAgentBuilder, admitSkillBuilder, admitFactoryManager, FACTORY_MANAGER_ID, modelRouteCause, refreshAdmittedManagerSoulOnStart, syncManagerHandoffs } from './factory-manager-admit.js';
import { admitFinley, refreshAdmittedFinleySoulOnStart, syncAdmittedFinleyOnStart } from './finley-admit.js';
import { firstRunSteps } from './first-run-steps.js';
import http from 'node:http';
import { hostAllowlist } from './host-allowlist.js';
import { forwardIngressHook } from './ingress-hooks.js';
import { installOutboundProxy } from './outbound-proxy.js';
import { handleAuthMigration } from './auth-migration.js';
import { apiKeyFromAuthorization, trustedProxyCountFromEnv } from '@beercanlabs/factory-auth';
import { type ApiKeyStore, type ApiKeyRecord } from '@beercanlabs/factory-bouncer';
import { HOUSE_STAFF_FIXED_REASON, houseStaffMayCallRunOperation, houseStaffActorId, houseStaffPrivileges, isHouseStaff } from './house-staff.js';
import {
  bearerAuthMethod,
  buildAuthRequestLogEntry,
  keyAuthMethod,
  principalAuthMethod,
  requestAccessJwt,
  requestAuthMethod,
  requestKeyInfo,
  requestLogActor,
  type AuthMethod,
  type AuthRequestLogEntry,
} from './auth-method.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { timingSafeEqual, randomUUID, createHash, createHmac } from 'node:crypto';
import { checkAgentUpdate, extractGitHubRepo, isNewerVersion, parseSemVer, resolveReleaseCommit } from './updates.js';
import { installOfferedUpdate } from './updates-install.js';
import type { SecretProvider } from '@beercanlabs/factory-secrets-bind';
import { bindSecrets } from '@beercanlabs/factory-secrets-bind';
import { canonicalJson, LedgerFencedError, LedgerRangeError, StateFileDamagedError, redactSecrets, payloadHash, type ChainedEvent, type CheckpointSink, type LedgerStore } from '@beercanlabs/factory-ledger';
import { ROLES, accessAssertionOf, type AccessAuth, type AuthProvider, type AuthResult, type Principal, type Role } from '@beercanlabs/factory-auth';
import { cartridgeRoleProblems, classifySecrets, effectiveAccess, type BudgetStanding, type Surface } from '@beercanlabs/factory-contract';
import {
  AgentRecord,
  registryOf,
  SYSTEM_SERVICE_IDS,
  admissionOf,
  admit,
  beginAdmission,
  checkRepoUrl,
  connectionsOf,
  credentialsOf,
  effectiveAgentKind,
  egressOf,
  parseAgentKind,
  rolesOf,
  skillIdsOf,
  skillRoutesOf,
  memoryArchetypeOf,
  FULL_SHA,
  gitLsRemoteResolver,
  isBuiltinCartridge,
  pinSource,
  stateAfterRefusal,
  type AgentCategory,
  type AgentKind,
  type CommitResolver,
  type ConfigStore,
  type SkillChecker,
  type SkillPackageStore,
  type SkillSource,
  type GroupStore,
  type TeamStore,
} from '@beercanlabs/factory-registrar';
import { cancelRuns, conversationOf, laneOf, mailboxOfRun, runsSideBySide, AdmissionRefusedError, READY_POOL_COMPUTE, SYSTEM, ownMindPrefix, activeRun, applyKillSwitch, blockRun, createRun, deliverToMailbox, finishRun, haltUnhealthy, isTerminal, markRunReady, nextFromMailbox, noteStartStages, resetAgent, routeEvents, effectiveMindPrefix, scheduleTimeout, scopedMemoryAccess, unblockRun, type CallbackPolicy, type DeployProvider, type PurgeComputeResult, type Run, type RunStore, type Runtime, type RunTokens, type SourceRef, type MailboxMessage, type MailboxQueue, type MailboxStore } from '@beercanlabs/factory-property-manager';
import { pauseOrigin, pauseOrigins, type PauseOrigin } from './pause-origin.js';
import { ZERO_BUDGET_LIMITS, isZeroPrice, checkStanding, spendDetail, workOf, workOfCall, type BudgetLimits, type Price, type SpendTracker } from '@beercanlabs/factory-budget';
import {
  AGENT_SCOPED,
  GrantStoreUnavailableError,
  PrincipalStoreUnavailableError,
  authorize,
  authorizeIngress,
  directCaller,
  heldCopyOf,
  heldToolName,
  isValidUserPrincipalId,
  normalizeActorToPrincipal,
  normalizeEmail,
  parseHoldRequest,
  requiredRoleForPrivilege,
  resolveLinkAgentMembership,
  type Approval,
  type ApprovalStore,
  type AuthenticatedCaller,
  type AuthorizeResource,
  type EffectiveGrant,
  type GrantStore,
  type PrincipalStore,
  type Privilege,
  type SpeakAsGrantStore,
} from '@beercanlabs/factory-bouncer';
import { ModelAccessStore, applyApprovedModelAccess, canManageModels, handleModelAccessRoutes, isModelAccessChange, isRestricted, ledgerModelAccessDenied, modelAccessOf, policyModels, restrictedAccessFor, restrictedRefusal } from './model-access.js';
import { handleModelProviderRoutes } from './model-providers.js';
import { validatePolicy, applyModelsRemoval, effectiveAgentModels, GLOBAL_POLICY_ID, type AgentPolicy, type PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { verifyRun } from '@beercanlabs/factory-gatekeeper/run-token';

/** E9: the largest held request body the control plane keeps (characters, base64 included). */
import { Keymaster, type ConnectionKeymaster, type SubscriptionKeymaster } from '@beercanlabs/factory-keymaster';
import { handleConnections } from './connections.js';
import {
  bindModelStoreConnectionResolver,
  cacheSubscriptionView,
  enrichSubscriptionSpendReport,
  getCachedSubscriptionView,
  getSubscriptions,
  handleSubscriptions,
  startSubscriptionDiscoveryTimer,
} from './subscriptions.js';
import { handleSubscriptionWindows } from './subscription-windows.js';
import { getSubscriptionCaps } from './subscription-caps.js';
import { handleCredentials } from './credentials.js';
import { githubAppSecretNames, handleGitHubAppSetup } from './github-app-setup.js';
import { deliveryOwner, ownerApp, ownerApps } from './github-app-owners.js';
import { appSlugsKnown, handleGitHubAppInstall } from './github-app-install.js';
import { handleGitHubAppLink } from './github-app-link.js';
import { handleGitHubRepoSetup } from './github-repo-setup.js';
import { handleGitHubRegistrationApp } from './github-registration-app.js';
import { handleDiscordAppSetup } from './discord-app-setup.js';
import { handleAppSetup, readSecretCached } from './app-setup-providers.js';
import { handleAgentSettings, agentInForce } from './agent-settings.js';
import { configuredWebhookSecret } from './webhook-triggers.js';
import { handleReadyContainers } from './ready-containers.js';
import { handleReadyPool } from './ready-pool.js';
import { handleAgentMemory } from './agent-memory.js';
import { handleAgentBundle } from './agent-bundle.js';
import { decidePendingAction, listPendingActions } from './delegated-actions.js';
import { handleAgentBuilder } from './agent-builder.js';
import { handleSkillBuilder } from './skill-builder.js';
import { handleSetupAction } from './setup-action.js';
import { allowedSubagents, budgetHolder, cancelHelperRun, handleSubagents, ownHelperRun, spawnSubagent, type SubagentRecord } from './subagents.js';
import { handleAddons, type AddonRecord } from './addons.js';
import { handleUndeclaredActions } from './undeclared-actions.js';
import { actionGrantsForRun, approveNewSystems, declaredActions, hasActionGrants, handleActionGrants, pruneActionGrants } from './action-grants.js';
import { claimedEntriesDropped, handleAddonSetup, hookTeam, releaseClaims, workspaceForRun } from './addon-setup.js';
import type { PolicyChanges } from './policy-undo.js';
import { addonGrantProblem, addonsForRun, handleAddonAssertion } from './addon-grants.js';
import type { AddonHost } from '@beercanlabs/factory-property-manager';
import { wireBudgetAlerts } from './budget-alerts.js';
import { capacityOf, wireCapacityWarnings } from './capacity.js';
import { noteHelperRead, wireHelperWakes, type HelperWakeLog } from './helper-wakes.js';
import { NO_DEFAULT_MODEL, agentConfigForRun, applyAgentOwnershipGrant, deployConfigured, handleAgentCreation, handleConvertAgent, handleRuntimeRoutes, registrationRefusal, resolveAgentOwnershipOnSubmit, type RuntimeRollout, type SharedRuntimePin } from './agent-creation.js';
import { handleRoleAssignments, handleRoleRequest, applyApprovedChange, mayApproveChange } from './role-assignments.js';
import {
  applyApprovedPrivacyChange,
  handlePrivacyRoutes,
  isPrivacyChange,
  ledgerPrivacyRejection,
  sweepExpiredPrivacyChanges,
  type PrivacySettingsStore,
} from './privacy-settings.js';
import { accessForRequester, accessForRun, hasDeniedRoute } from './access-enforcement.js';
import { handleConfigImport } from './config-import.js';
import { accountableLeadOf, changeReason, configOf, explicitOwnerAuthField, explicitOwnerOf, handleConfig, ownersOf, recordConfig, removeConfig } from './config-store.js';
import { backfillMissingSkillPackages, effectiveAgentSkillActionHolds, handleSkills, resumeSkillChecks } from './skills.js';
import { applyTrainingForCaller, handleSkillTraining } from './skill-training.js';
import { buildSkillsFor, isDeploying, keepLastGood, runDeploy, triggerApply } from './apply.js';
import { handleAgentBuilds } from './agent-builds.js';
import { handleAgentIdentity } from './agent-identity.js';
import { handleRunProgress } from './progress-routes.js';
import { MAX_TURN_BODY, turnTooLong } from './turn-limits.js';
import { activeHandoffFor, clearHoldsForHolder, handleConversationHandoff, operatorHandback, routeToHolder } from './conversation-handoff.js';
import { consoleReaderAliases, consoleSendCause, consoleFeedCause, consoleDmStoreOf, handleConsoleDm, nextConsoleSeq, prepareOutgoingAgentText, type ConsoleDmStore } from './console-dm.js';
import { handleRunDm } from './dm-surfaces.js';
import { incidentsFromRuns, type FactoryMetrics, type Inspector } from '@beercanlabs/factory-inspector';
import { handleSchedules, requesterOfRun, requestersEqual } from './schedules.js';
import { handleMyTour, type TourSeenStore } from './first-sign-in.js';
import { handleSignInContext } from './sign-in-context.js';
import { handleIdentityLinks, handleMyIdentities, type IdentityLinkStore } from './identity-links.js';
import { handleChannels, type ChannelStore } from './channels.js';
import { handleGroupRoutes } from './group-routes.js';
import { handleTeamRoutes } from './team-routes.js';
import { chooseTeam, inProjectOf, recordTeamRefusal, teamChannelOf, teamFromRun } from './teams.js';
import { handleKeysRoutes } from './keys-routes.js';
import { handleSpeakAsRoutes } from './speak-as-routes.js';
import { applySpeakAs, clientHasSpeakAsGrant, parseSpeakAsFromRequest, type VoiceConversation } from './speak-as-converse.js';
import { handleSetupRoutes, type IdpConfigStore } from './idp-config.js';
import { handleGroupMappingRoutes } from './idp-group-mappings.js';
import { handleBootstrapRoute } from './first-admin.js';
import { handleSetupFlowRoutes, type SetupStore } from './setup-flow.js';
import { handleIdpAdminRoutes } from './idp-admin.js';
import { handleSubmissions } from './submissions.js';
import { handleInterview } from './interview-draft.js';
import { SESSION_COOKIE, cookieValue, handleLoginRoutes, sendLoginPage, sessionIdp, verifySession, type SessionStore } from './login.js';
import { handleAccountSessionRoutes } from './account-sessions.js';
import type { RevocationSet } from './revocation-set.js';
import { extractVerifiedEmailFromActor, handleGrantsRoutes, rolesForSubjectActor } from './grants-routes.js';
import { handleAgentTransfers, purgeUserOAuth } from './transfers.js';
import { clearSkillBindingsForModel, handleSkillModels, skillModelsForAgent } from './skill-models.js';
import {
  handleMcp,
  handleAgentMcp,
  handleMcpConfirmGet,
  handleMcpConfirmPost,
  handleMcpHandoffGet,
  handleMcpHandoffPost,
  parseToolsetTokens,
  redactMcpResponse,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  type ToolAnnotations,
  type McpChallengeRecord,
  type McpHandoffRecord,
} from './mcp.js';
export { handleMcp, handleAgentMcp, redactMcpResponse, SUPPORTED_MCP_PROTOCOL_VERSIONS } from './mcp.js';
import { handleChannelApprovals } from './channel-approvals.js';
import { handleBuzz } from './buzz-routes.js';
import { handleMcpOAuthRoutes, McpOAuthStore, getOAuthIssuer, wwwAuthenticateResourceMetadata } from './mcp-oauth.js';
import { handleAsDiscoveryRoutes } from './as-discovery.js';
import { handleLegacyCredentialRoutes } from './legacy-credentials.js';
import { verifyResourceRequest } from './resource-verifier.js';
import type { LegacyCredentialUse } from './legacy-credential-use.js';
export { McpOAuthStore, getOAuthIssuer } from './mcp-oauth.js';
import { CONDUCTOR_SKILL, CheckStateLog, DELIVERY_ID, DeliveryLog, GITHUB_EVENT, OPS_SKILL, UNNAMED_DELIVERY_KEEP_MS, checkCompletedKey, checkStateOf, checkStateStorageKey, conductorEventFor, conductorInput, fleetConfigAllowsRepo, opsEventFor, queuedCheckCompletedRun } from './github-webhooks.js';
import { handleSystems, type SystemsStore } from './systems.js';
import { handleConnectors } from './connectors.js';
import type { ScheduleStore } from '@beercanlabs/factory-timekeeper';
import { handleSpend, type Treasury } from './spend.js';
import { sanitizeOutputWithProvenance } from './provenance.js';
import { decisionDelivery, handleDecisionHolds, holdDecider, parseCapUsd } from './decision-holds.js';
import { placementOfAgent, topologyOf } from './topology.js';
import { dropOpsAgent, handleFleetState, isOpsAgent, resumeFleetWakes, setFleetOpsState, wireDeployLockRelease, type FleetStateStore } from './fleet-state.js';
import { accountForWake, bindRun, chargeAccount, settleRun, type SpendAccountStore } from './spend-accounts.js';
import { AI_PROVIDER_TEMPLATES, LEGACY_ARCHETYPES, canonicalArchetype, platformCredentialName } from '@beercanlabs/factory-contract';
import { catalogCapabilities, formatModelDisplayLabel, isServiceTier, modelCapabilities, resolveModelReference, SERVICE_TIERS, type CatalogEntry, type DiscoveredModel } from '@beercanlabs/factory-executive';
import { wakeKeyOf, wakeOnce } from './wake-key.js';
import { heldApprovalView, isAnotherPerson, listedRun, mayListRunError, openedRun, openRunContent, shownRun, type StoredRun } from './run-view.js';
import { ModelCatalogError, ModelStore, storedPrice, type EnrichedModelView, type StoredModel, type StagedModel } from './models.js';

/**
 * §6.12 A1: Platform secret used to verify inbound GitHub release webhooks at `POST /api/v1/hooks/github`.
 * Senders must sign raw payload bytes using HMAC-SHA256 and deliver the signature via `X-Hub-Signature-256`.
 */
export const FACTORY_GITHUB_WEBHOOK_SECRET = 'FACTORY_GITHUB_WEBHOOK_SECRET';

/** AM2: a console turn the agent may answer through `POST /runs/:id/reply`. */
export type ConsoleTurn = { agentId: string; actor: string; at: number; via?: string; conversationId?: string; replies?: number; /** GAP-520: the retry keys of replies already delivered. */ replyKeys?: string[]; /** E5-S2: set when a reply is recorded, so the cause check does not depend on the pruned reply list. */ answeredAt?: number; /** GAP-415: the agent the person sent the turn to, when a hand-off routed it to the holder. */ frontDoorAgentId?: string };
/** AM2: a reply to a console turn, readable only by the person who asked. */
export type ConsoleReply = { seq: number; agentId: string; actor: string; turnId: string; runId: string; content: string; footnote?: string; at: string; via?: string; conversationId?: string; frontDoorAgentId?: string };

/** AM2: how long a console turn can be answered, and how many replies the factory keeps for the console to collect. */
const CONSOLE_TURN_TTL_MS = 60 * 60 * 1000;
/**
 * Background work (Dale, 2026-12-09): an agent answers a turn at once ("on it") and posts the work's result to the same
 * turn when it is done, so a console turn takes a few answers, never an unbounded number.
 */
export const CONSOLE_REPLIES_PER_TURN = 4;
/** A run that says it is busy with background work keeps its idle timer fresh, up to this age (then the timer runs out as usual). */
export const BUSY_RUN_MAX_MS = 4 * 60 * 60 * 1000;
const CONSOLE_REPLIES_KEPT = 500;
/** AM2: the longest reply a run may send to the console (characters). */
const CONSOLE_REPLY_MAX = 32_000;
const CONSOLE_REPLIES_PER_PERSON = 50;
const CONSOLE_TURNS_KEPT = 5_000;

export type FactoryState = {

  agents: Map<string, AgentRecord>;
  /** E1.1 (#292): helper (subagent) definitions, kept apart from `agents` so chat agent lists never show them. */
  subagents?: Map<string, SubagentRecord>;
  /** §6.20 (TSK-514): add-on service records, by name, and the host that runs them (none: add-ons are not supported). */
  addons?: Map<string, AddonRecord>;
  /** §6.20: where add-on records are kept (`FACTORY_ADDONS_DIR`, default `<data>/addons`). Unset: in memory only. */
  addonsDir?: string;
  /** GAP-572: what was asked for each repo a person had the factory create. */
  githubReposDir?: string;
  addonHost?: AddonHost;
  /** Tests: the fetch the add-on health probe uses. */
  addonFetch?: typeof fetch;
  /** Dynamic model store (§6.9 M3, GAP-162). */
  modelStore?: ModelStore;
  /** M6 (GAP-460): which agents may use which restricted models, and the owners' warnings. */
  modelAccess?: ModelAccessStore;
  /** Models the factory offers (§6.9 M3, FACTORY_MODEL_CATALOG), by neutral name. */
  modelCatalog?: Record<string, CatalogEntry>;
  /** The model a policy that names none grants (M2): configuration seeded from FACTORY_DEFAULT_MODEL; no code default. */
  defaultModel?: string;
  registryDir?: string;
  /** GAP-258: GitHub webhook delivery ids already handled (one run per delivery), kept across restarts. */
  webhookDeliveries?: DeliveryLog;
  /** #1278: check-completed states already woken (one run per repo + commit + check state), kept across restarts. */
  checkStates?: CheckStateLog;
  /** #481: the helper runs owed a `helper-run-ended` wake of their parent agent (on disk), else in memory. */
  helperWakes?: HelperWakeLog;
  /** #481: told when a run first ends (property-manager `finishRun`), and when the kill switch resumes an agent. */
  onRunEnded?: (run: Run) => void;
  onAgentResumed?: (agentId: string) => void;
  /** GAP-578: whether a waiting run is no longer needed (helper-wakes), so that it ends without starting. */
  notNeeded?: (run: Run) => boolean;
  /** #490: an agent's budget was written (every budget route); helper-wakes retries the wakes refused for the budget. */
  onBudgetChanged?: (agentId: string) => void;
  ledger: LedgerStore;
  auth: AuthProvider;
  /** S5: factory API keys (`fk_`), verified before routing on /api/v1 and /mcp. */
  keys?: ApiKeyStore;
  /**
   * #606: writes the new `service:break-glass` plaintext before the old key is revoked. Production uses
   * `breakGlassSecretWriter` (the same `PutSecretValue` path as `--reseed-break-glass`). Tests inject a fake.
   * Never log the argument.
   */
  writeBreakGlassSecret?: (plaintext: string) => Promise<void>;
  /** S6: trusted identity providers for this deployment (a setup value, D16). */
  idpConfig?: IdpConfigStore;
  /** #940: first-run setup state (claim session, pending provider, lock). */
  setup?: SetupStore;
  /**
   * #605: startup result of `bootstrapAdmin`. Absent until startup records it; the status route reads that as `unset`.
   */
  bootstrapAdmin?: 'bootstrapped' | 'ignored' | 'unset';
  /** First-admin setup (#865): sha256 of the one-time bootstrap token and its expiry, from the deployment's environment. Never the token. */
  bootstrapToken?: { sha256: string; expiresAt: string };
  /**
   * #605: the private probe listener was configured at startup. Health reports this boolean and never the port.
   */
  privateHealthProbe?: boolean;
  /** LG1: false once another instance is the writer; every request is then refused with 503. */
  mayServe?: () => boolean;
  /** S12 / D-4: server-backed browser sessions. Durable when the process opened a document backend. */
  sessions?: SessionStore;
  /** Slice 3: revoked session ids, refresh-family ids, legacy anchor ids and access-token jtis. */
  revocations?: RevocationSet;
  /** Front-door Phase 0: one structured line per external request naming its verified sign-in method (no secrets). */
  authRequestLog?: (entry: AuthRequestLogEntry) => void;
  /** Slice 5: counts of fk_, factory-token, oidc-bearer, and cloudflare-access use, fed by those log lines. */
  legacyCredentialUse?: LegacyCredentialUse;
  /** S12: test seam for the IdP's token/userinfo/discovery calls; defaults to global fetch. */
  oauthFetch?: typeof fetch;
  /** E2a: replay a presigned STS GetCallerIdentity. Tests substitute a fake STS. Production calls STS. */
  workloadStsFetch?: import('./workload-identity.js').StsExchangeTransport;
  /**
   * §6.12 A2: the identity-aware proxy's signed assertion, verified against its issuer, audience and keys. Absent:
   * Access identity is disabled and only factory credentials (bearer tokens, OIDC, run tokens) authenticate.
   */
  access?: AccessAuth;
  version: string;
  providers: SecretProvider[];
  runtime: Runtime;
  /** Provider-specific deploy lifecycle (build → identity → compute). Absent = deploy endpoint returns 501. */
  deployProvider?: DeployProvider;
  /** E1.4 (#295): helper computes provisioned in this process, by compute id, with the image each was made for. */
  helperCompute?: Map<string, string>;
  /** RT1: the shared runtime version new agents are pinned to (FACTORY_RUNTIME_*). Absent: new agents cannot be created. */
  sharedRuntime?: SharedRuntimePin;
  /** RT10: the image of an agent with a workspace (FACTORY_WORKSPACE_IMAGE), built from the same commit as the shared runtime. */
  workspaceImage?: string;
  /** #336: the last runtime rollout (PUT /api/v1/runtime), stored beside the pin so that a restart goes on with it. */
  runtimeRollout?: RuntimeRollout;
  /** Set when this process stops or hands over: a rollout starts no more agents and leaves them to the next process. */
  stopping?: boolean;
  /** For tests: how long a runtime rollout waits for a deploy, or for the rollout it supersedes. */
  rolloutWaitMs?: number;
  /** CF6: refuse to register a new agent id from a repository; new agents are created from a configuration. Set in production. */
  newAgentsFromConfigurationOnly?: boolean;
  /** L2: ids an operator admits from source (house staff); the refusal above does not apply to them. From FACTORY_REPOSITORY_AGENT_IDS. */
  repositoryAgentIds?: ReadonlySet<string>;
  /** Pins a registration that names no commit to the repository's default-branch HEAD. Default: `git ls-remote`. */
  resolveCommit?: CommitResolver;
  runs: RunStore;
  runTokens: RunTokens;
  callbacks: CallbackPolicy;
  policies: PolicyStore;
  /** §6.14 SK3: every agent's versioned deployment configuration, held in memory and written through on change. */
  configs?: ConfigStore;
  /**
   * The agent's persistent notebook (mind) store. Used by the edge memory routes to append and summarize
   * conversations without waking a run. Absent: those routes return 503.
   */
  mind?: { store: import('@beercanlabs/factory-hydrate').MindStore };
  /** In-process mutexes per mind prefix for memory writes. */
  mindLocks?: Map<string, Promise<void>>;
  /** RT7: the containers that wait for work. */
  ready?: import('@beercanlabs/factory-property-manager').ReadyContainers;
  /** SK4: the ready pool's setting. */
  readyPool?: import('./ready-pool.js').ReadyPoolSettings;
  /** RT9: tests only; production makes access limited to one memory folder with `scopedMemoryAccess`. */
  memoryAccess?: typeof scopedMemoryAccess;
  /**
   * §6.14 SK1: runs the factory's checks on a registered skill version's code. Unset: chosen from the environment
   * (the Registrar's `skillCheckerFromEnv`); null: none.
   */
  skillChecker?: SkillChecker | null;
  /**
   * §6.14 SK1, TSK-055: where registration reads a skill's `skill.yaml` when the caller sends none, and resolves a
   * branch or tag to its commit. Unset: git with the factory's read-only source token (`gitSkillSource`).
   * @deprecated Repository skill registration is deprecated in favor of self-contained packages (H1, A5, TSK-279).
   */
  skillSource?: SkillSource;
  /** §6.14 SK1, A4, A21: content-addressed immutable storage for skill packages. */
  skillPackages?: SkillPackageStore;
  spend: SpendTracker;
  /** The Treasurer's cloud and compute sources, and factory budget store (§6.15). */
  treasury?: Treasury;
  approvals: ApprovalStore;
  keymaster?: Keymaster;
  /** Keymaster connections (§6.11): OAuth grants and app credentials. Created on first use. */
  connections?: ConnectionKeymaster;
  /** Model subscription connections (§6.9 M5(4)): the factory's vendor grants, held by the Keymaster. Created on first use. */
  subscriptions?: SubscriptionKeymaster;
  /** The fetch the subscription Keymaster uses for vendor sign-in and token calls. Default global fetch; tests point it at fakes. */
  subscriptionFetch?: typeof fetch;
  /** Injectable clock for subscription Keymaster, windows, and daily caps (ms since epoch). */
  subscriptionNow?: () => number;
  /** Test seam for control-plane -> gatekeeper-egress subscription model discovery calls. */
  discoverFetch?: typeof fetch;
  /** Interval in ms for background subscription model discovery (`0` disables). */
  subscriptionDiscoveryIntervalMs?: number;
  /** Property-manager hook resolving the active canonical `user:<id>` owner of a `personal` agent (`undefined` for `team` or `pending-revoked`). */
  activePersonalOwnerOf?: (agentId: string) => string | undefined;
  /** M6: whether an agent may use a restricted model (read by run creation). */
  hasModelAccess?: (agentId: string, model: string) => boolean;
  /** The factory's public origin for browser flows (OAuth consent callbacks). From the landing zone; never hard-coded. */
  publicBaseUrl?: string;
  /** S12: origin for sign-in callbacks when people browse a different host than publicBaseUrl (the console). */
  loginBaseUrl?: string;
  /** Extra origins a sign-in may start and finish on (`https://factory.<domain>`, `https://auth.<domain>`), so the OAuth state cookie, the IdP callback and the session share the host people browse. Each must be registered at the IdP. */
  loginAllowedOrigins?: string[];
  /** The console's origin (FACTORY_CONSOLE_BASE_URL, from the landing zone; never hard-coded). A sign-in that finishes on this origin lands in the console at `/`; elsewhere it lands on the legacy `/ui`. */
  consoleBaseUrl?: string;
  /** Origins that never get CORS, even when listed in loginAllowedOrigins (FACTORY_CORS_DENIED_ORIGINS; a legacy console host). Empty by default: no name is built in. */
  corsDeniedOrigins?: string[];
  /** Front-door Phase 1: primary AS issuer (`https://auth.<domain>`). */
  asIssuer?: string;
  /** Front-door Phase 1: alias issuers (e.g. a legacy host kept as an alias) until Phase 3. */
  asIssuerAliases?: string[];
  /** Front-door Phase 1: ES256 signing keys advertised at /jwks. */
  asKeys?: import('@beercanlabs/factory-auth').AsKeySet;
  /** Signs OAuth consent state. Defaults to the callback signing key. */
  connectionStateKey?: string;
  /** GitHub API and web origins for app setup (E5.1). Default to github.com; tests point them at fakes. */
  githubApiBase?: string;
  githubWebBase?: string;
  /** #501: how long the gatekeeper-egress's GitHub App token route waits for a mint. Default 8 s; tests shorten it. */
  githubAppTokenDeadlineMs?: number;
  /** #505, GAP-269: how long a single-flight secret read or GitHub App mint may hold its slot before release. Default 75 s (>56 s worst legitimate mint); tests shorten it. */
  singleFlightReleaseMs?: number;
  /** Discord API origin for bot setup (E5.2). Defaults to discord.com; tests point it at a fake. */
  discordApiBase?: string;
  /** CH-API: Slack API origin for a channel test. Defaults to slack.com; tests point it at a fake. */
  slackApiBase?: string;
  /** CH-API: the channels an admin has set up. Empty until one is added. */
  channels?: ChannelStore;
  /** CH-API: how long a channel connectivity test waits for the chat host (tests shorten it). */
  channelTestTimeoutMs?: number;
  /** #783: surfaces that can DM a person, by capability. */
  dmSurfaces?: import('./dm-surfaces.js').DmSurfaceRegistry;
  /** #778 plugs the person's preferred DM surface in here; unset means the first reachable surface. */
  preferredDmOf?: (actor: string) => string | undefined;
  schedules?: ScheduleStore;
  /** GAP-088: which person a Discord user is, set by an admin. Absent: nobody is linked. */
  identityLinks?: IdentityLinkStore;
  /** X1204: who has seen the first-sign-in tour. Created on first use when absent. */
  tourSeen?: TourSeenStore;
  /** GAP-260: the fleet's go/stop state; in memory (reads paused until set) when absent. */
  fleetState?: FleetStateStore;
  /** GAP-261: spend charged to a plan, and who is told; in memory when absent. */
  spendAccounts?: SpendAccountStore;
  /** GAP-261: a plan's owner hears its spend each time it crosses a multiple of this (USD; default 5). */
  spendUpdateStepUsd?: number;
  /** S8: set once the shadow comparison showed zero mismatches and link roles were stripped (grants-only). */
  authCutover?: boolean;
  /** User groups and group membership store (H6, A10, A17, GAP-203). */
  groups?: GroupStore;
  /** RT9: the teams jobs can belong to. */
  teams?: TeamStore;
  /** Canonical multi-email principal directory (`plans/factory-auth.md` S1, S2b). */
  principals?: PrincipalStore;
  /** Versioned factory grant store (`plans/factory-auth.md` S2, S2b). */
  grants?: GrantStore;
  /** Systems as factory data (§6.3.1 E10): approved external system definitions. */
  systems?: SystemsStore;
  /** URL agents use to reach the control plane (result reporting, input fetch). */
  publicUrl?: string;
  /** URL agents use to reach the gatekeeper-egress; handed to every run as FACTORY_GATEKEEPER_EGRESS_URL. */
  gatekeeperEgressUrl?: string;
  /** Bearer the control plane presents to the gatekeeper-egress for vendor discovery. Never a provider key. */
  gatekeeperEgressToken?: string;
  /** Max wall-clock per run before it is stopped as TIMED_OUT. 0 disables. */
  idleMs: number;
  idleTimers: Map<string, ReturnType<typeof setTimeout>>;
  gatekeeperIngressUrl?: string;
  /** Presented to gatekeeper-ingress's presence API. */
  gatekeeperIngressToken?: string;
  /** A run that has sent heartbeats is halted as BLOCKED_UNHEALTHY after this much silence. 0 disables. */
  heartbeatTimeoutMs?: number;
  /** When this process began judging heartbeats (GAP-176). */
  healthSince?: number;
  /** Halt a run whose reported RSS exceeds this. 0 disables. */
  maxRssMb?: number;
  /** Consecutive failed runs within 10 minutes that pause the agent. 0 disables. */
  crashLoopThreshold?: number;
  /** RT9: how many tasks the cloud account may run at once, when the admin has set it. Only for a warning. */
  cloudTaskLimit?: number;
  metrics?: FactoryMetrics;
  /** The Inspector: events, run progress and the enterprise bus (§6.15). */
  inspector: Inspector;
  secretValues: Set<string>;
  /** Runs that received a turn from a non-manager and are tainted against model management (§6.9 M2, GAP-210). */
  nonManagerSharedRuns?: Set<string>;
  /** Short-lived cache of bound secret values, so pre-flight and redaction do not hit the vault on every wake. */
  secretCache?: Map<string, { value: string; at: number }>;
  /** How release checks reach GitHub (tests); the global fetch when unset. */
  releaseFetch?: typeof fetch;
  /** Provider keys only the gatekeeper-egress holds (injected at egress, S1). Pre-flight treats them as satisfied and never reads them. */
  gatekeeperEgressHeldSecrets?: Set<string>;
  /** E4-S3: reserved prefix of runtime-added system secrets; a secret under it is held. */
  runtimeSecretPrefix?: string;
  /** E4-S4: ids of the systems in the catalog; an agent's `<SYSTEM>_BASE_URL` is emitted for those only. */
  systemCatalogIds?: () => ReadonlySet<string>;
  /** Write-once copy of the ledger; `verify` checks the local chain against it. */
  ledgerSink?: CheckpointSink;
  /** In-memory mailboxes for running tasks to receive follow-up messages while warm. */
  mailboxes?: Map<string, MailboxQueue>;
  /** AM7: where accepted messages are kept until a run confirms them. */
  mailboxStore?: MailboxStore;
  /** Runs whose memory conflict is in the ledger already. */
  memoryConflicts?: Set<string>;
  /** AM2: console turns awaiting a reply, by turn id: which agent was asked and who asked. */
  consoleTurns?: Map<string, ConsoleTurn>;
  /** AM2 (#769): conversations that were ever a group (key agent|channel|channelId), so a direct DM that gained a third person stays a group. */
  groupedConversations?: Set<string>;
  /** AM2: replies to console turns, kept briefly for the person who asked (never for anyone else). */
  consoleReplies?: ConsoleReply[];
  /** AM2 (#781): durable unprompted DMs sent to a user's console conversation. */
  consoleDms?: ConsoleDmStore;
  /** #784 (AM2, E9): durable per-agent privacy-settings record (`unprotectedSources` and `privilegedSharing`), outside notebooks. */
  privacySettings?: PrivacySettingsStore;
  /** Standing grants that let a client open conversations as an enrolled person. */
  speakAs?: SpeakAsGrantStore;
  /** Live connected-call (and errand) conversations opened under a speak-as grant, by conversation id. */
  voiceConversations?: Map<string, VoiceConversation>;
  /** Human decision challenges minted over MCP (E9, 10-minute TTL). */
  mcpChallenges?: Map<string, McpChallengeRecord>;
  /** Session-bound secret handoffs minted over MCP (CL6, 10-minute TTL). */
  mcpHandoffs?: Map<string, McpHandoffRecord>;
  /** OAuth 2.1 Authorization Server durable store (TSK-339). */
  mcpOAuthStore?: McpOAuthStore;
  /** Activation smoke budget caps and tracking (§6.12, TSK-281). */
  smokeBudgetUsd?: { perRun?: number; perActivation?: number };
  smokeRunSpend?: Map<string, number>;
  smokeActivationSpend?: Map<string, number>;
  smokeHandler?: (opts: {
    run: Run;
    agent: AgentRecord;
    smokeType: 'hello-world' | 'skill';
    skillId?: string;
    skillVersion?: string;
    smokeSpec?: { action: string; input: Record<string, unknown>; dryRun?: boolean };
    routes?: string[];
  }) => Promise<{ ok: boolean; error?: string; result?: unknown; egressRoutes?: string[]; omitEgress?: boolean; costUsd?: number }>;
};



const INGEST_TYPES = new Set(['llm', 'mcp', 'action', 'crash', 'budget.alert']);
const MAX_BODY = 256 * 1024;

type Outcome<T> = { status: number; body: T | { error: string; [k: string]: unknown } };

export function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** GAP-320: limit defaults to 200 and caps at 1000. */
/**
 * BF-12: an agent policy's revision, the sha256 of its canonical JSON (`p1:` + hex). Content-addressed, so it needs no
 * stored counter, survives a restart and is the same on every replica that holds the same policy.
 */
export function policyRevision(policy: unknown): string {
  return `p1:${payloadHash(policy ?? null)}`;
}

export function runLogLimit(raw: string | null): number {
  if (raw === null || raw.trim() === '') return 200;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return 200;
  return Math.min(n, 1000);
}

/** CL6: replace a bound secret or run token (length >= 8) with [REDACTED]. */
export function redactRunLog(message: string, secrets: Iterable<string>): string {
  const list = [...secrets].filter((s) => typeof s === 'string' && s.length >= 8).sort((a, b) => b.length - a.length);
  let out = message;
  for (const secret of list) {
    if (!out.includes(secret)) continue;
    out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

/** Agent-visible speak-as caller: the enrolled person, with no onBehalfOf or key roles. */
export function leanDeliveredCaller(caller: AuthenticatedCaller | undefined): { actor: string; verified: true; channel: string; via: string; assurance: string; mode: 'call' | 'errand'; name?: string; relationship?: 'owner' | 'family' | 'child'; isOwner?: boolean; agentRoles?: string[] } | undefined {
  if (!caller?.verified || !caller.via || !caller.channel || !caller.assurance || (caller.mode !== 'call' && caller.mode !== 'errand')) return undefined;
  const name = typeof caller.name === 'string' ? caller.name.trim() : '';
  const relationship = caller.relationship === 'owner' || caller.relationship === 'family' || caller.relationship === 'child' ? caller.relationship : undefined;
  const isOwner = caller.isOwner === true || (caller.isOwner === undefined && relationship === 'owner');
  const agentRoles = Array.isArray(caller.agentRoles)
    ? caller.agentRoles.filter((r): r is string => typeof r === 'string' && r.trim() !== '')
    : relationship === 'owner'
      ? ['Owner']
      : relationship === 'family'
        ? ['Family']
        : [];
  return {
    actor: caller.actor,
    verified: true,
    channel: caller.channel,
    via: caller.via,
    assurance: caller.assurance,
    mode: caller.mode,
    ...(name ? { name: name.slice(0, 60) } : {}),
    ...(relationship ? { relationship } : {}),
    ...(isOwner ? { isOwner: true } : {}),
    ...(agentRoles.length ? { agentRoles } : {}),
  };
}

/**
 * The caller the shared runtime uses for a skill-role check. Taken from the authenticated run caller, never from
 * a sender-supplied `input.caller`. Speak-as callers keep the lean shape and also carry factory roles. A console or
 * API caller has no speak-as transport, but the runtime still needs `actor`, `isOwner`, `agentRoles`, and `roles`.
 */
export function runtimeCallerOf(caller: AuthenticatedCaller | undefined): Record<string, unknown> | undefined {
  if (!caller?.actor || caller.actor === 'system') return undefined;
  const roles = Array.isArray(caller.roles) ? caller.roles.filter((r) => typeof r === 'string' && r.trim() !== '') : [];
  const lean = leanDeliveredCaller(caller);
  if (lean) return { ...lean, ...(roles.length ? { roles } : {}) };
  return {
    actor: caller.actor,
    ...(roles.length ? { roles } : {}),
    ...(caller.isOwner === true ? { isOwner: true } : {}),
    ...(caller.agentRoles?.length ? { agentRoles: [...caller.agentRoles] } : {}),
  };
}

/** Speak-as relationship is not a team-agent role. The explicit owner is Owner; another member is TeamMember. */
function overlayTeamSpeakAs<T extends { actor: string; isOwner?: boolean; agentRoles?: string[]; relationship?: 'owner' | 'family' | 'child' }>(
  state: FactoryState,
  agentId: string,
  delivered: T,
): T {
  const agent = state.agents.get(agentId);
  if (!agent || effectiveAgentKind(agent) !== 'team') return delivered;
  if (delivered.relationship === 'child') {
    const child = { ...delivered, isOwner: false };
    delete child.agentRoles;
    return child;
  }
  const owner = explicitOwnerOf(state, agentId);
  let sameOwner = false;
  try {
    sameOwner = Boolean(owner && normalizeActorToPrincipal(delivered.actor, state.principals) === owner);
  } catch {
    sameOwner = Boolean(owner && delivered.actor.toLowerCase() === owner.toLowerCase());
  }
  if (sameOwner) return { ...delivered, isOwner: true, agentRoles: ['Owner'] };
  const grantRes = effectiveGrantsForActor(state, delivered.actor);
  const member = Boolean(
    grantRes.ok &&
      grantRes.grants?.some(
        (eg) =>
          !eg.readOnly &&
          eg.grant.scope.kind === 'agent' &&
          eg.grant.scope.id.toLowerCase() === agentId.toLowerCase() &&
          (eg.grant.role === 'member' || eg.grant.role === 'accountable-lead'),
      ),
  );
  if (member) return { ...delivered, isOwner: false, agentRoles: ['TeamMember'] };
  // No explicit owner is configured, and this speaker is not a member. A speak-as owner enrollment still stands.
  // Family does not: it is not a team-agent role.
  if (delivered.relationship === 'owner' || delivered.isOwner === true) {
    return { ...delivered, isOwner: true, agentRoles: ['Owner'] };
  }
  const roles = (delivered.agentRoles ?? []).filter((r) => r.toLowerCase() !== 'family' && r.toLowerCase() !== 'owner');
  const outsider = { ...delivered, isOwner: false };
  if (roles.length) outsider.agentRoles = roles;
  else delete outsider.agentRoles;
  return outsider;
}

function factoryRolesForSpeaker(state: FactoryState, actor: string): Role[] {
  const grantRes = effectiveGrantsForActor(state, actor);
  if (!grantRes.ok || !grantRes.grants) return [];
  const roles: Role[] = [];
  for (const eg of grantRes.grants) {
    if (eg.readOnly || eg.grant.scope.kind !== 'fleet') continue;
    const role = eg.grant.role;
    if (role === 'admin' || role === 'operator' || role === 'viewer' || role === 'approver' || role === 'ingest') roles.push(role);
  }
  return roles;
}

function readBodyBytes(req: http.IncomingMessage, limit = MAX_BODY): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    req.on('data', (c: Buffer) => {
      chunks.push(c);
      received += c.length;
      if (received > limit) {
        reject(Object.assign(new Error(`payload too large (the limit is ${limit} bytes)`), { status: 413 }));
        req.destroy();
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function readBody(req: http.IncomingMessage, limit = MAX_BODY): Promise<string> {
  return readBodyBytes(req, limit).then((b) => b.toString('utf8'));
}

export async function readJson(req: http.IncomingMessage, limit = MAX_BODY): Promise<Record<string, unknown>> {
  const raw = await readBody(req, limit);
  if (!raw.trim()) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('body must be a JSON object');
  return parsed as Record<string, unknown>;
}

const DEFAULT_DRAIN_CAP = 256 * 1024;

function capDrain(req: http.IncomingMessage, maxBytes = DEFAULT_DRAIN_CAP): void {
  let drained = 0;
  req.on('data', (chunk: Buffer) => {
    drained += chunk.length;
    if (drained > maxBytes) {
      req.destroy();
    }
  });
  req.resume();
}

/**
 * Reads a raw binary body from a request, capped at limit bytes (default 5 MiB for packages, A1, A5).
 */
export function readBufferBody(req: http.IncomingMessage, limit = 5 * 1024 * 1024): Promise<Buffer> {
  const clHeader = req.headers['content-length'];
  if (clHeader !== undefined) {
    const declaredLength = parseInt(clHeader, 10);
    if (!Number.isNaN(declaredLength) && declaredLength > limit) {
      // Drain up to the declared length (capped at 10 MiB) so client can read the 413 response cleanly
      capDrain(req, Math.min(declaredLength, 10 * 1024 * 1024));
      return Promise.reject(Object.assign(new Error('payload too large (package capped at 5 MiB) (A1, A5)'), { status: 413 }));
    }
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalLength = 0;
    let rejected = false;
    req.on('data', (chunk: Buffer) => {
      if (rejected) return;
      totalLength += chunk.length;
      if (totalLength > limit) {
        rejected = true;
        capDrain(req, DEFAULT_DRAIN_CAP);
        reject(Object.assign(new Error('payload too large (package capped at 5 MiB) (A1, A5)'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!rejected) resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (!rejected) reject(err);
    });
  });
}

const wiredGrantStores = new WeakMap<GrantStore, FactoryState>();

export function findAgentRecord(state: FactoryState, agentId: string): AgentRecord | undefined {
  const exact = state.agents.get(agentId);
  if (exact) return exact;
  const lower = agentId.toLowerCase();
  for (const [k, v] of state.agents.entries()) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

export function wireGrantStoreKindLookup(state: FactoryState): void {
  if (!state.grants || wiredGrantStores.get(state.grants) === state) return;
  state.grants.setAgentKindLookup((agentId) => {
    const a = findAgentRecord(state, agentId);
    return a ? effectiveAgentKind(a) : undefined;
  });
  wiredGrantStores.set(state.grants, state);
}

export function agentKindOf(state: FactoryState, agentId: string): AgentKind | undefined {
  const a = findAgentRecord(state, agentId);
  return a ? effectiveAgentKind(a) : undefined;
}

export const actAsStorage = new AsyncLocalStorage<{ actor: string; onBehalfOf: string }>();
export const requestActAs = new WeakMap<http.IncomingMessage, { actor: string; onBehalfOf: string }>();
export const requestBasePrincipal = new WeakMap<http.IncomingMessage, Principal>();
export const mcpContextStorage = new AsyncLocalStorage<{ via: string }>();
const tappedLedgers = new WeakSet<LedgerStore>();

export function tapActAsLedger(state: FactoryState): void {
  if (!state.ledger || tappedLedgers.has(state.ledger)) return;
  const origAppend = state.ledger.append.bind(state.ledger);
  state.ledger.append = ((event: Parameters<LedgerStore['append']>[0]) => {
    const actAsCtx = actAsStorage.getStore();
    const mcpCtx = mcpContextStorage.getStore();
    let ev = event;
    // RT9: a run's rows name its team, from the run's own record; what a sender wrote there is not used.
    if (typeof ev.runId === 'string') ev = { ...ev, teamId: state.runs.get(ev.runId)?.teamId };
    if (actAsCtx && ev.onBehalfOf === undefined) {
      ev = { ...ev, onBehalfOf: actAsCtx.onBehalfOf };
    }
    if (mcpCtx?.via && ev.via === undefined) {
      ev = { ...ev, via: mcpCtx.via };
    }
    return origAppend(ev);
  }) as LedgerStore['append'];
  tappedLedgers.add(state.ledger);
}

export function effectiveGrantsForActor(
  state: FactoryState,
  actor: string,
): { ok: true; grants?: EffectiveGrant[]; canonicalSubject?: string } | { ok: false; status: 503; error: string } {
  if (!state.grants) {
    return { ok: true, grants: undefined };
  }
  wireGrantStoreKindLookup(state);
  if (!state.grants.healthy) {
    return { ok: false, status: 503, error: 'grant_store_unavailable' };
  }
  if (state.principals && !state.principals.healthy) {
    return { ok: false, status: 503, error: 'principal_store_unavailable' };
  }
  let canonicalSubject: string;
  try {
    canonicalSubject = normalizeActorToPrincipal(actor, state.principals);
  } catch {
    return { ok: true, grants: [] };
  }
  if (
    !canonicalSubject.startsWith('user:') &&
    !canonicalSubject.startsWith('service:') &&
    !canonicalSubject.startsWith('agent:')
  ) {
    return { ok: true, grants: [] };
  }
  const groupSet = new Set<string>();
  if (state.groups) {
    for (const g of state.groups.listUserGroups(actor)) groupSet.add(g.id);
    if (canonicalSubject !== actor) {
      for (const g of state.groups.listUserGroups(canonicalSubject)) groupSet.add(g.id);
    }
  }
  const extracted = extractVerifiedEmailFromActor(actor);
  try {
    const grants = state.grants.effectiveGrantsFor({
      subject: canonicalSubject,
      ...(extracted ? { emails: [extracted.email] } : {}),
      groupIds: groupSet.size > 0 ? [...groupSet] : undefined,
    });
    return { ok: true, grants, canonicalSubject };
  } catch (err) {
    if (err instanceof GrantStoreUnavailableError || err instanceof PrincipalStoreUnavailableError) {
      return { ok: false, status: 503, error: err.code };
    }
    return { ok: true, grants: [] };
  }
}

/**
 * #527 / A2: an `oidc:<email>` actor is a verified email only when the IdP attested `email_verified`.
 * Until then, authorization must not join that actor to a principal-store user or that user's grants.
 */
export function unverifiedOidcEmailPrincipal(principal: { actor: string; emailVerified?: boolean }): boolean {
  const extracted = extractVerifiedEmailFromActor(principal.actor);
  return extracted?.idp === 'oidc' && principal.emailVerified !== true;
}

/**
 * Grants an authorization decision may use. An unverified `oidc:<email>` principal receives none,
 * including when `normalizeActorToPrincipal` would otherwise map the email onto a store user.
 */
export function authorizationGrantsFor(
  state: FactoryState,
  principal: { actor: string; emailVerified?: boolean },
): { ok: true; grants?: EffectiveGrant[]; canonicalSubject?: string } | { ok: false; status: 503; error: string } {
  if (unverifiedOidcEmailPrincipal(principal)) {
    return { ok: true, grants: state.grants ? [] : undefined };
  }
  return effectiveGrantsForActor(state, principal.actor);
}

export function resolvePrincipalCaller(
  state: FactoryState,
  principal: Principal,
  agentId: string,
  privilege: Privilege,
): { ok: true; caller: AuthenticatedCaller } | { ok: false; status: 503; error: string } {
  const subjectActor = principal.onBehalfOf ?? principal.actor;
  const callerGrantRes =
    !principal.onBehalfOf && unverifiedOidcEmailPrincipal(principal)
      ? { ok: true as const, grants: state.grants ? ([] as EffectiveGrant[]) : undefined }
      : effectiveGrantsForActor(state, subjectActor);
  if (!callerGrantRes.ok) {
    return { ok: false, status: 503, error: callerGrantRes.error };
  }
  const targetPrincipal: Principal = principal.onBehalfOf
    ? {
        actor: subjectActor,
        roles: rolesForSubjectActor(state, subjectActor, callerGrantRes.grants),
      }
    : principal;
  const targetAgent = findAgentRecord(state, agentId);
  const ownerField = explicitOwnerAuthField(state, agentId, subjectActor);
  const caller = directCaller(targetPrincipal, ownersOf(state, agentId), privilege, {
    agentId,
    agentKind: targetAgent ? effectiveAgentKind(targetAgent) : agentKindOf(state, agentId),
    ...(callerGrantRes.grants !== undefined ? { grants: callerGrantRes.grants } : {}),
    ...ownerField,
    ...(state.principals ? { principals: state.principals } : {}),
  });
  return { ok: true, caller };
}

/** RT9: who a caller speaks for when a team is chosen. An address nobody verified stands in for no one (#527). */
export function teamActor(principal: Principal, caller?: Pick<AuthenticatedCaller, 'actor'>): string | undefined {
  const actor = caller?.actor ?? principal.onBehalfOf ?? principal.actor;
  return actor === principal.actor && unverifiedOidcEmailPrincipal(principal) ? undefined : actor;
}

export function attachCallerToRunResult(
  state: FactoryState,
  out: { status: number; body: unknown },
  caller: AuthenticatedCaller,
): void {
  if (out.status < 300 && out.body && typeof out.body === 'object') {
    const runId = (out.body as { runId?: unknown }).runId;
    if (typeof runId === 'string' && state.runs.get(runId)) {
      state.runs.update(runId, { caller });
    }
    (out.body as Record<string, unknown>).caller = caller;
  }
}

export function checkOwnsAnyAgent(state: FactoryState, actor: string): boolean {
  if (state.grants) {
    if (!state.grants.healthy) return false;
    const grantRes = effectiveGrantsForActor(state, actor);
    if (!grantRes.ok || !grantRes.grants) return false;
    return grantRes.grants.some(
      (eg) =>
        !eg.readOnly &&
        eg.grant.scope.kind === 'agent' &&
        (eg.grant.role === 'content-owner' || eg.grant.role === 'accountable-lead'),
    );
  }
  const target = actor.toLowerCase();
  for (const agent of state.agents.values()) {
    if (agent.kind === 'team') continue;
    const directOwners = (agent as unknown as { owners?: string[] }).owners;
    if (directOwners && directOwners.some((o) => o.toLowerCase() === target)) {
      return true;
    }
  }
  if (!state.configs) return false;
  const ids = new Set([...state.agents.keys(), ...(state.configs.agentIds ? state.configs.agentIds() : [])]);
  for (const agentId of ids) {
    const owners = ownersOf(state, agentId);
    if (owners.some((o) => o.toLowerCase() === target)) {
      return true;
    }
  }
  return false;
}

/**
 * TSK-332 (M5(4)): Whether `actor` resolves to a canonical `user:<id>` principal who actively owns at least one
 * `kind: 'personal'` agent — either via an active (`!readOnly`, excluding D15 `pending-revoked`) `content-owner` grant
 * or via legacy `personal` `agent-owner` ownership on an agent not yet governed by `GrantStore`.
 * Never returns true for `kind: 'team'` `accountable-lead` or `member`.
 */
export function checkOwnsPersonalAgent(state: FactoryState, actor: string): boolean {
  let canonicalActor = actor;
  try {
    canonicalActor = normalizeActorToPrincipal(actor, state.principals);
  } catch {
    canonicalActor = actor;
  }
  if (!isValidUserPrincipalId(canonicalActor)) return false;

  if (state.grants) {
    if (!state.grants.healthy) return false;
    const grantRes = effectiveGrantsForActor(state, canonicalActor);
    if (!grantRes.ok) return false;
    for (const eg of grantRes.grants ?? []) {
      if (
        !eg.readOnly &&
        eg.source === 'direct' &&
        eg.grant.scope.kind === 'agent' &&
        eg.grant.role === 'content-owner' &&
        agentKindOf(state, eg.grant.scope.id) !== 'team'
      ) {
        return true;
      }
    }
  }

  const matchesActor = (rawOwner: string): boolean => {
    try {
      return normalizeActorToPrincipal(rawOwner, state.principals) === canonicalActor;
    } catch {
      return rawOwner.toLowerCase() === canonicalActor.toLowerCase();
    }
  };
  const agentHasManagedGrants = (agentId: string): boolean => {
    if (!state.grants) return false;
    try {
      return state.grants.list({ scopeKind: 'agent', scopeId: agentId, includeExpired: true }).length > 0;
    } catch {
      return true;
    }
  };

  for (const [agentId, agent] of state.agents.entries()) {
    if (effectiveAgentKind(agent) === 'team') continue;
    if (agentHasManagedGrants(agentId)) continue;
    const directOwners = (agent as unknown as { owners?: string[] }).owners;
    if (directOwners && directOwners.some(matchesActor)) {
      return true;
    }
  }
  if (!state.configs) return false;
  const ids = new Set([...state.agents.keys(), ...(state.configs.agentIds ? state.configs.agentIds() : [])]);
  for (const agentId of ids) {
    if (agentKindOf(state, agentId) === 'team') continue;
    if (agentHasManagedGrants(agentId)) continue;
    const owners = ownersOf(state, agentId);
    if (owners.some(matchesActor)) {
      return true;
    }
  }
  return false;
}

/**
 * M5(1) / D15 / D24: Returns the active canonical `user:<id>` owner of a `personal` agent, or `undefined` when the
 * agent is `kind: 'team'`, has no active owner, or is in D15 `pending-revoked` / `revoked` state.
 */
export function activePersonalOwnerOf(state: FactoryState, agentId: string): string | undefined {
  const agent = findAgentRecord(state, agentId);
  const kind = agent ? effectiveAgentKind(agent) : agentKindOf(state, agentId);
  if (kind === 'team') return undefined;

  if (state.grants) {
    wireGrantStoreKindLookup(state);
    if (!state.grants.healthy) return undefined;
    const scopeId = (agent?.id ?? agentId).toLowerCase();
    try {
      const managed = state.grants.list({ scopeKind: 'agent', scopeId, includeExpired: true });
      if (managed.length > 0) {
        const activeOwner = state.grants.activeContentOwnerOf({ kind: 'agent', id: agent?.id ?? agentId });
        return activeOwner && isValidUserPrincipalId(activeOwner) ? activeOwner : undefined;
      }
    } catch {
      return undefined;
    }
  }

  const rawOwners = state.configs?.current(agent?.id ?? agentId)?.owners ?? (agent as unknown as { owners?: string[] } | undefined)?.owners ?? [];
  for (const raw of rawOwners) {
    try {
      const canon = normalizeActorToPrincipal(raw, state.principals);
      if (isValidUserPrincipalId(canon)) return canon;
    } catch {
      // ignore un-normalizable legacy strings
    }
  }
  return undefined;
}

/**
 * M5(8): All agent ids actively owned by `canonicalUser` (`personal` `content-owner` or `team` `accountable-lead`)
 * for scoped subscription token spend reporting.
 */
export function ownedAgentIdsForPrincipal(state: FactoryState, canonicalUser: string): string[] {
  if (!isValidUserPrincipalId(canonicalUser)) return [];
  const out = new Set<string>();
  const allIds = new Set<string>([
    ...state.agents.keys(),
    ...(state.configs?.agentIds ? state.configs.agentIds() : []),
  ]);
  for (const id of allIds) {
    if (activePersonalOwnerOf(state, id) === canonicalUser) {
      out.add(id);
      continue;
    }
    const a = findAgentRecord(state, id);
    if (a && effectiveAgentKind(a) === 'team') {
      const lead = accountableLeadOf(state, id, a);
      if (lead) {
        try {
          if (normalizeActorToPrincipal(lead, state.principals) === canonicalUser) out.add(id);
        } catch {
          if (lead.toLowerCase() === canonicalUser.toLowerCase()) out.add(id);
        }
      }
    }
  }
  return [...out].sort();
}

export function syncModelCatalogFromStore(state: FactoryState): void {
  if (state.modelStore) {
    bindModelStoreConnectionResolver(state);
    state.modelCatalog = state.modelStore.toEgressCatalog();
  }
}

export function wireSubscriptionRuntime(state: FactoryState): void {
  state.activePersonalOwnerOf ??= (id: string) => activePersonalOwnerOf(state, id);
  state.hasModelAccess ??= (agentId: string, model: string) => modelAccessOf(state).has(agentId, model);
  bindModelStoreConnectionResolver(state);
}

/** A price as a caller sends it: a cache rate that is absent keeps the stored one, and `null` removes it (GAP-520). */
export type ModelPriceInput = { inputPerMTok: number; outputPerMTok: number; cacheReadPerMTok?: number | null; cacheWritePerMTok?: number | null };

/**
 * Parse token pricing accepting both `{ inputPerMTok, outputPerMTok }` and `{ inputPer1M, outputPer1M }` with finite `>= 0`
 * values (supporting explicit `$0` factory entries per M5(1), (8)).
 */
export function parseModelPriceInput(
  raw: unknown,
): { ok: true; price: ModelPriceInput } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'price must be an object with numeric inputPerMTok/outputPerMTok (or inputPer1M/outputPer1M) >= 0' };
  }
  const obj = raw as Record<string, unknown>;
  const rawInp = obj.inputPerMTok ?? obj.inputPer1M ?? obj.inputPerMillion;
  const rawOut = obj.outputPerMTok ?? obj.outputPer1M ?? obj.outputPerMillion;
  const inp = typeof rawInp === 'string' ? parseFloat(rawInp) : rawInp;
  const out = typeof rawOut === 'string' ? parseFloat(rawOut) : rawOut;
  if (typeof inp !== 'number' || !Number.isFinite(inp) || inp < 0 || typeof out !== 'number' || !Number.isFinite(out) || out < 0) {
    return { ok: false, error: 'price inputPerMTok and outputPerMTok must be finite numbers >= 0' };
  }
  const price: ModelPriceInput = { inputPerMTok: inp, outputPerMTok: out };
  for (const [key, raws] of [
    ['cacheReadPerMTok', obj.cacheReadPerMTok ?? obj.cacheReadPer1M ?? obj.cacheReadPerMillion],
    ['cacheWritePerMTok', obj.cacheWritePerMTok ?? obj.cacheWritePer1M ?? obj.cacheWritePerMillion],
  ] as const) {
    if (raws === undefined || raws === null) {
      if (obj[key] === null) price[key] = null;
      continue;
    }
    const rate = typeof raws === 'string' && raws.trim() ? Number(raws) : raws;
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0) return { ok: false, error: `price ${key} must be a finite number >= 0` };
    price[key] = rate;
  }
  return { ok: true, price };
}

/**
 * M5(8) / D25: Effective USD budget limits for an agent. Unallocated explicit `kind: 'personal'` agents evaluate to
 * `ZERO_BUDGET_LIMITS` (`{ perDay: 0, perMonth: 0 }`), never `undefined` (unlimited).
 */
export function effectiveAgentBudgetUsd(
  state: FactoryState,
  agent: AgentRecord | undefined,
  includePerRun = false,
): BudgetLimits | undefined {
  if (!agent) return undefined;
  const isBuiltin = Boolean(agent.isBuiltin || agent.category === 'builtin' || SYSTEM_SERVICE_IDS.has(agent.id));
  if (isBuiltin || isHouseStaff(agent.id)) return undefined; // X1207: house staff carry no per-agent budget
  const budget = state.policies.get(agent.id)?.budgetUsd;
  if (budget) {
    return includePerRun ? budget : { perDay: budget.perDay, perMonth: budget.perMonth };
  }
  return agent.kind === 'personal' ? ZERO_BUDGET_LIMITS : undefined;
}

export function catalogEntryOf(state: FactoryState, modelName: string | undefined): CatalogEntry | undefined {
  if (!modelName) return undefined;
  if (state.modelStore) {
    const offered = state.modelStore.getOffered(modelName);
    if (!offered) return undefined;
    bindModelStoreConnectionResolver(state);
    const enriched = state.modelStore.enrich(offered);
    return {
      provider: enriched.provider,
      id: enriched.id,
      ...(enriched.endpoint ? { endpoint: enriched.endpoint } : {}),
      ...(enriched.secret ? { secret: enriched.secret } : {}),
      ...(enriched.region ? { region: enriched.region } : {}),
      ...(enriched.price ? { price: enriched.price } : {}),
      credentialMode: enriched.credentialMode,
      ...(enriched.scope ? { scope: enriched.scope } : {}),
      ...(enriched.ownerPrincipalId ? { ownerPrincipalId: enriched.ownerPrincipalId } : {}),
      ...(enriched.connection ? { connection: enriched.connection } : {}),
      ...(enriched.connectionName ? { connectionName: enriched.connectionName } : {}),
      ...(enriched.templateId ? { templateId: enriched.templateId } : {}),
      ...(enriched.dailyTokenCap !== undefined ? { dailyTokenCap: enriched.dailyTokenCap } : {}),
      ...(enriched.restricted ? { restricted: true } : {}),
    };
  }
  return state.modelCatalog?.[modelName];
}

export function isCatalogModelZeroPrice(state: FactoryState, modelName: string | undefined, forAgentId?: string): boolean {
  const entry = catalogEntryOf(state, modelName);
  if (!entry || !isZeroPrice(entry.price)) return false;
  if (entry.credentialMode === 'subscription' && entry.scope === 'personal') {
    if (!forAgentId) return false;
    return Boolean(entry.ownerPrincipalId && activePersonalOwnerOf(state, forAgentId) === entry.ownerPrincipalId);
  }
  return true;
}

export function isActiveAgentModelZeroPrice(state: FactoryState, agentId: string, pinnedModel?: string): boolean {
  const pol = state.policies.get(agentId) ?? { routes: [] };
  const eff = effectiveAgentModels(pol, defaultModelOf(state));
  if (pinnedModel) {
    if (!eff.approvedModels.includes(pinnedModel)) return false;
    return isCatalogModelZeroPrice(state, pinnedModel, agentId);
  }
  if (!eff.currentModel) return false;
  return isCatalogModelZeroPrice(state, eff.currentModel, agentId);
}

/**
 * M5(1) / D24 / D15: Validate that any `scope: 'personal'` BYOM catalog entries in `modelNames` are attached ONLY to
 * a `kind: 'personal'` agent whose active owner (`activePersonalOwnerOf`) equals `entry.ownerPrincipalId`.
 * Refuses `403` even when called by a Factory Admin.
 */
export function checkPersonalByomModelsForAgent(
  state: FactoryState,
  agentId: string,
  modelNames: ReadonlyArray<string | null | undefined>,
  overrideTarget?: { kind: AgentKind; activeOwner?: string },
): { ok: true } | { ok: false; status: 403; error: string; model: string; message: string } {
  const agent = findAgentRecord(state, agentId);
  const targetKind = overrideTarget?.kind ?? (agent ? effectiveAgentKind(agent) : (agentKindOf(state, agentId) ?? 'personal'));
  const activeOwner = overrideTarget ? overrideTarget.activeOwner : activePersonalOwnerOf(state, agentId);

  for (const m of modelNames) {
    if (typeof m !== 'string' || !m) continue;
    const entry = catalogEntryOf(state, m);
    if (!entry) continue;
    if (entry.credentialMode === 'subscription' && entry.scope === 'personal') {
      if (targetKind === 'team') {
        return {
          ok: false,
          status: 403,
          error: 'personal_model_team_forbidden',
          model: m,
          message: `Personal BYOM model '${m}' cannot be approved, selected, or pinned on a team agent (D24, M5(1))`,
        };
      }
      if (!activeOwner || activeOwner !== entry.ownerPrincipalId) {
        return {
          ok: false,
          status: 403,
          error: 'personal_model_owner_mismatch',
          model: m,
          message: `Personal BYOM model '${m}' may only be attached to a personal agent actively owned by ${entry.ownerPrincipalId ?? 'its owner'} (D15, M5(1))`,
        };
      }
    }
    // M6(2): a restricted entry only with this agent's model access approval, for an admin too.
    if (entry.restricted && !modelAccessOf(state).has(agentId, m)) {
      return { ok: false, status: 403, ...(restrictedRefusal(m).body as { error: string; model: string; message: string }) };
    }
  }
  return { ok: true };
}

/**
 * D15 / M5(1): Automatically unapprove any `scope: 'personal'` BYOM entries on `agentId` that do not belong to the
 * agent's current active owner (`undefined` when `pending-revoked`, revoked, or converted to `team`), applying M2's
 * unapproval transitions (`applyModelsRemoval`) and ledgering `POLICY_UPDATED`.
 */
export async function detachDisallowedPersonalModelsOnAgent(
  state: FactoryState,
  agentId: string,
  actor: string,
  reason = 'agent ownership changed (D15)',
  changes?: PolicyChanges,
): Promise<{ detached: string[] }> {
  const activeOwner = activePersonalOwnerOf(state, agentId);
  const isDisallowed = (modelName: string | null | undefined): modelName is string => {
    if (typeof modelName !== 'string' || !modelName) return false;
    const entry = catalogEntryOf(state, modelName);
    if (!entry) return false;
    return entry.credentialMode === 'subscription' && entry.scope === 'personal' && entry.ownerPrincipalId !== activeOwner;
  };

  const toRemoveSet = new Set<string>();
  if (state.policies.has(agentId)) {
    const pol = state.policies.get(agentId);
    for (const m of pol.models ?? []) {
      if (isDisallowed(m)) toRemoveSet.add(m);
    }
    for (const slot of [pol.currentModel, pol.primaryModel, pol.secondaryModel]) {
      if (isDisallowed(slot)) toRemoveSet.add(slot);
    }
  }
  const agent = findAgentRecord(state, agentId);
  if (agent) {
    for (const m of agent.approvedModels ?? []) {
      if (isDisallowed(m)) toRemoveSet.add(m);
    }
    if (isDisallowed(agent.model)) toRemoveSet.add(agent.model);
  }

  const detached = [...toRemoveSet];
  if (detached.length === 0) return { detached: [] };

  let fallbackModel: string | undefined;
  if (state.policies.has(agentId)) {
    const pol = state.policies.get(agentId);
    const updated = applyModelsRemoval(pol, detached);
    (changes ?? state.policies).set(agentId, updated);
    fallbackModel = updated.currentModel ?? updated.primaryModel ?? undefined;
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId,
      type: 'action',
      action: 'POLICY_UPDATED',
      actor,
      models: updated.models ?? [],
    });
  }

  if (agent) {
    let dirty = false;
    if (Array.isArray(agent.approvedModels)) {
      const nextApproved = agent.approvedModels.filter((m) => !toRemoveSet.has(m));
      if (nextApproved.length !== agent.approvedModels.length) {
        agent.approvedModels = nextApproved;
        dirty = true;
      }
    }
    if (agent.model && toRemoveSet.has(agent.model)) {
      agent.model = fallbackModel ?? defaultModelOf(state) ?? '';
      dirty = true;
    }
    if (dirty) {
      registryOf(state).save(agent);
    }
  }

  await recordConfig(state, agentId, { actor, reason });
  return { detached };
}

export type AgentFacingModelView = {
  name: string;
  id: string;
  subscription: boolean;
  connectionName?: string;
  displayLabel: string;
};

/**
 * M5(1), TSK-330: Agent-facing / run-token model projection.
 * Exposes ONLY presentation fields (`name`, `id`, `subscription`, `connectionName`, `displayLabel`),
 * never internal catalog/credential fields (`credentialMode`, `scope`, `connection`, `ownerPrincipalId`,
 * `templateId`, `dailyTokenCap`, `endpoint`, `vendorId`, `price`, `admittedBy`, `admittedAt`).
 */
export function agentFacingModelsForNames(state: FactoryState, names: ReadonlyArray<string>): AgentFacingModelView[] {
  return enrichedCatalogModelsForNames(state, names).map((m) => {
    const isSub = Boolean(m.subscription);
    return {
      name: m.name,
      id: m.id,
      subscription: isSub,
      ...(isSub && m.connectionName ? { connectionName: m.connectionName } : {}),
      displayLabel: m.displayLabel,
    };
  });
}

export function enrichedCatalogModelsForNames(state: FactoryState, names: ReadonlyArray<string>): EnrichedModelView[] {
  bindModelStoreConnectionResolver(state);
  const out: EnrichedModelView[] = [];
  for (const name of names) {
    if (state.modelStore) {
      const stored = state.modelStore.getOffered(name);
      if (stored) {
        out.push(state.modelStore.enrich(stored));
        continue;
      }
    }
    const entry = state.modelCatalog?.[name];
    if (entry) {
      const isSub = entry.credentialMode === 'subscription';
      const connView = isSub && entry.connection ? getCachedSubscriptionView(state, entry.connection) : undefined;
      const connectionName = connView?.name ?? entry.connectionName;
      out.push({
        name,
        provider: entry.provider,
        id: entry.id ?? name,
        ...(entry.endpoint ? { endpoint: entry.endpoint } : {}),
        ...(entry.region ? { region: entry.region } : {}),
        ...(entry.price ? { price: entry.price } : {}),
        credentialMode: isSub ? 'subscription' : 'api-key',
        subscription: isSub,
        ...(isSub ? { scope: entry.scope ?? 'factory' } : {}),
        ...(entry.ownerPrincipalId ? { ownerPrincipalId: entry.ownerPrincipalId } : {}),
        ...(entry.connection ? { connection: entry.connection } : {}),
        ...(connectionName ? { connectionName } : {}),
        ...(entry.templateId ? { templateId: entry.templateId } : {}),
        ...(connView?.dailyTokenCap !== undefined
          ? { dailyTokenCap: connView.dailyTokenCap }
          : entry.dailyTokenCap !== undefined
            ? { dailyTokenCap: entry.dailyTokenCap }
            : {}),
        displayLabel: formatModelDisplayLabel({
          id: entry.id ?? name,
          provider: entry.provider,
          credentialMode: isSub ? 'subscription' : 'api-key',
          connectionName,
        }),
        capabilities: catalogCapabilities(entry.id || name),
        admittedAt: '',
      });
    }
  }
  return out;
}

/**
 * M5(1): Visibility filter for `GET /api/v1/models` and MCP `list_model_catalog`:
 *   - `api-key` and `scope: 'factory'` subscription entries are visible fleet-wide.
 *   - `scope: 'personal'` BYOM entries are visible ONLY to `ownerPrincipalId` and to Factory Admins (`models.manage` / `subscriptions.read`).
 */
export function visibleModelsForPrincipal(state: FactoryState, principal: Principal): Array<EnrichedModelView | Record<string, unknown>> {
  bindModelStoreConnectionResolver(state);
  const subjectActor = principal.onBehalfOf ?? principal.actor;
  const grantRes = effectiveGrantsForActor(state, subjectActor);
  const evalPrincipal: Principal = principal.onBehalfOf
    ? { actor: subjectActor, roles: rolesForSubjectActor(state, subjectActor, grantRes.ok ? grantRes.grants : undefined) }
    : principal;
  const resource: AuthorizeResource = {
    ...(grantRes.ok && grantRes.grants !== undefined ? { grants: grantRes.grants } : {}),
  };
  const canReadAll =
    authorize({ principal: evalPrincipal, privilege: 'models.manage', resource }).allowed ||
    authorize({ principal: evalPrincipal, privilege: 'subscriptions.read', resource }).allowed;

  let canonicalCaller: string | undefined;
  try {
    const c = normalizeActorToPrincipal(subjectActor, state.principals);
    if (isValidUserPrincipalId(c)) canonicalCaller = c;
  } catch {
    canonicalCaller = undefined;
  }

  const isVisible = (m: { credentialMode?: string; scope?: string; ownerPrincipalId?: string }) => {
    if (m.credentialMode === 'subscription' && m.scope === 'personal') {
      return canReadAll || (Boolean(canonicalCaller) && m.ownerPrincipalId === canonicalCaller);
    }
    return true;
  };

  if (state.modelStore) {
    return state.modelStore
      .listOffered()
      .filter((m) => isVisible(m))
      .map((m) => state.modelStore!.enrich(m));
  }

  const out: Array<EnrichedModelView | Record<string, unknown>> = [];
  for (const [name, entry] of Object.entries(state.modelCatalog ?? {})) {
    if (!isVisible(entry)) continue;
    if (entry.credentialMode === 'subscription') {
      out.push(...enrichedCatalogModelsForNames(state, [name]));
    } else {
      out.push({
        name,
        provider: entry.provider,
        ...(entry.price ? { price: entry.price } : {}),
        capabilities: catalogCapabilities(entry.id || name),
      });
    }
  }
  return out;
}

/**
 * M5(8): Scoped subscription token spend view for `/api/v1/spend` and `/api/v1/spend/report`.
 * Fleet-wide for callers holding `subscriptions.read` (admins); scoped to own `personal` connections and owned agents
 * for non-admin human principals; scoped to `[runAgentId]` for `factory-spend` run tokens.
 */
export async function scopedSubscriptionSpendForCaller(
  state: FactoryState,
  caller: { kind: 'principal'; principal: Principal } | { kind: 'run'; agentId: string },
  nowOverride?: Date,
) {
  const now = nowOverride ?? (state.subscriptionNow ? new Date(state.subscriptionNow()) : undefined);
  const allViews = await getSubscriptions(state).list().catch(() => []);
  const viewById = new Map(allViews.map((v) => [v.id, v]));
  for (const v of allViews) cacheSubscriptionView(state, v);

  if (caller.kind === 'run') {
    const agent = findAgentRecord(state, caller.agentId);
    const activeOwner = activePersonalOwnerOf(state, caller.agentId);
    const allowedConns = new Set(
      allViews
        .filter((v) => v.scope === 'factory' || (agent?.kind === 'personal' && activeOwner && v.ownerPrincipalId === activeOwner))
        .map((v) => v.id),
    );
    const report = state.spend.subscriptionReport(now, {
      connections: allowedConns,
      agents: new Set([caller.agentId]),
    });
    return enrichSubscriptionSpendReport(report, viewById);
  }

  const principal = caller.principal;
  const subjectActor = principal.onBehalfOf ?? principal.actor;
  const grantRes = effectiveGrantsForActor(state, subjectActor);
  const evalPrincipal: Principal = principal.onBehalfOf
    ? { actor: subjectActor, roles: rolesForSubjectActor(state, subjectActor, grantRes.ok ? grantRes.grants : undefined) }
    : principal;
  const canReadAll = authorize({
    principal: evalPrincipal,
    privilege: 'subscriptions.read',
    resource: grantRes.ok && grantRes.grants !== undefined ? { grants: grantRes.grants } : {},
  }).allowed;
  if (canReadAll) {
    return enrichSubscriptionSpendReport(state.spend.subscriptionReport(now), viewById);
  }

  let canonicalCaller: string | undefined;
  try {
    const c = normalizeActorToPrincipal(subjectActor, state.principals);
    if (isValidUserPrincipalId(c)) canonicalCaller = c;
  } catch {
    canonicalCaller = undefined;
  }
  const ownConnections = new Set(
    canonicalCaller
      ? allViews.filter((v) => v.scope === 'personal' && v.ownerPrincipalId === canonicalCaller).map((v) => v.id)
      : [],
  );
  const ownAgents = new Set(canonicalCaller ? ownedAgentIdsForPrincipal(state, canonicalCaller) : []);
  const report = state.spend.subscriptionReport(now, {
    connections: ownConnections,
    agents: ownAgents,
  });
  return enrichSubscriptionSpendReport(report, viewById);
}

export const requestRun = new WeakMap<http.IncomingMessage, Run>();
export const requestRunRequester = new WeakMap<http.IncomingMessage, string>();

export function actorIsAdmin(state: FactoryState, actor: string, knownRoles?: readonly Role[]): boolean {
  if (knownRoles) {
    for (const r of knownRoles) {
      if (r === 'admin') return true;
    }
  }
  if (state.grants && state.grants.healthy) {
    const grantRes = effectiveGrantsForActor(state, actor);
    if (grantRes.ok && grantRes.grants) {
      for (const eg of grantRes.grants) {
        if (!eg.readOnly && eg.grant.scope.kind === 'fleet' && eg.grant.role === 'admin') {
          return true;
        }
      }
    }
  }
  const clean = actor.toLowerCase();
  if (!clean.startsWith('token:') && !clean.startsWith('cloudflare:') && !clean.startsWith('oidc:')) {
    return false;
  }

  if (clean.startsWith('token:')) {
    const tokenName = clean.slice(6);
    return false;
  }

  const email = clean.startsWith('cloudflare:') ? clean.slice(11) : clean.slice(5);

  if (state.identityLinks) {
    const matching = state.identityLinks.list().filter((l) => l.actor.toLowerCase() === clean);
    for (const link of matching) {
      for (const r of link.roles ?? []) {
        if (r === 'admin') return true;
      }
    }
  }

  return false;
}

export function userHoldsSkillsRegister(state: FactoryState, actor: string, knownRoles?: readonly Role[]): boolean {
  const grantRes = effectiveGrantsForActor(state, actor);
  if (!grantRes.ok) return false;
  const isAdmin = actorIsAdmin(state, actor, knownRoles);
  const groupRoles = state.groups ? state.groups.getUserRoles(actor) : undefined;
  return authorize({
    principal: {
      actor,
      roles: isAdmin ? ['admin'] : [],
    },
    privilege: 'skills.register',
    resource: {
      ownsAnyAgent: checkOwnsAnyAgent(state, actor),
      groupRoles,
      ...(grantRes.grants !== undefined ? { grants: grantRes.grants } : {}),
    },
  }).allowed;
}

export function resolveRequesterActor(state: FactoryState, run: Run): string | undefined {
  if (run.trigger === 'cron') return undefined;
  const who = requesterOfRun(state, run);
  if (!who) return undefined;
  if (who.kind === 'identity') {
    const resolved = state.identityLinks?.resolve(who.provider, who.id);
    if (resolved) return resolved;
    if (who.provider === 'cloudflare') return `cloudflare:${who.id}`;
    return undefined;
  }
  if (who.kind === 'principal') {
    return who.actor;
  }
  return undefined;
}

/** Whether the sender of a conversation turn is an Owner of the agent or a Factory Admin (§6.9 M2, GAP-210). */
export function isSenderManager(
  state: FactoryState,
  agentId: string,
  sender: { requestedBy?: { provider: string; id: string }; caller?: AuthenticatedCaller; actor?: string },
): boolean {
  const owners = ownersOf(state, agentId).map((o) => o.toLowerCase());

  if (sender.requestedBy) {
    const link = state.identityLinks?.resolveLink(sender.requestedBy.provider, sender.requestedBy.id);
    if (!link) return false;
    if (state.grants) {
      const grantRes = effectiveGrantsForActor(state, link.actor);
      if (!grantRes.ok) return false;
      if (
        authorize({
          principal: { actor: link.actor, roles: [...(link.roles ?? [])] },
          privilege: 'agents.models.set',
          resource: {
            agentId,
            agentKind: agentKindOf(state, agentId),
            owners: ownersOf(state, agentId),
            ...explicitOwnerAuthField(state, agentId, link.actor),
            grants: grantRes.grants,
          },
        }).allowed
      ) {
        return true;
      }
    }
    const actorLower = link.actor.toLowerCase();
    if (owners.includes(actorLower)) return true;
    const roles = link.roles ?? [];
    const isCloudflare = actorLower.startsWith('cloudflare:');
    const email = isCloudflare ? actorLower.slice('cloudflare:'.length).trim() : (actorLower.startsWith('oidc:') ? actorLower.slice(5).trim() : '');
    let linkHasAdmin = false;
    for (const r of roles) if (r === 'admin') linkHasAdmin = true;
    return linkHasAdmin;
  }

  const actor = sender.caller?.actor ?? sender.actor;
  if (!actor) return false;
  if (state.grants) {
    const grantRes = effectiveGrantsForActor(state, actor);
    if (!grantRes.ok) return false;
    if (
      authorize({
        principal: { actor, roles: [...(sender.caller?.roles ?? [])] },
        privilege: 'agents.models.set',
        resource: {
          agentId,
          agentKind: agentKindOf(state, agentId),
          owners: ownersOf(state, agentId),
          ...explicitOwnerAuthField(state, agentId, actor),
          grants: grantRes.grants,
        },
      }).allowed
    ) {
      return true;
    }
    // If grant-backed pending-revoked owner, do not fall through to stale legacy owners!
    if (
      grantRes.grants?.some(
        (eg) => eg.readOnly && eg.grant.scope.kind === 'agent' && eg.grant.scope.id.toLowerCase() === agentId.toLowerCase(),
      )
    ) {
      return false;
    }
  }
  const actorLower = actor.toLowerCase();
  if (owners.includes(actorLower)) return true;
  if (actorIsAdmin(state, actor, sender.caller?.roles)) return true;
  if (actorLower === 'token:admin') return true;
  const isCloudflare = actorLower.startsWith('cloudflare:');
  const email = isCloudflare ? actorLower.slice('cloudflare:'.length).trim() : (actorLower.startsWith('oidc:') ? actorLower.slice(5).trim() : '');

  return false;
}

/** Verified Human Requester Authority for model selection & failback management (§6.9 M2, GAP-210, TSK-287). */
export function canRunManageModels(
  state: FactoryState,
  run: Run,
): { allowed: true; actor: string } | { allowed: false; actor?: undefined } {
  if (state.nonManagerSharedRuns?.has(run.runId)) {
    return { allowed: false };
  }

  const req = requesterOfRun(state, run);
  if (!req) return { allowed: false };

  const owners = ownersOf(state, run.agentId).map((o) => o.toLowerCase());

  if (req.kind === 'identity') {
    const link = state.identityLinks?.resolveLink(req.provider, req.id);
    if (!link) return { allowed: false };
    const actor = link.actor;
    if (state.grants) {
      const grantRes = effectiveGrantsForActor(state, actor);
      if (!grantRes.ok) return { allowed: false };
      if (
        authorize({
          principal: { actor, roles: [...(link.roles ?? [])] },
          privilege: 'agents.models.set',
          resource: {
            agentId: run.agentId,
            agentKind: agentKindOf(state, run.agentId),
            owners: ownersOf(state, run.agentId),
            ...explicitOwnerAuthField(state, run.agentId, actor),
            grants: grantRes.grants,
          },
        }).allowed
      ) {
        return { allowed: true, actor };
      }
      if (
        grantRes.grants?.some(
          (eg) => eg.readOnly && eg.grant.scope.kind === 'agent' && eg.grant.scope.id.toLowerCase() === run.agentId.toLowerCase(),
        )
      ) {
        return { allowed: false };
      }
    }
    const actorLower = actor.toLowerCase();
    if (owners.includes(actorLower)) {
      return { allowed: true, actor };
    }
    const roles = link.roles ?? [];
    const isCloudflare = actorLower.startsWith('cloudflare:');
    const email = isCloudflare ? actorLower.slice('cloudflare:'.length).trim() : (actorLower.startsWith('oidc:') ? actorLower.slice(5).trim() : '');
    let linkHasAdmin = false;
    for (const r of roles) if (r === 'admin') linkHasAdmin = true;
    const isAdmin = linkHasAdmin;
    if (isAdmin) {
      return { allowed: true, actor };
    }
    return { allowed: false };
  }

  if (req.kind === 'principal') {
    const actor = req.actor;
    if (state.grants) {
      const grantRes = effectiveGrantsForActor(state, actor);
      if (!grantRes.ok) return { allowed: false };
      if (
        authorize({
          principal: { actor, roles: [...(run.caller?.roles ?? [])] },
          privilege: 'agents.models.set',
          resource: {
            agentId: run.agentId,
            agentKind: agentKindOf(state, run.agentId),
            owners: ownersOf(state, run.agentId),
            ...explicitOwnerAuthField(state, run.agentId, actor),
            grants: grantRes.grants,
          },
        }).allowed
      ) {
        return { allowed: true, actor };
      }
      if (
        grantRes.grants?.some(
          (eg) => eg.readOnly && eg.grant.scope.kind === 'agent' && eg.grant.scope.id.toLowerCase() === run.agentId.toLowerCase(),
        )
      ) {
        return { allowed: false };
      }
    }
    const actorLower = actor.toLowerCase();
    if (owners.includes(actorLower)) {
      return { allowed: true, actor };
    }
    if (actorIsAdmin(state, actor, run.caller?.roles)) {
      return { allowed: true, actor };
    }
    if (actorLower === 'token:admin') {
      return { allowed: true, actor };
    }
    return { allowed: false };
  }

  return { allowed: false };
}

const AUTH_ROLE_SET_APP: ReadonlySet<string> = new Set<string>(ROLES);

export async function resolveVerifiedPrincipal(
  state: FactoryState,
  verified: Principal,
  allowMaterialize: boolean,
): Promise<Principal> {
  let actor = verified.actor;
  const roleSet = new Set<Role>(verified.roles);

  if (state.principals && state.principals.healthy) {
    const extracted = extractVerifiedEmailFromActor(actor);
    // #527: an oidc:<email> actor is only treated as a verified email when the provider attested email_verified.
    if (extracted && extracted.idp === 'oidc' && verified.emailVerified !== true) {
      // Keep the raw oidc: actor; do not rewrite, materialize, or attach that email's grants.
    } else if (extracted) {
      const existing = state.principals.findByEmail(extracted.email);
      if (existing) {
        actor = existing.id;
      } else if (allowMaterialize && state.grants && state.grants.healthy) {
        const emailDomain = extracted.email.slice(extracted.email.indexOf('@') + 1);
        if (state.grants.hasActiveDomainGrant(emailDomain)) {
          try {
            const mat = await state.grants.materializeOnVerifiedSignIn({
              principals: state.principals,
              idp: extracted.idp,
              email: extracted.email,
              emailVerified: true,
            });
            if (mat.ok && mat.record) {
              actor = mat.record.id;
              if (mat.materialized) {
                const domainActor = 'domain:' + emailDomain;
                state.ledger.append({
                  timestamp: new Date().toISOString(),
                  agentId: 'control-plane',
                  type: 'action',
                  action: 'PRINCIPAL_CREATED',
                  actor: domainActor,
                  subject: mat.record.id,
                  before: null,
                  after: mat.record,
                });
              }
            }
          } catch {
            // Store failure surfaces fail-closed via effectiveGrantsForActor on downstream checks.
          }
        }
      }
    } else if (actor.toLowerCase().startsWith('user:')) {
      const found = state.principals.get(actor.trim().toLowerCase());
      if (found) actor = found.id;
    }
  }

  const oidcEmailUnverified =
    extractVerifiedEmailFromActor(actor)?.idp === 'oidc' && verified.emailVerified !== true;
  if (
    !oidcEmailUnverified &&
    state.grants &&
    state.grants.healthy &&
    (!state.principals || state.principals.healthy)
  ) {
    const grantRes = effectiveGrantsForActor(state, actor);
    if (grantRes.ok && grantRes.grants) {
      for (const eg of grantRes.grants) {
        if (!eg.readOnly && eg.grant.scope.kind === 'fleet' && AUTH_ROLE_SET_APP.has(eg.grant.role)) {
          roleSet.add(eg.grant.role as Role);
        }
      }
    }
  }

  return {
    actor,
    roles: [...roleSet],
    ...(verified.emailVerified === true ? { emailVerified: true as const } : {}),
  };
}

export function resolveActAsForPrincipal(
  state: FactoryState,
  principal: Principal,
  rawTarget: unknown,
): { ok: true; onBehalfOf: string } | { ok: false; status: number; body: Record<string, unknown> } {
  if (state.principals && !state.principals.healthy) {
    return { ok: false, status: 503, body: { error: 'principal_store_unavailable', message: 'principal store is unhealthy' } };
  }
  if (state.grants && !state.grants.healthy) {
    return { ok: false, status: 503, body: { error: 'grant_store_unavailable', message: 'grant store is unhealthy' } };
  }
  const grantRes = authorizationGrantsFor(state, principal);
  if (!grantRes.ok) {
    return { ok: false, status: 503, body: { error: grantRes.error } };
  }

  const adminDecision = authorize({
    principal,
    privilege: 'grants.manage',
    ...(grantRes.grants !== undefined ? { resource: { grants: grantRes.grants } } : {}),
  });
  if (!adminDecision.allowed) {
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: 'control-plane',
      type: 'action',
      action: 'AUTHZ_DENIED:act_as_requires_admin',
      privilege: 'grants.manage',
      actor: principal.actor,
      scope: { kind: 'fleet' },
    });
    return {
      ok: false,
      status: 403,
      body: {
        error: 'forbidden',
        required: 'admin',
        requiredRole: 'admin',
        message: 'only an admin may act on behalf of another principal',
      },
    };
  }

  if (typeof rawTarget !== 'string' || !rawTarget.trim() || rawTarget.includes(',')) {
    return {
      ok: false,
      status: 400,
      body: { error: 'invalid_act_as', message: 'actAs target must name a single human user:<id> principal or email' },
    };
  }
  const trimmed = rawTarget.trim();
  if (trimmed.includes(':')) {
    const lower = trimmed.toLowerCase();
    if (!lower.startsWith('user:') || !isValidUserPrincipalId(lower)) {
      return {
        ok: false,
        status: 400,
        body: { error: 'invalid_act_as', message: `actAs target must be a human user:<id> principal (got '${trimmed}')` },
      };
    }
    if (state.principals) {
      const rest = lower.slice('user:'.length);
      const found = state.principals.get(lower) ?? (rest.includes('@') ? state.principals.findByEmail(rest) : undefined);
      if (!found) {
        return {
          ok: false,
          status: 404,
          body: { error: 'unknown_principal', message: `principal '${lower}' not found` },
        };
      }
      return { ok: true, onBehalfOf: found.id };
    }
    return { ok: true, onBehalfOf: lower };
  }

  let normEmail: string;
  try {
    normEmail = normalizeEmail(trimmed);
  } catch {
    return {
      ok: false,
      status: 400,
      body: { error: 'invalid_act_as', message: `actAs target '${trimmed}' is not a valid user:<id> or email` },
    };
  }
  if (state.principals) {
    const found = state.principals.findByEmail(normEmail);
    if (!found) {
      return {
        ok: false,
        status: 404,
        body: { error: 'unknown_principal', message: `principal for email '${normEmail}' not found` },
      };
    }
    return { ok: true, onBehalfOf: found.id };
  }
  return { ok: true, onBehalfOf: 'user:' + normEmail };
}

async function enforceActAsHeader(
  state: FactoryState,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<{ ok: true; ctx?: { actor: string; onBehalfOf: string } } | { ok: false }> {
  const raw = req.headers['x-factory-act-as'];
  if (raw === undefined) return { ok: true };
  if (Array.isArray(raw) || raw.includes(',') || !raw.trim()) {
    json(res, 400, {
      error: 'invalid_act_as',
      message: 'X-Factory-Act-As must contain a single non-empty human user:<id> principal or email',
    });
    return { ok: false };
  }
  const who = await identify(req, state, { allowMaterialize: true, skipActAs: true });
  if (!who.ok) {
    json(res, 401, { error: 'unauthorized' });
    return { ok: false };
  }
  const resolved = resolveActAsForPrincipal(state, who.principal, raw);
  if (!resolved.ok) {
    json(res, resolved.status, resolved.body);
    return { ok: false };
  }
  const ctx = { actor: who.principal.actor, onBehalfOf: resolved.onBehalfOf };
  requestActAs.set(req, ctx);
  return { ok: true, ctx };
}

/**
 * §6.12 A2, D2, D6, D10, D32: who is calling, from a credential the factory verifies itself, resolved to the canonical
 * `PrincipalStore` principal (materializing on first verified login under a granted `domain:<domain>` when
 * `opts?.allowMaterialize !== false`, with zero writes for unknown callers outside granted domains).
 */
export async function identify(
  req: http.IncomingMessage,
  state: FactoryState,
  opts?: { allowMaterialize?: boolean; skipActAs?: boolean },
): Promise<AuthResult> {
  const allowMaterialize = opts?.allowMaterialize !== false;
  let base = requestBasePrincipal.get(req);
  // Front-door Phase 0: the method comes from the credential verified here (or inherited with the principal an MCP tool
  // call dispatches in-process), never from which headers are present.
  let method: AuthMethod | undefined = base ? (principalAuthMethod.get(base) ?? requestAuthMethod.get(req)) : undefined;
  const accessJwt = requestAccessJwt.get(req);
  if (!base && accessJwt) {
    // D-5: verifyResourceRequest already checked the JWT and intersected its scopes with live grants.
    // Role and grant claims are not on this context. Load the principal again so a grant revoked
    // between that check and this call is the one the Bouncer sees.
    const owner = await resolveVerifiedPrincipal(state, { actor: accessJwt.sub, roles: [], emailVerified: true }, false);
    base = { ...owner, keyId: accessJwt.sid, ...(accessJwt.scopes ? { keyScopes: structuredClone(accessJwt.scopes) } : {}) };
    method = 'access-jwt';
  }
  const key = requestApiKey.get(req);
  if (!base && key) {
    // S5: the key was verified before routing. Its owner's live grants decide; its scopes only narrow them.
    const owner = await resolveVerifiedPrincipal(state, { actor: key.owner, roles: key.roles ?? [] }, false);
    base = { ...owner, keyId: key.id, ...(key.scopes ? { keyScopes: structuredClone(key.scopes) } : {}) };
    method = keyAuthMethod(key);
  }
  if (!base) {
    const reasons: string[] = [];
    let verified: AuthResult | undefined;
    if (req.headers.authorization) {
      const r = await state.auth.verify(req.headers.authorization);
      if (r.ok) {
        verified = r;
        method = bearerAuthMethod(r.principal.actor);
      } else reasons.push(r.reason);
    }
    if (!verified && !req.headers.authorization) {
      // S12 (D19): the factory's own HttpOnly session, resolved to a principal from its verified email every request.
      const r = verifySession(state, req);
      if (r.ok) {
        verified = r;
        method = sessionIdp(state, req) ?? 'oidc';
      }
    }
    if (!verified) {
      const assertion = accessAssertionOf(req.headers);
      if (assertion && state.access) {
        const r = await state.access.verify(assertion);
        if (r.ok) {
          verified = r;
          method = 'cloudflare-access';
        } else reasons.push(`access: ${r.reason}`);
      }
    }
    if (!verified || !verified.ok) {
      return { ok: false, reason: reasons.join('; ') || 'no credential' };
    }
    base = await resolveVerifiedPrincipal(state, verified.principal, allowMaterialize);
    if (allowMaterialize) {
      requestBasePrincipal.set(req, base);
    }
  }
  if (method) {
    requestAuthMethod.set(req, method);
    principalAuthMethod.set(base, method);
  }
  const done = (principal: Principal): AuthResult => {
    if (method) principalAuthMethod.set(principal, method);
    return { ok: true, principal };
  };

  if (opts?.skipActAs) {
    return done({ ...base, roles: [...base.roles] });
  }
  const actAs = requestActAs.get(req) ?? actAsStorage.getStore();
  if (actAs && actAs.actor === base.actor) {
    return done({ ...base, roles: [...base.roles], onBehalfOf: actAs.onBehalfOf });
  }
  return done({ ...base, roles: [...base.roles] });
}

export type RequirePrivilegeResource = {
  agentId?: string;
  skillId?: string;
  skillOwner?: string;
  uploader?: string;
  groupId?: string;
  groupRoles?: readonly string[];
  ownsAnyAgent?: boolean;
  ownsPersonalAgent?: boolean;
};

/**
 * A2, E4: authenticate (the Gatekeeper's verification of who the caller is), then ask the Bouncer whether this caller
 * may do this. Answers 401 or 403 and returns null when not; the 403 names the role that holds the privilege.
 */
export async function requirePrivilege(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  state: FactoryState,
  privilege: Privilege,
  resource?: RequirePrivilegeResource,
): Promise<Principal | null> {
  let result = await identify(req, state);
  if (!result.ok) {
    // A11: An agent presenting a run token may register a skill on behalf of its human requester
    if (privilege === 'skills.register' && state.runTokens && req.headers.authorization?.startsWith('Bearer ')) {
      const token = bearerOf(req);
      const verdict = await verifyRun({
        tokens: state.runTokens,
        token,
        runOf: (id) => state.runs.get(id),
        ended: (r) => isTerminal(r.state),
      });
      if (verdict.kind === 'ok') {
        requestRun.set(req, verdict.run);
        requestAuthMethod.set(req, 'run-token');
        result = {
          ok: true,
          principal: {
            actor: 'agent:' + verdict.claims.agentId,
            roles: [],
          },
        };
      }
    }
  }
  if (!result.ok) {
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/mcp' || (path.startsWith('/mcp/') && !path.startsWith('/mcp/run'))) {
      res.setHeader('www-authenticate', wwwAuthenticateResourceMetadata(getOAuthIssuer(state, req), 'mcp'));
    }
    json(res, 401, { error: 'unauthorized' });
    return null;
  }

  // X1207: a house-staff caller does only its own job. The declared set is checked before any role, group, skill or
  // grant is read, so none of them widens it.
  const houseId = houseStaffActorId(result.principal.actor) ?? (requestRun.get(req) && isHouseStaff(requestRun.get(req)!.agentId) ? requestRun.get(req)!.agentId.toLowerCase() : undefined);
  if (houseId && !houseStaffPrivileges(houseId).includes(privilege)) {
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: houseId,
      type: 'action',
      action: 'AUTHZ_DENIED',
      privilege,
      actor: result.principal.actor,
      reason: 'outside_house_staff_job',
      scope: { kind: 'agent', id: houseId },
    });
    json(res, 403, { error: 'outside_house_staff_job', privilege, message: HOUSE_STAFF_FIXED_REASON });
    return null;
  }

  // A11, H4: An agent registers content only on behalf of a verified human requester who holds skills.register
  const isAgent = result.principal.actor.startsWith('agent:') || result.principal.actor.startsWith('token:agent:');
  if (privilege === 'skills.register' && isAgent) {
    const run = requestRun.get(req);
    const verifiedRequester = run ? resolveRequesterActor(state, run) : undefined;
    if (!verifiedRequester || verifiedRequester.startsWith('agent:') || verifiedRequester.startsWith('token:agent:')) {
      json(res, 403, {
        error: 'agent_must_have_verified_requester',
        message: 'an agent may register a skill only on behalf of a verified human requester (A11, H4)',
      });
      return null;
    }
    if (!userHoldsSkillsRegister(state, verifiedRequester)) {
      json(res, 403, {
        error: 'requester_lacks_skills_register',
        message: `verified requester ${verifiedRequester} does not hold skills.register (A11)`,
      });
      return null;
    }
    requestRunRequester.set(req, verifiedRequester);
    return result.principal;
  }

  const grantRes = authorizationGrantsFor(state, result.principal);
  if (!grantRes.ok) {
    json(res, 503, { error: grantRes.error });
    return null;
  }

  const storeGrantsDenied = unverifiedOidcEmailPrincipal(result.principal);
  const ownsAny =
    storeGrantsDenied
      ? false
      : privilege === 'skills.register' || privilege === 'mcp.use' || privilege === 'models.read'
        ? checkOwnsAnyAgent(state, result.principal.actor)
        : false;
  const ownsPersonal =
    storeGrantsDenied
      ? undefined
      : privilege === 'subscriptions.own'
        ? checkOwnsPersonalAgent(state, result.principal.actor)
        : undefined;
  const computedGroupRoles = !storeGrantsDenied && resource?.groupId && state.groups
    ? (state.groups.getGroup(resource.groupId)?.members.some((m) => {
        try {
          return normalizeActorToPrincipal(m, state.principals) === normalizeActorToPrincipal(result.principal.actor, state.principals);
        } catch {
          return m.toLowerCase() === result.principal.actor.toLowerCase();
        }
      })
        ? state.groups.getGroup(resource.groupId)?.roles
        : [])
    : undefined;
  const userGroupRoles = !storeGrantsDenied && privilege === 'skills.register' && state.groups
    ? state.groups.listUserGroups(result.principal.actor).flatMap((g) => g.roles)
    : undefined;
  const normalizedOwners = resource?.agentId
    ? ownersOf(state, resource.agentId).map((o) => {
        try {
          return normalizeActorToPrincipal(o, state.principals);
        } catch {
          return o;
        }
      })
    : undefined;
  const authResource: AuthorizeResource = {
    ...(resource?.agentId
      ? {
          agentId: resource.agentId,
          agentKind: agentKindOf(state, resource.agentId),
          owners: normalizedOwners,
          ...explicitOwnerAuthField(state, resource.agentId, result.principal.onBehalfOf ?? result.principal.actor),
        }
      : {}),
    ...(resource?.skillId ? { skillId: resource.skillId } : {}),
    ...(resource?.skillOwner ? { skillOwner: resource.skillOwner } : {}),
    ...(resource?.uploader ? { uploader: resource.uploader } : {}),
    groupRoles: resource?.groupRoles ?? computedGroupRoles ?? userGroupRoles,
    ownsAnyAgent: resource?.ownsAnyAgent ?? ownsAny,
    ...((resource?.ownsPersonalAgent ?? ownsPersonal) !== undefined
      ? { ownsPersonalAgent: resource?.ownsPersonalAgent ?? ownsPersonal }
      : {}),
    ...(grantRes.grants !== undefined ? { grants: grantRes.grants } : {}),
  };
  const decision = authorize({
    principal: result.principal,
    privilege,
    resource: authResource,
  });
  if (!decision.allowed) {
    const requiredRole = requiredRoleForPrivilege(privilege, authResource, decision.required);
    if (state.grants || state.principals) {
      state.ledger.append({
        timestamp: new Date().toISOString(),
        agentId: resource?.agentId ?? 'control-plane',
        type: 'action',
        action: 'AUTHZ_DENIED',
        privilege,
        actor: result.principal.actor,
        ...(result.principal.onBehalfOf ? { onBehalfOf: result.principal.onBehalfOf } : {}),
        scope: resource?.agentId
          ? { kind: 'agent', id: resource.agentId }
          : resource?.skillId
            ? { kind: 'skill', id: resource.skillId }
            : { kind: 'fleet' },
      });
    }
    json(res, 403, { error: 'forbidden', required: decision.required, requiredRole });
    return null;
  }
  return result.principal;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/**
 * Verifies an HMAC-SHA256 webhook signature against raw request bytes in constant time.
 * (plans/factory-auth.md D18, D22, S15; #360; GAP-225, TSK-302)
 *
 * Edge cases handled:
 * - Empty or missing secret -> false
 * - Empty or missing signature -> false
 * - Wrong prefix (when requiredPrefix is specified or unknown scheme like md5=) -> false
 * - Odd-length or non-hex string -> false
 * - Truncated or extended hex digest -> false
 * - Constant-time comparison using crypto.timingSafeEqual on equal-length buffers (never throws RangeError)
 */
export function verifyWebhookHmac(
  rawBytes: Buffer | Uint8Array | string,
  secret: string | undefined | null,
  headerValue: string | undefined | null,
  options?: { requiredPrefix?: string }
): boolean {
  if (!secret || typeof secret !== 'string' || secret.trim().length === 0) return false;
  if (!headerValue || typeof headerValue !== 'string' || headerValue.trim().length === 0) return false;

  let hex = headerValue.trim();
  if (options?.requiredPrefix) {
    if (!hex.startsWith(options.requiredPrefix)) return false;
    hex = hex.slice(options.requiredPrefix.length);
  } else if (hex.startsWith('sha256=')) {
    hex = hex.slice('sha256='.length);
  } else if (hex.includes('=')) {
    return false;
  }

  // SHA-256 hex digest must be exactly 64 hex characters (32 bytes)
  if (!/^[0-9a-f]{64}$/i.test(hex)) return false;

  const rawBuf = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
  const expectedDigest = createHmac('sha256', secret).update(rawBuf).digest();
  const providedDigest = Buffer.from(hex, 'hex');

  if (providedDigest.length !== expectedDigest.length) return false;
  return timingSafeEqual(providedDigest, expectedDigest);
}


/**
 * The Treasurer, before a message goes into a live run (GAP-091): the same standing the wake asks and the egress asks
 * on every model call. Returns the refused window, or undefined when the agent may take the message. A run already
 * flagged BLOCKED_BUDGET_EXCEEDED reports `blocked`, as the egress does. `perRun` counts only when a run exists.
 */
export function handoffRefusal(state: FactoryState, agent: AgentRecord): string | undefined {
  const isBuiltin = Boolean(agent.isBuiltin || agent.category === 'builtin' || SYSTEM_SERVICE_IDS.has(agent.id));
  if (isBuiltin || isHouseStaff(agent.id)) return undefined;
  // RT9: with several jobs, one that ran out of its own budget does not speak for the others; the agent's day and month do.
  const run = runsSideBySide(state.policies, agent.id) ? undefined : activeRun(state, agent.id);
  if (run?.state === 'BLOCKED_BUDGET_EXCEEDED') return 'blocked';
  const limits = effectiveAgentBudgetUsd(state, agent, Boolean(run));
  const selectedModelIsZeroPrice = isActiveAgentModelZeroPrice(state, agent.id, run?.model);
  const standing = checkStanding({
    limits,
    spend: state.spend.get(agent.id, run?.runId),
    selectedModelIsZeroPrice,
  });
  return standing.inGoodStanding ? undefined : standing.window;
}

/**
 * The agent's budget standing for heads to show (console badge, Overworld Treasury). It asks the same Treasurer check a
 * wake asks (`checkStanding` with the wake's limits: no `perRun`, since a wake has no run yet, and the agent's active
 * model's $0 exemption), so `exhausted` here means a wake is refused with 402 right now. Computed on every read, never
 * stored. A live run already stopped for budget reports `blocked`, as the egress does.
 */
export function agentBudgetStanding(state: FactoryState, agent: AgentRecord, liveRun?: { state: string; model?: string }): BudgetStanding {
  const spend = state.spend.get(agent.id, undefined);
  const isBuiltin = Boolean(agent.isBuiltin || agent.category === 'builtin' || SYSTEM_SERVICE_IDS.has(agent.id));
  if (isBuiltin || isHouseStaff(agent.id)) return { standing: 'exempt', window: null, spentUsd: round4(spend.month), limitUsd: null };
  const limits = effectiveAgentBudgetUsd(state, agent, false);
  // The window shown: the one used up, else the monthly limit when there is one, else the daily one.
  const shown = (window?: 'perDay' | 'perMonth') => {
    const w = window ?? (limits?.perMonth === undefined && limits?.perDay !== undefined ? 'perDay' : 'perMonth');
    const limit = w === 'perDay' ? limits?.perDay : limits?.perMonth;
    return { spentUsd: round4(w === 'perDay' ? spend.day : spend.month), limitUsd: limit === undefined ? null : Number(limit.toFixed(2)) };
  };
  if (liveRun?.state === 'BLOCKED_BUDGET_EXCEEDED') return { standing: 'exhausted', window: 'blocked', ...shown() };
  const standing = checkStanding({ limits, spend, selectedModelIsZeroPrice: isActiveAgentModelZeroPrice(state, agent.id, liveRun?.model) });
  if (standing.inGoodStanding) return { standing: 'ok', window: null, ...shown() };
  return { standing: 'exhausted', window: standing.window, ...shown(standing.window === 'perRun' ? undefined : standing.window) };
}

const round4 = (n: number) => Number(n.toFixed(4));

/** Whether the record reads as stopped (PAUSED or ISOLATED with no live run), so its pause origin is worth reading. */
/** The agent's live run when it has one at a time. RT9: with several, a row about the agent belongs to none of them. */
const onlyRun = (state: FactoryState, agentId: string): Run | undefined => (runsSideBySide(state.policies, agentId) ? undefined : activeRun(state, agentId));

/** RT9: what an agent that runs jobs side by side is doing, by team. */
function jobsByTeam(state: FactoryState, agentId: string): Array<{ teamId: string | null; running: number; waiting: number }> {
  const by = new Map<string | null, { teamId: string | null; running: number; waiting: number }>();
  for (const r of state.runs.list({ agentId, active: true })) {
    const key = r.teamId ?? null;
    const row = by.get(key) ?? { teamId: key, running: 0, waiting: 0 };
    row[r.state === 'QUEUED' ? 'waiting' : 'running'] += 1;
    by.set(key, row);
  }
  return [...by.values()].sort((a, b) => (a.teamId ?? '').localeCompare(b.teamId ?? ''));
}

const readsStopped = (state: FactoryState, a: AgentRecord) => (a.state === 'PAUSED' || a.state === 'ISOLATED') && !activeRun(state, a.id);

/**
 * #1332: enrich a whole list with one ledger pass for the pause origins of its stopped agents, instead of one ledger
 * scan per stopped agent on every fleet poll. No stopped agent: no ledger read at all.
 */
export function enrichAgents(state: FactoryState, agents: AgentRecord[]) {
  const stopped = new Set(agents.filter((a) => readsStopped(state, a)).map((a) => a.id));
  const origins = stopped.size > 0 ? pauseOrigins(state.ledger.query(), stopped, SYSTEM.health) : new Map<string, PauseOrigin>();
  return agents.map((a) => enrichAgent(state, a, origins));
}

/** `origins`: pause origins already read for a list (see enrichAgents); without it a stopped agent reads its own rows. */
export function enrichAgent(state: FactoryState, a: AgentRecord, origins?: ReadonlyMap<string, PauseOrigin>) {
  const { accountableLead: _storedLead, ...baseAgent } = a;
  const kind = effectiveAgentKind(a);
  const resolvedLead = kind === 'team' ? accountableLeadOf(state, a.id, a) : undefined;
  const activeOwnerPrincipalId = kind === 'personal' ? (activePersonalOwnerOf(state, a.id) ?? null) : undefined;
  const s = state.spend.get(a.id, undefined);
  const pol = state.policies.get(a.id);
  const activeR = activeRun(state, a.id);
  const isBuiltin = Boolean(a.isBuiltin || a.category === 'builtin' || SYSTEM_SERVICE_IDS.has(a.id));
  const category: AgentCategory = isBuiltin ? 'builtin' : (a.category ?? 'user');
  const budget = agentBudgetStanding(state, a, activeR);
  return {
    ...baseAgent,
    kind,
    ...(resolvedLead ? { accountableLead: resolvedLead } : {}),
    ...(activeOwnerPrincipalId !== undefined ? { activeOwnerPrincipalId } : {}),
    category,
    isBuiltin,
    budgetExempt: isBuiltin || isHouseStaff(a.id),
    // X1207: house staff show their fixed privilege set and that no budget applies.
    ...(isHouseStaff(a.id) ? { houseStaff: true, houseStaffPrivileges: [...houseStaffPrivileges(a.id)], houseStaffNote: HOUSE_STAFF_FIXED_REASON } : {}),
    version: (a as any).version || '1.0.0',
    state: activeR ? 'RUNNING' : a.state,
    /** A run is live now (GAP-176): what gatekeeper-ingress presence follows, never the stored `state`. */
    liveRun: Boolean(activeR),
    currentSpendUsd: Number((s?.day ?? 0).toFixed(4)),
    currentSpendMonthlyUsd: Number((s?.month ?? 0).toFixed(4)),
    spendLimitUsd: isBuiltin || isHouseStaff(a.id) ? null : Number((pol?.budgetUsd?.perDay ?? 0).toFixed(2)),
    spendLimitMonthlyUsd: isBuiltin || isHouseStaff(a.id) ? null : Number((pol?.budgetUsd?.perMonth ?? 0).toFixed(2)),
    budgetUsd: isBuiltin || isHouseStaff(a.id) ? undefined : pol?.budgetUsd,
    lastRunId: activeR?.runId,
    ...(runsSideBySide(state.policies, a.id) ? { teams: pol?.teams ?? [], jobs: jobsByTeam(state, a.id) } : {}),
    domain: (a as any).domain || (isBuiltin ? 'Platform Infrastructure' : 'Autonomous Operations'),
    mindPrefix: a.memoryPrefix ? `s3://beercanlabs-minds/${a.memoryPrefix}/` : `s3://beercanlabs-minds/${a.id}/`,
    sqliteSizeKb: (a as any).sqliteSizeKb ?? 0,
    model: pol?.currentModel !== undefined ? pol.currentModel : ((a as any).model ?? null),
    /** Computed budget standing (never stored): `exhausted` means a wake is refused with 402 until the budget is raised. */
    budget,
    /** #638: where this agent is in the Overworld, computed once here so heads render it and keep no rule table of their own. */
    placement: placementOfAgent(a.id, a.state, activeR?.state, budget.standing === 'exhausted'),
    /** #1332: for a stopped agent, whether the crash-loop watchdog or an operator stopped it (from the ledger). */
    ...(!activeR && (a.state === 'PAUSED' || a.state === 'ISOLATED')
      ? withPausedBy(origins ? origins.get(a.id) : pauseOrigin(state.ledger.query({ agent: a.id }), SYSTEM.health))
      : {}),
  };
}

function withPausedBy(origin: PauseOrigin | undefined): { pausedBy?: PauseOrigin['by']; pausedAt?: string } {
  if (!origin) return {};
  return { pausedBy: origin.by, ...(origin.at ? { pausedAt: origin.at } : {}) };
}


/** A requested run model must be a model id (REST and MCP wake share this check, E4.1). */
export function badRunModel(model: unknown): string | undefined {
  if (model !== undefined && (typeof model !== 'string' || !/^[\w.:@/-]{1,128}$/.test(model))) return 'model must be a model id';
  return undefined;
}

/**
 * E1.2: the models this factory offers right now (the catalog gatekeeper egress routes by), read fresh on every call so
 * a model removed from the catalog is gone at once. Names only: no endpoints, keys or vendor ids.
 * M5(1): `scope: 'personal'` BYOM models are excluded unless `forAgentId` is a `personal` agent actively owned by `ownerPrincipalId`.
 */
export function approvedModels(state: FactoryState, forAgentId?: string): { models: string[]; default: string | null } {
  const activeOwner = forAgentId ? activePersonalOwnerOf(state, forAgentId) : undefined;
  const allNames = state.modelStore ? state.modelStore.listOffered().map((m) => m.name) : Object.keys(state.modelCatalog ?? {});
  const names = allNames.filter((name) => {
    const entry = catalogEntryOf(state, name);
    if (entry?.credentialMode === 'subscription' && entry.scope === 'personal') {
      return Boolean(activeOwner && entry.ownerPrincipalId === activeOwner);
    }
    return true;
  });
  return { models: [...names].sort(), default: defaultModelOf(state) ?? null };
}

/** Kill-switch only. Waking is createRun. */
/**
 * Lets a run that was flagged BLOCKED_BUDGET_EXCEEDED go again once the agent is back inside its limits. Every route
 * that can change a budget calls this, so the console's budget field and the policy editor behave the same way.
 */
export function unblockAffordableRuns(state: FactoryState, agentId: string, limits: BudgetLimits | undefined, actor: string) {
  for (const run of state.runs.list({ agentId, active: true })) {
    const selectedModelIsZeroPrice = isActiveAgentModelZeroPrice(state, agentId, run.model);
    if (run.state === 'BLOCKED_BUDGET_EXCEEDED' && checkStanding({ limits, spend: state.spend.get(agentId, run.runId), selectedModelIsZeroPrice }).inGoodStanding) {
      unblockRun(state, run.runId, 'BLOCKED_BUDGET_EXCEEDED', actor);
    }
  }
  try {
    state.onBudgetChanged?.(agentId);
  } catch (err) {
    console.error(`[control-plane] budget hook for ${agentId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}


export type VendorTarget = { upstream: string; adapter: string; discoveryPath?: string; secretName: string };

/** The conversation a turn belongs to; where the head gives no reply address, everything one person says is one conversation. */
const turnConversation = (input: unknown, actor: string): string => conversationOf(input, actor) ?? `person:${actor.toLowerCase()}`;

/**
 * Hands a turn to the agent (GAP-176, §6.15): to its live run's mailbox, or, with no run to hand it to (live or queued),
 * by waking it through the one wake path, so it is never parked in a mailbox nobody reads.
 */
async function handOff(
  state: FactoryState,
  agent: AgentRecord,
  actor: string,
  payload: unknown,
  opts: { requestedBy?: { provider: string; id: string }; caller?: AuthenticatedCaller; factoryKind?: 'conversation-request'; teamId?: string },
): Promise<{ status: number; body: Record<string, unknown> }> {
  // `factoryKind` is the factory's alone (RT1): whatever the sender wrote is removed, and only a request built here carries it.
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const own = { ...(payload as Record<string, unknown>) };
    delete own.factoryKind;
    if (opts.factoryKind) own.factoryKind = opts.factoryKind;
    payload = own;
  }
  // RT9: a message for one team never enters another team's run, and an agent that runs jobs side by side is given it in
  // the run of the same conversation, if there is one.
  const sideBySide = runsSideBySide(state.policies, agent.id);
  const conversation = turnConversation(payload, opts.caller?.actor ?? actor);
  const lane = sideBySide ? laneOf(opts.teamId, conversation) : undefined;
  const active = state.runs.list({ agentId: agent.id, active: true }).filter((r) => r.teamId === opts.teamId && (!sideBySide || r.lane === lane));
  // A shared-runtime agent (created from a configuration) with no warm-down reads its input once and finishes: it never polls
  // `/mailbox`, whatever started it. A webhook or agent-wake run is that kind of run (Flow's GitHub events and hand-offs), so a
  // person's turn parked in one is silently dropped (Flow, Dec 7). Like a scheduled run, it never takes an interactive turn.
  const singleShotRuntime = agent.createdFrom === 'configuration' && !(agent.warmDownSeconds && agent.warmDownSeconds > 0);
  const isBackgroundRun = (t?: string) => t === 'schedule' || t === 'cron' || t === 'smoke' || (singleShotRuntime && (t === 'webhook' || t === 'agent'));
  // #345: background single-turn runs (`schedule`, `cron`, `smoke`) never poll `/mailbox`; never hand interactive turns into them.
  const conversationalActive = active.filter((r) => !isBackgroundRun(r.trigger));
  const payloadTurnId =
    payload && typeof payload === 'object' && !Array.isArray(payload) && typeof (payload as Record<string, unknown>).turnId === 'string'
      ? ((payload as Record<string, unknown>).turnId as string)
      : undefined;
  // #345: only deliver follow-ups to a QUEUED conversational run's mailbox when the agent has warm-down enabled (so it will poll /mailbox);
  // single-shot conversational agents (warmDownSeconds <= 0) only accept mailbox deliveries while live, and otherwise queue a dedicated run.
  // A configuration agent with no stay-awake window reads the first request and exits; it never polls /mailbox. A follow-up that
  // arrives while that run is still starting is parked and emptied when the run ends. Give that request its own run, the same way
  // a request that arrives while the first run is still queued already does.
  const hasWarmDown = Boolean(agent.warmDownSeconds && agent.warmDownSeconds > 0);
  const handoffTargets = singleShotRuntime
    ? conversationalActive.filter((r) => r.state !== 'QUEUED' && r.state !== 'STARTING')
    : hasWarmDown
      ? conversationalActive
      : conversationalActive.filter((r) => r.state !== 'QUEUED');
  // E12 item 4: a run's roles are those of the person it was started for. A message from a person whose roles deny a
  // skill route must not be handled inside someone else's run, where it would have that person's reach. It waits.
  if (handoffTargets.length > 0) {
    const senderRequester = opts.requestedBy
      ? ({ kind: 'identity' as const, provider: opts.requestedBy.provider, id: opts.requestedBy.id })
      : ({ kind: 'principal' as const, actor: opts.caller?.actor ?? actor });
    const sender = accessForRequester(state, agent, senderRequester, false, opts.caller?.roles);
    const sameAsRun = handoffTargets.every((r) => requestersEqual(requesterOfRun(state, r), senderRequester));
    if (hasDeniedRoute(sender) && !sameAsRun) {
      state.ledger.append({ timestamp: new Date().toISOString(), agentId: agent.id, type: 'action', action: 'HANDOFF_REFUSED_BUSY_FOR_ANOTHER_PERSON', actor });
      return { status: 409, body: { error: 'busy_with_another_person', message: 'the agent is working for someone else; try again in a moment' } };
    }
  }
  if (handoffTargets.length === 0) {
    const out = await createRun(state, agent.id, {
      actor,
      trigger: 'conversation',
      input: payload,
      ...(opts.requestedBy ? { requestedBy: opts.requestedBy } : {}),
      ...(opts.caller ? { caller: opts.caller } : {}),
      ...(opts.factoryKind ? { factoryKind: opts.factoryKind } : {}),
      ...(opts.teamId ? { teamId: opts.teamId } : {}),
      ...(lane ? { lane } : {}),
      factoryTurn: true,
    });
    if (out.status >= 300) return { status: out.status, body: out.body as Record<string, unknown> };
    const woke = out.body as { runId: string; trigger?: string; state?: string; error?: string };
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: agent.id,
      runId: woke.runId,
      trigger: woke.trigger ?? 'conversation',
      ...(payloadTurnId ? { turnId: payloadTurnId } : {}),
      type: 'action',
      action: 'CONVERSATION_HANDOFF',
      actor,
      content: payload,
    });
    // RT6: the sender is told that nobody will answer. The platform's own error text stays on the run.
    const notStarted = woke.state === 'FAILED' && woke.error?.startsWith('start failed');
    return { status: 202, body: { ok: true, woke: true, runId: woke.runId, ...(notStarted ? { state: 'FAILED', error: 'start failed' } : {}) } };
  }
  if (!lane) await state.runtime.deliver(agent, payload);
  deliverToMailbox(state, agent.id, payload, handoffTargets[0]);
  const liveCandidate = activeRun(state, agent.id, lane);
  let currentRun = liveCandidate && !isBackgroundRun(liveCandidate.trigger) ? liveCandidate : handoffTargets[0];
  if (currentRun) {
    // GAP-521: once a second person speaks in a run, it is no longer one person's to read. Decided before the caller changes.
    const sender = opts.requestedBy
      ? ({ kind: 'identity' as const, provider: opts.requestedBy.provider, id: opts.requestedBy.id })
      : ({ kind: 'principal' as const, actor: opts.caller?.actor ?? actor });
    if (!(currentRun as StoredRun).sharedByPeople && isAnotherPerson(state, currentRun, sender)) {
      currentRun = state.runs.update(currentRun.runId, { sharedByPeople: true } as Partial<StoredRun>);
    }
    const noInput = currentRun.input === undefined;
    if (noInput) currentRun.input = payload;
    // A verified speaker change on a warm run: this turn's caller is authoritative for
    // the run record too, so later access and tools do not keep the previous speaker.
    if (opts.caller?.actor && currentRun.caller?.actor !== opts.caller.actor) {
      const nextInput =
        currentRun.input && typeof currentRun.input === 'object' && !Array.isArray(currentRun.input)
          ? { ...(currentRun.input as Record<string, unknown>), caller: { ...opts.caller } }
          : currentRun.input;
      currentRun = state.runs.update(currentRun.runId, {
        caller: opts.caller,
        ...(nextInput !== undefined ? { input: nextInput } : {}),
        ...(noInput && currentRun.job ? { job: false } : {}), // its input is this person's message now
      });
    }
    if (currentRun.state !== 'QUEUED') scheduleTimeout(state, currentRun);
    // Warm-run taint protection (§6.9 M2, GAP-210): if a warm run receives a turn from a non-manager, taint it against model changes.
    if (!isSenderManager(state, agent.id, { requestedBy: opts.requestedBy, caller: opts.caller, actor })) {
      if (!state.nonManagerSharedRuns) state.nonManagerSharedRuns = new Set();
      state.nonManagerSharedRuns.add(currentRun.runId);
    }
  }
  state.ledger.append({
    timestamp: new Date().toISOString(),
    agentId: agent.id,
    runId: currentRun?.runId,
    ...(currentRun?.trigger ? { trigger: currentRun.trigger } : {}),
    ...(payloadTurnId ? { turnId: payloadTurnId } : {}),
    type: 'action',
    action: 'CONVERSATION_HANDOFF',
    actor,
    content: payload,
  });
  return {
    status: 202,
    body: {
      ok: true,
      ...(currentRun?.state === 'QUEUED' ? { woke: true } : {}),
      ...(currentRun ? { runId: currentRun.runId } : {}),
    },
  };
}

/** AM2: a console turn the agent may answer, kept for an hour; the oldest are dropped past the cap. */
function rememberConsoleTurn(state: FactoryState, turnId: string, agentId: string, actor: string, extra?: { via?: string; conversationId?: string; frontDoorAgentId?: string }): void {
  if (!state.consoleTurns) state.consoleTurns = new Map();
  const now = Date.now();
  for (const [id, t] of state.consoleTurns) if (now - t.at > CONSOLE_TURN_TTL_MS || state.consoleTurns.size >= CONSOLE_TURNS_KEPT) state.consoleTurns.delete(id);
  state.consoleTurns.set(turnId, { agentId, actor, at: now, ...(extra?.via ? { via: extra.via } : {}), ...(extra?.conversationId ? { conversationId: extra.conversationId } : {}), ...(extra?.frontDoorAgentId ? { frontDoorAgentId: extra.frontDoorAgentId } : {}) });
}

const GROUPED_CONVERSATIONS_KEPT = 20000;

export type TurnAudienceParticipant = { actor: string; agentRoles: string[] };
export type TurnAudience = {
  kind: 'direct' | 'group';
  channel: string;
  complete: boolean;
  participants: TurnAudienceParticipant[];
};

const MAX_AUDIENCE_PARTICIPANTS = 500;

/** #786: resolve verified `{ actor, agentRoles[] }` for every external participant ID in a conversation. */
function resolveAudienceParticipants(
  state: FactoryState,
  agentId: string,
  provider: string | undefined,
  rawIds: unknown[],
): { participants: TurnAudienceParticipant[]; complete: boolean } {
  const allUniqueIds = [
    ...new Set(
      rawIds
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0 && x.trim().length <= 128)
        .map((x) => x.trim()),
    ),
  ];
  const truncated = allUniqueIds.length > MAX_AUDIENCE_PARTICIPANTS;
  const uniqueIds = allUniqueIds.slice(0, MAX_AUDIENCE_PARTICIPANTS);
  if (!provider || provider === 'unknown' || !state.identityLinks) {
    return { participants: [{ actor: 'unlinked', agentRoles: [] }], complete: false };
  }
  const agentRecord = findAgentRecord(state, agentId);
  const agentKind = agentRecord ? effectiveAgentKind(agentRecord) : agentKindOf(state, agentId);
  const owners = ownersOf(state, agentId);
  const selfActor = `agent:${agentId.toLowerCase()}`;
  const seenActors = new Map<string, Set<string>>();
  let hasUnlinked = false;
  let allResolved = !truncated;

  for (const extId of uniqueIds) {
    const link = state.identityLinks.resolveLink(provider, extId);
    if (!link) {
      hasUnlinked = true;
      continue;
    }
    if (link.actor.toLowerCase() === selfActor) continue;
    const grantRes = effectiveGrantsForActor(state, link.actor);
    if (!grantRes.ok) {
      allResolved = false;
      if (!seenActors.has(link.actor)) seenActors.set(link.actor, new Set());
      continue;
    }
    const membership = resolveLinkAgentMembership({
      actor: link.actor,
      agentId,
      agentKind,
      owners,
      ...explicitOwnerAuthField(state, agentId, link.actor),
      ...(state.principals ? { principals: state.principals } : {}),
      grants: grantRes.grants,
      linkAgentRoles: link.agentRoles,
    });
    const roleSet = seenActors.get(membership.actor) ?? new Set<string>();
    for (const r of membership.agentRoles) roleSet.add(r);
    seenActors.set(membership.actor, roleSet);
  }

  const participants: TurnAudienceParticipant[] = [...seenActors.entries()].map(([actor, roles]) => ({
    actor,
    agentRoles: [...roles],
  }));
  if (hasUnlinked) participants.push({ actor: 'unlinked', agentRoles: [] });
  return { participants, complete: allResolved && participants.length > 0 };
}

/**
 * AM2 (#769/#786): who else can read a turn's reply and their verified agent roles, set only by the factory.
 * Console turns are direct and complete for the signed-in caller. Ingress turns are direct only when the ingress
 * signals `audienceKind: 'direct'`; anything else fails closed to `group`, and a conversation that was ever a group
 * never returns to direct. Participant actors and agent roles are resolved strictly from factory identity links and
 * Bouncer/agent-role records—never from sender claims.
 */
function callerVerifiedRoles(caller: { isOwner?: boolean; agentRoles?: readonly string[] } | undefined): string[] {
  const roles = [...(caller?.agentRoles ?? [])];
  if (caller?.isOwner && !roles.some((r) => r.toLowerCase() === 'owner')) {
    roles.unshift('Owner');
  }
  return roles;
}

function turnAudience(
  state: FactoryState,
  agentId: string,
  replyTo: { channel: string; channelId?: string } | undefined,
  input: Record<string, unknown>,
  fallbackChannel?: string,
  caller?: { actor?: string; isOwner?: boolean; agentRoles?: readonly string[]; provider?: string },
  isIngress = false,
): TurnAudience {
  if (replyTo?.channel === 'console' && !isIngress) {
    const actor = caller?.actor || 'unlinked';
    const agentRoles = actor === 'unlinked' ? [] : callerVerifiedRoles(caller);
    return { kind: 'direct', channel: 'console', complete: true, participants: [{ actor, agentRoles }] };
  }
  const channel = replyTo?.channel || fallbackChannel || 'unknown';
  let kind: 'direct' | 'group';
  if (!replyTo?.channelId) {
    kind = 'group';
  } else {
    const key = `${agentId}|${replyTo.channel}|${replyTo.channelId}`;
    if (!state.groupedConversations) state.groupedConversations = new Set();
    kind = input.audienceKind === 'direct' ? 'direct' : 'group';
    if (state.groupedConversations.has(key)) kind = 'group';
    else if (kind === 'group') {
      if (state.groupedConversations.size >= GROUPED_CONVERSATIONS_KEPT) {
        const oldest = state.groupedConversations.values().next().value;
        if (oldest !== undefined) state.groupedConversations.delete(oldest);
      }
      state.groupedConversations.add(key);
    }
  }
  const provider =
    replyTo?.channel && replyTo.channel !== 'unknown'
      ? replyTo.channel
      : (fallbackChannel && fallbackChannel !== 'unknown' ? fallbackChannel : caller?.provider);
  if (isIngress && Array.isArray(input.audienceParticipants)) {
    const resolved = resolveAudienceParticipants(state, agentId, provider, input.audienceParticipants);
    return {
      kind,
      channel,
      complete: input.audienceComplete === true && resolved.complete,
      participants: resolved.participants,
    };
  }
  const actor = caller?.actor || 'unlinked';
  const agentRoles = actor === 'unlinked' ? [] : callerVerifiedRoles(caller);
  return { kind, channel, complete: false, participants: [{ actor, agentRoles }] };
}

/** AM2 (#769/#786): a sender never supplies the audience, its participant/role claims, or ingress signals; the factory sets them. */
function stripAudienceFields(copy: Record<string, unknown>): void {
  delete copy.audience;
  delete copy.audienceKind;
  delete copy.direct;
  delete copy.audienceParticipants;
  delete copy.audienceComplete;
  delete copy.participants;
}

/**
 * AM2: where a turn's reply goes. A Discord or Buzz message is answered in its channel; a person conversing directly is answered
 * in the console. Anything else (another ingress) names no address yet.
 */
function replyAddress(
  isIngress: boolean,
  caller: AuthenticatedCaller | undefined,
  input: Record<string, unknown>,
): { channel: string; channelId?: string; threadId?: string; messageId?: string; hop?: number } | undefined {
  if (!isIngress) return { channel: 'console' };
  if (caller?.provider === 'discord' && typeof input.channelId === 'string' && /^\d{1,32}$/.test(input.channelId)) return { channel: 'discord', channelId: input.channelId };
  if (caller?.provider === 'buzz' && typeof input.channelId === 'string' && /^[\w.'-]{1,128}$/.test(input.channelId)) {
    return {
      channel: 'buzz',
      channelId: input.channelId,
      ...(typeof input.threadId === 'string' && /^[0-9a-f]{64}$/i.test(input.threadId) ? { threadId: input.threadId.toLowerCase() } : {}),
      ...(typeof input.messageId === 'string' && /^[0-9a-f]{64}$/i.test(input.messageId) ? { messageId: input.messageId.toLowerCase() } : {}),
      ...(typeof input.hop === 'number' && Number.isInteger(input.hop) && input.hop >= 0 ? { hop: input.hop } : {}),
    };
  }
  return undefined;
}

/**
 * AP3.4: the footnote a text result needs. The gatekeeper-egress records a hash of every final model answer
 * (`MODEL_REPLY`, or `UNGROUNDED_REPLY` when tools were offered and none called); the result is matched by hash.
 */
export function resultFootnote(output: string, runRows: ReadonlyArray<Record<string, unknown>>): '[no tools called]' | '[no model or tools used]' | undefined {
  const text = output.trim();
  // A machine-read result (JSON) is never altered.
  if (/^[[{]/.test(text)) {
    try {
      JSON.parse(text);
      return undefined;
    } catch {
      // not JSON: a text reply
    }
  }
  const sha = createHash('sha256').update(text).digest('hex');
  const match = [...runRows].reverse().find((r) => (r.action === 'MODEL_REPLY' || r.action === 'UNGROUNDED_REPLY') && r.replySha256 === sha);
  if (match) return match.action === 'UNGROUNDED_REPLY' ? '[no tools called]' : undefined;
  // "No model" only when the run used the factory model API and no provider-native route (whose answers are not recorded).
  const modelApi = runRows.some((r) => r.route === 'models');
  const native = runRows.some((r) => r.type === 'llm' && r.route !== 'models');
  return modelApi && !native ? '[no model or tools used]' : undefined;
}

/** The factory default model: configuration (M2, GAP-181), never a value in code. Undefined when none is set. */
/** The house-staff agent id the readiness rows look up, under a neutral name (the id itself is pinned to its admit module). A function, so the admit module's import cycle with this one never reads it early. */
export const admittedManagerId = (): string => FACTORY_MANAGER_ID;

export function defaultModelOf(state: FactoryState): string | undefined {
  return state.modelStore?.getDefault() ?? state.defaultModel;
}

/**
 * Core model selection configuration for an agent (§6.9 M2, TSK-165).
 * Updates approvedModels, currentModel, primaryModel, and secondaryModel, applying deterministic removal transitions.
 */
export async function setAgentModels(
  state: FactoryState,
  agentId: string,
  body: {
    approvedModels?: string[];
    currentModel?: string | null;
    primaryModel?: string | null;
    secondaryModel?: string | null;
    /** M2 (GAP-552): the kinds named change, null clears one, and a kind left out keeps its choice. */
    modelsByWork?: Record<string, string | null> | null;
  },
  actor: string,
  req?: http.IncomingMessage,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const agent = state.agents.get(agentId);
  if (!agent) {
    return { status: 404, body: { error: 'not_found' } };
  }

  const offeredNames = new Set(
    state.modelStore
      ? state.modelStore.listOffered().map((m) => m.name)
      : Object.keys(state.modelCatalog ?? {})
  );
  if (offeredNames.size === 0 && state.defaultModel) {
    offeredNames.add(state.defaultModel);
  }

  if (body.approvedModels !== undefined) {
    if (!Array.isArray(body.approvedModels) || !body.approvedModels.every((m) => typeof m === 'string' && m.length > 0)) {
      return { status: 400, body: { error: 'approvedModels must be an array of non-empty strings' } };
    }
    for (const m of body.approvedModels) {
      if (!offeredNames.has(m)) {
        return { status: 400, body: { error: 'model_not_offered', model: m } };
      }
    }
  }

  for (const slot of ['currentModel', 'primaryModel', 'secondaryModel'] as const) {
    const val = body[slot];
    if (typeof val === 'string') {
      if (!offeredNames.has(val)) {
        return { status: 400, body: { error: 'model_not_offered', model: val } };
      }
    }
  }

  if (body.modelsByWork !== undefined && body.modelsByWork !== null && (typeof body.modelsByWork !== 'object' || Array.isArray(body.modelsByWork))) {
    return { status: 400, body: { error: 'modelsByWork must be an object' } };
  }
  const workModels = Object.values(body.modelsByWork ?? {});
  const notOffered = workModels.find((m) => typeof m === 'string' && m && !offeredNames.has(m));
  if (notOffered) return { status: 400, body: { error: 'model_not_offered', model: notOffered } };

  const byomCheck = checkPersonalByomModelsForAgent(state, agentId, [
    ...(Array.isArray(body.approvedModels) ? body.approvedModels : []),
    body.currentModel,
    body.primaryModel,
    body.secondaryModel,
    ...workModels,
  ]);
  if (!byomCheck.ok) {
    return {
      status: byomCheck.status,
      body: { error: byomCheck.error, model: byomCheck.model, message: byomCheck.message },
    };
  }

  const existing = state.policies.get(agentId);
  let next: AgentPolicy = structuredClone(existing);

  if (body.approvedModels !== undefined) {
    const deduped = [...new Set(body.approvedModels)];
    if (deduped.length === 0) {
      next.models = [];
      delete next.modelsByWork;
      delete next.currentModel;
      delete next.primaryModel;
      delete next.secondaryModel;
    } else if (!next.models || next.models.length === 0) {
      next.models = deduped;
      next.primaryModel = deduped[0];
      next.currentModel = deduped[0];
      delete next.secondaryModel;
    } else {
      const removed = next.models.filter((m) => !deduped.includes(m));
      next = applyModelsRemoval({ ...next, models: next.models }, removed);
      next.models = deduped;
    }
  }

  if (body.primaryModel !== undefined) {
    next.primaryModel = body.primaryModel;
  }
  if (body.secondaryModel !== undefined) {
    if (body.secondaryModel === null) {
      delete next.secondaryModel;
    } else {
      next.secondaryModel = body.secondaryModel;
    }
  }
  if (body.currentModel !== undefined) {
    next.currentModel = body.currentModel;
  }
  if (body.modelsByWork !== undefined) {
    const merged = body.modelsByWork === null ? {} : { ...next.modelsByWork, ...body.modelsByWork };
    next.modelsByWork = Object.fromEntries(Object.entries(merged).filter(([, m]) => m !== null)) as AgentPolicy['modelsByWork'];
  }
  if (body.currentModel === null && next.primaryModel !== null && body.primaryModel === undefined) {
    next.primaryModel = null;
  }
  if (body.primaryModel === null && next.currentModel !== null && body.currentModel === undefined) {
    next.currentModel = null;
  }

  if (next.models?.length) {
    if (next.primaryModel === null && typeof next.currentModel === 'string' && typeof body.primaryModel !== 'string') {
      next.primaryModel = next.currentModel;
    } else if (next.currentModel === null && typeof next.primaryModel === 'string' && typeof body.currentModel !== 'string') {
      next.currentModel = next.primaryModel;
    }
  }

  const checked = validatePolicy(next);
  if (!checked.ok) {
    return { status: 400, body: { error: checked.error } };
  }

  state.policies.set(agentId, checked.policy);
  state.ledger.append({
    timestamp: new Date().toISOString(),
    agentId,
    type: 'action',
    action: 'POLICY_UPDATED',
    actor,
  });
  await recordConfig(state, agentId, {
    actor,
    reason: req ? changeReason(req, 'agent models updated') : 'agent models updated',
  });
  unblockAffordableRuns(state, agentId, effectiveAgentBudgetUsd(state, agent, true), actor);

  const updatedEff = effectiveAgentModels(checked.policy, defaultModelOf(state));
  return {
    status: 200,
    body: {
      agentId,
      ...updatedEff,
      models: enrichedCatalogModelsForNames(state, updatedEff.approvedModels),
      defaultModel: defaultModelOf(state) ?? null,
    },
  };
}

/**
 * Switch model slots for an agent via run token (§6.9 M2, GAP-210, TSK-287).
 * Strictly bounded by approved models (prompt-injection ceiling).
 */
async function applyRunModelSwitch(
  state: FactoryState,
  run: Run,
  body: {
    currentModel?: string | null;
    primaryModel?: string | null;
    secondaryModel?: string | null;
  },
  actor: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const pol = state.policies.get(run.agentId);
  const eff = effectiveAgentModels(pol ?? {}, defaultModelOf(state));
  const approved = eff.approvedModels;
  if (approved.length === 0) {
    return { status: 400, body: { error: 'invalid_model_selection', message: 'No approved models available for agent' } };
  }

  if (body.currentModel === undefined && body.primaryModel === undefined && body.secondaryModel === undefined) {
    return { status: 400, body: { error: 'invalid_model_selection', message: 'At least one model slot must be specified' } };
  }

  if (body.currentModel !== undefined) {
    if (typeof body.currentModel !== 'string' || !body.currentModel.length) {
      return { status: 400, body: { error: 'invalid_model_selection', message: 'currentModel must be a non-empty string' } };
    }
    if (!approved.includes(body.currentModel)) {
      return { status: 400, body: { error: 'invalid_model_selection', message: `currentModel '${body.currentModel}' is not in approved models: ${approved.join(', ')}` } };
    }
  }

  if (body.primaryModel !== undefined) {
    if (typeof body.primaryModel !== 'string' || !body.primaryModel.length) {
      return { status: 400, body: { error: 'invalid_model_selection', message: 'primaryModel must be a non-empty string' } };
    }
    if (!approved.includes(body.primaryModel)) {
      return { status: 400, body: { error: 'invalid_model_selection', message: `primaryModel '${body.primaryModel}' is not in approved models: ${approved.join(', ')}` } };
    }
  }

  if (body.secondaryModel !== undefined && body.secondaryModel !== null) {
    if (typeof body.secondaryModel !== 'string' || !body.secondaryModel.length) {
      return { status: 400, body: { error: 'invalid_model_selection', message: 'secondaryModel must be a non-empty string or null' } };
    }
    if (!approved.includes(body.secondaryModel)) {
      return { status: 400, body: { error: 'invalid_model_selection', message: `secondaryModel '${body.secondaryModel}' is not in approved models: ${approved.join(', ')}` } };
    }
  }

  const runByomCheck = checkPersonalByomModelsForAgent(state, run.agentId, [
    body.currentModel,
    body.primaryModel,
    body.secondaryModel,
  ]);
  if (!runByomCheck.ok) {
    return {
      status: runByomCheck.status,
      body: { error: runByomCheck.error, model: runByomCheck.model, message: runByomCheck.message },
    };
  }

  let next: AgentPolicy = structuredClone(pol ?? {});
  if (!next.models || next.models.length === 0) {
    next.models = [...approved];
  }

  if (body.currentModel !== undefined) {
    next.currentModel = body.currentModel;
  }
  if (body.primaryModel !== undefined) {
    next.primaryModel = body.primaryModel;
  }
  if (body.secondaryModel !== undefined) {
    if (body.secondaryModel === null) {
      delete next.secondaryModel;
    } else {
      next.secondaryModel = body.secondaryModel;
    }
  }

  const checked = validatePolicy(next);
  if (!checked.ok) {
    return { status: 400, body: { error: 'invalid_model_selection', message: checked.error } };
  }

  state.policies.set(run.agentId, checked.policy);

  state.ledger.append({
    timestamp: new Date().toISOString(),
    agentId: run.agentId,
    runId: run.runId,
    type: 'action',
    action: 'MODEL_SWITCHED',
    actor,
    model: checked.policy.currentModel ?? checked.policy.primaryModel,
    requestedModel: eff.currentModel ?? undefined,
    models: checked.policy.models,
  });

  state.ledger.append({
    timestamp: new Date().toISOString(),
    agentId: run.agentId,
    runId: run.runId,
    type: 'action',
    action: 'POLICY_UPDATED',
    actor,
  });

  await recordConfig(state, run.agentId, { actor, reason: 'agent models switched via run token' });

  const targetModel = checked.policy.currentModel ?? checked.policy.primaryModel ?? undefined;
  if (targetModel) {
    run.model = targetModel;
    state.runs.update(run.runId, { model: targetModel });
  }
  (run as any).config = { model: targetModel };

  const updatedEff = effectiveAgentModels(checked.policy, defaultModelOf(state));
  return {
    status: 200,
    body: {
      ok: true,
      agentId: run.agentId,
      ...updatedEff,
      models: agentFacingModelsForNames(state, updatedEff.approvedModels),
      defaultModel: defaultModelOf(state) ?? null,
    },
  };
}

/**
 * Handle run-token model read/switch routes (§6.9 M2, GAP-210, TSK-287).
 * GET/PUT /api/v1/runs/:id/models
 */
async function handleRunModels(state: FactoryState, run: Run, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const canManage = canRunManageModels(state, run);
  const pol = state.policies.get(run.agentId);
  const eff = effectiveAgentModels(pol ?? {}, defaultModelOf(state));

  if (req.method === 'GET') {
    json(res, 200, {
      agentId: run.agentId,
      ...eff,
      models: agentFacingModelsForNames(state, eff.approvedModels),
      defaultModel: defaultModelOf(state) ?? null,
      canManageModels: canManage.allowed,
    });
    return;
  }

  if (req.method === 'PUT') {
    if (!canManage.allowed) {
      state.ledger.append({
        timestamp: new Date().toISOString(),
        agentId: run.agentId,
        runId: run.runId,
        type: 'action',
        action: 'MODEL_SWITCH_DENIED',
        actor: run.actor,
        reason: 'unauthorized_requester',
      });
      json(res, 403, { error: 'requester_unauthorized_for_model_switch' });
      return;
    }

    const body = (await readJson(req)) as Record<string, unknown>;
    if (body.approvedModels !== undefined) {
      json(res, 403, { error: 'approved_models_ceiling', message: 'Run tokens cannot modify approved models' });
      return;
    }

    const out = await applyRunModelSwitch(state, run, body, canManage.actor);
    json(res, out.status, out.body);
    return;
  }
}

/**
 * Handle MCP requests authenticated via run token (§6.9 M2, GAP-210, TSK-287).
 * Exposes get_agent_models and (if canManageModels) set_agent_models scoped to run.agentId.
 */
export async function handleRunMcp(state: FactoryState, payload: Record<string, unknown>, run: Run): Promise<unknown> {
  const id = payload.id ?? 1;
  const method = payload.method;
  if (method === 'initialize') {
    const params = payload.params as { protocolVersion?: string } | undefined;
    const clientVer = typeof params?.protocolVersion === 'string' ? params.protocolVersion : undefined;
    const negotiatedVersion = (clientVer && (SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(clientVer))
      ? clientVer
      : '2025-11-25';
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: negotiatedVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'agent-factory', version: state.version },
      },
    };
  }
  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }
  const canManage = canRunManageModels(state, run);
  if (method === 'tools/list') {
    const tools: Array<{
      name: string;
      title: string;
      description: string;
      inputSchema: Record<string, unknown>;
      annotations: ToolAnnotations;
    }> = [
      {
        name: 'get_agent_models',
        title: 'Get Agent Models',
        description: 'Get the effective and configured model slots and approved models for this agent',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      {
        name: 'list_models',
        title: 'List Models',
        description: 'List the models this factory approves (names only) and the default. With subagent: that helper\'s approved models, the only ones it may be started on',
        inputSchema: { type: 'object', properties: { subagent: { type: 'string' } } },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      {
        name: 'list_subagents',
        title: 'List Subagents',
        description: 'List the helper agents (subagents) this agent may start: id, name, description and each helper\'s approvedModels',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      {
        name: 'spawn_subagent',
        title: 'Spawn Subagent',
        description: 'Start a helper run: an allowed helper id, one of that helper\'s approvedModels (list_subagents) and the task prompt. When the owner chose a model for this agent\'s helpers and that helper may use it, it is used and the one named here is not. Returns the run. When it ends, the factory wakes this agent once (trigger helper-run-ended, input event {parentRunId, helperRunId, subagent, state}). That woken run, or the spawning run, reads the result, and the woken run also its sibling helpers (same parentRunId), with GET /api/v1/runs/:id/subagents/runs/:helperRunId. At most one wake per helper: a helper whose end was read (or that was cancelled) by a job (not a chat turn) that then reports success with its work done wakes nobody, so a run that leaves the rest to the wake must not read the result first. An early wake (siblings still running) must be a cheap no-op. Deploy order: this factory must be live before a skill stops polling for helpers.',
        inputSchema: { type: 'object', properties: { subagent: { type: 'string' }, model: { type: 'string' }, prompt: { type: 'string' } }, required: ['subagent', 'model', 'prompt'] },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      {
        name: 'cancel_subagent_run',
        title: 'Cancel Subagent Run',
        description: 'Stop a helper run this run started (or, in a helper-run-ended wake, a sibling of the helper that ended), so it stops spending. Returns its state; one that already ended is left as it ended. The factory wakes this agent for that helper unless this run is a job (not a chat turn) that then reports success with its work done.',
        inputSchema: { type: 'object', properties: { helperRunId: { type: 'string' } }, required: ['helperRunId'] },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      },
    ];
    if (isOpsAgent(state, run.agentId)) {
      tools.push({
        name: 'set_fleet_ops_state',
        title: 'Set Fleet Ops State',
        description:
          "Report the fleet's deploy state as its ops agent: idle, deploying, prod-testing or rolled-back (only an admin clears rolled-back). Give deploying a deployId; a later run of this agent finishes that deploy with takeover: true and the same deployId once the holding run has ended (an ended holder's deploy reads as deploying until a takeover or an admin clears it). While the fleet is not running, a takeover may only go to idle or rolled-back.",
        inputSchema: {
          type: 'object',
          properties: {
            state: { type: 'string', enum: ['idle', 'deploying', 'prod-testing', 'rolled-back'] },
            reason: { type: 'string' },
            deployId: { type: 'string', pattern: '^[A-Za-z0-9._@#/-]{1,128}$' },
            takeover: { type: 'boolean', enum: [true] },
          },
          required: ['state'],
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      });
    }
    if (canManage.allowed) {
      tools.push({
        name: 'set_agent_models',
        title: 'Set Agent Models',
        description: 'Configure current, primary, and secondary model slots for this agent within approved models',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            currentModel: { type: 'string' },
            primaryModel: { type: 'string' },
            secondaryModel: { type: 'string' },
          },
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      });
    }
    return { jsonrpc: '2.0', id, result: { tools } };
  }
  if (method === 'tools/call') {
    const params = (payload.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
    if (!params || typeof params.name !== 'string' || !params.name.trim()) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Tool name is required and must be a string' } };
    }
    if (params.name === 'list_models') {
      // #332: for a helper, the parent reads that helper's grant, never the whole catalog.
      const sub = (params.arguments ?? {}).subagent;
      if (typeof sub === 'string' && sub) {
        const h = allowedSubagents(state, run.agentId).find((x) => x.id === sub);
        const body = h ? { subagent: sub, models: h.approvedModels } : { error: 'subagent_not_allowed', subagent: sub };
        return redactMcpResponse({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(body) }],
            structuredContent: body,
            ...(h ? {} : { isError: true }),
          },
        }, state.secretValues);
      }
      const body = approvedModels(state, run.agentId);
      return redactMcpResponse({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(body) }],
          structuredContent: body,
        },
      }, state.secretValues);
    }
    if (params.name === 'list_subagents') {
      const body = { subagents: allowedSubagents(state, run.agentId) };
      return redactMcpResponse({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(body) }],
          structuredContent: body,
        },
      }, state.secretValues);
    }
    if (params.name === 'spawn_subagent' || params.name === 'cancel_subagent_run') {
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      const out = params.name === 'spawn_subagent' ? await spawnSubagent(state, run, args) : await cancelHelperRun(state, run, typeof args.helperRunId === 'string' ? args.helperRunId : '');
      const body = { status: out.status, ...out.body };
      return redactMcpResponse({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(body) }],
          structuredContent: body,
          ...(out.status >= 300 ? { isError: true } : {}),
        },
      }, state.secretValues);
    }
    if (params.name === 'get_agent_models') {
      const pol = state.policies.get(run.agentId);
      const eff = effectiveAgentModels(pol ?? {}, defaultModelOf(state));
      const body = {
        agentId: run.agentId,
        ...eff,
        models: agentFacingModelsForNames(state, eff.approvedModels),
        defaultModel: defaultModelOf(state) ?? null,
        canManageModels: canManage.allowed,
      };
      return redactMcpResponse({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify(body),
            },
          ],
          structuredContent: body,
        },
      }, state.secretValues);
    }
    if (params.name === 'set_fleet_ops_state') {
      const out = setFleetOpsState(state, (params.arguments ?? {}) as Record<string, unknown>, run);
      const body = out.body as Record<string, unknown>;
      if (out.status === 403 || out.status === 409) {
        const msg = `${out.status === 403 ? 'forbidden' : 'conflict'}: ${String(body.error ?? 'refused')}`;
        return redactMcpResponse({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: msg }],
            structuredContent: body,
            isError: true,
          },
        }, state.secretValues);
      }
      return redactMcpResponse({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(body) }],
          structuredContent: body,
          ...(out.status >= 400 ? { isError: true } : {}),
        },
      }, state.secretValues);
    }
    if (params.name === 'set_agent_models') {
      if (!canManage.allowed) {
        state.ledger.append({
          timestamp: new Date().toISOString(),
          agentId: run.agentId,
          runId: run.runId,
          type: 'action',
          action: 'MODEL_SWITCH_DENIED',
          actor: run.actor,
          reason: 'unauthorized_requester',
        });
        return redactMcpResponse({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: 'forbidden: run requester is unauthorized for model switch' }],
            structuredContent: { error: 'forbidden', message: 'run requester is unauthorized for model switch' },
            isError: true,
          },
        }, state.secretValues);
      }
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      if (args.approvedModels !== undefined) {
        return redactMcpResponse({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: 'Run tokens cannot modify approved models' }],
            structuredContent: { error: 'invalid_request', message: 'Run tokens cannot modify approved models' },
            isError: true,
          },
        }, state.secretValues);
      }
      const out = await applyRunModelSwitch(state, run, args, canManage.actor);
      if (out.status >= 400) {
        const msg = (out.body.message as string) || (out.body.error as string);
        return redactMcpResponse({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: msg }],
            structuredContent: out.body,
            isError: true,
          },
        }, state.secretValues);
      }
      return redactMcpResponse({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(out.body) }],
          structuredContent: out.body,
        },
      }, state.secretValues);
    }
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32602, message: `Tool "${String(params.name)}" not found or unsupported for run tokens` },
    };
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method ${String(method)}` } };
}

/**
 * Retire a model and take it out of every policy and skill binding that lists it (§6.9 M2, M5, GAP-162, GAP-245).
 * Each changed policy goes through the same record as a policy change: `POLICY_UPDATED` and a configuration version (GAP-181).
 */
export async function retireCatalogModel(
  state: FactoryState,
  modelName: string,
  actor: string,
  opts?: { onBehalfOf?: string; changes?: PolicyChanges },
): Promise<{ retired: false; affectedAgents: []; policiesUpdated: 0 } | { retired: true; affectedAgents: string[]; policiesUpdated: number }> {
  const existing = state.modelStore?.getOffered(modelName);
  if (!state.modelStore?.retire(modelName)) {
    return { retired: false, affectedAgents: [], policiesUpdated: 0 };
  }
  if (state.defaultModel === modelName) state.defaultModel = undefined;
  const affectedAgents: string[] = [];
  for (const agentId of state.policies.ids()) {
    const policy = state.policies.get(agentId);
    const usesModel =
      Boolean(policy.models?.includes(modelName)) ||
      policy.currentModel === modelName ||
      policy.primaryModel === modelName ||
      policy.secondaryModel === modelName;
    if (!usesModel) continue;
    affectedAgents.push(agentId);
    const updated = applyModelsRemoval(policy, [modelName]);
    (opts?.changes ?? state.policies).set(agentId, updated);
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId,
      type: 'action',
      action: 'POLICY_UPDATED',
      actor,
      ...(opts?.onBehalfOf ? { onBehalfOf: opts.onBehalfOf } : {}),
    });
    await recordConfig(state, agentId, { actor, reason: `model ${modelName} retired` });
  }
  clearSkillBindingsForModel(state, modelName, actor);
  syncModelCatalogFromStore(state);
  state.ledger.append({
    action: 'MODEL_RETIRED',
    actor,
    ...(opts?.onBehalfOf ? { onBehalfOf: opts.onBehalfOf } : {}),
    model: modelName,
    ...(existing?.provider ? { provider: existing.provider } : {}),
    ...(existing?.credentialMode ? { credentialMode: existing.credentialMode } : {}),
    ...(existing?.scope ? { scope: existing.scope } : {}),
    ...(existing?.ownerPrincipalId ? { ownerPrincipalId: existing.ownerPrincipalId } : {}),
    ...(existing?.connection ? { connection: existing.connection } : {}),
    ...(existing?.templateId ? { templateId: existing.templateId } : {}),
    affectedAgents,
    timestamp: new Date().toISOString(),
  });
  return { retired: true, affectedAgents, policiesUpdated: affectedAgents.length };
}

export async function retireModel(state: FactoryState, modelName: string, actor: string): Promise<{ retired: false } | { retired: true; affectedAgents: string[] }> {
  const out = await retireCatalogModel(state, modelName, actor);
  if (!out.retired) return { retired: false };
  return { retired: true, affectedAgents: out.affectedAgents };
}

/** Registered ai-provider, else a built-in template. HTTPS only. The secret name is held by the gatekeeper-egress. */
export function vendorTarget(state: FactoryState, vendorId: string): VendorTarget | { error: string; message?: string } {
  let upstream: string | undefined;
  let adapter = 'openAiCompatible';
  let discoveryPath: string | undefined;
  const sys = state.systems?.get(vendorId);
  if (sys && sys.kind === 'ai-provider') {
    upstream = sys.upstream;
    if (sys.aiProvider) {
      adapter = sys.aiProvider.adapter;
      discoveryPath = sys.aiProvider.discoveryPath;
    }
  }
  if (!upstream && AI_PROVIDER_TEMPLATES[vendorId]) {
    const tmpl = AI_PROVIDER_TEMPLATES[vendorId];
    upstream = tmpl.upstream;
    adapter = tmpl.adapter;
    discoveryPath = tmpl.discoveryPath;
  }
  if (!upstream) return { error: 'invalid_request', message: 'vendorId must match a registered ai-provider system or built-in template' };
  try {
    if (new URL(upstream).protocol !== 'https:') return { error: 'invalid_upstream', message: 'upstream must be an https URL' };
  } catch {
    return { error: 'invalid_upstream', message: 'upstream must be a valid URL' };
  }
  const secretName = sys?.credential?.secret
    || AI_PROVIDER_TEMPLATES[vendorId]?.heldSecret
    || platformCredentialName(vendorId);
  return { upstream, adapter, discoveryPath, secretName };
}

/** Adapter key (catalog `provider`) for a registered vendor's adapter type. */
const ADAPTER_KEYS: Record<string, string> = {
  openAiCompatible: 'openai',
  anthropicMessages: 'anthropic',
  // An API-key Gemini vendor uses the direct Gemini adapter, like the built-in one (not Vertex's cloud identity).
  vertexGemini: 'google',
  vertexAnthropic: 'vertex-anthropic',
  bedrockConverse: 'bedrock-converse',
};
/** Built-in vendors (template id -> adapter key); a model admitted for one keeps its adapter's default endpoint. */
const BUILTIN_VENDOR_ADAPTER: Record<string, string> = Object.fromEntries(
  Object.entries(AI_PROVIDER_TEMPLATES).filter(([id]) => id !== 'custom').map(([id, t]) => [id, t.adapterKey]),
);
/** Cloud model services: the gatekeeper-egress's cloud identity, never a vendor key. A vendor never re-routes them. */
const CLOUD_PROVIDERS = new Set(['bedrock-converse', 'vertex-ai', 'vertex-gemini', 'vertex-anthropic']);
/** API-key adapter keys and the built-in vendor each implies when a caller names a provider but no vendor. */
const API_KEY_PROVIDER_VENDOR: Record<string, string> = { openai: 'openai', anthropic: 'anthropic', 'anthropic-messages': 'anthropic', xai: 'xai', gemini: 'gemini', google: 'gemini' };

/**
 * GAP-182: an admitted vendor model takes its provider, endpoint and credential from the vendor itself (the registered
 * system, or a built-in template), never from the caller. Built-in vendors keep their adapter's default endpoint.
 */
function vendorCatalogFields(state: FactoryState, vendorId: string): { provider: string; endpoint?: string; secret: string } | { error: string; message?: string } {
  const target = vendorTarget(state, vendorId);
  if ('error' in target) return target;
  const builtin = BUILTIN_VENDOR_ADAPTER[vendorId];
  return {
    provider: builtin ?? ADAPTER_KEYS[target.adapter] ?? 'openai',
    ...(builtin ? {} : { endpoint: target.upstream }),
    secret: target.secretName,
  };
}

export type AdmitInput = {
  name?: string;
  id?: string;
  vendorId?: string;
  provider?: string;
  endpoint?: string;
  region?: string;
  price?: { inputPerMTok?: number; outputPerMTok?: number; inputPer1M?: number; outputPer1M?: number };
  /** Bedrock Converse service tier (#557); only `bedrock-converse` entries take one, and `price` is that tier's price. */
  serviceTier?: string;
  credentialMode?: 'api-key' | 'subscription';
  connection?: string;
  scope?: 'factory' | 'personal';
};

export function admitSubscriptionCatalogModel(
  state: FactoryState,
  params: {
    name: string;
    provider: string;
    id: string;
    connection: string;
    connectionName?: string;
    templateId: string;
    scope: 'factory' | 'personal';
    ownerPrincipalId?: string;
    price?: Price;
    actor: string;
    onBehalfOf?: string;
  },
): StoredModel {
  if (!state.modelStore) {
    throw new ModelCatalogError(500, 'model_store_not_configured', 'ModelStore is not configured');
  }
  bindModelStoreConnectionResolver(state);
  const model = state.modelStore.admitSubscription({
    name: params.name,
    provider: params.provider,
    id: params.id,
    connection: params.connection,
    templateId: params.templateId,
    scope: params.scope,
    ...(params.ownerPrincipalId ? { ownerPrincipalId: params.ownerPrincipalId } : {}),
    ...(params.price ? { price: params.price } : {}),
    actor: params.actor,
  });
  syncModelCatalogFromStore(state);
  state.ledger.append({
    action: 'MODEL_ADMITTED',
    actor: params.actor,
    ...(params.onBehalfOf ? { onBehalfOf: params.onBehalfOf } : {}),
    model: model.name,
    provider: model.provider,
    credentialMode: 'subscription',
    scope: model.scope,
    ...(model.ownerPrincipalId ? { ownerPrincipalId: model.ownerPrincipalId } : {}),
    connection: model.connection,
    ...(params.connectionName ? { connectionName: params.connectionName } : {}),
    templateId: model.templateId,
    price: model.price,
    timestamp: new Date().toISOString(),
  });
  return model;
}

/** One admission path for REST, MCP and the console (GAP-182). */
export function admitModel(state: FactoryState, input: AdmitInput, actor: string): { ok: true; model: StoredModel } | { ok: false; status: number; error: string; message?: string } {
  if (!state.modelStore) return { ok: false, status: 500, error: 'model_store_not_configured' };
  if (!input.name || !input.id) return { ok: false, status: 400, error: 'invalid_request', message: 'name and id are required' };
  let normalizedPrice: Price | undefined;
  const rawPriceInput = input.price ?? ((input as any).inputPerMTok !== undefined && (input as any).outputPerMTok !== undefined ? { inputPerMTok: parseFloat(String((input as any).inputPerMTok)), outputPerMTok: parseFloat(String((input as any).outputPerMTok)), cacheReadPerMTok: (input as any).cacheReadPerMTok, cacheWritePerMTok: (input as any).cacheWritePerMTok } : undefined);
  if (rawPriceInput !== undefined) {
    const parsedPrice = parseModelPriceInput(rawPriceInput);
    if (!parsedPrice.ok) {
      return { ok: false, status: 400, error: 'invalid_price', message: parsedPrice.error };
    }
    normalizedPrice = storedPrice(parsedPrice.price);
  }
  if (input.serviceTier !== undefined) {
    if (!isServiceTier(input.serviceTier)) {
      return { ok: false, status: 400, error: 'invalid_service_tier', message: `serviceTier must be one of ${SERVICE_TIERS.join(', ')}` };
    }
    if (input.provider !== 'bedrock-converse') {
      return { ok: false, status: 400, error: 'invalid_service_tier', message: 'serviceTier applies only to bedrock-converse models' };
    }
  }
  const cloud = Boolean(input.provider && CLOUD_PROVIDERS.has(input.provider));
  let vendorId = cloud ? undefined : input.vendorId;
  if (!vendorId && input.provider && API_KEY_PROVIDER_VENDOR[input.provider]) {
    // An API-key provider needs a vendor (its credential and host). A custom endpoint must be a registered vendor.
    if (input.endpoint) return { ok: false, status: 400, error: 'vendor_required', message: 'a model on a custom endpoint is admitted through its registered vendor (vendorId)' };
    vendorId = API_KEY_PROVIDER_VENDOR[input.provider];
  }
  let fields: { provider: string; endpoint?: string; secret?: string; region?: string };
  if (vendorId) {
    const v = vendorCatalogFields(state, vendorId);
    if ('error' in v) return { ok: false, status: 400, error: v.error, message: v.message };
    fields = v;
  } else {
    if (!input.provider) return { ok: false, status: 400, error: 'invalid_request', message: 'vendorId or provider is required' };
    // Cloud model services (Bedrock, Vertex) use the gatekeeper-egress's cloud identity, not a key.
    fields = { provider: input.provider, ...(input.region ? { region: input.region } : {}) };
  }
  try {
    const model = state.modelStore.admit({
      name: input.name,
      id: input.id,
      ...fields,
      vendorId: vendorId ?? input.vendorId,
      price: normalizedPrice,
      ...(isServiceTier(input.serviceTier) ? { serviceTier: input.serviceTier } : {}),
      actor,
    });
    syncModelCatalogFromStore(state);
    state.ledger.append({
      action: 'MODEL_ADMITTED',
      actor,
      model: model.name,
      provider: model.provider,
      credentialMode: 'api-key',
      vendorId: model.vendorId,
      price: model.price,
      timestamp: new Date().toISOString(),
    });
    return { ok: true, model };
  } catch (err) {
    if (err instanceof ModelCatalogError) {
      return { ok: false, status: err.status, error: err.code, message: err.message };
    }
    return { ok: false, status: 409, error: 'admission_failed', message: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * GAP-182 repair: every admitted model with a vendor takes its vendor's current provider, endpoint and credential.
 * Run at start (after the built-in vendors are seeded) and whenever a vendor changes. Returns the models re-linked.
 */
export function relinkVendorModels(state: FactoryState): string[] {
  if (!state.modelStore) return [];
  const changed: string[] = [];
  for (const m of state.modelStore.listOffered()) {
    // Cloud model services keep their provider and region; subscription models follow their Keymaster connection.
    if (m.credentialMode === 'subscription' || !m.vendorId || CLOUD_PROVIDERS.has(m.provider)) continue;
    const v = vendorCatalogFields(state, m.vendorId);
    if ('error' in v) continue;
    if (state.modelStore.relinkVendor(m.name, v, false)) changed.push(m.name);
  }
  if (changed.length) {
    state.modelStore.save();
    state.modelCatalog = state.modelStore.toEgressCatalog();
    state.ledger.append({ action: 'MODEL_RELINKED', actor: SYSTEM.policy, models: changed, timestamp: new Date().toISOString() });
  }
  return changed;
}

/**
 * S1: the control plane never reads a provider key. The gatekeeper-egress holds it and calls the vendor.
 * Returns model ids only.
 */
export async function discoverViaEgress(state: FactoryState, target: VendorTarget): Promise<DiscoveredModel[]> {
  const base = state.gatekeeperEgressUrl?.replace(/\/$/, '');
  const token = state.gatekeeperEgressToken;
  if (!base || !token) {
    const err = new Error('vendor discovery is not configured');
    (err as Error & { status?: number }).status = 503;
    throw err;
  }
  const res = await fetch(`${base}/internal/vendor-models`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      upstream: target.upstream,
      adapter: target.adapter,
      discoveryPath: target.discoveryPath,
      secretName: target.secretName,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const body = (await res.json().catch(() => ({}))) as { models?: DiscoveredModel[]; error?: string };
  if (!res.ok || !Array.isArray(body.models)) {
    const err = new Error(body.error === 'credential_unbound' ? 'credential_unbound' : 'discovery_failed');
    (err as Error & { status?: number }).status = res.status === 503 ? 503 : 502;
    throw err;
  }
  return body.models;
}

export function stageDiscovered(state: FactoryState, vendorId: string, discovered: DiscoveredModel[], actor: string): StagedModel[] {
  const staged: StagedModel[] = discovered.map((d) => {
    const ref = resolveModelReference(d.id);
    return {
      vendorId,
      rawId: d.id,
      displayName: d.name ?? d.id,
      discoveredAt: new Date().toISOString(),
      suggestedFriendlyName: ref.friendlyName,
      suggestedPrice: ref.price,
    };
  });
  if (state.modelStore) {
    state.modelStore.stageDiscovered(staged);
    state.modelCatalog = state.modelStore.toEgressCatalog();
  }
  state.ledger.append({
    action: 'MODELS_DISCOVERED',
    actor,
    vendorId,
    count: staged.length,
    timestamp: new Date().toISOString(),
  });
  return staged;
}

/**
 * E9, E4: who may decide what an agent did. The global `admin` role decides any agent's; otherwise the
 * requesting user of the run decides, or, when the run has no requesting user, any owner of the agent. A requester whose
 * Discord id is not linked to a person lets no owner decide. This runs before anything changes, and a caller who may
 * not decide is refused whether or not the approval exists.
 */
/** A configuration change names a person's external identity: only those who may decide it read what it says (CF4). Used by every list. */
/** GAP-259: what a list may filter on; `tool` is an MCP tool call (an approval with no kind). */
export const APPROVAL_KINDS = ['tool', 'held', 'change', 'decision'] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

export function visibleApprovals(state: FactoryState, reader: Principal, all: Approval[]): Approval[] {
  return all.map((raw) => {
    // CF4: the code ties a channel reply to an approval; it is the ingress's, never listed.
    const a: Approval = raw.ask ? { ...raw, ask: { ...raw.ask, code: '' } } : raw;
    if (a.kind === 'held') return heldApprovalView(state, reader, a) as Approval;
    if (a.kind !== 'change' || mayApproveChange(state, reader, a.agentId)) return a;
    // M6(1): a model access request is also the Factory Admins' to read (they decide it).
    if (isModelAccessChange(a) && canManageModels(state, reader)) return a;
    const { change: _hidden, ...rest } = a;
    return rest;
  });
}

export function mayDecide(state: FactoryState, principal: { actor: string; roles: Role[] }, approvalId: string): { ok: true } | { ok: false; required: Role } {
  const grantRes = effectiveGrantsForActor(state, principal.actor);
  if (!grantRes.ok) return { ok: false, required: 'admin' };
  const global = authorize({
    principal,
    privilege: 'approvals.decide',
    ...(grantRes.grants !== undefined ? { resource: { grants: grantRes.grants } } : {}),
  });
  const approval = state.approvals.get(approvalId);
  // CF4: a configuration change is the agent's owners' to decide, or an admin's; the run's requester rule (E9) does not apply,
  // so any owner of the agent may, and a run that is gone changes nothing. No fleet-wide approver role exists (X1203).
  // M6(1): model access is decided by a Factory Admin only, never by the agent's owner.
  if (isModelAccessChange(approval)) return canManageModels(state, principal) ? { ok: true } : { ok: false, required: 'admin' };
  if (approval?.kind === 'change') return mayApproveChange(state, principal, approval.agentId) ? { ok: true } : { ok: false, required: 'admin' };
  if (global.allowed) return { ok: true };
  if (!approval) return { ok: false, required: global.required };
  // S22, D29: a run-time hold is the content side's to clear: the one `content-owner` of a personal agent, or any
  // `member` / `accountable-lead` of a team agent (an admin passed above, acting as a user when `actAs` is set). The old
  // requester and approver paths are gone, so who asked and whether the run still exists do not matter here.
  const scoped = authorize({
    principal,
    privilege: 'approvals.decide',
    resource: {
      agentId: approval.agentId,
      agentKind: agentKindOf(state, approval.agentId),
      owners: ownersOf(state, approval.agentId),
      ...explicitOwnerAuthField(state, approval.agentId, principal.actor),
      ...(grantRes.grants !== undefined ? { grants: grantRes.grants } : {}),
    },
  });
  return scoped.allowed ? { ok: true } : { ok: false, required: scoped.required };
}

export async function decideApproval(
  state: FactoryState,
  id: string,
  decision: unknown,
  principal: Principal,
  notes?: unknown,
  via?: { provider: string; channelId: string },
  capUsd?: unknown,
): Promise<Outcome<unknown>> {
  const actor = principal.actor;
  const grantCheck = effectiveGrantsForActor(state, actor);
  if (!grantCheck.ok) return { status: 503, body: { error: grantCheck.error } };
  const may = mayDecide(state, principal, id);
  if (!may.ok) return { status: 403, body: { error: 'forbidden', required: may.required, requiredRole: may.required } };
  if (decision !== 'approve' && decision !== 'reject') return { status: 400, body: { error: 'decision must be approve or reject' } };
  if (notes !== undefined && notes !== null && (typeof notes !== 'string' || notes.length > 4000)) return { status: 400, body: { error: 'notes must be text, at most 4000 characters' } };
  const note = typeof notes === 'string' && notes.trim() ? notes.trim() : undefined;
  // GAP-259: a cap is set only by approving a decision an agent asked for; anything else that carries one is refused.
  const cap = capUsd === undefined || capUsd === null ? undefined : parseCapUsd(capUsd);
  if (cap === null) return { status: 400, body: { error: 'capUsd must be a non-negative amount in USD' } };
  if (cap !== undefined && (decision !== 'approve' || state.approvals.get(id)?.kind !== 'decision')) {
    return { status: 400, body: { error: 'capUsd is set only when approving a decision hold' } };
  }
  // CF4: a configuration change is decided only by an admin or an owner of that agent, and applied by the factory.
  const pending = state.approvals.get(id);
  if (pending?.kind === 'change' && !isModelAccessChange(pending) && !mayApproveChange(state, principal, pending.agentId)) {
    const reqRole = agentKindOf(state, pending.agentId) === 'team' ? 'accountable-lead' : 'content-owner';
    return { status: 403, body: { error: 'forbidden', required: 'agent-owner', requiredRole: reqRole } };
  }
  sweepExpiredPrivacyChanges(state);
  // GAP-259: a decision hold is decided only by one of its approvers, by their single linked, non-bot GitHub login, which
  // is recorded with the decision; one that needs a cap is never approved without one.
  let githubLogin: string | undefined;
  if (pending?.kind === 'decision' && pending.state === 'pending') {
    const who = holdDecider(state, pending, actor);
    if (!who.ok) return { status: 403, body: { error: 'not_an_approver', message: who.error } };
    githubLogin = who.login;
    if (decision === 'approve' && pending.hold?.requiresCap && cap === undefined) return { status: 400, body: { error: 'cap_required', message: 'this hold is approved with a cap: send capUsd' } };
  }
  const decided = state.approvals.decide(id, decision === 'approve' ? 'approved' : 'rejected', actor, note, cap, githubLogin);
  if (!decided) return { status: 409, body: { error: 'approval not pending' } };
  state.ledger.append({
    timestamp: new Date().toISOString(),
    agentId: decided.agentId,
    runId: decided.runId,
    type: 'action',
    action: decision === 'approve' ? 'APPROVAL_GRANTED' : 'APPROVAL_REJECTED',
    actor,
    approvalId: decided.approvalId,
    mcpName: decided.tool,
    route: decided.route,
    ...(decided.capUsd !== undefined ? { capUsd: decided.capUsd } : {}),
    ...(decided.hold ? { requestId: decided.hold.requestKey } : {}),
    // CF4: decided in a channel: where, as the ingress attested it, written before anything is allowed.
    ...(via ? { requestId: `${via.provider}:${via.channelId}` } : {}),
  });
  // S22, D29: a run-time hold was cleared (approved or rejected): record the specific principal who cleared it.
  // `onBehalfOf` is stamped by the act-as ledger wrapper when an admin acts as a user.
  if (decided.kind !== 'change') {
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: decided.agentId,
      runId: decided.runId,
      type: 'action',
      action: 'HOLD_CLEARED',
      actor,
      approvalId: decided.approvalId,
      mcpName: decided.tool,
      route: decided.route,
      ...(via ? { requestId: `${via.provider}:${via.channelId}` } : {}),
    });
  }
  if (decided.kind === 'change') {
    // The decision is ledgered above before anything is applied. The agent is not told and carries nothing.
    if (decision !== 'approve') {
      ledgerPrivacyRejection(state, decided, actor);
      ledgerModelAccessDenied(state, decided, actor);
      return { status: 200, body: decided };
    }
    // Used up whether or not applying succeeds: an approval the agent was told the id of is never left spendable.
    let applied: { status: number; body: Record<string, unknown> };
    try {
      applied = isModelAccessChange(decided)
        ? applyApprovedModelAccess(state, decided, actor)
        : isPrivacyChange(decided.change)
          ? applyApprovedPrivacyChange(state, decided, actor)
          : applyApprovedChange(state, decided, actor);
    } finally {
      state.approvals.consumeChange(decided.approvalId);
    }
    return { status: 200, body: { ...decided, applied: applied.status === 200, ...(applied.status === 200 ? {} : { reason: applied.body.error }) } };
  }
  if (decided.kind === 'held' || decided.kind === 'decision') {
    // E9, GAP-259: the decision goes to the agent; no run waited for it.
    const delivered = await deliverDecision(state, decided, actor);
    return { status: 200, body: { ...decided, delivered } };
  }
  // A pending configuration change (an agent's role request) or decision never holds a run: only tool and route approvals do.
  if (!state.approvals.list({ state: 'pending', runId: decided.runId }).filter((a) => a.kind !== 'change' && a.kind !== 'decision').length) {
    unblockRun(state, decided.runId, 'BLOCKED_FOR_HUMAN', actor);
  }
  return { status: 200, body: decided };
}

/**
 * E9: tell the agent what was decided about its held request: into the mailbox of its live run, or as the input of a new
 * run. Approved: send the identical request again to release it. Rejected: nothing was sent; `notes` say why.
 */
async function deliverDecision(state: FactoryState, a: Approval, actor: string): Promise<'mailbox' | 'run' | 'not_delivered'> {
  // E12: whatever the decision starts or joins carries the reach of the person whose run asked, never the decider's own.
  // The decider's notes and the held request's path are free text written by people and agents who may be restricted,
  // so they travel only where the receiving run has no more reach than their source.
  // A run the factory started itself (a queue, an event) has no person: that is not "unknown". Only a run whose person
  // should exist but cannot be read (a missing origin, a scheduled run whose schedule is gone) is unplaceable.
  type Who = NonNullable<ReturnType<typeof requesterOfRun>> | 'none' | 'unknown';
  const whoOf = (r: Run | undefined): Who => {
    if (!r) return 'unknown';
    return requesterOfRun(state, r) ?? (r.trigger === 'schedule' ? 'unknown' : 'none');
  };
  const originRun = state.runs.get(a.runId);
  const who = whoOf(originRun);
  const sameRequester = (r: Run | undefined): boolean => {
    const there = whoOf(r);
    if (who === 'unknown' || there === 'unknown') return false;
    if (who === 'none' || there === 'none') return who === there;
    if (who.kind === 'identity') return there.kind === 'identity' && there.provider === who.provider && there.id === who.id;
    if (who.kind === 'principal') return there.kind === 'principal' && there.actor.toLowerCase() === who.actor.toLowerCase();
    return there.kind === who.kind;
  };
  const plain = {
    type: 'approval',
    factoryKind: 'approval' as const,
    approvalId: a.approvalId,
    route: a.route,
    decision: a.state === 'approved' ? 'approved' : 'rejected',
    decidedBy: a.decidedBy,
    decidedAt: a.decidedAt,
    // GAP-259: a decision hold names itself by the agent's own key, never by text a person wrote.
    ...(a.hold ? decisionDelivery(a) : {}),
  };
  const full = {
    ...plain,
    request: a.request ? { method: a.request.method, path: a.request.path } : undefined,
    ...(a.notes ? { notes: a.notes } : {}),
  };
  // RT9: the answer goes back to the team the question came from.
  const sideBySide = runsSideBySide(state.policies, a.agentId);
  const live = sideBySide ? (originRun?.lane ? activeRun(state, a.agentId, originRun.lane) : undefined) : activeRun(state, a.agentId);
  if (live && live.teamId === originRun?.teamId) {
    deliverToMailbox(state, a.agentId, inProjectOf(originRun, live.teamId, sameRequester(live) ? full : plain), live, { job: true });
    return 'mailbox';
  }
  // A person's request stays that person's. An origin that cannot be placed starts a run that holds nothing: a
  // requester no identity link resolves to is restricted to nothing.
  const runActor = typeof who === 'object' && who.kind === 'principal' ? who.actor : actor;
  const forPerson =
    who === 'unknown'
      ? { requestedBy: { provider: 'factory', id: 'unplaceable-origin' } }
      : typeof who === 'object' && who.kind === 'identity'
        ? {
            requestedBy: { provider: who.provider, id: who.id },
            ...(originRun?.caller ? { caller: originRun.caller } : {}),
          }
        : typeof who === 'object' && who.kind === 'principal'
          ? { ...(originRun?.caller ? { caller: originRun.caller } : {}) }
          : {};
  const out = await createRun(state, a.agentId, { actor: runActor, trigger: 'approval', input: inProjectOf(originRun, originRun?.teamId, who === 'unknown' ? plain : full), factoryKind: 'approval', ...(originRun?.teamId ? { teamId: originRun.teamId } : {}), ...(originRun?.lane ? { lane: originRun.lane } : {}), ...forPerson });
  if (out.status < 300) return 'run';
  state.ledger.append({
    timestamp: new Date().toISOString(),
    agentId: a.agentId,
    type: 'action',
    action: 'APPROVAL_DECISION_UNDELIVERED',
    actor,
    approvalId: a.approvalId,
    route: a.route,
  });
  return 'not_delivered';
}

const deliveryLogs = new WeakMap<FactoryState, DeliveryLog>();
const checkStateLogs = new WeakMap<FactoryState, CheckStateLog>();
/** GAP-258: the webhook delivery ids already handled: the factory's own store, or in memory (tests, a bare state). */

function webhookDeliveries(state: FactoryState): DeliveryLog {
  if (state.webhookDeliveries) return state.webhookDeliveries;
  let log = deliveryLogs.get(state);
  if (!log) {
    log = new DeliveryLog();
    deliveryLogs.set(state, log);
  }
  return log;
}

/** #1278: check states already woken. The factory's own store, or in memory (tests, a bare state). */
function checkStateLog(state: FactoryState): CheckStateLog {
  if (state.checkStates) return state.checkStates;
  let log = checkStateLogs.get(state);
  if (!log) {
    log = new CheckStateLog();
    checkStateLogs.set(state, log);
  }
  return log;
}

export function bearerOf(req: http.IncomingMessage): string | undefined {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7).trim() : undefined;
}

/** Authenticate a run token for exactly this run while it is still live. */
const EVENT_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const eventKey = (writer: string, eventId: string) => `${writer}\n${eventId}`;

/** Ledger actions that change a stored credential or a person's grant (K1, K3, K5). */
const CREDENTIAL_CHANGES = new Set([
  'CREDENTIAL_SET', 'CREDENTIAL_ROTATED', 'DISCORD_BOT_SET', 'GITHUB_APP_CREATED', 'GITHUB_APP_LINKED', 'GITHUB_APP_ORGS_CHOSEN',
  'CONNECTION_GRANTED', 'CONNECTION_IMPORTED', 'CONNECTION_PURGED', 'CONNECTION_MARKED_NEEDS_RECONSENT', 'SUBSCRIPTION_CONNECTED', 'SUBSCRIPTION_DISCONNECTED',
]);

/**
 * GAP-520: what the control plane looks up in its own ledger on a busy path: the event ids already stored, and when a
 * credential last changed. Rebuilt once from the ledger's replay, which covers every segment since the start of the
 * month (a week at least), then kept up to date by each append, so a segment sealed meanwhile loses nothing.
 */
type LedgerIndex = { events: Map<string, { agentId: string; type: string; runId?: string; costUsd?: number }>; credentialGeneration: number };
const ledgerIndexes = new WeakMap<LedgerStore, LedgerIndex>();
function ledgerIndexOf(state: FactoryState): LedgerIndex {
  const known = ledgerIndexes.get(state.ledger);
  if (known) return known;
  const index: LedgerIndex = { events: new Map(), credentialGeneration: 0 };
  const add = (row: ChainedEvent) => {
    if (row.eventId && row.actor) index.events.set(eventKey(row.actor, row.eventId), { agentId: row.agentId, type: row.type, runId: row.runId, costUsd: row.costUsd });
    // A time, not a position: positions start again after a recovery.
    if (row.action && CREDENTIAL_CHANGES.has(row.action)) index.credentialGeneration = Math.max(index.credentialGeneration + 1, Date.parse(row.timestamp) || 0);
  };
  for (const row of state.ledger.replay()) add(row);
  const append = state.ledger.append.bind(state.ledger);
  state.ledger.append = (event) => {
    const row = append(event);
    add(row);
    return row;
  };
  ledgerIndexes.set(state.ledger, index);
  return index;
}

/** The `Idempotency-Key` header: undefined when absent, null when malformed. */
function idempotencyKeyOf(req: http.IncomingMessage): string | null | undefined {
  const raw = req.headers['idempotency-key'];
  if (raw === undefined) return undefined;
  return typeof raw === 'string' && EVENT_ID.test(raw) ? raw : null;
}

export async function authenticateRun(req: http.IncomingMessage, res: http.ServerResponse, state: FactoryState, runId: string) {
  const isResultPost = (req.url?.includes('/result') || false) && req.method === 'POST';
  const retryKey = isResultPost ? idempotencyKeyOf(req) : undefined;
  const verdict = await verifyRun({
    tokens: state.runTokens,
    token: bearerOf(req),
    runId,
    runOf: (id) => state.runs.get(id),
    ended: (r) => isTerminal(r.state),
    // A timed-out run may still post its result, and a result sent again with its own key is acknowledged (GAP-520).
    endedOk: (r) => isResultPost && (r.state === 'TIMED_OUT' || (typeof retryKey === 'string' && (r as StoredRun).resultKey === retryKey)),
  });
  if (verdict.kind !== 'ok') {
    json(res, 401, { error: 'invalid_run_token' });
    return null;
  }
  requestAuthMethod.set(req, 'run-token');
  requestLogActor.set(req, `agent:${verdict.run.agentId}`);
  return verdict.run;
}

export function getKeymaster(state: FactoryState): Keymaster {
  if (!state.keymaster) {
    state.keymaster = new Keymaster({
      approvals: state.approvals,
      ledger: state.ledger,
      providers: state.providers,
      secretValues: state.secretValues,
      getAgent: (agentId: string) => state.agents.get(agentId),
      getRun: (runId: string) => state.runs.get(runId),
    });
  }
  return state.keymaster;
}

import { UI_HTML } from './ui.js';
import { getOpenApiDocument, getMcpSchemaCatalog, matchRoute } from './route-registry.js';

export function createFactoryServer(state: FactoryState): http.Server {
  // Opt-in outbound HTTPS proxy (FACTORY_OUTBOUND_HTTPS_PROXY). Unset: nothing happens. Malformed: start-up fails here.
  installOutboundProxy();
  // A2: a malformed FACTORY_TRUSTED_PROXY_COUNT stops start-up here, not a request later.
  trustedProxyCountFromEnv();
  // GAP-412: an already-admitted Chuck is missing from stored handoff and setup grants after an upgrade.
  syncAdmittedFinleyOnStart(state);
  // GAP-416: an already-admitted Chuck can still hold a shipped soul that never tells him to read budgets, approvers, and roles.
  void refreshAdmittedFinleySoulOnStart(state).catch((err) => console.error(`[control-plane] Chuck Finley soul not refreshed: ${err instanceof Error ? err.message : String(err)}`));
  // GAP-413: an already-admitted Manager can still hold an older shipped soul after an upgrade.
  void refreshAdmittedManagerSoulOnStart(state).catch((err) => console.error(`[control-plane] Manager soul not refreshed: ${err instanceof Error ? err.message : String(err)}`));
  wireGrantStoreKindLookup(state);
  tapActAsLedger(state);
  wireSubscriptionRuntime(state);
  // #481: a helper's end wakes its parent agent (and the wakes a previous control plane owed are finished).
  wireHelperWakes(state);
  // E4 (GAP-529): the first refusal in a budget period raises that period's alert.
  wireBudgetAlerts(state, (agentId, runId) => {
    const agent = state.agents.get(agentId);
    const standing = checkStanding({ limits: effectiveAgentBudgetUsd(state, agent, runId !== undefined), spend: state.spend.get(agentId, runId) });
    return standing.inGoodStanding ? undefined : standing.window;
  });
  // RT9: an admin is told before the cloud account or a model provider runs out of room.
  wireCapacityWarnings(state);
  // #487: a deploy whose holding run has ended releases its lock. Once here, and again only when a run ends. No timer.
  wireDeployLockRelease(state);
  // #493: finish a fleet-resumed fan-out a previous control plane did not.
  void resumeFleetWakes(state).catch((err) => console.warn('[control-plane] could not resume fleet-resumed wakes:', err));
  // SK1: copy registered packages still only on the local volume into the configured store, then follow in-flight checks.
  void backfillMissingSkillPackages(state).catch((err) => console.warn('[control-plane] could not backfill skill packages:', err));
  void resumeSkillChecks(state).catch((err) => console.warn('[control-plane] could not resume skill checks:', err));
  const discoveryTimer =
    state.subscriptionDiscoveryIntervalMs !== undefined || (state.gatekeeperEgressUrl && state.gatekeeperEgressToken)
      ? startSubscriptionDiscoveryTimer(state, state.subscriptionDiscoveryIntervalMs)
      : undefined;
  const server = http.createServer(async (req, res) => {
    if (state.authRequestLog || state.legacyCredentialUse) attachAuthRequestLog(state, req, res, state.authRequestLog);
    await dispatchControlPlaneHttp(state, req, res);
  });
  if (discoveryTimer) {
    server.on('close', () => clearInterval(discoveryTimer));
  }
  return server;
}

/**
 * Front-door Phase 0 (docs/design/front-door-auth.md §7): when the response finishes, log one structured line naming
 * how this external request authenticated. Only method, path (no query), status, verified actor and non-secret key ids
 * are written; never a header, cookie, token or body. In-process MCP sub-requests are not logged separately: the outer
 * POST /mcp line already names the caller and its method.
 */
export function attachAuthRequestLog(
  state: FactoryState,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sink?: (entry: AuthRequestLogEntry) => void,
): void {
  const startedAt = Date.now();
  res.once('finish', () => {
    try {
      const run = requestRun.get(req);
      const actor =
        requestBasePrincipal.get(req)?.actor ?? requestApiKey.get(req)?.owner ?? requestAccessJwt.get(req)?.sub ?? requestLogActor.get(req) ?? (run ? `agent:${run.agentId}` : undefined);
      const entry = buildAuthRequestLogEntry(req, res.statusCode, startedAt, actor);
      state.legacyCredentialUse?.note(entry, state.ledger);
      sink?.(entry);
    } catch {
      // Logging never breaks a request.
    }
  });
}

/**
 * Requests the control plane builds for itself (MCP tool calls run the REST route in process). They never crossed the
 * network, so they carry no Host header and must skip the FACTORY_ALLOWED_HOSTS check; every request off a socket is
 * never in this set and is still checked.
 */
export const inProcessRequests = new WeakSet<http.IncomingMessage>();

let hostAllowed: ((host: string | undefined) => boolean) | undefined;
let hostAllowedFor: string | undefined;

export async function dispatchControlPlaneHttp(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  // Private network: reject a Host this deployment did not name (FACTORY_ALLOWED_HOSTS) before any routing.
  if (hostAllowedFor !== process.env.FACTORY_ALLOWED_HOSTS || !hostAllowed) {
    hostAllowedFor = process.env.FACTORY_ALLOWED_HOSTS;
    hostAllowed = hostAllowlist(hostAllowedFor);
  }
  if (!inProcessRequests.has(req) && !hostAllowed(req.headers.host)) {
    json(res, 404, { error: 'not found' });
    return;
  }
  const elsewhere = () => json(res, 503, { error: 'not_the_writer', message: 'another instance of the control plane is serving now; try again' });
  if (state.mayServe && !state.mayServe()) return elsewhere();
  try {
    if (await forwardIngressHook(state.gatekeeperIngressUrl, req, res)) return;
    await route(state, req, res);
  } catch (err) {
    const status = (err as { status?: number }).status ?? 400;
    if (err instanceof LedgerFencedError && !res.headersSent) return elsewhere();
    // R2: a change to a damaged state file is refused. The path stays in the log.
    if (err instanceof StateFileDamagedError && !res.headersSent) {
      console.error(`[control-plane] ${err.message}`);
      return json(res, 503, { error: err.code, message: 'A state file on disk cannot be read, so it was kept and changes are refused until an operator repairs it and restarts the factory.' });
    }
    if (!res.headersSent) json(res, status, { error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * Reload sessions only when this request can see one. A cookie covers sign-out. Account routes and
 * revoke-all can name another person's sessions without carrying that person's cookie.
 */
function sessionReloadNeeded(req: http.IncomingMessage, path: string): boolean {
  if (cookieValue(req, SESSION_COOKIE)) return true;
  if (path.startsWith('/api/v1/account/')) return true;
  return req.method === 'POST' && /^\/api\/v1\/principals\/[^/]+\/(?:revoke-access|retire)$/.test(path);
}

/** RFC 9728: an unauthenticated `/api/v1/*` 401 points clients at the API protected-resource document. */
function advertiseApiProtectedResource(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): void {
  if (path !== '/api/v1' && !path.startsWith('/api/v1/')) return;
  const writeHead = res.writeHead.bind(res) as (
    statusCode: number,
    reason?: string | http.OutgoingHttpHeaders,
    headers?: http.OutgoingHttpHeaders,
  ) => http.ServerResponse;
  res.writeHead = ((statusCode: number, reason?: string | http.OutgoingHttpHeaders, headers?: http.OutgoingHttpHeaders) => {
    if (statusCode === 401 && res.getHeader('www-authenticate') === undefined) {
      res.setHeader('www-authenticate', wwwAuthenticateResourceMetadata(getOAuthIssuer(state, req), 'api'));
    }
    return typeof reason === 'string' ? writeHead(statusCode, reason, headers) : writeHead(statusCode, reason);
  }) as typeof res.writeHead;
}

/**
 * GAP-327 / TSK-416: CORS for browser heads on the factory's own hosts (FACTORY_LOGIN_ALLOWED_ORIGINS, e.g.
 * https://factory.example.com) calling the neck (api.) with a Bearer token. Credentials are never allowed
 * cross-origin, so the session cookie stays on its own host. An origin in state.corsDeniedOrigins is never granted.
 */
export function corsAllowedOrigin(state: FactoryState, req: http.IncomingMessage): string | undefined {
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || !origin.startsWith('https://')) return undefined;
  if ((state.corsDeniedOrigins ?? []).includes(origin)) return undefined;
  return (state.loginAllowedOrigins ?? []).includes(origin) ? origin : undefined;
}

export const CORS_ALLOW_METHODS = 'GET, POST, PUT, PATCH, DELETE';
export const CORS_ALLOW_HEADERS = 'authorization, content-type, accept';

/** Adds CORS headers for an allowed origin and answers its preflight. Returns true when the request is finished. */
export function applyCors(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): boolean {
  if (!path.startsWith('/api/v1/')) return false;
  const preflight = req.method === 'OPTIONS' && typeof req.headers['access-control-request-method'] === 'string';
  const origin = corsAllowedOrigin(state, req);
  if (!origin) return false;
  res.setHeader('access-control-allow-origin', origin);
  res.setHeader('vary', 'Origin');
  if (!preflight) return false;
  res.writeHead(204, {
    'access-control-allow-methods': CORS_ALLOW_METHODS,
    'access-control-allow-headers': CORS_ALLOW_HEADERS,
    'access-control-max-age': '600',
    'cache-control': 'no-store',
  });
  res.end();
  return true;
}

async function route(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse) {
  const path = (req.url ?? '/').split('?')[0];
  if (applyCors(state, req, res, path)) return;
  advertiseApiProtectedResource(state, req, res, path);
  // Probes stay up when the session store cannot be read. Other routes reload sessions only when they use one.
  const probe = path === '/healthz' || path === '/api/v1/health' || path === '/' || path === '/metrics';
  if (!probe && sessionReloadNeeded(req, path)) {
    try {
      await state.sessions?.reload();
    } catch {
      json(res, 503, { error: 'auth_store_unavailable', message: 'Sign-in state could not be read' });
      return;
    }
  }
  if (!(await verifyApiKeyBeforeRouting(state, req, res))) return;
  wireGrantStoreKindLookup(state);
  tapActAsLedger(state);
  wireSubscriptionRuntime(state);
  const actAsCheck = await enforceActAsHeader(state, req, res);
  if (!actAsCheck.ok) return;
  if (actAsCheck.ctx) {
    return actAsStorage.run(actAsCheck.ctx, () => routeInner(state, req, res));
  }
  return routeInner(state, req, res);
}

/** S5: keys verified for this request (set before routing, read by identify). */
export const requestApiKey = new WeakMap<http.IncomingMessage, ApiKeyRecord>();

/**
 * Attribute an MCP request to its authenticated OAuth client id (verified JWT first, then verified API key),
 * falling back to the unverified header or `'direct'` only when no verified client id is present.
 */
export function extractMcpClientId(r: http.IncomingMessage): string {
  const jwtClientId = requestAccessJwt.get(r)?.clientId;
  if (jwtClientId) {
    return jwtClientId;
  }
  const apiKey = requestApiKey.get(r);
  if (apiKey?.oauthClientId) {
    return apiKey.oauthClientId;
  }
  if (apiKey?.deviceFamily?.startsWith('mcp:')) {
    const fromFamily = apiKey.deviceFamily.slice(4).trim();
    if (/^[a-zA-Z0-9._-]{1,64}$/.test(fromFamily)) return fromFamily;
  }
  const fromHeader = r.headers['x-mcp-client-id'];
  if (typeof fromHeader === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(fromHeader.trim())) {
    return fromHeader.trim();
  }
  return 'direct';
}

/**
 * S5 / D-5: one resource-server verifier for `/api/v1/*` and `/mcp` (Slice 5, #566).
 * Legacy `fk_` / `fk_at_` keys and factory access JWTs are checked here; the Bouncer decides the call.
 */
export async function verifyApiKeyBeforeRouting(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
  return verifyResourceRequest(state, req, res);
}

async function refuseHouseStaffRunRoute(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  if (!req.headers.authorization?.startsWith('Bearer ') || !state.runTokens) return false;
  const route = matchRoute(req.method ?? 'GET', path);
  if (!route || route.exception !== 'run-token') return false;
  const verdict = await verifyRun({ tokens: state.runTokens, token: bearerOf(req), runOf: (id) => state.runs.get(id), ended: () => false });
  const claims = verdict.kind === 'ok' ? verdict.claims : undefined;
  if (!claims || !isHouseStaff(claims.agentId) || houseStaffMayCallRunOperation(claims.agentId, route.operationId)) return false;
  const houseId = claims.agentId.toLowerCase();
  state.ledger.append({
    timestamp: new Date().toISOString(),
    agentId: houseId,
    type: 'action',
    action: 'AUTHZ_DENIED',
    actor: `agent:${houseId}`,
    reason: `outside_house_staff_job_${route.operationId}`,
    scope: { kind: 'agent', id: houseId },
  });
  json(res, 403, { error: 'outside_house_staff_job', operation: route.operationId, message: HOUSE_STAFF_FIXED_REASON });
  return true;
}

async function routeInner(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse) {
  const path = (req.url ?? '/').split('?')[0];
  const started = Number(process.env.FACTORY_STARTED_AT ?? Date.now());

  // X1207: a house-staff run reaches only the run-scoped routes of its own job. Run-scoped routes do not call
  // requirePrivilege, so the declared set is enforced here, once, for every route that is guarded by a run token.
  if (await refuseHouseStaffRunRoute(state, req, res, path)) return;

  if (await handleAsDiscoveryRoutes(state, req, res, path)) return;
  if (await handleLegacyCredentialRoutes(state, req, res, path)) return;
  if (await handleMcpOAuthRoutes(state, req, res, path)) return;
  if (await handleAccountSessionRoutes(state, req, res, path)) return;

  if ((path === '/login' || path.startsWith('/api/v1/auth/')) && (await handleLoginRoutes(state, req, res, path))) return;

  if (path === '/ui' && req.method === 'GET') {
    // S12 (D22): the web UI is served only to a signed-in caller; everyone else goes to the login page.
    if (!(await identify(req, state)).ok) {
      res.writeHead(302, { location: '/login', 'cache-control': 'no-store' });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(UI_HTML);
    return;
  }

  if (path === '/api/v1/setup/bootstrap' && (await handleBootstrapRoute(state, req, res, path))) return;
  if (path.startsWith('/api/v1/setup/') && (await handleSetupFlowRoutes(state, req, res, path))) return;
  if (path.startsWith('/api/v1/setup/idp/group-mappings') && (await handleGroupMappingRoutes(state, req, res, path))) return;
  if (path.startsWith('/api/v1/setup/') && (await handleSetupRoutes(state, req, res, path))) return;
  if (path.startsWith('/api/v1/setup/') && (await handleIdpAdminRoutes(state, req, res, path))) return;
  if (path.startsWith('/api/v1/keys') && (await handleKeysRoutes(state, req, res, path))) return;
  if ((path.startsWith('/api/v1/speak-as') || path.startsWith('/api/v1/speak-as-grants')) && (await handleSpeakAsRoutes(state, req, res, path))) return;
  if (path === '/api/v1/submissions/interview' && (await handleInterview(state, req, res, path))) return;
  if ((path.startsWith('/api/v1/submissions') || path.startsWith('/api/v1/budget/submissions/')) && (await handleSubmissions(state, req, res, path))) return;

  if (
    (path === '/api/v1/whoami' ||
      path === '/api/v1/authz/check' ||
      path === '/api/v1/principals' ||
      path.startsWith('/api/v1/principals/') ||
      path === '/api/v1/grants' ||
      path.startsWith('/api/v1/grants/')) &&
    (await handleGrantsRoutes(state, req, res, path))
  ) {
    return;
  }

  if (/^\/api\/v1\/agents\/[^/]+\/transfer(\/|$)/.test(path) && (await handleAgentTransfers(state, req, res, path))) return;
  if (path.startsWith('/api/v1/skills/') && path.endsWith('/model') && (await handleSkillModels(state, req, res, path))) return;
  if ((path.startsWith('/api/v1/connections/') || path === '/api/v1/gatekeeper-egress/connections/token' || path === '/api/v1/gatekeeper-egress/subscriptions/token') && (await handleConnections(state, req, res, path))) return;
  // Subscriptions subroutes in subscriptions.ts: /api/v1/subscriptions, /connect, /sign-ins/:id, /:id/reconnect, /:id/rename, /:id/discover, /:id/models, /spend
  if (path.startsWith('/api/v1/subscriptions') && (await handleSubscriptions(state, req, res, path))) return;
  if (path.startsWith('/api/v1/gatekeeper-egress/subscription-windows') && (await handleSubscriptionWindows(state, req, res, path))) return;
  if (path.startsWith('/api/v1/keymaster/') && (await handleGitHubAppSetup(state, req, res, path))) return;
  if (path.startsWith('/api/v1/keymaster/') && path.endsWith('/github-app/link') && (await handleGitHubAppLink(state, req, res, path))) return;
  if (path.startsWith('/api/v1/keymaster/github-registration-app') && (await handleGitHubRegistrationApp(state, req, res, path))) return;
  if (path.startsWith('/api/v1/keymaster/') && path.includes('/github-app/repo-setup') && (await handleGitHubRepoSetup(state, req, res, path))) return;
  if (path.startsWith('/api/v1/keymaster/') && (await handleDiscordAppSetup(state, req, res, path))) return;
  if (path.startsWith('/api/v1/keymaster/') && (await handleAppSetup(state, req, res, path))) return;
  if ((path.startsWith('/api/v1/keymaster/') || path === '/api/v1/gatekeeper-egress/github-app/token') && (await handleGitHubAppInstall(state, req, res, path))) return;
  if (path.startsWith('/api/v1/keymaster/') && (await handleCredentials(state, req, res, path))) return;
  if (await handleAgentSettings(state, req, res, path)) return;
  if (await handleReadyContainers(state, req, res, path)) return;
  if (await handleReadyPool(state, req, res, path)) return;
  if (await handleAgentMemory(state, req, res, path)) return;
  if (await handleAgentCreation(state, req, res, path)) return;
  if (await handleSubagents(state, req, res, path)) return;
  if (await handleAddonSetup(state, req, res, path)) return;
  if (await handleAddons(state, req, res, path)) return;
  if (await handleAddonAssertion(state, req, res, path)) return;
  if (await handleUndeclaredActions(state, req, res, path)) return;
  if (await handleActionGrants(state, req, res, path)) return;
  if (await handleConvertAgent(state, req, res, path)) return;
  if (await handleRuntimeRoutes(state, req, res, path)) return;
  if (await handleAgentBundle(state, req, res, path)) return;
  if (path.startsWith('/api/v1/ingress/') && (await handleChannelApprovals(state, req, res, path))) return;
  if ((path.startsWith('/api/v1/gatekeeper/buzz/') || path.endsWith('/buzz/provision')) && (await handleBuzz(state, req, res, path))) return;
  // GAP-259: decision holds an agent publishes, and one approval read by id.
  if ((path.includes('/holds/') || path.startsWith('/api/v1/approvals/')) && (await handleDecisionHolds(state, req, res, path))) return;
  // GAP-260: the fleet's go/stop state.
  if ((path === '/api/v1/fleet/state' || path === '/api/v1/fleet/state/ops') && (await handleFleetState(state, req, res, path))) return;
  if (await handleRoleAssignments(state, req, res, path)) return;
  if (path === '/api/v1/config/import' && (await handleConfigImport(state, req, res, path))) return;
  if (await handleConfig(state, req, res, path)) return;
  if (path.startsWith('/api/v1/skills/') && (await handleSkillTraining(state, req, res, path))) return;
  if ((path.startsWith('/api/v1/registry/skills') || path.startsWith('/api/v1/skills') || /^\/api\/v1\/agents\/[^/]+\/skills(\/|$)/.test(path)) && (await handleSkills(state, req, res, path))) return;
  if (await handleRunProgress(state, req, res, path)) return;
  if (await handleConsoleDm(state, req, res, path)) return;
  if (await handleRunDm(state, req, res, path)) return;
  if (await handlePrivacyRoutes(state, req, res, path)) return;
  if (path.startsWith('/api/v1/schedules') && (await handleSchedules(state, req, res, path))) return;
  if (path.startsWith('/api/v1/channels') && (await handleChannels(state, req, res, path))) return;
  if (path.startsWith('/api/v1/identity-links') && (await handleIdentityLinks(state, req, res, path))) return;
  if (path === '/api/v1/me/tour' && (await handleMyTour(state, req, res, path))) return;
  if (path === '/api/v1/me/sign-in-context' && (await handleSignInContext(state, req, res, path))) return;
  if (path.startsWith('/api/v1/me/identities') && (await handleMyIdentities(state, req, res, path))) return;
  if (path.startsWith('/api/v1/auth-migration/') && (await handleAuthMigration(state, req, res, path))) return;
  if (path.startsWith('/api/v1/groups') && (await handleGroupRoutes(state, req, res, path))) return;
  if (path.startsWith('/api/v1/teams') && (await handleTeamRoutes(state, req, res, path))) return;
  if ((path.startsWith('/api/v1/systems') || path === '/api/v1/system-templates' || path === '/api/v1/gatekeeper-egress/routes') && (await handleSystems(state, req, res, path))) return;
  if (path.startsWith('/api/v1/connectors') && (await handleConnectors(state, req, res, path))) return;
  if (path.startsWith('/api/v1/spend/') && (await handleSpend(state, req, res, path))) return;

  if ((path === '/healthz' || path === '/' || path === '/api/v1/health') && req.method === 'GET') {
    // S16 (R17, D18, D22): health tells nothing to an anonymous caller. Probes use the internal listener or a key.
    const who = await identify(req, state);
    if (!who.ok) {
      if (path === '/' && wantsHtml(req)) {
        sendLoginPage(state, res);
        return;
      }
      return json(res, 401, { error: 'unauthorized' });
    }
    json(res, 200, healthBody(state, started));
    return;
  }

  if (path === '/api/v1/openapi.json' && req.method === 'GET') {
    const who = await identify(req, state);
    if (!who.ok) {
      json(res, 401, { error: 'unauthorized' });
      return;
    }
    json(res, 200, getOpenApiDocument());
    return;
  }

  if (path === '/api/v1/mcp/schema.json' && req.method === 'GET') {
    const who = await identify(req, state);
    if (!who.ok) {
      json(res, 401, { error: 'unauthorized' });
      return;
    }
    json(res, 200, getMcpSchemaCatalog());
    return;
  }

  if ((path === '/api/v1/metrics' || path === '/metrics') && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'metrics.read'))) return;
    const activeRuns = state.runs.list({ active: true });
    const runCounts: Record<string, number> = {};
    for (const r of activeRuns) runCounts[r.state] = (runCounts[r.state] ?? 0) + 1;

    const agentCounts: Record<string, number> = {};
    for (const a of state.agents.values()) agentCounts[a.state] = (agentCounts[a.state] ?? 0) + 1;

    let daySpend = 0;
    let monthSpend = 0;
    let totalBudgetDay = 0;
    let totalBudgetMonth = 0;
    for (const id of state.agents.keys()) {
      const a = state.agents.get(id);
      const isBuiltin = Boolean(a?.isBuiltin || a?.category === 'builtin' || SYSTEM_SERVICE_IDS.has(id)) || isHouseStaff(id);
      const s = state.spend.get(id, undefined);
      daySpend += s.day;
      monthSpend += s.month;
      if (!isBuiltin) {
        const pol = state.policies.get(id);
        if (pol?.budgetUsd?.perDay) {
          totalBudgetDay += pol.budgetUsd.perDay;
        }
        if (pol?.budgetUsd?.perMonth) {
          totalBudgetMonth += pol.budgetUsd.perMonth;
        }
      }
    }

    json(res, 200, {
      uptimeSeconds: Math.round((Date.now() - started) / 1000),
      agents: {
        total: state.agents.size,
        byState: agentCounts,
      },
      runs: {
        active: activeRuns.length,
        byState: runCounts,
      },
      ledger: {
        totalRows: state.ledger.size,
        wormConfigured: Boolean(state.ledgerSink),
      },
      spendUsd: {
        day: Number(daySpend.toFixed(4)),
        month: Number(monthSpend.toFixed(4)),
        limit: Number(totalBudgetDay.toFixed(2)),
        monthLimit: Number(totalBudgetMonth.toFixed(2)),
      },
    });
    return;
  }

  // TSK-045: per-agent model spend (gatekeeper-egress-metered `llm` rows) for the current UTC day and month. Counts only:
  // no prompt bodies, no secrets. A verified viewer, or a live run whose agent's admin-set policy grants the
  // `factory-spend` tool (E7: never implied). Every read is ledgered.
  if (path === '/api/v1/spend' && req.method === 'GET') {
    let actor: string;
    let agentId = 'factory';
    let spendCaller: { kind: 'principal'; principal: Principal } | { kind: 'run'; agentId: string };
    const verdict = await verifyRun({ tokens: state.runTokens, token: bearerOf(req), runOf: (id) => state.runs.get(id), ended: (r) => isTerminal(r.state) });
    if (verdict.kind === 'refused') return json(res, 401, { error: 'invalid_run_token' });
    if (verdict.kind === 'ok') {
      const claims = verdict.claims;
      // House staff read spend when their declared job includes spend.read. Other agents need an admin-set factory-spend tool.
      const houseRead = isHouseStaff(claims.agentId) && houseStaffPrivileges(claims.agentId).includes('spend.read');
      const granted = houseRead || (state.policies.has(claims.agentId) && Object.prototype.hasOwnProperty.call(state.policies.get(claims.agentId).tools ?? {}, 'factory-spend'));
      if (!granted) {
        return json(res, 403, { error: 'forbidden', required: 'policy.tools.factory-spend' });
      }
      actor = `run:${claims.agentId}:${claims.runId}`;
      agentId = claims.agentId;
      spendCaller = { kind: 'run', agentId: claims.agentId };
    } else {
      const principal = await requirePrivilege(req, res, state, 'spend.read');
      if (!principal) return;
      actor = principal.actor;
      spendCaller = { kind: 'principal', principal };
    }
    const report = state.spend.report();
    const subscriptions = await scopedSubscriptionSpendForCaller(state, spendCaller);
    const round = <T extends { usd: number }>(w: T): T => ({ ...w, usd: Number(w.usd.toFixed(6)) });
    const agents = Object.fromEntries(
      Object.entries(report.agents).map(([id, a]) => [
        id,
        Object.fromEntries(
          (['day', 'month'] as const).map((k) => [k, { ...round(a[k]), byModel: Object.fromEntries(Object.entries(a[k].byModel).map(([m, c]) => [m, round(c)])) }]),
        ),
      ]),
    );
    const total = (k: 'day' | 'month') => Number(Object.values(report.agents).reduce((n, a) => n + a[k].usd, 0).toFixed(6));
    state.ledger.append({ timestamp: new Date().toISOString(), agentId, type: 'action', action: 'SPEND_READ', actor });
    // X1207: house staff spend is its own line; it is still inside totalUsd and the factory-wide spend.
    const houseTotal = (k: 'day' | 'month') => Number(Object.entries(report.agents).filter(([id]) => isHouseStaff(id)).reduce((n, [, a]) => n + a[k].usd, 0).toFixed(6));
    json(res, 200, { currency: 'USD', day: report.day, month: report.month, totalUsd: { day: total('day'), month: total('month') }, houseStaffUsd: { day: houseTotal('day'), month: houseTotal('month') }, agents, subscriptions });
    return;
  }

  if (path === '/api/v1/triage' && req.method === 'GET') {
    const reader = await requirePrivilege(req, res, state, 'triage.read');
    if (!reader) return;
    // An error's text is the agent's own words, so it follows the run it came from (GAP-521).
    const incidents = state.runs.list({}).flatMap((r) =>
      incidentsFromRuns([r]).map((i) => (mayListRunError(state, reader, r) ? i : { ...i, message: 'Run terminated with failure state', contentHidden: true })),
    );
    const capacity = capacityOf(state).warnings.map((w) => ({ id: `capacity-${w.kind}-${w.provider ?? ''}`, timestamp: w.at, agentId: 'factory', severity: 'WARNING', category: 'CAPACITY', message: w.message }));
    json(res, 200, [...capacity, ...incidents]);
    return;
  }

  if (
    req.method === 'POST' &&
    (path === '/api/v1/hooks/github' ||
      path === '/hooks/github' ||
      path === '/api/v1/webhooks/github' ||
      path === '/webhooks/github')
  ) {
    const sigHeader = req.headers['x-hub-signature-256'];
    const signature = typeof sigHeader === 'string' ? sigHeader : undefined;
    if (!signature || !/^sha256=[0-9a-fA-F]{64}$/.test(signature)) {
      capDrain(req);
      json(res, 401, { error: 'bad_webhook_signature' });
      return;
    }
    const bound = await bindSecrets([FACTORY_GITHUB_WEBHOOK_SECRET], state.providers);
    const secret = bound.ok ? bound.env[FACTORY_GITHUB_WEBHOOK_SECRET] : undefined;
    if (!secret || typeof secret !== 'string' || !secret.trim()) {
      capDrain(req);
      json(res, 401, { error: 'bad_webhook_signature' });
      return;
    }
    const rawBytes = await readBodyBytes(req);
    if (!verifyWebhookHmac(rawBytes, secret, signature, { requiredPrefix: 'sha256=' })) {
      json(res, 401, { error: 'bad_webhook_signature' });
      return;
    }

    const raw = rawBytes.toString('utf8');
    let body: Record<string, any> = {};
    try {
      body = JSON.parse(raw);
    } catch {
      json(res, 400, { error: 'invalid_json' });
      return;
    }
    const event = req.headers['x-github-event'];
    if (event === 'release' && body.action === 'published') {
      const repoUrl = body.repository?.html_url || body.repository?.clone_url || body.repository?.full_name;
      const release = body.release;
      if (repoUrl && release?.tag_name) {
        const matched = [...state.agents.values()].find((a) => {
          if (!a.repo || a.createdFrom === 'configuration') return false;
          const aRepo = extractGitHubRepo(a.repo);
          const bRepo = extractGitHubRepo(repoUrl);
          return aRepo && bRepo && aRepo.owner.toLowerCase() === bRepo.owner.toLowerCase() && aRepo.repo.toLowerCase() === bRepo.repo.toLowerCase();
        });
        if (matched) {
          const sem = parseSemVer(release.tag_name);
          const offeredVersion = sem ? `${sem.major}.${sem.minor}.${sem.patch}` : release.tag_name.replace(/^v/, '');
          // An announcement that arrives late, or again, never replaces a newer offer.
          if (matched.offeredVersion && isNewerVersion(matched.offeredVersion, offeredVersion)) {
            json(res, 200, { ok: true, ignored: true, reason: 'a newer release is already offered' });
            return;
          }
          const releaseCommit = await resolveReleaseCommit(repoUrl, String(release.tag_name), process.env.FACTORY_AGENT_SOURCE_TOKEN, state.releaseFetch);
          matched.offeredVersion = offeredVersion;
          // L3: an offer names one exact commit. When it cannot be read now, installing reads it again.
          if (releaseCommit) matched.offeredCommit = releaseCommit;
          else delete matched.offeredCommit;
          matched.releaseNotes = release.body ?? '';
          matched.publishedAt = release.published_at ?? new Date().toISOString();
          matched.updateAvailable = isNewerVersion(offeredVersion, matched.installedVersion ?? '0.1.0');
          matched.lastCheckedAt = new Date().toISOString();
          registryOf(state).save(matched);
          state.ledger.append({
            timestamp: new Date().toISOString(),
            agentId: matched.id,
            type: 'action',
            action: 'AGENT_UPDATE_OFFERED',
            actor: 'github:release',
            payloadSha256: createHash('sha256').update(offeredVersion).digest('hex'),
          });
          json(res, 200, { ok: true, agentId: matched.id, offeredVersion, updateAvailable: matched.updateAvailable });
          return;
        }
      }
    }
    json(res, 200, { ok: true, ignored: true });
    return;
  }

  // Webhooks authenticate with the cartridge's own shared secret, not a factory bearer.
  // Fail closed when no secret is configured or signature is invalid (D18, D22, S15; #360).
  const hookMatch = path.match(/^\/api\/v1\/hooks\/([^/]+)$/) ?? path.match(/^\/hooks\/([^/]+)$/);
  if (hookMatch && req.method === 'POST') {
    const hookId = hookMatch[1];

    // Pre-check headers up front BEFORE state.agents lookup, bindSecrets, or readBodyBytes (F1, F2, F4)
    const HMAC_HEADERS = ['x-hub-signature-256', 'x-factory-signature', 'x-signature-256'] as const;
    const presentHmacKeys = HMAC_HEADERS.filter((h) => h in req.headers);

    let hmacSignature: string | undefined;
    let legacySecret: string | undefined;

    if (presentHmacKeys.length > 0) {
      for (const k of presentHmacKeys) {
        const val = req.headers[k];
        if (typeof val !== 'string' || val.trim() === '' || !/^(?:sha256=)?[0-9a-fA-F]{64}$/.test(val)) {
          capDrain(req);
          json(res, 401, { error: 'bad_webhook_signature' });
          return;
        }
      }
      hmacSignature = req.headers[presentHmacKeys[0]] as string;
    } else {
      const leg = req.headers['x-factory-secret'];
      if (typeof leg !== 'string' || leg.trim() === '') {
        capDrain(req);
        json(res, 401, { error: 'bad_webhook_signature' });
        return;
      }
      legacySecret = leg;
    }

    // Validate agent ID format and ensure webhook trigger with secretRef exists BEFORE bindSecrets
    const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
    if (!AGENT_ID.test(hookId)) {
      capDrain(req);
      json(res, 401, { error: 'bad_webhook_signature' });
      return;
    }
    const agent = state.agents.get(hookId);
    const trigger = agent?.triggers.find((t) => t.type === 'webhook');
    // GAP-258: a GitHub App delivery is signed (HMAC, X-Hub-Signature-256) with the agent's app webhook secret. It is
    // tried first for any agent that has one, so a conductor with a cartridge trigger still gets its app's deliveries.
    // An agent with neither an app secret nor a cartridge trigger is refused; the legacy shared-secret header only ever
    // checks the cartridge trigger's secret.
    const githubEventHeader = typeof req.headers['x-github-event'] === 'string' ? req.headers['x-github-event'] : undefined;
    // GAP-555: an agent created from a configuration names its trigger there; its secret is the factory's own copy.
    const configured = agent ? configuredWebhookSecret(state, agent) : undefined;
    const hasTrigger = Boolean(configured || (trigger?.type === 'webhook' && trigger.secretRef));
    // Multi-owner apps: the agent's original app and each owner app may deliver here; each one's secret is tried.
    const appCandidates = agent && hmacSignature && githubEventHeader ? [undefined, ...ownerApps(state, agent.id).map((o) => o.owner)] : [];
    const appSecrets = (await Promise.all(appCandidates.map(async (owner) => ({ owner, secret: await readSecretCached(state, githubAppSecretNames(agent!.id, owner).webhookSecret) }))))
      .filter((x): x is { owner: string | undefined; secret: string } => typeof x.secret === 'string' && Boolean(x.secret.trim()));
    const usableApp = appSecrets.length ? appSecrets : undefined;
    if (!agent || (!usableApp && !hasTrigger)) {
      capDrain(req);
      json(res, 401, { error: 'bad_webhook_signature' });
      return;
    }

    let secret: string | undefined;
    if (configured) {
      secret = await readSecretCached(state, configured);
    } else if (trigger?.type === 'webhook' && trigger.secretRef) {
      const bound = await bindSecrets([trigger.secretRef], state.providers);
      secret = bound.ok ? bound.env[trigger.secretRef] : undefined;
    }
    if (typeof secret !== 'string' || !secret.trim()) secret = undefined;
    if (!secret && !usableApp) {
      capDrain(req);
      json(res, 401, { error: 'bad_webhook_signature' });
      return;
    }
    const rawBytes = await readBodyBytes(req);
    let viaApp = false;
    /** The app whose secret verified the delivery (undefined: the original app). Its slug is the agent's "self". */
    let viaOwner: string | undefined;
    if (hmacSignature) {
      const matched = usableApp?.find((a) => verifyWebhookHmac(rawBytes, a.secret, hmacSignature));
      if (matched) {
        viaApp = true;
        viaOwner = matched.owner;
      } else if (!secret || !verifyWebhookHmac(rawBytes, secret, hmacSignature)) {
        json(res, 401, { error: 'bad_webhook_signature' });
        return;
      }
    } else if (legacySecret) {
      if (!secret || !safeEqual(legacySecret, secret)) {
        json(res, 401, { error: 'bad_webhook_signature' });
        return;
      }
    } else {
      json(res, 401, { error: 'bad_webhook_signature' });
      return;
    }

    const raw = rawBytes.toString('utf8');
    let input: unknown;
    if (raw.trim()) {
      try {
        input = JSON.parse(raw);
      } catch {
        const ct = (req.headers['content-type'] as string | undefined)?.toLowerCase() ?? '';
        if (ct.includes('application/json')) {
          json(res, 400, { error: 'invalid_json' });
          return;
        }
        input = raw;
      }
    }
    // GAP-258: the GitHub event and delivery id travel with the run only for an HMAC-signed delivery (never the legacy
    // header), and a conductor gets its one mapped event only from its own GitHub App.
    const githubEvent = hmacSignature && githubEventHeader && GITHUB_EVENT.test(githubEventHeader) ? githubEventHeader : undefined;
    const rawDelivery = req.headers['x-github-delivery'];
    const delivery = hmacSignature && typeof rawDelivery === 'string' && DELIVERY_ID.test(rawDelivery) ? rawDelivery : undefined;
    if (viaApp && !delivery) {
      json(res, 400, { error: 'missing_delivery_id', message: 'a GitHub App delivery carries X-GitHub-Delivery' });
      return;
    }
    // #523 R2: after a migrate the original app can stay installed on the owner, so each event arrives through both
    // apps. The owner's own app is the one that counts: a delivery verified by the original app for a repo whose owner
    // has its own app starts nothing, and is ledgered as a duplicate (the original app is not that owner's app).
    if (viaApp && viaOwner === undefined) {
      const forOwner = deliveryOwner(input);
      if (forOwner && ownerApp(state, agent.id, forOwner)) {
        state.ledger.append({ timestamp: new Date().toISOString(), agentId: agent.id, type: 'action', action: 'WEBHOOK_DUPLICATE', actor: `webhook:${agent.id}`, ...(delivery ? { requestId: delivery } : {}) });
        json(res, 200, { ok: true, ignored: true, duplicate: true, reason: `${forOwner} has its own GitHub App for this agent; the original app's delivery is a duplicate` });
        return;
      }
    }
    const adopted = (skill: string) => (agent.skillIds ?? []).includes(skill) || (state.configs?.current(agent.id)?.skills ?? []).some((sk) => sk.id === skill);
    const isConductor = adopted(CONDUCTOR_SKILL);
    // #483: the ops leader takes workflow_run completions (a conductor that is also the ops leader keeps its other events).
    // Either one takes GitHub events only from its own app: a repo webhook or the legacy header maps nothing.
    const asOps = adopted(OPS_SKILL) && (!isConductor || githubEvent === 'workflow_run');
    if (githubEvent && (isConductor || asOps || viaApp)) {
      if (!isConductor && !asOps) {
        json(res, 200, { ok: true, ignored: true, reason: 'this agent takes no GitHub events' });
        return;
      }
      if (!viaApp) {
        json(res, 200, { ok: true, ignored: true, reason: `${asOps ? 'ops' : 'conductor'} events come only from the agent's own GitHub App` });
        return;
      }
      // Fail closed: without its app's login the conductor cannot tell its own labels and comments, which would loop.
      const slug = await readSecretCached(state, githubAppSecretNames(agent.id, viaOwner).slug);
      if (!slug) {
        console.error(`[webhooks] ${agent.id}: no ${githubAppSecretNames(agent.id, viaOwner).slug}; GitHub events are not mapped`);
        json(res, 200, { ok: true, ignored: true, reason: 'the agent\'s GitHub App slug is not stored' });
        return;
      }
      // Jury #522 G1: every app the agent holds (original and per owner) is "self", so one app's labels and comments,
      // seen through another app's hook, never wake the agent again (a loop).
      const others = [undefined, ...ownerApps(state, agent.id).map((o) => o.owner)].filter((o) => o !== viaOwner);
      const selves = (await Promise.all([viaOwner, ...others].map(async (o) => {
        const names = githubAppSecretNames(agent.id, o);
        const stored = o === viaOwner ? slug : await readSecretCached(state, names.slug);
        return stored?.trim() ? appSlugsKnown(state, agent.id, names, stored.trim()) : [];
      }))).flat().map((x) => `${x}[bot]`);
      const payload = input;
      const mapped = asOps ? opsEventFor(githubEvent, input) : conductorEventFor(githubEvent, input, selves);
      if ('ignored' in mapped) {
        json(res, 200, { ok: true, ignored: true, reason: mapped.ignored });
        return;
      }
      input = conductorInput(mapped.event, githubEvent, delivery, asOps ? 'sdlc-ops-deploy' : 'sdlc-on-event');
      // Beside the event, not inside it: the conductor tool takes `{type, repo, sha}` and re-reads the checks.
      const checkState = !asOps && mapped.event.type === 'check-completed' ? checkStateOf(githubEvent, payload) : undefined;
      if (checkState) input = { ...(input as Record<string, unknown>), checkState };
    } else if (githubEvent && input && typeof input === 'object' && !Array.isArray(input)) {
      input = { ...(input as Record<string, unknown>), githubEvent, ...(delivery ? { githubDelivery: delivery } : {}) };
    }
    // RT9: a team counts only from a body its sender signed, never from GitHub or beside the plain secret, and only where an
    // admin's approval lets this webhook name one.
    const named = hmacSignature && !('x-github-event' in req.headers) && input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>).teamId : undefined;
    const team = hookTeam(state, agent.id, named);
    if (!team.ok) {
      recordTeamRefusal(state, agent.id, `webhook:${agent.id}`, team);
      json(res, team.status, team.body);
      return;
    }
    // One run per delivery per agent: a redelivery (GitHub's retry, or a person's "Redeliver") starts nothing new. GitHub
    // signs the body, not the delivery id, so an app delivery is also deduplicated on the body's sha256.
    const deliveries = webhookDeliveries(state);
    // A1 (GAP-526): so is every other signed delivery, under a key of its own secret. A delivery that never named itself
    // is one its sender may repeat on purpose, so it counts for minutes only. A hook that sends the plain shared secret
    // proves nothing about the body, so its body is not compared.
    const bodySha = createHash('sha256').update(rawBytes).digest('hex');
    const keys = [...(delivery ? [delivery] : []), ...(viaApp ? [bodySha] : hmacSignature ? [`hook-${bodySha.slice(0, 48)}`] : [])];
    const keepMs = delivery ? undefined : UNNAMED_DELIVERY_KEEP_MS;
    const claimed: string[] = [];
    let prior: ReturnType<DeliveryLog['claim']>;
    for (const key of keys) {
      const seen = deliveries.claim(agent.id, key, keepMs);
      if (seen) prior ??= seen;
      else claimed.push(key);
    }
    if (prior) {
      for (const key of claimed) deliveries.release(agent.id, key);
      state.ledger.append({ timestamp: new Date().toISOString(), agentId: agent.id, type: 'action', action: 'WEBHOOK_DUPLICATE', actor: `webhook:${agent.id}`, ...(delivery ? { requestId: delivery } : {}), ...(prior.runId ? { runId: prior.runId } : {}) });
      json(res, 200, { ok: true, duplicate: true, ...(prior.runId ? { runId: prior.runId } : {}) });
      return;
    }
    const actor = `webhook:${agent.id}`;
    // #1278: one paid check-completed run per latest check state. The claim is synchronous, so two deliveries of that
    // state cannot both start a run. A repeat of the latest state, while its run is queued, running, or finished, is
    // ledgered and starts nothing. A return to an earlier conclusion is a new state and wakes Flow. A repo the fleet
    // config does not list starts nothing either.
    const checkKey = checkCompletedKey(input);
    const stateKey = checkStateStorageKey(input);
    if (checkKey && stateKey) {
      const at = checkKey.indexOf('@');
      const repo = checkKey.slice(0, at);
      const sha = checkKey.slice(at + 1);
      const commit = /^[0-9a-f]{40}$/.test(sha) ? sha : undefined;
      if (fleetConfigAllowsRepo(state.policies.get(agent.id)?.env, repo) === false) {
        for (const key of claimed) deliveries.done(agent.id, key, undefined);
        state.ledger.append({ timestamp: new Date().toISOString(), agentId: agent.id, type: 'action', action: 'WEBHOOK_DROPPED', actor, reason: 'not_fleet_repo', ...(delivery ? { requestId: delivery } : {}), ...(commit ? { commit } : {}) });
        json(res, 200, { ok: true, ignored: true, dropped: true, reason: 'not_fleet_repo' });
        return;
      }
      const states = checkStateLog(state);
      const seen = states.claim(agent.id, stateKey);
      const queued = seen ? undefined : queuedCheckCompletedRun(state.runs.list({ agentId: agent.id, active: true }), input);
      if (seen || queued) {
        const earlier = seen?.runId ?? queued;
        if (queued) states.done(agent.id, stateKey, queued);
        for (const key of claimed) deliveries.done(agent.id, key, earlier);
        state.ledger.append({ timestamp: new Date().toISOString(), agentId: agent.id, type: 'action', action: 'WEBHOOK_COALESCED', actor, reason: 'check_state_unchanged', ...(delivery ? { requestId: delivery } : {}), ...(commit ? { commit } : {}), ...(earlier ? { runId: earlier } : {}) });
        json(res, 200, { ok: true, coalesced: true, reason: 'check_state_unchanged', ...(earlier ? { runId: earlier } : {}) });
        return;
      }
    }
    let out: Awaited<ReturnType<typeof createRun>>;
    try {
      out = await createRun(state, agent.id, { actor, trigger: 'webhook', input, ...(team.teamId ? { teamId: team.teamId } : {}) });
    } catch (err) {
      if (stateKey) checkStateLog(state).release(agent.id, stateKey);
      for (const key of claimed) deliveries.release(agent.id, key);
      throw err;
    }
    const runId = (out.body as { runId?: unknown } | undefined)?.runId;
    if (stateKey) {
      if (out.status < 300) checkStateLog(state).done(agent.id, stateKey, typeof runId === 'string' ? runId : undefined);
      else checkStateLog(state).release(agent.id, stateKey);
    }
    for (const key of claimed) {
      if (out.status < 300) deliveries.done(agent.id, key, typeof runId === 'string' ? runId : undefined);
      else deliveries.release(agent.id, key);
    }
    json(res, out.status, out.body);
    return;
  }

  // Agent-facing: authenticated by the run token minted at start.
  // E1.2: a run reads the factory's approved model list with its own run token.
  const runApproved = path.match(/^\/api\/v1\/runs\/([^/]+)\/approved-models$/);
  if (runApproved && req.method === 'GET') {
    const authedRun = await authenticateRun(req, res, state, runApproved[1]);
    if (!authedRun) return;
    json(res, 200, approvedModels(state, authedRun.agentId));
    return;
  }

  // E1.3: a run lists the helpers its agent may start (admin-set policy allow-list), with its own run token.
  const runSubagents = path.match(/^\/api\/v1\/runs\/([^/]+)\/subagents$/);
  if (runSubagents && req.method === 'GET') {
    const run = await authenticateRun(req, res, state, runSubagents[1]);
    if (!run) return;
    json(res, 200, { subagents: allowedSubagents(state, run.agentId) });
    return;
  }

  // E1.4 (#295): a run starts a helper it is allowed, with its own run token.
  const runSpawn = path.match(/^\/api\/v1\/runs\/([^/]+)\/subagents\/spawn$/);
  if (runSpawn && req.method === 'POST') {
    const run = await authenticateRun(req, res, state, runSpawn[1]);
    if (!run) return;
    const body = await readJson(req, MAX_TURN_BODY);
    const out = await spawnSubagent(state, run, body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {});
    json(res, out.status, out.body);
    return;
  }

  // #318: a parent run reads the helper runs it started (E1.5 parent link), with its own run token, and nothing else.
  // #481 (jury B1): also the factory's `helper-run-ended` wake of that agent for the same spawning run, so it reads the
  // result and its siblings' (trigger and input are the factory's, so neither can be forged). Nothing else.
  const runHelper = path.match(/^\/api\/v1\/runs\/([^/]+)\/subagents\/runs\/([^/]+)$/);
  if (runHelper && req.method === 'GET') {
    const run = await authenticateRun(req, res, state, runHelper[1]);
    if (!run) return;
    const helper = ownHelperRun(state, run, decodeURIComponent(runHelper[2]));
    // An unknown id and another run's helper look the same: no existence oracle.
    if (!helper) return json(res, 403, { error: 'not_your_helper_run' });
    const { runId, agentId, state: runState, result, error, startedAt, updatedAt } = helper;
    json(res, 200, { runId, agentId, state: runState, ...(result !== undefined ? { result } : {}), ...(error ? { error } : {}), ...(startedAt ? { startedAt } : {}), updatedAt });
    // GAP-578: after the answer, so a reader that is already gone does not count.
    if (!res.destroyed) noteHelperRead(state, run, helper);
    return;
  }

  // GAP-544: the same run stops a helper run it may read.
  const runHelperCancel = path.match(/^\/api\/v1\/runs\/([^/]+)\/subagents\/runs\/([^/]+)\/cancel$/);
  if (runHelperCancel && req.method === 'POST') {
    const run = await authenticateRun(req, res, state, runHelperCancel[1]);
    if (!run) return;
    const out = await cancelHelperRun(state, run, decodeURIComponent(runHelperCancel[2]));
    json(res, out.status, out.body);
    return;
  }

  // #319: a running agent wakes a named agent on its own admin-set `wakeAgents` allow-list, with its run token. The
  // fallback/global policy never counts (see #312), and a helper run never wakes anyone.
  const runWake = path.match(/^\/api\/v1\/runs\/([^/]+)\/wake\/([^/]+)$/);
  if (runWake && req.method === 'POST') {
    const run = await authenticateRun(req, res, state, runWake[1]);
    if (!run) return;
    const target = decodeURIComponent(runWake[2]);
    const caller = state.agents.get(run.agentId);
    const allowed = Boolean(caller && !caller.ephemeral && !run.parentRunId && state.policies.has(run.agentId) && (state.policies.get(run.agentId).wakeAgents ?? []).includes(target));
    const actor = `run:${run.agentId}:${run.runId}`;
    if (!allowed || target === run.agentId) {
      state.ledger.append({ timestamp: new Date().toISOString(), agentId: target, type: 'action', action: 'RUN_WAKE_REFUSED', actor });
      return json(res, 403, { error: 'wake_not_allowed', message: `${run.agentId} may not wake ${target}` });
    }
    const body = await readJson(req, MAX_TURN_BODY);
    const tooLong = turnTooLong(body.input);
    if (tooLong) return json(res, 413, tooLong);
    const badModel = badRunModel(body.model);
    if (badModel) return json(res, 400, { error: badModel });
    // GAP-261: the plan this work is charged to, named by the waking run or inherited from it.
    const account = accountForWake(state, run, body.spendAccount);
    if (account && 'error' in account) return json(res, account.status, { error: account.error });
    const team = teamFromRun(state, run, target, body.teamId);
    if (!team.ok) {
      recordTeamRefusal(state, target, actor, team);
      return json(res, team.status, team.body);
    }
    const out = await createRun(state, target, { actor, trigger: 'agent', input: inProjectOf(run, team.teamId, body.input, body.project_id), model: body.model as string | undefined, ...(team.teamId ? { teamId: team.teamId } : {}) });
    if (account && out.status < 300) bindRun(state, (out.body as Run).runId, account);
    json(res, out.status, out.body);
    return;
  }

  const runHandoff = path.match(/^\/api\/v1\/runs\/([^/]+)\/(handoff|handback)$/);
  if (runHandoff && req.method === 'POST') {
    const run = await authenticateRun(req, res, state, runHandoff[1]);
    if (!run) return;
    await handleConversationHandoff(state, run, runHandoff[2] as 'handoff' | 'handback', req, res);
    return;
  }

  // RT9: storage access limited to this run's own memory folder. A run that keeps no memory is given none.
  const runMemory = path.match(/^\/api\/v1\/runs\/([^/]+)\/memory-access$/);
  if (runMemory && req.method === 'GET') {
    const run = await authenticateRun(req, res, state, runMemory[1]);
    if (!run) return;
    const agent = state.agents.get(run.agentId);
    if (!agent || agent.ephemeral || run.trigger === 'smoke') return json(res, 403, { error: 'run_has_no_memory' });
    try {
      const got = await (state.memoryAccess ?? scopedMemoryAccess)(agent.id, run.teamId, { memoryPrefix: effectiveMindPrefix(agent) });
      res.setHeader('Cache-Control', 'no-store');
      json(res, 200, got);
    } catch (err) {
      console.error(`[control-plane] memory access for run ${run.runId}: ${err instanceof Error ? err.message : String(err)}`);
      json(res, 503, { error: 'memory_access_unavailable' });
    }
    return;
  }

  const runModels = path.match(/^\/api\/v1\/runs\/([^/]+)\/models$/);
  if (runModels && (req.method === 'GET' || req.method === 'PUT')) {
    const run = await authenticateRun(req, res, state, runModels[1]);
    if (!run) return;
    await handleRunModels(state, run, req, res);
    return;
  }

  const runSelf = path.match(/^\/api\/v1\/runs\/([^/]+)\/(input|result|heartbeat|mailbox|training|reply|agent-config|role-requests|builder|skill-builder|setup-action)$/);
  if (runSelf && (((runSelf[2] === 'input' || runSelf[2] === 'mailbox' || runSelf[2] === 'agent-config') && req.method === 'GET') || (runSelf[2] !== 'input' && runSelf[2] !== 'mailbox' && runSelf[2] !== 'agent-config' && req.method === 'POST'))) {
    const run = await authenticateRun(req, res, state, runSelf[1]);
    if (!run) return;
    if (runSelf[2] === 'builder') {
      await handleAgentBuilder(state, run, req, res);
      return;
    }
    if (runSelf[2] === 'setup-action') {
      await handleSetupAction(state, run, req, res);
      return;
    }
    if (runSelf[2] === 'skill-builder') {
      await handleSkillBuilder(state, run, req, res);
      return;
    }
    if (runSelf[2] === 'agent-config') {
      agentConfigForRun(state, run, res);
      return;
    }
    if (runSelf[2] === 'role-requests') {
      await handleRoleRequest(state, run, req, res);
      return;
    }
    if (runSelf[2] === 'heartbeat') {
      const hb = await readJson(req);
      const rssMb = typeof hb.rssMb === 'number' && Number.isFinite(hb.rssMb) ? hb.rssMb : undefined;
      state.runs.update(run.runId, { lastHeartbeatAt: new Date().toISOString(), ...(rssMb !== undefined ? { rssMb } : {}) });
      // RT4: what only the container can say about its start.
      noteStartStages(state, run.runId, hb.stages);
      // AM6: another run saved this memory first. Both copies are kept; one row per run says so.
      if (hb.mindConflict === true && !(state.memoryConflicts ??= new Set()).has(run.runId)) {
        state.memoryConflicts.add(run.runId);
        state.ledger.append({ timestamp: new Date().toISOString(), agentId: run.agentId, runId: run.runId, type: 'action', action: 'MEMORY_SAVE_CONFLICT', actor: SYSTEM.runtime });
      }
      // Background work (Dale, 2026-12-09): a run doing work beside its chat stays open past its idle window, bounded by
      // the operator's run cap (scheduleTimeout) and BUSY_RUN_MAX_MS. A new message still goes to its mailbox.
      const age = run.startedAt ? Date.now() - Date.parse(run.startedAt) : 0;
      if (hb.busy === true && run.state === 'WORKING' && age < BUSY_RUN_MAX_MS) scheduleTimeout(state, run);
      if (state.maxRssMb && rssMb !== undefined && rssMb > state.maxRssMb) await haltUnhealthy(state, run.runId, 'MEMORY_CEILING');
      void markRunReady(state, run.runId);
      json(res, 200, { ok: true, state: state.runs.get(run.runId)?.state });
      return;
    }
    if (runSelf[2] === 'input') {
      void markRunReady(state, run.runId);
      const now = new Date();
      let input: unknown = run.input ?? null;
      const delivered = run.trigger === 'smoke' ? undefined : runtimeCallerOf(run.caller);
      if (delivered) {
        if (typeof input === 'string') {
          input = { text: input, caller: delivered };
        } else if (input && typeof input === 'object' && !Array.isArray(input)) {
          input = { ...(input as Record<string, unknown>), caller: delivered };
        } else {
          input = { caller: delivered };
        }
      }
      const tzRaw = state.configs?.current(run.agentId)?.agent?.timezone;
      let timeZone = 'America/Los_Angeles';
      if (typeof tzRaw === 'string' && tzRaw.trim()) {
        try {
          Intl.DateTimeFormat('en-US', { timeZone: tzRaw.trim() });
          timeZone = tzRaw.trim();
        } catch {
          // keep default
        }
      }
      json(res, 200, {
        runId: run.runId,
        input,
        // Beside the input, which holds what the sender wrote.
        ...(run.job ? { job: true } : {}),
        temporal: {
          local: now.toLocaleString('en-US', { timeZone, dateStyle: 'full', timeStyle: 'long' }),
          utc: now.toISOString(),
          dayOfWeek: now.toLocaleDateString('en-US', { timeZone, weekday: 'long' }),
          timezone: timeZone,
        },
      });
      return;
    }
    if (runSelf[2] === 'reply') {
      // AM2: a run answers a console turn. The reply goes only to the person who asked, and it carries the AP3 footnote.
      const body = (await readJson(req)) as { turnId?: unknown; content?: unknown };
      const replyKey = idempotencyKeyOf(req);
      if (replyKey === null) return json(res, 400, { error: 'invalid_idempotency_key' });
      const turn = typeof body.turnId === 'string' ? state.consoleTurns?.get(body.turnId) : undefined;
      if (replyKey && turn && turn.agentId === run.agentId && turn.replyKeys?.includes(`${run.runId}\n${replyKey}`)) return json(res, 200, { ok: true, delivered: 'console' });
      if (!turn || turn.agentId !== run.agentId || Date.now() - turn.at > CONSOLE_TURN_TTL_MS || (turn.replies ?? 0) >= CONSOLE_REPLIES_PER_TURN) {
        json(res, 404, { error: 'unknown_turn' });
        return;
      }
      if (typeof body.content !== 'string' || !body.content.trim() || body.content.length > CONSOLE_REPLY_MAX) {
        json(res, 400, { error: `content must be a non-empty string of at most ${CONSOLE_REPLY_MAX} characters` });
        return;
      }
      // A few answers per turn (the reply, then background results): a run cannot flood the person (or push out other
      // people's replies).
      // The turn stays (marked answered) once it has its last answer, so the console cause check still sees it; a further reply is refused above.
      turn.replies = (turn.replies ?? 0) + 1;
      turn.answeredAt = Date.now();
      if (replyKey) (turn.replyKeys ??= []).push(`${run.runId}\n${replyKey}`);
      // AP1/AP3: the same provenance and redaction check as a result: a reply may not claim actions the run never took.
      const { content, footnote } = prepareOutgoingAgentText(state, run, body.content);
      const reply: ConsoleReply = { seq: nextConsoleSeq(), agentId: run.agentId, actor: turn.actor, turnId: body.turnId as string, runId: run.runId, content, ...(footnote ? { footnote } : {}), at: new Date().toISOString(), ...(turn.via ? { via: turn.via } : {}), ...(turn.conversationId ? { conversationId: turn.conversationId } : {}), ...(turn.frontDoorAgentId ? { frontDoorAgentId: turn.frontDoorAgentId } : {}) };
      if (!state.consoleReplies) state.consoleReplies = [];
      state.consoleReplies.push(reply);
      const theirs = state.consoleReplies.filter((r) => r.actor === reply.actor);
      if (theirs.length > CONSOLE_REPLIES_PER_PERSON) {
        const drop = new Set(theirs.slice(0, theirs.length - CONSOLE_REPLIES_PER_PERSON));
        state.consoleReplies = state.consoleReplies.filter((r) => !drop.has(r));
      }
      if (state.consoleReplies.length > CONSOLE_REPLIES_KEPT) state.consoleReplies.splice(0, state.consoleReplies.length - CONSOLE_REPLIES_KEPT);
      state.ledger.append({
        timestamp: reply.at,
        agentId: run.agentId,
        runId: run.runId,
        ...(run.trigger ? { trigger: run.trigger } : {}),
        type: 'action',
        action: 'CONVERSATION_REPLY',
        actor: `run:${run.agentId}:${run.runId}`,
        turnId: reply.turnId,
        replySha256: createHash('sha256').update(content.trim()).digest('hex'),
        ...(footnote ? { footnote } : {}),
      });
      json(res, 200, { ok: true, delivered: 'console' });
      return;
    }
    if (runSelf[2] === 'training') {
      const body = (await readJson(req)) as { op?: unknown; skillId?: unknown; capUsd?: number; cases?: unknown; model?: unknown; costUsd?: unknown; outputs?: unknown };
      const caller = run.caller;
      if (!caller) {
        json(res, 403, { error: 'training_caller_required' });
        return;
      }
      const result = await applyTrainingForCaller(state, { actor: caller.actor, roles: [...caller.roles] }, body);
      json(res, result.status, result.body);
      return;
    }
    if (runSelf[2] === 'mailbox') {
      void markRunReady(state, run.runId);
      // Polling is not activity: refreshing the timeout here let a looping agent keep itself alive forever.
      // Only a delivered conversation turn extends the idle window (see the conversation handler).
      // AM7: asking for the next message confirms the ones this run was given before.
      const nextMsg = nextFromMailbox(state, run);
      const queue = mailboxOfRun(state, run);
      if (nextMsg) {
        json(res, 200, { ok: true, message: nextMsg });
        return;
      }
      const hasQueuedRun = state.runs.list({ agentId: run.agentId, active: true }).some((r) => r.state === 'QUEUED' && r.lane === run.lane);
      if (hasQueuedRun) {
        json(res, 200, { ok: true, message: { id: 'done', timestamp: new Date().toISOString(), payload: null } });
        return;
      }
      const url = new URL(req.url ?? '/', 'http://factory.local');
      const timeout = Math.min(Math.max(parseInt(url.searchParams.get('timeout') || '15000', 10), 0), 30000);
      if (timeout === 0) {
        json(res, 200, { ok: true, message: null });
        return;
      }
      let resolved = false;
      const waiter = (msg: MailboxMessage | null) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        json(res, 200, { ok: true, message: msg });
      };
      const timer = setTimeout(() => {
        if (resolved) return;
        resolved = true;
        const idx = queue.waiters.indexOf(waiter);
        if (idx !== -1) queue.waiters.splice(idx, 1);
        json(res, 200, { ok: true, message: null });
      }, timeout);
      queue.waiters.push(waiter);
      req.on('close', () => {
        if (!resolved) {
          resolved = true;
          clearTimeout(timer);
          const idx = queue.waiters.indexOf(waiter);
          if (idx !== -1) queue.waiters.splice(idx, 1);
        }
      });
      return;
    }
    const body = await readJson(req);
    const resultKey = idempotencyKeyOf(req);
    if (resultKey === null) return json(res, 400, { error: 'invalid_idempotency_key' });
    // Read again after the body: a copy of this request may have ended the run meanwhile.
    const now = state.runs.get(run.runId) as StoredRun | undefined;
    if (resultKey && now?.resultKey === resultKey && isTerminal(now.state)) return json(res, 200, shownRun(now));
    if (body.status !== 'succeeded' && body.status !== 'failed') {
      json(res, 400, { error: 'status must be succeeded or failed' });
      return;
    }
    const rawOutput =
      body.output !== undefined
        ? body.output
        : typeof body.message === 'string' || typeof body.reply === 'string' || typeof body.text === 'string'
          ? {
              ...(typeof body.message === 'string' ? { message: body.message } : {}),
              ...(typeof body.reply === 'string' ? { reply: body.reply } : {}),
              ...(typeof body.text === 'string' ? { text: body.text } : {}),
            }
          : undefined;
    let output = rawOutput === undefined ? undefined : JSON.parse(redactSecrets(JSON.stringify(rawOutput), state.secretValues));
    if (output !== undefined) {
      const runRows = state.ledger.query({ agent: run.agentId });
      const currentRunRows = runRows.filter((r) => r.runId === run.runId);
      const { sanitized, unverifiedClaims } = sanitizeOutputWithProvenance(output, currentRunRows);
      if (unverifiedClaims.length > 0) {
        state.ledger.append({
          timestamp: new Date().toISOString(),
          agentId: run.agentId,
          runId: run.runId,
          type: 'action',
          action: 'UNVERIFIED_ACTION_CLAIM',
          actor: SYSTEM.policy,
          claims: unverifiedClaims,
        });
      }
      output = sanitized;
      // AP3.4: a text result built from an answer given without tools, or from no model answer this run, is footnoted.
      if (body.status === 'succeeded' && typeof output === 'string' && output.trim()) {
        const footnote = resultFootnote(output, currentRunRows);
        if (footnote) {
          output = `${output}\n\n${footnote}`;
          state.ledger.append({ timestamp: new Date().toISOString(), agentId: run.agentId, runId: run.runId, type: 'action', action: 'REPLY_FOOTNOTED', actor: SYSTEM.policy, footnote });
        }
      }
    }
    if (resultKey) state.runs.update(run.runId, { resultKey } as Partial<StoredRun>);
    const done = await finishRun(state, run.runId, body.status === 'succeeded' ? 'DONE' : 'FAILED', {
      actor: `run:${run.agentId}`,
      result: output,
      ...(typeof body.error === 'string' ? { error: redactSecrets(body.error, state.secretValues) } : {}),
    });
    await settleRun(state, done);
    json(res, 200, shownRun(done));
    return;
  }

  // E5-S4 (#1163): readiness rows in fix order, for any signed-in person. Stored state only; no model call.
  if (path === '/api/v1/readiness' && req.method === 'GET') {
    if (!(await identify(req, state)).ok) {
      json(res, 401, { error: 'unauthorized' });
      return;
    }
    json(res, 200, evaluateReadiness(state));
    return;
  }

  // E7-S4 (#1215): read-only lookup over the bundled, allow-listed docs. Any signed-in person; capped, framed as untrusted data.
  if (path === '/api/v1/docs/lookup' && req.method === 'GET') {
    if (!(await identify(req, state)).ok) {
      json(res, 401, { error: 'unauthorized' });
      return;
    }
    const u = new URL(req.url ?? '/', 'http://x');
    const r = lookupDocs({ q: u.searchParams.get('q') ?? undefined, path: u.searchParams.get('path') ?? undefined });
    json(res, r.status, r.body);
    return;
  }

  // #638: the Overworld topology (buildings, state rules, stations) for any signed-in session; read-only, names no secrets.
  if (path === '/api/v1/topology' && req.method === 'GET') {
    const who = await identify(req, state);
    if (!who.ok) {
      json(res, 401, { error: 'unauthorized' });
      return;
    }
    json(res, 200, topologyOf());
    return;
  }

  if (path === '/api/v1/agents' && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'agents.read'))) return;
    json(res, 200, enrichAgents(state, [...state.agents.values()]));
    return;
  }

  const runCreate = path.match(/^\/api\/v1\/agents\/([^/]+)\/(runs|wake)$/);
  if (runCreate && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'agents.wake', { agentId: runCreate[1] });
    if (!principal) return;
    const wakeKey = runCreate[2] === 'wake' ? idempotencyKeyOf(req) : undefined;
    if (wakeKey === null) return json(res, 400, { error: 'invalid_idempotency_key' });
    const body = await readJson(req, MAX_TURN_BODY);
    const tooLong = turnTooLong(body.input);
    if (tooLong) return json(res, 413, tooLong);
    if (body.callbackUrl !== undefined && typeof body.callbackUrl !== 'string') {
      json(res, 400, { error: 'callbackUrl must be a string' });
      return;
    }
    const badModel = badRunModel(body.model);
    if (badModel) {
      json(res, 400, { error: badModel });
      return;
    }
    // Only a caller allowed to say who asked (the ingress) may name the requester. `input.authorId` is whatever the
    // caller wrote and is never an identity.
    const isIngress = authorize({ principal, privilege: 'runs.attest-requester' }).allowed;
    let requestedBy: { provider: string; id: string } | undefined;
    let caller: AuthenticatedCaller | undefined;
    if (body.requestedBy !== undefined) {
      const attest = authorize({ principal, privilege: 'runs.attest-requester' });
      if (!attest.allowed) {
        json(res, 403, { error: 'forbidden', required: attest.required });
        return;
      }
      const rb = body.requestedBy as Record<string, unknown> | null;
      const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 128;
      if (!rb || typeof rb !== 'object' || Array.isArray(rb) || !text(rb.provider) || !text(rb.id)) {
        json(res, 400, { error: 'requestedBy must be { provider, id }, each a string of at most 128 characters' });
        return;
      }
      requestedBy = { provider: rb.provider, id: rb.id };
    }

    if (isIngress && !requestedBy) {
      state.ledger.append({
        timestamp: new Date().toISOString(),
        agentId: runCreate[1],
        type: 'action',
        action: 'WAKE_REFUSED_UNAUTHORIZED_CALLER',
        actor: principal.actor,
      });
      json(res, 403, {
        error: 'unauthorized_caller',
        reason: 'missing requestedBy for external ingress caller',
        required: 'operator',
      });
      return;
    }

    if (requestedBy) {
          const link = state.identityLinks?.resolveLink(requestedBy.provider, requestedBy.id);
      const linkGrants = link ? effectiveGrantsForActor(state, link.actor) : undefined;
      if (linkGrants && !linkGrants.ok) {
        json(res, 503, { error: linkGrants.error });
        return;
      }
      const ingressAuth = authorizeIngress({
        requestedBy,
        agentId: runCreate[1],
        agentKind: agentKindOf(state, runCreate[1]),
        privilege: 'agents.wake',
        owners: ownersOf(state, runCreate[1]),
        ...explicitOwnerAuthField(state, runCreate[1], link?.actor),
        ...(state.principals ? { principals: state.principals } : {}),
        grants: linkGrants?.grants,
        link,
        isIngressCaller: isIngress,
      });

      if (!ingressAuth.allowed) {
        state.ledger.append({
          timestamp: new Date().toISOString(),
          agentId: runCreate[1],
          type: 'action',
          action: 'WAKE_REFUSED_UNAUTHORIZED_CALLER',
          actor: principal.actor,
          payloadSha256: payloadHash(requestedBy),
        });
        json(res, 403, {
          error: ingressAuth.error,
          reason: ingressAuth.reason,
          required: ingressAuth.required,
        });
        return;
      }
      caller = ingressAuth.caller;
    } else if (!isIngress) {
      const resolved = resolvePrincipalCaller(state, principal, runCreate[1], 'agents.wake');
      if (!resolved.ok) {
        json(res, resolved.status, { error: resolved.error });
        return;
      }
      caller = resolved.caller;
    }
    // AM2: the turn id and reply address are the factory's. A message from an ingress that wakes the agent is a turn like
    // any other (the first of a Discord session arrives here); an operator's run is a job and gets neither.
    let input = body.input;
    let from: ReturnType<typeof replyAddress>;
    if (input && typeof input === 'object' && !Array.isArray(input)) {
      const copy = { ...(input as Record<string, unknown>) };
      delete copy.turnId;
      delete copy.replyTo;
      const replyTo = isIngress ? replyAddress(true, caller, copy) : undefined;
      const audience = isIngress ? turnAudience(state, runCreate[1], replyTo, copy, caller?.provider ?? requestedBy?.provider, caller, isIngress) : undefined;
      stripAudienceFields(copy);
      if (replyTo) Object.assign(copy, { turnId: randomUUID(), replyTo });
      if (audience) copy.audience = audience;
      input = copy;
      from = replyTo;
    }
    const team = chooseTeam(state, { agentId: runCreate[1], requested: body.teamId, actor: teamActor(principal, caller), channel: isIngress ? teamChannelOf(from) : undefined });
    if (!team.ok) {
      recordTeamRefusal(state, runCreate[1], principal.actor, team);
      json(res, team.status, team.body);
      return;
    }
    const isMcpCall = Boolean(mcpContextStorage.getStore()?.via);
    // Wake and ingress turns keep the caller inside the stored input. Other runs record it on the run
    // so GET /runs/:id/input can deliver it without changing the stored input shape.
    const embedCallerInInput = !isMcpCall && Boolean(caller && (requestedBy || runCreate[2] === 'wake'));
    const key = wakeKey ? wakeKeyOf(wakeKey, { actor: principal.actor, caller, requestedBy }, body) : undefined;
    const start = () => createRun(state, runCreate[1], {
      actor: principal.actor,
      trigger: isMcpCall ? 'mcp' : (runCreate[2] === 'wake' ? 'manual' : 'api'),
      input,
      callbackUrl: body.callbackUrl as string | undefined,
      model: body.model as string | undefined,
      ...(requestedBy ? { requestedBy } : {}),
      ...(caller ? { caller, embedCallerInInput } : {}),
      ...(team.teamId ? { teamId: team.teamId } : {}),
      // RT9: the first message of a conversation. The ones after it find this run by the same name.
      ...(from && isIngress ? { conversation: turnConversation(input, caller?.actor ?? principal.actor) } : {}),
      factoryTurn: true,
      // A message the ingress passes on from a person is a chat turn; a start by an operator, a program or an add-on is a job.
      job: !(from || requestedBy),
      ...(key ? { wakeKey: key } : {}),
    });
    const out: { status: number; body: unknown; repeated?: boolean } = key ? await wakeOnce(state, runCreate[1], key, start) : await start();
    if (caller && !out.repeated) {
      attachCallerToRunResult(state, out, caller);
    }
    json(res, out.status, out.status < 300 ? shownRun(out.body as Run) : out.body);
    return;
  }

  // #962: the signed-in person's pending delegated actions with an agent, and their decision on one (console/CLI only).
  const pendingList = path.match(/^\/api\/v1\/agents\/([^/]+)\/pending-actions$/);
  if (pendingList && req.method === 'GET') {
    const principal = await requirePrivilege(req, res, state, 'agents.converse', { agentId: pendingList[1] });
    if (!principal) return;
    json(res, 200, { ok: true, pendingActions: listPendingActions(state, pendingList[1], principal.actor) });
    return;
  }
  const pendingDecide = path.match(/^\/api\/v1\/agents\/([^/]+)\/pending-actions\/([^/]+)$/);
  if (pendingDecide && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'agents.converse', { agentId: pendingDecide[1] });
    if (!principal) return;
    const b = (await readJson(req)) as Record<string, unknown>;
    const out = decidePendingAction(state, pendingDecide[1], pendingDecide[2], b?.decision, principal);
    json(res, out.status, out.body);
    return;
  }

  const killMatch = path.match(/^\/api\/v1\/agents\/([^/]+)\/(pause|resume|isolate)$/);
  if (killMatch && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, killMatch[2] === 'pause' ? 'agents.pause' : killMatch[2] === 'resume' ? 'agents.resume' : 'agents.isolate', { agentId: killMatch[1] });
    if (!principal) return;
    const out = await applyKillSwitch(state, killMatch[1], killMatch[2].toUpperCase() as 'PAUSE' | 'RESUME' | 'ISOLATE', principal.actor);
    json(res, out.status, out.body);
    return;
  }

  const updateCheckMatch = path.match(/^\/api\/v1\/agents\/([^/]+)\/updates\/check$/);
  if (updateCheckMatch && req.method === 'POST') {
    const agentId = updateCheckMatch[1];
    const principal = await requirePrivilege(req, res, state, 'agents.update.read', { agentId });
    if (!principal) return;
    const agent = state.agents.get(agentId);
    if (!agent) {
      json(res, 404, { error: 'not_found' });
      return;
    }
    if (agent.createdFrom === 'configuration') return json(res, 409, { error: 'configuration_agent', message: 'an agent created from a configuration runs the pinned runtime, which the factory moves, not a repository release' });
    const update = await checkAgentUpdate(agent, process.env.FACTORY_AGENT_SOURCE_TOKEN, state.releaseFetch);
    Object.assign(agent, update);
    registryOf(state).save(agent);
    json(res, 200, update);
    return;
  }

  const updateInstallMatch = path.match(/^\/api\/v1\/agents\/([^/]+)\/updates\/install$/);
  if (updateInstallMatch && req.method === 'POST') {
    const agentId = updateInstallMatch[1];
    const principal = await requirePrivilege(req, res, state, 'agents.update.install', { agentId });
    if (!principal) return;
    const agent = state.agents.get(agentId);
    if (!agent) {
      json(res, 404, { error: 'not_found' });
      return;
    }
    if (agent.createdFrom === 'configuration') return json(res, 409, { error: 'configuration_agent', message: 'an agent created from a configuration runs the pinned runtime, which the factory moves, not a repository release' });
    const out = await installOfferedUpdate(state, agent, await readJson(req), principal.actor);
    json(res, out.status, out.body);
    return;
  }

  // AM5 (GAP-521): the read privilege shows that a run happened; what was said in it follows `run-view.ts`.
  if (path === '/api/v1/runs' && req.method === 'GET') {
    const reader = await requirePrivilege(req, res, state, 'runs.read');
    if (!reader) return;
    const url = new URL(req.url ?? '/', 'http://factory.local');
    const runs = state.runs.list({ agentId: url.searchParams.get('agent'), active: url.searchParams.get('active') === 'true' });
    const limit = url.searchParams.has('limit') ? Math.max(1, Math.min(1000, parseInt(url.searchParams.get('limit')!, 10) || 50)) : undefined;
    const offset = url.searchParams.has('offset') ? Math.max(0, parseInt(url.searchParams.get('offset')!, 10) || 0) : 0;
    const paged = limit !== undefined ? runs.slice(offset, offset + limit) : runs;
    json(res, 200, paged.map((r) => listedRun(state, reader, r)));
    return;
  }

  const runGet = path.match(/^\/api\/v1\/runs\/([^/]+)$/);
  if (runGet && req.method === 'GET') {
    const reader = await requirePrivilege(req, res, state, 'runs.read');
    if (!reader) return;
    const run = state.runs.get(runGet[1]);
    json(res, run ? 200 : 404, run ? openedRun(state, reader, run) : { error: 'not_found' });
    return;
  }

  const runLogs = path.match(/^\/api\/v1\/runs\/([^/]+)\/logs$/);
  if (runLogs && req.method === 'GET') {
    // Same runs.read gate as get_run, before the lookup, so an unsigned caller gets 401.
    const viewer = await requirePrivilege(req, res, state, 'runs.read');
    if (!viewer) return;
    const run = state.runs.get(runLogs[1]);
    if (!run) {
      json(res, 404, { error: 'not_found' });
      return;
    }
    if (!openRunContent(state, viewer, run)) {
      json(res, 403, { error: 'run_content_private', message: "Only the person who asked, the agent's owners and admins can read this run's log." });
      return;
    }
    if (!run.taskHandle) {
      json(res, 404, { error: 'no_logs' });
      return;
    }
    const reader = state.deployProvider?.readRunLogs;
    if (!reader) {
      json(res, 501, { error: 'logs_unsupported' });
      return;
    }
    const url = new URL(req.url ?? '/', 'http://factory.local');
    const limit = runLogLimit(url.searchParams.get('limit'));
    const cursor = url.searchParams.get('cursor') || undefined;
    try {
      // SK4: a pool container writes its log under the pool's compute.
      const page = await reader.call(state.deployProvider!, run.startedFrom === 'pool' ? READY_POOL_COMPUTE : run.agentId, run.taskHandle, { limit, ...(cursor ? { cursor } : {}) });
      const indexed = (page.lines ?? []).map((line, index) => ({
        index,
        ts: typeof line.ts === 'string' ? line.ts : '',
        message: redactRunLog(typeof line.message === 'string' ? line.message : '', state.secretValues),
      }));
      indexed.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.index - b.index));
      json(res, 200, {
        lines: indexed.map(({ ts, message }) => ({ ts, message })),
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      });
    } catch {
      // Do not copy the provider error: it names ARNs.
      json(res, 502, { error: 'logs_unavailable' });
    }
    return;
  }

  const resetMatch = path.match(/^\/api\/v1\/agents\/([^/]+)\/reset$/);
  if (resetMatch && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'agents.reset');
    if (!principal) return;
    const out = await resetAgent(state, resetMatch[1], principal.actor);
    // #1330: resetting the holder returns every conversation it was holding to the front door.
    if (out.status === 200) clearHoldsForHolder(state, resetMatch[1], principal.actor);
    json(res, out.status, out.body);
    return;
  }

  const runCancel = path.match(/^\/api\/v1\/runs\/([^/]+)\/cancel$/);
  if (runCancel && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'runs.cancel');
    if (!principal) return;
    const run = state.runs.get(runCancel[1]);
    if (!run) {
      json(res, 404, { error: 'not_found' });
      return;
    }
    json(res, 200, listedRun(state, principal, await finishRun(state, run.runId, 'CANCELLED', { actor: principal.actor })));
    return;
  }

  const convoMatch = path.match(/^\/api\/v1\/agents\/([^/]+)\/conversation$/);
  if (convoMatch && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'agents.converse', { agentId: convoMatch[1] });
    if (!principal) return;
    const agent = state.agents.get(convoMatch[1]);
    if (!agent) {
      json(res, 404, { error: 'not_found' });
      return;
    }
    const refused = handoffRefusal(state, agent);
    if (refused) {
      state.ledger.append({
        timestamp: new Date().toISOString(),
        agentId: agent.id,
        runId: onlyRun(state, agent.id)?.runId,
        type: 'action',
        action: 'CONVERSATION_REFUSED_BUDGET_EXCEEDED',
        actor: SYSTEM.policy,
      });
      json(res, 402, { error: 'budget_exceeded', window: refused });
      return;
    }
    const rawBody = (await readJson(req, MAX_TURN_BODY)) as Record<string, unknown>;
    const tooLong = turnTooLong(rawBody.input !== undefined ? rawBody.input : rawBody);
    if (tooLong) return json(res, 413, tooLong);
    const isIngress = authorize({ principal, privilege: 'runs.attest-requester' }).allowed;
    let requestedBy: { provider: string; id: string } | undefined;
    if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
      if (rawBody.requestedBy !== undefined) {
        const attest = authorize({ principal, privilege: 'runs.attest-requester' });
        if (!attest.allowed) {
          json(res, 403, { error: 'forbidden', required: attest.required });
          return;
        }
        const rb = rawBody.requestedBy as Record<string, unknown> | null;
        const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 128;
        if (!rb || typeof rb !== 'object' || Array.isArray(rb) || !text(rb.provider) || !text(rb.id)) {
          json(res, 400, { error: 'requestedBy must be { provider, id }, each a string of at most 128 characters' });
          return;
        }
        requestedBy = { provider: rb.provider, id: rb.id };
      }
    }

    if (isIngress && !requestedBy) {
      state.ledger.append({
        timestamp: new Date().toISOString(),
        agentId: agent.id,
        runId: onlyRun(state, agent.id)?.runId,
        type: 'action',
        action: 'CONVERSATION_REFUSED_UNAUTHORIZED_CALLER',
        actor: principal.actor,
      });
      json(res, 403, {
        error: 'unauthorized_caller',
        reason: 'missing requestedBy for external ingress caller',
        required: 'operator',
      });
      return;
    }

    let caller: AuthenticatedCaller | undefined;
    if (requestedBy) {
          const link = state.identityLinks?.resolveLink(requestedBy.provider, requestedBy.id);
      const linkGrants = link ? effectiveGrantsForActor(state, link.actor) : undefined;
      if (linkGrants && !linkGrants.ok) {
        json(res, 503, { error: linkGrants.error });
        return;
      }
      const ingressAuth = authorizeIngress({
        requestedBy,
        agentId: agent.id,
        agentKind: effectiveAgentKind(agent),
        privilege: 'agents.converse',
        owners: ownersOf(state, agent.id),
        ...explicitOwnerAuthField(state, agent.id, link?.actor),
        ...(state.principals ? { principals: state.principals } : {}),
        grants: linkGrants?.grants,
        link,
        isIngressCaller: isIngress,
      });
      if (!ingressAuth.allowed) {
        state.ledger.append({
          timestamp: new Date().toISOString(),
          agentId: agent.id,
          runId: onlyRun(state, agent.id)?.runId,
          type: 'action',
          action: 'CONVERSATION_REFUSED_UNAUTHORIZED_CALLER',
          actor: principal.actor,
          payloadSha256: payloadHash(requestedBy),
        });
        json(res, 403, {
          error: ingressAuth.error,
          reason: ingressAuth.reason,
          required: ingressAuth.required,
        });
        return;
      }
      caller = ingressAuth.caller;
    }
    // AM2: every delivered turn says who is speaking. A person conversing directly (the console) speaks as themselves.
    if (!caller && !isIngress) {
      const resolved = resolvePrincipalCaller(state, principal, agent.id, 'agents.converse');
      if (!resolved.ok) {
        json(res, resolved.status, { error: resolved.error });
        return;
      }
      caller = resolved.caller;
    }
    const fields = parseSpeakAsFromRequest(req, rawBody && typeof rawBody === 'object' ? rawBody : undefined);
    const clientActor = principal.actor;
    const wantsSpeakAs = Boolean(fields.speaker || fields.conversationId || clientHasSpeakAsGrant(state, clientActor));
    let conversationId: string | undefined;
    let delivered = leanDeliveredCaller(caller);
    if (wantsSpeakAs) {
      const applied = applySpeakAs(state, { client: clientActor, targetAgentId: agent.id, fields });
      if (!applied.ok) {
        json(res, applied.status, { error: applied.error, message: applied.message });
        return;
      }
      const teamDelivered = overlayTeamSpeakAs(state, agent.id, applied.delivered);
      delivered = teamDelivered;
      conversationId = applied.conversation.id;
      // Role mapping is from the speak-as actor (and their team membership), never the via client (agent:rosie).
      // Factory roles come from the speaker's own fleet grants, so an operator is not narrowed and a forged roles list is not trusted.
      const speakerRoles = factoryRolesForSpeaker(state, teamDelivered.actor);
      caller = {
        actor: teamDelivered.actor,
        role: teamDelivered.isOwner ? 'agent-owner' : 'agent-member',
        roles: speakerRoles,
        verified: true,
        channel: teamDelivered.channel,
        via: teamDelivered.via,
        assurance: teamDelivered.assurance,
        mode: teamDelivered.mode,
        ...(teamDelivered.name ? { name: teamDelivered.name } : {}),
        ...(teamDelivered.relationship ? { relationship: teamDelivered.relationship } : {}),
        isOwner: teamDelivered.isOwner === true,
        ...(teamDelivered.agentRoles?.length ? { agentRoles: teamDelivered.agentRoles } : { agentRoles: [] }),
      };
      delivered = leanDeliveredCaller(caller) ?? teamDelivered;
    }
    const turnId = randomUUID();

    // Input hygiene: unwrap body.input if sent as { input, requestedBy }, strip unverified caller
    let payload = (rawBody && typeof rawBody === 'object' && 'input' in rawBody && rawBody.input !== undefined) ? rawBody.input : rawBody;
    if (typeof payload === 'string') {
      payload = { text: payload };
    }
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const copy = { ...(payload as Record<string, unknown>) };
      // RT9: the team is a field of the request, not of the message.
      if (payload === rawBody) delete copy.teamId;
      delete copy.caller;
      delete copy.onBehalfOf;
      delete copy.speaker;
      delete copy.asUser;
      delete copy.assurance;
      delete copy.channel;
      delete copy.mode;
      delete copy.conversationId;
      delete copy.waitSeconds;
      // AM2: the turn id and reply address are the factory's to set, never the sender's.
      delete copy.turnId;
      delete copy.replyTo;
      const visibleCaller = delivered ?? (caller ? { ...caller } : undefined);
      if (visibleCaller) {
        copy.caller = { ...visibleCaller };
      }
      copy.turnId = turnId;
      if (conversationId) copy.conversationId = conversationId;
      const replyTo = replyAddress(isIngress, caller, copy);
      const audience = replyTo || isIngress ? turnAudience(state, agent.id, replyTo, copy, caller?.provider ?? requestedBy?.provider, delivered ?? caller, isIngress) : undefined;
      stripAudienceFields(copy);
      if (replyTo) copy.replyTo = replyTo;
      if (audience) copy.audience = audience;
      payload = copy;
    } else if (payload === undefined) {
      const emptyAudience = turnAudience(
        state,
        agent.id,
        isIngress ? undefined : { channel: 'console' },
        {},
        caller?.provider ?? requestedBy?.provider,
        delivered ?? caller,
        isIngress,
      );
      payload = {
        ...(delivered ?? caller ? { caller: { ...(delivered ?? caller)! } } : {}),
        turnId,
        ...(conversationId ? { conversationId } : {}),
        ...(isIngress
          ? { audience: emptyAudience }
          : { replyTo: { channel: 'console' }, audience: emptyAudience }),
      };
    }
    const shaped = payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as { turnId?: string; replyTo?: { channel?: string; channelId?: string } }) : undefined;
    const replyTo = shaped?.replyTo;
    const answerable = shaped?.turnId === turnId ? { turnId, ...(conversationId ? { conversationId } : {}), ...(delivered ? { caller: delivered } : {}) } : {};

    // E5-S2: read before the hand-off, which may start a run that did not exist when the person sent the turn.
    // E7-S7: a conversation handed to another agent routes there, with the hand-off summary and page context.
    const routed = caller ? routeToHolder(state, agent.id, caller.actor, caller.channel ?? 'console', payload) : { agentId: agent.id, payload };
    const target = routed.agentId === agent.id ? agent : (state.agents.get(routed.agentId) ?? agent);
    const team = chooseTeam(state, { agentId: target.id, requested: rawBody?.teamId, actor: teamActor(principal, caller), channel: isIngress ? teamChannelOf(replyTo) : undefined });
    if (!team.ok) {
      recordTeamRefusal(state, target.id, principal.actor, team);
      json(res, team.status, team.body);
      return;
    }
    // The answerable turn belongs to whoever receives it: a routed turn is answered by the holder, not the front door.
    if (replyTo?.channel === 'console' && caller) rememberConsoleTurn(state, turnId, target.id, caller.actor, { via: delivered?.via ?? caller.via, conversationId, ...(target.id !== agent.id ? { frontDoorAgentId: agent.id } : {}) });
    const causeBeforeSend = consoleSendCause(state, target.id);
    const handed = await handOff(state, target, principal.actor, routed.payload, { requestedBy, caller, ...(team.teamId ? { teamId: team.teamId } : {}) });

    let replyText: string | undefined;
    const waitSeconds = typeof rawBody?.waitSeconds === 'number' && Number.isFinite(rawBody.waitSeconds)
      ? Math.max(0, Math.min(25, rawBody.waitSeconds))
      : 0;
    if (waitSeconds > 0 && handed.status < 300 && handed.body.state !== 'FAILED') {
      const start = Date.now();
      const maxMs = waitSeconds * 1000;
      while (Date.now() - start < maxMs) {
        const found = (state.consoleReplies ?? []).find((r) => r.turnId === turnId);
        if (found) {
          replyText = found.content;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }

    const replyBody = replyText !== undefined ? { reply: replyText, status: 'completed' } : { status: 'queued' };
    // E5-S2: say why no reply can arrive, instead of leaving the console silent.
    const sendCause = replyText === undefined ? causeBeforeSend : undefined;
    const causeBody = sendCause ? { cause: sendCause } : {};
    json(res, handed.status, handed.status >= 300 ? { ...handed.body, ...causeBody } : { ...handed.body, ...answerable, ...replyBody, ...causeBody });
    return;
  }

  // AM5: the console asks the agent, through the factory, for a person's conversations or a conversation's last turns.
  // The factory never opens a notebook: it relays the request as a turn and the agent answers it (`/runs/:id/reply`).
  // Reading someone else's conversations needs `conversations.read-others` and is ledgered.
  const convReq = path.match(/^\/api\/v1\/agents\/([^/]+)\/conversation-requests$/);
  if (convReq && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'agents.converse', { agentId: convReq[1] });
    if (!principal) return;
    const body = (await readJson(req)) as { op?: unknown; conversation?: unknown; limit?: unknown; subject?: unknown; teamId?: unknown };
    const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
    if (body.op !== 'list' && body.op !== 'turns') {
      json(res, 400, { error: "op must be 'list' or 'turns'" });
      return;
    }
    if (body.conversation !== undefined && !text(body.conversation, 128)) {
      json(res, 400, { error: 'conversation must be a name or id of at most 128 characters' });
      return;
    }
    if (body.limit !== undefined && !(Number.isInteger(body.limit) && (body.limit as number) >= 1 && (body.limit as number) <= 20)) {
      json(res, 400, { error: 'limit must be a whole number from 1 to 20' });
      return;
    }
    // The subject must be an actor the ledger can record in clear, or the admin read would go unrecorded.
    if (body.subject !== undefined && !(typeof body.subject === 'string' && /^[A-Za-z0-9:._@+-]{1,256}$/.test(body.subject))) {
      json(res, 400, { error: 'subject must be an actor' });
      return;
    }
    const refuse = (status: number, action: string, out: Record<string, unknown>) => {
      state.ledger.append({ timestamp: new Date().toISOString(), agentId: convReq[1], type: 'action', action, actor: principal.actor });
      json(res, status, out);
    };
    // A conversation request is a person's; the ingress service speaks for others and may not make one.
    if (authorize({ principal, privilege: 'runs.attest-requester' }).allowed) {
      refuse(403, 'CONVERSATION_REQUEST_REFUSED', { error: 'forbidden', reason: 'a conversation request is made by a person, not the ingress' });
      return;
    }
    const effectivePerson = principal.onBehalfOf ?? principal.actor;
    const subject = typeof body.subject === 'string' ? body.subject : undefined;
    const othersRead = subject !== undefined && subject !== effectivePerson && subject !== principal.actor;
    if (othersRead && !authorize({ principal, privilege: 'conversations.read-others' }).allowed) {
      refuse(403, 'CONVERSATION_REQUEST_REFUSED', { error: 'forbidden', required: 'admin', requiredRole: 'admin' });
      return;
    }
    const agent = state.agents.get(convReq[1]);
    if (!agent) {
      json(res, 404, { error: 'not_found' });
      return;
    }
    const refused = handoffRefusal(state, agent);
    if (refused) {
      refuse(402, 'CONVERSATION_REFUSED_BUDGET_EXCEEDED', { error: 'budget_exceeded', window: refused });
      return;
    }
    const turnId = randomUUID();
    const resolvedConvCaller = resolvePrincipalCaller(state, principal, agent.id, 'agents.converse');
    if (!resolvedConvCaller.ok) {
      json(res, resolvedConvCaller.status, { error: resolvedConvCaller.error });
      return;
    }
    const caller = resolvedConvCaller.caller;
    // RT9: each team's memory is its own, so the question goes to one of them.
    const team = chooseTeam(state, { agentId: agent.id, requested: body.teamId, actor: teamActor(principal, caller) });
    if (!team.ok) {
      recordTeamRefusal(state, agent.id, principal.actor, team);
      json(res, team.status, team.body);
      return;
    }
    const request = { op: body.op, ...(body.conversation ? { conversation: body.conversation } : {}), ...(body.limit ? { limit: body.limit } : {}), ...(othersRead ? { subject } : {}) };
    const payload = { kind: 'conversation-request', request, caller, turnId, replyTo: { channel: 'console' } };
    rememberConsoleTurn(state, turnId, agent.id, caller.actor);
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: agent.id,
      runId: onlyRun(state, agent.id)?.runId,
      type: 'action',
      // AM5: an admin reading another person's conversation is always on the record.
      action: othersRead ? 'CONVERSATION_READ_BY_ADMIN' : 'CONVERSATION_REQUESTED',
      actor: principal.actor,
      turnId,
      ...(othersRead ? { subject } : {}),
      content: request,
    });
    const handed = await handOff(state, agent, principal.actor, payload, { caller, factoryKind: 'conversation-request', ...(team.teamId ? { teamId: team.teamId } : {}) });
    json(res, handed.status, handed.status >= 300 ? handed.body : { ...handed.body, turnId });
    return;
  }

  // AM2: the replies to this person's console turns with this agent, after `after` (a sequence number). Only the person
  // who asked can read them; an admin reading someone else's conversation goes through the agent (AM5), not here.
  const repliesMatch = path.match(/^\/api\/v1\/agents\/([^/]+)\/replies$/);
  if (repliesMatch && req.method === 'GET') {
    const principal = await requirePrivilege(req, res, state, 'agents.converse', { agentId: repliesMatch[1] });
    if (!principal) return;
    const aliases = consoleReaderAliases(state, principal);
    const url = new URL(req.url ?? '/', 'http://factory.local');
    const after = Number(url.searchParams.get('after') ?? 0) || 0;
    const conversationId = url.searchParams.get('conversationId') ?? undefined;
    const replies = (state.consoleReplies ?? [])
      .filter((r) => (r.agentId === repliesMatch[1] || r.frontDoorAgentId === repliesMatch[1]) && r.seq > after)
      .filter((r) => {
        if (conversationId) return r.conversationId === conversationId && (r.via === principal.actor || aliases.has(r.actor));
        return aliases.has(r.actor) || r.via === principal.actor;
      })
      .map(({ seq, turnId, runId, content, footnote, at, conversationId: cid, agentId, frontDoorAgentId }) => ({
        seq,
        turnId,
        runId,
        content,
        ...(footnote ? { footnote } : {}),
        at,
        ...(cid ? { conversationId: cid } : {}),
        agentId,
        ...(frontDoorAgentId ? { frontDoorAgentId } : {}),
      }));
    const dms = conversationId
      ? []
      : consoleDmStoreOf(state)
          .readForAgent(repliesMatch[1], aliases, after)
          .map(({ seq, runId, content, footnote, at, agentId }) => ({
            seq,
            runId,
            content,
            ...(footnote ? { footnote } : {}),
            at,
            kind: 'dm' as const,
            unprompted: true as const,
            unread: false as const,
            agentId,
          }));
    const merged = [...replies, ...dms].sort((a, b) => a.seq - b.seq);
    const cause = consoleFeedCause(state, repliesMatch[1], { actor: principal.actor, aliases });
    const handoff = activeHandoffFor(state, repliesMatch[1], principal.actor, aliases);
    json(res, 200, { replies: merged, handoff, ...(conversationId ? { conversationId } : {}), ...(cause ? { cause } : {}) });
    return;
  }

  // #1330: the signed-in person returns their own conversation with this front-door agent from whoever currently holds it.
  const operatorHandbackMatch = path.match(/^\/api\/v1\/agents\/([^/]+)\/handback$/);
  if (operatorHandbackMatch && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'agents.converse', { agentId: operatorHandbackMatch[1] });
    if (!principal) return;
    if (!state.agents.has(operatorHandbackMatch[1])) {
      json(res, 404, { error: 'not_found' });
      return;
    }
    const aliases = consoleReaderAliases(state, principal);
    json(res, 200, operatorHandback(state, operatorHandbackMatch[1], principal.actor, aliases));
    return;
  }

  if (path === '/api/v1/ledger/verify' && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'ledger.read'))) return;
    const anchors = state.ledgerSink ? await state.ledgerSink.list() : [];
    const live = state.ledger.verify(anchors);
    // LG2: verification covers every segment. The live one is checked against its write-once copy, the sealed ones too.
    const all = live.ok ? await state.ledger.verifyAll?.() : undefined;
    const result = { ...live, ...(all ? { ok: all.ok, rows: all.rows, segments: all.segments } : {}) };
    json(res, result.ok ? 200 : 409, { ...result, worm: Boolean(state.ledgerSink) });
    return;
  }

  if (path === '/api/v1/ledger' && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'ledger.read'))) return;
    const url = new URL(req.url ?? '/', 'http://factory.local');
    const whole = (name: string) => (/^\d{1,9}$/.test(url.searchParams.get(name) ?? '') ? Number(url.searchParams.get(name)) : undefined);
    const limit = url.searchParams.has('limit') ? Math.max(1, Math.min(1000, whole('limit') || 50)) : undefined;
    try {
      json(res, 200, state.ledger.query({
        agent: url.searchParams.get('agent') || url.searchParams.get('agentId') || undefined,
        from: url.searchParams.get('from'),
        to: url.searchParams.get('to'),
        ...(limit !== undefined ? { limit, offset: whole('offset') ?? 0 } : {}),
      }));
    } catch (err) {
      if (!(err instanceof LedgerRangeError)) throw err;
      json(res, 400, { error: err.code, message: err.message });
    }
    return;
  }

  if (path === '/api/v1/ledger' && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'ledger.ingest');
    if (!principal) return;
    const event = (await readJson(req)) as { agentId?: string; type?: string; [k: string]: unknown };
    if (!event.agentId || !event.type) {
      json(res, 400, { error: 'agentId and type required' });
      return;
    }
    if (!INGEST_TYPES.has(event.type)) {
      json(res, 400, { error: `type must be one of ${[...INGEST_TYPES].join(', ')}` });
      return;
    }
    // The gatekeeper-egress verified the run token, so it may attest the run as the actor. Other writers may not.
    const isGatekeeperEgress = authorize({ principal, privilege: 'ledger.attest-run-actor' }).allowed;
    const run = typeof event.runId === 'string' ? state.runs.get(event.runId) : undefined;
    if (isGatekeeperEgress && event.runId !== undefined && (!run || run.agentId !== event.agentId)) {
      json(res, 400, { error: 'runId does not belong to agentId' });
      return;
    }
    const actor = isGatekeeperEgress && run && event.actor === `run:${run.agentId}` ? event.actor : principal.actor;
    // GAP-520: a row sent again by its writer is acknowledged and changes nothing. Nothing is awaited between this check
    // and the append, so two copies arriving together are one row.
    if (event.eventId !== undefined) {
      if (typeof event.eventId !== 'string' || !EVENT_ID.test(event.eventId)) {
        json(res, 400, { error: 'invalid_event_id' });
        return;
      }
      const earlier = ledgerIndexOf(state).events.get(eventKey(actor, event.eventId));
      if (earlier) {
        const same = earlier.agentId === event.agentId && earlier.type === event.type && earlier.runId === event.runId && (!isGatekeeperEgress || earlier.costUsd === event.costUsd);
        json(res, same ? 200 : 409, same ? { ok: true, eventId: event.eventId, duplicate: true } : { error: 'event_id_conflict', message: 'this event id was used for a different row' });
        return;
      }
    }
    // E1.5 (#296) & #345: parent and trigger attribution come from the run record; a writer's own parent/trigger fields are dropped.
    const { parentRunId: _callerParentRun, parentAgentId: _callerParentAgent, trigger: _callerTrigger, work: claimedWork, ...fields } = event;
    // GAP-551: what kind of work a model call was for is decided here too; only `background` is taken from the egress.
    const work = event.type === 'llm' && run ? workOfCall(workOf(run), isGatekeeperEgress && claimedWork === 'background') : undefined;
    const stored = state.ledger.append({
      ...fields,
      ...(run?.trigger ? { trigger: run.trigger } : {}),
      ...(work ? { work } : {}),
      ...(run?.parentRunId ? { parentRunId: run.parentRunId, parentAgentId: run.parentAgentId } : {}),
      ...(isGatekeeperEgress ? {} : { costUsd: undefined }),
      agentId: event.agentId,
      type: event.type,
      actor,
      timestamp: new Date().toISOString(),
    });
    if (isGatekeeperEgress && stored.type === 'llm' && typeof stored.costUsd === 'number') {
      if (run && run.trigger === 'smoke') {
        state.smokeRunSpend ??= new Map();
        const current = state.smokeRunSpend.get(run.runId) ?? 0;
        const updated = current + stored.costUsd;
        state.smokeRunSpend.set(run.runId, updated);
        const limit = state.smokeBudgetUsd?.perRun ?? 0.25;

        const inputObj = (run.input && typeof run.input === 'object') ? (run.input as Record<string, unknown>) : {};
        const activationId = typeof inputObj.activationId === 'string' ? inputObj.activationId : undefined;
        let cumulativeActivationSpend = 0;
        if (activationId) {
          state.smokeActivationSpend ??= new Map();
          const currentAct = state.smokeActivationSpend.get(activationId) ?? 0;
          cumulativeActivationSpend = currentAct + stored.costUsd;
          state.smokeActivationSpend.set(activationId, cumulativeActivationSpend);
        }
        const perActivationLimit = state.smokeBudgetUsd?.perActivation ?? 1.00;

        if (updated > limit || (activationId && cumulativeActivationSpend > perActivationLimit)) {
          const live = state.runs.get(run.runId);
          if (live && !isTerminal(live.state) && live.state !== 'BLOCKED_BUDGET_EXCEEDED') {
            blockRun(state, live.runId, 'BLOCKED_BUDGET_EXCEEDED', SYSTEM.policy);
          }
        }
      } else {
        // E2.1 (#297): a helper run's spend is its parent's: charged to the parent agent, in the parent run, no line item.
        const payer = run ? budgetHolder(run) : { agentId: stored.agentId, runId: stored.runId as string, parent: false };
        const agent = state.agents.get(payer.agentId);
        const isBuiltin = Boolean(agent?.isBuiltin || agent?.category === 'builtin' || SYSTEM_SERVICE_IDS.has(payer.agentId)) || isHouseStaff(payer.agentId);
        const effectiveLimits = effectiveAgentBudgetUsd(state, agent, true);
        // `before` must be read before the spend is added, or a crossing is never detected.
        const beforeStanding = checkStanding({ limits: effectiveLimits, spend: state.spend.get(payer.agentId, payer.runId) });
        const before = beforeStanding.inGoodStanding ? undefined : beforeStanding.window;
        state.spend.add(payer.agentId, payer.runId, stored.costUsd, stored.timestamp, spendDetail(stored));
        // GAP-261: a step's report is fired, not awaited: a model call never waits on waking the plan's owner.
        chargeAccount(state, run, stored.costUsd).catch((err) => console.error(`[spend-accounts] charge failed: ${err instanceof Error ? err.message : String(err)}`));
        if (stored.credentialMode === 'subscription' && typeof stored.connection === 'string' && stored.connection) {
          let connView = getCachedSubscriptionView(state, stored.connection);
          if (!connView) {
            connView = await getSubscriptions(state).get(stored.connection).catch(() => undefined);
            if (connView) cacheSubscriptionView(state, connView);
          }
          getSubscriptionCaps(state).recordLlmUsage({
            connection: stored.connection,
            agentId: payer.agentId,
            inputTokens: stored.inputTokens,
            outputTokens: stored.outputTokens,
            timestamp: stored.timestamp,
          });
        }
        // M5(8): $0 calls (costUsd <= 0) never cross USD budget ceilings or block runs for budget.
        if (!isBuiltin && stored.costUsd > 0) {
          const afterStanding = checkStanding({ limits: effectiveLimits, spend: state.spend.get(payer.agentId, payer.runId) });
          const after = afterStanding.inGoodStanding ? undefined : afterStanding.window;
          // Alert once per crossing, even if the run already finished; block only a run that is still live.
          if (after && after !== before) {
            const alert = state.ledger.append({
              timestamp: new Date().toISOString(),
              agentId: payer.agentId,
              runId: payer.runId,
              type: 'budget.alert',
              action: `BUDGET_${after.toUpperCase()}_EXCEEDED`,
              actor: SYSTEM.policy,
            });
            await routeEvents(state, alert);
          }
          const live = run ? state.runs.get(run.runId) : undefined;
          if (after && live && !isTerminal(live.state) && live.state !== 'BLOCKED_BUDGET_EXCEEDED') {
            blockRun(state, live.runId, 'BLOCKED_BUDGET_EXCEEDED', SYSTEM.policy);
          }
        }
      }
    }
    if (isGatekeeperEgress && stored.type === 'action' && stored.action === 'MODEL_FAILOVER') {
      const connId =
        typeof stored.connection === 'string'
          ? stored.connection
          : typeof stored.requestedModel === 'string'
            ? catalogEntryOf(state, stored.requestedModel)?.connection
            : undefined;
      if (connId && !getCachedSubscriptionView(state, connId)) {
        const fetched = await getSubscriptions(state).get(connId).catch(() => undefined);
        if (fetched) cacheSubscriptionView(state, fetched);
      }
      getSubscriptionCaps(state).notifyPricedFallbackIfNeeded({
        agentId: stored.agentId,
        model: typeof stored.model === 'string' ? stored.model : undefined,
        requestedModel: typeof stored.requestedModel === 'string' ? stored.requestedModel : undefined,
        connection: connId,
        failoverReason: typeof stored.failoverReason === 'string' ? stored.failoverReason : undefined,
        resetAt: typeof stored.resetAt === 'string' ? stored.resetAt : undefined,
      });
    }
    await routeEvents(state, stored);
    // The id comes back only from a control plane that counts a repeat once, so a writer knows it may send again.
    json(res, 201, { ok: true, ...(stored.eventId ? { eventId: stored.eventId } : {}) });
    return;
  }

  // §6.9 M3, M5(1): the models this factory offers, scoped so personal BYOM entries are visible only to their owner and Factory Admins.
  if (path === '/api/v1/models' && req.method === 'GET') {
    const principal = await requirePrivilege(req, res, state, 'models.read');
    if (!principal) return;
    const visible = visibleModelsForPrincipal(state, principal);
    json(res, 200, {
      models: visible,
      offered: visible,
      staged: state.modelStore?.listStaged() ?? [],
      // M2: what an agent gets when its policy names no models.
      default: defaultModelOf(state) ?? null,
      templates: AI_PROVIDER_TEMPLATES,
    });
    return;
  }

  // E7-S3 (#1214): which first-run steps are done (booleans and step names only; a read of live state).
  if (path === '/api/v1/first-run/steps' && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'policy.budget.read'))) return;
    json(res, 200, firstRunSteps(state, FACTORY_MANAGER_ID, modelRouteCause(state) === undefined));
    return;
  }

  // E5-S9 (#1168): one admin action admits the Factory Manager which carries no budget (idempotent, ledgered).
  if (path === '/api/v1/factory-manager/admit' && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'registry.register');
    if (!principal) return;
    const out = await admitFactoryManager(state, principal, changeReason(req, 'Factory Manager admitted'));
    json(res, out.status, out.body);
    return;
  }

  // E7-S5 (#1216): the same admin action for the Agent Builder (delegatedOps agents.build, no budget; idempotent, ledgered).
  if (path === '/api/v1/agent-builder/admit' && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'registry.register');
    if (!principal) return;
    const out = await admitAgentBuilder(state, principal, changeReason(req, 'Agent Builder admitted'));
    json(res, out.status, out.body);
    return;
  }

  // E7-S6 (#1217): the same admin action for the Skill Builder (delegatedOps skills.build, no budget; idempotent, ledgered).
  if (path === '/api/v1/skill-builder/admit' && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'registry.register');
    if (!principal) return;
    const out = await admitSkillBuilder(state, principal, changeReason(req, 'Skill Builder admitted'));
    json(res, out.status, out.body);
    return;
  }

  // Chuck Finley is house staff. Admission does not wait for a model.
  if (path === '/api/v1/finley/admit' && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'registry.register');
    if (!principal) return;
    const out = await admitFinley(state, principal, changeReason(req, 'Chuck Finley admitted'));
    if (out.status === 200) syncManagerHandoffs(state);
    json(res, out.status, out.body);
    return;
  }

  // E5-S8: the last recorded probe of a model (default model when none is named). A read of the stored record; no live call, no tokens.
  if (path === '/api/v1/models/probe' && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'models.read'))) return;
    const named = (new URL(req.url ?? '/', 'http://factory.local').searchParams.get('model') ?? '').trim();
    const model = named || defaultModelOf(state) || null;
    json(res, 200, { model, probe: model ? (readModelProbe(state.policies, model) ?? null) : null });
    return;
  }

  // Admin-only operator probe: talks to a catalog model through gatekeeper-egress complete() (no provider keys on the CP).
  if (path === '/api/v1/models/probe' && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'models.manage');
    if (!principal) return;
    const body = (await readJson(req)) as { model?: unknown; kind?: unknown; max_tokens?: unknown; prompt?: unknown };
    const model = typeof body.model === 'string' ? body.model.trim() : '';
    if (!model) {
      json(res, 400, { error: 'invalid_request', message: 'model is required' });
      return;
    }
    const kind = body.kind === 'long' ? 'long' : 'json';
    if (body.kind !== undefined && body.kind !== 'json' && body.kind !== 'long') {
      json(res, 400, { error: 'invalid_request', message: 'kind must be json or long' });
      return;
    }
    const caps = modelCapabilities(model);
    if (caps.kind !== 'chat') {
      json(res, 400, { error: 'not_a_chat_model', message: `${model} is a ${caps.kind} generator, not a chat model` });
      return;
    }
    const catalog = state.modelStore ? state.modelStore.toEgressCatalog() : (state.modelCatalog ?? {});
    if (!Object.hasOwn(catalog, model)) {
      json(res, 404, { error: 'unknown_model', message: `no admitted model "${model}"` });
      return;
    }
    const base = state.gatekeeperEgressUrl?.replace(/\/$/, '');
    const token = state.gatekeeperEgressToken;
    if (!base || !token) {
      recordModelProbe(state.policies, model, { ok: false, code: 503 });
      json(res, 503, { error: 'probe_unavailable', message: 'gatekeeper egress is not configured' });
      return;
    }
    const maxTokens = typeof body.max_tokens === 'number' && Number.isFinite(body.max_tokens) ? Math.floor(body.max_tokens) : undefined;
    const prompt = typeof body.prompt === 'string' && body.prompt.trim() ? body.prompt : undefined;
    try {
      const upstream = await fetch(`${base}/internal/model-probe`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model, kind, ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}), ...(prompt ? { prompt } : {}) }),
        signal: AbortSignal.timeout(180_000),
      });
      const payload = (await upstream.json().catch(() => ({}))) as Record<string, unknown>;
      state.ledger.append({
        timestamp: new Date().toISOString(),
        type: 'action',
        action: 'MODEL_PROBE',
        actor: principal.actor,
        model,
        kind,
        status: upstream.status,
      });
      if (!upstream.ok) {
        const status = upstream.status === 401 ? 502 : upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502;
        recordModelProbe(state.policies, model, { ok: false, code: status });
        json(res, status, payload.error ? payload : { error: 'probe_failed' });
        return;
      }
      recordModelProbe(state.policies, model, { ok: true, code: 200 });
      json(res, 200, payload);
      return;
    } catch {
      recordModelProbe(state.policies, model, { ok: false, code: 502 });
      json(res, 502, { error: 'probe_failed', message: 'model probe did not complete' });
      return;
    }
  }

  // Internal catalog endpoint with ETag for gatekeeper-egress sync (§6.9 M3, GAP-162, GAP-163)
  if (path === '/api/v1/models/internal/catalog' && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'egress.models.read'))) return;
    bindModelStoreConnectionResolver(state);
    const version = state.modelStore?.getVersion() ?? 1;
    res.setHeader('ETag', `"${version}"`);
    json(res, 200, {
      version,
      models: state.modelStore ? state.modelStore.toEgressCatalog() : (state.modelCatalog ?? {}),
      default: defaultModelOf(state) ?? null,
    });
    return;
  }

  // On-demand vendor model discovery (Executive §6.9 M1–M4, GAP-162, GAP-163)
  if (path === '/api/v1/models/scan' && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'models.manage');
    if (!principal) return;
    const body = (await readJson(req)) as { vendorId?: string };
    const vendorId = body.vendorId;
    if (!vendorId) {
      json(res, 400, { error: 'invalid_request', message: 'vendorId is required' });
      return;
    }

    const target = vendorTarget(state, vendorId);
    if ('error' in target) {
      json(res, 400, target);
      return;
    }

    try {
      const discovered = await discoverViaEgress(state, target);
      const staged = stageDiscovered(state, vendorId, discovered, principal.actor);
      json(res, 200, { ok: true, count: staged.length, staged });
      return;
    } catch (err: any) {
      const status = err?.status === 503 ? 503 : 502;
      const error = err?.message === 'credential_unbound' ? 'credential_unbound' : status === 503 ? 'discovery_unavailable' : 'discovery_failed';
      json(res, status, { error, message: `Model discovery failed for vendor ${vendorId}` });
      return;
    }
  }

  // Epic #1002 item 17: one-click cloud model services (AWS Bedrock, Google Vertex AI). The gatekeeper-egress answers
  // with its own cloud identity, the one that calls the models, so the admin needs no API key. Detection without a
  // provider; with one, the chat models it offers here and whether each is usable now.
  if ((path === '/api/v1/models/cloud-providers' && req.method === 'GET') || (path === '/api/v1/models/cloud-scan' && req.method === 'POST')) {
    const principal = await requirePrivilege(req, res, state, 'models.manage');
    if (!principal) return;
    let provider: string | undefined;
    if (req.method === 'POST') {
      const body = (await readJson(req)) as { provider?: unknown };
      if (body.provider !== 'bedrock' && body.provider !== 'vertex') {
        json(res, 400, { error: 'invalid_request', message: 'provider must be bedrock or vertex' });
        return;
      }
      provider = body.provider;
    }
    const base = state.gatekeeperEgressUrl?.replace(/\/$/, '');
    const token = state.gatekeeperEgressToken;
    if (!base || !token) {
      json(res, 503, { error: 'discovery_unavailable', message: 'gatekeeper egress is not configured' });
      return;
    }
    try {
      const upstream = await fetch(`${base}/internal/cloud-models`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(provider ? { provider } : {}),
        signal: AbortSignal.timeout(60_000),
      });
      const payload = (await upstream.json().catch(() => ({}))) as Record<string, unknown>;
      if (upstream.status === 404) {
        // An older gatekeeper-egress without the route: no cloud provider can be offered yet.
        json(res, 503, { error: 'discovery_unavailable', message: 'this gatekeeper-egress cannot list cloud models; deploy a release with epic #1002 item 17' });
        return;
      }
      if (provider) {
        state.ledger.append({
          timestamp: new Date().toISOString(),
          type: 'action',
          action: 'MODEL_CLOUD_SCAN',
          actor: principal.actor,
          provider,
          status: upstream.status,
        });
      }
      const status = upstream.ok ? 200 : [400, 403, 409, 503].includes(upstream.status) ? upstream.status : 502;
      json(res, status, upstream.ok ? { ok: true, ...payload } : { error: typeof payload.error === 'string' ? payload.error : 'cloud_listing_failed', ...(typeof payload.message === 'string' ? { message: payload.message } : {}) });
      return;
    } catch {
      json(res, 502, { error: 'cloud_listing_failed', message: 'the gatekeeper-egress did not answer' });
      return;
    }
  }

  // Model admission with token pricing or scoped subscription entry admission (Accountant §6.4, M5(1), GAP-162, GAP-245)
  if (path === '/api/v1/models/admit' && req.method === 'POST') {
    const who = await identify(req, state);
    if (!who.ok) {
      await requirePrivilege(req, res, state, 'models.manage');
      return;
    }
    const input = (await readJson(req)) as AdmitInput;
    if (input.credentialMode === 'subscription' || input.connection !== undefined) {
      const principal = await requirePrivilege(req, res, state, 'subscriptions.own');
      if (!principal) return;
      const connId = typeof input.connection === 'string' ? input.connection.trim() : '';
      if (!connId) {
        json(res, 400, { error: 'invalid_connection', message: 'connection id is required for subscription catalog entries' });
        return;
      }
      const subjectActor = principal.onBehalfOf ?? principal.actor;
      const grantRes = effectiveGrantsForActor(state, subjectActor);
      if (!grantRes.ok) {
        json(res, 503, { error: grantRes.error });
        return;
      }
      const evalPrincipal: Principal = principal.onBehalfOf
        ? { actor: subjectActor, roles: rolesForSubjectActor(state, subjectActor, grantRes.grants) }
        : principal;
      const authRes: AuthorizeResource = grantRes.grants !== undefined ? { grants: grantRes.grants } : {};
      const canManageModels = authorize({ principal: evalPrincipal, privilege: 'models.manage', resource: authRes }).allowed;
      let canonicalUser: string | undefined;
      try {
        const c = normalizeActorToPrincipal(subjectActor, state.principals);
        if (isValidUserPrincipalId(c)) canonicalUser = c;
      } catch {
        canonicalUser = undefined;
      }

      const existing = await getSubscriptions(state).get(connId);
      if (!existing) {
        json(res, 404, { error: 'unknown_connection', message: `no connection "${connId}"` });
        return;
      }
      cacheSubscriptionView(state, existing);
      if (existing.scope === 'factory') {
        if (!(await requirePrivilege(req, res, state, 'models.manage'))) return;
      } else if (!canonicalUser || existing.ownerPrincipalId !== canonicalUser) {
        if (canManageModels) {
          json(res, 403, {
            error: 'forbidden_connection',
            message: "use X-Factory-Act-As to add catalog entries on another principal's personal subscription connection",
          });
          return;
        }
        json(res, 404, { error: 'unknown_connection', message: `no connection "${connId}"` });
        return;
      }
      const rawName = typeof input.name === 'string' ? input.name.trim() : '';
      const rawModelId = typeof input.id === 'string' ? input.id.trim() : '';
      if (!rawName || !rawModelId) {
        json(res, 400, { error: 'invalid_request', message: 'name and id are required' });
        return;
      }
      if (existing.discovery?.listAvailable === true && Array.isArray(existing.discoveredModels)) {
        if (!existing.discoveredModels.some((m) => m.id === rawModelId)) {
          json(res, 400, {
            error: 'model_not_in_subscription',
            message: `model '${rawModelId}' is not in the discovered model list for connection '${existing.id}'`,
          });
          return;
        }
      }
      let parsedPrice: Price | undefined;
      if (existing.scope === 'personal') {
        if (input.price !== undefined) {
          const p = parseModelPriceInput(input.price);
          if (!p.ok || !isZeroPrice(storedPrice(p.price))) {
            json(res, 403, {
              error: 'personal_model_price_immutable',
              message: 'Personal BYOM subscription catalog entries have a fixed immutable $0 price',
            });
            return;
          }
        }
        parsedPrice = { inputPerMTok: 0, outputPerMTok: 0 };
      } else if (input.price !== undefined) {
        const p = parseModelPriceInput(input.price);
        if (!p.ok) {
          json(res, 400, { error: 'invalid_price', message: p.error });
          return;
        }
        parsedPrice = storedPrice(p.price);
      }
      try {
        const stored = admitSubscriptionCatalogModel(state, {
          name: rawName,
          provider: existing.templateId,
          id: rawModelId,
          connection: existing.id,
          connectionName: existing.name,
          templateId: existing.templateId,
          scope: existing.scope,
          ...(existing.ownerPrincipalId ? { ownerPrincipalId: existing.ownerPrincipalId } : {}),
          ...(parsedPrice ? { price: parsedPrice } : {}),
          actor: principal.actor,
          ...(principal.onBehalfOf ? { onBehalfOf: principal.onBehalfOf } : {}),
        });
        json(res, 201, { ok: true, model: state.modelStore ? state.modelStore.enrich(stored) : stored });
        return;
      } catch (err) {
        if (err instanceof ModelCatalogError) {
          json(res, err.status, { error: err.code, message: err.message });
          return;
        }
        json(res, 409, { error: 'admission_failed', message: err instanceof Error ? err.message : String(err) });
        return;
      }
    }

    const principal = await requirePrivilege(req, res, state, 'models.manage');
    if (!principal) return;
    const out = admitModel(state, input, principal.actor);
    if (!out.ok) {
      json(res, out.status, { error: out.error, ...(out.message ? { message: out.message } : {}) });
      return;
    }
    json(res, 201, { ok: true, model: state.modelStore ? state.modelStore.enrich(out.model) : out.model });
    return;
  }

  // Dynamic token pricing update (Accountant §6.4, GAP-162)
  const pricingMatch = path.match(/^\/api\/v1\/models\/([^/]+)\/pricing$/);
  if (pricingMatch && req.method === 'PUT') {
    const principal = await requirePrivilege(req, res, state, 'models.manage');
    if (!principal) return;
    const modelName = decodeURIComponent(pricingMatch[1]);
    const body = (await readJson(req)) as Record<string, unknown>;
    const rawPrice = body.price ?? (
      (body.inputPerMTok !== undefined || body.inputPer1M !== undefined || body.inputPerMillion !== undefined)
        ? body
        : undefined
    );
    const parsedPrice = parseModelPriceInput(rawPrice);
    if (!parsedPrice.ok) {
      json(res, 400, { error: 'invalid_request', message: parsedPrice.error });
      return;
    }
    if (!state.modelStore) {
      json(res, 500, { error: 'model_store_not_configured' });
      return;
    }
    try {
      const model = state.modelStore.updatePricing(modelName, parsedPrice.price, principal.actor);
      syncModelCatalogFromStore(state);
      state.ledger.append({
        action: 'MODEL_PRICING_UPDATED',
        actor: principal.actor,
        model: modelName,
        price: parsedPrice.price,
        timestamp: new Date().toISOString(),
      });
      json(res, 200, { ok: true, model: state.modelStore.enrich(model) });
      return;
    } catch (err: any) {
      if (err instanceof ModelCatalogError) {
        json(res, err.status, { error: err.code, message: err.message });
        return;
      }
      json(res, 404, { error: 'not_found', message: err.message });
      return;
    }
  }

  // Set factory default model (§6.9 M2, M3, GAP-168)
  // M6 (GAP-460): restricted models and the agents approved to use them.
  if ((path === '/api/v1/model-access' || /^\/api\/v1\/models\/[^/]+\/restricted$/.test(path) || /^\/api\/v1\/agents\/[^/]+\/model-access(?:\/[^/]+)?$/.test(path)) && (await handleModelAccessRoutes(state, req, res, path))) return;

  if ((path === '/api/v1/models/providers' || path.startsWith('/api/v1/models/providers/') || /^\/api\/v1\/models\/[^/]+\/retire-preview$/.test(path)) && (await handleModelProviderRoutes(state, req, res, path))) return;

  if (path === '/api/v1/models/default' && req.method === 'PUT') {
    const principal = await requirePrivilege(req, res, state, 'models.manage');
    if (!principal) return;
    const body = (await readJson(req)) as { model?: string; name?: string };
    const modelName = body.model || body.name;
    if (!modelName || typeof modelName !== 'string') {
      json(res, 400, { error: 'invalid_request', message: 'model is required' });
      return;
    }
    if (!state.modelStore) {
      json(res, 500, { error: 'model_store_not_configured' });
      return;
    }
    try {
      state.modelStore.setDefault(modelName, principal.actor);
      state.defaultModel = modelName;
      state.ledger.append({
        action: 'MODEL_DEFAULT_UPDATED',
        actor: principal.actor,
        model: modelName,
        timestamp: new Date().toISOString(),
      });
      json(res, 200, { ok: true, default: modelName });
      return;
    } catch (err: any) {
      if (err instanceof ModelCatalogError) {
        json(res, err.status, { error: err.code, message: err.message });
        return;
      }
      json(res, 400, { error: 'invalid_request', message: err.message });
      return;
    }
  }

  // Model retirement with policy fallback migration (§6.9 M2, M5(1), GAP-162, GAP-163, GAP-245)
  const modelDeleteMatch = path.match(/^\/api\/v1\/models\/([^/]+)$/);
  if (modelDeleteMatch && req.method === 'DELETE') {
    const modelName = decodeURIComponent(modelDeleteMatch[1]);
    const existingEntry = state.modelStore?.getOffered(modelName);
    if (existingEntry?.credentialMode === 'subscription' && existingEntry.scope === 'personal') {
      const principal = await requirePrivilege(req, res, state, 'subscriptions.own');
      if (!principal) return;
      const subjectActor = principal.onBehalfOf ?? principal.actor;
      const grantRes = effectiveGrantsForActor(state, subjectActor);
      if (!grantRes.ok) {
        json(res, 503, { error: grantRes.error });
        return;
      }
      const evalPrincipal: Principal = principal.onBehalfOf
        ? { actor: subjectActor, roles: rolesForSubjectActor(state, subjectActor, grantRes.grants) }
        : principal;
      const authRes: AuthorizeResource = grantRes.grants !== undefined ? { grants: grantRes.grants } : {};
      const canManageModels = authorize({ principal: evalPrincipal, privilege: 'models.manage', resource: authRes }).allowed;
      let canonicalUser: string | undefined;
      try {
        const c = normalizeActorToPrincipal(subjectActor, state.principals);
        if (isValidUserPrincipalId(c)) canonicalUser = c;
      } catch {
        canonicalUser = undefined;
      }
      if (!canManageModels && (!canonicalUser || existingEntry.ownerPrincipalId !== canonicalUser)) {
        json(res, 403, { error: 'forbidden', required: 'admin', requiredRole: 'admin' });
        return;
      }
      const out = await retireCatalogModel(state, modelName, principal.actor, {
        ...(principal.onBehalfOf ? { onBehalfOf: principal.onBehalfOf } : {}),
      });
      if (!out.retired) {
        json(res, 404, { error: 'not_found' });
        return;
      }
      json(res, 200, { ok: true, retired: modelName, affectedAgents: out.affectedAgents });
      return;
    }

    const principal = await requirePrivilege(req, res, state, 'models.manage');
    if (!principal) return;
    if (!state.modelStore) {
      json(res, 500, { error: 'model_store_not_configured' });
      return;
    }

    const out = await retireModel(state, modelName, principal.actor);
    if (!out.retired) {
      json(res, 404, { error: 'not_found' });
      return;
    }
    json(res, 200, { ok: true, retired: modelName, affectedAgents: out.affectedAgents });
    return;
  }

  const agentModelsMatch = path.match(/^\/api\/v1\/agents\/([^/]+)\/models$/);
  if (agentModelsMatch && (req.method === 'GET' || req.method === 'PUT')) {
    const agentId = agentModelsMatch[1];
    const principal = await requirePrivilege(req, res, state, req.method === 'GET' ? 'agents.models.read' : 'agents.models.set', { agentId });
    if (!principal) return;
    const agent = state.agents.get(agentId);
    if (!agent) {
      json(res, 404, { error: 'not_found' });
      return;
    }
    if (req.method === 'GET') {
      const pol = state.policies.get(agentId);
      const eff = effectiveAgentModels(pol ?? {}, defaultModelOf(state));
      json(res, 200, {
        agentId,
        ...eff,
        models: enrichedCatalogModelsForNames(state, eff.approvedModels),
        defaultModel: defaultModelOf(state) ?? null,
      });
      return;
    }
    const body = (await readJson(req)) as Record<string, unknown>;
    const result = await setAgentModels(state, agentId, body, principal.actor, req);
    // M6(3): the owner has chosen again, so the warning that the factory moved the agent has been read.
    if (result.status === 200) modelAccessOf(state).clearNotices(agentId);
    json(res, result.status, result.body);
    return;
  }

  const policyMatch = path.match(/^\/api\/v1\/agents\/([^/]+)\/policy$/);
  if (policyMatch && (req.method === 'GET' || req.method === 'PUT')) {
    const principal = await requirePrivilege(req, res, state, req.method === 'GET' ? 'policy.read' : 'policy.set');
    if (!principal) return;
    const agentId = policyMatch[1];
    const agent = state.agents.get(agentId);
    // GAP-060: a policy exists only for a known agent. `__global__` is not an agent: it is set through
    // PUT /api/v1/policies/budget, never here.
    if (!agent) {
      json(res, 404, { error: 'not_found' });
      return;
    }
    const isBuiltin = Boolean(agent.isBuiltin || agent.category === 'builtin' || SYSTEM_SERVICE_IDS.has(agent.id));
    const wantsRevision = (new URL(req.url ?? '/', 'http://factory.local').searchParams.get('include') ?? '').split(',').map((v) => v.trim()).includes('revision');
    if (req.method === 'GET') {
      const pol = state.policies.get(agentId);
      // BF-12 / FLEET_INSTALLER.md §7: the revision is the content hash of the stored policy; a writer sends it back
      // (body `revision` or `If-Match`) so a change made between its read and its write is refused, never overwritten.
      const revision = policyRevision(pol);
      if (isBuiltin) {
        delete pol.budgetUsd;
      }
      res.setHeader('ETag', `"${revision}"`);
      // The body carries `revision` only when asked (`?include=revision`, how an MCP client sees it), so existing
      // readers that compare or round-trip the plain policy are unchanged.
      json(res, 200, wantsRevision ? { ...pol, revision } : pol);
      return;
    }
    const rawBody = (await readJson(req)) as Record<string, unknown>;
    // The precondition: `revision` in the body (what GET returned, so a read-modify-write round trip carries it) or an
    // `If-Match` header. Neither present keeps the old unconditional replace. `revision` is never stored in the policy.
    let expectedRevision: string | undefined;
    let body: Record<string, unknown> = rawBody;
    if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) && 'revision' in rawBody) {
      const { revision: sent, ...rest } = rawBody;
      if (sent !== undefined && sent !== null) {
        if (typeof sent !== 'string' || !sent.trim()) {
          json(res, 400, { error: 'revision must be the string GET /api/v1/agents/:id/policy returned' });
          return;
        }
        expectedRevision = sent.trim();
      }
      body = rest;
    }
    // The MCP neck (set_agent_policy) aliases the path id into the body as `id`/`agentId`; it names this agent, not a
    // policy field, so it is dropped when it matches and refused when it names another agent.
    if (body && typeof body === 'object' && !Array.isArray(body) && ('agentId' in body || 'id' in body)) {
      const { agentId: bodyAgentId, id: bodyId, ...rest } = body;
      for (const named of [bodyAgentId, bodyId]) {
        if (named !== undefined && named !== agentId) {
          json(res, 400, { error: 'the body names a different agent than the path' });
          return;
        }
      }
      body = rest;
    }
    const ifMatch = req.headers['if-match'];
    if (typeof ifMatch === 'string' && ifMatch.trim() && ifMatch.trim() !== '*') {
      const fromHeader = ifMatch.trim().replace(/^W\//, '').replace(/^"|"$/g, '');
      if (expectedRevision !== undefined && expectedRevision !== fromHeader) {
        json(res, 400, { error: 'revision and If-Match disagree' });
        return;
      }
      expectedRevision = fromHeader;
    }
    const existing = state.policies.get(agentId);
    let toValidate: unknown = body;
    if (body && typeof body === 'object' && Array.isArray(body.models)) {
      if (existing?.models && body.currentModel === undefined && body.primaryModel === undefined && body.secondaryModel === undefined) {
        const modelsArray = body.models as string[];
        const removed = existing.models.filter((m: string) => !modelsArray.includes(m));
        const reconciled = applyModelsRemoval(existing, removed);
        toValidate = {
          ...body,
          ...(reconciled.currentModel !== undefined ? { currentModel: reconciled.currentModel } : {}),
          ...(reconciled.primaryModel !== undefined ? { primaryModel: reconciled.primaryModel } : {}),
          ...(reconciled.secondaryModel !== undefined ? { secondaryModel: reconciled.secondaryModel } : {}),
          ...(body.modelsByWork === undefined && reconciled.modelsByWork ? { modelsByWork: reconciled.modelsByWork } : {}),
        };
      }
    }
    // RT7: the agent's owner sets this one in its settings; a policy that does not name it leaves it as it is.
    if (existing?.alwaysWarm !== undefined && toValidate && typeof toValidate === 'object' && !Array.isArray(toValidate) && !('alwaysWarm' in toValidate)) {
      toValidate = { ...toValidate, alwaysWarm: existing.alwaysWarm };
    }
    const checked = validatePolicy(toValidate);
    if (!checked.ok) {
      json(res, 400, { error: checked.error });
      return;
    }
    const envError = policyEnvSecretError(state, checked.policy);
    if (envError) {
      json(res, 400, { error: envError });
      return;
    }
    if (isBuiltin && checked.policy.budgetUsd !== undefined) {
      json(res, 400, {
        error: 'builtin_agents_exempt_from_budget',
        message: 'Built-in system agents are critical infrastructure and are exempt from spend limits. Budgets cannot be assigned.',
      });
      return;
    }
    const policyByomCheck = checkPersonalByomModelsForAgent(state, agentId, policyModels(checked.policy));
    if (!policyByomCheck.ok) {
      json(res, policyByomCheck.status, {
        error: policyByomCheck.error,
        model: policyByomCheck.model,
        message: policyByomCheck.message,
      });
      return;
    }
    // Checked against the live policy right before the write, with no await in between, so two writers cannot both pass.
    if (expectedRevision !== undefined) {
      const currentRevision = policyRevision(state.policies.get(agentId));
      if (currentRevision !== expectedRevision) {
        res.setHeader('ETag', `"${currentRevision}"`);
        json(res, 409, {
          error: 'policy_revision_conflict',
          message: 'The policy changed since it was read. Read it again (GET /api/v1/agents/:id/policy), re-apply your change and retry with the new revision.',
          revision: currentRevision,
        });
        return;
      }
    }
    // §6.20 AS7: what an add-on added since the caller read the policy is never lost by accident. A caller that sends the
    // current revision has seen the entries, and may take them away.
    const dropped = claimedEntriesDropped(state, agentId, state.policies.get(agentId), checked.policy);
    if (expectedRevision === undefined && dropped.teams.length + dropped.ciJobs.length > 0) {
      const names = [...dropped.teams.map((t) => `team ${t}`), ...dropped.ciJobs.map((j) => `CI job ${j.repository} ${j.workflow} on ${j.ref}`)];
      json(res, 409, {
        error: 'addon_entries_dropped',
        message: `This policy leaves out what an add-on set up for ${agentId}: ${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''}. Nothing was changed. Read the policy with GET /api/v1/agents/${agentId}/policy?include=revision, make your change to it and send it with its revision. To take these away on purpose, leave them out then.`,
        ...dropped,
      });
      return;
    }
    // §6.20 AS6: a new add-on grant names an installed add-on and an action the agent declares (E8).
    const addonProblem = addonGrantProblem(state, agentId, checked.policy);
    if (addonProblem) {
      json(res, 422, addonProblem);
      return;
    }
    // E11: approved actions are changed on their own route, one system at a time. Here they may only be sent back as read.
    if (checked.policy.actionGrants !== undefined && canonicalJson(checked.policy.actionGrants) !== canonicalJson(state.policies.get(agentId).actionGrants ?? {})) {
      json(res, 409, { error: 'action_grants_differ', message: 'approved actions are changed with PUT /api/v1/agents/:id/action-grants; leave actionGrants out here, or send back what GET returned' });
      return;
    }
    // RT9: a team that does not exist is a mistake now, not a surprise when someone later makes one with that id.
    const unknownTeam = (checked.policy.teams ?? []).find((id) => !state.teams?.has(id));
    if (unknownTeam) {
      json(res, 422, { error: 'unknown_team', team: unknownTeam });
      return;
    }
    // RT10: only the shared runtime has an image with a workspace, and only when the factory has that image.
    if (checked.policy.workspace && (isBuiltin || agent.createdFrom !== 'configuration')) {
      json(res, 422, { error: 'workspace_needs_shared_runtime', message: 'A workspace is for an agent created from a configuration, which runs the shared runtime.' });
      return;
    }
    if (checked.policy.workspace && !state.workspaceImage) {
      json(res, 422, { error: 'workspace_not_configured', message: 'This factory has no workspace image (FACTORY_WORKSPACE_IMAGE).' });
      return;
    }
    const hadWorkspace = Boolean(state.policies.has(agentId) && state.policies.get(agentId).workspace);
    const nextPolicy = approveNewSystems(state, agentId, checked.policy, principal.actor);
    const policyBefore = state.policies.get(agentId);
    state.policies.set(agentId, nextPolicy);
    releaseClaims(state, agentId, policyBefore, nextPolicy);
    state.ledger.append({ timestamp: new Date().toISOString(), agentId, type: 'action', action: 'POLICY_UPDATED', actor: principal.actor });
    await recordConfig(state, agentId, { actor: principal.actor, reason: changeReason(req, 'policy updated') });
    if (hadWorkspace !== Boolean(checked.policy.workspace)) triggerApply(state, agentId, principal.actor, hadWorkspace ? 'workspace removed' : 'workspace given');
    unblockAffordableRuns(state, agentId, effectiveAgentBudgetUsd(state, agent, true), principal.actor);
    void state.ready?.tick();
    const newRevision = policyRevision(nextPolicy);
    res.setHeader('ETag', `"${newRevision}"`);
    json(res, 200, wantsRevision || expectedRevision !== undefined ? { ...nextPolicy, revision: newRevision } : nextPolicy);
    return;
  }

  const gwRun = path.match(/^\/api\/v1\/gatekeeper-egress\/runs\/([^/]+)$/);
  if (gwRun && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'egress.run.read'))) return;
    const run = state.runs.get(gwRun[1]);
    const agent = run ? state.agents.get(run.agentId) : undefined;
    if (!run || !agent) {
      json(res, 404, { error: 'not_found' });
      return;
    }
    const isBuiltin = Boolean(agent.isBuiltin || agent.category === 'builtin' || SYSTEM_SERVICE_IDS.has(agent.id));
    // §6.20 AS6, E11: the egress is given the add-on and action grants in force, never the raw policy fields.
    const { addons: _granted, actionGrants: _approved, workspace: _own, ...others } = state.policies.get(run.agentId);
    // RT10: a job for a team may also copy that team's repositories (§6.20 AS7).
    const workspace = workspaceForRun(state, run);
    const pol = { ...others, ...(workspace ? { workspace } : {}) };
    const skillHolds = isBuiltin ? [] : effectiveAgentSkillActionHolds(state, run.agentId);
    // S24 (D31): factory-side model bindings of the skills this agent runs; egress applies one per call made for a skill.
    const skillModels = isBuiltin ? {} : skillModelsForAgent(state, run.agentId);
    // GAP-520 (E11, K3): the actions the agent and its adopted skills declare, and a number that rises when any credential changes.
    const runGrants = {
      grantedActions: (hasActionGrants(state, run.agentId) ? declaredActions(state, run.agentId).filter((a) => a.skillId || pol.routes?.includes(a.route)) : skillHolds).map(({ skillId, actionId, route, method, path: actionPath }) => ({ ...(skillId ? { skillId } : {}), actionId, route, method, path: actionPath })),
      credentialGeneration: ledgerIndexOf(state).credentialGeneration,
      // S1, GAP-479: named, so the egress never uses one as an ordinary credential. A helper's parent's count too.
      gatedSecrets: [...new Set([...(agent.gated ?? []), ...((run.parentAgentId && state.agents.get(run.parentAgentId)?.gated) || [])])],
    };

    if (run.trigger === 'smoke') {
      const inputObj = (run.input && typeof run.input === 'object') ? (run.input as Record<string, unknown>) : {};
      const smokeRoutes = Array.isArray(inputObj.smokeRoutes) ? (inputObj.smokeRoutes as string[]) : [];
      const agentRoutes = pol?.routes ?? [];
      const mergedRoutes = Array.from(new Set(['models', ...agentRoutes, ...smokeRoutes])).filter((r) => r !== 'discord');
      const smokeActions = actionGrantsForRun(state, run, mergedRoutes);
      const perRunCap = state.smokeBudgetUsd?.perRun ?? 0.25;
      const perActivationCap = state.smokeBudgetUsd?.perActivation ?? 1.00;
      const activationId = typeof inputObj.activationId === 'string' ? inputObj.activationId : undefined;
      const actSpend = activationId ? (state.smokeActivationSpend?.get(activationId) ?? 0) : 0;
      const remainingActivationBudget = Math.round(Math.max(0, perActivationCap - actSpend) * 10000) / 10000;
      const effectivePerRun = Math.round(Math.min(perRunCap, remainingActivationBudget) * 10000) / 10000;
      const effectiveModels = pol?.models?.length
        ? pol.models
        : agent.model
        ? [agent.model]
        : state.defaultModel
        ? [state.defaultModel]
        : undefined;
      const smokeAgentKind = effectiveAgentKind(agent);
      const smokeActiveOwner = smokeAgentKind === 'personal' ? activePersonalOwnerOf(state, run.agentId) : undefined;
      json(res, 200, {
        run: { runId: run.runId, agentId: run.agentId, state: run.state, live: !isTerminal(run.state), ...(run.model ? { model: run.model } : {}) },
        agentState: agent.state,
        agentKind: smokeAgentKind,
        ...(smokeActiveOwner ? { activeOwnerPrincipalId: smokeActiveOwner } : {}),
        isBuiltin: false,
        policySet: true,
        policy: {
          ...pol,
          models: effectiveModels,
          currentModel: pol?.currentModel ?? effectiveModels?.[0],
          primaryModel: pol?.primaryModel ?? effectiveModels?.[0],
          secondaryModel: pol?.secondaryModel,
          routes: mergedRoutes,
          budgetUsd: { perRun: effectivePerRun },
        },
        spend: { run: state.smokeRunSpend?.get(run.runId) ?? 0, day: 0, month: 0 },
        access: { restricted: false },
        // M6(4): the restricted catalog models this agent may use; the egress serves no other restricted entry.
        modelAccess: restrictedAccessFor(state, run.agentId),
        canManageModels: false,
        ...(skillHolds.length ? { skillHolds } : {}),
        ...(Object.keys(skillModels).length ? { skillModels } : {}),
        ...runGrants,
        ...(smokeActions ? { actionGrants: smokeActions } : {}),
      });
      return;
    }
    const runActions = actionGrantsForRun(state, run, pol.routes);

    // E2.1 (#297): a helper run is judged on its parent's budget and spend; the egress names the parent in a refusal.
    const payer = budgetHolder(run);
    const payerAgent = state.agents.get(payer.agentId);
    if (payer.parent && !payerAgent) {
      // Fail closed: a helper whose parent agent is gone has no budget to spend.
      json(res, 404, { error: 'parent_agent_not_found' });
      return;
    }
    const payerBuiltin = Boolean(payerAgent?.isBuiltin || payerAgent?.category === 'builtin' || SYSTEM_SERVICE_IDS.has(payer.agentId));
    const budgetUsd = payer.parent
      ? effectiveAgentBudgetUsd(state, payerAgent, true)
      : effectiveAgentBudgetUsd(state, agent, true);
    const runAgentKind = effectiveAgentKind(agent);
    const runActiveOwner = runAgentKind === 'personal' ? activePersonalOwnerOf(state, run.agentId) : undefined;
    json(res, 200, {
      run: { runId: run.runId, agentId: run.agentId, state: run.state, live: !isTerminal(run.state), work: workOf(run), ...(run.model ? { model: run.model } : {}) },
      agentState: agent.state,
      agentKind: runAgentKind,
      ...(runActiveOwner ? { activeOwnerPrincipalId: runActiveOwner } : {}),
      isBuiltin: payer.parent ? payerBuiltin : isBuiltin,
      // E7: a policy set for this agent implies the factory model API; the global fallback never does.
      policySet: state.policies.has(run.agentId),
      policy: (payer.parent ? payerBuiltin : isBuiltin) ? { ...pol, budgetUsd: undefined } : { ...pol, budgetUsd },
      spend: state.spend.get(payer.agentId, payer.runId),
      ...(payer.parent ? { budgetOf: 'parent', helperOf: payer.agentId } : {}),
      addons: addonsForRun(state, run),
      // E12 item 4: what the run's requesting person may reach through skill routes; the egress applies it.
      // A built-in agent is the factory's own and has no person's roles.
      access: isBuiltin ? { restricted: false } : accessForRun(state, run, agent),
      canManageModels: isBuiltin ? false : canRunManageModels(state, run).allowed,
      // M6(4): the restricted catalog models this agent may use; the egress serves no other restricted entry.
      modelAccess: restrictedAccessFor(state, run.agentId),
      ...(skillHolds.length ? { skillHolds } : {}),
      ...(Object.keys(skillModels).length ? { skillModels } : {}),
      ...runGrants,
      ...(runActions ? { actionGrants: runActions } : {}),
    });
    return;
  }

  const gwFailover = path.match(/^\/api\/v1\/gatekeeper-egress\/runs\/([^/]+)\/failover$/);
  if (gwFailover && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'egress.models.failover');
    if (!principal) return;
    const run = state.runs.get(gwFailover[1]);
    const agent = run ? state.agents.get(run.agentId) : undefined;
    if (!run || !agent) {
      json(res, 404, { error: 'not_found' });
      return;
    }
    const body = (await readJson(req)) as { toModel?: string; fromModel?: string; reason?: string };
    if (!body || typeof body.toModel !== 'string' || !body.toModel.length) {
      json(res, 400, { error: 'toModel required' });
      return;
    }
    const existing = state.policies.get(agent.id) ?? { routes: [] };
    // M6(2): failover moves only to a model the agent may use.
    if (isRestricted(state, body.toModel) && !modelAccessOf(state).has(agent.id, body.toModel)) {
      json(res, 403, restrictedRefusal(body.toModel).body);
      return;
    }
    const fromModel = body.fromModel ?? existing.currentModel ?? existing.models?.[0];
    const effectivePrimary = existing.primaryModel ?? (existing.models?.length ? existing.models[0] : undefined);
    const updated: AgentPolicy = {
      ...existing,
      currentModel: body.toModel,
      ...(effectivePrimary !== undefined ? { primaryModel: effectivePrimary } : {}),
    };
    const checked = validatePolicy(updated);
    if (!checked.ok) {
      json(res, 400, { error: checked.error });
      return;
    }
    state.policies.set(agent.id, checked.policy);
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: agent.id,
      runId: run.runId,
      type: 'action',
      action: 'MODEL_FAILOVER',
      actor: principal.actor,
      model: body.toModel,
      requestedModel: fromModel,
      models: [fromModel, body.toModel],
      ...(typeof body.reason === 'string' && body.reason ? { failoverReason: body.reason } : {}),
    });
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: agent.id,
      type: 'action',
      action: 'POLICY_UPDATED',
      actor: principal.actor,
    });
    await recordConfig(state, agent.id, {
      actor: principal.actor,
      reason: `failover to ${body.toModel}`,
    });
    json(res, 200, {
      ok: true,
      agentId: agent.id,
      fromModel,
      toModel: body.toModel,
      currentModel: body.toModel,
    });
    return;
  }

  if (path === '/api/v1/gatekeeper-egress/approvals' && req.method === 'POST') {
    if (!(await requirePrivilege(req, res, state, 'egress.approvals.request'))) return;
    const b = await readJson(req);
    const run = typeof b.runId === 'string' ? state.runs.get(b.runId) : undefined;
    if (!run || isTerminal(run.state) || typeof b.route !== 'string' || typeof b.tool !== 'string' || typeof b.argsSha256 !== 'string') {
      json(res, 400, { error: 'live runId, route, tool, argsSha256 required' });
      return;
    }
    const { approval, created } = state.approvals.request({
      runId: run.runId,
      agentId: run.agentId,
      route: b.route,
      tool: b.tool,
      argsSha256: b.argsSha256,
    });
    if (created) {
      state.ledger.append({
        timestamp: new Date().toISOString(),
        agentId: run.agentId,
        runId: run.runId,
        type: 'action',
        action: 'APPROVAL_REQUESTED',
        actor: `run:${run.agentId}`,
        approvalId: approval.approvalId,
        mcpName: approval.tool,
        route: approval.route,
      });
      blockRun(state, run.runId, 'BLOCKED_FOR_HUMAN', SYSTEM.policy);
    }
    json(res, created ? 201 : 200, approval);
    return;
  }

  if (path === '/api/v1/gatekeeper-egress/holds' && req.method === 'POST') {
    if (!(await requirePrivilege(req, res, state, 'egress.holds.create'))) return;
    const b = await readJson(req);
    const run = typeof b.runId === 'string' ? state.runs.get(b.runId) : undefined;
    const parsed = parseHoldRequest(b);
    if (!run || isTerminal(run.state) || !parsed) {
      json(res, 400, { error: 'live runId, route, argsSha256 and request {method, path, body, bodyEncoding} required' });
      return;
    }
    // S1 backstop: the copy is shown to people, so every known secret value is masked in it.
    const request = heldCopyOf(parsed, (v) => redactSecrets(v, state.secretValues));
    const { approval, created } = state.approvals.hold({
      runId: run.runId,
      agentId: run.agentId,
      route: parsed.route,
      tool: heldToolName(request),
      argsSha256: parsed.argsSha256,
      request,
    });
    if (created) {
      state.ledger.append({
        timestamp: new Date().toISOString(),
        agentId: run.agentId,
        runId: run.runId,
        type: 'action',
        action: 'REQUEST_HELD',
        actor: `run:${run.agentId}`,
        approvalId: approval.approvalId,
        route: approval.route,
        mcpName: approval.tool,
        payloadSha256: approval.argsSha256,
      });
    }
    json(res, created ? 201 : 200, { approvalId: approval.approvalId, state: approval.state, ...(approval.notes ? { notes: approval.notes } : {}) });
    return;
  }

  const gwConsume = path.match(/^\/api\/v1\/gatekeeper-egress\/approvals\/([^/]+)\/consume$/);
  if (gwConsume && req.method === 'POST') {
    if (!(await requirePrivilege(req, res, state, 'egress.approvals.consume'))) return;
    const consumed = state.approvals.consume(gwConsume[1]);
    json(res, consumed ? 200 : 409, consumed ?? { error: 'approval not approved or already used' });
    return;
  }

  // S1 (GAP-522): only the gatekeeper-egress obtains a gated secret, to inject it. No agent-facing route returns one.
  if (path === '/api/v1/gatekeeper-egress/keymaster/checkout' && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'egress.keymaster.checkout');
    if (!principal) return;
    const b = (await readJson(req)) as Record<string, unknown>;
    const runId = typeof b.runId === 'string' ? b.runId : undefined;
    const approvalId = typeof b.approvalId === 'string' ? b.approvalId : undefined;
    const gatedSecret = typeof b.gatedSecret === 'string' ? b.gatedSecret : undefined;
    const turnId = typeof b.turnId === 'string' ? b.turnId : undefined;
    const proofHash = typeof b.proofHash === 'string' ? b.proofHash : undefined;

    if (!runId || !approvalId || !gatedSecret || !turnId) {
      json(res, 400, { error: 'runId, approvalId, gatedSecret, turnId required' });
      return;
    }

    const km = getKeymaster(state);
    const outcome = await km.checkout({
      runId,
      approvalId,
      gatedSecret,
      turnId,
      proofHash,
      actor: principal.actor,
    });
    json(res, outcome.status, outcome.ok ? outcome.lease : { error: outcome.error, details: outcome.details });
    return;
  }

  if (path === '/api/v1/approvals' && req.method === 'GET') {
    const reader = await requirePrivilege(req, res, state, 'approvals.read');
    if (!reader) return;
    sweepExpiredPrivacyChanges(state);
    const url = new URL(req.url ?? '/', 'http://factory.local');
    const st = url.searchParams.get('state') as 'pending' | null;
    const kind = url.searchParams.get('kind');
    if (kind && !APPROVAL_KINDS.includes(kind as ApprovalKind)) return json(res, 400, { error: `kind must be one of ${APPROVAL_KINDS.join(', ')}` });
    const all = state.approvals.list({
      ...(st ? { state: st } : {}),
      ...(url.searchParams.get('runId') ? { runId: url.searchParams.get('runId')! } : {}),
      ...(kind ? { kind: kind as ApprovalKind } : {}),
    });
    // A configuration change names a person's external identity: only those who may decide it read what it says.
    json(res, 200, visibleApprovals(state, reader, all));
    return;
  }

  const decideMatch = path.match(/^\/api\/v1\/approvals\/([^/]+)$/);
  if (decideMatch && req.method === 'POST') {
    // Who may decide depends on the approval, so authenticate here and let `decideApproval` authorize.
    const who = await identify(req, state);
    if (!who.ok) return json(res, 401, { error: 'unauthorized' });
    const b = await readJson(req);
    const out = await decideApproval(state, decideMatch[1], b.decision, who.principal, b.notes, undefined, b.capUsd);
    json(res, out.status, out.body);
    return;
  }

  async function readMcpJsonRpcPayload(r: http.IncomingMessage, s: http.ServerResponse): Promise<Record<string, unknown> | null> {
    const protoHeader = r.headers['mcp-protocol-version'];
    if (typeof protoHeader === 'string' && protoHeader.trim()) {
      const trimmed = protoHeader.trim();
      if (!(SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(trimmed)) {
        json(s, 400, { error: 'unsupported_protocol_version', supported: SUPPORTED_MCP_PROTOCOL_VERSIONS });
        return null;
      }
    }
    let payload: Record<string, unknown>;
    try {
      const raw = await readBody(r);
      if (!raw.trim()) {
        json(s, 200, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: empty body' } });
        return null;
      }
      payload = JSON.parse(raw);
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        json(s, 200, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: expected JSON-RPC object' } });
        return null;
      }
    } catch {
      json(s, 200, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return null;
    }
    if (payload.jsonrpc !== '2.0' || typeof payload.method !== 'string') {
      json(s, 200, { jsonrpc: '2.0', id: payload.id ?? null, error: { code: -32600, message: 'Invalid Request: jsonrpc must be "2.0" and method must be a string' } });
      return null;
    }
    if (!('id' in payload) || payload.id === undefined) {
      s.writeHead(202);
      s.end();
      return null;
    }
    return payload;
  }

  const mcpConfirmMatch = path.match(/^\/api\/v1\/mcp\/confirm\/([^/]+)$/);
  if (mcpConfirmMatch && req.method === 'GET') {
    const principal = await requirePrivilege(req, res, state, 'mcp.use');
    if (!principal) return;
    await handleMcpConfirmGet(state, req, res, mcpConfirmMatch[1]);
    return;
  }
  if (mcpConfirmMatch && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'mcp.use');
    if (!principal) return;
    await handleMcpConfirmPost(state, req, res, mcpConfirmMatch[1]);
    return;
  }

  const mcpHandoffMatch = path.match(/^\/api\/v1\/mcp\/handoff\/([^/]+)$/);
  if (mcpHandoffMatch && req.method === 'GET') {
    const principal = await requirePrivilege(req, res, state, 'mcp.use');
    if (!principal) return;
    await handleMcpHandoffGet(state, req, res, mcpHandoffMatch[1]);
    return;
  }
  if (mcpHandoffMatch && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'mcp.use');
    if (!principal) return;
    await handleMcpHandoffPost(state, req, res, mcpHandoffMatch[1]);
    return;
  }

  const mcpToolsetsMatch = path.match(/^\/mcp\/x\/([^/]+)$/);
  const mcpAgentMatch = path.match(/^\/mcp\/agents\/([^/]+)$/);

  if ((path === '/mcp' || path === '/mcp/readonly' || mcpToolsetsMatch) && req.method === 'POST') {
    // #510 temporary shim: a live run token on exactly POST /mcp (no read-only or toolset
    // headers) is dispatched to handleRunMcp, same as POST /mcp/run. identify() does not
    // accept run tokens. A refused run token (ended run, wrong agent, unknown run) is 401
    // invalid_run_token with no OAuth challenge, matching /mcp/run. Fall through to
    // requirePrivilege only when the bearer is not a run token — including when
    // verification throws — or when the path or headers are outside the shim
    // (/mcp/readonly, /mcp/x/*, and those headers keep the main behaviour). Once a
    // live token is accepted, handler errors take the same path as /mcp/run.
    // Remove this shim when BeerCanLabs/agentic-sdlc#132 lands.
    const headerOn = (value: string | string[] | undefined) =>
      (Array.isArray(value) ? value : [value]).some((v) => typeof v === 'string' && v.trim() !== '');
    const shimPath = path === '/mcp' && !headerOn(req.headers['x-mcp-readonly']) && !headerOn(req.headers['x-mcp-toolsets']);
    if (shimPath && apiKeyFromAuthorization(req.headers.authorization) === undefined && state.runTokens) {
      let acceptedRun: Run | undefined;
      let refused = false;
      try {
        const runVerdict = await verifyRun({
          tokens: state.runTokens,
          token: bearerOf(req),
          runOf: (id) => state.runs.get(id),
          ended: (r) => isTerminal(r.state),
        });
        if (runVerdict.kind === 'ok') acceptedRun = runVerdict.run;
        else if (runVerdict.kind === 'refused') refused = true;
      } catch {
        // A throw from verification is treated as not a run token.
      }
      if (acceptedRun) {
        const runPayload = await readMcpJsonRpcPayload(req, res);
        if (!runPayload) return;
        json(res, 200, await handleRunMcp(state, runPayload, acceptedRun));
        return;
      }
      if (refused) {
        json(res, 401, { error: 'invalid_run_token' });
        return;
      }
    }

    const principal = await requirePrivilege(req, res, state, 'mcp.use');
    if (!principal) return;

    let toolsets: string[] | undefined;
    let isAll = false;
    if (mcpToolsetsMatch) {
      const parsed = parseToolsetTokens(decodeURIComponent(mcpToolsetsMatch[1]));
      if (!parsed.ok) {
        json(res, 400, { error: 'unknown_toolset', message: `Unknown toolset token: ${parsed.unknownToken}` });
        return;
      }
      toolsets = [...parsed.toolsets];
      isAll = parsed.isAll;
    } else if (typeof req.headers['x-mcp-toolsets'] === 'string' && req.headers['x-mcp-toolsets'].trim()) {
      const parsed = parseToolsetTokens(req.headers['x-mcp-toolsets']);
      if (!parsed.ok) {
        json(res, 400, { error: 'unknown_toolset', message: `Unknown toolset token: ${parsed.unknownToken}` });
        return;
      }
      toolsets = [...parsed.toolsets];
      isAll = parsed.isAll;
    }

    const isReadonly = path === '/mcp/readonly' || req.headers['x-mcp-readonly'] === 'true' || req.headers['x-mcp-readonly'] === '1';
    const clientId = extractMcpClientId(req);

    const payload = await readMcpJsonRpcPayload(req, res);
    if (!payload) return;

    json(res, 200, await handleMcp(state, payload, principal, { toolsets, isAll, readOnly: isReadonly, clientId }));
    return;
  }

  if (mcpAgentMatch && req.method === 'POST') {
    const agentId = decodeURIComponent(mcpAgentMatch[1]);
    const agent = state.agents.get(agentId);
    if (!agent || agent.state === 'RETIRED_PENDING_PURGE' || agent.state === 'PURGED' || agent.retiredAt) {
      json(res, 404, { error: 'not_found', message: 'Agent not found or retired' });
      return;
    }
    const principal = await requirePrivilege(req, res, state, 'agents.converse', { agentId });
    if (!principal) return;

    const clientId = extractMcpClientId(req);
    const payload = await readMcpJsonRpcPayload(req, res);
    if (!payload) return;

    json(res, 200, await handleAgentMcp(state, payload, principal, agentId, { clientId }));
    return;
  }

  if (path === '/mcp/run' && req.method === 'POST') {
    if (apiKeyFromAuthorization(req.headers.authorization) !== undefined) {
      json(res, 401, { error: 'invalid_run_token', message: 'API keys are not permitted on run endpoints' });
      return;
    }
    const protoHeader = req.headers['mcp-protocol-version'];
    if (typeof protoHeader === 'string' && protoHeader.trim()) {
      const trimmed = protoHeader.trim();
      if (!(SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(trimmed)) {
        json(res, 400, { error: 'unsupported_protocol_version', supported: SUPPORTED_MCP_PROTOCOL_VERSIONS });
        return;
      }
    }
    const verdict = await verifyRun({
      tokens: state.runTokens,
      token: bearerOf(req),
      runOf: (id) => state.runs.get(id),
      ended: (r) => isTerminal(r.state),
    });
    if (verdict.kind !== 'ok') {
      json(res, 401, { error: 'invalid_run_token' });
      return;
    }

    let payload: Record<string, unknown>;
    try {
      const raw = await readBody(req, MAX_TURN_BODY);
      if (!raw.trim()) {
        json(res, 200, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: empty body' } });
        return;
      }
      payload = JSON.parse(raw);
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        json(res, 200, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: expected JSON-RPC object' } });
        return;
      }
    } catch {
      json(res, 200, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }

    if (payload.jsonrpc !== '2.0' || typeof payload.method !== 'string') {
      json(res, 200, { jsonrpc: '2.0', id: payload.id ?? null, error: { code: -32600, message: 'Invalid Request: jsonrpc must be "2.0" and method must be a string' } });
      return;
    }

    if (!('id' in payload) || payload.id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }

    json(res, 200, await handleRunMcp(state, payload, verdict.run));
    return;
  }

  // --- REGISTRY SERVICE ---
  if (path === '/api/v1/registry/agents' && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'registry.register');
    if (!principal) return;
    const body = await readJson(req);
    const cartridge = (body.cartridge && typeof body.cartridge === 'object' ? body.cartridge : body) as Record<string, unknown>;
    const agentId = typeof cartridge.id === 'string' ? cartridge.id : (typeof body.id === 'string' ? body.id : randomUUID());
    const refused = registrationRefusal(state, agentId);
    if (refused) {
      state.ledger.append({ timestamp: new Date().toISOString(), agentId, type: 'action', action: `AGENT_REGISTRATION_REFUSED:${refused.error}`, actor: principal.actor });
      const { status, ...refusal } = refused;
      json(res, status, refusal);
      return;
    }
    if (SYSTEM_SERVICE_IDS.has(agentId)) {
      json(res, 409, { error: 'builtin_agent', message: `${agentId} is a built-in system agent and cannot be registered` });
      return;
    }

    // E12: the roles a cartridge declares must be well formed and name only skills it declares, or a typo would silently
    // allow a person nothing (or the wrong thing). Refused before anything is recorded.
    const roleProblems = cartridgeRoleProblems(cartridge as { roles?: unknown; skills?: unknown });
    if (roleProblems.length) {
      state.ledger.append({
        timestamp: new Date().toISOString(),
        agentId,
        type: 'action',
        action: 'AGENT_REGISTRATION_REFUSED:roles',
        actor: principal.actor,
        payloadSha256: payloadHash(roleProblems),
      });
      json(res, 422, { error: 'invalid_roles', reasons: roleProblems });
      return;
    }

    // §6.8 L3: a registration names a repository and is pinned to one exact commit, never a branch.
    const rawRepo = body.repo ?? cartridge.repo;
    // AM1: a new agent version (one registered from a repository) declares its archetype; old names are aliases for now.
    const declaredArchetype = ((cartridge.memory ?? cartridge.persistence) as { archetype?: unknown } | undefined)?.archetype;
    const archetype = canonicalArchetype(declaredArchetype);
    if (rawRepo !== undefined && !archetype) {
      state.ledger.append({ timestamp: new Date().toISOString(), agentId, type: 'action', action: 'AGENT_REGISTRATION_REFUSED:archetype', actor: principal.actor });
      json(res, 422, { error: 'archetype_required', message: 'memory.archetype is required: purpose-built, personal-assistant or team-member (AM1)' });
      return;
    }
    const archetypeWarning = typeof declaredArchetype === 'string' && LEGACY_ARCHETYPES[declaredArchetype]
      ? `memory.archetype "${declaredArchetype}" is deprecated; declare "${LEGACY_ARCHETYPES[declaredArchetype]}" (AM1)`
      : undefined;
    let source: SourceRef | undefined;
    if (rawRepo !== undefined) {
      const repo = checkRepoUrl(rawRepo);
      if (!repo) {
        json(res, 400, { error: 'invalid_repo', message: 'repo must be an https git URL without embedded credentials' });
        return;
      }
      let commit = body.commit ?? cartridge.commit;
      if (commit !== undefined && (typeof commit !== 'string' || !FULL_SHA.test(commit))) {
        json(res, 400, { error: 'invalid_commit', message: 'commit must be a full 40-character lowercase git SHA' });
        return;
      }
      if (commit === undefined) {
        try {
          commit = await (state.resolveCommit ?? gitLsRemoteResolver)(repo);
        } catch (err) {
          json(res, 422, {
            error: 'commit_unresolved',
            message: `could not resolve the default-branch HEAD of ${repo}; pass "commit" explicitly (${err instanceof Error ? err.message.split('\n')[0] : 'unknown error'})`,
          });
          return;
        }
        if (typeof commit !== 'string' || !FULL_SHA.test(commit)) {
          json(res, 422, { error: 'commit_unresolved', message: `resolver returned no full SHA for ${repo}` });
          return;
        }
      }
      source = { repo, commit: commit as string };
    }

    const recordId = typeof cartridge.id === 'string' ? cartridge.id : agentId;
    const previousAgent = state.agents.get(recordId);
    const memoryPrefix = (typeof cartridge.persistence === 'object' && cartridge.persistence !== null && 'prefix' in cartridge.persistence)
      ? (cartridge.persistence as { prefix: string }).prefix
      : (typeof cartridge.memory === 'object' && cartridge.memory !== null && 'prefix' in cartridge.memory ? (cartridge.memory as { prefix: string }).prefix : agentId);
    // GAP-263: refuse an invalid mind prefix, or one another agent holds, before anything is recorded.
    try {
      ownMindPrefix(state.agents.values(), { id: recordId, memoryPrefix });
    } catch (err: any) {
      const taken = /already belongs/.test(err.message);
      json(res, taken ? 409 : 400, { error: taken ? 'mind_prefix_taken' : 'invalid_mind_prefix', message: err.message });
      return;
    }
    // M2: the default is what an admin set, never a name in code. Refused before anything about the agent is recorded.
    const model = [cartridge.model, body.model].find((m): m is string => typeof m === 'string' && m !== '') ?? defaultModelOf(state);
    if (!model) {
      state.ledger.append({ timestamp: new Date().toISOString(), agentId, type: 'action', action: `AGENT_REGISTRATION_REFUSED:${NO_DEFAULT_MODEL.error}`, actor: principal.actor });
      json(res, 409, NO_DEFAULT_MODEL);
      return;
    }
    const hasCartridgeWrapper = Boolean(body.cartridge && typeof body.cartridge === 'object');
    const rawKind = body.kind !== undefined ? body.kind : cartridge.kind;
    // On re-registration (`previousAgent !== undefined`), `cartridge.accountableLead` inside `body.cartridge` is the
    // checked-in manifest default (for first-time registration) and NEVER an explicit ownership override — only
    // top-level `body.accountableLead`, `body.owners`, `body.actAs`, or `body.onBehalfOf` mutates live GrantStore state.
    const rawLead =
      body.accountableLead !== undefined
        ? body.accountableLead
        : !previousAgent || !hasCartridgeWrapper
          ? cartridge.accountableLead
          : undefined;
    const hasExplicitOwnershipMutation =
      rawLead !== undefined ||
      body.owners !== undefined ||
      body.actAs !== undefined ||
      body.onBehalfOf !== undefined;

    let ownershipOnBehalfOf: string | undefined;
    let resolvedRecordKind: AgentKind | undefined;
    let resolvedAccountableLead: string | undefined;
    let nextConfigOwners: string[] | undefined;
    let replaceConfigOwners = false;

    if (previousAgent && !hasExplicitOwnershipMutation) {
      if (state.grants && !state.grants.healthy) {
        json(res, 503, { error: 'grant_store_unavailable', message: 'grant store is unhealthy' });
        return;
      }
      if (state.principals && !state.principals.healthy) {
        json(res, 503, { error: 'principal_store_unavailable', message: 'principal store is unhealthy' });
        return;
      }
      const prevEffectiveKind = effectiveAgentKind(previousAgent);
      let explicitKind: AgentKind | undefined;
      if (rawKind !== undefined && rawKind !== null) {
        explicitKind = parseAgentKind(rawKind);
        if (!explicitKind) {
          json(res, 400, { error: 'invalid_kind', message: 'kind must be "personal" or "team"' });
          return;
        }
        if (explicitKind !== prevEffectiveKind) {
          json(res, 409, {
            error: 'agent_kind_conflict',
            message: `cannot change agent kind from '${prevEffectiveKind}' to '${explicitKind}' on re-registration`,
          });
          return;
        }
      }
      resolvedRecordKind = explicitKind ?? previousAgent.kind;
      resolvedAccountableLead = prevEffectiveKind === 'team' ? accountableLeadOf(state, recordId, previousAgent) : undefined;
    } else {
      if (previousAgent && rawKind !== undefined && rawKind !== null) {
        const parsedReRegKind = parseAgentKind(rawKind);
        if (!parsedReRegKind) {
          json(res, 400, { error: 'invalid_kind', message: 'kind must be "personal" or "team"' });
          return;
        }
        if (parsedReRegKind !== effectiveAgentKind(previousAgent)) {
          json(res, 409, {
            error: 'agent_kind_conflict',
            message: `cannot change agent kind from '${effectiveAgentKind(previousAgent)}' to '${parsedReRegKind}' on re-registration`,
          });
          return;
        }
      }
      const ownership = resolveAgentOwnershipOnSubmit(state, principal, {
        kind: rawKind !== undefined ? rawKind : previousAgent?.kind,
        accountableLead: rawLead,
        owners: body.owners,
        actAs: body.actAs,
        onBehalfOf: body.onBehalfOf,
        defaultKindWhenOmitted: 'omit',
      });
      if (!ownership.ok) {
        json(res, ownership.status, ownership.body);
        return;
      }
      const explicitRegModels = [
        typeof cartridge.model === 'string' ? cartridge.model : (typeof body.model === 'string' ? body.model : undefined),
        ...(Array.isArray(cartridge.approvedModels) ? cartridge.approvedModels : []),
        ...(Array.isArray(body.approvedModels) ? body.approvedModels : []),
      ];
      const previewKind: AgentKind = (ownership.recordKind ?? previousAgent?.kind ?? 'personal') === 'team' ? 'team' : 'personal';
      let previewOwner: string | undefined;
      if (previewKind === 'personal') {
        const candidateOwner = ownership.grantSubject ?? ownership.configOwners?.[0];
        if (candidateOwner) {
          try {
            const c = normalizeActorToPrincipal(candidateOwner, state.principals);
            if (isValidUserPrincipalId(c)) previewOwner = c;
          } catch {
            previewOwner = undefined;
          }
        } else if (previousAgent) {
          previewOwner = activePersonalOwnerOf(state, recordId);
        }
      }
      const regByomCheck = checkPersonalByomModelsForAgent(state, recordId, explicitRegModels, {
        kind: previewKind,
        activeOwner: previewOwner,
      });
      if (!regByomCheck.ok) {
        json(res, regByomCheck.status, {
          error: regByomCheck.error,
          model: regByomCheck.model,
          message: regByomCheck.message,
        });
        return;
      }
      const grantResult = await applyAgentOwnershipGrant(state, recordId, principal, ownership, {
        replaceExisting: Boolean(previousAgent && ownership.isAdmin),
      });
      if (!grantResult.ok) {
        json(res, grantResult.status, grantResult.body);
        return;
      }
      const canonicalGrantSubject = grantResult.grant?.subject;
      ownershipOnBehalfOf = ownership.onBehalfOf;
      resolvedRecordKind = ownership.recordKind ?? previousAgent?.kind;
      resolvedAccountableLead =
        resolvedRecordKind === 'team'
          ? (canonicalGrantSubject ?? ownership.accountableLead ?? previousAgent?.accountableLead)
          : undefined;
      if (resolvedRecordKind === 'team') {
        // accountableLead / actAs must not wipe the admin-set explicit owner. Only an explicit empty owners list does.
        const clearsExplicitOwner = Array.isArray(body.owners) && body.owners.length === 0;
        if (previousAgent && !clearsExplicitOwner) {
          replaceConfigOwners = false;
        } else {
          replaceConfigOwners = true;
          nextConfigOwners = undefined;
        }
      } else if (ownership.configOwners !== undefined) {
        replaceConfigOwners = true;
        nextConfigOwners = canonicalGrantSubject ? [canonicalGrantSubject] : ownership.configOwners;
      }
    }

    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId,
      type: 'action',
      action: 'AGENT_REGISTERED',
      actor: principal.actor,
      ...(ownershipOnBehalfOf ? { onBehalfOf: ownershipOnBehalfOf } : {}),
      ...(source ? { commit: source.commit } : {}),
    });
    
    // Only a first registration gets the global default; re-registering keeps the policy its owner set (GAP-048).
    const globalPolicy = state.policies.get('__global__');
    let stateResult: 'PENDING_BUDGET' | 'PENDING_DEPLOY' = isHouseStaff(agentId) ? 'PENDING_DEPLOY' : 'PENDING_BUDGET';

    if (state.policies.has(agentId)) {
      if (state.policies.get(agentId).budgetUsd) stateResult = 'PENDING_DEPLOY';
    } else if (globalPolicy && globalPolicy.budgetUsd) {
      state.policies.set(agentId, globalPolicy);
      stateResult = 'PENDING_DEPLOY';
      state.ledger.append({
        timestamp: new Date().toISOString(),
        agentId,
        type: 'action',
        action: 'BUDGET_APPROVED_BY_POLICY',
        actor: 'SYSTEM.policy'
      });
    }
    const artifact = typeof cartridge.compute === 'object' && cartridge.compute !== null
      ? ((cartridge.compute as { ref?: string }).ref ?? '')
      : (typeof cartridge.repo === 'string' ? cartridge.repo : (typeof body.repo === 'string' ? body.repo : ''));

    const classified = cartridge.secrets && typeof cartridge.secrets === 'object'
      ? classifySecrets(cartridge.secrets as Parameters<typeof classifySecrets>[0])
      : classifySecrets({ requires: Array.isArray(body.secrets) ? body.secrets : [] });
    const requires = classified.all;
    const ungated = classified.ungated;
    const gated = classified.gated;
    const triggers = (Array.isArray(cartridge.triggers) ? cartridge.triggers : (Array.isArray(body.triggers) ? body.triggers : [])) as Surface['triggers'];

    const warmDownSeconds = (typeof cartridge.runtime === 'object' && cartridge.runtime !== null && 'warmDownSeconds' in cartridge.runtime)
      ? Number((cartridge.runtime as { warmDownSeconds: number }).warmDownSeconds)
      : undefined;

    // M2: the models the cartridge was built for, preferred first. A request shown to the admin, never a grant.
    const requestedModels = Array.isArray(cartridge.requestedModels)
      ? cartridge.requestedModels
      : Array.isArray(cartridge.models)
      ? cartridge.models
      : (Array.isArray(body.requestedModels) ? body.requestedModels : (Array.isArray(body.models) ? body.models : []));
    const approvedModels = Array.isArray(cartridge.approvedModels) && cartridge.approvedModels.length > 0
      ? cartridge.approvedModels
      : (Array.isArray(body.approvedModels) && body.approvedModels.length > 0 ? body.approvedModels : [model]);

    const record: AgentRecord = {
      id: typeof cartridge.id === 'string' ? cartridge.id : agentId,
      // #65: a display name set in the factory survives re-registration; otherwise the cartridge names the agent.
      ...(state.agents.get(typeof cartridge.id === 'string' ? cartridge.id : agentId)?.nameSetInFactory
        ? { name: state.agents.get(typeof cartridge.id === 'string' ? cartridge.id : agentId)!.name, nameSetInFactory: true }
        : { name: typeof cartridge.name === 'string' ? cartridge.name : (typeof body.name === 'string' ? body.name : agentId) }),
      role: typeof cartridge.role === 'string' ? cartridge.role : (typeof body.role === 'string' ? body.role : 'Agent'),
      ...(resolvedRecordKind ? { kind: resolvedRecordKind } : {}),
      ...(resolvedAccountableLead ? { accountableLead: resolvedAccountableLead } : {}),
      state: stateResult,
      provider: 'cloud',
      artifact,
      requires,
      ungated: ungated.length ? ungated : requires,
      gated,
      triggers,
      memoryPrefix,
      warmDownSeconds,
      dir: '/tmp/' + agentId,
      model,
      requestedModels,
      approvedModels,
      ...(source ? { repo: source.repo, commit: source.commit } : {}),
      ...connectionsOf(cartridge),
      ...credentialsOf({ secrets: cartridge.secrets ?? (Array.isArray(body.secrets) ? { requires: body.secrets } : undefined) }),
      ...egressOf(cartridge),
      ...rolesOf(cartridge),
      ...skillRoutesOf(cartridge),
      ...skillIdsOf(cartridge),
      ...memoryArchetypeOf(cartridge),
    };
    state.agents.set(record.id, record);

    // E7 deny-by-default: registration grants nothing. The cartridge's declared egress is a request an admin
    // reviews; routes, hosts, and budgets come only from the policy API.

    registryOf(state).save(record);
    const hadConfig = Boolean(state.configs?.current(record.id));
    if (state.configs && replaceConfigOwners) {
      const { owners: _prevOwners, ...baseCfg } = configOf(state, record.id);
      const { record: cfgRec, created: cfgCreated } = await state.configs.put(
        {
          ...baseCfg,
          ...(nextConfigOwners && nextConfigOwners.length ? { owners: nextConfigOwners } : {}),
        },
        {
          updatedBy: principal.actor,
          reason: changeReason(req, hadConfig ? 're-registered' : 'registered'),
          replaces: ['owners'],
        },
      );
      if (cfgCreated) {
        state.ledger.append({
          timestamp: new Date().toISOString(),
          agentId: cfgRec.agentId,
          type: 'action',
          action: 'CONFIG_VERSIONED',
          actor: principal.actor,
          requestId: `config:${cfgRec.agentId}:v${cfgRec.version}`,
          payloadSha256: cfgRec.hash,
        });
      }
    } else {
      await recordConfig(state, record.id, { actor: principal.actor, reason: changeReason(req, hadConfig ? 're-registered' : 'registered') });
    }
    if (previousAgent && hasExplicitOwnershipMutation) {
      await detachDisallowedPersonalModelsOnAgent(state, record.id, principal.actor, 'ownership updated on re-registration (D15)');
    }
    json(res, 201, archetypeWarning ? { ...record, warnings: [archetypeWarning] } : record);
    return;
  }
  
  if (path === '/api/v1/registry/agents' && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'agents.read'))) return;
    json(res, 200, enrichAgents(state, Array.from(state.agents.values()).filter((a) => !a.ephemeral)));
    return;
  }

  /**
 * The skills an agent declares. A record saved before `skillIds` existed (dynamic records load as saved, not re-derived)
 * has none, so fall back to the skills we can still see: those with an egress route, and those a role names. That can
 * miss a skill with neither; registering the agent again records them all.
 */
function skillIdsFor(agent: { skillIds?: string[]; skillRoutes?: Record<string, string[]>; roles?: Array<{ skills: Record<string, unknown> }> }): string[] {
  if (agent.skillIds) return agent.skillIds;
  const ids = new Set(Object.keys(agent.skillRoutes ?? {}));
  for (const r of agent.roles ?? []) for (const s of Object.keys(r.skills ?? {})) if (s !== '*') ids.add(s);
  return [...ids];
}

// E12: the roles an agent's cartridge declares, for the screen that assigns them and the egress that applies them.
  const rolesMatch = path.match(/^\/api\/v1\/agents\/([^/]+)\/roles$/);
  if (rolesMatch && req.method === 'GET') {
    const agentId = decodeURIComponent(rolesMatch[1]);
    if (!(await requirePrivilege(req, res, state, 'agents.roles.read', { agentId }))) return;
    const recorded = state.agents.get(agentId);
    if (!recorded) {
      json(res, 404, { error: 'not_found' });
      return;
    }
    // CF1: the roles and skill routes in force: the factory's section when it holds roles, the cartridge's otherwise.
    const agent = agentInForce(state, recorded);
    const roles = agent.roles ?? [];
    // `?held=Family,Realtor`: what someone who holds those roles may use, by the rule the egress will apply (E12, TSK-174;
    // nothing enforces it there yet). More than 20 names is refused, not silently cut.
    const heldParam = new URL(req.url ?? '/', 'http://factory.local').searchParams.get('held');
    const held = heldParam === null ? undefined : heldParam.split(',').map((s) => s.trim()).filter(Boolean);
    if (held && held.length > 20) {
      json(res, 400, { error: 'too_many_roles', max: 20, message: 'ask about at most 20 roles at a time' });
      return;
    }
    const skillIds = skillIdsFor(agent);
    json(res, 200, {
      agentId,
      roles,
      // Owner is declared but never assigned (it comes from ownership): these are the names a person can be given.
      assignable: roles.map((r) => r.name).filter((n) => n.toLowerCase() !== 'owner'),
      skillRoutes: agent.skillRoutes ?? {},
      skillIds,
      ...(held ? { effective: effectiveAccess(roles, held, skillIds, agent.skillRoutes ?? {}) } : {}),
    });
    return;
  }

  if (await handleAgentBuilds(state, req, res, path)) return;
  if (await handleAgentIdentity(state, req, res, path)) return;

  const regAgentMatch = path.match(/^\/api\/v1\/registry\/agents\/([^/]+)$/);
  if (regAgentMatch && req.method === 'GET') {
    if (!(await requirePrivilege(req, res, state, 'agents.read'))) return;
    const agent = state.agents.get(regAgentMatch[1]);
    if (!agent) {
      json(res, 404, { error: 'not_found' });
      return;
    }
    json(res, 200, enrichAgent(state, agent));
    return;
  }

  // S19 (D25, D27, D28): the budget-owner (admin as backup) allocates an agent's AI model budget, outside submission.
  // Only `budgetUsd` changes: routes and every other policy field stay as they are.
  const allocMatch = path.match(/^\/api\/v1\/budget\/agents\/([^/]+)$/);
  if (allocMatch && req.method === 'PUT') {
    const principal = await requirePrivilege(req, res, state, 'budget.allocate');
    if (!principal) return;
    const agentId = allocMatch[1];
    const agent = state.agents.get(agentId);
    if (!agent) {
      json(res, 404, { error: 'not_found' });
      return;
    }
    if (agent.isBuiltin || agent.category === 'builtin' || SYSTEM_SERVICE_IDS.has(agent.id)) {
      json(res, 400, { error: 'builtin_agents_exempt_from_budget' });
      return;
    }
    const body = (await readJson(req)) as { budgetUsd?: unknown } | undefined;
    const b = body && typeof body === 'object' ? (body.budgetUsd as Record<string, unknown> | undefined) : undefined;
    const keys = b && typeof b === 'object' && !Array.isArray(b) ? Object.keys(b) : [];
    const valid =
      keys.length > 0 &&
      Object.keys(body ?? {}).every((k) => k === 'budgetUsd') &&
      keys.every((k) => (k === 'perDay' || k === 'perMonth') && typeof b![k] === 'number' && Number.isFinite(b![k] as number) && (b![k] as number) >= 0);
    if (!valid) {
      json(res, 400, { error: 'invalid_budget', message: 'body must be { budgetUsd: { perDay?: number >= 0, perMonth?: number >= 0 } } and nothing else' });
      return;
    }
    const current = state.policies.get(agentId) ?? { routes: ['anthropic', 'openai'] };
    const checked = validatePolicy({ ...current, budgetUsd: { ...current.budgetUsd, ...(b as object) } });
    if (!checked.ok) {
      json(res, 400, { error: checked.error });
      return;
    }
    state.policies.set(agentId, checked.policy);
    unblockAffordableRuns(state, agentId, checked.policy?.budgetUsd, principal.actor);
    if (agent.state === 'PENDING_BUDGET') agent.state = 'PENDING_DEPLOY';
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId,
      type: 'action',
      action: 'BUDGET_ALLOCATED',
      actor: principal.actor,
    });
    await recordConfig(state, agentId, { actor: principal.actor, reason: changeReason(req, 'budget allocated') });
    registryOf(state).save(agent);
    json(res, 200, { agentId, budgetUsd: checked.policy?.budgetUsd ?? {} });
    return;
  }

  const budgetMatch = path.match(/^\/api\/v1\/registry\/agents\/([^/]+)\/budget$/);
  if (budgetMatch && req.method === 'PUT') {
    const principal = await requirePrivilege(req, res, state, 'registry.budget.set');
    if (!principal) return;
    const agentId = budgetMatch[1];
    const agent = state.agents.get(agentId);
    // GAP-060: never a budget (a policy) for an id that is not a known agent.
    if (!agent) {
      json(res, 404, { error: 'not_found' });
      return;
    }
    const isBuiltin = Boolean(agent.isBuiltin || agent.category === 'builtin' || SYSTEM_SERVICE_IDS.has(agent.id));
    if (isBuiltin) {
      json(res, 400, {
        error: 'builtin_agents_exempt_from_budget',
        message: 'Built-in system agents are critical infrastructure and are exempt from spend limits. Budgets cannot be assigned.',
      });
      return;
    }
    const body = await readJson(req);
    let policyInput: unknown = body;
    if (body && typeof body === 'object' && 'spendLimitUsd' in body) {
      const currentPol = state.policies.get(agentId) ?? { routes: ['anthropic', 'openai'] };
      const period = (body as any).period === 'monthly' ? 'perMonth' : 'perDay';
      policyInput = {
        ...currentPol,
        budgetUsd: {
          ...currentPol.budgetUsd,
          [period]: Number((body as any).spendLimitUsd),
        },
      };
    }
    // GAP-255: the run env is policy.set's, never registry.budget.set's: this route keeps the agent's current env and
    // refuses a different one (the console saves the whole policy it read, env included, unchanged).
    const currentEnv = state.policies.get(agentId)?.env;
    if (policyInput && typeof policyInput === 'object' && !Array.isArray(policyInput)) {
      const { env: sentEnv, addons: sentAddons, actionGrants: sentActions, teams: sentTeams, workspace: sentWorkspace, ciJobs: sentCiJobs, ...rest } = policyInput as Record<string, unknown>;
      const sorted = (e: unknown) => JSON.stringify(e && typeof e === 'object' ? Object.entries(e).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)) : e);
      if (sentEnv !== undefined && sorted(sentEnv) !== sorted(currentEnv ?? {})) {
        json(res, 403, { error: 'env is set with PUT /api/v1/agents/:id/policy (policy.set), not the budget route' });
        return;
      }
      // §6.20 AS6: so are the add-on grants, with their own checks.
      const currentAddons = state.policies.get(agentId)?.addons;
      if (sentAddons !== undefined && canonicalJson(sentAddons) !== canonicalJson(currentAddons ?? {})) {
        json(res, 403, { error: 'addons are set with PUT /api/v1/agents/:id/policy (policy.set), not the budget route' });
        return;
      }
      // E11: and the approved actions.
      const currentActions = state.policies.get(agentId)?.actionGrants;
      if (sentActions !== undefined && canonicalJson(sentActions) !== canonicalJson(currentActions ?? {})) {
        json(res, 403, { error: 'approved actions are set with PUT /api/v1/agents/:id/action-grants (policy.set), not the budget route' });
        return;
      }
      // RT9, RT10: and so are the teams an agent serves, its workspace and its CI jobs.
      const { teams, workspace, ciJobs } = state.policies.get(agentId) ?? {};
      if ((sentTeams !== undefined && canonicalJson(sentTeams) !== canonicalJson(teams ?? [])) || (sentWorkspace !== undefined && canonicalJson(sentWorkspace) !== canonicalJson(workspace ?? {})) || (sentCiJobs !== undefined && canonicalJson(sentCiJobs) !== canonicalJson(ciJobs ?? []))) {
        json(res, 403, { error: 'teams, workspace and ciJobs are set with PUT /api/v1/agents/:id/policy (policy.set), not the budget route' });
        return;
      }
      policyInput = { ...rest, ...(currentActions ? { actionGrants: currentActions } : {}), ...(currentEnv ? { env: currentEnv } : {}), ...(currentAddons ? { addons: currentAddons } : {}), ...(teams ? { teams } : {}), ...(workspace ? { workspace } : {}), ...(ciJobs ? { ciJobs } : {}) };
    }
    const checked = validatePolicy(policyInput);
    if (!checked.ok) {
      json(res, 400, { error: checked.error });
      return;
    }
    const budgetEnvError = policyEnvSecretError(state, checked.policy);
    if (budgetEnvError) {
      json(res, 400, { error: budgetEnvError });
      return;
    }
    state.policies.set(agentId, pruneActionGrants(checked.policy));
    unblockAffordableRuns(state, agentId, checked.policy?.budgetUsd, principal.actor);
    if (agent.state === 'PENDING_BUDGET') {
      agent.state = 'PENDING_DEPLOY';
    }
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId,
      type: 'action',
      action: 'BUDGET_APPROVED',
      actor: principal.actor,
    });
    await recordConfig(state, agentId, { actor: principal.actor, reason: changeReason(req, 'budget updated') });
    registryOf(state).save(agent);
    json(res, 200, enrichAgent(state, agent));
    return;
  }

  const retireMatch = path.match(/^\/api\/v1\/registry\/agents\/([^/]+)\/retire$/);
  if (retireMatch && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'registry.retire');
    if (!principal) return;
    const agentId = retireMatch[1];
    const agent = state.agents.get(agentId);
    if (!agent) {
      json(res, 404, { error: 'not_found' });
      return;
    }
    agent.state = 'RETIRED_PENDING_PURGE';
    const now = new Date();
    agent.retiredAt = now.toISOString();
    agent.purgeDueAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
    state.ledger.append({
      timestamp: now.toISOString(),
      agentId,
      type: 'action',
      action: 'AGENT_RETIRED_PENDING_PURGE',
      actor: principal.actor,
    });
    // RT9: a retired agent has no jobs left, however many it had.
    await cancelRuns(state, agentId, principal.actor, 'the agent was retired');
    dropOpsAgent(state, agentId, principal.actor, 'retired');
    registryOf(state).save(agent);
    void state.ready?.tick(); // RT7: a retired agent keeps no container waiting
    json(res, 200, agent);
    return;
  }

  const reinstateMatch = path.match(/^\/api\/v1\/registry\/agents\/([^/]+)\/reinstate$/);
  if (reinstateMatch && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'registry.reinstate');
    if (!principal) return;
    const agentId = reinstateMatch[1];
    const agent = state.agents.get(agentId);
    if (!agent) {
      json(res, 404, { error: 'not_found' });
      return;
    }
    if (agent.state !== 'RETIRED_PENDING_PURGE') {
      json(res, 400, { error: 'agent_not_retired', message: 'Only retired agents can be reinstated' });
      return;
    }
    agent.state = 'SLEEPING';
    delete agent.retiredAt;
    delete agent.purgeDueAt;
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId,
      type: 'action',
      action: 'AGENT_REINSTATED',
      actor: principal.actor,
    });
    registryOf(state).save(agent);
    json(res, 200, agent);
    return;
  }

  const purgeMatch = path.match(/^\/api\/v1\/registry\/agents\/([^/]+)\/purge$/);
  if (purgeMatch && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'registry.purge');
    if (!principal) return;
    const agentId = purgeMatch[1];
    const agent = state.agents.get(agentId);
    if (!agent) {
      json(res, 404, { error: 'not_found' });
      return;
    }
    if (agent.isBuiltin || SYSTEM_SERVICE_IDS.has(agent.id)) {
      json(res, 400, { error: 'builtin_agent', message: 'Built-in system agents cannot be purged' });
      return;
    }

    // Stop active runtime compute for the agent if running
    if (state.runtime) {
      await cancelRuns(state, agentId, principal.actor, 'the agent was deleted');
      await state.runtime.stop(agent).catch(() => undefined);
    }

    // Teardown cloud resources (IAM roles, ECS task definitions, ECR image tags)
    let teardown: PurgeComputeResult | undefined;
    if (state.deployProvider?.purgeCompute) {
      try {
        teardown = await state.deployProvider.purgeCompute(agentId);
      } catch (err) {
        json(res, 502, {
          error: 'cloud_teardown_failed',
          message: `Cloud resource teardown failed: ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }
    }

    // Purge per-agent oauth-user grants best-effort
    try {
      await purgeUserOAuth(state, agentId, principal.actor);
    } catch {
      // best-effort
    }

    state.agents.delete(agentId);
    if (state.consoleReplies) {
      state.consoleReplies = state.consoleReplies.filter((r) => r.agentId !== agentId);
    }
    state.consoleDms?.purgeAgent(agentId);
    state.privacySettings?.purgeAgent(agentId);
    // M6: an agent's model access goes with it.
    for (const g of modelAccessOf(state).purgeAgent(agentId)) {
      state.ledger.append({ timestamp: new Date().toISOString(), agentId, type: 'action', action: 'MODEL_ACCESS_REVOKED', actor: principal.actor, model: g.model, reason: 'agent-purged' });
    }
    registryOf(state).remove(agentId);
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId,
      type: 'action',
      action: 'AGENT_PURGED',
      actor: principal.actor,
    });
    dropOpsAgent(state, agentId, principal.actor, 'purged');
    // GAP-060: a purged agent leaves no policy or configuration record behind. Both are recoverable: the policy file is
    // moved to policies-orphaned/, the configuration removal is versioned (R1).
    for (const id of state.policies.archive([agentId]).archived) {
      state.ledger.append({ timestamp: new Date().toISOString(), agentId: id, type: 'action', action: 'POLICY_ORPHAN_ARCHIVED', actor: principal.actor });
    }
    try {
      await removeConfig(state, agentId, { actor: principal.actor, reason: changeReason(req, 'agent purged') });
    } catch (err) {
      console.error(`[control-plane] configuration for ${agentId} not removed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (state.grants && state.grants.healthy) {
      for (const g of state.grants.list({ scopeKind: 'agent', scopeId: agentId, includeExpired: true })) {
        await state.grants.revoke(g.id, { by: principal.actor }).catch(() => undefined);
      }
    }
    json(res, 200, { ok: true, id: agentId, action: 'purged', ...(teardown ? { teardown } : {}) });
    return;
  }
  
  const deployMatch = path.match(/^\/api\/v1\/registry\/agents\/([^\/]+)\/deploy$/);
  if (deployMatch && req.method === 'POST') {
    const principal = await requirePrivilege(req, res, state, 'registry.deploy');
    if (!principal) return;
    const agentId = deployMatch[1];
    const agent = state.agents.get(agentId);
    if (!agent) {
      json(res, 404, { error: 'not_found' });
      return;
    }
    if (agent.isBuiltin || SYSTEM_SERVICE_IDS.has(agent.id)) {
      json(res, 400, { error: 'builtin_agent', message: 'Built-in system agents are deployed with the platform, not through the registry' });
      return;
    }
    if (agent.state === 'DEPLOYING' || isDeploying(state, agentId) || agent.state === 'RETIRED_PENDING_PURGE' || agent.state === 'PURGED') {
      json(res, 409, { error: 'invalid_state', message: `Agent is ${agent.state}` });
      return;
    }

    // CF6: an agent created from a configuration has no repository to admit; it runs on the pinned shared runtime.
    if (agent.createdFrom === 'configuration') {
      await deployConfigured(state, agent, principal.actor, req, res);
      return;
    }

    // A deploy request may re-pin the registered source to another exact commit (it is then admitted afresh).
    // L4: only an admitted commit deploys, as an image tagged by its SHA. A record without a pinned source, or
    // whose image is a mutable tag, is refused rather than built from "latest" (the Registrar's rule).
    const body = await readJson(req);
    const pin = pinSource(agent, body);
    if (!pin.ok) {
      json(res, pin.error === 'commit_required' ? 409 : 400, { error: pin.error, message: pin.message });
      return;
    }
    const { repo, commit } = pin.source;

    // L4 / E7: a policy owner must have set this agent's own policy, with at least one route, before it deploys.
    if (!state.policies.has(agentId) || state.policies.get(agentId).routes.length === 0) {
      json(res, 409, { error: 'policy_required', message: 'Set the agent policy (PUT /api/v1/agents/:id/policy) with at least one route before deploying' });
      return;
    }

    if (!state.deployProvider) {
      json(res, 501, { error: 'deploy_provider_not_configured', message: 'No deploy provider bound. Configure a DeployProvider for your target cloud.' });
      return;
    }

    // SK4: the image is the agent's source plus the skills its configuration adopts, each at its approved pin.
    const built = buildSkillsFor(state, agentId);
    if (!built.ok) {
      json(res, 409, { error: built.error, message: built.message });
      return;
    }

    const source: SourceRef = { repo, commit };
    const previousState = agent.state;
    // Before the source is re-pinned: a deploy that fails or is cut off must not leave its commit behind.
    if (agent.deployedCommit) keepLastGood(agent);
    agent.repo = repo;
    agent.commit = commit;
    agent.state = 'DEPLOYING';
    agent.admission = beginAdmission(commit, undefined, previousState);
    registryOf(state).save(agent);
    await recordConfig(state, agentId, { actor: principal.actor, reason: changeReason(req, `deploy of ${commit}`) });
    json(res, 202, agent);

    void runDeploy(state, { agent, actor: principal.actor, source, skills: built.skills, previousState, isApply: false }).then((result) =>
      // The configuration named the new commit from the start.
      result !== 'deployed' && agent.commit !== commit ? recordConfig(state, agentId, { actor: principal.actor, reason: `deploy of ${commit} did not succeed` }) : undefined,
    );
    return;
  }

  if (path === '/api/v1/policies/budget' && req.method === 'GET') {
    const principal = await requirePrivilege(req, res, state, 'policy.budget.read');
    if (!principal) return;
    // #589: a stored system policy is the object PUT persisted. When none was ever set, the
    // effective default is the policy-store fallback, marked configured: false.
    const policy = state.policies.get(GLOBAL_POLICY_ID);
    json(res, 200, state.policies.has(GLOBAL_POLICY_ID) ? policy : { ...policy, configured: false });
    return;
  }

  if (path === '/api/v1/policies/budget' && req.method === 'PUT') {
    const principal = await requirePrivilege(req, res, state, 'policy.budget.set');
    if (!principal) return;
    const checked = validatePolicy(await readJson(req));
    if (!checked.ok) {
      json(res, 400, { error: checked.error });
      return;
    }
    // #312: a helper allow-list is per agent only; a global/default policy may not carry one.
    if (checked.policy.subagents !== undefined) {
      json(res, 400, { error: 'subagents are set per agent, never in the global policy' });
      return;
    }
    // #319: a wake allow-list is per agent only; a global/default policy may not carry one.
    if (checked.policy.wakeAgents !== undefined) {
      json(res, 400, { error: 'wakeAgents are set per agent, never in the global policy' });
      return;
    }
    // RT9: the teams an agent serves are per agent only.
    if (checked.policy.teams !== undefined) {
      json(res, 400, { error: 'teams are set per agent, never in the global policy' });
      return;
    }
    // RT10: so is a workspace.
    if (checked.policy.workspace !== undefined) {
      json(res, 400, { error: 'workspace is set per agent, never in the global policy' });
      return;
    }
    if (checked.policy.ciJobs !== undefined) {
      json(res, 400, { error: 'ciJobs are set per agent, never in the global policy' });
      return;
    }
    // E7-S7: a hand-off allow-list is per agent only.
    if (checked.policy.handoffAgents !== undefined) {
      json(res, 400, { error: 'handoffAgents are set per agent, never in the global policy' });
      return;
    }
    // #962: delegated operations are per agent only.
    if (checked.policy.delegatedOps !== undefined) {
      json(res, 400, { error: 'delegatedOps are set per agent, never in the global policy' });
      return;
    }
    // GAP-255: deployment settings are per agent only.
    if (checked.policy.env !== undefined) {
      json(res, 400, { error: 'env is set per agent, never in the global policy' });
      return;
    }
    // §6.20 AS6: add-on grants are per agent only.
    if (checked.policy.addons !== undefined) {
      json(res, 400, { error: 'addons are granted per agent, never in the global policy' });
      return;
    }
    // E11: so are approved actions.
    if (checked.policy.actionGrants !== undefined) {
      json(res, 400, { error: 'actions are approved per agent, never in the global policy' });
      return;
    }
    // M6(2): the global policy is copied into new agents, so it never names a restricted model.
    const globalRestricted = policyModels(checked.policy).find((m) => isRestricted(state, m));
    if (globalRestricted) {
      json(res, 403, { error: 'model_restricted', model: globalRestricted, message: `${globalRestricted} is only for agents an admin has approved, so it cannot be in the policy every agent starts from.` });
      return;
    }
    state.policies.set('__global__', checked.policy);
    json(res, 200, checked.policy);
    return;
  }

  // GAP-062 (M2, E7): one place chooses an agent's models, its policy (`PUT /api/v1/agents/:id/policy`, the
  // console's Policy tab). The old approve and hot-swap endpoints granted models outside that editor and rewrote
  // the agent's declared preferred model, which no run reads. They are gone; a caller is told where to go instead.
  const retiredModelMatch = path.match(/^\/api\/v1\/registry\/agents\/([^/]+)\/(model|models\/approve)$/);
  if (retiredModelMatch && (req.method === 'POST' || req.method === 'PUT')) {
    const principal = await requirePrivilege(req, res, state, 'registry.model.set');
    if (!principal) return;
    json(res, 410, {
      error: 'models_set_in_policy',
      message: `An agent's models are granted only in its policy: PUT /api/v1/agents/${retiredModelMatch[1]}/policy with "models".`,
    });
    return;
  }
  // --- END REGISTRY SERVICE ---
  json(res, 404, { error: 'not_found' });
}


function wantsHtml(req: http.IncomingMessage): boolean {
  return String(req.headers.accept ?? '').includes('text/html');
}

/**
 * #605 / R17: the private probe listener is configured when `FACTORY_INTERNAL_HEALTH_PORT` is a positive integer
 * other than `PORT`. Callers pass the env; the health body never includes the port or the bind address.
 */
export function privateHealthProbeConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  const listen = parseInt(env.PORT || '8088', 10);
  const probe = parseInt(env.FACTORY_INTERNAL_HEALTH_PORT ?? '', 10);
  return Number.isInteger(probe) && probe > 0 && probe !== listen;
}

function healthBody(state: FactoryState, started: number) {
  return {
    status: 'ok',
    version: state.version,
    uptime: Math.round((Date.now() - started) / 1000),
    timestamp: new Date().toISOString(),
    privateHealthPort: state.privateHealthProbe === true,
  };
}

/**
 * S16 (D22): the private probe listener for ALB/ECS health checks. It answers GET /healthz with `{status:'ok'}` only and
 * 404 for everything else, so it leaks nothing even when reachable. Bind it to a port the security group opens only to
 * the load balancer. `isReady` (default: always) keeps it answering 503 `{status:'starting'}` until the factory serves.
 */
export function createProbeServer(isReady: () => boolean = () => true): http.Server {
  return http.createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && path === '/healthz') return isReady() ? json(res, 200, { status: 'ok' }) : json(res, 503, { status: 'starting' });
    return json(res, 404, { error: 'not_found' });
  });
}

/**
 * GAP-255: a deployment setting is never a credential the factory already holds. Checked on every route that writes a
 * policy's env. Values and secrets shorter than 8 characters are not compared (too many false matches). Every env
 * value is checked against secretValues, including values already stored. The error names the offending env key,
 * never its value. Public GitHub App ids and slugs are kept out of secretValues at the source (isPublicSecretName).
 */
function policyEnvSecretError(state: FactoryState, policy: AgentPolicy): string | undefined {
  const entries = Object.entries(policy.env ?? {}).filter(([, v]) => v.length >= 8);
  if (!entries.length) return undefined;
  for (const secret of state.secretValues) {
    if (secret.length < 8) continue;
    const hit = entries.find(([, v]) => v.includes(secret));
    if (hit) return `env ${hit[0]} carries a secret value: set it as the agent's secret instead`;
  }
  return undefined;
}
