#!/usr/bin/env node
// E3-S3: issue (or reissue) the first-run setup code for an infrastructure-only install. Reuses the installer's helpers
// (packages/installer/src/setup-code.mjs): writes SETUP_CODE_DIGEST then SETUP_CODE to the cloud secret store, and
// prints the code once. Only the digest persists beside it. Docs: docs/design/first-run-setup.md.
import { fileURLToPath } from 'node:url';
import { run } from '../packages/installer/src/exec.mjs';
import { mintSetupCode, setupCodeTtlHours, writeSetupCode, awsSecretName, SETUP_CODE_DIGEST_SECRET, SETUP_CODE_TTL_MIN_HOURS, SETUP_CODE_TTL_MAX_HOURS } from '../packages/installer/src/setup-code.mjs';

const USED_STATES = new Set(['claimed', 'verifying', 'locked']);

export function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument ${a}`);
    const k = a.slice(2);
    if (k === 'reissue') o.reissue = true;
    else if (['deployment', 'environment', 'region', 'profile', 'api-host', 'ttl-hours', 'install'].includes(k)) o[k] = argv[++i];
    else throw new Error(`unknown flag --${k}`);
  }
  return o;
}

/** The deployment record shape the installer helpers expect, built from flags (no record file without the installer). */
export const recordFrom = (o) => ({ deployment_id: o.deployment, cloud: 'aws', environment: o.environment, aws: { region: o.region, ...(o.profile ? { profile: o.profile } : {}) } });

/** The default AWS secret store: reads the digest, writes both secrets. A stub with the same two methods replaces it in tests. */
export function awsStore(rec, { runImpl = run } = {}) {
  const env = { AWS_REGION: rec.aws.region, ...(rec.aws.profile ? { AWS_PROFILE: rec.aws.profile } : {}) };
  return {
    readDigest() {
      const r = runImpl('aws', ['secretsmanager', 'get-secret-value', '--secret-id', awsSecretName(rec, SETUP_CODE_DIGEST_SECRET), '--query', 'SecretString', '--output', 'text'], { env, allowFail: true });
      if (r.code === 0) return r.out.trim();
      if (/ResourceNotFoundException/.test(r.err || '')) return undefined;
      throw new Error(`could not read the existing setup code digest: ${(r.err || '').trim().slice(-300)}`);
    },
    write(minted) { writeSetupCode(rec, minted, { env, runImpl }); },
  };
}

/** Whether the live factory says the code was used (claimed or setup locked). Unreachable or unknown: undefined. */
export async function liveUsed(apiHost, fetchImpl = fetch) {
  if (!apiHost) return undefined;
  try {
    const r = await fetchImpl(`https://${apiHost}/api/v1/setup/state`, { redirect: 'manual', signal: AbortSignal.timeout(8000) });
    if (r.status !== 200) return undefined;
    const body = await r.json();
    return typeof body?.state === 'string' ? USED_STATES.has(body.state) : undefined;
  } catch {
    return undefined;
  }
}

/** Returns { code, expiresAt } on success; throws an Error whose message names --reissue when it refuses. */
export async function issue(o, { store, fetchImpl, now = Date.now(), mint = mintSetupCode } = {}) {
  for (const k of ['deployment', 'environment', 'region']) if (!o[k]) throw new Error(`missing --${k} (the setup_code_command output prints the full command)`);
  const install = o.install;
  if (!['terraform', 'compose'].includes(install)) throw new Error('--install terraform or --install compose is required (it decides which reissue command the factory shows). If you ran the setup_code_command output and it has no --install, run terraform apply first to refresh that output, or add --install terraform yourself');
  const rec = recordFrom(o);
  const s = store ?? awsStore(rec);
  const ttlHours = o['ttl-hours'] !== undefined ? setupCodeTtlHours({ identity: { setup_code_ttl_hours: o['ttl-hours'] } }) : setupCodeTtlHours(rec);
  if (!o.reissue) {
    if (await liveUsed(o['api-host'], fetchImpl)) throw new Error('the setup code was already used. Run again with --reissue to issue a new one (recovery opens after lock).');
    if (s.readDigest()) throw new Error('a setup code already exists for this deployment. Run again with --reissue to replace it (the old code stops working at once).');
  }
  const minted = mint({ now, ttlHours });
  s.write({ ...minted, install });
  return { code: minted.code, expiresAt: minted.expiresAt, ttlHours };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const o = parseArgs(process.argv.slice(2));
    const r = await issue(o);
    console.log(`Setup code (shown once, works once, expires ${r.expiresAt}; ${SETUP_CODE_TTL_MIN_HOURS}-${SETUP_CODE_TTL_MAX_HOURS} hours allowed):\n\n  ${r.code}\n`);
  } catch (e) {
    console.error(`issue-setup-code: ${e.message}`);
    process.exit(1);
  }
}
