/**
 * Creating an agent from a configuration (DESIGN_AUTHORITY.md §6.18 CF6, RT1), and serving that configuration to the
 * run on the shared runtime that reads it.
 *
 *   POST /api/v1/agents                         create a new agent from a configuration (admin)
 *   GET  /api/v1/runs/:id/agent-config          the run's own agent's configuration (run token);
 *                                               a helper/subagent run is served its template's configuration
 *
 * A new agent has no repository and no cartridge: its pinned source is the pinned runtime version, its egress is nothing
 * until an admin grants it (E7), its roles may name only skills it has adopted, and it is owned by whoever created it.
 * Existing agents are untouched. The factory refuses to register a new agent id the old way (`registrationRefusal`).
 */
import { approveSkillActions } from './action-grants.js';
import { isHouseStaff } from './house-staff.js';
import { workspaceForRun } from './addon-setup.js';
import { PolicyChanges } from './policy-undo.js';
import http from 'node:http';
import { payloadHash } from '@beercanlabs/factory-ledger';
import { SEMVER, addonRoute, SKILL_ID, effectiveSkillDataClass, parallelToolsOf, type AgentKind } from '@beercanlabs/factory-contract';
import {
  GrantStoreError,
  GrantStoreUnavailableError,
  PrincipalStoreUnavailableError,
  isValidUserPrincipalId,
  normalizeActorToPrincipal,
  type GrantRecord,
} from '@beercanlabs/factory-bouncer';
import type { Role } from '@beercanlabs/factory-auth';
import { DELEGATED_OP_SETS, type DelegatedOpSet } from '@beercanlabs/factory-gatekeeper/policy';
import {
  AGENT_ID,
  SYSTEM_SERVICE_IDS,
  FULL_SHA,
  applySettingsChange,
  beginAdmission,
  canAdopt,
  changedParts,
  effectiveAgentKind,
  effectiveSkillHolds,
  loadRuntimeRollout,
  loadSharedRuntime,
  ownerOf,
  parseAgentKind,
  registryOf,
  saveRuntimeRollout,
  saveSharedRuntime,
  type RuntimeRollout,
  validateSkillHoldOverrides,
  visibilityOf,
  type AgentRecord,
  type ConfigSkill,
  SubagentStore,
  type SubagentRecord,
  type SharedRuntimePin,
  type SkillAdoptionProvenance,
} from '@beercanlabs/factory-registrar';
import {
  actorIsAdmin,
  catalogEntryOf,
  checkPersonalByomModelsForAgent,
  defaultModelOf,
  detachDisallowedPersonalModelsOnAgent,
  json,
  readJson,
  requirePrivilege,
  wireGrantStoreKindLookup,
  type FactoryState,
} from './app.js';
import { clearCartridgeReleaseMetadata } from './updates.js';
import { applyConfig, applyQueued, buildSkillsFor, deployEnded, isDeploying, keepLastGood, restoreLastGood, runDeploy, stoppedDuring, type QueuedResult } from './apply.js';
import { changeReason, configOf, ledgerVersion, ownersOf, parseOwners, recordConfig, removeConfig } from './config-store.js';
import { ownerContactsFor, principalAliasesFor } from './owner-contacts.js';
import { allowedSubagents } from './subagents.js';
import { ownMindPrefix, SKILLS_MANIFEST_ENV, SKILLS_MANIFEST_PATH, type BuildSkill, type Run } from '@beercanlabs/factory-property-manager';
import { runActivationSmoke } from './smoke.js';
import { adoptContextForAgent, agentAuthorityActors, skillRegistry, activeDefaultSkills } from './skills.js';
import { TRIGGERS_NEED_ADMIN, asksForTriggers } from './webhook-triggers.js';

export { loadSharedRuntime, saveSharedRuntime, type RuntimeRollout, type SharedRuntimePin };

/** Why registering `agentId` from a repository is refused, or undefined when it is allowed (CF6). */
export function registrationRefusal(state: FactoryState, agentId: string): { status: number; error: string; message: string } | undefined {
  // An agent created from a configuration has no repository to re-register from, whatever the rule says about new ids.
  if (state.agents.get(agentId)?.createdFrom === 'configuration') {
    return { status: 409, error: 'configuration_agent', message: `${agentId} was created from a configuration and has no repository; change it with PUT /api/v1/agents/${agentId}/settings` };
  }
  // X1207: a house-staff id that is neither registered nor named by the operator (L2) is reserved: naming an agent so gives no budget exemption.
  if (isHouseStaff(agentId) && !state.agents.has(agentId) && !state.repositoryAgentIds?.has(agentId)) {
    return { status: 409, error: 'reserved_house_staff_id', message: `${agentId} is reserved for house staff` };
  }
  if (!state.newAgentsFromConfigurationOnly) return undefined;
  // An id the factory has registered and not purged keeps its repository flow: retired and reinstated agents, and every
  // agent running today. Ids the operator names as admitted from source (L2, FACTORY_REPOSITORY_AGENT_IDS) are exempt. A purged id is new.
  if (state.agents.has(agentId) || state.repositoryAgentIds?.has(agentId) || SYSTEM_SERVICE_IDS.has(agentId)) return undefined;
  return {
    status: 422,
    error: 'new_agents_use_configuration',
    message: `${agentId} is a new agent. New agents are created from a configuration, not registered from a repository: POST /api/v1/agents with { id, name, memory: { archetype }, soul, roles } (docs/CREATING_AGENTS.md). Agents that are already registered keep their repository.`,
  };
}

/** E1.4: an ephemeral helper run id is `<template>.helper.<hex>`. */
const HELPER_RUN_ID = /^([a-z0-9][a-z0-9_-]*)\.helper\.[0-9a-f]+$/;

function subagentMap(state: FactoryState): Map<string, SubagentRecord> {
  state.subagents ??= new SubagentStore(state.registryDir, (m, e) => console.warn(`[control-plane] ${m}`, e ?? '')).load();
  return state.subagents;
}

/** The helper template id for an ephemeral helper/subagent run, or undefined if this is not one. */
export function helperTemplateId(agent: AgentRecord | undefined, agentId: string): string | undefined {
  const named = agent?.ephemeral?.subagent;
  if (typeof named === 'string' && named) return named;
  return HELPER_RUN_ID.exec(agentId)?.[1];
}

/** The agent's own admin-set `wakeAgents` allow-list, as POST /api/v1/runs/:id/wake/:agent reads it (never the global policy). */
/**
 * #766 (AM1): the conversation channels the agent's own policy reaches beyond the console, so the runtime can tell the truth
 * about where a conversation can continue. A fact from the admin-set policy; it grants nothing.
 */
function channelsOf(state: FactoryState, agentId: string): string[] {
  const routes = state.policies.has(agentId) ? state.policies.get(agentId).routes : undefined;
  return (['discord', 'buzz'] as const).filter((c) => Array.isArray(routes) && routes.includes(c));
}

/**
 * #962: the operation sets the agent's own admin-set policy delegates to it (`agents.build`, `skills.build`). A run of an
 * agent holding a set may call that set's run-scoped route for the verified person it is talking to; the person's own
 * privileges still decide each operation. The legacy built-in `agent-builder` / `skill-builder` ids keep their set.
 */
export function delegatedOpsOf(state: FactoryState, agentId: string): DelegatedOpSet[] {
  const list = state.policies.has(agentId) ? state.policies.get(agentId).delegatedOps : undefined;
  const sets = new Set<DelegatedOpSet>((Array.isArray(list) ? list : []).filter((s): s is DelegatedOpSet => (DELEGATED_OP_SETS as readonly string[]).includes(s)));
  if (agentId === 'agent-builder') sets.add('agents.build');
  if (agentId === 'skill-builder') sets.add('skills.build');
  return [...sets].sort();
}

function handoffAgentsOf(state: FactoryState, agentId: string): string[] {
  const list = state.policies.has(agentId) ? state.policies.get(agentId).handoffAgents : undefined;
  return Array.isArray(list) ? list.filter((a): a is string => typeof a === 'string' && a.length > 0) : [];
}

function wakeAgentsOf(state: FactoryState, agentId: string): string[] {
  const list = state.policies.has(agentId) ? state.policies.get(agentId).wakeAgents : undefined;
  return Array.isArray(list) ? list.filter((a): a is string => typeof a === 'string' && a.length > 0) : [];
}

/**
 * The run's own agent's configuration, for the shared runtime. Only an agent created from a configuration has one,
 * except an ephemeral helper/subagent run, which is served its helper template's configuration (prompt as soul,
 * no skills, purpose-built memory). Authorization stays on the route: a run token reads only its own run.
 */
