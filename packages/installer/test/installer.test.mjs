import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'fi-'));
process.env.FACTORY_INSTALLER_HOME = join(home, 'config');
const { validate, toTfvars, saveRecord, loadRecord, recordPath } = await import('../src/config.mjs');
const { statefulDestroys, teardownTargets } = await import('../src/terraform.mjs');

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
