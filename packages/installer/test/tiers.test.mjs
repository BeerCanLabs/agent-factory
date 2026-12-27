import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';

const home = mkdtempSync(join(tmpdir(), 'fi-tiers-'));
process.env.FACTORY_INSTALLER_HOME = join(home, 'config');
process.env.PATH = '/nonexistent';

const { awsCost, gcpCost, AWS_PRESETS, GCP_PRESETS, withCloudflare, costOf } = await import('../src/cost.mjs');
const { estimateFor, awsTierTfvars, gcpTierVars, resolveAwsKnobs, resolveGcpKnobs, COST_DISCLAIMER, formatCostScreen, controlPlaneTunnelHosts } = await import('../src/tiers.mjs');
const { validate, toTfvars } = await import('../src/config.mjs');
const { toProviderConfig } = await import('../src/gcp.mjs');
const { takeCloudflareSecretsFromAnswers, storeTunnelToken } = await import('../src/cloudflare-edge.mjs');
const { run } = await import('../src/index.mjs');

const here = dirname(fileURLToPath(import.meta.url));
const siteCost = readFileSync(join(here, '..', '..', '..', 'site', 'lib', 'install-cost.mjs'), 'utf8');
const vendored = readFileSync(join(here, '..', 'src', 'install-cost.mjs'), 'utf8');

const EXPECTED = {
  aws: { starter: [138.21, 115.49], standard: [219.43, 188.71], enterprise: [460.31, 469.32] },
  gcp: { starter: [133.58, 133.58], standard: [159.83, 133.58], enterprise: [192.73, 192.73] },
};

const awsRec = (extra = {}) => ({
  schema_version: 1, deployment_id: 'acme-prod', cloud: 'aws',
  aws: { account_id: '123456789012', region: 'us-east-1' },
  network: { egress_mode: 'dual_homed', auth_hostname: 'auth.acme.test', api_hostname: 'api.acme.test', ingress_cidrs: ['173.245.48.0/20'] },
  identity: { admin_emails: ['admin@acme.test'] },
  ...extra,
});

test('vendored installer cost model matches site/lib/install-cost.mjs', async () => {
  const site = await import('../../../site/lib/install-cost.mjs');
  const local = await import('../src/install-cost.mjs');
  assert.deepEqual(local.AWS_PRESETS, site.AWS_PRESETS);
  assert.deepEqual(local.GCP_PRESETS, site.GCP_PRESETS);
  assert.deepEqual(local.AWS_ENDPOINTS, site.AWS_ENDPOINTS);
  assert.equal(local.PRICE.aws.endpointMonth, site.PRICE.aws.endpointMonth);
  for (const cloud of ['aws', 'gcp']) {
    const presets = cloud === 'aws' ? site.AWS_PRESETS : site.GCP_PRESETS;
    for (const [tier, preset] of Object.entries(presets)) {
      for (const cloudflare of [false, true]) {
        assert.equal(
          local.costOf(cloud, local.withCloudflare(preset, tier, cloudflare)).total,
          site.costOf(cloud, site.withCloudflare(preset, tier, cloudflare)).total,
        );
      }
    }
  }
  assert.equal(siteCost.includes('AWS_PRESETS'), true);
  assert.equal(vendored.includes('AWS_PRESETS'), true);
});

test('starter preset is the minimum functional product and matches the live cost model', () => {
  const aws = awsRec({ tier: 'starter' });
  const awsKnobs = resolveAwsKnobs(aws);
  assert.equal(awsKnobs.egress_mode, 'dual_homed');
  assert.equal(awsKnobs.vpc_endpoints_mode, 'minimal');
  assert.equal(awsKnobs.enable_waf, false);
  assert.equal(awsKnobs.enable_container_insights, false);
  assert.equal(awsKnobs.enable_flow_logs, false);
  assert.equal(awsKnobs.waf_provider, 'none');
  assert.equal(estimateFor(aws).total, 138.21);

  const gcp = { cloud: 'gcp', tier: 'starter', environment: 'prod' };
  const gcpKnobs = resolveGcpKnobs(gcp);
  assert.equal(gcpKnobs.egress_mode, 'dual_homed');
  assert.equal(gcpKnobs.gatekeeper_egress_machine_type, 'e2-small');
  assert.equal(gcpKnobs.enable_load_balancer, false);
  assert.equal(gcpKnobs.enable_cloud_armor, false);
  assert.equal(gcpKnobs.waf_provider, 'none');
  assert.equal(estimateFor(gcp).total, 133.58);
});

