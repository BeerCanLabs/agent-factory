import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AWS_DEFAULT, AWS_TIERS, GCP_TIERS, awsEndpointsMonth, estimateAws, estimateGcp, formatUsd,
} from './lib/install-model.mjs';

test('AWS interface endpoints match the landing-zone list price', () => {
  assert.equal(awsEndpointsMonth(2, true), 131.4);
  assert.equal(awsEndpointsMonth(1, true), 65.7);
  assert.equal(awsEndpointsMonth(3, true), 197.1);
  assert.equal(awsEndpointsMonth(2, false), 0);
});

test('AWS tier totals land in the published ranges', () => {
  const starter = estimateAws(AWS_TIERS.starter).total;
  const standard = estimateAws(AWS_TIERS.standard).total;
  const current = estimateAws(AWS_DEFAULT).total;
  const enterprise = estimateAws(AWS_TIERS.enterprise).total;
  assert.ok(starter >= 60 && starter <= 103, 'starter ' + starter);
  assert.ok(standard >= 160 && standard <= 220, 'standard ' + standard);
  assert.ok(current >= 280 && current <= 305, 'default ' + current);
  assert.ok(enterprise >= 480, 'enterprise ' + enterprise);
});

test('GCP tier totals land near the published references', () => {
  const starter = estimateGcp(GCP_TIERS.starter).total;
  const standard = estimateGcp(GCP_TIERS.standard).total;
  const enterprise = estimateGcp(GCP_TIERS.enterprise).total;
  assert.ok(starter >= 48 && starter <= 58, 'starter ' + starter);
  assert.ok(standard >= 66 && standard <= 78, 'standard ' + standard);
  assert.ok(enterprise >= 152, 'enterprise ' + enterprise);
});

test('formatUsd puts the minus sign before the dollar sign', () => {
  assert.equal(formatUsd(-6.8), '-$6.80');
  assert.equal(formatUsd(12), '$12');
});

test('NAT and WAF change the AWS total in the expected direction', () => {
  const base = estimateAws(AWS_TIERS.standard).total;
  const nat = estimateAws({ ...AWS_TIERS.standard, egress: 'nat' }).total;
  const noWaf = estimateAws({ ...AWS_TIERS.standard, waf: false, insights: false }).total;
  assert.ok(nat > base, 'NAT should cost more than dual_homed at 2 AZ');
  assert.ok(noWaf < base, 'turning WAF and insights off should lower the bill');
});
