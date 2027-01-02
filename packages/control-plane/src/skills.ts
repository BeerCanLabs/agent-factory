/**
 * Skill registry (DESIGN_AUTHORITY.md §6.14 SK1, SK2).
 *
 * A skill is registered by naming a repository, a path inside it and a commit. The caller either sends the parsed
 * `skill.yaml` with a full commit SHA, or omits it and the control plane reads `skill.yaml` at that path and commit itself
 * with the factory's read-only source token (TSK-055); then `commit` may be a branch or tag, which is resolved here to
 * the full SHA it points at and recorded as that SHA, so the pin never moves.
 * Admission pins the commit and checks the manifest (schema, a new version, the design rules). Registering a version
 * starts the factory's checks on its code (the Registrar's skill checks, TSK-054): `tests: 'pending-build'` until they end, then
 * `passed` or `failed` with short reasons. Every version is approved or rejected by a factory admin, and approval waits
 * for the checks to pass; only approved versions can be adopted (`approvedSkill`). Registration, refusals, checks and
 * decisions are ledgered.
 *
 *   POST /api/v1/registry/skills                                     any user: { repo, path, commit, manifest? }
 *   POST /api/v1/registry/skills/:id/versions/:version/checks        admin: re-run the checks
 *   POST /api/v1/registry/skills/:id/versions/:version/approve       admin: { reason? }
 *   POST /api/v1/registry/skills/:id/versions/:version/reject        admin: { reason?, force? }
 *   GET  /api/v1/skills                                              viewer: the catalog
 *   GET  /api/v1/skills/:id                                          viewer: one skill and every version
 *   GET  /api/v1/skills/:id/versions/:version                        viewer: one version's record
 *   GET  /api/v1/skills/:id/adopters                                 viewer: the agents that use it, and pending requests
 *   POST /api/v1/registry/skills/:id/retire                          admin: { reason?, force? }
 *   GET  /api/v1/agents/:id/skills                                   the agent's owner or a viewer: adopted, requested, revoked, available
 *   POST /api/v1/agents/:id/skills                                   the agent's owner or an admin: { skillId, version, reason?, redeploy? } asks to adopt
 *   POST /api/v1/agents/:id/skills/:skillId/adoption/approve|reject  admin: { reason?, redeploy? } decides the request (redeploy defaults to the request, else true)
 *   DELETE /api/v1/agents/:id/skills/:skillId                        the agent's owner or an admin: { reason? } removes the adoption
 *
 * SK1, SK3, SK6, SK7: a private skill is visible only to admins and to the owners of its owner agent, and is adopted
 * for that agent automatically when a version is approved (unless its adoption was revoked). Every adoption, upgrade
 * and removal is a configuration change: a new version with the adoption's provenance, and a ledger row.
 *
 * Records live in `<data dir>/skills/<id>/<version>.json` (the control plane's backed-up volume, R1). They are read
 * once, when the registry is first used, and served from memory: no request reads the disk or the network (GAP-056).
 */
import http from 'node:http';
import { dirname, join } from 'node:path';
import { dataDirFromEnv, payloadHash } from '@beercanlabs/factory-ledger';
import {
  SEMVER,
  SKILL_ID,
  skillDesignIssues,
  validateSkillManifest,
  validateSkillPackage,
  validateTransferRecipient,
  validateAssignGroupInput,
  validatePublishRequestInput,
  validatePublishDecisionInput,
  validateUnpublishInput,
  type SkillManifest,
  type SkillPublishRequestInput,
  type SkillPublishDecisionInput,
  type SkillUnpublishInput,
} from '@beercanlabs/factory-contract';
import {
  authorize,
  isValidUserPrincipalId,
  normalizeActorToPrincipal,
  requiredRoleForPrivilege,
  type SkillActionHoldRule,
} from '@beercanlabs/factory-bouncer';
import type { Principal, Role } from '@beercanlabs/factory-auth';
import {
  identify,
  json,
  readJson,
  readBufferBody,
  requirePrivilege,
  checkOwnsAnyAgent,
  userHoldsSkillsRegister,
  requestRunRequester,
  actorIsAdmin,
  agentKindOf,
  effectiveGrantsForActor,
  findAgentRecord,
  type FactoryState,
} from './app.js';
import { applyKillSwitch } from '@beercanlabs/factory-property-manager';
import { registryOf } from '@beercanlabs/factory-registrar';
import { applyConfig, triggerApply, type ApplyOutcome } from './apply.js';
import { handleSkillGrantTransfer } from './transfers.js';
import { sdkAwsCli } from './aws/sdk-cli.js';
import { approveSkillActions } from './action-grants.js';
import { accountableLeadOf, configOf, explicitOwnerOf, ledgerVersion, ownersOf } from './config-store.js';
import {
  AdoptionStore,
  FULL_SHA,
  LocalSkillPackageStore,
  SkillRegistry,
  type AdoptContext,
  type SkillPackageStore,
  skillPackageStoreFromUri,
  adopters,
  availableTo,
  canAdopt,
  defaultSkillActionHolds,
  effectiveAgentKind,
  effectiveSkillHolds,
  ownerOf,
  skillVisibleTo,
  skillsOf,
  validateSkillHoldOverrides,
  visibilityOf,
  type AccessAdded,
  type ConfigSkill,
  type SkillSummary,
  type SkillViewer,
  checkRefName,
  checkRepoUrl,
  checkSkillPath,
  cleanFailure,
  fetchManifest,
  gitSkillSource,
  localSkillChecker,
  summarizeSkill,
  DefaultSkillsStore,
  type DefaultSkillEntry,
  type DefaultSkillsState,
  type SkillCheckOutcome,
  type SkillChecker,
  type SkillSource,
  type SkillStatus,
  type SkillVersionRecord,
} from '@beercanlabs/factory-registrar';

/**
 * The checker this deployment uses (see the header). Called once per control plane; `undefined` means none is
 * configured. The CodeBuild checker is loaded only when selected, so the kernel does not load a cloud SDK otherwise.
 */
export async function skillCheckerFromEnv(env: NodeJS.ProcessEnv = process.env, opts: { packageStore?: SkillPackageStore } = {}): Promise<SkillChecker | undefined> {
  const provider =
    env.FACTORY_DEPLOY_PROVIDER ||
    (env.FACTORY_RUNTIME === 'ecs' ? 'aws' : env.FACTORY_RUNTIME === 'cloudrun' ? 'gcp' : undefined);
  const kind =
    env.FACTORY_SKILL_CHECKER ||
    (provider === 'aws' ? 'codebuild' : provider === 'gcp' ? 'cloudbuild' : 'none');
  if (kind === 'codebuild') {
    const { codeBuildSkillChecker } = await import('./aws/skill-checker.js');
    return codeBuildSkillChecker();
  }
  if (kind === 'cloudbuild') {
    const { cloudBuildSkillChecker } = await import('./gcp/skill-checker.js');
    return cloudBuildSkillChecker();
  }
  if (kind === 'local') return localSkillChecker({ packageStore: opts.packageStore, env });
  if (kind !== 'none') console.warn(`[control-plane] FACTORY_SKILL_CHECKER=${kind} is not a checker (codebuild, cloudbuild, local, none); skill checks are off`);
  return undefined;
}

/** The registrar reports through a callback; the control plane's log lines keep their prefix. */
const warnFromControlPlane = (message: string, err: unknown): void => console.warn(`[control-plane] ${message}`, err);

const registries = new WeakMap<FactoryState, SkillRegistry>();
const adoptionStores = new WeakMap<FactoryState, AdoptionStore>();
const defaultSkillsStores = new WeakMap<FactoryState, DefaultSkillsStore>();

/** The control plane's data directory, as `index.ts` derives it (FACTORY_DATA_DIR, else the ledger's directory), plus `skills`. */
function defaultSkillsDir(): string {
  if (process.env.FACTORY_SKILLS_DIR) return process.env.FACTORY_SKILLS_DIR;
  return join(dataDirFromEnv(), 'skills');
}

function defaultSkillPackagesDir(): string {
  if (process.env.FACTORY_SKILL_PACKAGES_DIR) return process.env.FACTORY_SKILL_PACKAGES_DIR;
  return join(dataDirFromEnv(), 'skill-packages');
}

/** Directory next to the skills registry, where a LocalSkillPackageStore writes `packages/<sha>.tar.gz`. */
function localSkillPackagesDir(skillsDir?: string): string {
  return skillsDir ? join(dirname(skillsDir), 'skill-packages') : defaultSkillPackagesDir();
}

/** The configured object store when FACTORY_SKILL_PACKAGES_URI is set; otherwise the local volume. */
function openSkillPackageStore(localDir: string): SkillPackageStore {
  const uri = process.env.FACTORY_SKILL_PACKAGES_URI;
  return uri ? skillPackageStoreFromUri(uri, { awsCli: sdkAwsCli() }) : new LocalSkillPackageStore(localDir);
}

const localPackageDirs = new WeakMap<FactoryState, string>();

function leftoverLocalStore(state: FactoryState): LocalSkillPackageStore {
  return new LocalSkillPackageStore(localPackageDirs.get(state) ?? defaultSkillPackagesDir());
}

/**
 * If the configured store is missing a registered package that still exists on the local volume,
 * copy it up (recover packages written only to disk when loadSkills ignored the URI).
 * Returns true when a copy was written.
 */
export async function ensurePackageInStore(state: FactoryState, sha256: string): Promise<boolean> {
  const store = skillPackageStore(state);
  if (await store.has(sha256)) return false;
  const buf = await leftoverLocalStore(state).get(sha256);
  if (!buf) return false;
  await store.put(sha256, buf);
  console.log(`[control-plane] backfilled skill package ${sha256} into the package store`);
  return true;
}

/** Copy every registered package that is on the local volume but missing from the configured store. */
export async function backfillMissingSkillPackages(state: FactoryState): Promise<number> {
  if (!process.env.FACTORY_SKILL_PACKAGES_URI) return 0;
  const registry = skillRegistry(state);
  let n = 0;
  for (const id of registry.ids()) {
    for (const rec of registry.versions(id)) {
      if (!rec.packageHash) continue;
      try {
        if (await ensurePackageInStore(state, rec.packageHash)) n++;
      } catch (err) {
        console.warn(
          `[control-plane] could not backfill skill package ${rec.packageHash} for ${id}@${rec.version}:`,
          err instanceof Error ? err.message : err,
        );
      }
    }
  }
  if (n) console.log(`[control-plane] backfilled ${n} skill package(s) into the package store`);
  return n;
}

/** Opens the registry at `dir` (or the default data directory) and loads it into memory. Call once at start. */
export function loadSkills(state: FactoryState, dir: string | undefined = defaultSkillsDir()): SkillRegistry {
  const registry = new SkillRegistry(dir, warnFromControlPlane);
  registries.set(state, registry);
  // Adoption requests and revocations sit beside the skills (R1: the control plane's backed-up volume).
  adoptionStores.set(state, new AdoptionStore(dir ? join(dirname(dir), 'skill-adoptions') : undefined, warnFromControlPlane));
  defaultSkillsStores.set(state, new DefaultSkillsStore(dir ? join(dirname(dir), 'skill-defaults.json') : undefined, warnFromControlPlane));
  const pkgDir = localSkillPackagesDir(dir);
  localPackageDirs.set(state, pkgDir);
  if (!state.skillPackages && !packageStores.has(state)) {
    // Honor FACTORY_SKILL_PACKAGES_URI so a registry load (register, helper wakes, admission)
    // cannot pin a LocalSkillPackageStore and skip the object store (A21).
    packageStores.set(state, openSkillPackageStore(pkgDir));
  }
  return registry;
}

/** The adoption requests, rejections and revocations (SK3, SK6); loaded with the registry. */
export function adoptionStore(state: FactoryState): AdoptionStore {
  skillRegistry(state);
  return adoptionStores.get(state)!;
}

/** The default skills catalog (SK3, CF6, GAP-216); loaded with the registry. */
export function defaultSkillsStore(state: FactoryState): DefaultSkillsStore {
  skillRegistry(state);
  return defaultSkillsStores.get(state)!;
}

/** Returns the active default skills that are approved, unretired, and publicly adoptable. */
export function activeDefaultSkills(state: FactoryState): DefaultSkillEntry[] {
  const store = defaultSkillsStore(state);
  const registry = skillRegistry(state);
  return store.get().skills.filter((s) => {
    const rec = registry.get(s.id, s.version);
    return !!rec && !rec.retired && rec.status === 'approved' && canAdopt(registry, '__default__', s.id, s.version).ok;
  });
}

/** The loaded registry; loaded from the default data directory on first use if `loadSkills` was not called. */
export function skillRegistry(state: FactoryState): SkillRegistry {
  return registries.get(state) ?? loadSkills(state);
}

const packageStores = new WeakMap<FactoryState, SkillPackageStore>();
/** Content-addressed immutable skill package store (A4, A21, S3). */
export function skillPackageStore(state: FactoryState): SkillPackageStore {
  if (state.skillPackages) return state.skillPackages;
  let store = packageStores.get(state);
  if (!store) {
    store = openSkillPackageStore(localPackageDirs.get(state) ?? defaultSkillPackagesDir());
    packageStores.set(state, store);
  }
  return store;
}

/** SK1, SK6: a version an agent may adopt. Only approved, unretired versions; anything else is undefined. */
export function approvedSkill(state: FactoryState, id: string, version: string): SkillVersionRecord | undefined {
  const rec = skillRegistry(state).get(id, version);
  return rec?.status === 'approved' && !rec.retired ? rec : undefined;
}

function callerGroupRoles(state: FactoryState, actor: string, groupId?: string): readonly string[] {
  if (!groupId || !state.groups) return [];
  const g = state.groups.getGroup(groupId);
  if (!g) return [];
  const candidates = new Set<string>([actor.toLowerCase()]);
  if (state.principals) {
    try {
      candidates.add(normalizeActorToPrincipal(actor, state.principals).toLowerCase());
    } catch {
      // keep raw lowercased actor
    }
  }
  if (g.members.some((m) => candidates.has(m.toLowerCase()))) {
    return g.roles;
  }
  return [];
}

/**
 * Authority actors for an agent (`D26`, `S3`):
 * - `team` agents -> `[accountableLead]` (if present)
 * - `personal` agents -> `ownersOf(state, agentId)`
 */
export function agentAuthorityActors(state: FactoryState, agentId: string): string[] {
  const rec = findAgentRecord(state, agentId);
  const kind = rec ? effectiveAgentKind(rec) : agentKindOf(state, agentId);
  if (kind === 'team') {
    const lead = accountableLeadOf(state, agentId, rec);
    return lead ? [lead] : [];
  }
  return ownersOf(state, agentId);
}

/**
 * Resolves the authoritative `content-owner` of a skill (`D10`, `D26`, `S3`):
 * - When `state.grants` is configured: fails closed (`null`) if stores are unhealthy; returns active `content-owner`
 *   grant subject when any `content-owner` grant exists on `skill:<id>` (so `pending-revoked` yields `null`), else
 *   normalizes legacy `rec.owner ?? rec.registeredBy`.
 * - When `state.grants` is absent: returns `undefined` so `canAdopt` falls back to `rec.owner ?? rec.registeredBy`.
 */
export function resolveSkillContentOwner(
  state: FactoryState,
  skillId: string,
  rec?: SkillVersionRecord,
): string | null | undefined {
  if (!state.grants) return undefined;
  if (!state.grants.healthy) return null;
  if (state.principals && !state.principals.healthy) return null;
  const ownerGrants = state.grants
    .list({
      scopeKind: 'skill',
      scopeId: skillId.toLowerCase(),
      includeExpired: true,
    })
    .filter((g) => g.role === 'content-owner');
  if (ownerGrants.length > 0) {
    return state.grants.activeContentOwnerOf({ kind: 'skill', id: skillId }) ?? null;
  }
  const fallbackRec = rec ?? skillRegistry(state).versions(skillId)[0];
  const rawOwner = fallbackRec ? (fallbackRec.owner ?? fallbackRec.registeredBy) : undefined;
  if (!rawOwner) return undefined;
  try {
    return normalizeActorToPrincipal(rawOwner, state.principals);
  } catch {
    return rawOwner.toLowerCase();
  }
}