export function agentConfigForRun(state: FactoryState, run: Run, res: http.ServerResponse): void {
  const agent = state.agents.get(run.agentId);
  const templateId = helperTemplateId(agent, run.agentId);
  if (templateId) {
    const helper = subagentMap(state).get(templateId);
    if (!helper) {
      json(res, 404, { error: 'no_agent_configuration' });
      return;
    }
    json(res, 200, {
      soul: helper.prompt,
      memory: { archetype: 'purpose-built' },
      skills: [],
      version: 1,
    });
    return;
  }
  const current = (agent as any)?.pendingConfig ?? state.configs?.current(run.agentId);
  if (!agent || agent.createdFrom !== 'configuration' || !current?.agent) {
    json(res, 404, { error: 'no_agent_configuration' });
    return;
  }
  const owners = ownerContactsFor(state, run.agentId);
  const principalAliases = principalAliasesFor(state, run.agentId, run);
  const wakeAgents = wakeAgentsOf(state, run.agentId);
  const subagents = allowedSubagents(state, run.agentId).map((h) => h.id);
  const handoffAgents = handoffAgentsOf(state, run.agentId);
  const delegatedOps = delegatedOpsOf(state, run.agentId);
  const channels = channelsOf(state, run.agentId);
  const registry = skillRegistry(state);
  const archetype = current.agent.memory?.archetype;
  const skills = (current.skills ?? []).map((s: ConfigSkill) => {
    const rec = registry.get(s.id, s.version);
    const dataClass = effectiveSkillDataClass(rec?.manifest, archetype);
    const dataCategory = rec?.manifest?.dataCategory;
    const connection = rec?.manifest?.requires?.connections?.[0]?.provider;
    // RT8: the methods travel with the list, so the runtime checks again that the skill only reads.
    const parallelTools = parallelToolsOf(rec?.manifest);
    return {
      ...s,
      dataClass,
      ...(dataCategory ? { dataCategory } : {}),
      ...(connection ? { connection } : {}),
      ...(parallelTools.length ? { parallelTools, actionMethods: rec!.manifest.actions.map((a) => a.method) } : {}),
    };
  });
  const workspace = workspaceForRun(state, run);
  json(res, 200, {
    soul: current.agent.soul ?? '',
    memory: current.agent.memory ?? {},
    skills,
    version: current.version ?? 1,
    ...(agent.warmDownSeconds ? { warmDownSeconds: agent.warmDownSeconds } : {}),
    ...(typeof current.agent.timezone === 'string' && current.agent.timezone ? { timezone: current.agent.timezone } : {}),
    // #552: the owner's standing facts ride with the soul, so they never depend on what the agent's memory still holds.
    ...(Array.isArray(current.agent.facts) && current.agent.facts.length ? { facts: current.agent.facts } : {}),
    ...(Array.isArray(current.agent.roles) && current.agent.roles.length ? { roles: current.agent.roles } : {}),
    // #961: narrowing-only runtime settings (background tasks, runtime tools the agent must not offer).
    ...(current.agent.runtime?.backgroundTasks ? { backgroundTasks: current.agent.runtime.backgroundTasks } : {}),
    ...(current.agent.runtime?.excludeTools?.length ? { excludeTools: current.agent.runtime.excludeTools } : {}),
    // The agents this agent may wake on its own policy (never the global one): the runtime offers `wake_agent` only when
    // this is non-empty, and the wake route still refuses any other target.
    ...(wakeAgents.length ? { wakeAgents } : {}),
    // The helpers this agent may start: the runtime offers `cancel_helper` only when this is non-empty.
    ...(subagents.length ? { subagents } : {}),
    // E7-S8: the agents this agent may hand a conversation to on its own policy; the runtime offers `handoff_conversation` only when non-empty.
    ...(handoffAgents.length ? { handoffAgents } : {}),
    ...(delegatedOps.length ? { delegatedOps } : {}),
    // RT10: what the workspace beside the runtime may copy and download. The gatekeeper-egress checks both again.
    ...(agent.deployedWorkspace && workspace ? { workspace } : {}),
    ...(channels.length ? { channels } : {}),
    owners,
    ...(Object.keys(principalAliases).length ? { principalAliases } : {}),
    ...(state.privacySettings ? { privacySettings: state.privacySettings.get(run.agentId) } : { privacySettings: { unprotectedSources: [], privilegedSharing: [] } }),
  });
}

/**
 * Nothing of a failed creation is left behind: neither the agent, its registry file, any grant newly minted during this
 * creation attempt, nor its configuration, so the id can be tried again without clobbering pre-existing admin grants.
 */
export async function discardCreated(
  state: FactoryState,
  id: string,
  actor: string,
  reason: string,
  mintedGrantId?: string,
): Promise<void> {
  state.agents.delete(id);
  try {
    registryOf(state).remove(id);
  } catch {
    // the record may not have been written
  }
  if (mintedGrantId && state.grants && state.grants.healthy) {
    await state.grants.revoke(mintedGrantId, { by: actor }).catch(() => undefined);
  }
  await removeConfig(state, id, { actor, reason }).catch(() => undefined);
}

export type ResolvedAgentOwnership =
  | {
      ok: true;
      effectiveKind: AgentKind;
      recordKind?: AgentKind;
      accountableLead?: string;
      configOwners?: string[];
      grantRole?: 'content-owner' | 'accountable-lead';
      grantSubject?: string;
      onBehalfOf?: string;
      isAdmin: boolean;
    }
  | {
      ok: false;
      status: number;
      body: Record<string, unknown>;
    };

function resolveHumanUserSubject(
  state: FactoryState,
  rawInput: string,
  opts: { isAdmin: boolean; errorCode: string; label: string },
): { ok: true; subject: string } | { ok: false; status: number; body: Record<string, unknown> } {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, status: 400, body: { error: opts.errorCode, message: `${opts.label} must not be empty` } };
  }
  let normalized: string;
  try {
    normalized = normalizeActorToPrincipal(trimmed, state.principals);
  } catch {
    return {
      ok: false,
      status: 400,
      body: { error: opts.errorCode, message: `${opts.label} must be a valid human principal (user:<id>) or email` },
    };
  }
  if (!normalized.startsWith('user:') || !isValidUserPrincipalId(normalized)) {
    return {
      ok: false,
      status: 400,
      body: { error: opts.errorCode, message: `${opts.label} must be a human user principal (not '${normalized}')` },
    };
  }
  if (state.principals) {
    const rest = normalized.slice('user:'.length);
    const isEmail = rest.includes('@');
    const found = state.principals.get(normalized) ?? (isEmail ? state.principals.findByEmail(rest) : undefined);
    if (found) {
      return { ok: true, subject: found.id };
    }
    if (!opts.isAdmin) {
      return {
        ok: false,
        status: 403,
        body: {
          error: 'unknown_subject',
          message: `non-admin callers may only reference already-known principals ('${normalized}' not found)`,
          required: 'admin',
          requiredRole: 'admin',
        },
      };
    }
    if (!isEmail) {
      return {
        ok: false,
        status: 404,
        body: {
          error: 'unknown_subject',
          message: `principal '${normalized}' not found in principal store`,
        },
      };
    }
  }
  return { ok: true, subject: normalized };
}

/**
 * Validates `kind` (`'personal' | 'team'`), `accountableLead`, `owners`, and `actAs` / `onBehalfOf` on agent submission
 * BEFORE any state or ledger write (`D7`, `D10`, `D11`, `D12`, `D13`, `D30`, `S2b`).
 */
