import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { ensureServiceKeys } from '../src/service-keys.mjs';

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
      assert.match(body.SecretString, /^fk_[A-Za-z0-9_-]{43}$/);
      files.push({ f, value: body.SecretString });
      return { code: 0, out: JSON.stringify({ ARN: arn(body.Name) }), err: '' };
    }
    throw new Error(`unexpected aws ${args.join(' ')}`);
  };
  const r = ensureServiceKeys(rec(), { apply: true, env: {}, runImpl });
  assert.equal(r.aws.service_keys, 'installer');
  assert.deepEqual(Object.keys(r.secrets), ['FACTORY_KEY_GATEKEEPER_INGRESS', 'FACTORY_KEY_GATEKEEPER_EGRESS']);
  assert.equal(r.secrets.FACTORY_KEY_GATEKEEPER_EGRESS, arn('factory/prod/FACTORY_KEY_GATEKEEPER_EGRESS'));
  assert.equal(files.length, 2);
  assert.notEqual(files[0].value, files[1].value);
  for (const { f, value } of files) {
    assert.equal(existsSync(f), false, 'temp file removed');
    assert.ok(!calls.flat().some((a) => a.includes(value)), 'value never in argv');
    assert.ok(!JSON.stringify(r).includes(value), 'value never in the record');
  }
});

test('plan-only creates nothing; an existing deployment is only described', () => {
  const plan = [];
  const r = ensureServiceKeys(rec(), { apply: false, env: {}, runImpl: (c, a) => { plan.push(a[1]); return notFound; } });
  assert.deepEqual(plan, ['describe-secret', 'describe-secret']);
  assert.equal(r.aws.service_keys, 'installer');
  assert.deepEqual(r.secrets, {});
  const seen = [];
  const ex = ensureServiceKeys(rec(), { apply: true, env: {}, runImpl: (c, a) => { seen.push(a[1]); return { code: 0, out: JSON.stringify({ ARN: arn(a[3]) }), err: '' }; } });
  assert.equal(ex.aws.service_keys, 'existing');
  assert.equal(ex.secrets, undefined);
  assert.deepEqual(seen, ['describe-secret', 'describe-secret']);
});

test('a secret scheduled for deletion or an unreadable one stops the install', () => {
  assert.throws(() => ensureServiceKeys(rec(), { apply: true, env: {}, runImpl: () => ({ code: 0, out: JSON.stringify({ ARN: 'x', DeletedDate: '2026-12-01' }), err: '' }) }), /scheduled for deletion/);
  assert.throws(() => ensureServiceKeys(rec(), { apply: true, env: {}, runImpl: () => ({ code: 255, out: '', err: 'AccessDeniedException' }) }), /could not check/);
});