test('all 12 exact monthly infrastructure totals (Cloudflare Free off / on)', () => {
  for (const cloud of ['aws', 'gcp']) {
    const presets = cloud === 'aws' ? AWS_PRESETS : GCP_PRESETS;
    for (const [tier, preset] of Object.entries(presets)) {
      for (const [i, cloudflare] of [false, true].entries()) {
        const rec = { cloud, tier, cloudflare_free_edge: cloudflare };
        const bill = estimateFor(rec);
        const live = costOf(cloud, withCloudflare(preset, tier, cloudflare));
        assert.equal(bill.total, EXPECTED[cloud][tier][i], `${cloud} ${tier} cloudflare=${cloudflare}`);
        assert.equal(bill.total, live.total);
      }
    }
  }
  assert.equal(awsCost(withCloudflare(AWS_PRESETS.starter, 'starter', false)).total, 138.21);
  assert.equal(gcpCost(withCloudflare(GCP_PRESETS.standard, 'standard', true)).total, 133.58);
});

test('GCP Starter stays at or below Standard with Cloudflare Free off and on', () => {
  for (const cloudflare of [false, true]) {
    const starter = estimateFor({ cloud: 'gcp', tier: 'starter', cloudflare_free_edge: cloudflare }).total;
    const standard = estimateFor({ cloud: 'gcp', tier: 'standard', cloudflare_free_edge: cloudflare }).total;
    assert.ok(starter <= standard, `gcp starter ${starter} > standard ${standard} cloudflare=${cloudflare}`);
  }
});

test('estimates are labeled as low-traffic monthly infrastructure estimates, not quotes', () => {
  const screen = formatCostScreen(awsRec({ tier: 'starter', cloudflare_free_edge: false }));
  assert.match(screen, /low-traffic monthly infrastructure estimates, not quotes/);
  assert.equal(screen.split(COST_DISCLAIMER).length - 1, 1);
  assert.doesNotMatch(screen, /Resolved knobs:/);
  assert.match(COST_DISCLAIMER, /not quotes/);
  assert.match(screen, /\$138\.21/);
});

