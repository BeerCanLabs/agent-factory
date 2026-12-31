// Must include every state the control plane sets (packages/registrar/src/catalog.ts); a conformance test enforces this.
export type AgentState =
  | 'DRAFT'
  | 'PENDING_BUDGET'
  | 'PENDING_DEPLOY'
  | 'DEPLOYING'
  | 'SLEEPING'
  | 'RUNNING'
  | 'WORKING'
  | 'IDLE'
  | 'TRAINING'
  | 'PAUSED'
  | 'ISOLATED'
  | 'BLOCKED_FOR_HUMAN'
  | 'ERROR'
  | 'RETIRED_PENDING_PURGE'
  | 'PURGED';

/**
 * Where an agent is in the Overworld, as the control plane computes it (`placement` on agent records; the contract's
 * TOPOLOGY_STATES). A conformance test checks this union covers every state the contract names.
 */
export type PlacementState =
  | 'sleeping'
  | 'idle'
  | 'working'
  | 'hold'
  | 'out_of_budget'
  | 'unhealthy';

export interface AgentPlacement {
  state: PlacementState;
  building: string;
  presence: string;
  station?: { role: string; desk: string };
  indicator?: string;
}

/** The computed budget standing on agent records (never stored). `exhausted`: wakes are refused with 402. */
export interface AgentBudgetStanding {
  standing: 'ok' | 'exhausted' | 'exempt';
  window: 'perRun' | 'perDay' | 'perMonth' | 'blocked' | null;
  spentUsd: number;
  limitUsd: number | null;
}

export type AgentCategory = 'user' | 'builtin';

export interface AgentRecord {
  id: string;
  name: string;
  /** RT9: the teams it works for, and its jobs by team. */
  teams?: string[];
  jobs?: Array<{ teamId: string | null; running: number; waiting: number }>;
  role?: string;
  kind?: 'personal' | 'team';
  accountableLead?: string;
  activeOwnerPrincipalId?: string | null;
  owners?: string[];
  version: string;
  state: AgentState;
  category?: AgentCategory;
  isBuiltin?: boolean;
  /** A test fixture the factory runs on itself (deploy check, compose proof); lists hide it unless asked. */
  fixture?: boolean;
  budgetExempt?: boolean;
  /** X1207: house staff do only their own job (a fixed privilege set) and carry no budget. */
  houseStaff?: boolean;
  houseStaffPrivileges?: string[];
  houseStaffNote?: string;
  model: string;
  /** Models the agent's repo was built for, preferred first (M2). A request, not a grant. */
  requestedModels?: string[];
  approvedModels?: string[];
  /** Egress the agent's repo declares (E7 request, E8 ceiling). Not a grant. */
  egress?: { routes: string[]; hosts: string[] };
  spendLimitUsd?: number;
  spendLimitMonthlyUsd?: number;
  currentSpendUsd?: number;
  currentSpendMonthlyUsd?: number;
  budgetUsd?: { perRun?: number; perDay?: number; perMonth?: number };
  /** Computed by the control plane on every read; absent from an older factory. */
  budget?: AgentBudgetStanding;
  /** Computed Overworld placement; absent from an older factory. */
  placement?: AgentPlacement;
  /** #1332: on a PAUSED or ISOLATED agent, who stopped it (from the ledger); absent from an older factory. */
  /** `recovery`: the factory stopped it because this month's spend could not be rebuilt after a ledger recovery. */
  pausedBy?: 'watchdog' | 'operator' | 'recovery';
  pausedAt?: string;
  warmDownSeconds?: number;
  lastRunId?: string;
  lastStateChange?: string;
  /** Set by the factory when the agent is retired (POST /registry/agents/:id/retire). */
  retiredAt?: string;
  retireCountdownEnd?: string;
  domain?: string;
  manifest?: Record<string, any>;
  sqliteSizeKb?: number;
  lastWalCheckpoint?: string;
  mindPrefix?: string;
  /** SK4: the skills the deployed image contains, as the approved versions it was built from. Absent: none. */
  deployedSkills?: Array<{ id: string; version: string }>;
  /** Set when the agent runs on the pinned shared runtime and has no cartridge release of its own. */
  createdFrom?: 'configuration';
  installedVersion?: string;
  updateAvailable?: boolean;
  offeredVersion?: string;
  offeredCommit?: string;
  releaseNotes?: string;
  publishedAt?: string;
  lastCheckedAt?: string;
  stagedVersion?: string;
}

