import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { actionGrantsIssue, addonGrantsIssue, agentTeamsIssue, ciJobsIssue, evaluatePolicyEnvBudget, workspaceIssue, type ActionGrants, type AddonGrants, type CiJob, type WorkspaceSetting } from '@beercanlabs/factory-contract';
import { MODEL_WORK_KINDS, type ModelsByWork } from '@beercanlabs/factory-executive';
import { validateBudgetLimits } from '@beercanlabs/factory-budget';
import { StateDir } from '@beercanlabs/factory-ledger';
import { archiveStamp } from '@beercanlabs/factory-registrar';
import { parseHostGrant } from '../egress/dial.js';
export type ToolRule = { allow: string[] | '*'; requireApproval?: string[] };

/** Admin-set egress policy for one agent. Deny by default: no routes, no tools. */
export type AgentPolicy = {
  routes: string[];
  models?: string[];
  hosts?: string[];
  tools?: Record<string, ToolRule>;
  budgetUsd?: { perRun?: number; perDay?: number; perMonth?: number };
  tokensPerMinute?: number;
  /** AP3.3 (owner-set): give the model one more turn with the notice before returning an answer given without tools. */
  grounding?: 'warn-once';
  currentModel?: string | null;
  primaryModel?: string | null;
  secondaryModel?: string;
  /** M2 (GAP-552): the approved model for scheduled, background and helper work. A kind left out runs on `currentModel`. */
  modelsByWork?: ModelsByWork;
  /** E1.3 (#294): the helper (subagent) ids this agent may list and start. Admin-set; none by default. */
  subagents?: string[];
  /** #319: the named agents this agent may wake with its run token. Admin-set, per agent only; none by default. */
  wakeAgents?: string[];
  /** E7-S7 (#1218): the agents this agent may hand a person's conversation to. Admin-set, per agent only; none by default. */
  handoffAgents?: string[];
  /**
   * #962: the factory operation sets this agent may call on behalf of the verified person it is talking to (see
   * DELEGATED_OP_SETS). The person's own privileges still decide each operation. Admin-set, per agent only; none by default.
   */
  delegatedOps?: DelegatedOpSet[];
  /**
   * #962: the risk classification of operations an agent performs for a person. An operation named here is risky: it
   * waits for the person's confirmation card before it runs; every other operation runs at once. Keys are
   * `<set>:<op>` for delegated sets (`agents.build:publish`) or a route operationId (`purge_agent`). The global policy
   * holds the admin-edited list (DEFAULT_RISKY_OPS until an admin sets one); an agent's own policy can only add to it:
   * the two are merged additively (riskyOpsFor), so nothing in an agent's policy can make a globally risky operation ordinary.
   */
  riskyOps?: string[];
  /**
   * GAP-255: non-secret deployment settings an admin gives this agent's runs as environment variables (a fleet's
   * configuration, a URL it calls back). Never a credential: those are the agent's secrets. Per agent only.
   */
  env?: Record<string, string>;
  /** §6.20 AS6: what this agent may do at each add-on service. Admin-set, per agent only; none by default. */
  addons?: AddonGrants;
  /** E11: the actions an admin approved for this agent, by system. Written by the factory with who approved them and when; per agent only. */
  actionGrants?: ActionGrants;
  /** §6.18 RT7: keep one container waiting for this agent. Set by its owner or an admin; off unless true. */
  alwaysWarm?: boolean;
  /** RT9: the teams this agent serves. A job for a team uses only that team's memory. Admin-set, per agent only; none by default. */
  teams?: string[];
  /** RT10: the repositories and package sites of this agent's workspace. Admin-set, per agent only; none by default. */
  workspace?: WorkspaceSetting;
  /** RT10: the CI jobs this agent may start. Admin-set, per agent only; none by default. */
  ciJobs?: CiJob[];
};

