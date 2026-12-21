// Headless Linux without secret-tool, or without a working Secret Service, must fall back to the
// adopter's AWS Secrets Manager. Each case runs in a child process so PATH changes stay isolated.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function writeBin(dir, name, body) {
  const p = join(dir, name);
  writeFileSync(p, body);
  chmodSync(p, 0o755);
}

function pathWithout(bin) {
  return (process.env.PATH || '').split(':').filter((dir) => dir && !existsSync(join(dir, bin))).join(':');
}

function runChild(script, env) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || `child exit ${r.status}`).trim());
  return (r.stdout || '').trim();
}

const importKeychain = `const { keychainAvailable, storeSecret, readSecret } = await import(${JSON.stringify(join(root, 'src/keychain.mjs'))});`;

test('linux without secret-tool: keychain is unavailable and does not throw', () => {
  const out = runChild(`${importKeychain} console.log(String(keychainAvailable('linux')));`, { PATH: pathWithout('secret-tool') });
  assert.equal(out, 'false');
});

test('linux with secret-tool but no Secret Service: keychain is unavailable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kc-nodbus-'));
  writeBin(dir, 'secret-tool', `#!/bin/sh
if [ "$1" = "--version" ]; then echo "secret-tool 0.20.5"; exit 0; fi
echo "secret-tool: Cannot autolaunch D-Bus without X11 \\$DISPLAY" >&2
exit 1
`);
  const out = runChild(`${importKeychain} console.log(String(keychainAvailable('linux')));`, {
    PATH: `${dir}:${pathWithout('secret-tool')}`,
  });
  assert.equal(out, 'false');
});

test('linux with a working secret-tool: keychain is available', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kc-ok-'));
  writeBin(dir, 'secret-tool', `#!/bin/sh
if [ "$1" = "--version" ]; then echo "secret-tool 0.20.5"; exit 0; fi
if [ "$1" = "lookup" ]; then exit 1; fi
exit 0
`);
  const out = runChild(`${importKeychain} console.log(String(keychainAvailable('linux')));`, {
    PATH: `${dir}:${pathWithout('secret-tool')}`,
  });
  assert.equal(out, 'true');
});

test('linux without secret-tool stores and reads installer secrets in AWS Secrets Manager', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kc-fallback-'));
  writeBin(dir, 'aws', `#!/bin/sh
case " $* " in
  *" describe-secret "*) echo "ResourceNotFoundException" >&2; exit 254 ;;
  *" create-secret "*) echo '{"ARN":"arn:aws:secretsmanager:us-east-1:000000000000:secret:factory/rehearsal/INSTALLER_TUNNEL-AbCdEf"}'; exit 0 ;;
  *" get-secret-value "*) echo '{"SecretString":"tunnel-api-token-value"}'; exit 0 ;;
esac
echo "unexpected aws $*" >&2
exit 1
`);
  const rec = `{ environment: 'rehearsal', aws: { account_id: '000000000000', region: 'us-east-1', profile: 'synthetic' } }`;
  const out = runChild(`${importKeychain}
    const rec = ${rec};
    const ref = storeSecret(rec, 'rehearsal-cloudflare-tunnel-api', 'tunnel-api-token-value', { platform: 'linux' });
    const value = readSecret(rec, ref, { platform: 'linux' });
    console.log(JSON.stringify({ ref, value }));
  `, { PATH: `${dir}:${pathWithout('secret-tool')}:${pathWithout('aws')}` });
  const parsed = JSON.parse(out);
  assert.match(parsed.ref, /^aws-secretsmanager:arn:aws:secretsmanager:/);
  assert.equal(parsed.value, 'tunnel-api-token-value');
});