export interface RunRecord {
  runId: string;
  agentId: string;
  state: 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED' | 'TIMED_OUT' | 'CANCELLED';
  startedAt: string;
  endedAt?: string;
  error?: string;
  spendUsd?: number;
  tokens?: {
    input: number;
    output: number;
  };
}

/** E9: the reviewable copy of a held request, exactly what will be sent on release (never the credential). */
export interface HeldRequestCopy {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
  bodyEncoding: 'utf8' | 'base64';
  /** How to render it, e.g. `linkedin-post`. */
  preview?: string;
}

/**
 * A decision an agent asked a person for (GAP-259). It holds no egress request and does not pause the run.
 * `kind` here is the agent's name for the ask (for example `plan-budget`); the approval's own `kind` is `decision`.
 */
export interface DecisionHold {
  requestKey: string;
  kind: string;
  title: string;
  summary: string;
  link?: string;
  /** Agent-supplied data (a budget estimate, a target). Shown as data; the console does not interpret unknown fields. */
  payload?: Record<string, unknown>;
  requiresCap?: boolean;
  approvers?: string[];
}

/**
 * `GET /api/v1/approvals`: an MCP tool call waiting on its run, a held request in a person's name (E9),
 * or a decision hold (GAP-259). `capUsd` is set once a decision hold was approved with a cap; `cap_usd` is the
 * same amount on a hold read, or null while it is still pending.
 */
export type ChangeRequestCopy =
  | { type: 'role-assignment'; provider: string; identity: string; roles: string[] }
  | { type: 'privacy-unprotect'; source: string }
  | { type: 'privacy-share'; role: string; categories: string[] }
  /** M6: an owner asks an admin to let the agent use a model kept for approved agents. */
  | { type: 'model-access'; model: string; useCase: string; requestedBy: string };

export interface ApprovalItem {
  approvalId: string;
  agentId: string;
  runId: string;
  route: string;
  tool: string;
  argsSha256: string;
  state: 'pending' | 'approved' | 'rejected' | 'consumed' | 'expired';
  requestedAt: string;
  expiresAt?: string;
  kind?: 'held' | 'decision' | 'change';
  /** `decision`: what the agent asked, as `GET /api/v1/approvals` returns it. */
  hold?: DecisionHold;
  capUsd?: number;
  cap_usd?: number | null;
  request?: HeldRequestCopy;
  /** The factory left the message out: only those who may decide it, the agent's owners and the person who asked see it. */
  contentHidden?: boolean;
  change?: ChangeRequestCopy;
  decidedBy?: string;
  decidedAt?: string;
  notes?: string;
}

export interface LedgerEvent {
  id: string;
  timestamp: string;
  type: string;
  agentId?: string;
  runId?: string;
  /** E1.5 (#296): set on a helper run's rows; the run and agent that started it. */
  parentRunId?: string;
  parentAgentId?: string;
  actor: string;
  spendUsd?: number;
  payload: Record<string, any>;
  prevHash?: string;
  hash: string;
}

export interface FactoryMetrics {
  activeRuns: number;
  agentsByState: Record<string, number>;
  totalSpendUsd: number;
  spendLimitUsd: number;
  ledgerEventsCount: number;
  ledgerHealthy: boolean;
  wormVerified: boolean;
}

export interface TriageIncident {
  id: string;
  timestamp: string;
  agentId: string;
  severity: 'CRITICAL' | 'ERROR' | 'WARNING';
  category: 'OOM' | 'SECRET_MISSING' | 'TIMEOUT' | 'LLM_ERROR' | 'CRASH_LOOP' | 'CAPACITY';
  message: string;
  stackTrace?: string;
}

export interface AuthUser {
  email: string;
  /** The principal actor the factory knows this person by, e.g. `user:alice@example.com`. */
  actor?: string;
  name: string;
  roles: Array<'viewer' | 'operator' | 'admin'>;
  provider: string;
}

// Keymaster credentials (DESIGN_AUTHORITY.md §6.11 K5). Mirrors packages/keymaster/src/{catalog,credentials}.ts.
export type CredentialStatus = 'present' | 'missing' | 'needs_consent' | 'missing_scopes' | 'needs_reconsent';