/**
 * GAP-255: an allow-list. A name must start with one of these prefixes (agentic-sdlc's deployment settings:
 * SDLC_FLEET_CONFIG, SDLC_APPROVALS_URL, SDLC_APPROVALS_FALLBACK, SDLC_GLOBAL_STATE_URL, ...), so the env can never reach
 * a name the factory, the runtimes, the memory shim or the platform use (FACTORY_*, MEMORY_*, *_BASE_URL, AGENT_ID,
 * GIT_SSH_COMMAND, BASH_ENV, SSL_CERT_FILE, PATH, ...). Add a prefix here, in review, for another fleet.
 */
export const POLICY_ENV_PREFIXES = ['SDLC_'] as const;
export const POLICY_ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const CREDENTIAL_ENV = /(TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE|API_?KEY|CREDENTIAL|COOKIE|SESSION)/;
const CREDENTIAL_ENV_WORD = /(^|_)(KEY|PAT|PASS|AUTH|DSN)(_|$)/;
// Values shaped like a credential: provider tokens (case-sensitive, and only where a token starts, so a repo such as
// `acme/task-scheduler` or `acme/kiosk-frontend` is fine), a JWT, a PEM private key, a URL with a password in it.
const CREDENTIAL_TOKEN =
  /(?<![A-Za-z0-9])(?:github_pat_\w{8,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[abprs]-[A-Za-z0-9-]{8,}|sk-[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{12,}|eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.)|-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/;
const CREDENTIAL_URL = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,30}:\/\/[^/\s@:]{1,256}:[^/\s@]{1,256}@/i;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const MAX_ENV_VARS = 32;

export function validateEnv(v: unknown, opts?: { routes?: readonly string[]; addons?: readonly string[] }): string | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'env must be an object of names to text values';
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > MAX_ENV_VARS) return `env holds at most ${MAX_ENV_VARS} variables`;
  const validEntries: Array<[string, string]> = [];
  for (const [name, value] of entries) {
    if (!POLICY_ENV_NAME.test(name)) return `env name ${JSON.stringify(name.slice(0, 64))} must be UPPER_SNAKE_CASE`;
    if (!POLICY_ENV_PREFIXES.some((p) => name.startsWith(p) && name.length > p.length)) {
      return `env name ${name} is not allowed: names start with ${POLICY_ENV_PREFIXES.join(' or ')}`;
    }
    if (CREDENTIAL_ENV.test(name) || CREDENTIAL_ENV_WORD.test(name)) return `env name ${name} looks like a credential: set it as the agent's secret`;
    if (typeof value !== 'string') return `env.${name} must be text`;
    if (CONTROL.test(value)) return `env.${name} must not hold control characters (newlines, NUL)`;
    if (CREDENTIAL_TOKEN.test(value) || CREDENTIAL_URL.test(value)) return `env.${name} looks like a credential: set it as the agent's secret`;
    validEntries.push([name, value]);
  }
  // A run's environment travels in ECS RunTask's 8 KiB containerOverrides (`ECS_OVERRIDES_MAX = 7168`) alongside
  // factory runtime/run-token/helper/non-rebuilt `<ROUTE>_BASE_URL` entries, so validate against serialized JSON bytes.
  const budget = evaluatePolicyEnvBudget(validEntries, opts);
  if (budget.overBudget) {
    const largest = budget.largest
      .map((e) => `${e.name} (${e.serializedBytes} serialized / ${e.rawBytes} raw bytes)`)
      .join(', ');
    return `env uses ${budget.serializedEntriesBytes} serialized bytes (plus ${budget.headroomBytes} bytes reserved for factory runtime overrides = ${budget.projectedOverridesBytes} bytes), over the ${budget.budgetBytes}-byte ECS RunTask budget (${budget.limitBytes}-byte limit); max ${budget.maxEnvSerializedBytes} serialized bytes; largest: ${largest}`;
  }
  return undefined;
}

const EMPTY: AgentPolicy = { routes: [] };

