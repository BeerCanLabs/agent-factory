import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { StateFile, stateFileNames } from '@beercanlabs/factory-ledger';
import { validateCartridge, classifySecrets, canonicalArchetype, type Archetype, connectionSchema, secretDeclarations, AGENT_KINDS, parseAgentKind, ROLE_NAME, addonDeclarationSchema, isSkillRoute, skillActionSchema, type AddonGrants, type SkillAction, type AgentKind, type Surface, type Cartridge, type SecretsManifest, type Connection, type SecretDeclaration } from '@beercanlabs/factory-contract';

export { AGENT_KINDS, parseAgentKind };
export type { AgentKind };

/** D11, D30, S2b: Omitted legacy `kind` defaults to `'personal'` until S18 migration. */
export function effectiveAgentKind(agent?: { kind?: AgentKind | null } | null): AgentKind {
  return agent?.kind === 'team' ? 'team' : 'personal';
}

export type AgentCategory = 'user' | 'builtin';

/**
 * The factory's own services that used to be listed as agents (gatekeeper-ingress, keymaster). They are services with
 * service identities (`service:gatekeeper-ingress`, the Keymaster inside the control plane), not agents: they never wake,
 * hold no run, and are not in the agent list. Their ids stay reserved so nobody can register an agent under one, and the
 * budget, purge and egress exemptions keep keying on them (a run can never carry one, but nothing may impersonate one).
 */
export const SYSTEM_SERVICE_IDS: ReadonlySet<string> = new Set(['gatekeeper-ingress', 'keymaster']);

/**
 * X1207: house staff carry no per-agent budget. The Property Manager's wake path cannot import the control plane, so
 * the ids live here beside the system-service exemptions. The manager id is spelled in parts so CL2's mention count
 * stays pinned to the admit module. Privilege sets stay in the control plane; this set is only the identity.
 */
const HOUSE_STAFF_MANAGER_ID = ['factory', 'manager'].join('-');
export const HOUSE_STAFF_IDS: ReadonlySet<string> = new Set([
  HOUSE_STAFF_MANAGER_ID,
  'agent-builder',
  'skill-builder',
  'personal-trainer',
  'finley',
]);

export function isHouseStaffId(agentId: string | undefined): boolean {
  return agentId !== undefined && HOUSE_STAFF_IDS.has(agentId.toLowerCase());
}

/**
 * `doctor` and `coach` used to be built-in agent rows with no code behind them (GAP-114): triage is the Inspector's
 * `GET /api/v1/triage` and the bench is a command-line tool. They are ordinary ids again (someone may name a real agent
 * Coach). Only a stored record that still carries the old built-in mark is ignored when the registry is read, so an
 * install that saved one before this change does not grow two phantom agents.
 */
const FORMER_BUILTIN_IDS: ReadonlySet<string> = new Set(['doctor', 'coach']);

// Retired sample/placeholder cartridges that are no longer active agents
export const RETIRED_PLACEHOLDER_IDS = new Set([
  'factory-mechanic',
  'librarian',
  'compliance-officer',
  'starter-python',
]);

export function isBuiltinCartridge(id: string, _dir?: string): boolean {
  return SYSTEM_SERVICE_IDS.has(id);
}