export interface CredentialInstructions {
  id: string;
  title: string;
  kind: 'static' | 'oauth';
  /** Markdown. */
  instructions: string;
  approved: { by: string; at: string } | null;
  reviewState: 'approved' | 'pending_review';
  label?: string;
}

export type CredentialAction =
  | { type: 'submit'; method: 'POST'; path: string }
  | { type: 'consent'; path: string; url: string; available: boolean; reason?: string }
  | { type: 'none'; reason: string };

export interface CredentialItem {
  kind: 'static' | 'oauth';
  name: string;
  source?: string;
  sourceInferred?: boolean;
  description?: string;
  status: CredentialStatus;
  outstanding: boolean;
  managedBy: 'agent' | 'platform';
  shared?: boolean;
  requiredBy?: string;
  scopes?: { declared: string[]; granted: string[]; missing: string[] };
  grant?: { grantedBy: string; obtainedAt: string };
  instructions: CredentialInstructions | null;
  action: CredentialAction;
}

export interface CredentialSummary {
  total: number;
  outstanding: number;
  present: number;
}

export interface AgentCredentials {
  agentId: string;
  summary: CredentialSummary;
  credentials: CredentialItem[];
}

export interface OutstandingCredentials {
  agents: Array<{ agentId: string; name: string } & CredentialSummary>;
  outstanding: number;
}

/** An agent's policy: what the company grants it (E7). Set only by an admin, in the factory. */
/** RT9: a team, as an admin keeps it. */
export interface Team {
  id: string;
  name: string;
  members: string[];
  channels: string[];
  agents: string[];
}
export interface TeamCapacity {
  running: number;
  waiting: number;
  accountLimit?: number;
  warnings: Array<{ kind: string; at: string; provider?: string; message: string }>;
}

/** AS7: what an admin let an add-on set up, and whether it may add teams now. */
export interface AddonSetup {
  addon: string;
  approval: { teamPrefix: string; agents: Array<{ agent: string }>; approvedBy: string; approvedAt: string } | null;
  newTeams: { perDay: number | null; addedLast24Hours: number; paused: boolean; pausedSince: string | null };
  teamsUsed: number;
}

export interface AgentPolicy {
  routes: string[];
  teams?: string[];
  models?: string[];
  hosts?: string[];
  /** RT10: the repositories the agent may copy and push branches to in a workspace of its own. May be empty. */
  workspace?: { repositories: string[]; packageSites?: string[] };
  tools?: Record<string, unknown>;
  budgetUsd?: { perRun?: number; perDay?: number; perMonth?: number };
  tokensPerMinute?: number;
  /** AP3.3: one more model turn with the notice before an answer given without tools is returned. */
  grounding?: 'warn-once';
  currentModel?: string | null;
  primaryModel?: string | null;
  secondaryModel?: string;
  modelsByWork?: ModelsByWork;
  /** E11: the approved actions by service. Sent back as read; changed only with setActionGrants. */
  actionGrants?: Record<string, unknown>;
}

/** E11: one kind of action an agent tried at a connected service that nobody approved. */
export interface UndeclaredAction {
  agentId: string;
  system: string;
  method?: string;
  /** The shape of the path, with ids left out. */
  path?: string;
  count: number;
  lastSeen: string;
  outcome: 'refused' | 'recorded';
  /** The agent lists it, but no policy owner has approved it. */
  needsApproval?: boolean;
}

/** E11: one action an agent lists at a connected service. */
export interface ApprovableAction {
  id: string;
  skillId?: string;
  method: string;
  path: string;
  approved: boolean;
  /** A person approves each request first (E9): the author said so, or an admin did. */
  hold: boolean;
  declaredHold: boolean;
}

export interface AgentActionGrants {
  agentId: string;
  applies: boolean;
  systems: Array<{ system: string; allowed: boolean; credential?: string; approvedBy?: string; approvedAt?: string; actions: ApprovableAction[] }>;
}

/** The approved model chosen for a kind of work; a kind left out runs on the current model (GAP-552). */
export type ModelWorkKind = 'schedule' | 'background' | 'helper';
export type ModelsByWork = Partial<Record<ModelWorkKind, string>>;

