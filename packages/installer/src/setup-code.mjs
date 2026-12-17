// First-run setup code (#939, docs/design/first-run-setup.md). The owner proof for a new factory: the installer, run
// with the owner's cloud credentials, mints a one-time code and writes it to the factory's own cloud secret store as
// SETUP_CODE. The control plane may read only SETUP_CODE_DIGEST (sha256, expiry, issue id), never the code, and may
// write neither. The installer never prints or logs the code: it prints only the command that reads it.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from './exec.mjs';

export const SETUP_CODE_SECRET = 'SETUP_CODE';
export const SETUP_CODE_DIGEST_SECRET = 'SETUP_CODE_DIGEST';
export const SETUP_CODE_TTL_HOURS = 24;
export const SETUP_CODE_TTL_MIN_HOURS = 1;
export const SETUP_CODE_TTL_MAX_HOURS = 168;

// Crockford base32: no I, L, O, U.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const GROUPS = 4;
const GROUP_LEN = 5;

/** Uppercase, hyphens and spaces removed, I/L read as 1 and O as 0. Undefined unless it is 20 Crockford characters. */
export function normalizeSetupCode(raw) {
  if (typeof raw !== 'string') return undefined;
  const s = raw.replace(/[\s-]/g, '').toUpperCase().replace(/[IL]/g, '1').replace(/O/g, '0');
  return s.length === GROUPS * GROUP_LEN && [...s].every((c) => ALPHABET.includes(c)) ? s : undefined;
}

export const setupCodeSha256 = (code) => createHash('sha256').update(normalizeSetupCode(code) ?? '', 'utf8').digest('hex');

export function setupCodeTtlHours(rec) {
  const raw = rec?.identity?.setup_code_ttl_hours;
  if (raw === undefined || raw === null || raw === '') return SETUP_CODE_TTL_HOURS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < SETUP_CODE_TTL_MIN_HOURS || n > SETUP_CODE_TTL_MAX_HOURS) {
    throw new Error(`identity.setup_code_ttl_hours must be a whole number of hours from ${SETUP_CODE_TTL_MIN_HOURS} to ${SETUP_CODE_TTL_MAX_HOURS}`);
  }
  return n;
}

/** { code, sha256, expiresAt, issuedAt, issueId }: 100 bits from the OS random source, XXXXX-XXXXX-XXXXX-XXXXX. */
export function mintSetupCode({ now = Date.now(), ttlHours = SETUP_CODE_TTL_HOURS, rand = randomBytes, uuid = randomUUID } = {}) {
  const bytes = rand(GROUPS * GROUP_LEN);
  let chars = '';
  for (let i = 0; i < GROUPS * GROUP_LEN; i++) chars += ALPHABET[bytes[i] & 31];
  const code = chars.match(new RegExp(`.{${GROUP_LEN}}`, 'g')).join('-');
  return { code, sha256: setupCodeSha256(code), issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + ttlHours * 3_600_000).toISOString(), issueId: uuid() };
}

/** A code minted by the installer: the digest records install 'installer', so the factory names `factory setup reissue`. */
export const mintInstallerCode = (opts = {}) => ({ ...mintSetupCode(opts), install: 'installer' });

/**
 * The SETUP_CODE_DIGEST secret value the control plane reads; no code material beyond its SHA-256. Its keys are
 * camelCase on purpose: this is the control plane's wire format (parseSetupDigest in
 * packages/control-plane/src/setup-code.ts). The deployment record (recordSetupCode) is a separate document and keeps
 * the record schema's snake_case.
 */
export const digestRecord = (minted) => JSON.stringify({ v: 1, sha256: minted.sha256, expiresAt: minted.expiresAt, issuedAt: minted.issuedAt, issueId: minted.issueId, ...(minted.install ? { install: minted.install } : {}) });

export const awsSecretName = (rec, name) => `factory/${rec.environment || 'prod'}/${name}`;
export const gcpSecretId = (rec, name) => `factory-${rec.environment || 'prod'}-${name}`;