export function resolveAgentOwnershipOnSubmit(
  state: FactoryState,
  principal: { actor: string; roles?: readonly Role[]; onBehalfOf?: string },
  input: {
    kind?: unknown;
    accountableLead?: unknown;
    owners?: unknown;
    actAs?: unknown;
    onBehalfOf?: unknown;
    defaultKindWhenOmitted: 'personal' | 'omit';
  },
): ResolvedAgentOwnership {
  if (state.grants && !state.grants.healthy) {
    return { ok: false, status: 503, body: { error: 'grant_store_unavailable', message: 'grant store is unhealthy' } };
  }
  if (state.principals && !state.principals.healthy) {
    return { ok: false, status: 503, body: { error: 'principal_store_unavailable', message: 'principal store is unhealthy' } };
  }

  let explicitKind: AgentKind | undefined;
  if (input.kind !== undefined && input.kind !== null) {
    explicitKind = parseAgentKind(input.kind);
    if (!explicitKind) {
      return { ok: false, status: 400, body: { error: 'invalid_kind', message: 'kind must be "personal" or "team"' } };
    }
  }
  const effectiveKind: AgentKind = explicitKind ?? 'personal';
  const isAdmin = actorIsAdmin(state, principal.actor, principal.roles);

  const rawActAs = input.actAs !== undefined ? input.actAs : input.onBehalfOf;
  let onBehalfOf: string | undefined = principal.onBehalfOf;
  if (rawActAs !== undefined && rawActAs !== null) {
    if (!isAdmin) {
      return {
        ok: false,
        status: 403,
        body: {
          error: 'forbidden',
          message: 'only an admin may act on behalf of another principal',
          required: 'admin',
          requiredRole: 'admin',
        },
      };
    }
    if (typeof rawActAs !== 'string') {
      return { ok: false, status: 400, body: { error: 'invalid_act_as', message: 'actAs / onBehalfOf must be a string' } };
    }
    const resolvedActAs = resolveHumanUserSubject(state, rawActAs, {
      isAdmin: true,
      errorCode: 'invalid_act_as',
      label: 'actAs / onBehalfOf',
    });
    if (!resolvedActAs.ok) return resolvedActAs;
    if (principal.onBehalfOf && resolvedActAs.subject !== principal.onBehalfOf) {
      return {
        ok: false,
        status: 409,
        body: {
          error: 'act_as_mismatch',
          message: 'body actAs / onBehalfOf conflicts with X-Factory-Act-As header',
        },
      };
    }
    onBehalfOf = resolvedActAs.subject;
  }

  if (effectiveKind === 'team') {
    if (input.owners !== undefined && input.owners !== null) {
      if (!Array.isArray(input.owners)) {
        return { ok: false, status: 400, body: { error: 'invalid_owners', message: 'owners must be an array' } };
      }
      if (input.owners.length > 0) {
        return {
          ok: false,
          status: 409,
          body: { error: 'agent_kind_conflict', message: 'team agents cannot have owners / content-owner; specify accountableLead instead' },
        };
      }
    }
    if (
      input.accountableLead === undefined ||
      input.accountableLead === null ||
      (typeof input.accountableLead === 'string' && !input.accountableLead.trim())
    ) {
      return {
        ok: false,
        status: 422,
        body: { error: 'accountable_lead_required', message: 'team agents require accountableLead at submission (D30, S2b)' },
      };
    }
    if (typeof input.accountableLead !== 'string') {
      return {
        ok: false,
        status: 400,
        body: { error: 'invalid_accountable_lead', message: 'accountableLead must be a human principal (user:<id>) or email' },
      };
    }
    const resolvedLead = resolveHumanUserSubject(state, input.accountableLead, {
      isAdmin,
      errorCode: 'invalid_accountable_lead',
      label: 'accountableLead',
    });
    if (!resolvedLead.ok) return resolvedLead;
    return {
      ok: true,
      effectiveKind: 'team',
      recordKind: 'team',
      accountableLead: resolvedLead.subject,
      configOwners: undefined,
      grantRole: 'accountable-lead',
      grantSubject: resolvedLead.subject,
      onBehalfOf,
      isAdmin,
    };
  }

  // Personal agent (`effectiveKind === 'personal'`)
  if (input.accountableLead !== undefined && input.accountableLead !== null) {
    return {
      ok: false,
      status: 409,
      body: { error: 'agent_kind_conflict', message: 'personal agents cannot have an accountableLead' },
    };
  }

  let explicitOwners: string[] | undefined;
  if (input.owners !== undefined && input.owners !== null) {
    const checked = parseOwners(input.owners);
    if (!checked.ok) {
      return { ok: false, status: 400, body: { error: 'invalid_owners', message: checked.error } };
    }
    if (checked.owners.length > 1) {
      return {
        ok: false,
        status: 409,
        body: { error: 'single_owner_only', message: 'personal agents have exactly one content-owner (D11, S2b)' },
      };
    }
    if (checked.owners.length === 0) {
      return {
        ok: false,
        status: 409,
        body: { error: 'owner_required', message: 'personal agents require a single content-owner' },
      };
    }
    explicitOwners = checked.owners;
  }

  // Legacy bare repository registration (`kind`, `actAs`, `owners` all omitted): keep `recordKind` & `configOwners` undefined
  // so legacy config hash vectors and `PUT .../owners` behavior stay intact until S18 migration, while seeding `GrantStore` if human caller.
  if (input.defaultKindWhenOmitted === 'omit' && explicitKind === undefined && onBehalfOf === undefined && explicitOwners === undefined) {
    let grantSubject: string | undefined;
    if (state.grants) {
      const actorLower = principal.actor.trim().toLowerCase();
      if (actorLower.startsWith('user:') || actorLower.startsWith('cloudflare:') || actorLower.startsWith('oidc:')) {
        const humanCheck = resolveHumanUserSubject(state, principal.actor, {
          isAdmin,
          errorCode: 'invalid_owner',
          label: 'submitter',
        });
        if (!humanCheck.ok) return humanCheck;
        grantSubject = humanCheck.subject;
      }
    }
    return {
      ok: true,
      effectiveKind: 'personal',
      recordKind: undefined,
      configOwners: undefined,
      ...(grantSubject ? { grantRole: 'content-owner', grantSubject } : {}),
      isAdmin,
    };
  }

  const recordKind: AgentKind | undefined =
    explicitKind ?? (state.grants !== undefined || onBehalfOf !== undefined || explicitOwners !== undefined ? 'personal' : undefined);
  if (onBehalfOf !== undefined) {
    if (explicitOwners) {
      const resolvedExplicit = resolveHumanUserSubject(state, explicitOwners[0], {
        isAdmin: true,
        errorCode: 'invalid_owners',
        label: 'owner',
      });
      if (!resolvedExplicit.ok) return resolvedExplicit;
      if (resolvedExplicit.subject !== onBehalfOf) {
        return {
          ok: false,
          status: 409,
          body: { error: 'owner_mismatch', message: 'owners[0] conflicts with actAs / onBehalfOf target' },
        };
      }
    }
    return {
      ok: true,
      effectiveKind: 'personal',
      recordKind,
      configOwners: [onBehalfOf],
      grantRole: 'content-owner',
      grantSubject: onBehalfOf,
      onBehalfOf,
      isAdmin,
    };
  }

  if (explicitOwners) {
    if (!isAdmin) {
      let callerNorm = principal.actor.toLowerCase();
      let targetNorm = explicitOwners[0].toLowerCase();
      try {
        callerNorm = normalizeActorToPrincipal(principal.actor, state.principals);
        targetNorm = normalizeActorToPrincipal(explicitOwners[0], state.principals);
      } catch {
        // compare raw lowercased actors below
      }
      if (callerNorm !== targetNorm) {
        return {
          ok: false,
          status: 403,
          body: {
            error: 'forbidden',
            message: 'only an admin may assign personal agent ownership to another principal at creation',
            required: 'admin',
            requiredRole: 'admin',
          },
        };
      }
    }
    if (state.grants || state.principals) {
      const resolvedOwner = resolveHumanUserSubject(state, explicitOwners[0], {
        isAdmin,
        errorCode: 'invalid_owners',
        label: 'owner',
      });
      if (!resolvedOwner.ok) return resolvedOwner;
      return {
        ok: true,
        effectiveKind: 'personal',
        recordKind,
        configOwners: [resolvedOwner.subject],
        grantRole: 'content-owner',
        grantSubject: resolvedOwner.subject,
        isAdmin,
      };
    }
    return {
      ok: true,
      effectiveKind: 'personal',
      recordKind,
      configOwners: explicitOwners,
      isAdmin,
    };
  }

  if (state.grants) {
    const actorLower = principal.actor.trim().toLowerCase();
    if (!actorLower.startsWith('user:') && !actorLower.startsWith('cloudflare:') && !actorLower.startsWith('oidc:')) {
      return {
        ok: false,
        status: 422,
        body: {
          error: 'content_owner_required',
          message:
            'machine or service callers creating a personal agent must specify actAs / onBehalfOf for a human user, or create a kind: "team" agent with accountableLead',
        },
      };
    }
    const resolvedCaller = resolveHumanUserSubject(state, principal.actor, {
      isAdmin,
      errorCode: 'invalid_owner',
      label: 'submitter',
    });
    if (!resolvedCaller.ok) return resolvedCaller;
    return {
      ok: true,
      effectiveKind: 'personal',
      recordKind,
      configOwners: [resolvedCaller.subject],
      grantRole: 'content-owner',
      grantSubject: resolvedCaller.subject,
      isAdmin,
    };
  }

  const fallbackOwner = state.principals
    ? (() => {
        try {
          return normalizeActorToPrincipal(principal.actor, state.principals);
        } catch {
          return principal.actor.toLowerCase();
        }
      })()
    : principal.actor.toLowerCase();
  return {
    ok: true,
    effectiveKind: 'personal',
    recordKind,
    configOwners: [fallbackOwner],
    isAdmin,
  };
}

/**
 * Seeds or updates the initial `content-owner` or `accountable-lead` grant in `state.grants` when configured.
 */
export async function applyAgentOwnershipGrant(
  state: FactoryState,
  agentId: string,
  principal: { actor: string },
  ownership: Extract<ResolvedAgentOwnership, { ok: true }>,
  opts?: { replaceExisting?: boolean },
): Promise<
  | { ok: true; grant?: GrantRecord; mintedGrantId?: string }
  | { ok: false; status: number; body: Record<string, unknown> }
> {
  if (!state.grants || !ownership.grantRole || !ownership.grantSubject) {
    return { ok: true };
  }
  wireGrantStoreKindLookup(state);
  let byActor = principal.actor;
  try {
    byActor = normalizeActorToPrincipal(principal.actor, state.principals);
  } catch {
    byActor = principal.actor;
  }
  try {
    const existingIds = new Set(
      state.grants
        .list({ scopeKind: 'agent', scopeId: agentId.toLowerCase(), includeExpired: true })
        .map((g) => g.id),
    );
    const grant = await state.grants.grant({
      subject: ownership.grantSubject,
      scope: { kind: 'agent', id: agentId },
      role: ownership.grantRole,
      agentKind: ownership.effectiveKind,
      by: byActor,
      ...(ownership.onBehalfOf ? { onBehalfOf: ownership.onBehalfOf } : {}),
      granterIsAdmin: ownership.isAdmin,
      initialSubmission: true,
      replaceExisting: opts?.replaceExisting ?? (ownership.isAdmin && ownership.grantRole === 'accountable-lead'),
      principals: state.principals,
    });
    const mintedGrantId = existingIds.has(grant.id) ? undefined : grant.id;
    return { ok: true, grant, ...(mintedGrantId ? { mintedGrantId } : {}) };
  } catch (err) {
    if (err instanceof GrantStoreError) {
      return { ok: false, status: err.status, body: { error: err.code, message: err.message } };
    }
    if (err instanceof GrantStoreUnavailableError || err instanceof PrincipalStoreUnavailableError) {
      return { ok: false, status: 503, body: { error: 'grant_store_unavailable', message: err.message } };
    }
    throw err;
  }
}

export type NewConfiguredAgent = {
  id: unknown;
  name?: unknown;
  role?: unknown;
  kind?: unknown;
  accountableLead?: unknown;
  owners?: unknown;
  actAs?: unknown;
  onBehalfOf?: unknown;
  model?: unknown;
  soul?: unknown;
  roles?: unknown;
  memory?: unknown;
  /** #961: narrowing-only runtime settings (background tasks, excluded runtime tools). */
  runtime?: unknown;
  /** GAP-555: a webhook trigger, `[{ type: 'webhook', secretRef }]`. */
  triggers?: unknown;
  skills?: unknown;
  includeDefaultSkills?: unknown;
  excludeDefaultSkills?: unknown;
  /** Skill ids a role may name although the agent has not adopted them yet: an import's skills are adopted afterwards, by an admin (CF3, CF5). */
  rolesMayNameSkills?: ReadonlySet<string>;
  reason?: string;
};
export type Created = { status: number; body: Record<string, unknown>; record?: AgentRecord; mintedGrantId?: string };

/** M2: an agent that names no model, on a factory with no default. */
export const NO_DEFAULT_MODEL = {
  error: 'no_default_model',
  message: 'This factory has no default model. An admin sets one on the AI models page, or name a model for this agent.',
};