/** A model this factory offers (M3, M5). */
export interface OfferedModel {
  name: string;
  provider: string;
  id?: string;
  vendorId?: string;
  price?: { inputPerMTok: number; outputPerMTok: number; cacheReadPerMTok?: number; cacheWritePerMTok?: number };
  credentialMode?: 'api-key' | 'subscription';
  subscription?: boolean;
  scope?: 'factory' | 'personal';
  ownerPrincipalId?: string;
  connection?: string;
  connectionName?: string;
  templateId?: string;
  dailyTokenCap?: number;
  displayLabel?: string;
  /** M6: only for agents an admin approved. */
  restricted?: boolean;
  capabilities?: { known: boolean; capabilities: string[] };
}

/** M6: one agent's approval to use a restricted model. */
export interface ModelAccessGrant {
  agentId: string;
  model: string;
  useCase: string;
  requestedBy: string;
  approvedBy: string;
  approvedAt: string;
  approvalId?: string;
}

/** M6: the warning an owner reads after the factory moved their agent off a model. */
export interface ModelReplacedNotice {
  agentId: string;
  model: string;
  replacedBy?: string;
  reason: 'restricted' | 'access-revoked';
  at: string;
  by: string;
}

/** `GET /api/v1/agents/:id/model-access` (M6). */
export interface AgentModelAccess {
  agentId: string;
  restrictedModels: string[];
  access: ModelAccessGrant[];
  pending: Array<{ approvalId: string; model: string; useCase: string; requestedAt: string; expiresAt?: string }>;
  notices: ModelReplacedNotice[];
}

/** `GET /api/v1/spend/work` (GAP-551): a month's AI spend by what started the work. */
export interface WorkSpendReport {
  period: { month: string; start: string; end: string };
  totalUsd: number;
  calls: number;
  byWork: Record<string, { usd: number; share: number | null; calls: number }>;
  notConversation: { usd: number; share: number | null };
}

/** Effective and configured model selection state for an agent (M2). */
export interface AgentModelsState {
  agentId: string;
  approvedModels: string[];
  models?: OfferedModel[];
  usesDefault: boolean;
  currentModel: string | null;
  primaryModel: string | null;
  secondaryModel?: string;
  modelsByWork?: ModelsByWork;
  defaultModel: string | null;
}

/** Payload to update an agent's model selection (M2). */
export interface SetAgentModelsInput {
  approvedModels?: string[];
  currentModel?: string | null;
  primaryModel?: string | null;
  secondaryModel?: string | null;
  modelsByWork?: Partial<Record<ModelWorkKind, string | null>>;
}

/** What a skill declares it needs (SK2): a request, never a grant. */
export interface SkillRequires {
  routes: string[];
  connections: Array<{ provider: string; scopes: string[] }>;
  credentials: Array<{ name: string; source?: string; description?: string }>;
  models: string[];
}

/** SK1: a public skill can be given to any agent; a private skill belongs to one owner agent. */
export type SkillVisibility = 'public' | 'private';

/**
 * One thing a skill does at a system (SK2, E11). `hold: true` is human-in-the-loop: a person approves the exact request
 * first (E9). `hold: false` is autonomous. The gatekeeper-egress enforces it action by action.
 */
export interface SkillAction {
  id: string;
  route: string;
  method: string;
  path: string;
  hold: boolean;
}

export interface SkillManifest {
  id: string;
  version: string;
  name: string;
  description: string;
  language: string;
  entry: string;
  /** Absent in a record written before skills were public or private: it is public. */
  visibility?: SkillVisibility;
  owner?: string;
  requires: SkillRequires;
  actions?: SkillAction[];
  /** RT8: read-only tools that may run at the same time. */
  parallelTools?: string[];
}

export type SkillStatus = 'pending' | 'approved' | 'rejected';
export type SkillChecksState = 'pending-build' | 'passed' | 'failed';

/** One registered version of a skill (SK1), as the registry records it. */
export interface SkillVersion {
  id: string;
  version: string;
  repo: string;
  path: string;
  commit: string;
  manifest?: SkillManifest;
  status: SkillStatus;
  tests: SkillChecksState;
  checks?: { at: string; run?: string; failures?: string[] };
  checkRun?: { id: string; checker: string; startedAt: string; startedBy: string };
  registeredBy: string;
  registeredAt: string;
  decidedBy?: string;
  decidedAt?: string;
  reason?: string;
  revoked?: boolean;
  /** SK6: the skill was retired; this version stays recorded but can no longer be approved or adopted. */
  retired?: boolean;
  retiredBy?: string;
  retiredAt?: string;
  retiredReason?: string;
  /** Only on a registration response: the branch or tag the commit was resolved from. */
  resolvedFrom?: string;
  /** Only on a forced revocation response: the agents that were paused, and the ones the skill was removed from. */
  paused?: string[];
  removedFrom?: string[];
}