export function adoptContextForAgent(
  state: FactoryState,
  agentId: string,
  authorityActorsOverride?: string[],
): AdoptContext {
  const rawActors = authorityActorsOverride ?? agentAuthorityActors(state, agentId);
  const normalizedActors = state.principals
    ? rawActors.map((a) => {
        try {
          return normalizeActorToPrincipal(a, state.principals);
        } catch {
          return a;
        }
      })
    : rawActors;
  const allActorRefs = [...new Set([...rawActors, ...normalizedActors])];
  const userGroups = state.groups
    ? allActorRefs.flatMap((o) =>
        state.groups!.getUserRoles(o).length > 0 ? state.groups!.listUserGroups(o).map((g) => g.id) : [],
      )
    : [];
  // A removed agent's configuration history is not something a new agent of the same id already has.
  const current = state.agents.has(agentId) ? state.configs?.current(agentId)?.skills : undefined;
  return {
    agentOwners: normalizedActors,
    userGroups: [...new Set(userGroups)],
    ...(current?.length ? { current } : {}),
    ...(state.grants
      ? {
          resolveSkillOwner: (skillId: string, rec: SkillVersionRecord) =>
            resolveSkillContentOwner(state, skillId, rec),
        }
      : {}),
  };
}

function enrichSkillSummaryOwner(state: FactoryState, summary: SkillSummary): SkillSummary {
  if (!state.grants) return summary;
  const resolved = resolveSkillContentOwner(state, summary.id);
  if (resolved === undefined) return summary;
  return {
    ...summary,
    userOwner: resolved ?? undefined,
  };
}

/** Ledger key for a skill version: the ledger is keyed by agent, so skills are `skill:<id>@<version>`. */
function ledgerKey(id: unknown, version?: unknown): string {
  const safeId = typeof id === 'string' && SKILL_ID.test(id) && id.length <= 64 ? id : '(invalid)';
  const safeVersion = typeof version === 'string' && SEMVER.test(version) && version.length <= 64 ? `@${version}` : '';
  return `skill:${safeId}${safeVersion}`;
}

export type SkillPackageRegisterResult =
  | { ok: true; status: 201; record: SkillVersionRecord & { packageHash: string } }
  | { ok: false; status: number; body: Record<string, unknown> };

/**
 * SK1: register a skill package (the same intake as `POST /api/v1/registry/skills` with `application/gzip`).
 * Does not approve the version and does not adopt it onto any agent.
 */
export async function registerSkillPackageBuffer(
  state: FactoryState,
  principal: Principal,
  buffer: Buffer,
  opts: { verifiedRequester?: string } = {},
): Promise<SkillPackageRegisterResult> {
  const registry = skillRegistry(state);
  const now = new Date().toISOString();
  const isAgent = principal.actor.startsWith('agent:') || principal.actor.startsWith('token:agent:');
  const verifiedRequester = opts.verifiedRequester;
  const rawContentOwner = principal.onBehalfOf ?? (isAgent && verifiedRequester ? verifiedRequester : principal.actor);
  let contentOwner = rawContentOwner;
  if (state.principals || state.grants) {
    try {
      const normalized = normalizeActorToPrincipal(rawContentOwner, state.principals);
      if (normalized.startsWith('user:')) contentOwner = normalized;
    } catch {
      // keep rawContentOwner
    }
  }

  const checker = await checkerFor(state);
  if (!checker || !checker.supportsPackages) {
    return {
      ok: false,
      status: 501,
      body: {
        error: 'package_checks_unsupported',
        message: checker
          ? `the configured skill checker (${checker.name}) does not support package checks (A14)`
          : 'no skill checker is configured; package checks cannot run (A14)',
      },
    };
  }

  if (!buffer.length) {
    return { ok: false, status: 400, body: { error: 'empty_package', message: 'package body cannot be empty' } };
  }

  const validated = await validateSkillPackage(buffer);
  if (!validated.ok) {
    state.ledger.append({
      timestamp: now,
      agentId: ledgerKey(undefined, undefined),
      type: 'action',
      action: 'SKILL_REFUSED',
      actor: principal.actor,
      payloadSha256: payloadHash(validated.issues),
    });
    return {
      ok: false,
      status: 422,
      body: {
        error: 'package_invalid',
        message: 'the skill package is invalid (A1, A19)',
        reasons: validated.issues,
      },
    };
  }

  const manifest = validated.manifest;
  if (manifest.id === 'defaults') {
    return { ok: false, status: 400, body: { error: 'invalid_skill_id', message: "skill id 'defaults' is reserved" } };
  }

  const reasons: string[] = [];
  for (const i of skillDesignIssues(manifest, { gatekeeperEgressHeld: state.gatekeeperEgressHeldSecrets })) {
    reasons.push(`manifest.${i.path}: ${i.message}`);
  }
  if (reasons.length) {
    state.ledger.append({
      timestamp: now,
      agentId: ledgerKey(manifest.id, manifest.version),
      type: 'action',
      action: 'SKILL_REFUSED',
      actor: principal.actor,
      payloadSha256: payloadHash(reasons),
    });
    return {
      ok: false,
      status: 422,
      body: {
        error: 'skill_refused',
        id: manifest.id,
        version: manifest.version,
        message: `skill ${manifest.id}@${manifest.version} was not registered`,
        reasons,
      },
    };
  }

  const validateExisting = (existing: SkillVersionRecord[]): { ok: boolean; reason?: string } => {
    if (existing.length) {
      const first = existing[0];
      const skillOwner = first.owner ?? first.registeredBy;
      const effectiveActor = (isAgent && verifiedRequester) ? verifiedRequester : (principal.onBehalfOf ?? principal.actor);
      const effectivePrincipal: Principal = (isAgent && verifiedRequester)
        ? { actor: verifiedRequester, roles: (actorIsAdmin(state, verifiedRequester) ? ['admin'] : []) as Role[] }
        : principal;
      const groupRoles = callerGroupRoles(state, effectiveActor, first.groupId);
      const grantRes = effectiveGrantsForActor(state, effectivePrincipal.actor);
      const canAddVersion = authorize({
        principal: effectivePrincipal,
        privilege: 'skills.version.add',
        resource: {
          skillId: manifest.id,
          skillOwner,
          groupRoles,
          ...(grantRes.ok && grantRes.grants !== undefined ? { grants: grantRes.grants } : {}),
        },
      }).allowed;
      if (!canAddVersion) {
        return { ok: false, reason: `id: ${manifest.id} is owned by ${skillOwner}; new versions must come from the owner or an admin (A15)` };
      }
      const identity = (manifest as any).spec === 1 ? undefined : registry.identityIssue(manifest);
      if (identity) {
        return { ok: false, reason: `manifest.visibility: ${identity}` };
      }
      if (existing.every((v) => v.retired)) {
        return { ok: false, reason: `id: ${manifest.id} is retired; no new version can be registered (SK6), so give the skill a different id` };
      }
    }
    return { ok: true };
  };

  const preliminaryCheck = validateExisting(registry.versions(manifest.id));
  if (!preliminaryCheck.ok) {
    const refusalReasons = [preliminaryCheck.reason!];
    state.ledger.append({
      timestamp: now,
      agentId: ledgerKey(manifest.id, manifest.version),
      type: 'action',
      action: 'SKILL_REFUSED',
      actor: principal.actor,
      payloadSha256: payloadHash(refusalReasons),
    });
    return {
      ok: false,
      status: 422,
      body: {
        error: 'skill_refused',
        id: manifest.id,
        version: manifest.version,
        message: `skill ${manifest.id}@${manifest.version} was not registered`,
        reasons: refusalReasons,
      },
    };
  }

  const store = skillPackageStore(state);
  await store.put(validated.sha256, buffer);

  const existingVersions = registry.versions(manifest.id);
  const firstExisting = existingVersions[0];
  const recOwner = firstExisting ? (firstExisting.owner ?? firstExisting.registeredBy) : contentOwner;
  const recGroupId = firstExisting?.groupId;

  const rec: SkillVersionRecord = {
    id: manifest.id,
    version: manifest.version,
    packageHash: validated.sha256,
    repo: '',
    commit: validated.sha256,
    path: '.',
    manifest,
    status: 'pending',
    tests: 'pending-build',
    registeredBy: principal.actor,
    registeredAt: now,
    owner: recOwner,
    ...(recGroupId ? { groupId: recGroupId } : {}),
  };

  try {
    const saveResult = registry.saveIfAbsent(rec, validateExisting);
    if (!saveResult.saved) {
      const refusalReasons = [saveResult.reason!];
      state.ledger.append({
        timestamp: now,
        agentId: ledgerKey(manifest.id, manifest.version),
        type: 'action',
        action: 'SKILL_REFUSED',
        actor: principal.actor,
        payloadSha256: payloadHash(refusalReasons),
      });
      return {
        ok: false,
        status: 422,
        body: {
          error: 'skill_refused',
          id: manifest.id,
          version: manifest.version,
          message: `skill ${manifest.id}@${manifest.version} was not registered`,
          reasons: refusalReasons,
        },
      };
    }
  } catch (err) {
    console.warn(`[control-plane] failed to persist skill ${rec.id}@${rec.version}:`, err);
    return { ok: false, status: 500, body: { error: 'persist_failed', message: 'the skill record could not be written; nothing was registered' } };
  }

  if (!firstExisting && state.grants && state.grants.healthy) {
    let grantSubject = recOwner;
    try {
      grantSubject = normalizeActorToPrincipal(recOwner, state.principals);
    } catch {
      // leave grantSubject as recOwner
    }
    if (isValidUserPrincipalId(grantSubject)) {
      await state.grants
        .grant({
          subject: grantSubject,
          scope: { kind: 'skill', id: rec.id },
          role: 'content-owner',
          by: principal.actor,
          ...(principal.onBehalfOf ? { onBehalfOf: principal.onBehalfOf } : {}),
          granterIsAdmin: actorIsAdmin(state, principal.actor, principal.roles),
          initialSubmission: true,
          principals: state.principals,
        })
        .catch((err) => console.warn(`[control-plane] skill content-owner grant not seeded for ${rec.id}:`, err));
    }
  }

  state.ledger.append({
    timestamp: now,
    agentId: ledgerKey(rec.id, rec.version),
    type: 'action',
    action: 'SKILL_REGISTERED',
    actor: principal.actor,
    ...(principal.onBehalfOf ? { onBehalfOf: principal.onBehalfOf } : {}),
    ...(verifiedRequester ? { subject: verifiedRequester } : {}),
    commit: rec.commit,
    payloadSha256: validated.sha256,
  });

  const started = await startSkillChecks(state, rec.id, rec.version, principal.actor);
  return { ok: true, status: 201, record: { ...(started.record ?? rec), packageHash: validated.sha256 } };
}

async function register(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  // SK1: any authenticated user may register a skill; nothing is adoptable until an admin approves it.
  const principal = await requirePrivilege(req, res, state, 'skills.register');
  if (!principal) return;
  const registry = skillRegistry(state);
  const now = new Date().toISOString();
  const contentType = (req.headers['content-type'] ?? '').toLowerCase();
  const isJson = contentType.includes('application/json');
  const isGzip = contentType.includes('application/gzip') || contentType.includes('application/x-gzip');

  if (!isJson && !isGzip) {
    json(res, 415, {
      error: 'unsupported_media_type',
      message: 'skill registration accepts application/json (repository) or application/gzip (package)',
    });
    return;
  }

  if (isJson) {
    res.setHeader('Deprecation', 'true');
  }

  // A11, H4, D10, D12: An agent registers on behalf of its verified human requester; an admin acting on behalf of a
  // user (`X-Factory-Act-As` -> `principal.onBehalfOf`) attributes content ownership to that target user.
  const isAgent = principal.actor.startsWith('agent:') || principal.actor.startsWith('token:agent:');
  const verifiedRequester = requestRunRequester.get(req);
  const rawContentOwner = principal.onBehalfOf ?? (isAgent && verifiedRequester ? verifiedRequester : principal.actor);
  let contentOwner = rawContentOwner;
  if (state.principals || state.grants) {
    try {
      const normalized = normalizeActorToPrincipal(rawContentOwner, state.principals);
      if (normalized.startsWith('user:')) contentOwner = normalized;
    } catch {
      // keep rawContentOwner
    }
  }

  if (isGzip) {
    const checker = await checkerFor(state);
    if (!checker || !checker.supportsPackages) {
      json(res, 501, {
        error: 'package_checks_unsupported',
        message: checker
          ? `the configured skill checker (${checker.name}) does not support package checks (A14)`
          : 'no skill checker is configured; package checks cannot run (A14)',
      });
      return;
    }

    let buffer: Buffer;
    try {
      buffer = await readBufferBody(req, 5 * 1024 * 1024);
    } catch (err: any) {
      if (err?.status === 413) {
        res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({ error: 'payload_too_large', message: err.message }));
        return;
      }
      throw err;
    }

    const registered = await registerSkillPackageBuffer(state, principal, buffer, { verifiedRequester });
    if (!registered.ok) {
      json(res, registered.status, registered.body);
      return;
    }
    json(res, 201, registered.record);
    return;
  }

  const body = await readJson(req);
  const reasons: string[] = [];

  const repo = checkRepoUrl(body.repo);
  if (!repo) reasons.push('repo: must be an https git URL without embedded credentials');
  const path = checkSkillPath(body.path);
  if (!path) reasons.push('path: must be a relative folder inside the repository (no "..", no leading "/")');
  let commit = typeof body.commit === 'string' && FULL_SHA.test(body.commit) ? body.commit : undefined;
  let resolvedFrom: string | undefined;

  let raw: Record<string, unknown> | undefined;
  if (body.manifest === undefined || body.manifest === null) {
    // TSK-055: no manifest sent. The factory reads skill.yaml at the pin itself; a branch or tag is resolved to its SHA now.
    const ref = commit ? undefined : checkRefName(body.commit);
    if (!commit && !ref) reasons.push('commit: must be a full 40-character git SHA, or a branch or tag name that the factory resolves to one');
    if (repo && path && (commit || ref)) {
      const fetched = await fetchManifest(skillSourceFor(state), repo, path, commit, ref, warnFromControlPlane);
      reasons.push(...fetched.reasons);
      commit = fetched.commit;
      resolvedFrom = fetched.commit && ref ? ref : undefined;
      raw = fetched.raw;
    }
  } else {
    if (!commit) reasons.push('commit: must be a full 40-character lowercase git SHA when a manifest is sent (omit the manifest to register a branch or tag; the factory resolves it)');
    const rawManifest = body.manifest;
    raw = typeof rawManifest === 'object' && !Array.isArray(rawManifest) ? (rawManifest as Record<string, unknown>) : undefined;
    if (!raw) reasons.push('manifest: must be the parsed skill.yaml (an object), or omitted for the factory to read it');
  }
  let manifest: SkillManifest | undefined;
  if (raw) {
    const checked = validateSkillManifest(raw);
    if (!checked.ok) {
      for (const i of checked.issues) reasons.push(`manifest.${i.path}: ${i.message}`);
    } else {
      manifest = checked.manifest;
      if (manifest.id === 'defaults') {
        json(res, 400, { error: 'invalid_skill_id', message: "skill id 'defaults' is reserved" });
        return;
      }
      if (registry.get(manifest.id, manifest.version)) {
        reasons.push(`version: ${manifest.id}@${manifest.version} is already registered; versions are immutable, register a new version`);
      }
      // SK1: a skill is its source. A different repository or path is a different skill, never a new version of this one.
      const allExisting = registry.versions(manifest.id);
      const existing = allExisting[0];
      if (existing) {
        if (allExisting.some((v) => !v.repo || Boolean(v.packageHash))) {
          reasons.push(`id: ${manifest.id} is registered from a package; cannot mix repository and package versions for this id (A15)`);
        } else if (repo && path && (existing.repo !== repo || existing.path !== path)) {
          reasons.push(`id: ${manifest.id} is registered from ${existing.repo} (${existing.path}); a different repository or path is a different skill, so give it a different id`);
        } else {
          const skillOwner = existing.owner ?? existing.registeredBy;
          const effectiveActor = (isAgent && verifiedRequester) ? verifiedRequester : (principal.onBehalfOf ?? principal.actor);
          const effectivePrincipal: Principal = (isAgent && verifiedRequester)
            ? { actor: verifiedRequester, roles: (actorIsAdmin(state, verifiedRequester) ? ['admin'] : []) as Role[] }
            : principal;
          const groupRoles = callerGroupRoles(state, effectiveActor, existing.groupId);
          const grantRes = effectiveGrantsForActor(state, effectivePrincipal.actor);
          const canAddVersion = authorize({
            principal: effectivePrincipal,
            privilege: 'skills.version.add',
            resource: {
              skillId: manifest.id,
              skillOwner,
              groupRoles,
              ...(grantRes.ok && grantRes.grants !== undefined ? { grants: grantRes.grants } : {}),
            },
          }).allowed;
          if (!canAddVersion) {
            reasons.push(`id: ${manifest.id} is owned by ${skillOwner}; new versions must come from the owner or an admin (A15)`);
          }
        }
      }
      for (const i of skillDesignIssues(manifest, { gatekeeperEgressHeld: state.gatekeeperEgressHeldSecrets })) {
        reasons.push(`manifest.${i.path}: ${i.message}`);
      }
      // SK1: visibility and owner never change for a skill; a retired skill takes no new version (SK6).
      const identity = registry.identityIssue(manifest);
      if (identity) reasons.push(`manifest.visibility: ${identity}`);
      const known = registry.versions(manifest.id);
      if (known.length && known.every((v) => v.retired)) {
        reasons.push(`id: ${manifest.id} is retired; no new version can be registered (SK6), so give the skill a different id`);
      }
      // SK1: a private skill names an agent that exists, and only an admin or an owner of that agent may register it.
      if (manifest.visibility === 'private' && manifest.owner) {
        if (!state.agents.has(manifest.owner)) {
          reasons.push(`manifest.owner: agent ${manifest.owner} is not registered`);
        } else {
          const grantRes = effectiveGrantsForActor(state, principal.actor);
          if (
            !authorize({
              principal,
              privilege: 'skills.adopt.request',
              resource: {
                agentId: manifest.owner,
                agentKind: agentKindOf(state, manifest.owner),
                owners: ownersOf(state, manifest.owner),
                ...(explicitOwnerOf(state, manifest.owner) ? { explicitOwner: explicitOwnerOf(state, manifest.owner) } : {}),
                ...(grantRes.ok && grantRes.grants !== undefined ? { grants: grantRes.grants } : {}),
              },
            }).allowed
          ) {
            reasons.push(`manifest.owner: only an admin or an owner of ${manifest.owner} may register a skill private to it`);
          }
        }
      }
    }
  }

  if (reasons.length || !manifest || !repo || !commit || !path) {
    state.ledger.append({
      timestamp: now,
      agentId: ledgerKey(raw?.id, raw?.version),
      type: 'action',
      action: 'SKILL_REFUSED',
      actor: principal.actor,
      ...(commit ? { commit } : {}),
      payloadSha256: payloadHash(reasons),
    });
    json(res, 422, { error: 'skill_refused', reasons });
    return;
  }

  const existingRepoVersions = registry.versions(manifest.id);
  const firstExistingRepo = existingRepoVersions[0];
  const recRepoOwner = firstExistingRepo ? (firstExistingRepo.owner ?? firstExistingRepo.registeredBy) : contentOwner;
  const recRepoGroupId = firstExistingRepo?.groupId;

  const rec: SkillVersionRecord = {
    id: manifest.id,
    version: manifest.version,
    repo,
    path,
    commit,
    manifest,
    status: 'pending',
    tests: 'pending-build',
    registeredBy: principal.actor,
    registeredAt: now,
    owner: recRepoOwner,
    ...(recRepoGroupId ? { groupId: recRepoGroupId } : {}),
  };
  try {
    const saved = registry.saveIfAbsent(rec);
    if (!saved) {
      state.ledger.append({
        timestamp: now,
        agentId: ledgerKey(rec.id, rec.version),
        type: 'action',
        action: 'SKILL_REFUSED',
        actor: principal.actor,
        ...(commit ? { commit } : {}),
        payloadSha256: payloadHash([`version: ${rec.id}@${rec.version} is already registered; versions are immutable, register a new version`]),
      });
      json(res, 422, {
        error: 'skill_refused',
        reasons: [`version: ${rec.id}@${rec.version} is already registered; versions are immutable, register a new version`],
      });
      return;
    }
  } catch (err) {
    console.warn(`[control-plane] failed to persist skill ${rec.id}@${rec.version}:`, err);
    json(res, 500, { error: 'persist_failed', message: 'the skill record could not be written; nothing was registered' });
    return;
  }
  if (!firstExistingRepo && state.grants && state.grants.healthy) {
    let grantSubject = recRepoOwner;
    try {
      grantSubject = normalizeActorToPrincipal(recRepoOwner, state.principals);
    } catch {
      // leave grantSubject as recRepoOwner
    }
    if (isValidUserPrincipalId(grantSubject)) {
      await state.grants
        .grant({
          subject: grantSubject,
          scope: { kind: 'skill', id: rec.id },
          role: 'content-owner',
          by: principal.actor,
          ...(principal.onBehalfOf ? { onBehalfOf: principal.onBehalfOf } : {}),
          granterIsAdmin: actorIsAdmin(state, principal.actor, principal.roles),
          initialSubmission: true,
          principals: state.principals,
        })
        .catch((err) => console.warn(`[control-plane] skill content-owner grant not seeded for ${rec.id}:`, err));
    }
  }
  state.ledger.append({
    timestamp: now,
    agentId: ledgerKey(rec.id, rec.version),
    type: 'action',
    action: 'SKILL_REGISTERED',
    actor: principal.actor,
    ...(principal.onBehalfOf ? { onBehalfOf: principal.onBehalfOf } : {}),
    commit,
    payloadSha256: payloadHash(manifest),
  });
  // SK1: registering a version starts the factory's checks on its code; approval waits for them.
  const started = await startSkillChecks(state, rec.id, rec.version, principal.actor);
  json(res, 201, { ...(started.record ?? rec), ...(resolvedFrom ? { resolvedFrom } : {}) });
}

