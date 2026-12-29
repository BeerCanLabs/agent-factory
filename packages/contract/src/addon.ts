/**
 * §6.20 AS1 to AS4 (GAP-423, TSK-514): an add-on service. A product built for the factory (for example a fleet's
 * product portal) ships a web service; the factory runs it as its own container, reached at `/<name>` on the factory
 * host behind the one front door. Its definition holds no secret (AS4): a credential it needs is kept by the Keymaster.
 */
import { z } from 'zod';

/** A slug that becomes the path `/<name>`. */
export const ADDON_NAME = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

/** Paths the factory already serves at the root of its host; an add-on may not take one. */
export const RESERVED_ADDON_NAMES: ReadonlySet<string> = new Set([
  'api', 'ui', 'bff', 'lens', 'models', 'ws', 'login', 'logout', 'mcp', 'oauth', 'chat', 'garrison', 'connect', 'jwks', 'token', 'authorize', 'revoke',
  'register', 'device', 'device-authorization', 'setup', 'health', 'healthz', 'well-known', 'static', 'assets', 'auth',
  'webhooks', 'hooks', 'admin', 'console', 'factory', 'favicon', 'robots', 'metrics', 'status', 'docs', 'addons', 'routes',
]);

/** Environment names the factory sets for an add-on; settings may not set them. */
export const ADDON_FACTORY_ENV: readonly string[] = ['ADDON_NAME', 'ADDON_BASE_PATH', 'ADDON_DATA_DIR', 'ADDON_OAUTH_CLIENT_ID', 'FACTORY_URL', 'FACTORY_PUBLIC_URL', 'PORT'];

/** §6.20 AS5: the first-party OAuth client the factory registers for an add-on. */
export function addonOAuthClientId(name: string): string {
  return `addon-${name}`;
}

/** E1: the proxy variables (any case) are the factory's alone; a setting can never point the add-on around the egress. */
const PROXY_ENV = /^(?:https?|no|all)_proxy$/i;

/** Whether the factory sets this environment name for an add-on. */
export function isAddonFactoryEnv(key: string): boolean {
  return ADDON_FACTORY_ENV.includes(key) || PROXY_ENV.test(key);
}

/**
 * §6.20 AS6: an agent's calls to an add-on. The gatekeeper-egress route is `addon:<name>`; it is granted in the agent's
 * policy under `addons`, never in `routes`, and never as a host.
 */
const ADDON_ROUTE_PREFIX = 'addon:';

export function addonRoute(name: string): string {
  return `${ADDON_ROUTE_PREFIX}${name}`;
}

/** The add-on a route id names, or undefined when it is not an add-on's route. */
export function addonOfRoute(route: string): string | undefined {
  if (!route.startsWith(ADDON_ROUTE_PREFIX)) return undefined;
  const name = route.slice(ADDON_ROUTE_PREFIX.length);
  return addonNameIssue(name) ? undefined : name;
}

/** The private name the landing zones give an add-on: `factory-addon-<name>`, alone or in the factory's namespace. */
export const ADDON_HOST_PREFIX = 'factory-addon-';

/** Google Cloud names the address itself: `<factory>-addon-<name>-<project number>.<region>.run.app`, or an older form that ends in `.a.run.app`. */
const CLOUD_RUN_ADDON_HOST = /^[a-z0-9-]+-addon-[a-z0-9-]+\.[a-z0-9-]+\.run\.app\.?$/;

/** E1, AS6: whether a host (or a `*.` pattern) is an add-on's own address, which only the `/addons/` route may reach. */
export function isAddonHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\*\./, '');
  return h.startsWith(ADDON_HOST_PREFIX) || CLOUD_RUN_ADDON_HOST.test(h);
}

export const ADDON_ACTION_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
/** `/`, or segments that are plain text or one whole `{name}`. No wildcard, query, encoding or partial template. */
const ADDON_ACTION_PATH = /^\/(?:(?:[A-Za-z0-9._~-]+|\{[A-Za-z0-9_]+\})(?:\/(?:[A-Za-z0-9._~-]+|\{[A-Za-z0-9_]+\}))*)?$/;

/** One thing an agent may do at an add-on. A grant must say whether a person approves it first (E9). */
export type AddonAction = { method: string; path: string; hold: boolean };
export type AddonGrants = Record<string, { actions: AddonAction[] }>;

/** Why a method and path cannot be an add-on action, or undefined. */
export function addonActionIssue(method: unknown, path: unknown): string | undefined {
  if (typeof method !== 'string' || !(ADDON_ACTION_METHODS as readonly string[]).includes(method)) return `method must be one of ${ADDON_ACTION_METHODS.join(', ')}`;
  if (typeof path !== 'string' || path.length > 512 || !ADDON_ACTION_PATH.test(path)) return 'path must be a path inside the add-on whose segments are plain text or {name}; there is no wildcard';
  if (path.split('/').some((s) => s === '.' || s === '..')) return 'path must not hold . or .. segments';
  return undefined;
}

/** Two actions are the same when only the names inside `{}` differ. */
export function addonActionKey(a: { method: string; path: string }): string {
  return `${a.method} ${a.path.replace(/\{[^}]*\}/g, '{}')}`;
}

/** The base address an agent is given for an add-on it may call. */
export function addonUrlVariable(name: string): string {
  return `FACTORY_ADDON_${name.toUpperCase().replace(/-/g, '_')}_URL`;
}