test('overriding knobs or toggling Cloudflare updates the estimate and maps to pinned Terraform variables', () => {
  const starter = awsRec({ tier: 'starter', cloudflare_free_edge: false });
  assert.equal(estimateFor(starter).total, 138.21);
  const cf = awsRec({ tier: 'starter', cloudflare_free_edge: true });
  assert.equal(estimateFor(cf).total, 115.49);
  const awsVars = awsTierTfvars(cf, { planOnly: true });
  assert.equal(awsVars.az_count, 1);
  assert.equal(awsVars.egress_mode, 'dual_homed');
  assert.equal(awsVars.vpc_endpoints_mode, 'minimal');
  assert.equal(awsVars.enable_waf, false);
  assert.equal(awsVars.enable_flow_logs, false);
  assert.equal(awsVars.enable_container_insights, false);
  assert.equal(awsVars.enable_public_alb, false);
  assert.equal(awsVars.enable_cloudflare_tunnel, true);
  assert.equal(awsVars.control_plane_cpu, 512);
  assert.equal(awsVars.control_plane_memory, 1024);
  assert.equal(awsVars.egress_instance_type, 't3.small');
  assert.equal(awsVars.control_plane_outbound_via_gatekeeper, true);
  assert.ok(Array.isArray(awsVars.control_plane_tunnel_hosts) && awsVars.control_plane_tunnel_hosts.length > 0);
  assert.deepEqual(awsVars.control_plane_tunnel_hosts, controlPlaneTunnelHosts(cf));
  assert.match(awsVars.cloudflare_tunnel_token_secret_arn, /^arn:aws:secretsmanager:/);

  const overridden = awsRec({ tier: 'starter', cloudflare_free_edge: false, tier_overrides: { az_count: 2, vpc_endpoints_mode: 'all', observability: true, egress_mode: 'nat' } });
  const overBill = estimateFor(overridden);
  assert.notEqual(overBill.total, 138.21);
  const overVars = awsTierTfvars(overridden);
  assert.equal(overVars.az_count, 2);
  assert.equal(overVars.vpc_endpoints_mode, 'all');
  assert.equal(overVars.egress_mode, 'nat');
  assert.equal(overVars.enable_container_insights, true);
  assert.equal(overVars.enable_flow_logs, true);
  assert.equal(overVars.control_plane_outbound_via_gatekeeper, undefined);
  assert.equal(overVars.control_plane_tunnel_hosts, undefined);

  const standard = awsRec({ tier: 'standard', cloudflare_free_edge: false });
  assert.equal(awsTierTfvars(standard).enable_waf, true);
  assert.equal(awsTierTfvars(standard).enable_public_alb, true);
  assert.equal(awsTierTfvars(standard).az_count, 2);
  const enterprise = awsRec({ tier: 'enterprise', cloudflare_free_edge: true });
  const ent = awsTierTfvars(enterprise, { planOnly: true });
  assert.equal(ent.az_count, 3);
  assert.equal(ent.vpc_endpoints_mode, 'all');
  assert.equal(ent.egress_mode, 'nat');
  assert.equal(ent.enable_public_alb, true);
  assert.equal(ent.enable_waf, true);
  assert.equal(ent.control_plane_cpu, 2048);
  assert.equal(estimateFor(enterprise).total, 469.32);

  const gcpStd = { cloud: 'gcp', tier: 'standard', cloudflare_free_edge: false, environment: 'prod' };
  assert.equal(estimateFor(gcpStd).total, 159.83);
  const gcpVars = gcpTierVars(gcpStd);
  assert.equal(gcpVars.enable_load_balancer, true);
  assert.equal(gcpVars.enable_cloud_armor, true);
  assert.equal(gcpVars.gatekeeper_egress_machine_type, 'e2-small');
  assert.equal(gcpVars.console_min_instances, 1);
  assert.equal(gcpVars.ingress_cpu_idle, false);
  const gcpCf = { ...gcpStd, cloudflare_free_edge: true };
  assert.equal(estimateFor(gcpCf).total, 133.58);
  const gcpCfVars = gcpTierVars(gcpCf, { planOnly: true });
  assert.equal(gcpCfVars.enable_load_balancer, false);
  assert.equal(gcpCfVars.enable_cloud_armor, false);
  assert.equal(gcpCfVars.enable_cloudflare_tunnel, true);
  const gcpEnt = gcpTierVars({ cloud: 'gcp', tier: 'enterprise', cloudflare_free_edge: true, environment: 'prod' }, { planOnly: true });
  assert.equal(gcpEnt.enable_load_balancer, true);
  assert.equal(gcpEnt.enable_cloud_armor, true);
  assert.equal(gcpEnt.gatekeeper_egress_machine_type, 'e2-medium');
  assert.equal(gcpEnt.console_min_instances, 1);
  assert.equal(gcpEnt.ingress_cpu_idle, false);
  assert.equal(gcpEnt.egress_mode, 'nat');
  assert.equal(resolveGcpKnobs({ cloud: 'gcp', tier: 'starter' }).enable_load_balancer, false);
  assert.equal(resolveAwsKnobs(awsRec({ tier: 'standard', tier_overrides: { vpc_endpoints_mode: 'off' } })).vpc_endpoints_mode, 'minimal');
});