/** The source registration reads `skill.yaml` from: `state.skillSource`, else git with the factory's source token. */
const defaultSources = new WeakMap<FactoryState, SkillSource>();
function skillSourceFor(state: FactoryState): SkillSource {
  if (state.skillSource) return state.skillSource;
  let source = defaultSources.get(state);
  if (!source) defaultSources.set(state, (source = gitSkillSource()));
  return source;
}

async function decide(
  state: FactoryState,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  id: string,
  version: string,
  decision: 'approve' | 'reject',
): Promise<void> {
  // CF5: a public skill version is decided by an admin (`skills.decide`). A private version is also decided by an owner of
  // its owner agent (`skills.decide.private`, agent-scoped), who may approve it or turn down one that is pending; revoking a
  // version that is already approved, and every decision on a skill that is not private to an agent, stays an admin's.
  // An unknown version asks for the admin privilege first, so nothing is revealed to a caller who could decide nothing.
  const identified = await identify(req, state);
  if (!identified.ok) {
    json(res, 401, { error: 'unauthorized' });
    return;
  }
  const principal = identified.principal;
  const grantRes = effectiveGrantsForActor(state, principal.actor);
  if (!grantRes.ok) {
    json(res, 503, { error: grantRes.error });
    return;
  }
  const registry = skillRegistry(state);
  // S4, D27: admitting a skill version is content admission, which the approver role holds through `content.admit`.
  const decideResource = grantRes.grants !== undefined ? { resource: { grants: grantRes.grants } } : {};
  const admitOrDecide = () => {
    const gate = authorize({ principal, privilege: 'content.admit', ...decideResource });
    return gate.allowed ? gate : authorize({ principal, privilege: 'skills.decide', ...decideResource });
  };
  const authorizeFor = (r: SkillVersionRecord | undefined) => {
    const owner = r ? ownerOf(r) : undefined;
    const ownerScoped = !!r && visibilityOf(r) === 'private' && !!owner && r.status === 'pending';
    return ownerScoped
      ? authorize({
          principal,
          privilege: 'skills.decide.private',
          resource: {
            agentId: owner!,
            agentKind: agentKindOf(state, owner!),
            owners: ownersOf(state, owner!),
            ...(explicitOwnerOf(state, owner!) ? { explicitOwner: explicitOwnerOf(state, owner!) } : {}),
            ...(grantRes.grants !== undefined ? { grants: grantRes.grants } : {}),
          },
        })
      : admitOrDecide();
  };
  const firstRec = registry.get(id, version);
  const first = authorizeFor(firstRec);
  if (!first.allowed) {
    const firstOwner = firstRec ? ownerOf(firstRec) : undefined;
    const ownerScoped = !!firstRec && visibilityOf(firstRec) === 'private' && !!firstOwner && firstRec.status === 'pending';
    json(res, 403, {
      error: 'forbidden',
      required: first.required,
      requiredRole: requiredRoleForPrivilege(
        ownerScoped ? 'skills.decide.private' : 'skills.decide',
        ownerScoped && firstOwner ? { agentId: firstOwner, agentKind: agentKindOf(state, firstOwner) } : undefined,
        first.required,
      ),
    });
    return;
  }
  const body = await readJson(req);
  if (body.reason !== undefined && (typeof body.reason !== 'string' || body.reason.length > 2000)) {
    json(res, 400, { error: 'invalid_reason', message: 'reason must be a string of at most 2000 characters' });
    return;
  }
  // The body took time to arrive: read the version again and decide again, so a decision made meanwhile (an admin's
  // rejection, a failed check) is the one this request is judged against. Nothing yields between here and the save.
  const rec = registry.get(id, version);
  const again = authorizeFor(rec);
  if (!again.allowed) {
    const recOwner = rec ? ownerOf(rec) : undefined;
    const ownerScoped = !!rec && visibilityOf(rec) === 'private' && !!recOwner && rec.status === 'pending';
    json(res, 403, {
      error: 'forbidden',
      required: again.required,
      requiredRole: requiredRoleForPrivilege(
        ownerScoped ? 'skills.decide.private' : 'skills.decide',
        ownerScoped && recOwner ? { agentId: recOwner, agentKind: agentKindOf(state, recOwner) } : undefined,
        again.required,
      ),
    });
    return;
  }
  if (!rec) {
    json(res, 404, { error: 'not_found', id, version });
    return;
  }
  const status: SkillStatus = decision === 'approve' ? 'approved' : 'rejected';
  if (decision === 'approve' && (rec.retired || isRetiring(state, id))) {
    json(res, 409, { error: 'skill_retired', id, version, message: 'a retired skill takes no new approved version (SK6)' });
    return;
  }
  // SK1: like a pull request, a version is approved only after the factory's checks on its code have passed.
  if (decision === 'approve' && rec.tests !== 'passed') {
    json(res, 409, {
      error: rec.tests === 'failed' ? 'checks_failed' : 'checks_pending',
      id,
      version,
      tests: rec.tests,
      ...(rec.checks?.failures ? { failures: rec.checks.failures } : {}),
      message: 'a skill version can be approved only after the factory has built it, run its tests and checked its code',
    });
    return;
  }
  if (rec.status === status) {
    json(res, 409, { error: `already_${status}`, id, version });
    return;
  }
  // SK1 revocation: an approved version in use cannot be revoked until every agent using it is redeployed without it.
  // An admin override (force) revokes now and pauses each of those agents until they are redeployed without it.
  const revoking = decision === 'reject' && rec.status === 'approved';
  const users = revoking ? skillUsers(state, id, version) : [];
  if (users.length && body.force !== true) {
    json(res, 409, {
      error: 'skill_in_use',
      id,
      version,
      agents: users,
      message: 'redeploy these agents without this skill version first, or revoke with "force": true to pause them until they are',
    });
    return;
  }
  const paused: string[] = [];
  for (const agentId of users) {
    if (await pauseForSkill(state, agentId, id, principal.actor)) paused.push(agentId);
  }
  const now = new Date().toISOString();
  const next: SkillVersionRecord = { ...rec, status, decidedBy: principal.actor, decidedAt: now };
  if (revoking) next.revoked = true;
  else delete next.revoked;
  if (typeof body.reason === 'string' && body.reason.trim()) next.reason = body.reason.trim();
  else delete next.reason;
  try {
    registry.save(next);
  } catch (err) {
    console.warn(`[control-plane] failed to persist skill decision ${id}@${version}:`, err);
    json(res, 500, { error: 'persist_failed', message: 'the decision could not be written; nothing changed' });
    return;
  }
  if (decision === 'reject') {
    const defStore = defaultSkillsStore(state);
    if (defStore.removeSkill(id, principal.actor, version)) {
      state.ledger.append({
        timestamp: new Date().toISOString(),
        agentId: 'factory',
        type: 'action',
        action: 'DEFAULT_SKILLS_SET',
        actor: principal.actor,
        payloadSha256: payloadHash({ skills: defStore.get().skills, reason: `skill ${id}@${version} ${revoking ? 'revoked' : 'rejected'}` }),
      });
    }
  }
  state.ledger.append({
    timestamp: now,
    agentId: ledgerKey(id, version),
    type: 'action',
    action: decision === 'approve' ? 'SKILL_APPROVED' : revoking ? (users.length ? 'SKILL_REVOKED_FORCED' : 'SKILL_REVOKED') : 'SKILL_REJECTED',
    actor: principal.actor,
    commit: rec.commit,
    ...(next.reason ? { payloadSha256: payloadHash(next.reason) } : {}),
  });
  // SK6: a forced revocation takes the skill out of the agents that ran it and redeploys them without it, which resumes them.
  const removedFrom: string[] = [];
  for (const agentId of users) {
    if (await stripSkill(state, agentId, id, principal.actor, `skill ${id}@${version} revoked`)) removedFrom.push(agentId);
    triggerApply(state, agentId, principal.actor, `skill ${id}@${version} revoked`);
  }
  // SK3: approving a version of a private skill adopts it for its owner agent in the same change (unless revoked).
  const auto = decision === 'approve' ? await autoAdoptPrivate(state, next, principal) : undefined;
  json(res, 200, { ...(users.length ? { ...next, paused, removedFrom } : next), ...(auto ? { adopted: auto.adopted, ...(auto.failed ? { adoptionFailed: auto.failed } : {}) } : {}) });
}

/**
 * SK1: record the outcome of the factory's checks on a version's code (build, tests, design rules). Called by the build
 * step (TSK-054). Ledgered as SKILL_CHECKS_PASSED or SKILL_CHECKS_FAILED; failures are short reasons, never code.
 */
export function recordSkillChecks(
  state: FactoryState,
  id: string,
  version: string,
  outcome: { passed: boolean; failures?: string[]; run?: string },
): SkillVersionRecord | undefined {
  const registry = skillRegistry(state);
  const rec = registry.get(id, version);
  if (!rec) return undefined;
  // A run an admin has since superseded with a re-run reports nothing: only the latest run decides.
  if (outcome.run !== undefined && rec.checkRun?.id !== outcome.run) return undefined;
  const at = new Date().toISOString();
  const failures = (outcome.failures ?? []).map(cleanFailure).filter(Boolean).slice(0, 50);
  const next: SkillVersionRecord = {
    ...rec,
    tests: outcome.passed ? 'passed' : 'failed',
    checks: { at, ...(outcome.run ? { run: outcome.run } : {}), ...(outcome.passed || !failures.length ? {} : { failures }) },
  };
  delete next.checkRun;
  registry.save(next);
  state.ledger.append({
    timestamp: at,
    agentId: ledgerKey(id, version),
    type: 'action',
    action: outcome.passed ? 'SKILL_CHECKS_PASSED' : 'SKILL_CHECKS_FAILED',
    actor: 'factory:admission',
    commit: rec.commit,
    ...(failures.length ? { payloadSha256: payloadHash(failures) } : {}),
  });
  return next;
}

const envCheckers = new WeakMap<FactoryState, Promise<SkillChecker | undefined>>();

/** `state.skillChecker` when set (null: none), else the deployment's checker from the environment, chosen once. */
async function checkerFor(state: FactoryState): Promise<SkillChecker | undefined> {
  if (state.skillChecker !== undefined) return state.skillChecker ?? undefined;
  let checker = envCheckers.get(state);
  if (!checker) {
    checker = skillCheckerFromEnv(process.env, { packageStore: skillPackageStore(state) }).catch((err) => {
      console.warn('[control-plane] skill checker unavailable; skill checks are off:', err);
      return undefined;
    });
    envCheckers.set(state, checker);
  }
  return checker;
}

/** The deployment's test stage for a package that is not registered (a Skill Builder dry run), when it has one. */
export async function packageTester(state: FactoryState): Promise<{ start: NonNullable<SkillChecker['dryRun']>; result: SkillChecker['result'] } | undefined> {
  const checker = await checkerFor(state);
  return checker?.dryRun ? { start: checker.dryRun.bind(checker), result: checker.result.bind(checker) } : undefined;
}