/** What the installer prints instead of the code: the factory command, and the equivalent cloud CLI line. */
export function setupCodeReadCommands(rec) {
  const factory = `factory setup code --deployment ${rec.deployment_id}`;
  if (rec.cloud === 'gcp') return { factory, cloud: `gcloud secrets versions access latest --secret=${gcpSecretId(rec, SETUP_CODE_SECRET)} --project=${rec.gcp?.project_id}` };
  const a = rec.aws || {};
  const flags = [a.profile ? `--profile ${a.profile}` : '', a.region ? `--region ${a.region}` : ''].filter(Boolean).join(' ');
  return { factory, cloud: `aws secretsmanager get-secret-value --secret-id ${awsSecretName(rec, SETUP_CODE_SECRET)} --query SecretString --output text${flags ? ` ${flags}` : ''}` };
}

/** A value reaches the cloud CLI only through a 0600 file in a fresh temp directory, removed straight after. */
function withSecretFile(content, fn) {
  const tmp = mkdtempSync(join(tmpdir(), 'factory-setup-'));
  try {
    const f = join(tmp, 'value');
    writeFileSync(f, content, { mode: 0o600 });
    return fn(f);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function putAwsSecret(rec, name, value, description, { env, runImpl }) {
  const id = awsSecretName(rec, name);
  const exists = runImpl('aws', ['secretsmanager', 'describe-secret', '--secret-id', id, '--output', 'json'], { env, allowFail: true });
  if (exists.code !== 0 && !/ResourceNotFoundException/.test(exists.err || '')) throw new Error(`could not check ${id}: ${(exists.err || '').trim().slice(-300)}`);
  if (exists.code === 0 && JSON.parse(exists.out || '{}').DeletedDate) throw new Error(`${id} is scheduled for deletion; restore it (aws secretsmanager restore-secret) first`);
  const input = exists.code === 0 ? { SecretId: id, SecretString: value } : { Name: id, SecretString: value, Description: description };
  withSecretFile(JSON.stringify(input), (f) => runImpl('aws', ['secretsmanager', exists.code === 0 ? 'put-secret-value' : 'create-secret', '--cli-input-json', `file://${f}`, '--output', 'json'], { env }));
}

function putGcpSecret(rec, name, value, { runImpl }) {
  const id = gcpSecretId(rec, name);
  const project = `--project=${rec.gcp?.project_id}`;
  const exists = runImpl('gcloud', ['secrets', 'describe', id, project, '--format=value(name)'], { allowFail: true });
  if (exists.code !== 0) runImpl('gcloud', ['secrets', 'create', id, project, '--replication-policy=automatic']);
  withSecretFile(value, (f) => runImpl('gcloud', ['secrets', 'versions', 'add', id, project, `--data-file=${f}`]));
}

/** Writes SETUP_CODE and SETUP_CODE_DIGEST (the digest first, so a reader never sees a code without its digest). */
export function writeSetupCode(rec, minted, { env, runImpl = run } = {}) {
  const put = rec.cloud === 'gcp'
    ? (name, value) => putGcpSecret(rec, name, value, { runImpl })
    : (name, value, description) => putAwsSecret(rec, name, value, description, { env, runImpl });
  put(SETUP_CODE_DIGEST_SECRET, digestRecord(minted), `Agent Factory ${rec.deployment_id}: digest and expiry of the first-run setup code (the control plane reads this, never the code)`);
  put(SETUP_CODE_SECRET, minted.code, `Agent Factory ${rec.deployment_id}: one-time first-run setup code (owner proof; only account admins can read it)`);
}

/** Reads the code back for `factory setup code`. */
export function readSetupCode(rec, { env, runImpl = run } = {}) {
  if (rec.cloud === 'gcp') return runImpl('gcloud', ['secrets', 'versions', 'access', 'latest', `--secret=${gcpSecretId(rec, SETUP_CODE_SECRET)}`, `--project=${rec.gcp?.project_id}`]).out.trim();
  const out = runImpl('aws', ['secretsmanager', 'get-secret-value', '--secret-id', awsSecretName(rec, SETUP_CODE_SECRET), '--query', 'SecretString', '--output', 'text'], { env }).out;
  return out.trim();
}

/** Only the public facts about the current code go in the deployment record. */
export function recordSetupCode(rec, minted) {
  rec.identity ??= {};
  rec.identity.setup_code = { issue_id: minted.issueId, issued_at: minted.issuedAt, expires_at: minted.expiresAt };
  return rec;
}