/** An agent's use of a skill (SK7): asked for, or approved and in its configuration. */
export interface SkillAdopter {
  agentId: string;
  version: string;
  state: 'requested' | 'approved';
  requestedBy?: string;
  approvedBy?: string;
  since?: string;
  /** A private skill adopted for its owner when a version was approved. */
  auto?: boolean;
  /** Only from the adopters endpoint: a newer approved version exists. */
  upgradeAvailable?: boolean;
  /** #519: the owner's choice on a pending request. Absent means redeploy when approved. */
  redeploy?: boolean;
}

/** A skill in the catalog: `versions` are summaries in the list, full records for one skill. */
export interface SkillSummary {
  id: string;
  name: string;
  description: string;
  /** Absent from a control plane that predates public and private skills: public. */
  visibility?: SkillVisibility;
  owner?: string;
  /** Every version is retired (SK6). */
  retired?: boolean;
  latestApproved: string | null;
  /** Admin-configured default version for newly created agents (GAP-216, SK3, CF6). */
  defaultVersion?: string;
  requires: SkillRequires;
  versions: SkillVersion[];
  /** Who uses this skill (SK7). */
  adopters?: SkillAdopter[];
}

export interface DefaultSkillEntry {
  id: string;
  version: string;
}

export interface DefaultSkillsResponse {
  skills: DefaultSkillEntry[];
  updatedAt?: string;
  updatedBy?: string;
}

export type SystemStatus = 'proposed' | 'approved' | 'rejected';

export type SystemOAuthUser = {
  kind: 'oauth-user';
  authUrl: string;
  tokenUrl: string;
  clientSecret?: string;
  authParams?: Record<string, string>;
  refresh?: boolean;
  defaultScopes?: string[];
};

export type SystemJwtBearer = {
  kind: 'jwt-bearer';
  tokenUrl: string;
  keySecret?: string;
  defaultScopes?: string[];
};

export type SystemOAuth = SystemOAuthUser | SystemJwtBearer;

export interface SystemDefinition {
  id: string;
  name: string;
  description?: string;
  kind: 'http' | 'mcp';
  upstream: string;
  credential?: {
    secret: string;
    header: string;
    format?: string;
    fallback?: boolean;
    encoding?: 'basic' | 'aws-sigv4' | 'gcp-sa-jwt';
  };
  connection?: string;
  scopes?: string[];
  hold?: {
    methods: string[];
    preview?: string;
  };
  stripSignInLinks?: boolean;
  /** A message route's longest `content` in characters (Discord: 2000); a longer message is refused, never split. */
  maxContentChars?: number;
  oauth?: SystemOAuth;
  version: number;
  status: SystemStatus;
  proposedBy: string;
  proposedAt: string;
  decidedBy?: string;
  decidedAt?: string;
  reason?: string;
  hash: string;
}

export interface SystemTemplateView {
  id: string;
  name: string;
  description?: string;
  upstream: string;
  credentials: { name: string; header: string; format?: string }[];
  baseUrlVariable?: string;
}

/** E4-S4: `value` is the template's one credential. Write-only: sent once, never returned. */
export interface SystemFromTemplateRequest {
  template: string;
  value: string;
}

export interface SystemSummary {
  id: string;
  name: string;
  description?: string;
  kind: 'http' | 'mcp';
  upstream: string;
  status: SystemStatus;
  latestVersion: number;
  approvedVersion: number | null;
  activeDefinition: SystemDefinition | null;
  versions: SystemDefinition[];
}

/** Optional connector package from GET /api/v1/connectors. Listing does not enable it. */
export interface ConnectorPackageView {
  id: string;
  name: string;
  description: string;
  status: string;
  ingress: string | null;
  skill: { id: string; present: boolean } | null;
  systems: string[];
  setup: string[];
}

/** POST /api/v1/connectors/:id/add. Adding never grants agent routes or stores credentials. */
export interface ConnectorAddResult {
  connector: string;
  added: string[];
  skipped: string[];
  skill: { id: string; dir: string | null } | null;
  grantsAgentRoutes: boolean;
}