/** Waits for a run in the background (the checker polls its build service, never an API request) and records it. */
function watchSkillChecks(state: FactoryState, checker: SkillChecker, id: string, version: string, runId: string): void {
  void checker
    .result(runId, skillRegistry(state).get(id, version)?.manifest)
    .catch((err): SkillCheckOutcome => ({ passed: false, failures: [`checks: the check run could not be followed (${err instanceof Error ? err.message : String(err)})`] }))
    .then((outcome) => recordSkillChecks(state, id, version, { ...outcome, run: runId }))
    .catch((err) => console.warn(`[control-plane] failed to record skill checks for ${id}@${version}:`, err));
}

export type StartChecksResult = {
  record?: SkillVersionRecord;
  error?: 'not_found' | 'already_approved' | 'checker_not_configured' | 'start_failed';
  message?: string;
};

/**
 * SK1: starts the factory's checks on a version's code (at registration, or an admin re-run). The version goes back to
 * `pending-build` with the new run; its outcome is recorded by `recordSkillChecks` when the run ends. An approved
 * version's checks are settled and are not re-run.
 */
export async function startSkillChecks(state: FactoryState, id: string, version: string, actor: string): Promise<StartChecksResult> {
  const registry = skillRegistry(state);
  const rec = registry.get(id, version);
  if (!rec) return { error: 'not_found' };
  if (rec.status === 'approved') return { record: rec, error: 'already_approved', message: 'an approved version has passed its checks; they are not re-run' };
  if (rec.packageHash) {
    try {
      await ensurePackageInStore(state, rec.packageHash);
    } catch (err) {
      console.warn(
        `[control-plane] could not backfill skill package ${rec.packageHash} for ${id}@${version} before checks:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  const checker = await checkerFor(state);
  if (!checker) {
    return { record: rec, error: 'checker_not_configured', message: 'no skill checker is configured (FACTORY_SKILL_CHECKER); the version stays pending-build' };
  }
  let runId: string;
  try {
    runId = await checker.start({ id, version, repo: rec.repo, path: rec.path, commit: rec.commit, packageHash: rec.packageHash, manifest: rec.manifest });
  } catch (err) {
    const message = `the check run could not be started: ${err instanceof Error ? err.message : String(err)}`;
    console.warn(`[control-plane] skill checks for ${id}@${version}: ${message}`);
    return { record: rec, error: 'start_failed', message };
  }
  const latest = registry.get(id, version) ?? rec;
  if (latest.status === 'approved') return { record: latest, error: 'already_approved', message: 'the version was approved while its checks started' };
  const startedAt = new Date().toISOString();
  const next: SkillVersionRecord = { ...latest, tests: 'pending-build', checkRun: { id: runId, checker: checker.name, startedAt, startedBy: actor } };
  delete next.checks;
  registry.save(next);
  state.ledger.append({
    timestamp: startedAt,
    agentId: ledgerKey(id, version),
    type: 'action',
    action: 'SKILL_CHECKS_STARTED',
    actor,
    commit: rec.commit,
  });
  watchSkillChecks(state, checker, id, version, runId);
  return { record: next };
}

/**
 * Follows the runs a previous control plane started and did not see end (a deploy or restart during a check). Runs of
 * another checker, or none, stay pending until an admin re-runs them. Returns how many it follows.
 */
export async function resumeSkillChecks(state: FactoryState): Promise<number> {
  const checker = await checkerFor(state);
  if (!checker) return 0;
  const registry = skillRegistry(state);
  let n = 0;
  for (const id of registry.ids()) {
    for (const rec of registry.versions(id)) {
      if (rec.tests !== 'pending-build' || rec.checkRun?.checker !== checker.name) continue;
      watchSkillChecks(state, checker, id, rec.version, rec.checkRun.id);
      n++;
    }
  }
  return n;
}

async function rerunChecks(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, id: string, version: string): Promise<void> {
  const principal = await requirePrivilege(req, res, state, 'skills.checks.run');
  if (!principal) return;
  const out = await startSkillChecks(state, id, version, principal.actor);
  if (out.error === 'not_found') return json(res, 404, { error: 'not_found', id, version });
  if (out.error === 'already_approved') return json(res, 409, { error: 'already_approved', id, version, message: out.message });
  if (out.error === 'checker_not_configured') return json(res, 501, { error: 'checker_not_configured', id, version, message: out.message });
  if (out.error === 'start_failed') return json(res, 502, { error: 'start_failed', id, version, message: out.message });
  json(res, 202, out.record);
}

/**
 * Which agents' deployed configuration uses a skill version (SK1 revocation, SK3, SK4). By default the configuration
 * store answers (`configStoreSkillUsage`); `setSkillUsage` replaces it (tests, or a later source of deployed state).
 */
const usage = new WeakMap<FactoryState, (id: string, version: string) => string[]>();
export function setSkillUsage(state: FactoryState, fn: (id: string, version: string) => string[]): void {
  usage.set(state, fn);
}

/**
 * SK1, SK3, SK4: the agents that run a skill: those whose configuration pins it (what should run) and those whose
 * deployed image contains it (what does run), at `version` or at any version. A skill is in use until both are clear,
 * so removing it from a configuration does not free it until the agent has been redeployed without it.
 */
export function skillRunners(state: FactoryState, id: string, version?: string): string[] {
  const out = new Set<string>();
  const store = state.configs;
  for (const agentId of store?.agentIds() ?? []) {
    if (store?.current(agentId)?.skills.some((s) => s.id === id && (!version || s.version === version))) out.add(agentId);
  }
  for (const [agentId, agent] of state.agents) {
    if (agent.deployedSkills?.some((s) => s.id === id && (!version || s.version === version))) out.add(agentId);
  }
  return [...out].sort();
}

/** The default usage source: `skillRunners`. */
export function configStoreSkillUsage(state: FactoryState): (id: string, version: string) => string[] {
  return (id, version) => skillRunners(state, id, version);
}

function skillUsers(state: FactoryState, id: string, version: string): string[] {
  return (usage.get(state) ?? configStoreSkillUsage(state))(id, version);
}

// ---- Adoption (SK3, SK6, SK7) ------------------------------------------------------------------------------------

/**
 * One adoption change per agent at a time: it reads the configuration, then writes the next version. The lock, and the
 * set of skills being retired, live in this process: the control plane is one process (as its registry, ledger and
 * stores are), and a second replica would not see them.
 */
const agentLocks = new WeakMap<FactoryState, Map<string, Promise<unknown>>>();
function withAgentLock<T>(state: FactoryState, agentId: string, fn: () => Promise<T>): Promise<T> {
  let locks = agentLocks.get(state);
  if (!locks) agentLocks.set(state, (locks = new Map()));
  const run = (locks.get(agentId) ?? Promise.resolve()).then(fn, fn);
  locks.set(agentId, run.catch(() => undefined));
  return run;
}

/** Ledger row for an adoption event: keyed by the agent, with the skill version as the request id (as skills are keyed). */
function ledgerAdoption(state: FactoryState, agentId: string, action: string, actor: string, skillId: string, version: string, reason?: string, commit?: string): void {
  state.ledger.append({
    timestamp: new Date().toISOString(),
    agentId,
    type: 'action',
    action,
    actor,
    requestId: `skill:${skillId}@${version}`,
    ...(commit ? { commit } : {}),
    ...(reason ? { payloadSha256: payloadHash(reason) } : {}),
  });
}

type SkillsWrite = { ok: true; created: boolean; version: number; hash: string } | { ok: false; error: string };

/**
 * Writes the agent's next configuration version with `skills`, and ledgers it (SK3). Raises nothing: a store that is
 * missing or fails is reported, so the caller can leave its request in place and say so. Call inside `withAgentLock`.
 */
async function writeSkills(
  state: FactoryState,
  agentId: string,
  skills: ConfigSkill[],
  meta: { actor: string; reason: string; provenance?: import('@beercanlabs/factory-registrar').SkillAdoptionProvenance[] },
): Promise<SkillsWrite> {
  const store = state.configs;
  if (!store) return { ok: false, error: 'config_store_unavailable' };
  try {
    const sorted = [...skills].sort((a, b) => a.id.localeCompare(b.id));
    const { record, created } = await store.put({ ...configOf(state, agentId), skills: sorted }, { updatedBy: meta.actor, reason: meta.reason, replaces: ['skills'], ...(meta.provenance?.length ? { skillAdoptions: meta.provenance } : {}) });
    if (created) ledgerVersion(state, record, meta.actor);
    // Adopted skills can add or drop required connections; the credentials list must not stay cached (K5).
    // Imported at call time so skill writes do not load the credentials module during startup.
    try {
      const { invalidateCredentials } = await import('./credentials.js');
      invalidateCredentials(state);
    } catch (err) {
      console.error(`[control-plane] credential cache not cleared after skills change for ${agentId}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { ok: true, created, version: record.version, hash: record.hash };
  } catch (err) {
    console.error(`[control-plane] skills for ${agentId} not stored: ${err instanceof Error ? err.message : String(err)}`);
    state.ledger.append({ timestamp: new Date().toISOString(), agentId, type: 'action', action: 'CONFIG_VERSION_FAILED', actor: meta.actor });
    return { ok: false, error: 'adoption_not_stored' };
  }
}

const currentSkills = (state: FactoryState, agentId: string): ConfigSkill[] => state.configs?.current(agentId)?.skills ?? [];

/** What adopting a skill would add to an agent's access beyond its policy (SK3, E7), for the admin who decides. */
function accessAddedFor(state: FactoryState, agentId: string, rec: SkillVersionRecord): AccessAdded {
  const policy = state.policies.has(agentId) ? state.policies.get(agentId) : undefined;
  const r = rec.manifest.requires;
  return {
    routes: (r?.routes ?? []).filter((x) => !policy?.routes.includes(x)),
    models: (r?.models ?? []).filter((x) => !policy?.models?.includes(x)),
    credentials: (r?.credentials ?? []).map((c) => c.name),
    connections: (r?.connections ?? []).map((c) => c.provider),
  };
}

/** Skills a forced retire is working on: no new adoption may start for them, so the adopters it finds are the last. */
const retiring = new WeakMap<FactoryState, Set<string>>();
const isRetiring = (state: FactoryState, id: string): boolean => retiring.get(state)?.has(id) === true;

/** `canAdopt`, and also refuses a skill that is being retired (SK6). */
function adoptCheck(state: FactoryState, agentId: string, id: string, version: string): ReturnType<typeof canAdopt> {
  if (isRetiring(state, id)) return { ok: false, error: 'skill_retired', message: `skill ${id} is being retired (SK6)` };
  return canAdopt(skillRegistry(state), agentId, id, version, adoptContextForAgent(state, agentId));
}

const REFUSAL_STATUS = {
  not_found: 404,
  skill_private: 403,
  skill_retired: 409,
  skill_not_approved: 409,
} as const;

/**
 * SK6: pauses an agent because it runs a skill that is being revoked or retired, and remembers why, so that redeploying
 * it without the skill resumes it. An agent that was already paused (or isolated) by someone is left as it was, and is
 * not resumed by a skill change. Returns whether the agent is now paused.
 */
async function pauseForSkill(state: FactoryState, agentId: string, skillId: string, actor: string): Promise<boolean> {
  const agent = state.agents.get(agentId);
  const alreadyStopped = agent?.state === 'PAUSED' || agent?.state === 'ISOLATED';
  const out = await applyKillSwitch(state, agentId, 'PAUSE', actor);
  if (out.status !== 200) return false;
  if (agent && !alreadyStopped) {
    agent.pausedForSkill = skillId;
    registryOf(state).save(agent);
  }
  return true;
}

/**
 * S3b (D15, D26): on accept of a personal-agent ownership transfer, detaches every private skill on `agentId` whose
 * content-owner is the outgoing owner, so the new owner never inherits it. Public skills and other people's private
 * skills stay. Each removal is a new configuration version, ledgered; returns what was detached and what failed.
 */
export async function detachOwnerPrivateSkills(
  state: FactoryState,
  agentId: string,
  outgoingOwner: string,
  actor: string,
): Promise<{ detached: string[]; failed: string[] }> {
  const registry = skillRegistry(state);
  const detached: string[] = [];
  const failed: string[] = [];
  for (const k of currentSkills(state, agentId)) {
    const rec = registry.get(k.id, k.version) ?? registry.versions(k.id)[0];
    if (!rec || visibilityOf(rec) !== 'private') continue;
    if (resolveSkillContentOwner(state, k.id, rec) !== outgoingOwner) continue;
    const ok = await stripSkill(state, agentId, k.id, actor, `ownership transfer: detach ${outgoingOwner}'s private skill (D15, D26)`);
    (ok ? detached : failed).push(k.id);
  }
  return { detached, failed };
}

/** Removes a skill from an agent's configuration (a new version, ledgered). True when the agent no longer adopts it. */
async function stripSkill(state: FactoryState, agentId: string, skillId: string, actor: string, reason: string): Promise<boolean> {
  return withAgentLock(state, agentId, async () => {
    const skills = currentSkills(state, agentId);
    const adopted = skills.find((k) => k.id === skillId);
    if (!adopted) return true;
    const written = await writeSkills(state, agentId, skills.filter((k) => k.id !== skillId), { actor, reason });
    if (written.ok) ledgerAdoption(state, agentId, 'SKILL_ADOPTION_REMOVED', actor, skillId, adopted.version, reason);
    return written.ok;
  });
}

/**
 * SK3: a private skill's approved version is adopted for its owner agent in the same change, unless the owner's
 * adoption was revoked (SK6). The admin who approved the version is the adoption's approver; the row is marked
 * automatic. A failure never undoes the approval: it is ledgered and a request is left for an admin to approve.
 */
async function autoAdoptPrivate(state: FactoryState, rec: SkillVersionRecord, principal: Principal): Promise<{ adopted: string[]; failed?: string } | undefined> {
  const owner = ownerOf(rec);
  if (visibilityOf(rec) !== 'private' || !owner) return undefined;
  if (isRetiring(state, rec.id) || rec.retired) return { adopted: [] };
  const adoptions = adoptionStore(state);
  if (adoptions.blocksAutoAdopt(owner, rec.id)) return { adopted: [] };
  if (!state.agents.has(owner)) {
    ledgerAdoption(state, owner, 'SKILL_ADOPTION_FAILED', principal.actor, rec.id, rec.version, `owner agent ${owner} is not registered`, rec.commit);
    return { adopted: [], failed: 'owner_unknown' };
  }
  const result = await withAgentLock(state, owner, async () => {
    const skills = currentSkills(state, owner);
    if (skills.some((k) => k.id === rec.id && k.version === rec.version)) return { ok: true as const, created: false };
    const existing = skills.find((k) => k.id === rec.id);
    const holds = effectiveSkillHolds(rec.manifest, existing?.holds);
    const nextSkill: ConfigSkill = {
      id: rec.id,
      version: rec.version,
      ...(Object.keys(holds).length ? { holds } : {}),
    };
    const now = new Date().toISOString();
    return writeSkills(state, owner, [...skills.filter((k) => k.id !== rec.id), nextSkill], {
      actor: principal.actor,
      reason: `adopt private skill ${rec.id}@${rec.version}`,
      provenance: [{ id: rec.id, version: rec.version, requestedBy: rec.registeredBy, requestedAt: rec.registeredAt, approvedBy: principal.actor, approvedAt: now, auto: true }],
    });
  });
  if (result.ok) {
    if (result.created) {
      approveSkillActions(state, owner, rec.id, principal);
      ledgerAdoption(state, owner, 'SKILL_ADOPTED_PRIVATE', principal.actor, rec.id, rec.version, undefined, rec.commit);
      triggerApply(state, owner, principal.actor, `adopt private skill ${rec.id}@${rec.version}`);
    }
    return { adopted: result.created ? [owner] : [] };
  }
  ledgerAdoption(state, owner, 'SKILL_ADOPTION_FAILED', principal.actor, rec.id, rec.version, result.error, rec.commit);
  adoptions.request({
    agentId: owner,
    skillId: rec.id,
    version: rec.version,
    requestedBy: rec.registeredBy,
    reason: 'automatic adoption failed; approve to retry',
    accessAdded: accessAddedFor(state, owner, rec),
  });
  return { adopted: [], failed: result.error };
}

/** SK7, D26: who is looking. An admin sees every skill; anyone else sees public skills, their own private skills, and the private skills of agents they control. */
function viewerOf(state: FactoryState, principal: Principal): SkillViewer {
  const grantRes = effectiveGrantsForActor(state, principal.actor);
  const admin = authorize({
    principal,
    privilege: 'skills.decide',
    ...(grantRes.ok && grantRes.grants !== undefined ? { resource: { grants: grantRes.grants } } : {}),
  }).allowed;
  if (admin) return { admin, ownedAgents: [] };
  const effectiveActor = principal.onBehalfOf ?? principal.actor;
  let normActor = effectiveActor.toLowerCase();
  if (state.principals) {
    try {
      normActor = normalizeActorToPrincipal(effectiveActor, state.principals).toLowerCase();
    } catch {
      // keep raw lowercased actor
    }
  }
  const candidateIds = new Set<string>([...state.agents.keys(), ...(state.configs?.agentIds() ?? [])]);
  const ownedAgents = [...candidateIds].filter((id) =>
    agentAuthorityActors(state, id).some((o) => {
      const low = o.toLowerCase();
      if (low === effectiveActor.toLowerCase() || low === normActor) return true;
      if (state.principals) {
        try {
          return normalizeActorToPrincipal(o, state.principals).toLowerCase() === normActor;
        } catch {
          return false;
        }
      }
      return false;
    }),
  );
  return { admin, ownedAgents, actor: normActor };
}

function adoptersOf(state: FactoryState, id: string, version?: string) {
  return state.configs ? adopters(state.configs, adoptionStore(state), id, version) : [];
}

function reasonOf(res: http.ServerResponse, body: Record<string, unknown>): string | undefined | null {
  if (body.reason === undefined) return undefined;
  if (typeof body.reason !== 'string' || body.reason.length > 2000) {
    json(res, 400, { error: 'invalid_reason', message: 'reason must be a string of at most 2000 characters' });
    return null;
  }
  return body.reason.trim() || undefined;
}

/** #519: `redeploy` on an adoption request or approval. Omitted means the caller did not choose; a non-boolean is refused. */
function redeployFlag(body: Record<string, unknown>): boolean | undefined | 'invalid' {
  if (!Object.prototype.hasOwnProperty.call(body, 'redeploy')) return undefined;
  return typeof body.redeploy === 'boolean' ? body.redeploy : 'invalid';
}

/** What an adoption approval tells the caller about the SK4 apply (started, queued, skipped, failed, or already matching). */
export type AdoptionApplyStatus = {
  status: 'started' | 'pending' | 'unchanged' | 'skipped' | 'failed';
  reason?: string;
};

/**
 * #519: starts the existing apply path when `redeploy` is true, and always returns a status the caller can show.
 * The deploy itself stays in the background (`started`); opting out never calls `applyConfig`.
 */
function adoptionApply(state: FactoryState, agentId: string, actor: string, reason: string, redeploy: boolean): AdoptionApplyStatus {
  if (!redeploy) return { status: 'skipped', reason: 'redeploy_declined' };
  try {
    const out: ApplyOutcome = applyConfig(state, agentId, actor, reason);
    if (out.status === 'started') {
      void out.done;
      return { status: 'started' };
    }
    if (out.status === 'pending') return { status: 'pending' };
    return { status: out.status, reason: out.reason };
  } catch (err) {
    console.error(`[control-plane] could not start applying ${agentId}:`, err);
    return { status: 'failed', reason: 'apply_error' };
  }
}

async function agentSkillsList(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, agentId: string): Promise<void> {
  const principal = await requirePrivilege(req, res, state, 'config.read', { agentId });
  if (!principal) return;
  if (!state.agents.has(agentId)) return json(res, 404, { error: 'not_found' });
  if (!state.configs) return json(res, 503, { error: 'config_store_unavailable' });
  const registry = skillRegistry(state);
  const viewer = viewerOf(state, principal);
  // SK7: this route is open to every viewer, so a private skill the viewer may not see is left out of every list.
  const visible = (skillId: string): boolean => {
    const summary = summarizeSkill(registry, skillId);
    return !summary || skillVisibleTo(enrichSkillSummaryOwner(state, summary), viewer);
  };
  const mine = skillsOf(state.configs, adoptionStore(state), agentId);
  const adoptCtx = adoptContextForAgent(state, agentId);
  const existingById = new Map(mine.adopted.map((a) => [a.id, a]));
  const adopted = mine.adopted
    .filter((a) => visible(a.id))
    .map((a) => {
      const rec = registry.get(a.id, a.version);
      if (!rec?.manifest?.actions?.length) return a;
      return {
        ...a,
        holds: effectiveSkillHolds(rec.manifest, a.holds),
        defaultHolds: defaultSkillActionHolds(rec.manifest),
      };
    });
  const requests = mine.requests
    .filter((r) => visible(r.skillId))
    .map((r) => {
      const rec = registry.get(r.skillId, r.version);
      if (!rec?.manifest?.actions?.length) return r;
      const base = existingById.get(r.skillId)?.holds;
      const validated = r.holds ? validateSkillHoldOverrides(rec.manifest, r.holds, base) : undefined;
      const holds = validated?.ok ? validated.holds : effectiveSkillHolds(rec.manifest, r.holds ?? base);
      return {
        ...r,
        holds,
        defaultHolds: defaultSkillActionHolds(rec.manifest),
      };
    });
  json(res, 200, {
    agentId,
    adopted,
    requests,
    revoked: mine.revoked.filter((r) => visible(r.skillId)),
    available: availableTo(registry, agentId, adoptCtx).filter((s) => visible(s.id)),
  });
}

/**
 * S23 (D31): effective per-action hold rules across an agent's currently configured (or legacy deployed) skills.
 * Served on `GET /api/v1/gatekeeper-egress/runs/:id` (including activation `smoke` runs) so `gatekeeper-egress`
 * enforces both skill-declared default holds and tighter owner overrides at runtime.
 */
export function effectiveAgentSkillActionHolds(state: FactoryState, agentId: string): SkillActionHoldRule[] {
  const agent = state.agents.get(agentId) as
    | (ReturnType<FactoryState['agents']['get']> & {
        pendingConfig?: { skills?: ReadonlyArray<{ id: string; version: string; holds?: Record<string, boolean> }> };
      })
    | undefined;
  const configured = agent?.pendingConfig?.skills ?? state.configs?.current(agentId)?.skills;
  const configuredList = configured ?? [];
  const configuredById = new Map<string, ConfigSkill | { id: string; version: string; holds?: Record<string, boolean> }>(
    configuredList.map((c) => [c.id, c]),
  );

  const byKey = new Map<string, { id: string; version: string; holds?: Record<string, boolean> }>();
  for (const c of configuredList) {
    byKey.set(`${c.id}@${c.version}`, { ...c, ...(c.holds ? { holds: { ...c.holds } } : {}) });
  }
  for (const d of (agent?.deployedSkills ?? []) as ReadonlyArray<{ id: string; version: string; holds?: Record<string, boolean> }>) {
    const key = `${d.id}@${d.version}`;
    const existing = byKey.get(key);
    if (!existing) {
      let matchedHistorySkill: ConfigSkill | undefined;
      const history = state.configs?.history(agentId) ?? [];
      for (let i = history.length - 1; i >= 0; i--) {
        const match = history[i].skills?.find((s) => s.id === d.id && s.version === d.version);
        if (match) {
          matchedHistorySkill = match;
          break;
        }
      }
      const baseForDeployed = matchedHistorySkill?.holds !== undefined ? matchedHistorySkill.holds : d.holds;
      const currentConfiguredHolds = configuredById.get(d.id)?.holds;
      const mergedHolds: Record<string, boolean> = baseForDeployed ? { ...baseForDeployed } : {};
      if (currentConfiguredHolds) {
        for (const [k, v] of Object.entries(currentConfiguredHolds)) {
          if (v === true) mergedHolds[k] = true;
          else if (mergedHolds[k] === undefined) mergedHolds[k] = false;
        }
      }
      byKey.set(key, {
        id: d.id,
        version: d.version,
        holds: Object.keys(mergedHolds).length ? mergedHolds : undefined,
      });
    } else if (d.holds) {
      if (existing.holds === undefined) {
        existing.holds = { ...d.holds };
      }
    }
  }

  if (!byKey.size) return [];
  const registry = skillRegistry(state);
  const rules: SkillActionHoldRule[] = [];
  for (const s of byKey.values()) {
    const rec = registry.get(s.id, s.version);
    const actions = rec?.manifest?.actions;
    if (!rec || !actions?.length) continue;
    const configuredHolds = configuredById.get(s.id)?.holds;
    const effective = effectiveSkillHolds(rec.manifest, s.holds ?? configuredHolds);
    for (const action of actions) {
      rules.push({
        skillId: s.id,
        actionId: action.id,
        route: action.route,
        method: action.method,
        path: action.path,
        hold: Boolean(effective[action.id]),
      });
    }
  }
  return rules;
}

/** Asks to adopt a skill version for an agent (SK3): validated, ledgered, and held for an admin's decision. Nothing is adopted here. */
export async function requestAdoptionFor(
  state: FactoryState,
  agentId: string,
  skillId: string,
  version: string,
  requestedBy: string,
  reason?: string,
  rawHolds?: unknown,
  /** #519: stored on the request. Omitted means redeploy when an admin approves (the default). */
  redeploy?: boolean,
): Promise<{ status: number; body: Record<string, unknown> }> {
  // Under the agent's lock: an approval being written clears the request it approved, so a newer request for the same
  // skill must wait for it, or the approval would clear that one too and the asker's 201 would be a lie.
  return withAgentLock(state, agentId, async () => {
    const check = adoptCheck(state, agentId, skillId, version);
    if (!check.ok) {
      return {
        status: REFUSAL_STATUS[check.error],
        body: {
          error: check.error,
          skillId,
          version,
          message: check.message,
          ...(check.error === 'skill_private'
            ? { requiredRole: agentKindOf(state, agentId) === 'team' ? 'accountable-lead' : 'content-owner' }
            : {}),
        },
      };
    }
    const skills = currentSkills(state, agentId);
    if (skills.some((k) => k.id === skillId && k.version === version)) {
      return { status: 409, body: { error: 'already_adopted', skillId, version, message: `${agentId} already runs ${skillId}@${version}` } };
    }
    const existing = skills.find((k) => k.id === skillId);
    let responseHolds: Record<string, boolean>;
    let storedHolds: Record<string, boolean> | undefined;
    if (rawHolds !== undefined) {
      const validated = validateSkillHoldOverrides(check.record.manifest, rawHolds, existing?.holds);
      if (!validated.ok) {
        return {
          status: validated.status,
          body: {
            error: validated.error,
            skillId,
            version,
            ...(validated.action ? { action: validated.action } : {}),
            message: validated.message,
          },
        };
      }
      responseHolds = validated.holds;
      // Persist only explicit caller-supplied action keys on `AdoptionRecord.holds` so untouched actions
      // inherit the latest `existing?.holds` at approval time rather than a stale request-time snapshot.
      const explicit: Record<string, boolean> = {};
      for (const key of Object.keys(rawHolds as Record<string, unknown>)) {
        if (Object.prototype.hasOwnProperty.call(validated.holds, key)) {
          explicit[key] = validated.holds[key]!;
        }
      }
      if (Object.keys(explicit).length > 0) storedHolds = explicit;
    } else {
      responseHolds = effectiveSkillHolds(check.record.manifest, existing?.holds);
    }
    const store = adoptionStore(state);
    const earlier = store.get(agentId, skillId);
    const wantRedeploy = redeploy !== false;
    const record = store.request({
      agentId,
      skillId,
      version,
      requestedBy,
      ...(reason ? { reason } : {}),
      accessAdded: accessAddedFor(state, agentId, check.record),
      ...(storedHolds ? { holds: storedHolds } : {}),
      redeploy: wantRedeploy,
    });
    ledgerAdoption(state, agentId, 'SKILL_ADOPTION_REQUESTED', requestedBy, skillId, version, reason, check.record.commit);
    // A newer request for the same skill replaces a pending one; say so, so the asker is not surprised.
    const replaced = earlier?.state === 'requested' ? { replacedRequest: { version: earlier.version, requestedBy: earlier.requestedBy, requestedAt: earlier.requestedAt } } : {};
    return {
      status: 201,
      body: {
        ...record,
        ...(Object.keys(responseHolds).length ? { holds: responseHolds } : {}),
        ...replaced,
      },
    };
  });
}

async function requestAdoption(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, agentId: string): Promise<void> {
  const principal = await requirePrivilege(req, res, state, 'skills.adopt.request', { agentId });
  if (!principal) return;
  if (!state.agents.has(agentId)) return json(res, 404, { error: 'not_found' });
  const body = await readJson(req);
  const reason = reasonOf(res, body);
  if (reason === null) return;
  const skillId = body.skillId;
  const version = body.version;
  if (typeof skillId !== 'string' || !SKILL_ID.test(skillId) || typeof version !== 'string' || !SEMVER.test(version)) {
    return json(res, 400, { error: 'invalid_skill', message: 'skillId (kebab-case) and version (semantic version) are required' });
  }
  const rawHolds = body.holds !== undefined ? body.holds : body.holdOverrides;
  const flag = redeployFlag(body);
  if (flag === 'invalid') return json(res, 400, { error: 'invalid_redeploy', message: 'redeploy must be true or false' });
  const out = await requestAdoptionFor(state, agentId, skillId, version, principal.actor, reason, rawHolds, flag ?? true);
  json(res, out.status, out.body);
}

async function decideAdoption(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, agentId: string, skillId: string, decision: 'approve' | 'reject'): Promise<void> {
  const principal = await requirePrivilege(req, res, state, 'skills.adopt.decide');
  if (!principal) return;
  const body = await readJson(req);
  const reason = reasonOf(res, body);
  if (reason === null) return;
  const flag = redeployFlag(body);
  if (flag === 'invalid') return json(res, 400, { error: 'invalid_redeploy', message: 'redeploy must be true or false' });
  const adoptions = adoptionStore(state);
  if (decision === 'reject') {
    // Under the agent's lock, so a rejection cannot land while an approval of the same request is being written.
    const out = await withAgentLock(state, agentId, async () => {
      const rejected = adoptions.reject(agentId, skillId, principal.actor, reason);
      if (!rejected) return { status: 409, body: { error: 'no_request', agentId, skillId, message: 'there is no pending adoption request for this agent and skill' } };
      ledgerAdoption(state, agentId, 'SKILL_ADOPTION_REJECTED', principal.actor, skillId, rejected.version, reason);
      return { status: 200, body: rejected };
    });
    return json(res, out.status, out.body);
  }
  const rawHolds = body.holds !== undefined ? body.holds : body.holdOverrides;
  const outcome = await withAgentLock(state, agentId, async () => {
    const request = adoptions.get(agentId, skillId);
    if (!request || request.state !== 'requested') return { status: 409, body: { error: 'no_request', agentId, skillId, message: 'there is no pending adoption request for this agent and skill' } };
    if (!state.agents.has(agentId)) return { status: 404, body: { error: 'not_found' } };
    // The skill may have been retired or revoked since the request was made.
    const check = adoptCheck(state, agentId, skillId, request.version);
    if (!check.ok) {
      return {
        status: REFUSAL_STATUS[check.error],
        body: {
          error: check.error,
          skillId,
          version: request.version,
          message: check.message,
          ...(check.error === 'skill_private'
            ? { requiredRole: agentKindOf(state, agentId) === 'team' ? 'accountable-lead' : 'content-owner' }
            : {}),
        },
      };
    }
    const skills = currentSkills(state, agentId);
    if (skills.some((k) => k.id === skillId && k.version === request.version)) {
      return { status: 409, body: { error: 'already_adopted', skillId, version: request.version, message: `${agentId} already runs ${skillId}@${request.version}` } };
    }
    const existing = skills.find((k) => k.id === skillId);
    let holds = effectiveSkillHolds(check.record.manifest, existing?.holds);
    if (request.holds !== undefined) {
      const rechecked = validateSkillHoldOverrides(check.record.manifest, request.holds, existing?.holds);
      if (!rechecked.ok) {
        return {
          status: rechecked.status,
          body: {
            error: rechecked.error,
            skillId,
            version: request.version,
            ...(rechecked.action ? { action: rechecked.action } : {}),
            message: rechecked.message,
          },
        };
      }
      holds = rechecked.holds;
    }
    if (rawHolds !== undefined) {
      const validated = validateSkillHoldOverrides(check.record.manifest, rawHolds, holds);
      if (!validated.ok) {
        return {
          status: validated.status,
          body: {
            error: validated.error,
            skillId,
            version: request.version,
            ...(validated.action ? { action: validated.action } : {}),
            message: validated.message,
          },
        };
      }
      holds = validated.holds;
    }
    const nextSkill: ConfigSkill = {
      id: skillId,
      version: request.version,
      ...(Object.keys(holds).length ? { holds } : {}),
    };
    const written = await writeSkills(state, agentId, [...skills.filter((k) => k.id !== skillId), nextSkill], {
      actor: principal.actor,
      reason: reason ?? `adopt ${skillId}@${request.version}`,
      provenance: [{ id: skillId, version: request.version, requestedBy: request.requestedBy, requestedAt: request.requestedAt, approvedBy: principal.actor, approvedAt: new Date().toISOString() }],
    });
    if (!written.ok) return { status: 500, body: { error: written.error, message: 'the adoption could not be written; the request is still pending' } };
    // E11: the approval shows the skill's actions, so it approves them too.
    approveSkillActions(state, agentId, skillId, principal);
    adoptions.clear(agentId, skillId);
    ledgerAdoption(state, agentId, 'SKILL_ADOPTION_APPROVED', principal.actor, skillId, request.version, reason, check.record.commit);
    // The approver's explicit flag wins. Otherwise the owner's request is honored, and an older request with no flag redeploys.
    const redeploy = flag ?? request.redeploy ?? true;
    return {
      status: 200,
      body: {
        agentId,
        skillId,
        version: request.version,
        configVersion: written.version,
        hash: written.hash,
        redeploy,
        ...(Object.keys(holds).length ? { holds } : {}),
      },
    };
  });
  if (outcome.status === 200 && 'redeploy' in outcome.body) {
    const redeploy = outcome.body.redeploy === true;
    const apply = redeploy
      ? adoptionApply(state, agentId, principal.actor, `adopt ${skillId}`, true)
      : { status: 'skipped' as const, reason: 'redeploy_declined' };
    return json(res, 200, { ...outcome.body, apply });
  }
  json(res, outcome.status, outcome.body);
}

/**
 * S23 (D31): updates per-action hold overrides on an adopted skill (or pending adoption request) for `agentId`.
 * Owners/leads/admins can tighten autonomous actions (`hold: false` -> `true`) or reset tightened overrides back to
 * `false`, but attempting to loosen a skill-declared mandatory hold (`hold: true` -> `false`) is rejected with `422`.
 */
async function updateSkillHolds(
  state: FactoryState,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  agentId: string,
  skillId: string,
  mode: 'replace' | 'merge',
): Promise<void> {
  const principal = await requirePrivilege(req, res, state, 'skills.adopt.request', { agentId });
  if (!principal) return;
  if (!state.agents.has(agentId)) return json(res, 404, { error: 'not_found' });
  if (!state.configs) return json(res, 503, { error: 'config_store_unavailable' });
  const body = await readJson(req);
  const reason = reasonOf(res, body);
  if (reason === null) return;
  const rawHolds = body.holds !== undefined ? body.holds : body.holdOverrides;
  if (rawHolds === undefined) {
    return json(res, 400, { error: 'invalid_holds', message: 'holds object mapping action ids to booleans is required' });
  }
  const adoptions = adoptionStore(state);
  const registry = skillRegistry(state);
  const outcome = await withAgentLock(state, agentId, async () => {
    const skills = currentSkills(state, agentId);
    const adopted = skills.find((k) => k.id === skillId);
    if (!adopted) {
      const pending = adoptions.get(agentId, skillId);
      if (pending?.state !== 'requested') {
        return { status: 404, body: { error: 'not_adopted', agentId, skillId } };
      }
      const pendingRec = registry.get(skillId, pending.version);
      if (!pendingRec) return { status: 404, body: { error: 'not_found', skillId, version: pending.version } };
      const basePending = mode === 'merge' ? effectiveSkillHolds(pendingRec.manifest, pending.holds) : undefined;
      const validated = validateSkillHoldOverrides(pendingRec.manifest, rawHolds, basePending);
      if (!validated.ok) {
        return {
          status: validated.status,
          body: {
            error: validated.error,
            agentId,
            skillId,
            version: pending.version,
            ...(validated.action ? { action: validated.action } : {}),
            message: validated.message,
          },
        };
      }
      const updatedReq = adoptions.updateHolds(agentId, skillId, validated.holds, reason);
      if (!updatedReq) {
        return { status: 404, body: { error: 'not_adopted', agentId, skillId } };
      }
      state.ledger.append({
        timestamp: new Date().toISOString(),
        agentId,
        type: 'action',
        action: 'SKILL_HOLDS_UPDATED',
        actor: principal.actor,
        payloadSha256: payloadHash({ skillId, version: pending.version, state: 'requested', holds: validated.holds, ...(reason ? { reason } : {}) }),
      });
      return {
        status: 200,
        body: {
          agentId,
          skillId,
          version: pending.version,
          state: updatedReq.state,
          holds: validated.holds,
          defaultHolds: defaultSkillActionHolds(pendingRec.manifest),
        },
      };
    }

    const rec = registry.get(skillId, adopted.version);
    if (!rec) return { status: 404, body: { error: 'not_found', skillId, version: adopted.version } };
    const baseHolds = mode === 'merge' ? effectiveSkillHolds(rec.manifest, adopted.holds) : undefined;
    const validated = validateSkillHoldOverrides(rec.manifest, rawHolds, baseHolds);
    if (!validated.ok) {
      return {
        status: validated.status,
        body: {
          error: validated.error,
          agentId,
          skillId,
          version: adopted.version,
          ...(validated.action ? { action: validated.action } : {}),
          message: validated.message,
        },
      };
    }
    const nextSkill: ConfigSkill = {
      id: skillId,
      version: adopted.version,
      ...(Object.keys(validated.holds).length ? { holds: validated.holds } : {}),
    };
    const written = await writeSkills(
      state,
      agentId,
      [...skills.filter((k) => k.id !== skillId), nextSkill],
      {
        actor: principal.actor,
        reason: reason ?? `update skill holds for ${skillId}@${adopted.version}`,
      },
    );
    if (!written.ok) return { status: 500, body: { error: written.error, message: 'skill hold update could not be stored' } };
    const agent = state.agents.get(agentId);
    if (agent?.deployedSkills) {
      let deployedChanged = false;
      for (const d of agent.deployedSkills) {
        if (d.id === skillId && d.version === adopted.version) {
          d.holds = Object.keys(validated.holds).length ? { ...validated.holds } : undefined;
          deployedChanged = true;
        }
      }
      if (deployedChanged) {
        registryOf(state).save(agent);
      }
    }
    // S23 F3: if an upgrade request is pending for this same (agentId, skillId) with explicit holds, sync updated action
    // overrides onto `pending.holds` so approving the upgrade later never reverts a newer PUT/PATCH /holds change.
    const pending = adoptions.get(agentId, skillId);
    if (pending?.state === 'requested' && pending.holds !== undefined) {
      const pendingRec = registry.get(skillId, pending.version);
      const pendingManifestActions = new Map((pendingRec?.manifest.actions ?? []).map((a) => [a.id, a.hold]));
      const nextPendingHolds: Record<string, boolean> = {};
      if (mode === 'replace') {
        for (const [k, v] of Object.entries(pending.holds)) {
          if (!Object.prototype.hasOwnProperty.call(validated.holds, k)) {
            nextPendingHolds[k] = v;
          }
        }
        for (const [k, v] of Object.entries(validated.holds)) {
          if (!pendingRec || pendingManifestActions.has(k)) {
            const mandatory = pendingManifestActions.get(k) ?? false;
            nextPendingHolds[k] = mandatory || v;
          }
        }
      } else {
        for (const [k, v] of Object.entries(pending.holds)) {
          nextPendingHolds[k] = v;
        }
        for (const k of Object.keys(rawHolds as Record<string, unknown>)) {
          if (Object.prototype.hasOwnProperty.call(validated.holds, k) && (!pendingRec || pendingManifestActions.has(k))) {
            const mandatory = pendingManifestActions.get(k) ?? false;
            nextPendingHolds[k] = mandatory || validated.holds[k]!;
          }
        }
      }
      adoptions.updateHolds(agentId, skillId, nextPendingHolds, pending.reason);
    }
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId,
      type: 'action',
      action: 'SKILL_HOLDS_UPDATED',
      actor: principal.actor,
      payloadSha256: payloadHash({ skillId, version: adopted.version, holds: validated.holds, ...(reason ? { reason } : {}) }),
    });
    return {
      status: 200,
      body: {
        agentId,
        skillId,
        version: adopted.version,
        holds: validated.holds,
        defaultHolds: defaultSkillActionHolds(rec.manifest),
        configVersion: written.version,
        hash: written.hash,
      },
    };
  });
  json(res, outcome.status, outcome.body);
}

