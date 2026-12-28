import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { awsTierTfvars } from '../src/tiers.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const vars = readFileSync(join(root, 'landing-zones/aws/variables.tf'), 'utf8');
const declared = new Set([...vars.matchAll(/variable "([^"]+)"/g)].map((m) => m[1]));

const awsRec = (extra = {}) => ({
  cloud: 'aws',
  tier: 'standard',
  waf_provider: 'cloudflare',
  cloudflare_free_edge: true,
  aws: { account_id: '123456789012', region: 'us-east-1' },
  environment: 'prod',
  ...extra,
});

test('Standard AWS installer knobs are declared by the landing-zone module', () => {
  const written = awsTierTfvars(awsRec(), { planOnly: true });
  const missing = Object.keys(written).filter((k) => !declared.has(k));
  assert.deepEqual(missing, [], `installer writes undeclared AWS variables: ${missing.join(', ')}`);
  assert.equal(written.az_count, 2);
  assert.equal(written.vpc_endpoints_mode, 'minimal');
  assert.equal(written.enable_public_alb, false);
  assert.equal(written.enable_cloudflare_tunnel, true);
  assert.equal(written.enable_waf, false);
  assert.equal(written.control_plane_outbound_via_gatekeeper, true);
  assert.ok(Array.isArray(written.control_plane_tunnel_hosts) && written.control_plane_tunnel_hosts.length > 0);
  assert.equal(written.vpc_endpoints_mode, 'minimal');
});

test('island_vpc_cidr validation does not call endswith on a null default', () => {
  const block = vars.match(/variable "island_vpc_cidr" \{[\s\S]*?\n\}/)?.[0] ?? '';
  assert.match(block, /default\s*=\s*null/);
  assert.match(block, /condition\s*=\s*var\.island_vpc_cidr == null \? true :/);
});
