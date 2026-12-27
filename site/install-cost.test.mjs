import { test } from 'node:test';
import assert from 'node:assert/strict';
import { awsCost, gcpCost, AWS_PRESETS, GCP_PRESETS, PRICE, AWS_ENDPOINTS, AWS_STARTUP_ENDPOINTS, withCloudflare, costOf } from './lib/install-cost.mjs';

function sum(bill) {
  return Math.round(bill.lines.reduce((s, l) => s + l.amount, 0) * 100) / 100;
}

const clouds = [
  ['aws', AWS_PRESETS, awsCost],
  ['gcp', GCP_PRESETS, gcpCost],
];

test('itemized lines sum to the displayed total for every cloud, tier, and Cloudflare setting', () => {
  for (const [cloud, presets] of clouds) {
    for (const [tier, preset] of Object.entries(presets)) {
      for (const cloudflare of [false, true]) {
        const bill = costOf(cloud, withCloudflare(preset, tier, cloudflare));
        assert.equal(sum(bill), bill.total, cloud + ' ' + tier + ' cloudflare=' + cloudflare);
      }
    }
  }
});

test('AWS interface endpoints match the landing-zone list and $7.30 per endpoint per AZ', () => {
  assert.deepEqual(AWS_ENDPOINTS, ['ecr.api', 'ecr.dkr', 'secretsmanager', 'logs', 'bedrock-runtime', 'ecs', 'sts']);
  assert.equal(PRICE.aws.endpointMonth, 7.3);
  const bill = awsCost(AWS_PRESETS.enterprise);
  assert.equal(bill.lines.find((l) => l.id === 'endpoints').amount, 153.3);
  // Starter and Standard pay for the four a task needs to start (GAP-480).
  assert.deepEqual(AWS_STARTUP_ENDPOINTS, ['ecr.api', 'ecr.dkr', 'logs', 'secretsmanager']);
  assert.equal(awsCost(AWS_PRESETS.starter).lines.find((l) => l.id === 'endpoints').amount, 29.2);
  assert.equal(awsCost(AWS_PRESETS.standard).lines.find((l) => l.id === 'endpoints').amount, 58.4);
});

test('tier totals land near the published planning figures when Cloudflare is off', () => {
  const aws = Object.fromEntries(Object.entries(AWS_PRESETS).map(([k, v]) => [k, awsCost(v).total]));
  const gcp = Object.fromEntries(Object.entries(GCP_PRESETS).map(([k, v]) => [k, gcpCost(v).total]));
  assert.ok(Math.abs(aws.starter - 138) <= 5, 'aws starter ' + aws.starter);
  assert.ok(Math.abs(aws.standard - 219) <= 5, 'aws standard ' + aws.standard);
  assert.ok(Math.abs(aws.enterprise - 460) <= 8, 'aws enterprise ' + aws.enterprise);
  assert.ok(Math.abs(gcp.starter - 134) <= 5, 'gcp starter ' + gcp.starter);
  assert.ok(Math.abs(gcp.standard - 160) <= 5, 'gcp standard ' + gcp.standard);
  assert.ok(Math.abs(gcp.enterprise - 193) <= 5, 'gcp enterprise ' + gcp.enterprise);
});

test('Cloudflare Free is a $0 line and replaces public ingress on Starter and Standard', () => {
  for (const [cloud, presets] of clouds) {
    for (const [tier, preset] of Object.entries(presets)) {
      const off = costOf(cloud, withCloudflare(preset, tier, false));
      const on = costOf(cloud, withCloudflare(preset, tier, true));
      assert.equal(off.lines.some((l) => l.id === 'cloudflare'), false);
      const cf = on.lines.find((l) => l.id === 'cloudflare');
      assert.ok(cf, cloud + ' ' + tier + ' missing Cloudflare line');
      assert.equal(cf.amount, 0);
      assert.equal(cf.label, 'Cloudflare Free (Tunnel + basic WAF)');
      if (tier !== 'enterprise') {
        assert.equal(on.lines.some((l) => l.id === 'alb' || l.id === 'waf' || l.id === 'frontdoor'), false, cloud + ' ' + tier);
        assert.ok(on.total <= off.total);
      } else {
        if (cloud === 'aws') {
          assert.ok(on.lines.some((l) => l.id === 'alb'));
          assert.ok(on.lines.some((l) => l.id === 'waf'));
        } else {
          assert.ok(on.lines.some((l) => l.id === 'frontdoor'));
        }
        // On AWS the tunnel runs beside gatekeeper-ingress, which doubles that task's size (GAP-485).
        assert.equal(Math.round((on.total - off.total) * 100) / 100, cloud === 'aws' ? 9.01 : 0);
      }
    }
  }
});

test('GCP Starter stays at or below Standard with Cloudflare Free off and on', () => {
  for (const cloudflare of [false, true]) {
    const starter = gcpCost(withCloudflare(GCP_PRESETS.starter, 'starter', cloudflare)).total;
    const standard = gcpCost(withCloudflare(GCP_PRESETS.standard, 'standard', cloudflare)).total;
    assert.ok(starter <= standard, 'gcp starter ' + starter + ' > standard ' + standard + ' cloudflare=' + cloudflare);
  }
});