async function removeAdoption(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, agentId: string, skillId: string): Promise<void> {
  const principal = await requirePrivilege(req, res, state, 'skills.adopt.remove', { agentId });
  if (!principal) return;
  const body = await readJson(req);
  const reason = reasonOf(res, body);
  if (reason === null) return;
  const adoptions = adoptionStore(state);
  const outcome = await withAgentLock(state, agentId, async () => {
    const skills = currentSkills(state, agentId);
    const adopted = skills.find((k) => k.id === skillId);
    const pending = adoptions.get(agentId, skillId);
    if (!adopted && pending?.state !== 'requested') return { status: 404, body: { error: 'not_adopted', agentId, skillId } };
    let configVersion: number | undefined;
    if (adopted) {
      const written = await writeSkills(state, agentId, skills.filter((k) => k.id !== skillId), { actor: principal.actor, reason: reason ?? `remove ${skillId}` });
      if (!written.ok) return { status: 500, body: { error: written.error, message: 'the removal could not be written; nothing changed' } };
      configVersion = written.version;
    }
    // SK6: removing a private skill from its owner stops its later versions from being adopted by themselves.
    const rec = skillRegistry(state).get(skillId, adopted?.version ?? pending?.version ?? '');
    if (adopted && rec && visibilityOf(rec) === 'private' && ownerOf(rec) === agentId) adoptions.revoke(agentId, skillId, adopted.version, principal.actor, reason);
    else adoptions.clear(agentId, skillId);
    ledgerAdoption(state, agentId, 'SKILL_ADOPTION_REMOVED', principal.actor, skillId, adopted?.version ?? pending?.version ?? '', reason, rec?.commit);
    return { status: 200, body: { agentId, skillId, removed: true, ...(configVersion ? { configVersion } : {}) } };
  });
  if (outcome.status === 200 && 'configVersion' in outcome.body) triggerApply(state, agentId, principal.actor, `remove ${skillId}`);
  json(res, outcome.status, outcome.body);
}

