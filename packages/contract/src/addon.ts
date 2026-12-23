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