export const IDENTITY_PROVIDERS = ['discord', 'slack', 'teams', 'webui', 'cli', 'github', 'buzz'] as const;
export type IdentityProvider = (typeof IDENTITY_PROVIDERS)[number];

export type FactoryRole = 'admin' | 'operator' | 'viewer' | 'ingest';

export interface IdentityLink {
  provider: IdentityProvider;
  id: string;
  actor: string;
  name?: string;
  roles?: FactoryRole[];
  /** E12: the roles this person holds on each agent, by agent id. Never `Owner`: that comes from owning the agent. */
  agentRoles?: Record<string, string[]>;
  linkedBy: string;
  linkedAt: string;
}

/** What a role may do with one skill (E12): the actions it allows and denies, `*` meaning every one. */
export interface DeclaredRoleSkillRule {
  allow: string[];
  deny: string[];
}

/** A role an agent's cartridge declares. */
export interface DeclaredRole {
  name: string;
  description?: string;
  skills: Record<string, DeclaredRoleSkillRule>;
}

/** What someone may do with one skill: all of it, only some actions, all but some, or none (refused, or simply not theirs). */
export type SkillAccess =
  | { kind: 'all' }
  | { kind: 'only'; actions: string[] }
  | { kind: 'except'; actions: string[] }
  | { kind: 'none'; why: 'denied' | 'unlisted' };

/** What the factory says someone who holds some roles on an agent may use: the rule the egress applies (E12). */
export interface EffectiveAccess {
  held: string[];
  unknownRoles: string[];
  skills: Array<{ skill: string; access: SkillAccess; routes: string[] }>;
  routes: Record<string, 'allowed' | 'denied'>;
}

/** `GET /api/v1/agents/:id/roles`: what the agent declares, and, when asked about some held roles, what they allow. */
export interface AgentRolesInfo {
  agentId: string;
  roles: DeclaredRole[];
  /** The names a person can be given: the declared roles, never `Owner`. */
  assignable: string[];
  skillRoutes: Record<string, string[]>;
  skillIds: string[];
  effective?: EffectiveAccess;
}

/** A skill in an agent's configuration, with who asked for and approved it (SK3). `auto`: a private skill adopted for its owner. */
export interface AgentAdoptedSkill {
  id: string;
  version: string;
  requestedBy?: string;
  approvedBy?: string;
  approvedAt?: string;
  auto?: true;
}

/** An adoption request waiting for an admin, or a private skill's adoption its owner removed (it is not adopted again by itself). */
export interface AgentSkillRequest {
  agentId: string;
  skillId: string;
  version: string;
  state: 'requested' | 'revoked';
  requestedBy?: string;
  requestedAt?: string;
  reason?: string;
  /** #519: whether approving this request should rebuild the agent. Absent means yes. */
  redeploy?: boolean;
}

/** The latest approved version of a skill this agent could be given. It also lists the skills the agent already runs. */
export interface AvailableSkill {
  id: string;
  name: string;
  description: string;
  visibility: SkillVisibility;
  owner?: string;
  version: string;
  requires: SkillRequires;
}

/** `GET /api/v1/agents/:id/skills` (SK3, SK5, SK7): what an agent runs, has asked for, was refused, and could adopt. */
export interface AgentSkills {
  agentId: string;
  adopted: AgentAdoptedSkill[];
  requests: AgentSkillRequest[];
  revoked: AgentSkillRequest[];
  available: AvailableSkill[];
}

/** Dynamic Model Catalog & FinOps Governance (GAP-162, GAP-245) */
export interface StoredModel {
  name: string;
  provider: string;
  id: string;
  vendorId?: string;
  region?: string;
  price?: {
    inputPerMTok: number;
    outputPerMTok: number;
  };
  credentialMode?: 'api-key' | 'subscription';
  subscription?: boolean;
  scope?: 'factory' | 'personal';
  ownerPrincipalId?: string;
  connection?: string;
  connectionName?: string;
  templateId?: string;
  dailyTokenCap?: number;
  displayLabel?: string;
  /** M6: only for agents an admin approved. */
  restricted?: boolean;
  capabilities?: { known: boolean; capabilities: string[] };
  admittedAt: string;
  admittedBy?: string;
  updatedAt?: string;
  updatedBy?: string;
}

export interface StagedModel {
  vendorId: string;
  rawId: string;
  displayName?: string;
  discoveredAt: string;
  suggestedFriendlyName: string;
  suggestedPrice?: {
    inputPerMTok: number;
    outputPerMTok: number;
  };
}

