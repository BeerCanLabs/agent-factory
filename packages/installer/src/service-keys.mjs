// Keys the installer makes on AWS: the gatekeepers' service keys (#922) and the platform's own keys (K7). See README
// "Gatekeeper service keys" and "Platform keys". Run directly, this file makes or rotates the platform's keys:
//   node packages/installer/src/service-keys.mjs create --environment prod
//   node packages/installer/src/service-keys.mjs rotate --environment prod [--key NAME]... --yes
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { decideServiceKeys, PLATFORM_KEY_NAMES, platformKeySecretName, SERVICE_KEY_NAMES, serviceKeySecretName } from './config.mjs';
import { run } from './exec.mjs';

/** Which running services read each key when they start. Changing a key takes effect when they restart. */
export const PLATFORM_KEY_READERS = {
  FACTORY_TOKEN: ['control-plane'],
  GATEKEEPER_INGRESS_TOKEN: ['control-plane', 'gatekeeper-ingress'],
  FACTORY_RUN_TOKEN_KEY: ['control-plane', 'gatekeeper-egress'],
  FACTORY_CALLBACK_SIGNING_KEY: ['control-plane'],
  FACTORY_AS_SIGNING_KEY: ['control-plane'],
  ECHO_WEBHOOK_SECRET: [],
};

