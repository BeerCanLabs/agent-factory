/**
 * Shared pure ECS RunTask `containerOverrides` budget accounting (GAP-300 / TSK-381).
 * Kept in `@beercanlabs/factory-contract` so Gatekeeper policy validation and Property Manager's
 * ECS runtime share one exact accounting rule without creating a cross-service dependency cycle.
 */

import { addonUrlVariable } from './addon.js';

/** ECS RunTask refuses `overrides` longer than this (`Container Overrides length must be at most 8192`). */
export const ECS_OVERRIDES_LIMIT = 8192;

/**
 * 1 KB headroom reserved below `ECS_OVERRIDES_LIMIT` for AWS CLI re-serialization (#678 / #682).
 */
export const ECS_OVERRIDES_CLI_HEADROOM = 1024;

/** Maximum compact JSON UTF-8 byte length allowed for ECS `containerOverrides`. */
export const ECS_OVERRIDES_MAX = ECS_OVERRIDES_LIMIT - ECS_OVERRIDES_CLI_HEADROOM;

/**
 * Fixed `<ROUTE>_BASE_URL` aliases rebuilt inside the agent container by `@beercanlabs/factory-hydrate`'s
 * shim (`gatekeeperEgressEnv`) from `FACTORY_GATEKEEPER_EGRESS_URL` alone.
 * `ecsOverrides()` trims these (along with proxy/SDK keys) when over budget; route-derived
 * `<ROUTE>_BASE_URL` entries outside this set stay in `containerOverrides`.
 */
export const SHIM_REBUILT_ROUTE_BASE_URL_KEYS: ReadonlySet<string> = new Set([
  'FACTORY_MODEL_BASE_URL',
  'ANTHROPIC_BASE_URL',
  'OPENAI_BASE_URL',
  'DISCORD_BASE_URL',
  'BUZZ_BASE_URL',
  'GOOGLE_CALENDAR_BASE_URL',
  'GOOGLE_OAUTH_BASE_URL',
  'GMAIL_BASE_URL',
  'GOOGLE_DRIVE_BASE_URL',
  'GOOGLE_DRIVE_UPLOAD_BASE_URL',
  'GOOGLE_HEALTH_BASE_URL',
  'GOOGLE_STORAGE_BASE_URL',
  'NOTION_BASE_URL',
  'GITHUB_BASE_URL',
  'MOTION_BASE_URL',
  'CLOSING_CLIMB_BASE_URL',
  'LINKEDIN_BASE_URL',
  'X_BASE_URL',
  'TWITTER_BASE_URL',
  'HOME_ASSISTANT_BASE_URL',
]);

/**
 * Worst-case UTF-8 byte budget reserved for the `containerOverrides` JSON envelope and all
 * factory-injected runtime variables that remain after `ecsOverrides()` trims shim-rebuilt egress keys:
 * - JSON wrapper (`{"containerOverrides":[{"name":"<up to 32 chars>","environment":[]}]}`): 85 bytes
 * - `FACTORY_RUN_ID` (UUID + comma): 73 bytes
 * - `FACTORY_RUN_TOKEN` (HS256 JWT with long agent/helper id + comma): 440 bytes
 * - `FACTORY_URL` (~100-char URL + comma): 135 bytes
 * - `FACTORY_GATEKEEPER_EGRESS_URL` (~90-char URL + comma): 145 bytes
 * - `FACTORY_MODEL` (~75-char model id + comma): 120 bytes
 * - `FACTORY_MEMORY_ARCHETYPE` (~32-char archetype + comma): 79 bytes
 * - `FACTORY_MEMORY` (`"false"` on helper/ephemeral runs + comma): 42 bytes
 * - `notebookEnv()` (`FACTORY_NOTEBOOK_MAX_BYTES`, `FACTORY_NOTEBOOK_MAX_DAYS`,
 *   `FACTORY_NOTEBOOK_VOLUMES_DIR`, `FACTORY_VOLUME_REQUESTS_DIR` + commas): 231 bytes
 */
export const FACTORY_FIXED_ENV_HEADROOM_BYTES = 85 + 73 + 440 + 135 + 145 + 120 + 79 + 42 + 231;

/** Minimum headroom reserved for non-rebuilt `<ROUTE>_BASE_URL` entries when `routes` are known (e.g., `models`). */
export const MIN_KNOWN_ROUTES_HEADROOM_BYTES = 260;

/** Default headroom reserved for non-rebuilt `<ROUTE>_BASE_URL` entries when `routes` are not supplied. */
export const DEFAULT_UNKNOWN_ROUTES_HEADROOM_BYTES = 520;

const ROUTE_ENV_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const WORST_CASE_EGRESS_ORIGIN = 'https://' + 'g'.repeat(72); // 80-char egress base URL

