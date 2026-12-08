// Gatekeeper service keys on AWS (#922). See README "Gatekeeper service keys".
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { decideServiceKeys, SERVICE_KEY_NAMES, serviceKeySecretName } from './config.mjs';
import { run } from './exec.mjs';

/**
 * Decides once who owns the gatekeepers' service keys (config.mjs decideServiceKeys) and, on a fresh install that will
 * apply, creates both secrets. The value is generated here and reaches the AWS CLI only through a private 0600 file in
 * a fresh temp directory that is removed straight after the call: never argv, a log, the record or Terraform state.
 * (Node's child stdin is a socket, which the CLI's file:///dev/stdin cannot read.) An existing secret is never
 * overwritten. Plan-only creates nothing. Records ARNs under rec.secrets.FACTORY_KEY_*; the caller saves the record.
 */
export function ensureServiceKeys(rec, { apply, env, say = () => {}, runImpl = run }) {
  const describe = (k) => {
    const r = runImpl('aws', ['secretsmanager', 'describe-secret', '--secret-id', serviceKeySecretName(rec, k), '--output', 'json'], { env, allowFail: true });
    if (r.code !== 0) {
      if (/ResourceNotFoundException/.test(r.err || '')) return undefined;
      throw new Error(`could not check ${serviceKeySecretName(rec, k)}: ${(r.err || '').trim().slice(-300)}`);
    }
    const d = JSON.parse(r.out || '{}');
    if (d.DeletedDate) throw new Error(`${serviceKeySecretName(rec, k)} is scheduled for deletion; restore it (aws secretsmanager restore-secret) or wait for the deletion first`);
    return d.ARN;
  };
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
      const input = JSON.stringify({ Name: name, SecretString: 'fk_' + randomBytes(32).toString('base64url'), Description: `Agent Factory ${rec.deployment_id}: ${owner} machine key (created by the installer; the control plane stores only its hash)` });
      const tmp = mkdtempSync(join(tmpdir(), 'factory-key-'));
      try {
        const f = join(tmp, 'input.json');
        writeFileSync(f, input, { mode: 0o600 });
        arn = JSON.parse(runImpl('aws', ['secretsmanager', 'create-secret', '--cli-input-json', `file://${f}`, '--output', 'json'], { env }).out).ARN;
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
      say(`  service keys: created ${name}`);
    }
    if (arn) rec.secrets[`FACTORY_KEY_${k}`] = arn;
  }
  if (!apply && SERVICE_KEY_NAMES.some((k) => !found[k])) say('  service keys: none exist yet (fresh install); an install creates both gatekeeper keys and the control plane registers them. This plan uses stand-in ARNs.');
  return rec;
}
