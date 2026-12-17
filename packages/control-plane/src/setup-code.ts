import { createHash, timingSafeEqual } from 'node:crypto';
import type { FactoryState } from './app.js';
import { readSecretCached } from './app-setup-providers.js';

/**
 * First-run setup code (#939, docs/design/first-run-setup.md). The installer, run with the owner's cloud credentials,
 * writes the code to the cloud secret store as SETUP_CODE and its digest record as SETUP_CODE_DIGEST. The control plane
 * reads only the digest record (AWS IAM denies it the code and any write to either secret). A reissue replaces the
 * record, so no redeploy is needed. The task-environment bootstrap digest (#865) is a read-only fallback.
 */

export const SETUP_CODE_DIGEST_SECRET = 'SETUP_CODE_DIGEST';
export const SETUP_DIGEST_TTL_MS = 30_000;

export type SetupDigest = { sha256: string; expiresAt: string; issueId: string; issuedAt?: string; install?: SetupInstall; source: 'secret' | 'env' };

/** How the deployment was made, which decides the reissue command the messages name. Absent means unknown (see SETUP_REISSUE_UNKNOWN); the installer writes 'installer'. */
export type SetupInstall = 'installer' | 'terraform' | 'compose';
const INSTALLS: readonly string[] = ['installer', 'terraform', 'compose'];

const SHA256_HEX = /^[0-9a-f]{64}$/;
const ISSUE_ID = /^[A-Za-z0-9-]{8,64}$/;
const CROCKFORD = /^[0-9A-HJKMNP-TV-Z]{20}$/;

/** Uppercase, hyphens and spaces removed, I/L read as 1 and O as 0. Undefined unless it is 20 Crockford characters. */
export function normalizeSetupCode(raw: string): string | undefined {
  const s = raw.replace(/[\s-]/g, '').toUpperCase().replace(/[IL]/g, '1').replace(/O/g, '0');
  return CROCKFORD.test(s) ? s : undefined;
}

/** Parses SETUP_CODE_DIGEST. Anything malformed is "no code": the setup routes stay closed. */
export function parseSetupDigest(raw: string | undefined): SetupDigest | undefined {
  if (!raw) return undefined;
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (!v || typeof v !== 'object') return undefined;
  const sha256 = typeof v.sha256 === 'string' ? v.sha256.toLowerCase() : '';
  const expiresAt = typeof v.expiresAt === 'string' ? v.expiresAt : '';
  const issueId = typeof v.issueId === 'string' ? v.issueId : '';
  if (!SHA256_HEX.test(sha256) || Number.isNaN(Date.parse(expiresAt)) || !ISSUE_ID.test(issueId)) return undefined;
  const issuedAt = typeof v.issuedAt === 'string' && !Number.isNaN(Date.parse(v.issuedAt)) ? new Date(v.issuedAt).toISOString() : undefined;
  const install = typeof v.install === 'string' && INSTALLS.includes(v.install) ? (v.install as SetupInstall) : undefined;
  return { sha256, expiresAt: new Date(expiresAt).toISOString(), issueId, ...(issuedAt ? { issuedAt } : {}), ...(install ? { install } : {}), source: 'secret' };
}

/** The current code's digest record: the SETUP_CODE_DIGEST secret (cached at most 30 s), else the #865 env digest. */
export async function loadSetupDigest(state: FactoryState, opts: { envOnly?: boolean } = {}): Promise<SetupDigest | undefined> {
  if (opts.envOnly) return envSetupDigest(state);
  let fromSecret: SetupDigest | undefined;
  try {
    fromSecret = parseSetupDigest(await readSecretCached(state, SETUP_CODE_DIGEST_SECRET, SETUP_DIGEST_TTL_MS));
  } catch {
    fromSecret = undefined;
  }
  if (fromSecret) return fromSecret;
  return envSetupDigest(state);
}

function envSetupDigest(state: FactoryState): SetupDigest | undefined {
  const env = state.bootstrapToken;
  return env ? { sha256: env.sha256, expiresAt: env.expiresAt, issueId: `env-${env.sha256.slice(0, 16)}`, source: 'env' } : undefined;
}

function equalHex(got: Buffer, wantHex: string): boolean {
  const want = Buffer.from(wantHex, 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * Whether `presented` is the code behind `digest`. A setup code is compared in its normalized form (case, hyphens and
 * look-alikes do not matter); an #865 `bt_` token exactly as minted. Both comparisons are constant-time.
 */
export function setupCodeMatches(presented: string, digest: { sha256: string }): boolean {
  const exact = createHash('sha256').update(presented, 'utf8').digest();
  const normalized = normalizeSetupCode(presented);
  const loose = normalized ? createHash('sha256').update(normalized, 'utf8').digest() : undefined;
  const a = equalHex(exact, digest.sha256);
  const b = loose ? equalHex(loose, digest.sha256) : false;
  return a || b;
}

/** The ledger row that burns a code. The #865 bootstrap route writes BOOTSTRAP_TOKEN_CONSUMED:<sha16> instead. */
export const setupCodeConsumedAction = (digest: { issueId: string }) => `SETUP_CODE_CONSUMED:${digest.issueId}`;

/** Whether this code was already used, by a setup claim (#940) or by the installer's bootstrap call (#865). */
export function setupCodeConsumed(state: FactoryState, digest: { issueId: string; sha256: string }): boolean {
  const claimed = setupCodeConsumedAction(digest);
  const bootstrapped = `BOOTSTRAP_TOKEN_CONSUMED:${digest.sha256.slice(0, 16)}`;
  return state.ledger.query().some((e) => e.action === claimed || e.action === bootstrapped);
}

/**
 * E3-S2: where a setup stands, from the store's phase alone (never the code). A code that was claimed and whose setup did
 * not lock is "unfinished": the session that claimed it resumes at `resumeStep`; anyone else is offered a new code.
 */
export type SetupProgress = 'unclaimed' | 'unfinished' | 'finished';

export function setupProgress(phase: 'unconfigured' | 'claimed' | 'verifying' | 'locked'): SetupProgress {
  if (phase === 'locked') return 'finished';
  return phase === 'unconfigured' ? 'unclaimed' : 'unfinished';
}

/** The step a resumed setup opens at: the provider form until one is saved, then the test sign-in. */
export function resumeStep(doc: { pending?: unknown }): 'provider' | 'test' {
  return doc.pending ? 'test' : 'provider';
}

export const SETUP_REISSUE_COMMAND = 'factory setup reissue --deployment <id>';
export const SETUP_REISSUE_TERRAFORM = 'terraform output -raw setup_code_command, then run it with --reissue (run terraform apply first if that output has no --install)';
export const SETUP_REISSUE_COMPOSE = 'node scripts/issue-setup-code.mjs --reissue --install compose --deployment <id> --environment <env> --region <region>';
/** A digest written before the install field existed (or no digest at all): the install is unknown, so name both ways. */
export const SETUP_REISSUE_UNKNOWN = 'factory setup reissue --deployment <id> (installer installs), or run the setup_code_command output with --reissue (Terraform or compose installs)';

/** E3-S4: the command that issues a new code, for how this deployment was made (both ways named when the record does not say). */
export function reissueCommandFor(install?: SetupInstall): string {
  if (install === 'terraform') return SETUP_REISSUE_TERRAFORM;
  if (install === 'compose') return SETUP_REISSUE_COMPOSE;
  if (install === 'installer') return SETUP_REISSUE_COMMAND;
  return SETUP_REISSUE_UNKNOWN;
}
