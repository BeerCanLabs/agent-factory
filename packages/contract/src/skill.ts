import { z } from 'zod';
import { addonActionIssue, addonOfRoute } from './addon.js';
import { canonicalArchetype, connectionSchema, credentialSource, secretName } from './schema.js';

/**
 * `skill.yaml`: what a skill is and what it needs (DESIGN_AUTHORITY.md §6.14 SK1, SK2).
 *
 * A skill's requirements are a request, never a grant: what a skill can do inside an agent is bounded by that agent's
 * policy (E7, E8). A skill holds no secret (S1): it names the credentials it needs, the Keymaster holds them and the
 * gatekeeper-egress injects them. Unknown keys are refused, so a value can never ride along in the manifest.
 *
 * A skill is public (any agent may be given it) or private (it names one owner agent and only that agent may adopt it,
 * SK1, SK3). It declares its actions (SK2): each names the route, method and path it takes and says `hold: true`
 * (human-in-the-loop, E9) or `hold: false` (autonomous). Declared action holds propagate as defaults on adoption, may
 * only be tightened (`hold: false` -> `true`, never loosened, D31/S23), and are enforced at `gatekeeper-egress`.
 */

/** Semantic Versioning 2.0.0 (https://semver.org), without a leading `v`. */
export const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

/** Skill ids are kebab-case: lowercase letters and digits, words joined by single hyphens. */
export const SKILL_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const skillCredentialSchema = z
  .object({
    name: secretName,
    source: credentialSource.optional(),
    description: z.string().optional(),
  })
  .strict();

export const skillRequiresSchema = z
  .object({
    routes: z.array(z.string().min(1)).default([]),
    connections: z.array(connectionSchema).default([]),
    credentials: z.array(skillCredentialSchema).default([]),
    models: z.array(z.string().min(1)).default([]),
  })
  .strict();

export const SKILL_VISIBILITIES = ['public', 'private'] as const;
export type SkillVisibility = (typeof SKILL_VISIBILITIES)[number];

/** #770 (AM2, E9): whether a skill's results carry personal-assistant protected data or public data. */
export const SKILL_DATA_CLASSES = ['protected', 'public'] as const;
export type SkillDataClass = (typeof SKILL_DATA_CLASSES)[number];

/** #770 / #784 / #787: standard privacy categories for personal-assistant protected data. */
export const SKILL_DATA_CATEGORIES = ['mail', 'calendar', 'files', 'health', 'finance', 'contacts', 'conversations'] as const;
export type SkillDataCategory = (typeof SKILL_DATA_CATEGORIES)[number];

/** An agent id, as a skill's `owner` names it: lowercase letters, digits, `-` and `_`. */
export const SKILL_OWNER = /^[a-z0-9][a-z0-9_-]*$/;

export const SKILL_ACTION_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;

/** Action ids are lowercase letters and digits, words joined by single hyphens or underscores (e.g. post-message, send_email). */
export const SKILL_ACTION_ID = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;

/**
 * One thing a skill does at a system (E11): the route it goes through, the method and the path. `hold` has no default
 * (E9: there is no factory default): the author says true (a person approves the exact request first) or false.
 */
export const skillActionSchema = z
  .object({
    id: z.string().max(64).regex(SKILL_ACTION_ID, 'action id must be lowercase kebab-case or snake_case (e.g. post-message or send_email)'),
    route: z.string().min(1),
    method: z.enum(SKILL_ACTION_METHODS),
    path: z.string().max(512).regex(/^\/(?!\/)[^\s?#]*$/, 'action path must start with a single "/" and hold no query, fragment or spaces'),
    hold: z.boolean({
      required_error: 'action must declare hold: true (a person approves it first) or hold: false (autonomous); there is no default (E9)',
      invalid_type_error: 'hold must be true or false',
    }),
  })
  .strict();

export const skillSmokeSchema = z
  .object({
    action: z.string().max(64).regex(SKILL_ACTION_ID, 'smoke action must be a lowercase kebab-case or snake_case action id'),
    input: z.record(z.unknown()).default({}),
    dryRun: z.boolean().optional(),
  })
  .strict();
export type SkillSmoke = z.infer<typeof skillSmokeSchema>;

export const skillManifestSchema = z
  .object({
    id: z.string().max(64).regex(SKILL_ID, 'skill id must be kebab-case (e.g. discord-progress)'),
    version: z.string().max(64).regex(SEMVER, 'version must be a semantic version (e.g. 1.2.0)'),
    name: z.string().min(1),
    description: z.string().min(1),
    language: z.string().regex(/^[a-z][a-z0-9-]*$/, 'language must be a lowercase name (e.g. python, node)'),
    entry: z
      .string()
      .min(1)
      .refine((e) => !e.startsWith('/') && !e.split(/[\\/]/).includes('..'), 'entry must be a module or a path inside the skill'),
    visibility: z.enum(SKILL_VISIBILITIES).default('public'),
    owner: z.string().max(64).regex(SKILL_OWNER, 'owner must be an agent id (lowercase letters, digits, - and _)').optional(),
    dataClass: z.enum(SKILL_DATA_CLASSES).optional(),
    dataCategory: z.enum(SKILL_DATA_CATEGORIES).optional(),
    requires: skillRequiresSchema.default({}),
    actions: z.array(skillActionSchema).default([]),
    /** RT8: tools (by the name `tools()` gives them) that may run beside one another. Absent or empty means none. */
    parallelTools: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'parallelTools must list tool names')).max(64).optional(),
    smoke: skillSmokeSchema.optional(),
  })
  .strict();