/** Creates an agent from a configuration (CF6): the one place that does it, for `POST /agents` and for an import (CF3). */
export async function createFromConfiguration(
  state: FactoryState,
  principal: { actor: string; roles?: readonly Role[]; onBehalfOf?: string },
  spec: NewConfiguredAgent,
  /** `mayAddTriggers`: the caller checked that the person may let something outside the factory start an agent (`policy.set`). */
  opts: { admitHouseStaff?: boolean; mayAddTriggers?: boolean } = {},
): Promise<Created> {
  const pin = state.sharedRuntime;
  if (!state.configs || !pin || !FULL_SHA.test(pin.commit) || !pin.image) return { status: 503, body: { error: 'shared_runtime_not_configured', message: 'this factory has no pinned shared runtime (FACTORY_RUNTIME_IMAGE, FACTORY_RUNTIME_COMMIT)' } };

  const id = typeof spec.id === 'string' ? spec.id : '';
  if (!AGENT_ID.test(id) || id.startsWith('__')) return { status: 400, body: { error: 'invalid_id', message: 'id must be 1 to 128 letters, digits, dot, dash or underscore, starting with a letter or digit' } };
  // X1207: a house-staff id is reserved; only the operator-run admit action may create it, so no one else gets the budget exemption by naming an agent so.
  if (isHouseStaff(id) && !opts.admitHouseStaff) return { status: 409, body: { error: 'reserved_house_staff_id', message: `${id} is reserved for house staff` } };
  // The id is taken before anything is awaited, so two creations of one id cannot both succeed.
  if (state.agents.has(id) || SYSTEM_SERVICE_IDS.has(id) || state.repositoryAgentIds?.has(id)) return { status: 409, body: { error: 'agent_exists', message: `${id} already exists (or is reserved)` } };
  if (state.configs.current(id)) return { status: 409, body: { error: 'configuration_exists', message: `a configuration for ${id} is still stored` } };

  const ownership = resolveAgentOwnershipOnSubmit(state, principal, {
    kind: spec.kind,
    accountableLead: spec.accountableLead,
    owners: spec.owners,
    actAs: spec.actAs,
    onBehalfOf: spec.onBehalfOf,
    defaultKindWhenOmitted: 'personal',
  });
  if (!ownership.ok) {
    return { status: ownership.status, body: ownership.body };
  }

  const name = typeof spec.name === 'string' && spec.name.trim() ? spec.name.trim().slice(0, 120) : id;
  const role = typeof spec.role === 'string' && spec.role.trim() ? spec.role.trim().slice(0, 120) : 'Agent';

  const given: Record<string, unknown> = { soul: spec.soul, roles: spec.roles, memory: spec.memory, runtime: spec.runtime, triggers: spec.triggers };
  const settings = applySettingsChange(undefined, Object.fromEntries(Object.entries(given).filter(([, v]) => v !== undefined)));
  if (!settings.ok) return { status: 400, body: { error: 'invalid_settings', message: settings.error } };
  if (settings.settings.triggers && !opts.mayAddTriggers) return { status: 403, body: { ...TRIGGERS_NEED_ADMIN } };
  if (!settings.settings.memory?.archetype) return { status: 422, body: { error: 'archetype_required', message: 'memory.archetype is required: purpose-built, personal-assistant or team-member (AM1)' } };

  const authorityActors =
    ownership.effectiveKind === 'team'
      ? (ownership.accountableLead ? [ownership.accountableLead] : [])
      : (ownership.configOwners ?? [principal.actor]);

  const initialSkills: ConfigSkill[] = [];
  const seenSkillIds = new Set<string>();
  const registry = skillRegistry(state);

  if (spec.skills !== undefined) {
    if (!Array.isArray(spec.skills)) {
      return { status: 400, body: { error: 'invalid_skills', message: 'skills must be an array' } };
    }
    for (const item of spec.skills) {
      if (!item || typeof item !== 'object') {
        return { status: 400, body: { error: 'invalid_skills', message: 'skill entry must be an object' } };
      }
      const s = item as { id?: unknown; version?: unknown; holds?: unknown; holdOverrides?: unknown };
      if (typeof s.id !== 'string' || !SKILL_ID.test(s.id) || typeof s.version !== 'string' || !SEMVER.test(s.version)) {
        return { status: 400, body: { error: 'invalid_skills', message: 'each skill needs a valid id and semantic version' } };
      }
      if (seenSkillIds.has(s.id)) {
        return { status: 400, body: { error: 'duplicate_skill', message: `duplicate skill id ${s.id}` } };
      }
      const check = canAdopt(registry, id, s.id, s.version, adoptContextForAgent(state, id, authorityActors));
      if (!check.ok) {
        const status = check.error === 'not_found' ? 404 : check.error === 'skill_private' ? 403 : 409;
        return {
          status,
          body: {
            error: check.error,
            message: check.message,
            ...(check.error === 'skill_private'
              ? { requiredRole: ownership.effectiveKind === 'team' ? 'accountable-lead' : 'content-owner' }
              : {}),
          },
        };
      }
      const rawHolds = s.holds !== undefined ? s.holds : s.holdOverrides;
      let holds: Record<string, boolean>;
      if (rawHolds !== undefined) {
        const validated = validateSkillHoldOverrides(check.record.manifest, rawHolds);
        if (!validated.ok) {
          return {
            status: validated.status,
            body: {
              error: validated.error,
              agentId: id,
              skillId: s.id,
              version: s.version,
              ...(validated.action ? { action: validated.action } : {}),
              message: validated.message,
            },
          };
        }
        holds = validated.holds;
      } else {
        holds = effectiveSkillHolds(check.record.manifest);
      }
      seenSkillIds.add(s.id);
      initialSkills.push({
        id: s.id,
        version: s.version,
        ...(Object.keys(holds).length ? { holds } : {}),
      });
    }
  }

  const excludeSet = new Set<string>(
    Array.isArray(spec.excludeDefaultSkills)
      ? spec.excludeDefaultSkills.filter((x): x is string => typeof x === 'string')
      : [],
  );
  if (spec.includeDefaultSkills !== false) {
    for (const def of activeDefaultSkills(state)) {
      if (!seenSkillIds.has(def.id) && !excludeSet.has(def.id)) {
        const defRec = registry.get(def.id, def.version);
        const holds = effectiveSkillHolds(defRec?.manifest);
        seenSkillIds.add(def.id);
        initialSkills.push({
          id: def.id,
          version: def.version,
          ...(Object.keys(holds).length ? { holds } : {}),
        });
      }
    }
  }

  // CF2: Roles may name adopted skills or rolesMayNameSkills
  const allowedRoleSkills = new Set<string>([
    ...(spec.rolesMayNameSkills ?? []),
    ...initialSkills.map((s) => s.id),
  ]);
  for (const r of settings.settings.roles ?? []) {
    for (const skill of Object.keys(r.skills)) {
      if (skill !== '*' && !allowedRoleSkills.has(skill)) {
        return {
          status: 422,
          body: {
            error: 'unknown_skill',
            role: r.name,
            skill,
            message: `role "${r.name}" names skill "${skill}", which a new agent has not adopted`,
          },
        };
      }
    }
  }
  // M2: the default is what an admin set, never a name in code.
  const model = typeof spec.model === 'string' && spec.model ? spec.model : defaultModelOf(state);
  if (!model) return { status: 409, body: NO_DEFAULT_MODEL };
  const modelEntry = catalogEntryOf(state, model);
  // M6(2): a new agent holds no model access approval, so it never starts on a restricted model.
  if (modelEntry?.restricted) {
    return { status: 403, body: { error: 'model_restricted', model, message: `${model} is only for agents an admin has approved. Create the agent on another model, then ask for access.` } };
  }
  if (modelEntry?.credentialMode === 'subscription' && modelEntry.scope === 'personal') {
    if (ownership.effectiveKind === 'team') {
      return {
        status: 403,
        body: {
          error: 'personal_model_team_forbidden',
          model,
          message: `personal subscription model '${model}' cannot be used on team agent '${id}' (D24)`,
        },
      };
    }
    const targetOwner = ownership.grantSubject ?? ownership.configOwners?.[0];
    if (!targetOwner || targetOwner !== modelEntry.ownerPrincipalId) {
      return {
        status: 403,
        body: {
          error: 'personal_model_owner_mismatch',
          model,
          message: `personal subscription model '${model}' belongs to '${modelEntry.ownerPrincipalId}' and may only be used on a personal agent actively owned by '${modelEntry.ownerPrincipalId}'`,
        },
      };
    }
  }

  const record: AgentRecord = {
    id,
    name,
    role,
    ...(ownership.recordKind ? { kind: ownership.recordKind } : {}),
    ...(ownership.effectiveKind === 'team' && ownership.accountableLead ? { accountableLead: ownership.accountableLead } : {}),
    // E7: no budget and no policy until an admin sets them; the global default is not copied to an agent that asked for nothing.
    state: isHouseStaff(id) ? 'PENDING_DEPLOY' : 'PENDING_BUDGET', // X1207: house staff are never held for budget
    provider: 'cloud',
    artifact: pin.image,
    requires: [],
    ungated: [],
    gated: [],
    triggers: [],
    memoryPrefix: id,
    dir: '/tmp/' + id,
    model,
    requestedModels: [model],
    approvedModels: [model],
    repo: pin.repo,
    commit: pin.commit,
    createdFrom: 'configuration',
  };
  state.agents.set(id, record);
  let mintedGrantId: string | undefined;
  try {
    const grantApplied = await applyAgentOwnershipGrant(state, id, principal, ownership);
    if (!grantApplied.ok) {
      await discardCreated(state, id, principal.actor, 'ownership grant rejected');
      return { status: grantApplied.status, body: grantApplied.body };
    }
    mintedGrantId = grantApplied.mintedGrantId;
    const canonicalGrantSubject = grantApplied.grant?.subject;
    if (ownership.effectiveKind === 'team' && canonicalGrantSubject) {
      record.accountableLead = canonicalGrantSubject;
    }
    const storedOwners =
      ownership.effectiveKind === 'team'
        ? undefined
        : canonicalGrantSubject
          ? [canonicalGrantSubject]
          : ownership.configOwners;

    const parts = changedParts(undefined, settings.settings);
    const nowIso = new Date().toISOString();
    const explicitSet = new Set(
      Array.isArray(spec.skills)
        ? spec.skills.map((s: any) => s?.id).filter(Boolean)
        : [],
    );
    const adoptions: SkillAdoptionProvenance[] = initialSkills.map((s) => ({
      id: s.id,
      version: s.version,
      requestedBy: principal.actor,
      requestedAt: nowIso,
      approvedBy: explicitSet.has(s.id) ? principal.actor : 'factory:defaults',
      approvedAt: nowIso,
    }));

    const { owners: _prevOwners, ...baseConfig } = configOf(state, id);
    const { record: stored } = await state.configs.put(
      {
        ...baseConfig,
        skills: initialSkills,
        ...(storedOwners && storedOwners.length ? { owners: storedOwners } : {}),
        agent: settings.settings,
      },
      {
        updatedBy: principal.actor,
        reason: spec.reason ?? 'created from a configuration',
        skillAdoptions: adoptions.length ? adoptions : undefined,
      },
    );
    registryOf(state).save(record);
    ledgerVersion(state, stored, principal.actor);
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: id,
      type: 'action',
      action: 'AGENT_CREATED_FROM_CONFIGURATION',
      actor: principal.actor,
      ...(ownership.onBehalfOf ? { onBehalfOf: ownership.onBehalfOf } : {}),
      commit: pin.commit,
      requestId: `config:${id}:v${stored.version}`,
      payloadSha256: payloadHash({ parts, kind: record.kind, ...(record.accountableLead ? { accountableLead: record.accountableLead } : {}), hash: stored.hash }),
    });
    return {
      status: 201,
      body: {
        ...record,
        owners: stored.owners ?? [],
        configurationVersion: stored.version,
        skills: stored.skills ?? [],
      },
      record,
      ...(mintedGrantId ? { mintedGrantId } : {}),
    };
  } catch (err) {
    await discardCreated(state, id, principal.actor, 'creation failed', mintedGrantId);
    console.error(`[control-plane] agent ${id} not created: ${err instanceof Error ? err.message : String(err)}`);
    return { status: 500, body: { error: 'agent_not_created' } };
  }
}

