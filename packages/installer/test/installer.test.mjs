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

test('gap 2: an existing deployment reads its service keys unchanged; a fresh install gets installer-made keys', async () => {
  const { decideServiceKeys } = await import('../src/config.mjs');
  const both = { GATEKEEPER_INGRESS: true, GATEKEEPER_EGRESS: true };
  assert.equal(decideServiceKeys(rec(), { exists: both }), 'existing');
  assert.equal(decideServiceKeys(rec(), { exists: {} }), 'installer');
  assert.throws(() => decideServiceKeys(rec(), { exists: { GATEKEEPER_INGRESS: true } }), /both gatekeeper service keys or neither/);
  // Decided once: the record's choice is kept.
  const kept = rec(); kept.aws.service_keys = 'existing';
  assert.equal(decideServiceKeys(kept, { exists: {} }), 'existing');
  // tfvars: an existing deployment gets no new variable at all (the landing zone looks the secrets up by name).
  const ex = rec(); ex.aws.service_keys = 'existing';
  for (const r of [ex, rec()]) {
    const v = toTfvars(r);
    assert.equal('seed_service_keys' in v || 'service_key_secret_arns' in v, false);
  }
  // Fresh install: the recorded ARNs and the seed flag; plan-only before they exist uses stand-ins, an apply refuses.
  const fresh = rec(); fresh.aws.service_keys = 'installer';
  assert.throws(() => toTfvars(fresh), /not created yet/);
  const planned = toTfvars(fresh, { planOnly: true });
  assert.equal(planned.seed_service_keys, true);
  assert.match(planned.service_key_secret_arns.GATEKEEPER_INGRESS, /:secret:factory\/prod\/FACTORY_KEY_GATEKEEPER_INGRESS-planonly$/);
  const arn = (k) => `arn:aws:secretsmanager:us-east-1:123456789012:secret:factory/prod/FACTORY_KEY_${k}-AbCdEf`;
  fresh.secrets.FACTORY_KEY_GATEKEEPER_INGRESS = arn('GATEKEEPER_INGRESS');
  fresh.secrets.FACTORY_KEY_GATEKEEPER_EGRESS = arn('GATEKEEPER_EGRESS');
  assert.deepEqual(validate(fresh), []);
  assert.deepEqual(toTfvars(fresh).service_key_secret_arns, { GATEKEEPER_INGRESS: arn('GATEKEEPER_INGRESS'), GATEKEEPER_EGRESS: arn('GATEKEEPER_EGRESS') });
  const bad = rec(); bad.aws.service_keys = 'maybe';
  assert.match(validate(bad).join(), /service_keys/);
});

test('gap 4: the console host the installer routes joins the front door and the certificate; an operator-routed one is untouched', async () => {
  const { certificateNames, installerConsoleHost } = await import('../src/config.mjs');
  const r = rec(); r.network.console_hostname = 'factory.acme.test';
  assert.equal(installerConsoleHost(r), 'factory.acme.test');
  assert.deepEqual(toTfvars(r).extra_public_hostnames, ['factory.acme.test']);
  assert.deepEqual(certificateNames(r), ['auth.acme.test', 'api.acme.test', 'factory.acme.test']);
  // Like an existing deployment: the console host is already in extra_public_hostnames, so tfvars stay exactly as listed.
  const p = rec(); p.network.console_hostname = 'factory.acme.test'; p.network.extra_public_hostnames = ['factory.acme.test', 'other.acme.test'];
  assert.equal(installerConsoleHost(p), undefined);
  assert.deepEqual(toTfvars(p).extra_public_hostnames, ['factory.acme.test', 'other.acme.test']);
  assert.deepEqual(certificateNames(p), ['auth.acme.test', 'api.acme.test']);
  const g = rec(); g.network.console_hostname = 'garrison.acme.test'; g.network.console_head = 'garrison';
  assert.equal(installerConsoleHost(g), undefined);
  assert.equal(toTfvars(rec()).extra_public_hostnames, undefined);
});

test('gap 1: plan-only without a certificate plans with a stand-in ARN; an apply never gets one', async () => {
  const r = rec(); delete r.identity.certificate_arn;
  assert.match(toTfvars(r, { planOnly: true }).certificate_arn, /^arn:aws:acm:us-east-1:123456789012:certificate\/plan-only-/);
  assert.equal(toTfvars(r).certificate_arn, undefined);
  assert.equal(toTfvars(rec(), { planOnly: true }).certificate_arn, rec().identity.certificate_arn);
});

test('AWS plan-only uses stand-in digest-pinned images and does not write them onto the record', () => {
  const r = rec();
  delete r.images;
  const planned = toTfvars(r, { planOnly: true });
  for (const k of ['control_plane_image', 'gatekeeper_ingress_image', 'gatekeeper_egress_image', 'console_image']) {
    assert.match(planned[k], /@sha256:[0-9a-f]{64}$/, k);
  }
  assert.equal(r.images, undefined);
  assert.equal(toTfvars(r).control_plane_image, undefined);
});