/** R2: what a policy that cannot be read, and has no previous copy, stands for: nothing reachable and nothing to spend. */
const UNREADABLE: AgentPolicy = { routes: [], models: [], hosts: [], tools: {}, budgetUsd: { perRun: 0, perDay: 0, perMonth: 0 } };

/** The factory-wide default policy (`PUT /api/v1/policies/budget`). Not an agent; never archived. */
export const GLOBAL_POLICY_ID = '__global__';

/** Ids starting `__` are the factory's own (`__global__`), never an agent's, so they are never orphans. */
export function isReservedPolicyId(id: string): boolean {
  return id.startsWith('__');
}

/** Moves a file, falling back to copy-then-unlink across filesystems. Never deletes without a copy. */
function moveFile(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    copyFileSync(from, to);
    unlinkSync(from);
  }
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string' && x.length > 0);
}

/** #962: the operation sets an agent can be delegated: `agents.build` (POST /runs/:id/builder), `skills.build` (/skill-builder), `factory.setup` (/setup-action: the first-run actions, E7-S10). */
export const DELEGATED_OP_SETS = ['agents.build', 'skills.build', 'factory.setup'] as const;
export type DelegatedOpSet = (typeof DELEGATED_OP_SETS)[number];

/**
 * #962: the starting risk classification, used until an admin sets `riskyOps` on the global policy: publishing an agent,
 * deleting/purging/retiring, anything that adds spend or raises a budget, and anything that grants access (skills, routes,
 * secrets, roles, sign-in providers). Reads and ordinary changes are not listed and run without asking.
 */
export const DEFAULT_RISKY_OPS: readonly string[] = [
  'agents.build:publish',
  'skills.build:attach_skill',
  'create_agent',
  'purge_agent',
  'delete_agent',
  'retire_skill',
  'set_agent_policy',
  'set_system_budget_policy',
  'allocate_budget',
  'create_grant',
  'assign_agent_role',
  'set_agent_credential',
  'adopt_skill',
  'add_login_provider',
  // E7-S10 (#1221): the first-run actions that spend, grant access or change who can sign in, by route operationId.
  'set_spend_budgets',
  'allocate_agent_budget',
  'allocate_submission_budget',
  'set_registry_agent_budget',
  'create_principal',
  'set_idp_config',
  'set_idp_group_mappings',
  'admit_factory_manager',
  'admit_agent_builder',
];

/** E7-S10 (#1221): ordinary first-run actions (no spend, access or sign-in change); they run without a card. */
export const ORDINARY_FIRST_RUN_OPS: readonly string[] = ['admit_catalog_model', 'set_default_model', 'probe_model'];
const RISKY_OP_KEY = /^[a-z][a-z0-9_.-]{0,63}(:[a-z][a-z0-9_]{0,63})?$/;

