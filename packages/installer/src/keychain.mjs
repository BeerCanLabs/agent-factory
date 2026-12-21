// Local secret storage for the installer (e.g. a DNS provider token): the OS keychain, or the adopter's cloud
// secret store. The config file only ever holds a reference; values are never printed or written to disk.
import { run } from './exec.mjs';
import { aws, awsEnv as awsEnvOf } from './aws.mjs';

const SERVICE = 'beercanlabs-factory';

/** True when the OS keychain can store and read a secret. Headless Linux without secret-tool or a secret service is false. */
export function keychainAvailable(platform = process.platform) {
  if (platform === 'darwin') return run('security', ['help'], { allowFail: true }).code === 0;
  if (platform === 'linux') {
    const ver = run('secret-tool', ['--version'], { allowFail: true });
    if (ver.code !== 0) return false;
    // --version does not talk to the Secret Service. A lookup of a name that is not stored does: a missing
    // secret is exit 1 with empty stderr; a missing D-Bus / locked collection writes an error.
    const probe = run('secret-tool', ['lookup', 'service', SERVICE, 'account', '__factory_keychain_probe__'], { allowFail: true });
    if (probe.code === 0) return true;
    return !(probe.err || '').trim();
  }
  return false;
}

function storeInCloud(rec, account, value) {
  const name = `factory/${rec.environment || 'prod'}/INSTALLER_${account.replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}`;
  const existing = run('aws', ['secretsmanager', 'describe-secret', '--secret-id', name, '--output', 'json'], { allowFail: true, env: (awsEnvOf(rec)) });
  const arn = existing.code === 0
    ? (aws(rec, ['secretsmanager', 'put-secret-value', '--secret-id', name, '--secret-string', value]), JSON.parse(existing.out).ARN)
    : aws(rec, ['secretsmanager', 'create-secret', '--name', name, '--secret-string', value]).ARN;
  return `aws-secretsmanager:${arn}`;
}

/** Store and return a reference: keychain:<account> or aws-secretsmanager:<arn>. */
export function storeSecret(rec, account, value, { platform = process.platform } = {}) {
  if (platform === 'darwin' && keychainAvailable(platform)) {
    run('security', ['add-generic-password', '-U', '-s', SERVICE, '-a', account, '-w', value]);
    return `keychain:${account}`;
  }
  if (platform === 'linux' && keychainAvailable(platform)) {
    const stored = run('secret-tool', ['store', `--label=${SERVICE} ${account}`, 'service', SERVICE, 'account', account], { input: value, allowFail: true });
    if (stored.code === 0) return `keychain:${account}`;
  }
  // Windows, macOS without a working keychain, and headless Linux: the adopter's cloud secret store.
  return storeInCloud(rec, account, value);
}

export function readSecret(rec, ref, { platform = process.platform } = {}) {
  if (!ref) return undefined;
  if (ref.startsWith('env:')) return process.env[ref.slice(4)];
  if (ref.startsWith('keychain:')) {
    const account = ref.slice('keychain:'.length);
    const r = platform === 'darwin'
      ? run('security', ['find-generic-password', '-s', SERVICE, '-a', account, '-w'], { allowFail: true })
      : run('secret-tool', ['lookup', 'service', SERVICE, 'account', account], { allowFail: true });
    return r.code === 0 ? r.out.replace(/\n$/, '') : undefined;
  }
  if (ref.startsWith('aws-secretsmanager:')) {
    return aws(rec, ['secretsmanager', 'get-secret-value', '--secret-id', ref.slice('aws-secretsmanager:'.length)]).SecretString;
  }
  throw new Error(`unknown secret reference ${ref.split(':')[0]}`);
}