export async function handleAgentCreation(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  if (path !== '/api/v1/agents' || req.method !== 'POST') return false;
  const principal = await requirePrivilege(req, res, state, 'agents.create');
  if (!principal) return true;
  const body = (await readJson(req)) as Record<string, unknown>;
  const addsTriggers = asksForTriggers(body.triggers);
  if (addsTriggers && !(await requirePrivilege(req, res, state, 'policy.set'))) return true;
  const out = await createFromConfiguration(state, principal, {
    id: body.id,
    name: body.name,
    role: body.role,
    kind: body.kind,
    accountableLead: body.accountableLead,
    owners: body.owners,
    actAs: body.actAs,
    onBehalfOf: body.onBehalfOf,
    model: body.model,
    soul: body.soul,
    roles: body.roles,
    memory: body.memory,
    runtime: body.runtime,
    skills: body.skills,
    includeDefaultSkills: body.includeDefaultSkills,
    excludeDefaultSkills: body.excludeDefaultSkills,
    triggers: body.triggers,
  }, { mayAddTriggers: addsTriggers });
  json(res, out.status, out.body);
  return true;
}

/**
 * Deploys an agent created from a configuration (CF6): there is no repository to build, so the agent's compute is
 * registered on the pinned shared runtime image and nothing else. The image is built only when the agent adopts skills
 * (SK4, TSK-272): the provider layers the approved skills on the runtime image, and the deploy then runs in the background
 * as a repository agent's does. A provider that cannot build it refuses here, rather than deploy the agent without them.
 */
export async function deployConfigured(state: FactoryState, agent: AgentRecord, actor: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const dp = state.deployProvider;
  const pin = state.sharedRuntime;
  if (!state.policies.has(agent.id) || state.policies.get(agent.id).routes.length === 0) {
    return json(res, 409, { error: 'policy_required', message: 'Set the agent policy (PUT /api/v1/agents/:id/policy) with at least one route before deploying' });
  }
  if (!dp) return json(res, 501, { error: 'deploy_provider_not_configured', message: 'No deploy provider bound. Configure a DeployProvider for your target cloud.' });
  if (!pin) return json(res, 503, { error: 'shared_runtime_not_configured' });
  const built = buildSkillsFor(state, agent.id);
  if (!built.ok) return json(res, 409, { error: built.error, message: built.message });
  if (built.skills.length > 0) {
    // SK4, TSK-272: the runtime image with the skills layered on, built by the provider; slow, so it runs after the answer
    // as a repository agent's deploy does. A provider that cannot build it refuses, rather than deploy without the skills.
    if (!dp.buildSkillsImage) {
      return json(res, 409, { error: 'skills_image_not_supported', message: 'this deployment cannot build an image with an agent\'s adopted skills on the shared runtime (SK4)' });
    }
    const previousState = agent.state;
    const source = { repo: pin.repo, commit: pin.commit };
    agent.state = 'DEPLOYING';
    agent.admission = beginAdmission(pin.commit, undefined, previousState);
    registryOf(state).save(agent);
    await recordConfig(state, agent.id, { actor, reason: changeReason(req, `deploy of runtime ${pin.commit} with ${built.skills.length} skill(s)`) });
    json(res, 202, agent);
    void runDeploy(state, { agent, actor, source, skills: built.skills, previousState, isApply: false });
    return;
  }
  const previous = agent.state;
  const prevArtifact = agent.artifact;
  const prevDeployedCommit = agent.deployedCommit;
  const prevDeployedSkills = agent.deployedSkills ? [...agent.deployedSkills] : undefined;
  const prevDeployedRuntime = agent.deployedRuntime ? { ...agent.deployedRuntime } : undefined;
  const prevRepo = agent.repo;
  const prevCommit = agent.commit;
  const prevLaunchEnv = prevDeployedSkills?.length ? { [SKILLS_MANIFEST_ENV]: SKILLS_MANIFEST_PATH } : undefined;
  const prevAdmission = agent.admission;
  agent.state = 'DEPLOYING';
  agent.admission = beginAdmission(pin.commit, undefined, previous); // a restart finds the pause or isolation in it
  const admissionEnded = () => {
    if (prevAdmission) agent.admission = prevAdmission;
    else delete agent.admission;
  };
  registryOf(state).save(agent);
  /** Registers the image the agent ran before again; set while the compute may name the new one. */
  let registerPrevious: (() => Promise<void>) | undefined;
  try {
    const { identity, executionIdentity } = await dp.provisionIdentity(agent.id, [], { memoryPrefix: ownMindPrefix(state.agents.values(), agent) });
    keepLastGood(agent);
    const prevWorkspace = agent.deployedWorkspace;
    registerPrevious = async () => {
      if (!prevDeployedCommit || !prevArtifact) return;
      try {
        await dp.registerCompute(agent.id, prevArtifact, [], identity, executionIdentity, agent.memoryPrefix ?? agent.id, prevLaunchEnv, { workspace: Boolean(prevWorkspace) });
        delete agent.computeUncertain;
      } catch (rbErr) {
        console.error(`[control-plane] Rollback registerCompute failed for ${agent.id}:`, rbErr);
      }
    };
    agent.computeUncertain = true;
    await dp.registerCompute(agent.id, pin.image, [], identity, executionIdentity, agent.memoryPrefix ?? agent.id);
    agent.artifact = pin.image;
    agent.deployedCommit = pin.commit;
    agent.deployedSkills = [];
    agent.deployedRuntime = { repo: pin.repo, commit: pin.commit, image: pin.image };

    // Activation smoke gate (L4, TSK-281)
    const smokeRes = await runActivationSmoke(state, agent, [], pin.commit, actor);
    if (!smokeRes.ok) {
      console.error(`[control-plane] Activation smoke failed for configured ${agent.id}@${pin.commit}: ${smokeRes.error}`);
      if (prevDeployedCommit && prevArtifact) {
        await registerPrevious();
        agent.artifact = prevArtifact;
        agent.deployedCommit = prevDeployedCommit;
        agent.deployedSkills = prevDeployedSkills;
        agent.deployedRuntime = prevDeployedRuntime;
        agent.repo = prevRepo;
        agent.commit = prevCommit;
        if (!stoppedDuring(agent)) agent.state = previous;
      } else {
        agent.artifact = '';
        delete agent.deployedCommit;
        delete agent.deployedSkills;
        delete agent.deployedRuntime;
        delete agent.computeUncertain;
        if (!stoppedDuring(agent)) agent.state = 'ERROR';
      }
      delete agent.lastGood;
      admissionEnded();
      registryOf(state).save(agent);
      return json(res, 502, { error: 'smoke_failed', message: smokeRes.error });
    }

    registerPrevious = undefined;
    delete agent.computeUncertain;
    delete agent.lastGood;
    admissionEnded();
    if (!stoppedDuring(agent)) agent.state = 'SLEEPING'; // a pause or isolation set meanwhile stays
    agent.repo = pin.repo;
    agent.commit = pin.commit;
    agent.deployedCommit = pin.commit;
    agent.deployedRuntime = { repo: pin.repo, commit: pin.commit, image: pin.image };
    registryOf(state).save(agent);
    await recordConfig(state, agent.id, { actor, reason: changeReason(req, `deploy of runtime ${pin.commit}`) });
    state.ledger.append({ timestamp: new Date().toISOString(), agentId: agent.id, type: 'action', action: 'AGENT_DEPLOYED', actor, commit: pin.commit });
    json(res, 200, { ...agent, smoke: smokeRes });
  } catch (err) {
    await registerPrevious?.();
    restoreLastGood(agent);
    admissionEnded();
    if (!stoppedDuring(agent)) agent.state = previous;
    registryOf(state).save(agent);
    console.error(`[control-plane] deploy of ${agent.id} failed: ${err instanceof Error ? err.message : String(err)}`);
    state.ledger.append({ timestamp: new Date().toISOString(), agentId: agent.id, type: 'action', action: 'AGENT_DEPLOY_FAILED', actor, commit: pin.commit });
    // E5-S10: the admin who pressed deploy sees why it failed (an unreachable AWS service, for example), not just that it did.
    json(res, 502, { error: 'deploy_failed', message: err instanceof Error ? err.message : String(err) });
  } finally {
    // A change, or a runtime rollout, that came in while this ran.
    applyQueued(state, agent.id);
  }
}

/**
 * Admin-approved runtime rollout and runtime census (RT1, GAP-206, TSK-280):
 *   GET /api/v1/runtime               current runtime pin and configuration agents status (agents.read)
 *   PUT /api/v1/runtime               set pinned runtime and roll out to configuration agents (runtime.set)
 */
/** Configuration agents with the runtime each runs and whether it is the pinned one (GET and PUT /api/v1/runtime). */
function runtimeAgents(state: FactoryState) {
  const agents = [];
  for (const a of state.agents.values()) {
    if (a.createdFrom === 'configuration' && !a.ephemeral && a.state !== 'RETIRED_PENDING_PURGE' && a.state !== 'PURGED') {
      const deployedRuntime = a.deployedRuntime ?? (a.deployedCommit ? { repo: a.repo ?? '', commit: a.deployedCommit, image: a.artifact } : null);
      const upToDate = Boolean(
        state.sharedRuntime &&
        deployedRuntime &&
        deployedRuntime.repo === state.sharedRuntime.repo &&
        deployedRuntime.commit === state.sharedRuntime.commit &&
        deployedRuntime.image === state.sharedRuntime.image &&
        !a.computeUncertain
      );
      agents.push({ id: a.id, name: a.name, state: a.state, deployedRuntime, upToDate });
    }
  }
  agents.sort((a, b) => a.id.localeCompare(b.id));
  return agents;
}

/** How long a rollout waits for one deploy: longer than a deploy takes that ends at all. */
const DEPLOY_WAIT_MS = 30 * 60_000;
/** How long it waits for the rollout it supersedes. No longer is needed: an agent never has two deploys at once. */
const SUPERSEDE_WAIT_MS = 5 * 60_000;

/** What `work` resolves to, or undefined when it takes longer than `ms`. */
async function within<T>(state: FactoryState, work: Promise<T>, ms = DEPLOY_WAIT_MS): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), state.rolloutWaitMs ?? ms)));
  timer?.unref();
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The rollout that started last, as a promise that resolves when it has stopped. */
const rolling = new WeakMap<FactoryState, Promise<void>>();