function positive(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

export function validatePolicy(raw: unknown): { ok: true; policy: AgentPolicy } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'policy must be an object' };
  const r = raw as Record<string, unknown>;
  const allowed = new Set(['routes', 'models', 'hosts', 'tools', 'budgetUsd', 'tokensPerMinute', 'grounding', 'currentModel', 'primaryModel', 'secondaryModel', 'modelsByWork', 'subagents', 'wakeAgents', 'handoffAgents', 'delegatedOps', 'actionGrants', 'riskyOps', 'env', 'addons', 'alwaysWarm', 'teams', 'workspace', 'ciJobs']);
  for (const k of Object.keys(r)) if (!allowed.has(k)) return { ok: false, error: `unknown policy field ${k}` };
  if (!isStringArray(r.routes ?? [])) return { ok: false, error: 'routes must be an array of route ids' };
  if (((r.routes as string[] | undefined) ?? []).some((id) => id === 'addons' || id.startsWith('addon:'))) return { ok: false, error: 'an add-on is granted in addons, by action, not in routes' };
  if (r.addons !== undefined) {
    const bad = addonGrantsIssue(r.addons);
    if (bad) return { ok: false, error: bad };
  }
  if (r.actionGrants !== undefined) {
    const bad = actionGrantsIssue(r.actionGrants);
    if (bad) return { ok: false, error: bad };
  }
  if (r.alwaysWarm !== undefined && typeof r.alwaysWarm !== 'boolean') return { ok: false, error: 'alwaysWarm must be true or false' };
  if (r.teams !== undefined) {
    const bad = agentTeamsIssue(r.teams);
    if (bad) return { ok: false, error: bad };
  }
  if (r.ciJobs !== undefined) {
    const bad = ciJobsIssue(r.ciJobs);
    if (bad) return { ok: false, error: bad };
  }
  if (r.workspace !== undefined) {
    const bad = workspaceIssue(r.workspace);
    if (bad) return { ok: false, error: bad };
    const site = ((r.workspace as WorkspaceSetting).packageSites ?? []).find((h) => !parseHostGrant(h));
    if (site !== undefined) return { ok: false, error: `workspace.packageSites: ${JSON.stringify(site.slice(0, 80))} is not a valid host name` };
  }
  if (r.models !== undefined && !isStringArray(r.models)) return { ok: false, error: 'models must be an array of model ids' };
  if (r.hosts !== undefined && !isStringArray(r.hosts)) return { ok: false, error: 'hosts must be an array of hostnames' };
  const badHost = ((r.hosts as string[] | undefined) ?? []).find((h) => !parseHostGrant(h));
  if (badHost !== undefined) {
    return { ok: false, error: `hosts: ${JSON.stringify(badHost.slice(0, 80))} is not a valid grant; use a name such as api.example.com, *.example.com or api.example.com:8443 (not *, an IP address or an add-on's address)` };
  }
  if (r.subagents !== undefined && !isStringArray(r.subagents)) return { ok: false, error: 'subagents must be an array of helper ids' };
  if (r.wakeAgents !== undefined && !isStringArray(r.wakeAgents)) return { ok: false, error: 'wakeAgents must be an array of agent ids' };
  if (r.handoffAgents !== undefined && !isStringArray(r.handoffAgents)) return { ok: false, error: 'handoffAgents must be an array of agent ids' };
  if (r.delegatedOps !== undefined && (!isStringArray(r.delegatedOps) || r.delegatedOps.some((op) => !(DELEGATED_OP_SETS as readonly string[]).includes(op)))) {
    return { ok: false, error: `delegatedOps must be an array of: ${DELEGATED_OP_SETS.join(', ')}` };
  }
  if (r.riskyOps !== undefined && (!isStringArray(r.riskyOps) || r.riskyOps.length > 200 || r.riskyOps.some((k) => !RISKY_OP_KEY.test(k)))) {
    return { ok: false, error: 'riskyOps must be an array of operation keys (<set>:<op> or a route operationId)' };
  }
  if (r.env !== undefined) {
    const bad = validateEnv(r.env, { routes: (r.routes as string[] | undefined) ?? [], addons: Object.keys((r.addons as object | undefined) ?? {}) });
    if (bad) return { ok: false, error: bad };
  }
  if (r.tokensPerMinute !== undefined && !positive(r.tokensPerMinute)) return { ok: false, error: 'tokensPerMinute must be >= 0' };
  if (r.grounding !== undefined && r.grounding !== 'warn-once') return { ok: false, error: 'grounding must be "warn-once" when set' };
  if (r.budgetUsd !== undefined) {
    const budget = validateBudgetLimits(r.budgetUsd);
    if (!budget.ok) return budget;
  }
  if (r.tools !== undefined) {
    if (!r.tools || typeof r.tools !== 'object') return { ok: false, error: 'tools must be an object keyed by route id' };
    for (const [route, rule] of Object.entries(r.tools as Record<string, unknown>)) {
      const t = rule as Record<string, unknown>;
      if (!t || (t.allow !== '*' && !isStringArray(t.allow))) return { ok: false, error: `tools.${route}.allow must be "*" or tool names` };
      if (t.requireApproval !== undefined && !isStringArray(t.requireApproval)) {
        return { ok: false, error: `tools.${route}.requireApproval must be tool names` };
      }
    }
  }

  const dedupedModels = r.models !== undefined ? [...new Set(r.models as string[])] : undefined;

  const effPrimary = r.primaryModel === undefined ? dedupedModels?.[0] : r.primaryModel;

  if (r.secondaryModel !== undefined) {
    if (typeof r.secondaryModel !== 'string' || r.secondaryModel.length === 0) {
      return { ok: false, error: 'secondaryModel must be a non-empty string' };
    }
    if (!dedupedModels || !dedupedModels.includes(r.secondaryModel)) {
      return { ok: false, error: 'secondaryModel must be in models' };
    }
    if (r.secondaryModel === effPrimary) {
      return { ok: false, error: 'secondaryModel cannot equal primaryModel' };
    }
  }

  if (r.currentModel === null || r.primaryModel === null) {
    if (r.currentModel !== null || r.primaryModel !== null) {
      return { ok: false, error: 'currentModel and primaryModel must both be null when either is null' };
    }
    if (r.secondaryModel !== undefined) {
      return { ok: false, error: 'secondaryModel must be undefined when currentModel and primaryModel are null' };
    }
    if (!dedupedModels || dedupedModels.length === 0) {
      return { ok: false, error: 'models must be a non-empty array when models are unset' };
    }
  }

  if (r.currentModel !== undefined && r.currentModel !== null) {
    if (typeof r.currentModel !== 'string' || r.currentModel.length === 0) {
      return { ok: false, error: 'currentModel must be a non-empty string' };
    }
    if (!dedupedModels || dedupedModels.length === 0) {
      return { ok: false, error: 'models must be non-empty when currentModel is set' };
    }
    if (!dedupedModels.includes(r.currentModel)) {
      return { ok: false, error: 'currentModel must be in models' };
    }
  }

  if (r.primaryModel !== undefined && r.primaryModel !== null) {
    if (typeof r.primaryModel !== 'string' || r.primaryModel.length === 0) {
      return { ok: false, error: 'primaryModel must be a non-empty string' };
    }
    if (!dedupedModels || dedupedModels.length === 0) {
      return { ok: false, error: 'models must be non-empty when primaryModel is set' };
    }
    if (!dedupedModels.includes(r.primaryModel)) {
      return { ok: false, error: 'primaryModel must be in models' };
    }
  }

  if (r.modelsByWork !== undefined) {
    if (!r.modelsByWork || typeof r.modelsByWork !== 'object' || Array.isArray(r.modelsByWork)) return { ok: false, error: 'modelsByWork must be an object' };
    for (const [kind, model] of Object.entries(r.modelsByWork)) {
      if (!(MODEL_WORK_KINDS as readonly string[]).includes(kind)) return { ok: false, error: `modelsByWork names ${MODEL_WORK_KINDS.join(', ')} only` };
      if (typeof model !== 'string' || model.length === 0) return { ok: false, error: `modelsByWork.${kind} must be a non-empty string` };
      if (!dedupedModels?.includes(model)) return { ok: false, error: `modelsByWork.${kind} must be in models` };
    }
  }

  const policy: AgentPolicy = {
    ...(r as unknown as AgentPolicy),
    routes: (r.routes as string[] | undefined) ?? [],
    ...(dedupedModels !== undefined ? { models: dedupedModels } : {}),
  };
  if (policy.modelsByWork && Object.keys(policy.modelsByWork).length === 0) delete policy.modelsByWork;
  return { ok: true, policy };
}