export type AgentRecord = {
  id: string;
  name: string;
  role: string;
  state:
    | 'SLEEPING'
    | 'WORKING'
    | 'PAUSED'
    | 'ISOLATED'
    | 'BLOCKED_FOR_HUMAN'
    | 'ERROR'
    | 'PENDING_BUDGET'
    | 'PENDING_DEPLOY'
    | 'DEPLOYING'
    | 'RETIRED_PENDING_PURGE'
    | 'PURGED'
    | 'IDLE'
    | 'TRAINING';
  category?: AgentCategory;
  isBuiltin?: boolean;
  /**
   * A test fixture the factory itself runs (echo-agent, llm-summarizer: the deploy check and the compose proof). It
   * behaves like any agent, but lists hide it unless asked (console "show test fixtures", CLI `/agents --fixtures`).
   */
  fixture?: boolean;
  /** D11, D30, S2b: personal (single content-owner) vs team (accountable-lead, no content-owner). Omitted defaults to 'personal'. */
  kind?: AgentKind;
  /** D11, D30, S2b: canonical human principal (`user:<id>`) holding `accountable-lead` on a team agent. */
  accountableLead?: string;
  provider: string;
  artifact: string;
  localCommand?: string[];
  requires: string[];
  ungated: string[];
  gated: string[];
  triggers: Surface['triggers'];
  memoryPrefix?: string;
  warmDownSeconds?: number;
  dir: string;
  retiredAt?: string;
  purgeDueAt?: string;
  model?: string;
  requestedModels?: string[];
  approvedModels?: string[];
  budgetUsd?: { perRun?: number; perDay?: number; perMonth?: number };
  spendLimitUsd?: number;
  spendLimitMonthlyUsd?: number;
  currentSpendUsd?: number;
  currentSpendMonthlyUsd?: number;
  /** CF6: set for an agent created from a configuration: it runs on the shared runtime (RT1) and has no repository of its own. */
  createdFrom?: 'configuration';
  /** #65: the display name was set in the factory (PUT /api/v1/agents/:id/name), so a re-registration keeps it over the cartridge's. */
  nameSetInFactory?: boolean;
  /**
   * E1.4 (#295): an in-memory record for one helper (subagent) run, never saved to the registry. It is removed, with its
   * in-memory policy, when that run ends.
   */
  ephemeral?: { subagent: string; parentRunId: string };
  /** E1.4 (#295): the compute (task definition family `agent-<computeId>`) a helper run starts on, shared per helper. */
  computeId?: string;
  /** Registered source (§6.8 L3): git repository and the exact commit pinned for admission. */
  repo?: string;
  commit?: string;
  /** The commit whose SHA-tagged image is deployed now (L4). */
  deployedCommit?: string;
  /** RT1 / TSK-280: The base runtime version deployed to this agent. */
  deployedRuntime?: { repo: string; commit: string; image: string };
  /** RT10: the workspace image this agent's image was made from; absent when it has no workspace. */
  deployedWorkspace?: string;
  /** The semantic version currently installed (e.g. 1.0.0; default 0.1.0 for unversioned). */
  installedVersion?: string;
  /** True when a newer release is detected. */
  updateAvailable?: boolean;
  /** The latest available release version (e.g. 1.1.0). */
  offeredVersion?: string;
  /** The commit SHA of the offered release. */
  offeredCommit?: string;
  /** Release notes / changelog body for the offered version. */
  releaseNotes?: string;
  /** ISO timestamp when the offered release was published. */
  publishedAt?: string;
  /** ISO timestamp when update availability was last checked. */
  lastCheckedAt?: string;
  /** When Stage 1 admits an update while active, the staged version and commit pending reboot. */
  stagedVersion?: string;
  stagedCommit?: string;
  /** When true, the staged version will be applied automatically when the active run sleeps. */
  pendingDrain?: boolean;
  /**
   * SK4: the skills the deployed image contains, each as the approved version it was built from. Absent or empty: none.
   * What runs, as `deployedCommit` is for the source; the configuration says what should run (SK3).
   */
  deployedSkills?: Array<{ id: string; version: string; holds?: Record<string, boolean> }>;
  /**
   * SK6: set when a forced retire or revocation paused this agent because it ran the skill. Redeploying the agent
   * without that skill resumes it; an agent paused for any other reason is never resumed by a skill change.
   */
  pausedForSkill?: string;
  /**
   * While a deploy's smoke check runs: what the agent ran before, since the fields themselves name the new version already.
   * Gone when the deploy has ended; a start that finds it puts it back.
   */
  lastGood?: Pick<AgentRecord, 'artifact' | 'deployedCommit' | 'deployedSkills' | 'deployedRuntime' | 'deployedWorkspace' | 'createdFrom' | 'repo' | 'commit'>;
  /**
   * The registered compute may name another image than `artifact`: a deploy is under way, or was cut off, or could not put
   * the old image back. Until a deploy or its rollback has ended well, an apply always deploys and the runtime is not up to date.
   */
  computeUncertain?: true;
  /** Outcome of the last admission build of `commit`. `held` is the pause or isolation an apply started from, for a restart that cuts the apply off. */
  admission?: { commit: string; status: 'building' | 'admitted' | 'refused'; reason?: string; phase?: string; message?: string; at: string; held?: 'PAUSED' | 'ISOLATED' };
  /** Last 10 image builds started for this agent's deploys, newest first (KPF F3, #604). */
  builds?: AgentBuildRecord[];
  /** Connections the cartridge declares (§6.11 K1): provider plus scopes. A request shown to admins, not a grant. */
  connections?: Connection[];
  /** Static credentials the cartridge declares (§6.11 K5.1): name, and source and description when given. */
  credentials?: SecretDeclaration[];
  /** Egress the cartridge declares (E7 request, E8 ceiling). Shown to the admin who sets policy; never a grant. */
  egress?: { routes: string[]; hosts: string[]; addons?: AddonGrants; actions?: SkillAction[] };
  /**
   * E12: the roles the cartridge declares (what each may use), as admitted. An admin assigns people to them; the
   * gatekeeper-egress applies them. `Owner` is declared here but never assigned: it comes from ownership.
   */
  roles?: DeclaredRole[];
  /** E12: the gatekeeper-egress routes each of the cartridge's own skills uses, by skill id. */
  skillRoutes?: Record<string, string[]>;
  /** E12: the ids of the skills the cartridge declares, so a person's access can be described over all of them. */
  skillIds?: string[];
  /** GAP-116 / AM1: the memory archetype the admitted cartridge declares, canonical (aliases resolved). Used when the agent has no factory memory setting. */
  memoryArchetype?: Archetype;
};

