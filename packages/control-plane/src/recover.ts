import {
  BREAK_GLASS_OWNER,
  MemoryDocBackend,
  normalizeEmail,
  snapshotSha256,
  type ApiKeyStore,
  type GrantStore,
  type PrincipalStore,
  type VersionedDocBackend,
} from '@beercanlabs/factory-bouncer';
import type { LedgerStore } from '@beercanlabs/factory-ledger';
import { putExistingSecretValue } from '@beercanlabs/factory-secrets-bind';

/**
 * S6 (R9, R11, R12, D5): day-zero bootstrap and out-of-band lockout recovery.
 *
 * Recovery runs with cloud IAM, not factory credentials, so it works even when every admin is unreachable. It writes
 * straight to the principal/grant/key stores. A running control plane holds the single-writer ledger lease, so recovery
 * queues its ledger rows in a recovery outbox. The control plane drains the outbox into the hash-chained ledger and
 * reloads its stores (`drainRecoveryOutbox`). The new break-glass plaintext only ever goes to `writeSecret` and is never
 * returned or printed.
 */

export type Stores = { principals: PrincipalStore; grants: GrantStore };

export type RecoveryEvent = { timestamp: string; action: string; actor: string; subject?: string };
export type RecoveryOutboxDoc = { events: RecoveryEvent[] };

export function activeHumanAdmins(grants: GrantStore): string[] {
  return grants
    .list({ scopeKind: 'fleet' })
    .filter((g) => g.role === 'admin' && g.state === 'active' && g.subject.startsWith('user:'))
    .map((g) => g.subject);
}

export async function ensureAdmin(stores: Stores, email: string, by: string): Promise<string> {
  const norm = normalizeEmail(email);
  const existing = stores.principals.findByEmail(norm);
  const id = existing?.id ?? (await stores.principals.create({ displayName: norm, emails: [norm], by })).id;
  if (!activeHumanAdmins(stores.grants).includes(id)) {
    await stores.grants.grant({ subject: id, scope: { kind: 'fleet' }, role: 'admin', by, granterIsAdmin: true });
  }
  return id;
}

export type BootstrapAdminResult = 'bootstrapped' | 'ignored' | 'unset';

/** Repo path of the lockout recovery runbook (#570). An https URL may override it. */
export const RECOVERY_RUNBOOK_PATH = 'docs/runbooks/lockout-recovery.md';

const RECOVERY_RUNBOOK_URL = /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._~/-]*)?$/;

/**
 * The runbook a verified principal can look up (#605). `FACTORY_RECOVERY_RUNBOOK_URL` is used only when it is an
 * https URL with no userinfo, query, or fragment. Anything else stays the repo path, so a secret never echoes.
 */
export function recoveryRunbookRef(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.FACTORY_RECOVERY_RUNBOOK_URL?.trim() ?? '';
  if (!raw || raw.length > 512 || !RECOVERY_RUNBOOK_URL.test(raw)) return RECOVERY_RUNBOOK_PATH;
  return raw;
}

/** Timestamp of the newest `LOCKOUT_RECOVERED*` ledger row, or null. The row's subject and key id stay off the API. */
export function latestLockoutRecoveredAt(events: readonly { action?: string; timestamp?: string; seq?: number }[]): string | null {
  let best: { at: string; seq: number } | null = null;
  for (const e of events) {
    if (typeof e.action !== 'string' || !e.action.startsWith('LOCKOUT_RECOVERED')) continue;
    if (typeof e.timestamp !== 'string' || e.timestamp.length === 0) continue;
    const seq = typeof e.seq === 'number' ? e.seq : 0;
    if (!best || e.timestamp > best.at || (e.timestamp === best.at && seq > best.seq)) best = { at: e.timestamp, seq };
  }
  return best?.at ?? null;
}

/** FACTORY_BOOTSTRAP_ADMIN applies only while zero active human admins exist; otherwise it is ignored. */
export async function bootstrapAdmin(
  stores: Stores & { ledger: LedgerStore },
  email: string | undefined,
): Promise<BootstrapAdminResult> {
  if (!email?.trim()) return 'unset';
  if (activeHumanAdmins(stores.grants).length > 0) return 'ignored';
  const id = await ensureAdmin(stores, email, 'service:bootstrap');
  stores.ledger.append({
    timestamp: new Date().toISOString(),
    agentId: 'control-plane',
    type: 'action',
    action: 'BOOTSTRAP_ADMIN',
    actor: 'service:bootstrap',
    subject: id,
  });
  return 'bootstrapped';
}