/** M2 (GAP-552): the choices for kinds of work that do not name a removed model. What loses its choice runs on `currentModel`. */
export function modelsByWorkWithout(modelsByWork: ModelsByWork | undefined, removed: ReadonlySet<string>): ModelsByWork | undefined {
  const kept = Object.entries(modelsByWork ?? {}).filter(([, m]) => !removed.has(m));
  return kept.length ? Object.fromEntries(kept) : undefined;
}

/**
 * Deterministically removes models from an agent policy, updating currentModel, primaryModel, and secondaryModel
 * according to §6.9 M2 retirement and unapproval transitions.
 */
export function applyModelsRemoval(policy: AgentPolicy, removed: Iterable<string>): AgentPolicy {
  const next: AgentPolicy = structuredClone(policy);
  if (!next.models) return next;
  const remSet = new Set(removed);
  const remaining = next.models.filter((m) => !remSet.has(m));
  if (remaining.length === 0) {
    delete next.models;
    delete next.currentModel;
    delete next.primaryModel;
    delete next.secondaryModel;
    delete next.modelsByWork;
    return next;
  }
  next.models = remaining;
  const byWork = modelsByWorkWithout(next.modelsByWork, remSet);
  if (byWork) next.modelsByWork = byWork;
  else delete next.modelsByWork;

  let current = policy.currentModel;
  let primary = policy.primaryModel;
  let secondary = policy.secondaryModel;

  if (policy.models && primary === undefined && current === undefined && policy.models.length > 0) {
    primary = policy.models[0];
    current = policy.models[0];
  }

  if (secondary !== undefined && remSet.has(secondary)) {
    secondary = undefined;
  }

  const currentInRem = current !== null && current !== undefined && remSet.has(current);
  const primaryInRem = primary !== null && primary !== undefined && remSet.has(primary);

  if (currentInRem && primaryInRem) {
    // Case A (or both current and primary removed)
    if (secondary !== undefined) {
      current = secondary;
      primary = secondary;
      secondary = undefined;
    } else {
      current = null;
      primary = null;
      secondary = undefined;
    }
  } else if (currentInRem && !primaryInRem) {
    // Case B
    current = primary;
  } else if (!currentInRem && primaryInRem) {
    // Case C
    primary = current;
    if (secondary === current) {
      secondary = undefined;
    }
  }

  next.currentModel = current;
  next.primaryModel = primary;
  if (secondary === undefined) {
    delete next.secondaryModel;
  } else {
    next.secondaryModel = secondary;
  }

  return next;
}