/** Starts `rollout` as the current one, after the one before has stopped or has been waited for long enough. */
function startRollout(state: FactoryState, rollout: RuntimeRollout, applied?: Set<string>): Promise<void> {
  const before = rolling.get(state);
  state.runtimeRollout = rollout;
  const run = (async () => {
    if (before) await within(state, before, SUPERSEDE_WAIT_MS);
    await runRollout(state, rollout, applied);
  })();
  rolling.set(state, run);
  return run;
}

/**
 * One agent's turn in a rollout: `done` when nothing is left to do for it, `failed` when its deploy failed, `unended` when
 * a deploy of it did not end in time. `applied`: its deploy onto the pin was started already, so
 * it is only waited for.
 */
async function rollOutTo(state: FactoryState, rollout: RuntimeRollout, agentId: string, applied: boolean): Promise<'done' | 'failed' | 'unended'> {
  const { actor } = rollout;
  // GAP-420: an agent with a configuration but no deployedCommit (never deployed, or a first deploy that failed
  // after registering compute) is deployed onto the new pin too, or it keeps waking on an older image. One with
  // no configuration has nothing to deploy yet, and one applyConfig skips (not admitted to run, no policy, no
  // provider) keeps today's behaviour: only the pin is recorded.
  const out = !applied && (state.agents.get(agentId)?.deployedCommit || state.configs?.current(agentId))
    ? applyConfig(state, agentId, actor, 'runtime-upgrade', { firstDeploy: true })
    : undefined;
  if (applied) await within(state, deployEnded(state, agentId));
  if (out?.status === 'pending') {
    // A deploy is already running; the apply is queued and runs when it ends, and the agent's turn lasts until then.
    console.warn(`[control-plane] runtime rollout for ${agentId} queued behind a running deploy`);
    state.ledger.append({ timestamp: new Date().toISOString(), agentId, type: 'action', action: 'RUNTIME_ROLLOUT_QUEUED', actor, commit: rollout.commit });
  }
  const result = out?.status === 'started' || out?.status === 'pending' ? await within<QueuedResult>(state, out.done) : undefined;
  if (((out?.status === 'started' || out?.status === 'pending') && !result) || (applied && isDeploying(state, agentId))) {
    console.warn(`[control-plane] runtime rollout goes on without ${agentId}: its deploy has not ended; the next start tries again`);
    return 'unended';
  }
  // The agent may have been retired, purged or replaced while its deploy ran: read it again, and never save a
  // record that is gone or retired.
  const now = state.agents.get(agentId);
  if (!now || now.state === 'RETIRED_PENDING_PURGE' || now.state === 'PURGED') return 'done';
  if (!now.deployedCommit && (!out || out.status === 'skipped' || result === 'skipped')) {
    now.repo = rollout.repo;
    now.commit = rollout.commit;
    registryOf(state).save(now);
    if (state.configs?.current(now.id)) {
      await recordConfig(state, now.id, { actor, reason: 'runtime-upgrade' });
    }
  }
  if (now.deployedCommit && now.deployedRuntime?.commit === rollout.commit && state.configs?.current(now.id)?.source?.commit !== rollout.commit) {
    await recordConfig(state, now.id, { actor, reason: 'runtime-upgrade' });
  }
  // `deployedCommit` changes only when a deploy succeeds; the rest may have been saved while its smoke check ran.
  if (applied) return now.deployedCommit === rollout.commit && now.deployedRuntime?.commit === rollout.commit && now.deployedRuntime.image === rollout.image && !now.computeUncertain ? 'done' : 'failed';
  return result === 'failed' || result === 'refused' ? 'failed' : 'done';
}

/**
 * #336: roll out a few agents at once, as many as the deploy provider says. A whole fleet at once (Promise.allSettled)
 * throttled the AWS APIs ("Rate exceeded") and every activation smoke failed. An agent whose deploy failed is tried once
 * more at the end, alone, unless most of them failed: then it is the runtime. A process that is stopping leaves the
 * stored lists as they are for the next one, and a rollout that another has superseded starts no more agents. Never throws.
 */
async function runRollout(state: FactoryState, rollout: RuntimeRollout, applied: Set<string> = new Set()): Promise<void> {
  const over = () => state.stopping || state.runtimeRollout !== rollout;
  const turn = async (agentId: string, last: boolean): Promise<void> => {
    let outcome: 'done' | 'failed' | 'unended' = 'failed';
    try {
      outcome = await rollOutTo(state, rollout, agentId, applied.delete(agentId));
    } catch (err) {
      console.warn(`[control-plane] runtime rollout for ${agentId} failed:`, err);
    }
    if (over()) return;
    // No second try now: it could only wait for the same deploy. It stays on the list for the next start.
    if (outcome === 'unended') return;
    if (outcome === 'done' || last) {
      rollout.remaining = rollout.remaining.filter((id) => id !== agentId);
      rollout.retry = rollout.retry.filter((id) => id !== agentId);
    } else rollout.retry.push(agentId);
    saveRuntimeRollout(state.registryDir, rollout);
  };
  // First those whose deploy runs for this rollout already, so that they count towards how many run at once; last those
  // another deploy runs for, so that waiting for it holds nobody up.
  const rank = (id: string) => (applied.has(id) ? 0 : isDeploying(state, id) ? 2 : 1);
  const waiting = rollout.remaining.filter((id) => !rollout.retry.includes(id)).sort((a, b) => rank(a) - rank(b));
  const worker = async (): Promise<void> => {
    while (waiting.length && !over()) await turn(waiting.shift()!, false);
  };
  await Promise.all(Array.from({ length: Math.max(1, state.deployProvider?.rolloutsAtOnce ?? 1) }, worker));
  if (over()) return;
  if (rollout.retry.length >= 3 && rollout.retry.length * 2 > rollout.total) {
    console.warn(`[control-plane] runtime rollout of ${rollout.commit}: ${rollout.retry.length} of ${rollout.total} agents failed, so none is tried again: ${rollout.retry.join(', ')}`);
    rollout.remaining = rollout.remaining.filter((id) => !rollout.retry.includes(id));
    rollout.retry = [];
  }
  for (const agentId of [...rollout.retry]) if (!over()) await turn(agentId, true);
  if (over()) return;
  rollout.done = true;
  saveRuntimeRollout(state.registryDir, rollout);
}

/**
 * GAP-574, once at start-up: go on with the rollout a restart cut off, for the agents that remain and only while its
 * pin is still the shared runtime. `recovered` are the agents `recoverInterruptedDeploys` found: one that has run
 * before is being deployed again by it, so the rollout waits for that deploy and starts no second one.
 */
export async function resumeRuntimeRollout(state: FactoryState, recovered: readonly string[]): Promise<void> {
  const rollout = loadRuntimeRollout(state.registryDir);
  const pin = state.sharedRuntime;
  if (!rollout || !pin || rollout.repo !== pin.repo || rollout.commit !== pin.commit || rollout.image !== pin.image) return;
  state.runtimeRollout = rollout;
  // After `done` the list holds only agents whose deploy never ended, and the restart has ended it.
  if (rollout.done && !rollout.remaining.length) return;
  rollout.done = false;
  const applied = new Set(recovered.filter((id) => state.agents.get(id)?.deployedCommit));
  rollout.remaining = rollout.remaining.filter((id) => state.agents.has(id));
  rollout.retry = rollout.retry.filter((id) => state.agents.has(id));
  console.log(`[control-plane] runtime rollout of ${rollout.commit} goes on after a restart: ${rollout.remaining.join(', ') || 'no agents remain'}`);
  state.ledger.append({ timestamp: new Date().toISOString(), agentId: 'factory', type: 'action', action: 'RUNTIME_ROLLOUT_RESUMED', actor: 'system:control-plane', commit: rollout.commit });
  await startRollout(state, rollout, applied);
}

export async function handleRuntimeRoutes(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  if (path !== '/api/v1/runtime') return false;

  if (req.method === 'GET') {
    const principal = await requirePrivilege(req, res, state, 'agents.read');
    if (!principal) return true;

    const agents = runtimeAgents(state);
    json(res, 200, { ok: true, runtime: state.sharedRuntime ?? null, agents, rollout: state.runtimeRollout ?? null });
    return true;
  }

  if (req.method === 'PUT') {
    const principal = await requirePrivilege(req, res, state, 'runtime.set');
    if (!principal) return true;

    const body = (await readJson(req)) as Record<string, unknown>;
    const repo = typeof body.repo === 'string' ? body.repo.trim() : '';
    const commit = typeof body.commit === 'string' ? body.commit.trim() : '';
    const image = typeof body.image === 'string' ? body.image.trim() : '';

    if (!repo) {
      json(res, 400, { error: 'invalid_runtime', message: 'repo is required' });
      return true;
    }
    if (!FULL_SHA.test(commit)) {
      json(res, 400, { error: 'invalid_runtime', message: 'commit must be a 40-character hex sha' });
      return true;
    }
    if (!/^[^\s]+@sha256:[0-9a-f]{64}$/i.test(image)) {
      json(res, 400, { error: 'invalid_runtime', message: 'image must be pinned by sha256 digest (image@sha256:...)' });
      return true;
    }

    // A bad runtime must not have to be rolled out to the end: another pin supersedes the rollout that runs.
    const running = state.runtimeRollout?.done === false ? state.runtimeRollout : undefined;
    if (running && running.repo === repo && running.commit === commit && running.image === image) {
      json(res, 409, { error: 'rollout_in_progress', message: 'a rollout of this runtime is still running (GET /api/v1/runtime); a different one would supersede it', rollout: running });
      return true;
    }
    const nextPin: SharedRuntimePin = {
      repo,
      commit,
      image,
      updatedAt: new Date().toISOString(),
      updatedBy: principal.actor,
    };

    state.sharedRuntime = nextPin;
    saveSharedRuntime(state.registryDir, nextPin);

    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: 'factory',
      type: 'action',
      action: 'RUNTIME_VERSION_SET',
      actor: principal.actor,
      commit: nextPin.commit,
      payloadSha256: payloadHash({ repo: nextPin.repo, commit: nextPin.commit, image: nextPin.image }),
    });
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: 'factory',
      type: 'action',
      action: 'SHARED_RUNTIME_UPDATED',
      actor: principal.actor,
      commit: nextPin.commit,
    });

    if (running) {
      state.ledger.append({ timestamp: new Date().toISOString(), agentId: 'factory', type: 'action', action: 'RUNTIME_ROLLOUT_SUPERSEDED', actor: principal.actor, commit: running.commit });
    }

    // #336: an optional `agents` list limits the rollout (a canary); without it every configuration agent is rolled.
    // A helper run (E1.4) is not an agent: it ends by itself, and the next one starts on the new pin.
    const only = Array.isArray(body.agents) ? new Set(body.agents.filter((x): x is string => typeof x === 'string')) : undefined;
    const targets = [...state.agents.values()].filter((a) =>
      a.createdFrom === 'configuration' && !a.ephemeral && a.state !== 'RETIRED_PENDING_PURGE' && a.state !== 'PURGED' && (!only || only.has(a.id)));

    const rollout: RuntimeRollout = { repo, commit, image, actor: principal.actor, startedAt: new Date().toISOString(), remaining: targets.map((a) => a.id), retry: [], total: targets.length, done: false };
    saveRuntimeRollout(state.registryDir, rollout);
    const rolled = startRollout(state, rollout);

    // #336: by default the rollout runs in the background and the call returns at once (202), so it never outlasts the
    // edge proxy's timeout (Cloudflare 524 at 100 s). `wait: true` keeps the old synchronous answer.
    if (body.wait !== true) {
      json(res, 202, { ok: true, runtime: state.sharedRuntime, pin: state.sharedRuntime, rollout: { status: 'running', agents: targets.map((a) => a.id) } });
      return true;
    }
    await rolled;
    if (state.runtimeRollout !== rollout) {
      json(res, 409, { error: 'rollout_superseded', message: 'another runtime was set before this rollout was over (GET /api/v1/runtime)', rollout: state.runtimeRollout });
      return true;
    }
    const agents = runtimeAgents(state);
    const results = agents.filter((a) => !only || only.has(a.id)).map((a) => ({ id: a.id, status: a.upToDate ? 'updated' : 'smoke_failed' }));
    json(res, 200, { ok: true, runtime: state.sharedRuntime, pin: state.sharedRuntime, agents, results });
    return true;
  }

  json(res, 405, { error: 'method_not_allowed' });
  return true;
}