/** A fresh value. The sign-in signing key is an EC P-256 private key (ES256); every other key is 32 random bytes. */
function newValue(key) {
  if (key !== 'FACTORY_AS_SIGNING_KEY') return randomBytes(32).toString('base64url');
  return generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

/** The secret's ARN, or undefined when there is none. */
function describeSecret(name, { env, runImpl }) {
  const r = runImpl('aws', ['secretsmanager', 'describe-secret', '--secret-id', name, '--output', 'json'], { env, allowFail: true });
  if (r.code !== 0) {
    if (/ResourceNotFoundException/.test(r.err || '')) return undefined;
    throw new Error(`could not check ${name}: ${(r.err || '').trim().slice(-300)}`);
  }
  const d = JSON.parse(r.out || '{}');
  if (d.DeletedDate) throw new Error(`${name} is scheduled for deletion; restore it (aws secretsmanager restore-secret) or wait for the deletion first`);
  return d.ARN;
}

/** One AWS CLI call whose input holds a value: through a private 0600 file that is removed straight after, never argv. */
function callWithInput(command, input, { env, runImpl }) {
  const tmp = mkdtempSync(join(tmpdir(), 'factory-key-'));
  try {
    const f = join(tmp, 'input.json');
    writeFileSync(f, JSON.stringify(input), { mode: 0o600 });
    return JSON.parse(runImpl('aws', ['secretsmanager', command, '--cli-input-json', `file://${f}`, '--output', 'json'], { env }).out || '{}');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Decides once who owns the gatekeepers' service keys (config.mjs decideServiceKeys) and, on a fresh install that will
 * apply, creates both secrets. The value is generated here and reaches the AWS CLI only through a private 0600 file in
 * a fresh temp directory that is removed straight after the call: never argv, a log, the record or Terraform state.
 * (Node's child stdin is a socket, which the CLI's file:///dev/stdin cannot read.) An existing secret is never
 * overwritten. Plan-only creates nothing. Records ARNs under rec.secrets.FACTORY_KEY_*; the caller saves the record.
 */
export function ensureServiceKeys(rec, { apply, env, say = () => {}, runImpl = run, moduleDir }) {
  ensurePlatformKeys(rec, { apply, env, say, runImpl, moduleDir });
  const describe = (k) => describeSecret(serviceKeySecretName(rec, k), { env, runImpl });
  const found = Object.fromEntries(SERVICE_KEY_NAMES.map((k) => [k, describe(k)]));
  const first = !rec.aws.service_keys;
  rec.aws.service_keys = decideServiceKeys(rec, { exists: Object.fromEntries(Object.entries(found).map(([k, a]) => [k, Boolean(a)])) });
  if (rec.aws.service_keys !== 'installer') {
    if (first) say("  service keys: the gatekeepers' existing keys are looked up by name, unchanged.");
    return rec;
  }
  rec.secrets ??= {};
  for (const k of SERVICE_KEY_NAMES) {
    let arn = found[k];
    if (!arn && apply) {
      const name = serviceKeySecretName(rec, k);
      const owner = `service:${k.toLowerCase().replace('_', '-')}`;
      arn = callWithInput('create-secret', { Name: name, SecretString: 'fk_' + randomBytes(32).toString('base64url'), Description: `Agent Factory ${rec.deployment_id}: ${owner} machine key (created by the installer; the control plane stores only its hash)` }, { env, runImpl }).ARN;
      say(`  service keys: created ${name}`);
    }
    if (arn) rec.secrets[`FACTORY_KEY_${k}`] = arn;
  }
  if (!apply && SERVICE_KEY_NAMES.some((k) => !found[k])) say('  service keys: none exist yet (fresh install); an install creates both gatekeeper keys and the control plane registers them. This plan uses stand-in ARNs.');
  return rec;
}

/**
 * K7: creates each platform key that does not exist yet, before the apply, and records its ARN under rec.secrets. An
 * existing one is only looked up: an upgrade keeps every value. Plan-only creates nothing.
 * moduleDir: the landing zone about to be applied. An older one still makes these keys itself, so nothing is created for it.
 */
export function ensurePlatformKeys(rec, { apply, env, say = () => {}, runImpl = run, moduleDir }) {
  const vars = moduleDir && join(moduleDir, 'variables.tf');
  if (vars && existsSync(vars) && !readFileSync(vars, 'utf8').includes('variable "platform_key_secret_arns"')) return rec;
  const made = [];
  for (const k of PLATFORM_KEY_NAMES) {
    const name = platformKeySecretName(rec, k);
    let arn = describeSecret(name, { env, runImpl });
    if (!arn && apply) {
      arn = callWithInput('create-secret', { Name: name, SecretString: newValue(k), Description: `Agent Factory ${rec.deployment_id || rec.environment || 'prod'}: platform key (created by the installer, never in Terraform)` }, { env, runImpl }).ARN;
      made.push(k);
    }
    rec.secrets ??= {};
    if (arn) rec.secrets[k] = arn;
    else delete rec.secrets[k];
  }
  if (made.length) say(`  platform keys: created ${made.join(', ')}`);
  return rec;
}

/**
 * K7: gives each named key a new value and restarts the services that read it. A new run-token key ends every live run, and
 * a new sign-in signing key signs people and connected clients out;
 * restarting the control plane makes the factory unavailable for a minute or two.
 */
export function rotatePlatformKeys(rec, { keys = PLATFORM_KEY_NAMES, env, say = () => {}, runImpl = run }) {
  const unknown = keys.filter((k) => !PLATFORM_KEY_NAMES.includes(k));
  if (unknown.length) throw new Error(`not a platform key: ${unknown.join(', ')} (${PLATFORM_KEY_NAMES.join(', ')})`);
  // Every key must exist before the first one changes, so a wrong environment or region changes nothing.
  const missing = keys.filter((k) => !describeSecret(platformKeySecretName(rec, k), { env, runImpl }));
  if (missing.length) throw new Error(`${missing.map((k) => platformKeySecretName(rec, k)).join(', ')} not found; nothing was changed`);
  for (const k of keys) {
    callWithInput('put-secret-value', { SecretId: platformKeySecretName(rec, k), SecretString: newValue(k) }, { env, runImpl });
    say(`rotated ${platformKeySecretName(rec, k)}`);
  }
  const services = [...new Set(keys.flatMap((k) => PLATFORM_KEY_READERS[k]))];
  for (const x of services) {
    runImpl('aws', ['ecs', 'update-service', '--cluster', `factory-${rec.environment || 'prod'}`, '--service', x, '--force-new-deployment', '--output', 'json'], { env });
    say(`restarting ${x}`);
  }
  return services;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values: o, positionals: [action] } = parseArgs({ allowPositionals: true, options: { environment: { type: 'string' }, region: { type: 'string' }, key: { type: 'string', multiple: true }, yes: { type: 'boolean' } } });
  const rec = { environment: o.environment };
  const env = o.region ? { AWS_REGION: o.region, AWS_DEFAULT_REGION: o.region } : {};
  try {
    if (!o.environment || !['create', 'rotate'].includes(action)) throw new Error('usage: service-keys.mjs create|rotate --environment <name> [--region <region>] [--key <NAME>]... [--yes]');
    if (action === 'create') {
      ensurePlatformKeys(rec, { apply: true, env, say: console.log });
      console.log(JSON.stringify({ platform_key_secret_arns: rec.secrets }, null, 2));
    } else if (!o.yes) {
      throw new Error('rotating ends every live run, signs people out and restarts the control plane and the gatekeepers. Add --yes to go ahead');
    } else rotatePlatformKeys(rec, { keys: o.key, env, say: console.log });
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