/**
 * SK6: retires every version of a skill. While any agent runs it (its configuration pins it, or its deployed image has
 * it) this is refused; `force` pauses each of those agents for the skill, removes it from their configuration (a new
 * version), retires the skill, and redeploys each agent without it (`triggerApply`), which resumes it.
 *
 * A forced retire must leave no agent pinned to a retired skill, even when an approval is in flight. So the skill is
 * marked as being retired first (no adoption may start), and each pass waits for the writes already under way to land
 * before it looks for adopters again; it stops when a pass finds none.
 */
async function retireSkill(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, id: string): Promise<void> {
  const registry = skillRegistry(state);
  const versions = registry.versions(id);
  const firstRec = versions[0];
  const currentOwner = firstRec ? (firstRec.owner ?? firstRec.registeredBy) : undefined;
  const currentGroupId = firstRec?.groupId;

  const body = await readJson(req);
  const reason = reasonOf(res, body);
  if (reason === null) return;

  // A8, A13: Retirement is of the whole skill, by the owner, a group member with skills.retire, or an admin.
  // An admin's force (skills.retire.force) pauses adopters, strips the skill from their configurations and redeploys them.
  let principal: Principal | null;
  if (body.force === true) {
    principal = await requirePrivilege(req, res, state, 'skills.retire.force');
  } else {
    principal = await requirePrivilege(req, res, state, 'skills.retire', {
      skillId: id,
      skillOwner: currentOwner,
      groupId: currentGroupId,
    });
  }
  if (!principal) return;
  if (!versions.length) return json(res, 404, { error: 'not_found', id });
  if (versions.every((v) => v.retired)) return json(res, 409, { error: 'already_retired', id });
  // Configured by an approved adoption (the configuration pins it), and, wider, running it (the deployed image has it).
  const approvedAdopters = () => adoptersOf(state, id).filter((a) => a.state === 'approved').map((a) => a.agentId);
  const first = skillRunners(state, id);
  if (first.length && body.force !== true) {
    return json(res, 409, { error: 'skill_in_use', id, agents: first, message: 'redeploy these agents without the skill first, or retire with "force": true to pause them and remove it' });
  }
  let flags = retiring.get(state);
  if (!flags) retiring.set(state, (flags = new Set()));
  if (flags.has(id)) return json(res, 409, { error: 'retire_in_progress', id });
  flags.add(id);
  try {
    const paused: string[] = [];
    const pauseFailed: string[] = [];
    const removedFrom: string[] = [];
    const failed: string[] = [];
    const touched = new Set<string>();
    const pause = async (agentId: string) => {
      if (paused.includes(agentId) || pauseFailed.includes(agentId)) return;
      (await pauseForSkill(state, agentId, id, principal.actor) ? paused : pauseFailed).push(agentId);
    };
    const MAX_PASSES = 5;
    for (let pass = 0; pass < MAX_PASSES; pass++) {
      // Writes already past their checks finish under their agent's lock; wait for them, then look again.
      await Promise.all([...(agentLocks.get(state)?.values() ?? [])]);
      const users = approvedAdopters().filter((a) => !failed.includes(a));
      if (!users.length) break;
      for (const agentId of users) {
        await pause(agentId);
        const removed = await stripSkill(state, agentId, id, principal.actor, reason ?? `skill ${id} retired`);
        if (removed) {
          removedFrom.push(agentId);
          touched.add(agentId);
        } else failed.push(agentId);
      }
    }
    // Agents whose image still has the skill although their configuration no longer lists it stop too, and are redeployed.
    for (const agentId of skillRunners(state, id)) {
      await pause(agentId);
      touched.add(agentId);
    }
    const left = approvedAdopters();
    if (failed.length || left.length) {
      return json(res, 500, { error: 'adopters_not_updated', id, paused, pauseFailed, removedFrom, failed, remaining: left, message: 'the skill was not retired; retry to finish removing it from the remaining agents' });
    }
    const adoptions = adoptionStore(state);
    for (const r of adoptions.forSkill(id)) if (r.state === 'requested') adoptions.clear(r.agentId, id);
    let changed: SkillVersionRecord[];
    try {
      changed = registry.retire(id, principal.actor, reason);
    } catch (err) {
      console.warn(`[control-plane] failed to persist retirement of ${id}:`, err);
      return json(res, 500, { error: 'persist_failed', message: 'the retirement could not be written' });
    }
    const defStore = defaultSkillsStore(state);
    if (defStore.removeSkill(id, principal.actor)) {
      state.ledger.append({
        timestamp: new Date().toISOString(),
        agentId: 'factory',
        type: 'action',
        action: 'DEFAULT_SKILLS_SET',
        actor: principal.actor,
        payloadSha256: payloadHash({ skills: defStore.get().skills, reason: `skill ${id} retired` }),
      });
    }
    const forced = touched.size > 0 || first.length > 0;
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: ledgerKey(id),
      type: 'action',
      action: forced ? 'SKILL_RETIRED_FORCED' : 'SKILL_RETIRED',
      actor: principal.actor,
      ...(reason ? { payloadSha256: payloadHash(reason) } : {}),
    });
    // SK4: each agent that ran the skill is rebuilt without it; a paused one resumes when that completes.
    for (const agentId of touched) triggerApply(state, agentId, principal.actor, `skill ${id} retired`);
    json(res, 200, { id, retired: changed.map((v) => v.version), ...(forced ? { paused, pauseFailed, removedFrom } : {}) });
  } finally {
    flags.delete(id);
  }
}

/**
 * Transfer request (A24): The owner or an admin requests transfer to another user who holds skills.register.
 */
async function requestTransfer(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, id: string): Promise<void> {
  const registry = skillRegistry(state);
  const versions = registry.versions(id);
  const first = versions[0];
  const currentOwner = first ? (first.owner ?? first.registeredBy) : undefined;
  const principal = await requirePrivilege(req, res, state, 'skills.transfer', {
    skillId: id,
    skillOwner: currentOwner,
  });
  if (!principal) return;
  if (!versions.length) return json(res, 404, { error: 'not_found', id });

  const body = await readJson(req);
  let recipient: string;
  try {
    recipient = validateTransferRecipient(body.recipient);
  } catch (err: any) {
    return json(res, 400, { error: 'invalid_recipient', message: err.message });
  }

  if (recipient.startsWith('agent:') || recipient.startsWith('token:agent:')) {
    return json(res, 400, { error: 'invalid_recipient', message: 'an agent cannot own a skill (H4)' });
  }

  if (!userHoldsSkillsRegister(state, recipient)) {
    return json(res, 422, {
      error: 'recipient_lacks_skills_register',
      message: `recipient ${recipient} does not hold skills.register (A24)`,
    });
  }

  try {
    const changed = registry.requestTransfer(id, recipient, principal.actor);
    const transferPending = changed[0]?.transferPending;
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: ledgerKey(id),
      type: 'action',
      action: 'SKILL_TRANSFER_REQUESTED',
      actor: principal.actor,
      payloadSha256: payloadHash({ id, recipient, requestedBy: principal.actor }),
    });
    json(res, 200, { id, transferPending });
  } catch (err: any) {
    json(res, 500, { error: 'persist_failed', message: err.message });
  }
}