test('WAF is optional at any tier and waf_provider maps to the pinned Terraform variables and cost model', () => {
  const starterNative = awsRec({ tier: 'starter', waf_provider: 'cloud_native' });
  assert.equal(awsTierTfvars(starterNative).enable_waf, true);
  assert.equal(awsTierTfvars(starterNative).enable_public_alb, true);
  assert.equal(awsTierTfvars(starterNative).enable_cloudflare_tunnel, false);
  assert.ok(estimateFor(starterNative).total > 138.21);

  const standardNone = awsRec({ tier: 'standard', waf_provider: 'none' });
  assert.equal(awsTierTfvars(standardNone).enable_waf, false);
  assert.equal(awsTierTfvars(standardNone).enable_public_alb, true);
  assert.ok(estimateFor(standardNone).total < 219.43);

  const enterpriseCf = awsRec({ tier: 'enterprise', waf_provider: 'cloudflare' });
  const ent = awsTierTfvars(enterpriseCf, { planOnly: true });
  assert.equal(ent.enable_cloudflare_tunnel, true);
  assert.equal(ent.enable_waf, true);
  assert.equal(ent.enable_public_alb, true);
  assert.equal(estimateFor(enterpriseCf).total, 469.32);

  const gcpStarterNative = gcpTierVars({ cloud: 'gcp', tier: 'starter', waf_provider: 'cloud_native', environment: 'prod' });
  assert.equal(gcpStarterNative.enable_cloud_armor, true);
  assert.equal(gcpStarterNative.enable_load_balancer, true);
  const gcpStdNone = gcpTierVars({ cloud: 'gcp', tier: 'standard', waf_provider: 'none', environment: 'prod' });
  assert.equal(gcpStdNone.enable_cloud_armor, false);
});

test('schema_version 1 stays backward compatible when tier fields are omitted, including machine-generated --answers payloads', () => {
  const rec = awsRec();
  assert.equal(rec.schema_version, 1);
  assert.equal('tier' in rec, false);
  assert.equal('cloudflare_free_edge' in rec, false);
  assert.equal('tier_overrides' in rec, false);
  assert.deepEqual(validate(rec), []);
  const answersSchema = JSON.parse(readFileSync(join(here, '..', 'schema', 'answers.schema.json'), 'utf8'));
  assert.match(answersSchema.description, /Machine-generated/);
  const recordSchema = JSON.parse(readFileSync(join(here, '..', 'schema', 'deployment.schema.json'), 'utf8'));
  assert.equal(recordSchema.properties.schema_version.const, 1);
  assert.ok(recordSchema.properties.tier);
  assert.ok(recordSchema.properties.cloudflare_free_edge);
  assert.ok(recordSchema.properties.tier_overrides);
  assert.ok(recordSchema.properties.waf_provider);
});

test('no-tier records keep today\'s defaults and emit no new Terraform variables', () => {
  const rec = awsRec();
  assert.deepEqual(validate(rec), []);
  const v = toTfvars(rec);
  assert.equal(v.egress_mode, 'dual_homed');
  for (const k of ['az_count', 'vpc_endpoints_mode', 'enable_container_insights', 'enable_public_alb', 'enable_cloudflare_tunnel', 'cloudflare_tunnel_token_secret_arn', 'control_plane_outbound_via_gatekeeper', 'control_plane_tunnel_hosts', 'enable_waf', 'enable_flow_logs']) {
    assert.equal(k in v, false, k);
  }
  const gcp = toProviderConfig({
    schema_version: 1, deployment_id: 'acme-gcp', cloud: 'gcp',
    gcp: { project_id: 'acme-factory-01', region: 'us-east1' },
    network: { base_domain: 'acme.test', egress_mode: 'dual_homed', ingress_cidrs: ['173.245.48.0/20'], auth_hostname: 'auth.acme.test', api_hostname: 'api.acme.test' },
    identity: { admin_emails: ['admin@acme.test'] },
  });
  assert.equal('enable_load_balancer' in gcp, false);
  assert.equal('enable_cloudflare_tunnel' in gcp, false);
});

