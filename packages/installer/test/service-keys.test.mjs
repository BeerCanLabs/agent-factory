import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensurePlatformKeys, ensureServiceKeys, PLATFORM_KEY_READERS, rotatePlatformKeys } from '../src/service-keys.mjs';
import { createPrivateKey } from 'node:crypto';
import { PLATFORM_KEY_NAMES, toTfvars, validate } from '../src/config.mjs';

const rec = () => ({ deployment_id: 'acme', environment: 'prod', cloud: 'aws', aws: { account_id: '123456789012', region: 'us-east-1' } });
const arn = (n) => `arn:aws:secretsmanager:us-east-1:123456789012:secret:${n}-AbCdEf`;
const notFound = { code: 254, out: '', err: 'An error occurred (ResourceNotFoundException) when calling the DescribeSecret operation' };

test('fresh install: creates both keys through a private file that is gone afterwards; the value is never in argv', () => {
  const calls = [];
  const files = [];
  const runImpl = (cmd, args) => {
    calls.push(args);
    if (args[1] === 'describe-secret') return notFound;
    if (args[1] === 'create-secret') {
      const f = args[args.indexOf('--cli-input-json') + 1].replace(/^file:\/\//, '');
      assert.equal(statSync(f).mode & 0o777, 0o600);
      const body = JSON.parse(readFileSync(f, 'utf8'));
      if (/FACTORY_AS_SIGNING_KEY$/.test(body.Name)) assert.equal(createPrivateKey(body.SecretString).asymmetricKeyType, 'ec');
      else assert.match(body.SecretString, /FACTORY_KEY_/.test(body.Name) ? /^fk_[A-Za-z0-9_-]{43}$/ : /^[A-Za-z0-9_-]{43}$/);
      files.push({ f, value: body.SecretString });
      return { code: 0, out: JSON.stringify({ ARN: arn(body.Name) }), err: '' };
    }
    throw new Error(`unexpected aws ${args.join(' ')}`);
  };
  const r = ensureServiceKeys(rec(), { apply: true, env: {}, runImpl });
  assert.equal(r.aws.service_keys, 'installer');
  assert.deepEqual(Object.keys(r.secrets), [...PLATFORM_KEY_NAMES, 'FACTORY_KEY_GATEKEEPER_INGRESS', 'FACTORY_KEY_GATEKEEPER_EGRESS']);
  assert.equal(r.secrets.FACTORY_KEY_GATEKEEPER_EGRESS, arn('factory/prod/FACTORY_KEY_GATEKEEPER_EGRESS'));
  assert.equal(files.length, 8);
  assert.equal(new Set(files.map((x) => x.value)).size, 8, 'every key has its own value');
  for (const { f, value } of files) {
    assert.equal(existsSync(f), false, 'temp file removed');
    assert.ok(!calls.flat().some((a) => a.includes(value)), 'value never in argv');
    assert.ok(!JSON.stringify(r).includes(value), 'value never in the record');
  }
});

test('plan-only creates nothing; an existing deployment is only described', () => {
  const plan = [];
  const r = ensureServiceKeys(rec(), { apply: false, env: {}, runImpl: (c, a) => { plan.push(a[1]); return notFound; } });
  assert.deepEqual(plan, Array(8).fill('describe-secret'));
  assert.equal(r.aws.service_keys, 'installer');
  assert.deepEqual(r.secrets, {});
  const seen = [];
  const ex = ensureServiceKeys(rec(), { apply: true, env: {}, runImpl: (c, a) => { seen.push(a[1]); return { code: 0, out: JSON.stringify({ ARN: arn(a[3]) }), err: '' }; } });
  assert.equal(ex.aws.service_keys, 'existing');
  assert.deepEqual(Object.keys(ex.secrets), PLATFORM_KEY_NAMES, 'the platform keys are found; the service keys stay looked up by name');
  assert.deepEqual(seen, Array(8).fill('describe-secret'));
});

test('a secret scheduled for deletion or an unreadable one stops the install', () => {
  assert.throws(() => ensureServiceKeys(rec(), { apply: true, env: {}, runImpl: () => ({ code: 0, out: JSON.stringify({ ARN: 'x', DeletedDate: '2026-12-01' }), err: '' }) }), /scheduled for deletion/);
  assert.throws(() => ensureServiceKeys(rec(), { apply: true, env: {}, runImpl: () => ({ code: 255, out: '', err: 'AccessDeniedException' }) }), /could not check/);
});

test('K7: an upgrade keeps every platform key; only a missing one is made (GAP-486)', () => {
  const made = [];
  const runImpl = (c, a) => {
    if (a[1] === 'describe-secret') return a[3].endsWith('/FACTORY_CALLBACK_SIGNING_KEY') ? notFound : { code: 0, out: JSON.stringify({ ARN: arn(a[3]) }), err: '' };
    const body = JSON.parse(readFileSync(a[a.indexOf('--cli-input-json') + 1].slice(7), 'utf8'));
    made.push(body.Name);
    return { code: 0, out: JSON.stringify({ ARN: arn(body.Name) }), err: '' };
  };
  const r = ensurePlatformKeys(rec(), { apply: true, env: {}, runImpl });
  assert.deepEqual(made, ['factory/prod/FACTORY_CALLBACK_SIGNING_KEY']);
  assert.deepEqual(Object.keys(r.secrets), PLATFORM_KEY_NAMES);
});

test('K7: nothing is made for an older landing zone, which still makes the keys itself (GAP-486)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-module-'));
  try {
    writeFileSync(join(dir, 'variables.tf'), 'variable "service_key_secret_arns" {}\n');
    const r = ensurePlatformKeys(rec(), { apply: true, env: {}, moduleDir: dir, runImpl: () => { throw new Error('no call expected'); } });
    assert.equal(r.secrets, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('K7: rotation changes the values out of sight, then restarts exactly the services that read them (GAP-486)', () => {
  const calls = [];
  const values = [];
  const lines = [];
  const runImpl = (c, a) => {
    calls.push(a);
    if (a[1] === 'describe-secret') return { code: 0, out: JSON.stringify({ ARN: arn(a[3]) }), err: '' };
    if (a[1] === 'put-secret-value') values.push(JSON.parse(readFileSync(a[a.indexOf('--cli-input-json') + 1].slice(7), 'utf8')));
    return { code: 0, out: '{}', err: '' };
  };
  const services = rotatePlatformKeys(rec(), { env: {}, runImpl, say: (l) => lines.push(l) });
  assert.deepEqual(values.map((v) => v.SecretId), PLATFORM_KEY_NAMES.map((k) => `factory/prod/${k}`));
  assert.deepEqual(services.sort(), ['control-plane', 'gatekeeper-egress', 'gatekeeper-ingress']);
  assert.deepEqual(calls.filter((a) => a[0] === 'ecs').map((a) => a[a.indexOf('--service') + 1]).sort(), services);
  const seen = JSON.stringify([calls, lines]);
  for (const v of values) assert.ok(!seen.includes(v.SecretString), 'value never in argv or output');
  // The restart list matches what the task definitions inject.
  const ecs = readFileSync(new URL('../../../landing-zones/aws/ecs.tf', import.meta.url), 'utf8');
  for (const [k, readers] of Object.entries(PLATFORM_KEY_READERS)) {
    const injected = ['control_plane', 'gatekeeper_egress', 'gatekeeper_ingress'].filter((x) => ecs.slice(ecs.indexOf(`resource "aws_ecs_task_definition" "${x}"`)).split('\nresource ')[0].match(new RegExp(`local\\.secret\\["${k}"\\]|_SECRET", value = "${k}"`))).map((x) => x.replace('_', '-'));
    assert.deepEqual(injected.sort(), [...readers].sort(), k);
  }
});

test('K7: rotation refuses an unknown name, and changes nothing when a key is missing (GAP-486)', () => {
  assert.throws(() => rotatePlatformKeys(rec(), { keys: ['OPENAI_API_KEY'], env: {}, runImpl: () => { throw new Error('no call'); } }), /not a platform key/);
  const ops = [];
  assert.throws(() => rotatePlatformKeys(rec(), { env: {}, runImpl: (c, a) => { ops.push(a[1]); return a[3].endsWith('ECHO_WEBHOOK_SECRET') ? notFound : { code: 0, out: JSON.stringify({ ARN: 'x' }), err: '' }; } }), /nothing was changed/);
  assert.ok(ops.every((x) => x === 'describe-secret'));
});

test('K7: the landing zone gets ARNs only, and none from a record that has none (GAP-486)', () => {
  const full = { ...rec(), network: { api_hostname: 'api.example.com', auth_hostname: 'auth.example.com', ingress_sources: { mode: 'cidrs', cidrs: ['192.0.2.0/24'] } }, identity: {}, images: {} };
  assert.equal(toTfvars(full).platform_key_secret_arns, undefined);
  const planned = toTfvars(full, { planOnly: true }).platform_key_secret_arns;
  assert.deepEqual(Object.keys(planned), PLATFORM_KEY_NAMES);
  full.secrets = Object.fromEntries(PLATFORM_KEY_NAMES.map((k) => [k, arn(`factory/prod/${k}`)]));
  assert.deepEqual(toTfvars(full).platform_key_secret_arns, full.secrets);
});

test('A2: the sign-in signing key is a P-256 private key, new at each rotation and named to the control plane only (GAP-483)', () => {
  const pems = [];
  const runImpl = (c, a) => {
    if (a[1] === 'put-secret-value') pems.push(JSON.parse(readFileSync(a[a.indexOf('--cli-input-json') + 1].slice(7), 'utf8')).SecretString);
    return { code: 0, out: JSON.stringify({ ARN: 'x' }), err: '' };
  };
  for (let i = 0; i < 2; i++) assert.deepEqual(rotatePlatformKeys(rec(), { keys: ['FACTORY_AS_SIGNING_KEY'], env: {}, runImpl }), ['control-plane']);
  for (const pem of pems) assert.equal(createPrivateKey(pem).asymmetricKeyDetails.namedCurve, 'prime256v1');
  assert.notEqual(pems[0], pems[1]);
});

test('images.shared_runtime_digest is a bare digest, checked and never passed to Terraform (RT1)', () => {
  const full = (digest) => ({ ...rec(), images: { shared_runtime_digest: digest }, network: { api_hostname: 'api.example.com', auth_hostname: 'auth.example.com', ingress_sources: { mode: 'open', cidrs: [] } }, identity: {} });
  const about = (r) => validate(r).filter((e) => /shared_runtime_digest/.test(e));
  assert.deepEqual(about(full(`sha256:${'a'.repeat(64)}`)), []);
  assert.equal(about(full('sha256:abc')).length, 1);
  assert.ok(!JSON.stringify(toTfvars(full(`sha256:${'a'.repeat(64)}`))).includes('a'.repeat(64)));
});
