import { test } from 'node:test';
import assert from 'node:assert/strict';
import { awsCost, gcpCost, AWS_PRESETS, GCP_PRESETS, PRICE, AWS_ENDPOINTS } from './lib/install-cost.mjs';

function sum(bill) {
  return Math.round(bill.lines.reduce((s, l) => s + l.amount, 0) * 100) / 100;
}

test('itemized lines sum to the displayed total', () => {
  for (const preset of Object.values(AWS_PRESETS)) {
    const bill = awsCost(preset);
    assert.equal(sum(bill), bill.total);
  }
  for (const preset of Object.values(GCP_PRESETS)) {
    const bill = gcpCost(preset);
    assert.equal(sum(bill), bill.total);
  }
});

test('AWS interface endpoints match the landing-zone list and $7.30 per endpoint per AZ', () => {
  assert.deepEqual(AWS_ENDPOINTS, ['ecr.api', 'ecr.dkr', 'secretsmanager', 'logs', 'bedrock-runtime', 'ecs', 'monitoring', 'ssm', 'sts']);
  assert.equal(PRICE.aws.endpointMonth, 7.3);
  const bill = awsCost(AWS_PRESETS.enterprise);
  assert.equal(bill.lines.find((l) => l.id === 'endpoints').amount, 197.1);
});

test('tier totals land near the published planning figures', () => {
  const aws = Object.fromEntries(Object.entries(AWS_PRESETS).map(([k, v]) => [k, awsCost(v).total]));
  const gcp = Object.fromEntries(Object.entries(GCP_PRESETS).map(([k, v]) => [k, gcpCost(v).total]));
  assert.ok(Math.abs(aws.starter - 98) <= 5, 'aws starter ' + aws.starter);
  assert.ok(Math.abs(aws.standard - 161) <= 5, 'aws standard ' + aws.standard);
  assert.ok(Math.abs(aws.enterprise - 483) <= 8, 'aws enterprise ' + aws.enterprise);
  assert.ok(Math.abs(gcp.starter - 53) <= 5, 'gcp starter ' + gcp.starter);
  assert.ok(Math.abs(gcp.standard - 71) <= 5, 'gcp standard ' + gcp.standard);
  assert.ok(Math.abs(gcp.enterprise - 151) <= 5, 'gcp enterprise ' + gcp.enterprise);
});