/**
 * Accept transfer (A24): The recipient accepts a pending transfer.
 */
async function acceptTransfer(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, id: string): Promise<void> {
  const principal = await requirePrivilege(req, res, state, 'skills.register');
  if (!principal) return;

  const registry = skillRegistry(state);
  const versions = registry.versions(id);
  if (!versions.length) return json(res, 404, { error: 'not_found', id });

  const pending = versions.find((v) => v.transferPending)?.transferPending;
  if (!pending) {
    return json(res, 409, { error: 'no_transfer_pending', message: `skill ${id} has no pending transfer` });
  }

  if (principal.actor.toLowerCase() !== pending.recipient.toLowerCase()) {
    return json(res, 403, { error: 'forbidden', message: 'caller is not the pending transfer recipient' });
  }

  try {
    const previousOwner = versions[0].owner ?? versions[0].registeredBy;
    const changed = registry.acceptTransfer(id, principal.actor);
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: ledgerKey(id),
      type: 'action',
      action: 'SKILL_TRANSFER_ACCEPTED',
      actor: principal.actor,
      payloadSha256: payloadHash({ id, previousOwner, newOwner: principal.actor }),
    });
    json(res, 200, { id, owner: principal.actor, updatedVersions: changed.map((v) => v.version) });
  } catch (err: any) {
    json(res, 500, { error: 'persist_failed', message: err.message });
  }
}

/**
 * Cancel transfer (A24): Owner or admin cancels a pending transfer.
 */
async function cancelTransfer(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, id: string): Promise<void> {
  const registry = skillRegistry(state);
  const versions = registry.versions(id);
  const first = versions[0];
  const currentOwner = first ? (first.owner ?? first.registeredBy) : undefined;
  const principal = await requirePrivilege(req, res, state, 'skills.transfer', {
    skillId: id,
    skillOwner: currentOwner,
  });
  if (!principal) return;
  if (!versions.length) return json(res, 404, { error: 'not_found', id });

  try {
    registry.cancelTransfer(id);
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: ledgerKey(id),
      type: 'action',
      action: 'SKILL_TRANSFER_CANCELLED',
      actor: principal.actor,
      payloadSha256: payloadHash({ id, cancelledBy: principal.actor }),
    });
    json(res, 200, { id, transferPending: null });
  } catch (err: any) {
    json(res, 500, { error: 'persist_failed', message: err.message });
  }
}

function isOwnerKnownInFactory(state: FactoryState, actor: string): boolean {
  if (actorIsAdmin(state, actor)) return true;
  if (checkOwnsAnyAgent(state, actor)) return true;
  if (state.groups && state.groups.getUserRoles(actor).length > 0) return true;
  if (state.identityLinks) {
    const clean = actor.toLowerCase();
    if (state.identityLinks.list().some((l) => l.actor.toLowerCase() === clean)) return true;
  }
  return false;
}

/**
 * Admin transfer override without acceptance (A24): When owner rights have been revoked.
 */
async function adminTransfer(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, id: string): Promise<void> {
  const principal = await requirePrivilege(req, res, state, 'skills.decide');
  if (!principal) return;

  const registry = skillRegistry(state);
  const versions = registry.versions(id);
  if (!versions.length) return json(res, 404, { error: 'not_found', id });
  const currentOwner = versions[0].owner ?? versions[0].registeredBy;

  const body = await readJson(req);
  let recipient: string;
  try {
    recipient = validateTransferRecipient(body.recipient);
  } catch (err: any) {
    return json(res, 400, { error: 'invalid_recipient', message: err.message });
  }

  if (recipient.startsWith('agent:') || recipient.startsWith('token:agent:')) {
    return json(res, 400, { error: 'invalid_recipient', message: 'an agent cannot own a skill (H4)' });
  }

  // A24: owner rights revoked means owner has lost skills.register right or account is disabled.
  // Archie Round 2 Finding A: when a person's rights cannot be determined from what the factory stores,
  // refuse the admin override (409, "cannot determine the owner's rights").
  // Note: recipients and requesters who are admins only by external OIDC roles claim are not recognized by the factory store.
  if (!isOwnerKnownInFactory(state, currentOwner)) {
    return json(res, 409, {
      error: 'owner_rights_indeterminate',
      message: "cannot determine the owner's rights",
    });
  }

  const ownerHoldsRegister = userHoldsSkillsRegister(state, currentOwner);
  if (ownerHoldsRegister) {
    return json(res, 409, {
      error: 'owner_rights_not_revoked',
      message: `owner ${currentOwner} still holds skills.register; admin transfer without acceptance requires revoked owner rights (A24)`,
    });
  }

  if (!userHoldsSkillsRegister(state, recipient)) {
    return json(res, 422, {
      error: 'recipient_lacks_skills_register',
      message: `recipient ${recipient} does not hold skills.register (A24)`,
    });
  }

  try {
    const changed = registry.setOwner(id, recipient);
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: ledgerKey(id),
      type: 'action',
      action: 'SKILL_TRANSFERRED_BY_ADMIN',
      actor: principal.actor,
      payloadSha256: payloadHash({ id, previousOwner: currentOwner, newOwner: recipient }),
    });
    json(res, 200, { id, owner: recipient, updatedVersions: changed.map((v) => v.version) });
  } catch (err: any) {
    json(res, 500, { error: 'persist_failed', message: err.message });
  }
}

/**
 * Assign skill to group (H5, A18).
 */
async function assignSkillGroup(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, id: string): Promise<void> {
  const registry = skillRegistry(state);
  const versions = registry.versions(id);
  const first = versions[0];
  const currentOwner = first ? (first.owner ?? first.registeredBy) : undefined;
  const currentGroupId = first?.groupId;

  const principal = await requirePrivilege(req, res, state, 'skills.assign', {
    skillId: id,
    skillOwner: currentOwner,
    groupId: currentGroupId,
  });
  if (!principal) return;
  if (!versions.length) return json(res, 404, { error: 'not_found', id });

  const body = await readJson(req);
  let input: { groupId: string };
  try {
    input = validateAssignGroupInput(body);
  } catch (err: any) {
    return json(res, 400, { error: 'invalid_group_assignment', message: err.message });
  }

  if (!state.groups) return json(res, 503, { error: 'groups_unavailable' });
  const targetGroup = state.groups.getGroup(input.groupId);
  if (!targetGroup) {
    return json(res, 404, { error: 'group_not_found', groupId: input.groupId });
  }

  // A18: The owner must be a member of the target group; an admin may assign to any group.
  const isAdmin = authorize({ principal, privilege: 'skills.decide' }).allowed;
  if (!isAdmin) {
    const ownerIsMember = targetGroup.members.some((m) => m.toLowerCase() === currentOwner?.toLowerCase());
    if (!ownerIsMember) {
      return json(res, 422, {
        error: 'owner_not_group_member',
        message: `skill owner ${currentOwner} must be a member of target group ${input.groupId} (A18)`,
      });
    }
  }

  try {
    registry.assignGroup(id, input.groupId);
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: ledgerKey(id),
      type: 'action',
      action: 'SKILL_GROUP_ASSIGNED',
      actor: principal.actor,
      payloadSha256: payloadHash({ id, groupId: input.groupId, assignedBy: principal.actor }),
    });
    json(res, 200, { id, groupId: input.groupId });
  } catch (err: any) {
    json(res, 500, { error: 'persist_failed', message: err.message });
  }
}

/**
 * Unassign skill from group (H5, A18).
 */
async function unassignSkillGroup(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, id: string): Promise<void> {
  const registry = skillRegistry(state);
  const versions = registry.versions(id);
  const first = versions[0];
  const currentOwner = first ? (first.owner ?? first.registeredBy) : undefined;
  const currentGroupId = first?.groupId;

  const principal = await requirePrivilege(req, res, state, 'skills.assign', {
    skillId: id,
    skillOwner: currentOwner,
    groupId: currentGroupId,
  });
  if (!principal) return;
  if (!versions.length) return json(res, 404, { error: 'not_found', id });

  try {
    registry.unassignGroup(id);
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: ledgerKey(id),
      type: 'action',
      action: 'SKILL_GROUP_UNASSIGNED',
      actor: principal.actor,
      payloadSha256: payloadHash({ id, unassignedBy: principal.actor }),
    });
    json(res, 200, { id, groupId: null });
  } catch (err: any) {
    json(res, 500, { error: 'persist_failed', message: err.message });
  }
}

/**
 * Read-only package view: list files (A21).
 */
async function getPackageFiles(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, id: string, version: string): Promise<void> {
  const registry = skillRegistry(state);
  const rec = registry.get(id, version);
  const skillOwner = rec ? (rec.owner ?? rec.registeredBy) : undefined;
  const principal = await requirePrivilege(req, res, state, 'skills.package.read', {
    skillId: id,
    skillOwner,
    uploader: rec?.registeredBy,
    groupId: rec?.groupId,
  });
  if (!principal) return;
  if (!rec) return json(res, 404, { error: 'not_found', id, version });
  if (!rec.packageHash) {
    return json(res, 404, { error: 'not_a_package', message: 'skill version was registered from a repository, not a package (A21)' });
  }

  const store = skillPackageStore(state);
  const buffer = await store.get(rec.packageHash);
  if (!buffer) {
    return json(res, 404, { error: 'package_not_found', packageHash: rec.packageHash });
  }

  const validated = await validateSkillPackage(buffer);
  if (!validated.ok) {
    return json(res, 500, { error: 'package_corrupt', reasons: validated.issues });
  }

  const files = validated.entries
    .filter((e) => !e.isDir)
    .map((e) => ({ path: e.path, size: e.content.length }));

  json(res, 200, { packageHash: rec.packageHash, files });
}

/**
 * Read-only package view: inspect single file (A21).
 */
async function getPackageFile(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, id: string, version: string): Promise<void> {
  const registry = skillRegistry(state);
  const rec = registry.get(id, version);
  const skillOwner = rec ? (rec.owner ?? rec.registeredBy) : undefined;
  const principal = await requirePrivilege(req, res, state, 'skills.package.read', {
    skillId: id,
    skillOwner,
    uploader: rec?.registeredBy,
    groupId: rec?.groupId,
  });
  if (!principal) return;
  if (!rec) return json(res, 404, { error: 'not_found', id, version });
  if (!rec.packageHash) {
    return json(res, 404, { error: 'not_a_package', message: 'skill version was registered from a repository, not a package (A21)' });
  }

  const url = new URL(req.url ?? '', 'http://localhost');
  const filePath = url.searchParams.get('path');
  if (!filePath) {
    return json(res, 400, { error: 'missing_path', message: 'query parameter "path" is required' });
  }

  const store = skillPackageStore(state);
  const buffer = await store.get(rec.packageHash);
  if (!buffer) {
    return json(res, 404, { error: 'package_not_found', packageHash: rec.packageHash });
  }

  const validated = await validateSkillPackage(buffer);
  if (!validated.ok) {
    return json(res, 500, { error: 'package_corrupt', reasons: validated.issues });
  }

  const entry = validated.entries.find((e) => !e.isDir && e.path === filePath);
  if (!entry) {
    return json(res, 404, { error: 'file_not_found', path: filePath });
  }

  if (entry.content.length > 64 * 1024) {
    return json(res, 400, { error: 'file_too_large', message: 'file exceeds 64 KiB text inspector cap (A21)' });
  }

  if (entry.content.includes(0x00)) {
    return json(res, 400, { error: 'binary_file', message: 'binary file cannot be viewed in text inspector (A21)' });
  }

  json(res, 200, {
    path: entry.path,
    size: entry.content.length,
    content: entry.content.toString('utf8'),
  });
}

/**
 * Requests publishing of a skill (H8, A8).
 * Scoped to owner or group member with skill-owner role.
 */
async function requestPublish(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, id: string): Promise<void> {
  const registry = skillRegistry(state);
  const versions = registry.versions(id);
  const first = versions[0];
  const currentOwner = first ? (first.owner ?? first.registeredBy) : undefined;
  const currentGroupId = first?.groupId;

  const principal = await requirePrivilege(req, res, state, 'skills.publish.request', {
    skillId: id,
    skillOwner: currentOwner,
    groupId: currentGroupId,
  });
  if (!principal) return;
  if (!versions.length) return json(res, 404, { error: 'not_found', id });

  const body = await readJson(req);
  let input: SkillPublishRequestInput;
  try {
    input = validatePublishRequestInput(body);
  } catch (err: any) {
    return json(res, 400, { error: 'invalid_request', message: err.message });
  }

  if (versions.some((v) => v.published)) {
    return json(res, 409, { error: 'already_published', id, message: `skill ${id} is already published (H8)` });
  }

  if (versions.some((v) => v.publishRequested)) {
    return json(res, 409, { error: 'publish_already_requested', id, message: `publication of skill ${id} has already been requested` });
  }

  try {
    const changed = registry.requestPublish(id, principal.actor, input.notes);
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: ledgerKey(id),
      type: 'action',
      action: 'SKILL_PUBLISH_REQUESTED',
      actor: principal.actor,
      payloadSha256: payloadHash({ id, requestedBy: principal.actor, notes: input.notes }),
    });
    json(res, 200, { id, publishRequested: true, ...(input.notes ? { notes: input.notes } : {}), updatedVersions: changed.map((v) => v.version) });
  } catch (err: any) {
    json(res, 500, { error: 'persist_failed', message: err.message });
  }
}

/**
 * Decides a pending publication request (H8, H9, A8).
 * Admin-only (`skills.decide`).
 */
async function decidePublish(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, id: string): Promise<void> {
  const principal = await requirePrivilege(req, res, state, 'skills.decide');
  if (!principal) return;

  const registry = skillRegistry(state);
  const versions = registry.versions(id);
  if (!versions.length) return json(res, 404, { error: 'not_found', id });

  const body = await readJson(req);
  let input: SkillPublishDecisionInput;
  try {
    input = validatePublishDecisionInput(body);
  } catch (err: any) {
    return json(res, 400, { error: 'invalid_decision', message: err.message });
  }

  try {
    const outcome = registry.decidePublish(id, input.decision, principal.actor, input.reason);
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: ledgerKey(id),
      type: 'action',
      action: input.decision === 'approve' ? 'SKILL_PUBLISHED' : 'SKILL_PUBLISH_REJECTED',
      actor: principal.actor,
      payloadSha256: payloadHash({ id, decision: input.decision, reason: input.reason }),
    });
    json(res, 200, { id, status: outcome.status, ...(input.reason ? { reason: input.reason } : {}) });
  } catch (err: any) {
    json(res, 500, { error: 'persist_failed', message: err.message });
  }
}

/**
 * Unpublishes a skill (A13).
 * Owner, group member with skill-owner, or admin (`skills.unpublish`).
 */
async function unpublishSkill(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, id: string): Promise<void> {
  const registry = skillRegistry(state);
  const versions = registry.versions(id);
  const first = versions[0];
  const currentOwner = first ? (first.owner ?? first.registeredBy) : undefined;
  const currentGroupId = first?.groupId;

  const principal = await requirePrivilege(req, res, state, 'skills.unpublish', {
    skillId: id,
    skillOwner: currentOwner,
    groupId: currentGroupId,
  });
  if (!principal) return;
  if (!versions.length) return json(res, 404, { error: 'not_found', id });

  const body = await readJson(req);
  let input: SkillUnpublishInput;
  try {
    input = validateUnpublishInput(body);
  } catch (err: any) {
    return json(res, 400, { error: 'invalid_request', message: err.message });
  }

  if (!versions.some((v) => v.published)) {
    return json(res, 409, { error: 'skill_not_published', id, message: `skill ${id} is not published` });
  }

  try {
    const changed = registry.unpublish(id, principal.actor, input.reason);
    state.ledger.append({
      timestamp: new Date().toISOString(),
      agentId: ledgerKey(id),
      type: 'action',
      action: 'SKILL_UNPUBLISHED',
      actor: principal.actor,
      payloadSha256: payloadHash({ id, reason: input.reason }),
    });
    const defStore = defaultSkillsStore(state);
    if (defStore.removeSkill(id, principal.actor)) {
      state.ledger.append({
        timestamp: new Date().toISOString(),
        agentId: 'factory',
        type: 'action',
        action: 'DEFAULT_SKILLS_SET',
        actor: principal.actor,
        payloadSha256: payloadHash({ skills: defStore.get().skills, reason: `skill ${id} unpublished` }),
      });
    }
    json(res, 200, { id, published: false, ...(input.reason ? { reason: input.reason } : {}), updatedVersions: changed.map((v) => v.version) });
  } catch (err: any) {
    json(res, 500, { error: 'persist_failed', message: err.message });
  }
}

