import type { ApiKeyStore } from '@beercanlabs/factory-bouncer';
import type { Role } from '@beercanlabs/factory-auth';

/**
 * Fresh install (S10, #376): the gatekeepers sign in with service:<name> machine keys. On an existing deployment the S8
 * import minted them. A fresh install has no import, so the installer creates the keys' secrets
 * (packages/installer, aws.service_keys = installer) and the AWS landing zone hands the control plane the same values as
 * FACTORY_SEED_KEY_<NAME> (`seed_service_keys`). At startup each one is registered by its SHA-256 if the key store does
 * not hold it yet.
 * Unset variables do nothing, so an existing deployment (which never gets them) is unchanged.
 */
export const SERVICE_KEY_SEEDS: ReadonlyArray<{ env: string; owner: string; roles: Role[] }> = [
  // The ingress also wakes agents and hands off messages, which takes operator (bouncer privileges.ts).
  { env: 'FACTORY_SEED_KEY_GATEKEEPER_INGRESS', owner: 'service:gatekeeper-ingress', roles: ['operator', 'gatekeeper-ingress'] },
  { env: 'FACTORY_SEED_KEY_GATEKEEPER_EGRESS', owner: 'service:gatekeeper-egress', roles: ['gatekeeper-egress'] },
];

export type SeedOutcome = { owner: string; outcome: 'created' | 'present' | 'revoked' | 'failed'; error?: string };

/** Registers each seeded key that is set. Never logs or returns a key value; a failure is reported, not thrown. */
export async function seedServiceKeys(keys: Pick<ApiKeyStore, 'importMachineKey'>, env: NodeJS.ProcessEnv = process.env): Promise<SeedOutcome[]> {
  const out: SeedOutcome[] = [];
  for (const s of SERVICE_KEY_SEEDS) {
    const plaintext = (env[s.env] ?? '').trim();
    if (!plaintext) continue;
    try {
      out.push({ owner: s.owner, outcome: await keys.importMachineKey({ owner: s.owner, roles: s.roles, plaintext, by: 'installer:seed' }) });
    } catch (err) {
      out.push({ owner: s.owner, outcome: 'failed', error: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}