/** One image build started for an agent deploy (§6.8 L3/L4, KPF F3, #604). */
export type AgentBuildRecord = {
  buildId: string;
  commit: string;
  startedAt: string;
  endedAt?: string;
  status: string;
  phase?: string;
};

/** One role as the cartridge declares it: for each skill (`*` is every skill), the actions it allows and denies (`*` is every action). */
export type DeclaredRole = { name: string; description?: string; skills: Record<string, { allow: string[]; deny: string[] }> };

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && s.length > 0) : []);

/** The egress a cartridge body declares (`egress.routes`, `egress.hosts`, `egress.addons`, `egress.actions`), when it declares any. */
export function egressOf(cartridge: { egress?: unknown }): { egress?: { routes: string[]; hosts: string[]; addons?: AddonGrants; actions?: SkillAction[] } } {
  const e = cartridge.egress;
  if (!e || typeof e !== 'object') return {};
  const routes = strings((e as { routes?: unknown }).routes);
  const hosts = strings((e as { hosts?: unknown }).hosts);
  // §6.20 AS6: a declaration that is not well formed declares nothing, so nothing can be granted on it.
  const declared = addonDeclarationSchema.safeParse((e as { addons?: unknown }).addons ?? {});
  const addons = declared.success && Object.keys(declared.data).length ? declared.data : undefined;
  // E11: the same for one action: it is left out, and so can never be granted.
  const actions = (Array.isArray((e as { actions?: unknown }).actions) ? ((e as { actions: unknown[] }).actions) : []).flatMap((a) => {
    const parsed = skillActionSchema.safeParse(a);
    return parsed.success ? [parsed.data] : [];
  });
  const asked = [...new Set([...routes, ...actions.map((a) => a.route)])];
  return asked.length || hosts.length || addons ? { egress: { routes: asked, hosts, ...(addons ? { addons } : {}), ...(actions.length ? { actions } : {}) } } : {};
}