const CHECKS = /^\/api\/v1\/registry\/skills\/([^/]+)\/versions\/([^/]+)\/checks$/;
const DECISION = /^\/api\/v1\/registry\/skills\/([^/]+)\/versions\/([^/]+)\/(approve|reject)$/;
const ONE_SKILL = /^\/api\/v1\/skills\/([^/]+)$/;
const ONE_VERSION = /^\/api\/v1\/skills\/([^/]+)\/versions\/([^/]+)$/;
const ADOPTERS = /^\/api\/v1\/skills\/([^/]+)\/adopters$/;
const RETIRE = /^\/api\/v1\/registry\/skills\/([^/]+)\/retire$/;
const SKILL_RETIRE_DIRECT = /^\/api\/v1\/skills\/([^/]+)\/retire$/;
const AGENT_SKILLS = /^\/api\/v1\/agents\/([^/]+)\/skills$/;
const AGENT_SKILL = /^\/api\/v1\/agents\/([^/]+)\/skills\/([^/]+)$/;
const AGENT_SKILL_HOLDS = /^\/api\/v1\/agents\/([^/]+)\/skills\/([^/]+)\/holds$/;
const ADOPTION_DECISION = /^\/api\/v1\/agents\/([^/]+)\/skills\/([^/]+)\/adoption\/(approve|reject)$/;
const SKILL_TRANSFER = /^\/api\/v1\/skills\/([^/]+)\/transfer$/;
const SKILL_GRANT_TRANSFER = /^\/api\/v1\/skills\/([^/]+)\/transfer(?:\/(accept|decline|cancel))?$/;
const SKILL_TRANSFER_ACCEPT = /^\/api\/v1\/skills\/([^/]+)\/transfer\/accept$/;
const SKILL_TRANSFER_CANCEL = /^\/api\/v1\/skills\/([^/]+)\/transfer\/cancel$/;
const SKILL_TRANSFER_ADMIN = /^\/api\/v1\/skills\/([^/]+)\/transfer\/admin$/;
const SKILL_GROUP = /^\/api\/v1\/skills\/([^/]+)\/group$/;
const SKILL_PUBLISH = /^\/api\/v1\/skills\/([^/]+)\/publish$/;
const SKILL_PUBLISH_DECIDE = /^\/api\/v1\/skills\/([^/]+)\/publish\/decide$/;
const SKILL_UNPUBLISH = /^\/api\/v1\/skills\/([^/]+)\/unpublish$/;
const PACKAGE_FILES = /^\/api\/v1\/skills\/([^/]+)\/versions\/([^/]+)\/package\/files$/;
const PACKAGE_FILE = /^\/api\/v1\/skills\/([^/]+)\/versions\/([^/]+)\/package\/file$/;

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return '';
  }
}

async function getDefaultSkills(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const principal = await requirePrivilege(req, res, state, 'skills.read');
  if (!principal) return;
  const meta = defaultSkillsStore(state).get();
  json(res, 200, {
    skills: activeDefaultSkills(state),
    ...(meta.updatedAt ? { updatedAt: meta.updatedAt } : {}),
    ...(meta.updatedBy ? { updatedBy: meta.updatedBy } : {}),
  });
}

async function setDefaultSkills(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const principal = await requirePrivilege(req, res, state, 'skills.defaults.set');
  if (!principal) return;

  const body = await readJson(req);
  const skillsInput = Array.isArray(body) ? body : body?.skills;
  if (!Array.isArray(skillsInput)) {
    json(res, 400, { error: 'invalid_defaults', message: 'body must contain a skills array' });
    return;
  }

  const reason = typeof body?.reason === 'string' && body.reason.trim() ? body.reason.trim() : undefined;
  const registry = skillRegistry(state);
  const seen = new Set<string>();
  const validated: DefaultSkillEntry[] = [];

  for (const item of skillsInput) {
    if (!item || typeof item !== 'object') {
      json(res, 400, { error: 'invalid_defaults', message: 'each default skill entry must be an object' });
      return;
    }
    const s = item as { id?: unknown; version?: unknown };
    if (typeof s.id !== 'string' || !SKILL_ID.test(s.id) || typeof s.version !== 'string' || !SEMVER.test(s.version)) {
      json(res, 400, { error: 'invalid_defaults', message: 'each default skill entry must have a valid id and semver version' });
      return;
    }
    if (seen.has(s.id)) {
      json(res, 400, { error: 'duplicate_skill', message: `duplicate skill id ${s.id}` });
      return;
    }
    seen.add(s.id);

    const rec = registry.get(s.id, s.version);
    if (!rec) {
      json(res, 404, { error: 'not_found', message: `skill ${s.id}@${s.version} is not registered` });
      return;
    }
    if (rec.retired) {
      json(res, 409, { error: 'skill_retired', message: `skill ${s.id} is retired` });
      return;
    }
    if (rec.status !== 'approved') {
      json(res, 409, { error: 'skill_not_approved', message: `skill ${s.id}@${s.version} is not approved` });
      return;
    }
    if (!canAdopt(registry, '__default__', s.id, s.version).ok) {
      json(res, 409, { error: 'skill_not_public', message: `skill ${s.id}@${s.version} is not publicly adoptable` });
      return;
    }
    validated.push({ id: s.id, version: s.version });
  }

  const saved = defaultSkillsStore(state).set(validated, principal.actor);
  state.ledger.append({
    timestamp: new Date().toISOString(),
    agentId: 'factory',
    type: 'action',
    action: 'DEFAULT_SKILLS_SET',
    actor: principal.actor,
    payloadSha256: payloadHash({ skills: validated, ...(reason ? { reason } : {}) }),
  });

  json(res, 200, { ok: true, ...saved });
}

/** Handles the skill registry and catalog routes. Returns false for any other path or method. */
export async function handleSkills(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  if (path === '/api/v1/registry/skills' && req.method === 'POST') {
    await register(state, req, res);
    return true;
  }

  const checks = path.match(CHECKS);
  if (checks && req.method === 'POST') {
    await rerunChecks(state, req, res, decode(checks[1]), decode(checks[2]));
    return true;
  }

  const decision = path.match(DECISION);
  if (decision && req.method === 'POST') {
    await decide(state, req, res, decode(decision[1]), decode(decision[2]), decision[3] as 'approve' | 'reject');
    return true;
  }

  const retire = path.match(RETIRE);
  if (retire && req.method === 'POST') {
    await retireSkill(state, req, res, decode(retire[1]));
    return true;
  }

  const adoptionDecision = path.match(ADOPTION_DECISION);
  if (adoptionDecision && req.method === 'POST') {
    await decideAdoption(state, req, res, decode(adoptionDecision[1]), decode(adoptionDecision[2]), adoptionDecision[3] as 'approve' | 'reject');
    return true;
  }

  const agentSkills = path.match(AGENT_SKILLS);
  if (agentSkills && req.method === 'GET') {
    await agentSkillsList(state, req, res, decode(agentSkills[1]));
    return true;
  }
  if (agentSkills && req.method === 'POST') {
    await requestAdoption(state, req, res, decode(agentSkills[1]));
    return true;
  }

  const agentSkillHolds = path.match(AGENT_SKILL_HOLDS);
  if (agentSkillHolds && (req.method === 'PUT' || req.method === 'PATCH')) {
    await updateSkillHolds(state, req, res, decode(agentSkillHolds[1]), decode(agentSkillHolds[2]), req.method === 'PUT' ? 'replace' : 'merge');
    return true;
  }

  const agentSkill = path.match(AGENT_SKILL);
  if (agentSkill && req.method === 'PATCH') {
    await updateSkillHolds(state, req, res, decode(agentSkill[1]), decode(agentSkill[2]), 'merge');
    return true;
  }
  if (agentSkill && req.method === 'DELETE') {
    await removeAdoption(state, req, res, decode(agentSkill[1]), decode(agentSkill[2]));
    return true;
  }

  // S3b (D15): with the grant store configured, skill ownership moves through the two-phase grant transaction.
  if (state.grants) {
    const grantTransfer = path.match(SKILL_GRANT_TRANSFER);
    if (grantTransfer && (req.method === 'POST' || (req.method === 'GET' && !grantTransfer[2]))) {
      await handleSkillGrantTransfer(state, req, res, decode(grantTransfer[1]), grantTransfer[2] as 'accept' | 'decline' | 'cancel' | undefined);
      return true;
    }
  }

  const transfer = path.match(SKILL_TRANSFER);
  if (transfer && req.method === 'POST') {
    await requestTransfer(state, req, res, decode(transfer[1]));
    return true;
  }

  const transferAccept = path.match(SKILL_TRANSFER_ACCEPT);
  if (transferAccept && req.method === 'POST') {
    await acceptTransfer(state, req, res, decode(transferAccept[1]));
    return true;
  }

  const transferCancel = path.match(SKILL_TRANSFER_CANCEL);
  if (transferCancel && req.method === 'POST') {
    await cancelTransfer(state, req, res, decode(transferCancel[1]));
    return true;
  }

  const transferAdmin = path.match(SKILL_TRANSFER_ADMIN);
  if (transferAdmin && req.method === 'POST') {
    await adminTransfer(state, req, res, decode(transferAdmin[1]));
    return true;
  }

  const groupAssign = path.match(SKILL_GROUP);
  if (groupAssign && req.method === 'PUT') {
    await assignSkillGroup(state, req, res, decode(groupAssign[1]));
    return true;
  }
  if (groupAssign && req.method === 'DELETE') {
    await unassignSkillGroup(state, req, res, decode(groupAssign[1]));
    return true;
  }

  const publish = path.match(SKILL_PUBLISH);
  if (publish && req.method === 'POST') {
    await requestPublish(state, req, res, decode(publish[1]));
    return true;
  }

  const publishDecide = path.match(SKILL_PUBLISH_DECIDE);
  if (publishDecide && req.method === 'POST') {
    await decidePublish(state, req, res, decode(publishDecide[1]));
    return true;
  }

  const unpublish = path.match(SKILL_UNPUBLISH);
  if (unpublish && req.method === 'POST') {
    await unpublishSkill(state, req, res, decode(unpublish[1]));
    return true;
  }

  const retireDirect = path.match(SKILL_RETIRE_DIRECT);
  if (retireDirect && req.method === 'POST') {
    await retireSkill(state, req, res, decode(retireDirect[1]));
    return true;
  }

  if (path === '/api/v1/skills/defaults') {
    if (req.method === 'GET') {
      await getDefaultSkills(state, req, res);
      return true;
    }
    if (req.method === 'PUT') {
      await setDefaultSkills(state, req, res);
      return true;
    }
    return false;
  }

  if (req.method !== 'GET') return false;

  const pkgFiles = path.match(PACKAGE_FILES);
  if (pkgFiles) {
    await getPackageFiles(state, req, res, decode(pkgFiles[1]), decode(pkgFiles[2]));
    return true;
  }

  const pkgFile = path.match(PACKAGE_FILE);
  if (pkgFile) {
    await getPackageFile(state, req, res, decode(pkgFile[1]), decode(pkgFile[2]));
    return true;
  }

  if (path === '/api/v1/skills') {
    const principal = await requirePrivilege(req, res, state, 'skills.read');
    if (!principal) return true;
    const registry = skillRegistry(state);
    const viewer = viewerOf(state, principal);
    const defMap = new Map(activeDefaultSkills(state).map((d) => [d.id, d.version]));
    json(
      res,
      200,
      registry
        .ids()
        .map((id) => {
          const s = summarizeSkill(registry, id);
          return s ? enrichSkillSummaryOwner(state, s) : undefined;
        })
        .filter((s): s is NonNullable<typeof s> => !!s && skillVisibleTo(s, viewer))
        .map((s) => {
          const defaultVersion = defMap.get(s.id);
          return {
            ...s,
            ...(defaultVersion ? { defaultVersion } : {}),
            adopters: adoptersOf(state, s.id),
          };
        }),
    );
    return true;
  }

  const adoptersPath = path.match(ADOPTERS);
  if (adoptersPath) {
    const principal = await requirePrivilege(req, res, state, 'skills.read');
    if (!principal) return true;
    const id = decode(adoptersPath[1]);
    const rawSummary = summarizeSkill(skillRegistry(state), id);
    const summary = rawSummary ? enrichSkillSummaryOwner(state, rawSummary) : undefined;
    if (!summary || !skillVisibleTo(summary, viewerOf(state, principal))) return json(res, 404, { error: 'not_found', id }), true;
    json(res, 200, adoptersOf(state, id).map((a) => {
      const latest = summary.latestApproved;
      return { ...a, upgradeAvailable: !!latest && a.state === 'approved' && latest !== a.version };
    }));
    return true;
  }

  const one = path.match(ONE_SKILL);
  if (one) {
    const principal = await requirePrivilege(req, res, state, 'skills.read');
    if (!principal) return true;
    const registry = skillRegistry(state);
    const id = decode(one[1]);
    const rawSummary = summarizeSkill(registry, id);
    const summary = rawSummary ? enrichSkillSummaryOwner(state, rawSummary) : undefined;
    // SK7: a private skill the viewer may not see does not exist for them.
    if (!summary || !skillVisibleTo(summary, viewerOf(state, principal))) return json(res, 404, { error: 'not_found', id }), true;
    const def = activeDefaultSkills(state).find((d) => d.id === id);
    json(res, 200, {
      ...summary,
      ...(def ? { defaultVersion: def.version } : {}),
      versions: registry.versions(id),
      adopters: adoptersOf(state, id),
    });
    return true;
  }

  const ver = path.match(ONE_VERSION);
  if (ver) {
    const principal = await requirePrivilege(req, res, state, 'skills.read');
    if (!principal) return true;
    const [id, version] = [decode(ver[1]), decode(ver[2])];
    const rec = skillRegistry(state).get(id, version);
    const owner = rec ? ownerOf(rec) : undefined;
    const contentOwner = rec ? (resolveSkillContentOwner(state, id, rec) ?? (rec.owner ?? rec.registeredBy)) : undefined;
    if (!rec || !skillVisibleTo({ visibility: visibilityOf(rec), ...(owner ? { owner } : {}), ...(contentOwner ? { userOwner: contentOwner } : {}) }, viewerOf(state, principal))) return json(res, 404, { error: 'not_found', id, version }), true;
    json(res, 200, rec);
    return true;
  }

  return false;
}

/**
 * S20 (D27): admit a registered, pending skill version through the content admission gate. The same effects as an
 * approval through `POST /registry/skills/:id/versions/:version/approve` (SK1 checks passed, not retired, `SKILL_APPROVED`
 * ledgered, a private skill auto-adopted by its owner agent), called only after every admission gate has passed.
 */
export async function admitSkillVersion(
  state: FactoryState,
  rec: SkillVersionRecord,
  principal: Principal,
): Promise<{ ok: true; record: SkillVersionRecord } | { ok: false; error: string }> {
  if (rec.retired || isRetiring(state, rec.id)) return { ok: false, error: 'skill_retired' };
  if (rec.tests !== 'passed') return { ok: false, error: rec.tests === 'failed' ? 'checks_failed' : 'checks_pending' };
  if (rec.status !== 'pending') return { ok: false, error: `already_${rec.status}` };
  const now = new Date().toISOString();
  const next: SkillVersionRecord = { ...rec, status: 'approved', decidedBy: principal.actor, decidedAt: now };
  delete next.revoked;
  delete next.reason;
  skillRegistry(state).save(next);
  state.ledger.append({
    timestamp: now,
    agentId: ledgerKey(rec.id, rec.version),
    type: 'action',
    action: 'SKILL_APPROVED',
    actor: principal.actor,
    commit: rec.commit,
  });
  await autoAdoptPrivate(state, next, principal);
  return { ok: true, record: next };
}

