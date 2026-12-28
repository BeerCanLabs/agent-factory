import { WEBHOOK_SIGNING_PREFIX } from '@beercanlabs/factory-contract';

/**
 * S1: secrets the gatekeeper-egress holds (`FACTORY_GATEKEEPER_EGRESS_HELD_SECRETS`, set by the landing zone from
 * `provider_secret_names`) are injected by the gatekeeper-egress at egress. They are never put in an agent task
 * definition, and the agent's execution role is never granted them.
 */
export function gatekeeperEgressHeldSecrets(env: NodeJS.ProcessEnv = process.env): Set<string> {
  return new Set((env.FACTORY_GATEKEEPER_EGRESS_HELD_SECRETS ?? '').split(',').map((s) => s.trim()).filter(Boolean));
}

/** The secret's bare name: `NOTION_API_KEY` for `NOTION_API_KEY`, `factory/prod/NOTION_API_KEY`, or its ARN. */
export function secretName(secretNameOrArn: string): string {
  const tail = secretNameOrArn.startsWith('arn:aws:') ? secretNameOrArn.split(':').pop() ?? '' : secretNameOrArn;
  // Secrets Manager ARNs end in `-XXXXXX` (6 random characters) after the name.
  const name = tail.replace(/^.*\//, '');
  return secretNameOrArn.startsWith('arn:aws:') ? name.replace(/-[A-Za-z0-9]{6}$/, '') : name;
}

/**
 * E4: the reserved prefix of runtime-added system secrets (`FACTORY_RUNTIME_SECRET_PREFIX`, for example
 * `factory/stage/runtime/`, set by the landing zone). Unset or blank means no prefix applies and only the name list does.
 */
export function runtimeSecretPrefix(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const p = (env.FACTORY_RUNTIME_SECRET_PREFIX ?? '').trim();
  // Blank, or only slashes, is no prefix: it must never match every name.
  if (!p.replace(/\//g, '')) return undefined;
  return p.endsWith('/') ? p : `${p}/`;
}

/**
 * E4-S4: the name a runtime-added system's credential is written and read under, as the secret manager resolves it: the
 * prefix without its leading `factory/<env>/` (`runtime/NAME`), the same relative form `isUnderRuntimePrefix` recognizes.
 * Undefined when there is no prefix.
 */
export function runtimeSecretName(prefix: string | undefined, name: string): string | undefined {
  if (!prefix) return undefined;
  const segments = prefix.split('/').filter(Boolean);
  return `${(segments.length > 2 ? segments.slice(2) : segments.slice(-1)).join('/')}/${name}`;
}

/**
 * True when the secret lives under the reserved runtime prefix. Accepts a full name (`factory/stage/runtime/X`) or an ARN
 * (`...:secret:factory/stage/runtime/X-AbC123`), and also the prefix's last segment as a relative name
 * (`runtime/X`; the prefix minus `factory/<env>/`), which the landing zone resolves under `factory/<env>/`. A bare name has no path, so it never matches.
 */
export function isUnderRuntimePrefix(secretNameOrArn: string, prefix: string | undefined): boolean {
  if (!prefix) return false;
  const full = secretNameOrArn.startsWith('arn:aws:') ? secretNameOrArn.split(':secret:').pop() ?? '' : secretNameOrArn;
  if (full.startsWith(prefix)) return true;
  // The relative form is the prefix without its leading `factory/<env>/`, the same rule as ecs.tf's agent secrets filter.
  const segments = prefix.split('/').filter(Boolean);
  const relative = `${(segments.length > 2 ? segments.slice(2) : segments.slice(-1)).join('/')}/`;
  return full.startsWith(relative);
}

/**
 * Held means never injected into an agent: a name on the held list, any secret under the reserved runtime prefix, or the
 * signing secret of a configured webhook trigger, which only the control plane uses (GAP-555).
 */
export function isHeldSecret(secretNameOrArn: string, held: ReadonlySet<string>, prefix: string | undefined): boolean {
  return held.has(secretName(secretNameOrArn)) || secretName(secretNameOrArn).startsWith(WEBHOOK_SIGNING_PREFIX) || isUnderRuntimePrefix(secretNameOrArn, prefix);
}

/** The secrets that may be delivered to an agent container: every declared secret except gatekeeper-held ones. */
export function agentContainerSecrets(secrets: string[], env: NodeJS.ProcessEnv = process.env): string[] {
  const held = gatekeeperEgressHeldSecrets(env);
  const prefix = runtimeSecretPrefix(env);
  return secrets.filter((s) => !isHeldSecret(s, held, prefix));
}