export type EffectiveAgentModels = {
  approvedModels: string[];
  usesDefault: boolean;
  currentModel: string | null;
  primaryModel: string | null;
  secondaryModel?: string;
  modelsByWork?: ModelsByWork;
};

/**
 * Resolves effective model slots for an agent policy (M2):
 * - If policy.models is undefined: uses factory defaultModel.
 * - If policy.models is empty: approvedModels is [], currentModel/primaryModel null.
 * - If policy.models is non-empty: primary defaults to models[0], current defaults to primary, secondary optional.
 */
export function effectiveAgentModels(policy?: AgentPolicy, defaultModel?: string): EffectiveAgentModels {
  if (!policy || policy.models === undefined) {
    return {
      approvedModels: defaultModel ? [defaultModel] : [],
      usesDefault: true,
      currentModel: defaultModel ?? null,
      primaryModel: defaultModel ?? null,
      secondaryModel: undefined,
    };
  }
  if (policy.models.length === 0) {
    return {
      approvedModels: [],
      usesDefault: false,
      currentModel: null,
      primaryModel: null,
      secondaryModel: undefined,
    };
  }
  const primary = policy.primaryModel === undefined ? policy.models[0] : policy.primaryModel;
  const current = policy.currentModel === undefined ? primary : policy.currentModel;
  const secondary = policy.secondaryModel;
  return {
    approvedModels: [...policy.models],
    usesDefault: false,
    currentModel: current,
    primaryModel: primary,
    secondaryModel: secondary,
    ...(policy.modelsByWork ? { modelsByWork: { ...policy.modelsByWork } } : {}),
  };
}