export type SkillManifest = z.infer<typeof skillManifestSchema>;
export type SkillAction = z.infer<typeof skillActionSchema>;
export type SkillRequires = z.infer<typeof skillRequiresSchema>;
export type SkillCredential = z.infer<typeof skillCredentialSchema>;

/**
 * #770 AC2: a skill that omits `dataClass` defaults to `protected` when adopted by a `personal-assistant` agent
 * (or when the archetype is unknown). A declared `dataCategory` is always `protected`.
 */
export function effectiveSkillDataClass(
  manifest?: Pick<SkillManifest, 'dataClass' | 'dataCategory'> | null,
  archetype?: unknown,
): SkillDataClass {
  if (manifest?.dataCategory !== undefined) return 'protected';
  if (manifest?.dataClass === 'public') return 'public';
  if (manifest?.dataClass === 'protected') return 'protected';
  if (archetype === undefined || archetype === null) return 'protected';
  return canonicalArchetype(archetype) === 'personal-assistant' ? 'protected' : 'public';
}

/** The methods that only read (RT8). */
const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);

/** RT8: why a skill may not use `parallelTools`: it declares no actions, or one that is not a read. Undefined means it may. */
export function parallelToolsIssue(manifest: Pick<SkillManifest, 'actions'>): string | undefined {
  const actions = manifest.actions ?? [];
  if (!actions.length) return 'parallelTools needs declared actions, all of them reads (GET or HEAD); this skill declares none (RT8)';
  const write = actions.find((a) => !READ_METHODS.has(a.method));
  return write && `parallelTools is only for a skill whose every action is a read (GET or HEAD); action "${write.id}" is ${write.method} (RT8)`;
}

/** RT8: the tools of this skill that may run together. Empty unless the manifest names them and every action is a read. */
export function parallelToolsOf(manifest?: Pick<SkillManifest, 'actions' | 'parallelTools'> | null): string[] {
  return manifest?.parallelTools?.length && !parallelToolsIssue(manifest) ? [...manifest.parallelTools] : [];
}

export type SkillIssue = { path: string; message: string };
export type SkillValidation = { ok: true; manifest: SkillManifest } | { ok: false; issues: SkillIssue[] };

/** Per-action default hold policy declared in `skill.yaml` (`{ [action.id]: action.hold }`, D31, S23). */
export function skillActionHoldDefaults(manifest?: { actions?: ReadonlyArray<Pick<SkillAction, 'id' | 'hold'>> } | null): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const action of manifest?.actions ?? []) {
    out[action.id] = action.hold;
  }
  return out;
}

/** Validates a parsed `skill.yaml` against the schema, filling defaults (public, and an absent `requires` or `actions` list is empty). */
export function validateSkillManifest(raw: unknown): SkillValidation {
  const parsed = skillManifestSchema.safeParse(raw);
  if (parsed.success) return { ok: true, manifest: parsed.data };
  return {
    ok: false,
    issues: parsed.error.issues.map((i) => ({ path: i.path.length ? i.path.join('.') : '(root)', message: i.message })),
  };
}

/** A gatekeeper-egress route id or a factory model name: a plain name, never a host, URL, port or provider path. */
const PLAIN_ROUTE = /^[a-z0-9][a-z0-9_-]*$/;
const PLAIN_MODEL = /^[a-z0-9][a-z0-9._-]*$/;
const LOOKS_LIKE_HOST = /(^[a-z]+:\/\/)|[/:@]|(^\d+\.\d+\.\d+\.\d+$)|(\.[a-z]{2,}$)/i;

export type SkillDesignOptions = {
  /** Provider keys only the gatekeeper-egress holds (FACTORY_GATEKEEPER_EGRESS_HELD_SECRETS); never declared by a skill. */
  gatekeeperEgressHeld?: Iterable<string>;
};