/** UTF-8 byte length of a single JSON-serialized ECS `environment` entry (`{"name":...,"value":...}`). */
export function ecsEnvEntryBytes(name: string, value: string): number {
  return Buffer.byteLength(JSON.stringify({ name, value }), 'utf8');
}

/** Builds the ECS `RunTask` `overrides` JSON string and returns both the string and its UTF-8 byte length. */
export function serializeEcsOverrides(workerName: string, env: Record<string, string>): { json: string; bytes: number } {
  const json = JSON.stringify({
    containerOverrides: [
      {
        name: workerName,
        environment: Object.entries(env).map(([name, value]) => ({ name, value })),
      },
    ],
  });
  return { json, bytes: Buffer.byteLength(json, 'utf8') };
}

/**
 * Estimates worst-case UTF-8 bytes consumed by non-rebuilt `<ROUTE>_BASE_URL` variables injected by
 * `gatekeeperEgressEnv` for `routes`.
 */
export function estimateNonRebuiltRoutesBytes(routes?: readonly string[]): number {
  if (routes === undefined) return DEFAULT_UNKNOWN_ROUTES_HEADROOM_BYTES;
  let total = 0;
  const seen = new Set<string>();
  for (const raw of routes) {
    const id = raw.trim();
    if (!ROUTE_ENV_ID.test(id)) continue;
    const envName = `${id.toUpperCase().replace(/-/g, '_')}_BASE_URL`;
    if (SHIM_REBUILT_ROUTE_BASE_URL_KEYS.has(envName) || seen.has(envName)) continue;
    seen.add(envName);
    total += ecsEnvEntryBytes(envName, `${WORST_CASE_EGRESS_ORIGIN}/${id}`) + 1;
  }
  return Math.max(MIN_KNOWN_ROUTES_HEADROOM_BYTES, total);
}

/** Worst-case UTF-8 bytes reserved for ECS containerOverrides wrapper and factory-injected run metadata. */
export function estimateFactoryEcsHeadroomBytes(opts?: { routes?: readonly string[]; addons?: readonly string[] }): number {
  // §6.20 AS6: one `FACTORY_ADDON_<NAME>_URL` for each add-on the agent is granted.
  const addons = (opts?.addons ?? []).reduce((n, name) => n + ecsEnvEntryBytes(addonUrlVariable(name), `${WORST_CASE_EGRESS_ORIGIN}/addons/${name}`) + 1, 0);
  return FACTORY_FIXED_ENV_HEADROOM_BYTES + estimateNonRebuiltRoutesBytes(opts?.routes) + addons;
}

export type PolicyEnvVarSize = {
  name: string;
  rawBytes: number;
  serializedBytes: number;
};

export type PolicyEnvBudgetEvaluation = {
  overBudget: boolean;
  rawBytes: number;
  serializedEntriesBytes: number;
  headroomBytes: number;
  projectedOverridesBytes: number;
  maxEnvSerializedBytes: number;
  limitBytes: number;
  budgetBytes: number;
  largest: PolicyEnvVarSize[];
};

/**
 * Evaluates whether a policy's `env` entries fit inside `ECS_OVERRIDES_MAX` once JSON entry framing,
 * JSON escaping, UTF-8 multi-byte encoding, and worst-case factory runtime headroom are accounted for.
 */
export function evaluatePolicyEnvBudget(
  entries: ReadonlyArray<readonly [string, string]>,
  opts?: { routes?: readonly string[]; addons?: readonly string[] },
): PolicyEnvBudgetEvaluation {
  let rawBytes = 0;
  let serializedEntriesBytes = 0;
  const sizes: PolicyEnvVarSize[] = [];

  for (const [name, value] of entries) {
    const entryRaw = Buffer.byteLength(name, 'utf8') + Buffer.byteLength(value, 'utf8');
    const entrySerialized = ecsEnvEntryBytes(name, value);
    rawBytes += entryRaw;
    serializedEntriesBytes += entrySerialized;
    sizes.push({ name, rawBytes: entryRaw, serializedBytes: entrySerialized });
  }
  if (entries.length > 1) {
    serializedEntriesBytes += entries.length - 1;
  }

  const headroomBytes = estimateFactoryEcsHeadroomBytes(opts);
  const projectedOverridesBytes = serializedEntriesBytes + headroomBytes;
  const maxEnvSerializedBytes = Math.max(0, ECS_OVERRIDES_MAX - headroomBytes);

  sizes.sort((a, b) => b.serializedBytes - a.serializedBytes || b.rawBytes - a.rawBytes || a.name.localeCompare(b.name));

  return {
    overBudget: projectedOverridesBytes > ECS_OVERRIDES_MAX,
    rawBytes,
    serializedEntriesBytes,
    headroomBytes,
    projectedOverridesBytes,
    maxEnvSerializedBytes,
    limitBytes: ECS_OVERRIDES_LIMIT,
    budgetBytes: ECS_OVERRIDES_MAX,
    largest: sizes.slice(0, 3),
  };
}