export type RecoverInput = Stores & {
  keys: ApiKeyStore;
  outbox: VersionedDocBackend<RecoveryOutboxDoc>;
  /** The operator's cloud identity (e.g. the STS caller ARN), recorded on the outbox write; ledger rows use service:recovery. */
  operator: string;
  email?: string;
  reseedBreakGlass?: boolean;
  /** Writes the new break-glass plaintext to the secret store. Never log its argument. */
  writeSecret?: (plaintext: string) => Promise<void>;
};

/**
 * The writer `--reseed-break-glass` and online rotation share (#606). `PutSecretValue` on an existing secret only;
 * a missing secret fails and is not created. The plaintext is never logged.
 */
export function breakGlassSecretWriter(secretId: string): (plaintext: string) => Promise<void> {
  const id = secretId.trim();
  if (!id) throw new Error('break-glass secret id is empty');
  return (plaintext) => putExistingSecretValue(id, plaintext);
}

export async function recoverLockout(input: RecoverInput): Promise<{ adminId?: string; breakGlassKeyId?: string }> {
  if (!input.email && !input.reseedBreakGlass) throw new Error('nothing to recover: pass an email and/or reseed the break-glass key');
  if (input.reseedBreakGlass && !input.writeSecret) throw new Error('reseeding the break-glass key needs a secret writer');
  const actor = `service:recovery`;
  const events: RecoveryEvent[] = [];
  const out: { adminId?: string; breakGlassKeyId?: string } = {};
  if (input.email) {
    out.adminId = await ensureAdmin(input, input.email, actor);
    events.push({ timestamp: new Date().toISOString(), action: 'LOCKOUT_RECOVERED:admin', actor, subject: out.adminId });
  }
  if (input.reseedBreakGlass) {
    const old = input.keys.list({ owner: BREAK_GLASS_OWNER });
    const { record, plaintext } = await input.keys.create({ owner: BREAK_GLASS_OWNER, roles: ['admin'], expiresAt: null, by: actor });
    try {
      await input.writeSecret!(plaintext);
    } catch (err) {
      // Never leave a key nobody holds: drop the new one and keep the old ones.
      await input.keys.revoke(record.id, { by: actor });
      throw err;
    }
    for (const k of old) await input.keys.revoke(k.id, { by: actor });
    out.breakGlassKeyId = record.id;
    events.push({ timestamp: new Date().toISOString(), action: `LOCKOUT_RECOVERED:break-glass:${record.id}`, actor, subject: BREAK_GLASS_OWNER });
  }
  const prev = (await input.outbox.loadLatest()) ?? undefined;
  const data: RecoveryOutboxDoc = { events: [...(prev?.data.events ?? []), ...events] };
  await input.outbox.write({ version: (prev?.version ?? 0) + 1, updatedAt: new Date().toISOString(), updatedBy: input.operator, sha256: snapshotSha256(data), data });
  return out;
}

/**
 * Control-plane side: move queued recovery rows into the ledger (keeping its hash chain) and reload the stores so the
 * recovered admin and key take effect without a restart. Returns the number of rows drained.
 */
export async function drainRecoveryOutbox(deps: {
  outbox: VersionedDocBackend<RecoveryOutboxDoc>;
  ledger: LedgerStore;
  reload: () => Promise<void>;
}): Promise<number> {
  const snap = await deps.outbox.loadLatest();
  const events = snap?.data.events ?? [];
  if (events.length === 0) return 0;
  await deps.reload();
  for (const e of events) {
    deps.ledger.append({ timestamp: e.timestamp, agentId: 'control-plane', type: 'action', action: e.action, actor: e.actor, ...(e.subject ? { subject: e.subject } : {}) });
  }
  const data: RecoveryOutboxDoc = { events: [] };
  await deps.outbox.write({ version: (snap?.version ?? 0) + 1, updatedAt: new Date().toISOString(), updatedBy: 'control-plane', sha256: snapshotSha256(data), data });
  return events.length;
}

export const newRecoveryOutbox = (): VersionedDocBackend<RecoveryOutboxDoc> => new MemoryDocBackend<RecoveryOutboxDoc>();