/** What a cartridge declares it needs at add-ons (E8). A declaration only: an admin grants it in the agent's policy. */
export const addonDeclarationSchema = z
  .record(
    z.string(),
    z.object({ actions: z.array(z.object({ method: z.string(), path: z.string(), hold: z.boolean().default(false) }).strict()).min(1).max(200) }).strict(),
  )
  .superRefine((addons, ctx) => {
    for (const [name, a] of Object.entries(addons)) {
      const bad = addonNameIssue(name);
      if (bad) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [name], message: bad });
      a.actions.forEach((x, i) => {
        const why = addonActionIssue(x.method, x.path);
        if (why) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [name, 'actions', i], message: why });
      });
    }
  });

/** Checks the `addons` field of a policy. Returns why it is refused, or undefined. */
export function addonGrantsIssue(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'addons must be an object keyed by add-on name';
  for (const [name, g] of Object.entries(raw as Record<string, unknown>)) {
    const at = `addons.${name.slice(0, 40)}`;
    const bad = addonNameIssue(name);
    if (bad) return `${at}: ${bad}`;
    if (!g || typeof g !== 'object' || Array.isArray(g) || Object.keys(g).some((k) => k !== 'actions')) return `${at} must be { actions: [...] }`;
    const { actions } = g as { actions?: unknown };
    if (!Array.isArray(actions) || !actions.length || actions.length > 200) return `${at}.actions must list 1 to 200 actions`;
    const seen = new Set<string>();
    for (const [i, a] of actions.entries()) {
      if (!a || typeof a !== 'object' || Array.isArray(a) || Object.keys(a).some((k) => !['method', 'path', 'hold'].includes(k))) return `${at}.actions[${i}] must be { method, path, hold }`;
      const { method, path, hold } = a as Record<string, unknown>;
      const why = addonActionIssue(method, path);
      if (why) return `${at}.actions[${i}]: ${why}`;
      if (typeof hold !== 'boolean') return `${at}.actions[${i}].hold is required: true (a person approves it first) or false (E9)`;
      const key = addonActionKey({ method: method as string, path: path as string });
      if (seen.has(key)) return `${at}.actions[${i}] is listed twice`;
      seen.add(key);
    }
  }
  return undefined;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const SECRET_NAME = /(SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|APIKEY|CREDENTIAL|ACCESS_KEY|(?:^|_)KEY(?:$|_))/i;
/** A URL with a user and password in it (`scheme://user:pass@host`). */
const URL_USERINFO = /^[a-z][a-z0-9+.-]*:\/\/[^/@\s]*:[^/@\s]*@/i;
const SECRET_VALUE = /^(fk_|fk1:|ghp_|gho_|ghs_|ghu_|github_pat_|sk-|xox[abpr]-|AKIA|ASIA)|-----BEGIN [A-Z ]*PRIVATE KEY-----/;

/** An image pinned by digest; a mutable tag is refused (the same rule as agent images, §6.8 L4). */
export const PINNED_IMAGE = /^[a-z0-9][a-z0-9._\-/:]*@sha256:[0-9a-f]{64}$/;

export const addonSpecSchema = z
  .object({
    image: z.string().regex(PINNED_IMAGE, 'image must be pinned by digest: <repository>@sha256:<64 hex>'),
    port: z.number().int().min(1).max(65535).default(8080),
    /** Where the factory checks the add-on answers, under its base path (`/<name>/healthz` by default). */
    healthPath: z.string().regex(/^\/[A-Za-z0-9._~\-/]*$/, 'healthPath is a path such as /healthz').max(128).default('/healthz'),
    settings: z.record(z.string()).default({}),
    egress: z.object({ routes: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]*$/)).default([]) }).strict().default({ routes: [] }),
  })
  .strict();

export type AddonSpec = z.infer<typeof addonSpecSchema>;
export type AddonState = 'starting' | 'running' | 'failed';

export type AddonRecord = AddonSpec & {
  name: string;
  path: string;
  state: AddonState;
  health?: string;
  revision: number;
  installedBy: string;
  installedAt: string;
  updatedAt: string;
};

export type AddonFieldError = { field: string; message: string };
export type AddonValidation = { ok: true; value: AddonSpec } | { ok: false; errors: AddonFieldError[] };

export function addonNameIssue(name: string): string | undefined {
  if (!ADDON_NAME.test(name)) return 'an add-on name is a slug of 3 to 32 lowercase letters, digits and -';
  if (RESERVED_ADDON_NAMES.has(name)) return `/${name} is a path the factory already serves`;
  return undefined;
}

/** Checks an add-on definition: the name, a digest-pinned image, and settings that hold no secret. */
export function validateAddon(name: string, input: unknown): AddonValidation {
  const errors: AddonFieldError[] = [];
  const nameIssue = addonNameIssue(name);
  if (nameIssue) errors.push({ field: 'name', message: nameIssue });
  const parsed = addonSpecSchema.safeParse(input ?? {});
  if (!parsed.success) {
    for (const i of parsed.error.issues) errors.push({ field: i.path.join('.') || '(root)', message: i.message });
    return { ok: false, errors };
  }
  for (const [key, value] of Object.entries(parsed.data.settings)) {
    if (!ENV_NAME.test(key)) errors.push({ field: `settings.${key}`, message: 'a setting name is an environment variable name' });
    else if (isAddonFactoryEnv(key)) errors.push({ field: `settings.${key}`, message: `${key} is set by the factory` });
    else if (SECRET_NAME.test(key) || SECRET_VALUE.test(value) || URL_USERINFO.test(value)) {
      errors.push({ field: `settings.${key}`, message: 'a setting may not hold a secret; keep credentials in the Keymaster' });
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: parsed.data };
}