/** E1: a stored policy written before host grants were checked. An entry that grants nothing is dropped, so other changes to the policy still save. */
function withValidHosts(id: string, policy: AgentPolicy): AgentPolicy {
  if (!Array.isArray(policy.hosts)) return policy;
  const hosts = policy.hosts.filter((h) => typeof h === 'string' && parseHostGrant(h));
  if (hosts.length === policy.hosts.length) return policy;
  console.warn(`[policy] ${id}: ignored ${policy.hosts.length - hosts.length} host grant(s) that are * or an address; grant the host by name`);
  return { ...policy, hosts };
}

export class PolicyStore {
  private readonly policies = new Map<string, AgentPolicy>();
  private readonly ephemeralIds = new Set<string>();
  private readonly files?: StateDir<AgentPolicy>;

  constructor(
    private readonly dir?: string,
    private readonly fallback: AgentPolicy = EMPTY,
  ) {
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    this.files = new StateDir<AgentPolicy>(dir, {
      parse: (raw) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not a policy');
        return raw as AgentPolicy;
      },
    });
    for (const [id, policy] of this.files.load()) this.policies.set(id, withValidHosts(id, policy));
    // Never the fallback: that is what an agent with no policy gets, and this one had limits of its own.
    for (const id of this.files.damaged()) if (!this.policies.has(id)) this.policies.set(id, structuredClone(UNREADABLE));
  }

  /** R2: true when the policy on disk cannot be read, so what is served is its previous copy or nothing at all. */
  isDamaged(agentId: string): boolean {
    return this.files?.isDamaged(agentId) ?? false;
  }

  get(agentId: string): AgentPolicy {
    return structuredClone(this.policies.get(agentId) ?? this.fallback);
  }

  /** True only for a policy set for this agent (not the fallback). */
  has(agentId: string): boolean {
    return this.policies.has(agentId);
  }

  /** Every id with a policy set (including `__global__`). */
  ids(): string[] {
    return [...this.policies.keys()];
  }

  /**
   * GAP-060: moves these ids' policy files to `<parent of the policy dir>/policies-orphaned/<timestamp>/` (moved, never
   * deleted) and stops serving them. Reserved ids (`__global__`) and ids without a policy are skipped. Returns the ids
   * archived and where; a file that cannot be moved stays where it is and keeps being served.
   */
  archive(ids: Iterable<string>, now = new Date()): { archived: string[]; to?: string } {
    const archived: string[] = [];
    let to: string | undefined;
    for (const id of new Set(ids)) {
      if (isReservedPolicyId(id) || !this.policies.has(id)) continue;
      if (this.dir) {
        const from = join(this.dir, `${id}.json`);
        if (existsSync(from)) {
          to ??= join(dirname(this.dir), 'policies-orphaned', archiveStamp(now));
          try {
            mkdirSync(to, { recursive: true });
            moveFile(from, join(to, `${id}.json`));
            // The previous copy goes with it: left behind, it would bring the policy back.
            if (existsSync(`${from}.prev`)) moveFile(`${from}.prev`, join(to, `${id}.json.prev`));
          } catch (err) {
            console.error(`[control-plane] policy ${id} not archived: ${err instanceof Error ? err.message : String(err)}`);
            continue;
          }
        }
      }
      this.policies.delete(id);
      archived.push(id);
    }
    return { archived, ...(to && archived.length ? { to } : {}) };
  }

  /** E1.4 (#295): a policy held in memory only (a helper run's), never written to the policy directory. */
  setEphemeral(agentId: string, policy: AgentPolicy): void {
    this.policies.set(agentId, policy);
    this.ephemeralIds.add(agentId);
  }

  /** E1.4 (#295): drops an in-memory-only policy; a stored policy is left alone. */
  forgetEphemeral(agentId: string): void {
    if (!this.ephemeralIds.delete(agentId)) return;
    this.policies.delete(agentId);
  }

  /** A helper run's policy stays in memory when it changes (a model retired while it works, for one). */
  set(agentId: string, policy: AgentPolicy): void {
    if (!this.ephemeralIds.has(agentId)) this.files?.write(agentId, policy);
    this.policies.set(agentId, policy);
  }
}