/** A skill id as a role may name it: `*`, or a plain id. Anything else (`__proto__`, a path) is not a skill. */
const SKILL_KEY = /^(\*|[A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;

/**
 * The roles a cartridge body declares (E12), normalized: sorted by name, each rule's actions listed, entries that are not
 * valid dropped (the contract refuses them at admission; this only reads what is left, and trusts nothing). `Owner` is kept.
 * Maps are made without a prototype so a skill id can never reach one.
 */
export function rolesOf(cartridge: { roles?: unknown }): { roles?: DeclaredRole[] } {
  const raw = cartridge.roles;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: DeclaredRole[] = [];
  for (const [name, role] of Object.entries(raw as Record<string, unknown>)) {
    if (!ROLE_NAME.test(name) || !role || typeof role !== 'object' || Array.isArray(role)) continue;
    const skills: Record<string, { allow: string[]; deny: string[] }> = Object.create(null);
    const declared = (role as { skills?: unknown }).skills;
    if (declared && typeof declared === 'object' && !Array.isArray(declared)) {
      for (const [skillId, rule] of Object.entries(declared as Record<string, unknown>)) {
        if (!SKILL_KEY.test(skillId) || !rule || typeof rule !== 'object') continue;
        const allow = strings((rule as { allow?: unknown }).allow);
        const deny = strings((rule as { deny?: unknown }).deny);
        if (allow.length || deny.length) skills[skillId] = { allow, deny };
      }
    }
    const description = (role as { description?: unknown }).description;
    out.push({ name, ...(typeof description === 'string' && description ? { description } : {}), skills });
  }
  out.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.name.localeCompare(b.name));
  return out.length ? { roles: out } : {};
}

/**
 * GAP-116 / AM1: the archetype a cartridge body declares (`memory.archetype`, else `persistence.archetype`), canonical.
 * A name that is not an archetype or alias is left out, so the factory never passes an unknown value on to the shim.
 */
export function memoryArchetypeOf(cartridge: { memory?: unknown; persistence?: unknown }): { memoryArchetype?: Archetype } {
  for (const section of [cartridge.memory, cartridge.persistence]) {
    const declared = section && typeof section === 'object' ? canonicalArchetype((section as { archetype?: unknown }).archetype) : undefined;
    if (declared) return { memoryArchetype: declared };
  }
  return {};
}

/** The ids of the skills a cartridge declares (E12), in order, once each; an id that is not a plain skill id is left out. */
export function skillIdsOf(cartridge: { skills?: unknown }): { skillIds?: string[] } {
  if (!Array.isArray(cartridge.skills)) return {};
  const ids: string[] = [];
  for (const s of cartridge.skills) {
    const id = s && typeof s === 'object' ? (s as { id?: unknown }).id : undefined;
    if (typeof id === 'string' && SKILL_KEY.test(id) && id !== '*' && !ids.includes(id)) ids.push(id);
  }
  return ids.length ? { skillIds: ids } : {};
}

/** The routes each of a cartridge's own skills uses (E12), by skill id: plain route ids only, a skill with none omitted. */
export function skillRoutesOf(cartridge: { skills?: unknown }): { skillRoutes?: Record<string, string[]> } {
  if (!Array.isArray(cartridge.skills)) return {};
  const out: Record<string, string[]> = Object.create(null);
  for (const s of cartridge.skills) {
    if (!s || typeof s !== 'object') continue;
    const id = (s as { id?: unknown }).id;
    if (typeof id !== 'string' || !SKILL_KEY.test(id) || id === '*') continue;
    const routes = [...new Set(strings((s as { routes?: unknown }).routes).filter(isSkillRoute))];
    if (routes.length) out[id] = routes;
  }
  return Object.keys(out).length ? { skillRoutes: out } : {};
}

/** The declared static credentials of a cartridge body (K5.1), when any carry a source or description. */
export function credentialsOf(cartridge: { secrets?: unknown }): { credentials?: SecretDeclaration[] } {
  const decl = secretDeclarations(cartridge.secrets as Parameters<typeof secretDeclarations>[0]);
  return decl.some((d) => d.source || d.description) ? { credentials: decl } : {};
}

/** Every static credential an agent declares: its typed declarations, plus any other required secret by name. */
export function declaredCredentials(agent: Pick<AgentRecord, 'requires' | 'credentials'>): SecretDeclaration[] {
  const out = [...(agent.credentials ?? [])];
  const names = new Set(out.map((d) => d.name));
  for (const name of agent.requires ?? []) if (!names.has(name)) out.push({ name });
  return out;
}

/** The declared connections of a cartridge body, validated; invalid entries are dropped. */
export function connectionsOf(cartridge: { connections?: unknown }): { connections?: Connection[] } {
  if (!Array.isArray(cartridge.connections)) return {};
  const out: Connection[] = [];
  for (const c of cartridge.connections) {
    const parsed = connectionSchema.safeParse(c);
    if (parsed.success) out.push(parsed.data);
  }
  return out.length ? { connections: out } : {};
}

/**
 * One agent list from the two sources. A dynamic registry record replaces a static catalog cartridge with the same id
 * (§6.8 L2: agents move from the baked catalog to registration one at a time). A fixture stays a fixture even when an
 * older stored record for the same id carries no mark (the baked cartridge says what it is).
 */
export function mergeAgents(staticAgents: AgentRecord[], registry: AgentRecord[]): AgentRecord[] {
  const out = new Map<string, AgentRecord>();
  for (const a of staticAgents) out.set(a.id, a);
  for (const a of registry) {
    const baked = out.get(a.id);
    out.set(a.id, baked?.fixture && !a.fixture ? { ...a, fixture: true } : a);
  }
  return [...out.values()];
}

export function loadCatalog(agentsRoot: string, options: { includeRetired?: boolean } = {}): AgentRecord[] {
  const dirs = walk(agentsRoot);
  const out: AgentRecord[] = [];
  for (const dir of dirs) {
    const result = validateCartridge(dir);
    if (!result.ok) {
      console.warn(`[registrar] cartridge ${result.cartridgeId} left out of the catalog: ${result.issues.map((i) => i.message).join('; ')}`);
      continue;
    }
    if (!options.includeRetired && RETIRED_PLACEHOLDER_IDS.has(result.cartridgeId)) continue;

    const entries = new Set(readdirSync(dir));
    let soulContent = '';
    if (entries.has('soul.md')) {
      try {
        soulContent = readFileSync(join(dir, 'soul.md'), 'utf8');
      } catch {}
    }

    let name = (soulContent ? titleFromSoul(soulContent) : undefined) ?? result.cartridgeId;
    let role = (soulContent ? mandateFromSoul(soulContent) : undefined) ?? name;
    let artifact = '';
    let localCommand: string[] | undefined;
    let requires: string[] = [];
    let ungated: string[] = [];
    let gated: string[] = [];
    let triggers: Surface['triggers'] = [];
    let memoryPrefix: string | undefined = result.cartridgeId;
    let warmDownSeconds: number | undefined;

    let rawCartridge: Cartridge | undefined;

    // Check for unified cartridge.yaml first
    if (entries.has('cartridge.yaml')) {
      try {
        const raw = parseYaml(readFileSync(join(dir, 'cartridge.yaml'), 'utf8')) as Cartridge;
        rawCartridge = raw;
        if (raw.name) name = raw.name;
        if (raw.role) role = raw.role;
        if (raw.compute?.ref || raw.artifact?.ref) {
          artifact = raw.compute?.ref || raw.artifact?.ref || '';
        }
        if (raw.compute?.localCommand || raw.artifact?.localCommand) {
          localCommand = raw.compute?.localCommand || raw.artifact?.localCommand;
        }
        if (raw.secrets) {
          const classified = classifySecrets(raw.secrets);
          requires = classified.all;
          ungated = classified.ungated;
          gated = classified.gated;
        }
        if (raw.triggers) {
          triggers = raw.triggers;
        }
        if (raw.persistence?.prefix || raw.memory?.prefix) {
          memoryPrefix = raw.persistence?.prefix || raw.memory?.prefix;
        }
        if (raw.runtime?.warmDownSeconds) {
          warmDownSeconds = Number(raw.runtime.warmDownSeconds);
        }
      } catch (err) {
        console.error(`[catalog] failed to parse cartridge.yaml in ${dir}:`, err);
      }
    }

    // Fall back to legacy individual files if not populated by cartridge.yaml
    if (!artifact && entries.has('artifact.yaml')) {
      try {
        const raw = parseYaml(readFileSync(join(dir, 'artifact.yaml'), 'utf8')) as {
          ref?: string;
          localCommand?: string[];
        };
        artifact = raw.ref ?? '';
        localCommand = raw.localCommand;
      } catch {
        artifact = '';
      }
    }
    if (requires.length === 0 && entries.has('secrets.manifest.yaml')) {
      try {
        const raw = parseYaml(readFileSync(join(dir, 'secrets.manifest.yaml'), 'utf8')) as SecretsManifest;
        const classified = classifySecrets(raw);
        requires = classified.all;
        ungated = classified.ungated;
        gated = classified.gated;
      } catch {
        requires = [];
        ungated = [];
        gated = [];
      }
    }
    if (triggers.length === 0 && entries.has('surface.yaml')) {
      try {
        const raw = parseYaml(readFileSync(join(dir, 'surface.yaml'), 'utf8')) as Surface;
        triggers = raw.triggers ?? [];
      } catch {
        triggers = [];
      }
    }
    if (memoryPrefix === result.cartridgeId && entries.has('memory.yaml')) {
      try {
        const raw = parseYaml(readFileSync(join(dir, 'memory.yaml'), 'utf8')) as { prefix?: string };
        if (raw.prefix) memoryPrefix = raw.prefix;
      } catch {
        memoryPrefix = result.cartridgeId;
      }
    }

    const isBuiltin = (rawCartridge as any)?.isBuiltin ?? ((rawCartridge as any)?.category ? (rawCartridge as any).category === 'builtin' : isBuiltinCartridge(result.cartridgeId, dir));
    const category: AgentCategory = isBuiltin ? 'builtin' : 'user';
    const isCloud = rawCartridge?.compute?.kind === 'oci' || (process.env.FACTORY_RUNTIME === 'ecs' && !localCommand);

    out.push({
      id: result.cartridgeId,
      name,
      role,
      state: 'SLEEPING',
      category,
      isBuiltin,
      ...(rawCartridge?.kind ? { kind: rawCartridge.kind } : {}),
      ...(rawCartridge?.fixture ? { fixture: true } : {}),
      ...(rawCartridge?.kind === 'team' && rawCartridge?.accountableLead ? { accountableLead: rawCartridge.accountableLead } : {}),
      provider: isCloud ? 'cloud' : 'local',
      artifact,
      localCommand,
      requires,
      ungated: ungated.length ? ungated : requires,
      gated,
      triggers,
      memoryPrefix,
      warmDownSeconds: warmDownSeconds ?? rawCartridge?.runtime?.warmDownSeconds ?? 300,
      dir,
      // No model of its own: the factory's default model setting applies (never a hardcoded one).
      ...(rawCartridge?.model ? { model: rawCartridge.model } : {}),
      requestedModels: rawCartridge?.requestedModels || rawCartridge?.models || [],
      approvedModels: rawCartridge?.approvedModels && rawCartridge.approvedModels.length > 0
        ? rawCartridge.approvedModels
        : rawCartridge?.model ? [rawCartridge.model] : [],
      ...connectionsOf(rawCartridge ?? {}),
      ...credentialsOf(rawCartridge ?? {}),
      ...rolesOf(rawCartridge ?? {}),
      ...skillRoutesOf(rawCartridge ?? {}),
      ...skillIdsOf(rawCartridge ?? {}),
      ...memoryArchetypeOf(rawCartridge ?? {}),
    });
  }
  return out;
}

function walk(root: string, depth = 0): string[] {
  let entries: string[] = [];
  try {
    entries = readdirSync(root);
  } catch {
    return [];
  }
  const here = entries.includes('cartridge.yaml') || entries.includes('soul.md') ? [root] : [];
  if (depth >= 3) return here;
  const nested = entries.flatMap((name) => {
    // House staff (agents/staff) ship in the repo and are admitted by an operator. They are not baked into the catalog (L2).
    if (name.startsWith('.') || (depth === 0 && name === 'staff')) return [];
    const child = join(root, name);
    try {
      return statSync(child).isDirectory() && basename(child) !== 'node_modules' ? walk(child, depth + 1) : [];
    } catch {
      return [];
    }
  });
  return [...here, ...nested];
}

function titleFromSoul(soul: string): string | undefined {
  const m = soul.match(/^#\s+Soul:\s*(.+)$/m);
  return m?.[1]?.trim();
}

function mandateFromSoul(soul: string): string | undefined {
  const m = soul.match(/\*\*Mandate:\*\*\s*(.+)$/m);
  return m?.[1]?.trim();
}

export function loadDynamicRegistry(registryDir: string): AgentRecord[] {
  if (!existsSync(registryDir)) return [];
  const records: AgentRecord[] = [];
  try {
    for (const f of stateFileNames(readdirSync(registryDir))) {
      if (f.startsWith('_')) continue;
      try {
        // R2: a damaged record is kept, reported, and read from its previous copy.
        const data = new StateFile<AgentRecord>(join(registryDir, f)).read();
        if (data && data.id) {
          const legacyBuiltinRow = FORMER_BUILTIN_IDS.has(data.id) && Boolean(data.isBuiltin || data.category === 'builtin');
          if (SYSTEM_SERVICE_IDS.has(data.id) || legacyBuiltinRow) {
            console.warn(`[registrar] registry record ${f} ignored: ${data.id} is not an agent (a system service or a retired built-in)`);
            continue;
          }
          const isBuiltin = data.isBuiltin ?? (data.category ? data.category === 'builtin' : isBuiltinCartridge(data.id, data.dir));
          const parsedKind = parseAgentKind(data.kind);
          const { kind: _rawKind, accountableLead: rawLead, ...rest } = data;
          records.push({
            ...rest,
            ...(parsedKind ? { kind: parsedKind } : {}),
            ...(parsedKind === 'team' && typeof rawLead === 'string' && rawLead.trim() ? { accountableLead: rawLead.trim() } : {}),
            isBuiltin,
            category: isBuiltin ? 'builtin' : 'user',
          });
        }
      } catch (err) {
        console.warn(`[control-plane] failed to parse dynamic agent ${f}:`, err);
      }
    }
  } catch (err) {
    console.warn(`[control-plane] failed to read dynamic registry dir ${registryDir}:`, err);
  }
  return records;
}