/**
 * The design rules a skill's manifest must meet at admission (SK1, SK2, E1, E5, S1). Returns refusal reasons; empty
 * means the manifest passes. Code-level checks (tests, build, provider SDKs) belong to the build step (TSK-054).
 *
 * - Routes are gatekeeper-egress route ids. A skill never declares a raw host: no host-level egress (E1).
 * - Models are factory model names, metered through a provider route (E5, M1), never a provider-qualified id or URL.
 * - A credential the gatekeeper-egress already holds for the platform (a model provider key) needs no declaration
 *   and is refused: declaring it would ask for a platform key to be put in reach of the skill (S1, E5).
 * - A private skill names its owner agent and a public skill names none (SK1).
 * - An action goes through a route the skill declares, has a unique id, and a path that is a path, never a URL (E1, E11).
 * - Only a skill whose every declared action is a read may name `parallelTools` (RT8).
 * - Names are declared once each.
 */
export function skillDesignIssues(manifest: SkillManifest, opts: SkillDesignOptions = {}): SkillIssue[] {
  const issues: SkillIssue[] = [];
  const held = new Set(opts.gatekeeperEgressHeld ?? []);
  const dupes = (list: string[], path: string) => {
    const seen = new Set<string>();
    for (const v of list) {
      if (seen.has(v)) issues.push({ path, message: `"${v}" is declared more than once` });
      seen.add(v);
    }
  };

  manifest.requires.routes.forEach((r, i) => {
    if (addonOfRoute(r)) return; // §6.20 AS6: an add-on's own route.
    if (LOOKS_LIKE_HOST.test(r) || r.includes('.')) {
      issues.push({ path: `requires.routes.${i}`, message: `"${r}" is a host, not a route: skills declare gatekeeper-egress routes only, never raw hosts (E1, SK2)` });
    } else if (!PLAIN_ROUTE.test(r)) {
      issues.push({ path: `requires.routes.${i}`, message: `"${r}" is not a plain route id (lowercase letters, digits, - and _)` });
    }
  });
  dupes(manifest.requires.routes, 'requires.routes');

  manifest.requires.models.forEach((m, i) => {
    if (!PLAIN_MODEL.test(m) || LOOKS_LIKE_HOST.test(m)) {
      issues.push({ path: `requires.models.${i}`, message: `"${m}" is not a plain model name: skills name factory models, never a provider id, host or URL (E5, M1)` });
    }
  });
  dupes(manifest.requires.models, 'requires.models');

  manifest.requires.credentials.forEach((c, i) => {
    if (held.has(c.name)) {
      issues.push({ path: `requires.credentials.${i}`, message: `${c.name} is a platform key the gatekeeper-egress holds; it needs no declaration (declare the route or model instead, S1, E5)` });
    }
  });
  dupes(manifest.requires.credentials.map((c) => c.name), 'requires.credentials');
  dupes(manifest.requires.connections.map((c) => c.provider), 'requires.connections');

  if (manifest.visibility === 'private' && !manifest.owner) {
    issues.push({ path: 'owner', message: 'a private skill must name its owner agent (SK1)' });
  }
  if (manifest.visibility === 'public' && manifest.owner) {
    issues.push({ path: 'owner', message: `a public skill has no owner; "${manifest.owner}" is named, so declare visibility: private or drop owner (SK1)` });
  }
  if (manifest.dataClass === 'public' && manifest.dataCategory !== undefined) {
    issues.push({ path: 'dataCategory', message: `a public skill cannot declare a protected dataCategory ("${manifest.dataCategory}") (AM2, #770)` });
  }

  const routes = new Set(manifest.requires.routes);
  manifest.actions.forEach((a, i) => {
    if (!routes.has(a.route)) {
      issues.push({ path: `actions.${i}.route`, message: `action "${a.id}" uses route "${a.route}", which the skill does not declare in requires.routes (E8, E11)` });
    }
    const onAddon = addonOfRoute(a.route) !== undefined && addonActionIssue(a.method, a.path);
    if (onAddon) issues.push({ path: `actions.${i}`, message: `action "${a.id}" at an add-on: ${onAddon} (AS6)` });
    if (a.path.includes('://')) {
      issues.push({ path: `actions.${i}.path`, message: `action "${a.id}" path is a URL, not a path: actions go through a route, never a host (E1, E11)` });
    }
  });
  dupes(manifest.actions.map((a) => a.id), 'actions');

  if (manifest.parallelTools?.length) {
    const refused = parallelToolsIssue(manifest);
    if (refused) issues.push({ path: 'parallelTools', message: refused });
    dupes(manifest.parallelTools, 'parallelTools');
  }

  if (manifest.smoke) {
    const act = manifest.actions.find((a) => a.id === manifest.smoke!.action);
    if (manifest.actions.length > 0 && !act) {
      issues.push({ path: 'smoke.action', message: `smoke action "${manifest.smoke.action}" is not declared in actions (SK1, SK2)` });
    }
    if (act?.hold === true && manifest.smoke.dryRun !== true) {
      issues.push({ path: 'smoke.dryRun', message: `smoke action "${manifest.smoke.action}" has hold: true and requires dryRun: true (SK1, E9)` });
    }
  }

  return issues;
}