test('tiered AWS records emit the pinned variables; a no-tier install via --answers stays backward compatible', async () => {
  const rec = awsRec({ tier: 'starter', cloudflare_free_edge: false });
  rec.network.egress_mode = 'dual_homed';
  const v = toTfvars(rec);
  assert.equal(v.az_count, 1);
  assert.equal(v.vpc_endpoints_mode, 'minimal');
  assert.equal(v.enable_public_alb, true);
  assert.equal(v.control_plane_outbound_via_gatekeeper, true);
  assert.ok(v.control_plane_tunnel_hosts.length > 0);

  const f = join(home, 'no-tier.json');
  writeFileSync(f, JSON.stringify({
    ...awsRec(),
    network: { base_domain: 'acme.test', console_head: 'factory', egress_mode: 'dual_homed', ingress_cidrs: ['173.245.48.0/20'] },
    identity: { admin_emails: ['admin@acme.test'], certificate_arn: 'arn:aws:acm:us-east-1:123456789012:certificate/x' },
    dns: { provider: 'manual' },
    aws: { account_id: '123456789012', region: 'us-east-1', profile: 'acme' },
  }));
  const sink = () => { const s = new PassThrough(); s.text = ''; s.on('data', (d) => (s.text += d)); return s; };
  await assert.rejects(run(['install', '--answers', f, '--yes'], { stdout: sink(), stdin: { isTTY: false } }), /aws: not installed/);
});

test('answers may carry a tunnel token, but the saved record never keeps the token value', () => {
  const rec = awsRec({ tier: 'starter', cloudflare_free_edge: true, cloudflare_tunnel_token: 'tok_live_example_not_a_real_secret' });
  const pending = takeCloudflareSecretsFromAnswers(rec);
  assert.equal(pending.tunnelToken, 'tok_live_example_not_a_real_secret');
  assert.equal(rec.cloudflare_tunnel_token, undefined);
  rec.secrets = { CLOUDFLARE_TUNNEL_TOKEN: 'plaintext-token-value' };
  const again = takeCloudflareSecretsFromAnswers(rec);
  assert.equal(again.tunnelToken, 'plaintext-token-value');
  assert.equal(rec.secrets.CLOUDFLARE_TUNNEL_TOKEN, undefined);
});

test('storeTunnelToken writes AWS Secrets Manager through a file and records only the ARN', () => {
  const calls = [];
  const rec = awsRec({ tier: 'starter', cloudflare_free_edge: true });
  const ref = storeTunnelToken(rec, 'tunnel-token-value', {
    runImpl: (cmd, args) => {
      calls.push([cmd, ...args]);
      if (args.includes('describe-secret')) return { code: 254, out: '', err: 'ResourceNotFoundException' };
      return { code: 0, out: JSON.stringify({ ARN: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:factory/prod/CLOUDFLARE_TUNNEL_TOKEN-AbCdEf' }), err: '' };
    },
  });
  assert.equal(ref, rec.secrets.CLOUDFLARE_TUNNEL_TOKEN);
  assert.match(ref, /^arn:aws:secretsmanager:/);
  assert.equal(JSON.stringify(rec).includes('tunnel-token-value'), false);
  assert.ok(calls.some((c) => c.includes('create-secret') && c.some((a) => String(a).startsWith('file://'))));
  assert.equal(calls.some((c) => c.includes('tunnel-token-value')), false);
  const v = toTfvars({ ...rec, identity: { admin_emails: ['admin@acme.test'] } });
  assert.equal(v.cloudflare_tunnel_token_secret_arn, ref);
  assert.equal(JSON.stringify(v).includes('tunnel-token-value'), false);
});

test('the AWS cost model counts the resources Terraform plans for each tier (GAP-485)', async () => {
  const { awsResources } = await import('../src/install-cost.mjs');
  const site = await import('../../../site/lib/install-cost.mjs');
  const planned = JSON.parse(readFileSync(join(here, '..', '..', '..', 'landing-zones', 'aws', 'tests', 'tier_resources.json'), 'utf8'));
  for (const [name, { knobs, cloudflare, resources }] of Object.entries(planned)) {
    const tier = name.split('_')[0];
    const k = resolveAwsKnobs(awsRec({ tier, cloudflare_free_edge: cloudflare }));
    // The knobs the installer writes for the tier are the ones the Terraform test plans.
    assert.deepEqual(Object.fromEntries(Object.keys(knobs).map((x) => [x, k[x]])), knobs, name);
    const state = withCloudflare(AWS_PRESETS[tier], tier, cloudflare);
    assert.deepEqual(awsResources(state), resources, name);
    assert.deepEqual(site.awsResources(state), resources, `${name} (site)`);
  }
});