/**
 * Convert an existing repository agent to a configuration agent in place (CF6, TSK-283, GAP-209; decision 5):
 *   POST /api/v1/agents/:id/convert (agents.settings.set; admin or agent-owner)
 */
export async function handleConvertAgent(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  const match = path.match(/^\/api\/v1\/agents\/([^/]+)\/convert$/);
  if (!match) return false;
  if (req.method !== 'POST') {
    json(res, 405, { error: 'method_not_allowed' });
    return true;
  }
  const agentId = decodeURIComponent(match[1]);
  const principal = await requirePrivilege(req, res, state, 'agents.settings.set', { agentId });
  if (!principal) return true;

  const agent = state.agents.get(agentId);
  if (!agent) {
    json(res, 404, { error: 'agent_not_found', message: `agent ${agentId} not found` });
    return true;
  }
  if (agent.isBuiltin || agent.category === 'builtin' || SYSTEM_SERVICE_IDS.has(agent.id)) {
    json(res, 400, { error: 'builtin_agent', message: 'built-in system agents cannot be converted' });
    return true;
  }
  if (agent.state === 'RETIRED_PENDING_PURGE' || agent.state === 'PURGED') {
    json(res, 409, { error: 'invalid_state', message: 'cannot convert a retired or purged agent' });
    return true;
  }
  if (agent.createdFrom === 'configuration') {
    json(res, 409, { error: 'already_configuration_agent', message: `${agentId} is already a configuration-mode agent` });
    return true;
  }
  if (!state.configs) {
    json(res, 503, { error: 'config_store_unavailable', message: 'configuration store is unavailable' });
    return true;
  }
  const pin = state.sharedRuntime;
  if (!pin || !FULL_SHA.test(pin.commit) || !pin.image) {
    json(res, 503, { error: 'shared_runtime_not_configured', message: 'this factory has no pinned shared runtime (FACTORY_RUNTIME_IMAGE, FACTORY_RUNTIME_COMMIT)' });
    return true;
  }
  const dp = state.deployProvider;
  if (!dp) {
    json(res, 501, { error: 'deploy_provider_not_configured', message: 'No deploy provider bound. Configure a DeployProvider for your target cloud.' });
    return true;
  }
  if (!state.policies.has(agentId) || state.policies.get(agentId).routes.length === 0) {
    json(res, 409, { error: 'policy_required', message: 'agent policy with at least one route is required' });
    return true;
  }

  const body = (await readJson(req)) as Record<string, unknown>;
  const rawRoles = body.roles;
  const normalizedRoles =
    rawRoles === undefined
      ? undefined
      : Array.isArray(rawRoles)
      ? rawRoles
      : typeof rawRoles === 'object' && rawRoles !== null
      ? Object.entries(rawRoles).map(([name, val]: [string, any]) => ({
          name,
          ...(val && typeof val === 'object' ? val : {}),
          skills: val?.skills ?? (val && !val.skills ? val : {}),
        }))
      : rawRoles;
  const given: Record<string, unknown> = {
    ...(body.soul !== undefined ? { soul: body.soul } : {}),
    ...(normalizedRoles !== undefined ? { roles: normalizedRoles } : {}),
    ...(body.memory !== undefined ? { memory: body.memory } : {}),
  };
  const settings = applySettingsChange(undefined, given);
  if (!settings.ok) {
    json(res, 400, { error: 'invalid_settings', message: settings.error });
    return true;
  }
  if (!settings.settings.memory?.archetype) {
    json(res, 422, { error: 'archetype_required', message: 'memory.archetype is required: purpose-built, personal-assistant or team-member (AM1)' });
    return true;
  }

  // Validate skills
  const rawSkills = body.skills !== undefined ? body.skills : [];
  if (!Array.isArray(rawSkills)) {
    json(res, 400, { error: 'invalid_skills', message: 'skills must be an array' });
    return true;
  }
  const validatedSkills: ConfigSkill[] = [];
  const registry = skillRegistry(state);
  const authorityActors = [principal.onBehalfOf ?? principal.actor, ...agentAuthorityActors(state, agentId)];
  const adoptCtx = adoptContextForAgent(state, agentId, authorityActors);

  for (const s of rawSkills) {
    if (!s || typeof s !== 'object' || typeof (s as any).id !== 'string' || typeof (s as any).version !== 'string') {
      json(res, 400, { error: 'invalid_skills', message: 'each skill must have id and version strings' });
      return true;
    }
    const skillItem = s as { id: string; version: string; holds?: unknown; holdOverrides?: unknown };
    const rec = registry.get(skillItem.id, skillItem.version);
    // SK1 (GAP-465): `canAdopt` decides what may be given; a version it would refuse for its state is unavailable here.
    const adopt = canAdopt(registry, agentId, skillItem.id, skillItem.version, adoptCtx);
    if (!rec || (!adopt.ok && adopt.error !== 'skill_private')) {
      const why = !rec ? 'is not registered' : rec.retired ? 'is retired' : `is ${rec.status}`;
      json(res, 409, {
        error: 'skill_unavailable',
        message: `skill ${skillItem.id}@${skillItem.version} ${why}; must be approved and unretired`,
      });
      return true;
    }
    if (!adopt.ok) {
      json(res, 403, {
        error: 'skill_private',
        message: adopt.message,
        requiredRole: effectiveAgentKind(agent) === 'team' ? 'accountable-lead' : 'content-owner',
      });
      return true;
    }
    const rawHolds = skillItem.holds !== undefined ? skillItem.holds : skillItem.holdOverrides;
    let holds: Record<string, boolean>;
    if (rawHolds !== undefined) {
      const validated = validateSkillHoldOverrides(rec!.manifest, rawHolds);
      if (!validated.ok) {
        json(res, validated.status, {
          error: validated.error,
          agentId,
          skillId: skillItem.id,
          version: skillItem.version,
          ...(validated.action ? { action: validated.action } : {}),
          message: validated.message,
        });
        return true;
      }
      holds = validated.holds;
    } else {
      holds = effectiveSkillHolds(rec!.manifest);
    }
    validatedSkills.push({
      id: skillItem.id,
      version: skillItem.version,
      ...(Object.keys(holds).length ? { holds } : {}),
    });
  }

  const excludeDefaultSkills = new Set<string>(
    Array.isArray(body.excludeDefaultSkills)
      ? body.excludeDefaultSkills.filter((x): x is string => typeof x === 'string')
      : [],
  );
  if (body.includeDefaultSkills !== false) {
    const existingIds = new Set(validatedSkills.map((s) => s.id));
    for (const def of activeDefaultSkills(state)) {
      if (!existingIds.has(def.id) && !excludeDefaultSkills.has(def.id)) {
        const defRec = registry.get(def.id, def.version);
        const holds = effectiveSkillHolds(defRec?.manifest);
        existingIds.add(def.id);
        validatedSkills.push({
          id: def.id,
          version: def.version,
          ...(Object.keys(holds).length ? { holds } : {}),
        });
      }
    }
  }

  if (validatedSkills.length > 0 && !dp.buildSkillsImage) {
    json(res, 409, {
      error: 'skills_image_not_supported',
      message: "this deployment cannot build an image with an agent's adopted skills on the shared runtime (SK4)",
    });
    return true;
  }

  // Validate role skill references (CF2)
  const adoptedSkillIds = new Set(validatedSkills.map((s) => s.id));
  for (const r of settings.settings.roles ?? []) {
    for (const skill of Object.keys(r.skills)) {
      if (skill !== '*' && !adoptedSkillIds.has(skill)) {
        json(res, 422, {
          error: 'unknown_skill',
          role: r.name,
          skill,
          message: `role "${r.name}" names skill "${skill}", which is not in the adopted skills list (CF2)`,
        });
        return true;
      }
    }
  }

  // Reach coverage check (Decision 5)
  const repoRoutes = new Set<string>([
    ...(agent.egress?.routes ?? []),
    ...Object.values(agent.skillRoutes ?? {}).flat(),
    ...(state.policies.get(agentId)?.routes ?? []),
    // §6.20 AS6: an add-on it is granted must be declared by one of its skills from now on.
    ...Object.keys(state.policies.get(agentId)?.addons ?? {}).map(addonRoute),
  ]);
  const coveredRoutes = new Set<string>(['models', 'discord']);
  for (const s of validatedSkills) {
    const rec = registry.get(s.id, s.version);
    for (const r of rec?.manifest?.requires?.routes ?? []) coveredRoutes.add(r);
  }
  const uncovered = [...repoRoutes].filter((r) => !coveredRoutes.has(r));
  if (uncovered.length > 0 && body.dropUncoveredRoutes !== true) {
    json(res, 422, {
      error: 'uncovered_routes',
      uncovered,
      message: `target skills do not cover repository routes: ${uncovered.join(', ')}; adopt skills covering these routes or pass dropUncoveredRoutes: true`,
    });
    return true;
  }

  if (typeof body.model === 'string' && body.model.trim()) {
    const byomCheck = checkPersonalByomModelsForAgent(state, agent.id, [body.model.trim()]);
    if (!byomCheck.ok) {
      json(res, byomCheck.status, { error: byomCheck.error, model: byomCheck.model, message: byomCheck.message });
      return true;
    }
  }

  // Pre-conversion snapshot
  const prevCreatedFrom = agent.createdFrom;
  const prevRepo = agent.repo;
  const prevCommit = agent.commit;
  const prevModel = agent.model;
  const prevApprovedModels = agent.approvedModels ? [...agent.approvedModels] : undefined;
  const prevDeployedCommit = agent.deployedCommit;
  const prevDeployedSkills = agent.deployedSkills ? [...agent.deployedSkills] : undefined;
  const prevDeployedRuntime = agent.deployedRuntime ? { ...agent.deployedRuntime } : undefined;
  const prevArtifact = agent.artifact;
  const prevState = agent.state;
  const prevRoles = agent.roles ? structuredClone(agent.roles) : undefined;
  const prevSkillIds = agent.skillIds ? [...agent.skillIds] : undefined;
  const prevSkillRoutes = agent.skillRoutes ? structuredClone(agent.skillRoutes) : undefined;
  const prevAdmission = agent.admission ? structuredClone(agent.admission) : undefined;
  const policyChanges = new PolicyChanges(state);

  // A pause or isolation set while this runs stays.
  const stoppedMeanwhile = () => stoppedDuring(agent) && agent.state !== prevState;

  const restoreAgent = () => {
    delete agent.lastGood;
    delete (agent as any).pendingConfig;
    if (prevCreatedFrom === undefined) delete agent.createdFrom; else agent.createdFrom = prevCreatedFrom;
    agent.repo = prevRepo;
    agent.commit = prevCommit;
    if (prevModel === undefined) delete agent.model; else agent.model = prevModel;
    if (prevApprovedModels) agent.approvedModels = prevApprovedModels;
    if (prevDeployedCommit === undefined) delete agent.deployedCommit; else agent.deployedCommit = prevDeployedCommit;
    if (prevDeployedSkills === undefined) delete agent.deployedSkills; else agent.deployedSkills = prevDeployedSkills;
    if (prevDeployedRuntime === undefined) delete agent.deployedRuntime; else agent.deployedRuntime = prevDeployedRuntime;
    agent.artifact = prevArtifact;
    if (!stoppedMeanwhile()) agent.state = prevState;
    if (prevRoles === undefined) delete agent.roles; else agent.roles = prevRoles;
    if (prevSkillIds === undefined) delete agent.skillIds; else agent.skillIds = prevSkillIds;
    if (prevSkillRoutes === undefined) delete agent.skillRoutes; else agent.skillRoutes = prevSkillRoutes;
    delete (agent as any).pendingConfig;
    if (prevAdmission === undefined) delete agent.admission; else agent.admission = prevAdmission;
    policyChanges.undo();
    registryOf(state).save(agent);
  };

  if (body.dropUncoveredRoutes === true && uncovered.length > 0) {
    const uncoveredSet = new Set(uncovered);
    const existingPolicy = state.policies.get(agentId);
    if (existingPolicy) {
      policyChanges.set(agentId, {
        ...existingPolicy,
        routes: existingPolicy.routes.filter((r) => !uncoveredSet.has(r)),
        ...(existingPolicy.actionGrants ? { actionGrants: Object.fromEntries(Object.entries(existingPolicy.actionGrants).filter(([system]) => !uncoveredSet.has(system))) } : {}),
        ...(existingPolicy.addons ? { addons: Object.fromEntries(Object.entries(existingPolicy.addons).filter(([name]) => !uncoveredSet.has(addonRoute(name)))) } : {}),
      });
    }
  }

  try {
    keepLastGood(agent);
    agent.createdFrom = 'configuration';
    agent.repo = pin.repo;
    agent.commit = pin.commit;
    if (typeof body.model === 'string' && body.model.trim()) {
      agent.model = body.model.trim();
    }
    (agent as any).pendingConfig = {
      agent: settings.settings,
      skills: validatedSkills,
      version: (state.configs.current(agent.id)?.version ?? 0) + 1,
    };

    if (validatedSkills.length === 0) {
      const { identity, executionIdentity } = await dp.provisionIdentity(agent.id, agent.requires, { memoryPrefix: ownMindPrefix(state.agents.values(), agent) });
      agent.computeUncertain = true;
      await dp.registerCompute(agent.id, pin.image, agent.requires, identity, executionIdentity, agent.memoryPrefix ?? agent.id);
      agent.artifact = pin.image;
      agent.deployedCommit = pin.commit;
      agent.deployedSkills = [];
      agent.deployedRuntime = { repo: pin.repo, commit: pin.commit, image: pin.image };

      const smokeRes = await runActivationSmoke(state, agent, [], pin.commit, principal.actor);
      if (!smokeRes.ok) {
        if (prevArtifact) {
          try {
            await dp.registerCompute(
              agent.id,
              prevArtifact,
              agent.requires,
              identity,
              executionIdentity,
              agent.memoryPrefix ?? agent.id,
              prevDeployedSkills?.length ? { [SKILLS_MANIFEST_ENV]: SKILLS_MANIFEST_PATH } : undefined,
            );
            delete agent.computeUncertain;
          } catch (rbErr) {
            console.error(`[control-plane] Rollback registerCompute failed for ${agent.id}:`, rbErr);
          }
        }
        restoreAgent();
        json(res, 502, { error: 'smoke_failed', message: smokeRes.error });
        return true;
      }
      state.ledger.append({
        timestamp: new Date().toISOString(),
        agentId: agent.id,
        type: 'action',
        action: 'AGENT_DEPLOYED',
        actor: principal.actor,
        commit: pin.commit,
      });
    } else {
      const buildSkills: BuildSkill[] = [];
      for (const s of validatedSkills) {
        const rec = registry.get(s.id, s.version)!;
        if (rec.packageHash) {
          buildSkills.push({
            id: rec.id,
            version: rec.version,
            packageHash: rec.packageHash,
            repo: rec.repo || '',
            path: rec.path || '.',
            commit: rec.commit || rec.packageHash,
          });
        } else {
          buildSkills.push({ id: rec.id, version: rec.version, repo: rec.repo, path: rec.path, commit: rec.commit });
        }
      }

      agent.state = 'DEPLOYING';
      agent.admission = beginAdmission(pin.commit, undefined, prevState);
      registryOf(state).save(agent);

      const deployRes = await runDeploy(state, {
        agent,
        actor: principal.actor,
        source: { repo: pin.repo, commit: pin.commit },
        skills: buildSkills,
        previousState: prevState,
        isApply: true,
      });

      if (deployRes !== 'deployed') {
        restoreAgent();
        json(res, 502, { error: 'convert_deploy_failed', reason: deployRes });
        return true;
      }
    }

    // Once deploy + activation smoke succeeds:
    const nowIso = new Date().toISOString();
    const explicitSkills = new Set(rawSkills.map((s: any) => s?.id).filter(Boolean));
    const adoptions = validatedSkills.map((s) => ({
      id: s.id,
      version: s.version,
      requestedBy: principal.actor,
      requestedAt: nowIso,
      approvedBy: explicitSkills.has(s.id) ? principal.actor : 'factory:defaults',
      approvedAt: nowIso,
    }));

    const { record: stored } = await state.configs.put(
      {
        ...configOf(state, agent.id),
        source: { repo: pin.repo, commit: pin.commit },
        skills: validatedSkills,
        agent: settings.settings,
      },
      {
        updatedBy: principal.actor,
        reason: changeReason(req, 'converted from repository to configuration in place'),
        skillAdoptions: adoptions.length ? adoptions : undefined,
        replaces: ['agent', 'skills'],
      },
    );

    delete (agent as any).pendingConfig;
    delete agent.skillIds;
    delete agent.skillRoutes;
    delete agent.roles;
    delete agent.admission;
    // A converted agent runs the pinned runtime. Leftover cartridge release fields (installed version,
    // offered release, notes) are not its source of versions and must not keep pointing at the old repo.
    clearCartridgeReleaseMetadata(agent);
    delete agent.computeUncertain;
    delete agent.lastGood;
    if (!stoppedMeanwhile()) agent.state = 'SLEEPING';
    registryOf(state).save(agent);

    ledgerVersion(state, stored, principal.actor);
    for (const s of validatedSkills) approveSkillActions(state, agent.id, s.id, principal, policyChanges);
    await detachDisallowedPersonalModelsOnAgent(state, agent.id, principal.actor, 'agent converted (D15)', policyChanges);

    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: agent.id,
      type: 'action',
      action: 'AGENT_CONVERTED',
      actor: principal.actor,
      commit: pin.commit,
      requestId: `config:${agent.id}:v${stored.version}`,
      payloadSha256: payloadHash({ fromCommit: prevCommit ?? '', toRuntimeCommit: pin.commit, skills: validatedSkills, hash: stored.hash }),
    });

    json(res, 200, {
      ok: true,
      id: agent.id,
      createdFrom: 'configuration',
      state: agent.state,
      artifact: agent.artifact,
      deployedRuntime: agent.deployedRuntime,
      configurationVersion: stored.version,
      smoke: { ok: true },
    });
    return true;
  } catch (err: any) {
    if (prevArtifact) {
      agent.computeUncertain = true;
      try {
        const { identity, executionIdentity } = await dp.provisionIdentity(agent.id, agent.requires, { memoryPrefix: ownMindPrefix(state.agents.values(), agent) });
        await dp.registerCompute(
          agent.id,
          prevArtifact,
          agent.requires,
          identity,
          executionIdentity,
          agent.memoryPrefix ?? agent.id,
          prevDeployedSkills?.length ? { [SKILLS_MANIFEST_ENV]: SKILLS_MANIFEST_PATH } : undefined,
        );
        delete agent.computeUncertain;
      } catch (rbErr) {
        console.error(`[control-plane] Rollback registerCompute failed for ${agent.id}:`, rbErr);
      }
    }
    restoreAgent();
    json(res, 502, { error: 'convert_failed', message: err?.message ?? String(err) });
    return true;
  }
  return true;
}