export interface AiProviderTemplate {
  name: string;
  description: string;
  upstream: string;
  adapter: string;
  adapterKey?: 'openai' | 'anthropic' | 'xai' | 'google';
  heldSecret?: 'OPENAI_API_KEY' | 'ANTHROPIC_API_KEY' | 'XAI_API_KEY' | 'GEMINI_API_KEY';
  discoveryPath: string;
  credentialHeader?: string;
  credentialFormat?: string;
}

export interface ModelsCatalogResponse {
  models: StoredModel[];
  staged: StagedModel[];
  default: string;
  templates: Record<string, AiProviderTemplate>;
}

export interface ConnectedProvider {
  id: string;
  name: string;
  kind: 'api-key' | 'subscription' | 'cloud';
  vendorId?: string;
  connection?: string;
  modelCount: number;
  models: string[];
  suppliesDefault: boolean;
}

export interface ProviderPreview {
  provider: ConnectedProvider;
  models: StoredModel[];
  offered: Array<StagedModel & { capabilities?: { known: boolean; capabilities: string[] } }>;
  affectedAgents: Array<{ agentId: string; models: string[]; replacements?: string[]; helper?: boolean }>;
  suppliesDefault: boolean;
  replacements: StoredModel[];
  default: string | null;
}

export interface ScanModelsResponse {
  ok: boolean;
  vendorId?: string;
  count: number;
  staged: StagedModel[];
}

/** Epic #1002 item 17: a cloud model service the factory can use with its own cloud identity (no API key). */
export interface CloudProviderInfo {
  id: 'bedrock' | 'vertex';
  name: string;
  cloud: 'aws' | 'gcp';
  native: boolean;
  configured: boolean;
  region?: string;
  project?: string;
  reason?: string;
}

export type CloudModelAccess = 'available' | 'needs_access' | 'unavailable' | 'unknown';

export interface CloudModel {
  id: string;
  name: string;
  provider: 'bedrock-converse' | 'vertex-gemini' | 'vertex-anthropic';
  vendor: string;
  region: string;
  access: CloudModelAccess;
  accessNote?: string;
  enableUrl?: string;
  launchStage?: string;
  suggestedFriendlyName: string;
  suggestedPrice?: { inputPerMTok: number; outputPerMTok: number };
}

export interface CloudScanResponse {
  ok: boolean;
  provider: CloudProviderInfo;
  models: CloudModel[];
}

/** GAP-182, GAP-245: name the vendor or subscription connection; the factory takes provider, endpoint and credential from it. */
export interface AdmitModelRequest {
  name: string;
  provider?: string;
  id: string;
  vendorId?: string;
  region?: string;
  endpoint?: string;
  credentialMode?: 'api-key' | 'subscription';
  connection?: string;
  scope?: 'factory' | 'personal';
  price?: {
    inputPerMTok: number;
    outputPerMTok: number;
  };
}

// Subscription connections & BYOM (§6.9 M5, TSK-329)
export type SubscriptionScope = 'factory' | 'personal';
export type SubscriptionStatus = 'active' | 'needs_reconsent';

export interface SubscriptionLimitWindow {
  kind: 'plan-limit' | 'tier-refused';
  code: string;
  openedAt: string;
  resetAt?: string;
  lastProbeAt?: string;
}

export interface SubscriptionCapView {
  connection: string;
  agentId: string;
  utcDay: string;
  resetAt: string;
  dailyTokenCap: number;
  tokensUsed: number;
}

export interface SubscriptionDiscoveredModel {
  id: string;
  displayName?: string;
}

export interface SubscriptionDiscoveryMeta {
  listAvailable: boolean;
  status: 'ok' | 'no_model_list' | 'vendor_refused' | 'failed' | 'needs_reconsent';
  discoveredAt: string;
  reason?: string;
  message?: string;
}

export interface SubscriptionConnectionView {
  id: string;
  provider: string;
  templateId: string;
  vendor?: string;
  scope: SubscriptionScope;
  ownerPrincipalId?: string;
  name: string;
  status: SubscriptionStatus;
  statusAt?: string;
  subscriberEmail: string;
  subscriberName?: string;
  tier?: string;
  subscriberAttested?: boolean;
  connectedBy: string;
  connectedAt: string;
  reconnectedAt?: string;
  dailyTokenCap?: number;
  discoveredModels?: SubscriptionDiscoveredModel[];
  discovery?: SubscriptionDiscoveryMeta;
  secretName?: string;
  limitWindow?: SubscriptionLimitWindow;
  activeCaps?: SubscriptionCapView[];
  catalogModels?: StoredModel[];
}

