import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readlinkSync, existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const home = mkdtempSync(join(tmpdir(), 'fi-'));
process.env.FACTORY_INSTALLER_HOME = join(home, 'config');
const { validate, toTfvars, saveRecord, loadRecord, recordPath } = await import('../src/config.mjs');
const { statefulDestroys, teardownTargets } = await import('../src/terraform.mjs');
const { installUpdate, rollback, paths } = await import('../src/update.mjs');
const { generateKeyPair, signMinisign, sha256Hex } = await import('@beercanlabs/factory-release-feed');

const D = 'sha256:' + 'a'.repeat(64);
const rec = () => ({
  schema_version: 1, deployment_id: 'acme-prod', cloud: 'aws',
  aws: { account_id: '123456789012', region: 'us-east-1', profile: 'acme' },
  network: { egress_mode: 'dual_homed', auth_hostname: 'auth.acme.test', api_hostname: 'api.acme.test', ingress_cidrs: ['173.245.48.0/20'] },
  identity: { admin_emails: ['admin@acme.test'], certificate_arn: 'arn:aws:acm:us-east-1:123456789012:certificate/x' },
  images: { control_plane_image: `1.dkr.ecr/x@${D}` },
  secrets: { AGENT_SOURCE_GIT_TOKEN: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:factory/prod/AGENT_SOURCE_GIT_TOKEN-abc' },
});

test('a good record validates and maps to landing-zone variables', () => {
  assert.deepEqual(validate(rec()), []);
  const v = toTfvars(rec());
  assert.equal(v.egress_mode, 'dual_homed');
  assert.equal(v.factory_public_base_url, 'https://api.acme.test');
  assert.equal(v.agent_source_token_secret_arn, rec().secrets.AGENT_SOURCE_GIT_TOKEN);
  assert.equal(v.admin_emails, 'admin@acme.test');
});

test('validation: no egress needs acknowledgement, no secret values, digests only, never /0', () => {
  const r = rec(); r.network.egress_mode = 'none';
  assert.match(validate(r).join(), /acknowledge_no_egress/);
  r.network.acknowledge_no_egress = true;
  assert.deepEqual(validate(r), []);
  const s = rec(); s.secrets.X = 'hunter2';
  assert.match(validate(s).join(), /Secrets Manager ARN/);
  const t = rec(); t.tfvars = { github_token: 'ghp_' + 'x'.repeat(30) };
  assert.match(validate(t).join(), /secret/);
  const i = rec(); i.images.console_image = 'repo:latest';
  assert.match(validate(i).join(), /digest/);
  const c = rec(); c.network.ingress_cidrs = ['0.0.0.0/0'];
  assert.match(validate(c).join(), /never \/0/);
});

test('records live outside git with mode 600', () => {
  saveRecord(rec());
  assert.equal(statSync(recordPath('acme-prod')).mode & 0o777, 0o600);
  assert.equal(loadRecord('acme-prod').deployment_id, 'acme-prod');
});

test('plan guard flags destroy/replace of stateful resources only', () => {
  const plan = { resource_changes: [
    { address: 'aws_efs_file_system.ledger', type: 'aws_efs_file_system', change: { actions: ['delete', 'create'] } },
    { address: 'aws_ecs_service.gatekeeper_egress[0]', type: 'aws_ecs_service', change: { actions: ['delete', 'create'] } },
    { address: 'aws_s3_bucket.mind', type: 'aws_s3_bucket', change: { actions: ['update'] } },
  ] };
  assert.deepEqual(statefulDestroys(plan), ['aws_efs_file_system.ledger (delete/create)']);
});

test('teardown targets skip stateful resources and data sources', () => {
  const t = teardownTargets('aws_vpc.factory\naws_efs_file_system.ledger\naws_s3_bucket.mind\ndata.aws_iam_policy_document.x\naws_ecs_service.svc["a"]\naws_ecr_repository.repo["control-plane"]\n');
  assert.deepEqual(t, ['aws_vpc.factory', 'aws_ecs_service.svc']);
});

// ---- self-update -------------------------------------------------------------------------------------------------
const kp = generateKeyPair();
const pkg = (v) => {
  const d = mkdtempSync(join(tmpdir(), 'pkg-'));
  writeFileSync(join(d, 'VERSION'), v);
  return execFileSync('tar', ['-czf', '-', '-C', d, 'VERSION']);
};
const feedFor = (v, buf, sigKey = kp.secretKey) => ({ schema: 1, releases: [{ version: v, channel: 'stable', config_schema: 1, platforms: { 'linux-x64': { url: `https://dl.test/${v}.tgz`, sha256: sha256Hex(buf), signature: signMinisign(buf, sigKey) } } }] });
const fakeFetch = (files) => async (url) => (files[url] ? { ok: true, status: 200, arrayBuffer: async () => files[url] } : { ok: false, status: 404 });

test('update installs a verified package, switches current atomically, and rolls back', async () => {
  const env = { FACTORY_DATA_HOME: join(home, 'data') };
  const b1 = pkg('0.2.0'), b2 = pkg('0.3.0');
  const r1 = await installUpdate({ current: '0.1.0', env, platform: 'linux-x64', keys: [kp.publicKey], feed: feedFor('0.2.0', b1), fetchImpl: fakeFetch({ 'https://dl.test/0.2.0.tgz': b1 }) });
  assert.equal(r1.version, '0.2.0');
  const p = paths(env);
  assert.equal(readFileSync(join(p.current, 'VERSION'), 'utf8'), '0.2.0');
  await installUpdate({ current: '0.2.0', env, platform: 'linux-x64', keys: [kp.publicKey], feed: feedFor('0.3.0', b2), fetchImpl: fakeFetch({ 'https://dl.test/0.3.0.tgz': b2 }) });
  assert.equal(readFileSync(join(p.current, 'VERSION'), 'utf8'), '0.3.0');
  assert.equal(readFileSync(join(p.previous, 'VERSION'), 'utf8'), '0.2.0');
  rollback(env);
  assert.equal(readFileSync(join(p.current, 'VERSION'), 'utf8'), '0.2.0');
  assert.ok(!existsSync(join(home, 'config', 'backups')), 'same schema: config store untouched');
});

test('update refuses a package with a bad signature or a tampered body, and leaves current alone', async () => {
  const env = { FACTORY_DATA_HOME: join(home, 'data2') };
  const other = generateKeyPair();
  const b = pkg('0.5.0');
  await assert.rejects(installUpdate({ current: '0.1.0', env, platform: 'linux-x64', keys: [kp.publicKey], feed: feedFor('0.5.0', b, other.secretKey), fetchImpl: fakeFetch({ 'https://dl.test/0.5.0.tgz': b }) }), /unknown key/);
  await assert.rejects(installUpdate({ current: '0.1.0', env, platform: 'linux-x64', keys: [kp.publicKey], feed: feedFor('0.5.0', b), fetchImpl: fakeFetch({ 'https://dl.test/0.5.0.tgz': pkg('evil') }) }), /sha256 mismatch/);
  assert.ok(!existsSync(paths(env).current));
});