export interface SubscriptionTemplateView {
  id: 'xai-subscription' | 'openai-subscription';
  vendor: 'xai' | 'openai';
  name: string;
  description: string;
  signIn: {
    flow: 'device-code';
    verificationUrl: string;
  };
  permission: {
    statementUrls: string[];
    checkedDate: string;
    tiers: string[];
  };
  instructions?: CredentialInstructions;
}

export interface NotOfferedSubscriptionVendor {
  vendor: 'anthropic' | 'google';
  name: string;
  reason: string;
  statementUrls: string[];
  checkedDate: string;
}

export interface SubscriptionsListResponse {
  connections: SubscriptionConnectionView[];
  templates: SubscriptionTemplateView[];
  notOffered?: NotOfferedSubscriptionVendor[];
}

export interface SubscriptionSignInStart {
  signInId: string;
  templateId: string;
  scope: SubscriptionScope;
  ownerPrincipalId?: string;
  verificationUrl: string;
  userCode: string;
  expiresAt: string;
  intervalSeconds: number;
  reconnect?: string;
}

export type SubscriptionSignInPollResponse =
  | { status: 'pending'; expiresAt: string; intervalSeconds: number }
  | { status: 'connected'; reconnect: boolean; connection: SubscriptionConnectionView };

export interface SubscriptionTokenBucket {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  calls: number;
}

export interface SubscriptionConnectionWindow extends SubscriptionTokenBucket {
  byModel: Record<string, SubscriptionTokenBucket>;
  byAgent: Record<string, SubscriptionTokenBucket>;
}

export interface SubscriptionAgentWindow extends SubscriptionTokenBucket {
  byModel: Record<string, SubscriptionTokenBucket>;
  byConnection: Record<string, SubscriptionTokenBucket>;
}

export interface SubscriptionConnectionSpendView {
  day: SubscriptionConnectionWindow;
  month: SubscriptionConnectionWindow;
  connectionName?: string;
  scope?: SubscriptionScope;
  ownerPrincipalId?: string;
  vendor?: string;
  status?: SubscriptionStatus;
  dailyTokenCap?: number;
}

export interface SubscriptionSpendReport {
  day: string;
  month: string;
  connections: Record<string, SubscriptionConnectionSpendView>;
  agents: Record<
    string,
    {
      day: SubscriptionAgentWindow;
      month: SubscriptionAgentWindow;
    }
  >;
}

/** #781 / #782: unread console DM totals for the signed-in caller (`GET /api/v1/me/unread`). */
export interface UnreadDmsSummary {
  total: number;
  byAgent: Record<string, number>;
}

/** E5-S2 (#1161): why no reply can arrive for a console turn, as the control plane names it. */
export type ConsoleReplyCause = 'no_agent_running' | 'no_model_route' | 'agent_unreachable';

/** #781 / #782: a reply or unprompted DM in `GET /api/v1/agents/:id/replies`. */
export interface ConsoleReplyItem {
  seq: number;
  turnId?: string;
  runId: string;
  content: string;
  footnote?: string;
  at: string;
  kind?: 'reply' | 'dm';
  unprompted?: boolean;
  unread?: boolean;
  conversationId?: string;
  /** #1330: the agent that actually spoke, when a hand-off routed the turn. */
  agentId?: string;
  frontDoorAgentId?: string;
}

/** #1330: the signed-in person's active conversation hand-off, when the replies API reports one. */
export interface ConsoleHandoff {
  holder: string;
  frontDoor: string;
  handedAt?: string;
  summary?: string;
}

export interface ConsoleRepliesResponse {
  replies: ConsoleReplyItem[];
  conversationId?: string;
  cause?: ConsoleReplyCause;
  handoff?: ConsoleHandoff | null;
}

/** E5-S3 / E5-S8: the last recorded probe of a model. Never holds a prompt, an output or a secret. */
export interface ModelProbeRecord {
  model: string;
  at: string;
  ok: boolean;
  code: number;
}

export interface ModelProbeRead {
  model: string | null;
  probe: ModelProbeRecord | null;
}
